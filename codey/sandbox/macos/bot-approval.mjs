// Dispatch only the exact tool input shown to the client, once, within the originating ACP turn.
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { normalizePath } from "../../../packages/coding-agent/src/utils/paths.ts";

const options = [
	{ optionId: "allow_once", name: "Allow once", kind: "allow_once" },
	{ optionId: "reject_once", name: "Reject once", kind: "reject_once" },
];
const denied = () => ({
	content: [{ type: "text", text: "Tool execution denied: no active single-use approval." }], details: undefined, isError: true,
});

// Mode grants never change the sandbox or MCP gateway. An unknown mode requires approval.
export function needsBotApproval(mode, toolName) {
	if (mode === "full-access") return false;
	if (mode === "auto" && ["edit", "write", "bash"].includes(toolName)) return false;
	if (mode === "auto-accept-edits" && ["edit", "write"].includes(toolName)) return false;
	return true;
}

export function botApprovalGate(write, context, maxFrame) {
	const pending = new Map();
	const toolCallsByTurn = new WeakMap();
	function receive(reply) {
		pending.get(reply.id)?.(reply);
	}
	async function execute(tool, toolCallId, args, signal, onUpdate) {
		const active = context();
		if (!active || signal?.aborted) return denied();
		const { sessionId, turn, workspace, mode } = active;
		let toolCalls = toolCallsByTurn.get(turn);
		if (!toolCalls) toolCallsByTurn.set(turn, toolCalls = new Set());
		if (toolCalls.has(toolCallId)) return denied();
		toolCalls.add(toolCallId);
		const input = structuredClone(args);
		// The same detached input is shown to the approver and used by the handler.
		const nodes = [input];
		while (nodes.length) {
			const node = nodes.pop();
			if (node && typeof node === "object") {
				for (const value of Object.values(node)) nodes.push(value);
				Object.freeze(node);
			}
		}
		const execution = AbortSignal.any([turn.skills.signal, ...(signal ? [signal] : [])]);
		if (execution.aborted) return denied();
		if (!needsBotApproval(mode, tool.name)) {
			const current = context();
			if (current?.turn !== turn || current.sessionId !== sessionId || current.mode !== mode) return denied();
			return tool.execute(toolCallId, input, execution, onUpdate);
		}
		const id = `codey-permission-${randomUUID()}`;
		const kind = ({ edit: "edit", write: "edit", bash: "execute" })[tool.name] ?? "other";
		const path = kind === "edit" ? normalizePath(input.path, { expandTilde: false }) : undefined;
		const toolCall = {
			toolCallId, kind, name: tool.name, title: tool.name, status: "pending", rawInput: input,
			...(path && path !== "~" && !path.startsWith("~/") ? { locations: [{ path: resolve(workspace, path) }] } : {}),
		};
		const request = { id, method: "session/request_permission", params: { sessionId, toolCall, options } };
		if (Buffer.byteLength(JSON.stringify({ jsonrpc: "2.0", ...request })) > maxFrame) return denied();
		const wait = AbortSignal.any([execution, AbortSignal.timeout(120_000)]);
		const reply = await new Promise((resolve) => {
			const cancel = () => finish(undefined);
			function finish(value) {
				pending.delete(id);
				wait.removeEventListener("abort", cancel);
				resolve(value);
			}
			if (wait.aborted) return resolve(undefined);
			pending.set(id, finish);
			wait.addEventListener("abort", cancel, { once: true });
			write(request);
		});
		const current = context();
		const outcome = reply?.result?.outcome;
		if (wait.aborted || current?.turn !== turn || current.sessionId !== sessionId || current.mode !== mode ||
			Object.hasOwn(reply ?? {}, "error") || outcome?.outcome !== "selected" || outcome.optionId !== "allow_once") {
			return denied();
		}
		write({ method: "session/update", params: { sessionId,
			update: { sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" } } });
		if (execution.aborted) return denied();
		return tool.execute(toolCallId, input, execution, onUpdate);
	}
	return { execute, receive };
}
