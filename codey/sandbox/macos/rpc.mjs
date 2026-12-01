// Serve an explicit subset of Pi JSONL on the isolated SDK session.
import { stripVTControlCharacters } from "node:util";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { THINKING_LEVEL_OPTIONS } from "../../../packages/coding-agent/src/core/defaults.ts";
import { toJsonEvent } from "../../../packages/coding-agent/src/modes/json-event.ts";
import { serializeJsonLine } from "../../../packages/coding-agent/src/modes/rpc/jsonl.ts";
import { codexSpeedTiers, codexSpeedVersion, createCodexSpeed } from "../../extensions/codex-speed.mjs";
import { readFrames } from "./jsonl.mjs";
import { finalizedQuestionText } from "./questions.mjs";
import { streamCurrentReview } from "./review.mjs";
import { SandboxRpcResumeError, sandboxRpcSessions } from "./rpc-sessions.mjs";

const maxRequest = 256 * 1024;
const maxOutput = 16 * 1024 * 1024;
const maxReviewReport = 32 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const extraFields = new Map([
	["prompt", ["message", "streamingBehavior"]], ["set_model", ["provider", "modelId"]],
	["set_thinking_level", ["level"]], ["set_codey_service_tier", ["tier"]], ["set_session_name", ["name"]],
	["switch_session", ["sessionPath"]], ["get_entries", ["since"]],
]);
const commands = new Set([
	...extraFields.keys(), "get_state", "get_commands", "get_available_models", "get_available_thinking_levels",
	"abort", "clear_queue", "new_session", "get_messages", "get_last_assistant_text", "get_session_stats",
]);

export const nativeAutoVersion = 1;

export async function runSandboxRpc({ workspace, home, runtime, launchPath, ephemeral, model, createSession, wireWrite, sandbox, nativeAuto }) {
	const open = sandboxRpcSessions(home, workspace, ephemeral, nativeAuto);
	const supportsReview = nativeAuto?.toolsEnabled === true;
	let session, speed, unsubscribe, release, turn, mutation, closing = false;

	async function replace(path, selected) {
		if (session?.sessionFile && session.sessionFile === path) return;
		const file = open(path);
		let next;
		const nextSpeed = nativeAuto && createCodexSpeed({
			notify: (message, level) => output({ type: "codey_service_tier", message, level }),
		});
		try {
			next = (await createSession(file.manager, selected, nextSpeed)).session;
		} catch (error) {
			file.release();
			throw error;
		}
		unsubscribe?.();
		session?.dispose();
		release?.();
		session = next;
		speed = nextSpeed;
		release = file.release;
		unsubscribe = session.subscribe((event) => {
			try {
				const question = finalizedQuestionText(event);
				if (question) {
					// Older adapters render deltas and use message_end only to close the item.
					output({ type: "message_update", usage: event.message.usage, assistantMessageEvent: {
						type: "text_delta", contentIndex: question.index, delta: question.text,
					} });
				}
				output(toJsonEvent(event));
			} catch { disconnect(); }
		});
	}
	function stopTurn() {
		if (turn) {
			turn.cancelled = true;
			turn.reviewController?.abort();
		}
		return session?.abort();
	}
	function disconnect() {
		if (closing) return;
		closing = true;
		process.stdin.destroy();
		void stopTurn()?.catch(() => {});
	}
	function output(value) {
		if (closing) return;
		const line = serializeJsonLine(value);
		if (process.stdout.writableLength + Buffer.byteLength(line) > maxOutput) {
			console.error("Codey macOS sandbox: RPC output exceeded the client buffer limit.");
			disconnect();
			process.stdout.destroy();
			return;
		}
		wireWrite(line);
	}
	function respond(id, command, data) {
		output({ id, type: "response", command, success: true, data });
	}
	function fail(id, command, error) {
		output({ id, type: "response", command, success: false, error });
	}

	function startReview(id) {
		const reviewController = new AbortController();
		const active = { cancelled: false, reviewController };
		turn = active;
		const notify = (message, notifyType = "info") =>
			output({ type: "extension_ui_request", method: "notify", message, notifyType });
		notify(">> Code review started: current changes <<");
		let report = "";
		let truncated = false;
		active.done = streamCurrentReview({
			sandbox, runtime, model: selectedModel(), signal: reviewController.signal,
			onDelta(value) {
				const clean = stripVTControlCharacters(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
				// Bound the JSONL event even if the provider ignores maxTokens.
				const room = maxReviewReport - report.length;
				truncated ||= clean.length > room;
				report += clean.slice(0, room);
				return clean.length > 0;
			},
		}).then((notice) => {
			if (active.cancelled) return;
			if (report) {
				// Use the ordinary assistant row for the report, not an expandable notice.
				output({ type: "message_start", message: { role: "assistant" } });
				output({ type: "message_update", assistantMessageEvent: {
					type: "text_end", contentIndex: 0, content: truncated ? `${report}\n\n[Review output truncated]` : report,
				} });
				output({ type: "message_end", message: { role: "assistant" } });
			}
			if (notice) notify(notice);
		}, (error) => {
			if (active.cancelled) return;
			const message = error?.message;
			const reason = message === "The model request failed." || message?.startsWith("No models available.") ||
				message === "Review requires a workspace rooted at a local Git checkout with its own .git directory. Linked worktrees are unavailable."
				? message : "Could not collect or review current changes within the sandbox limits.";
			notify(reason, "error");
			output({ type: "message_end", message: { role: "assistant", stopReason: "error", errorMessage: reason } });
		}).finally(() => {
			if (active.cancelled) notify("Code review canceled.");
			notify("<< Code review finished >>");
			turn = undefined;
			respond(id, "prompt", { disposition: "handled" });
			output({ type: "agent_settled", aborted: active.cancelled });
		});
	}

	function selectedModel() {
		const current = session.model;
		return current && runtime.hasConfiguredAuth(current.provider) ? current : undefined;
	}

	function dispatch(request) {
		const { type, id } = request;
		if (!commands.has(type)) throw new Error("Command is unavailable in the macOS sandbox RPC mode.");
		const fields = extraFields.get(type) ?? [];
		if (Object.keys(request).some((key) => key !== "id" && key !== "type" && !fields.includes(key))) {
			throw new Error("Unsupported RPC fields for this command.");
		}
		switch (type) {
			case "get_state":
				return {
					model: wireModel(selectedModel()), sessionId: session.sessionId, sessionFile: session.sessionFile,
					sessionName: session.sessionName, thinkingLevel: session.thinkingLevel,
					isStreaming: Boolean(turn) || session.isStreaming, isCompacting: false, autoCompactionEnabled: false,
					steeringMode: session.steeringMode, followUpMode: session.followUpMode,
					messageCount: session.messages.length, pendingMessageCount: 0,
					...(nativeAuto ? { codeyNativeAuto: { version: nativeAutoVersion, backend: "seatbelt",
						policy: "workspace-write", workspace, toolsEnabled: nativeAuto.toolsEnabled },
						codeyServiceTierVersion: codexSpeedVersion } : {}),
					...(supportsReview ? { codeyCurrentReviewVersion: 1 } : {}),
				};
			case "get_commands": return { commands: supportsReview
				? [{ name: "review", description: "Review current changes in the sandbox", source: "builtin" }]
				: [] };
			case "get_available_models": return { models: runtime.getAvailableSnapshot().map((model) => wireModel(model, nativeAuto && runtime.isUsingOAuth(model.provider))) };
			case "get_available_thinking_levels": return { levels: session.getAvailableThinkingLevels() };
			case "get_messages": return { messages: session.messages };
			case "get_last_assistant_text": return { text: session.getLastAssistantText() };
			case "get_session_stats": return session.getSessionStats();
			case "get_entries": {
				const manager = session.sessionManager;
				let entries = manager.getEntries();
				if (request.since !== undefined) {
					stringField(request.since, "entry ID");
					const index = entries.findIndex((entry) => entry.id === request.since);
					if (index === -1) throw new Error("Session entry not found.");
					entries = entries.slice(index + 1);
				}
				return { entries, leafId: manager.getLeafId() };
			}
			case "clear_queue": return { steering: [], followUp: [] };
			case "abort": return stopTurn();
		}
		if (turn || mutation || !session.isIdle) throw new Error("Wait for the active operation or send abort.");
		switch (type) {
			case "prompt": {
				const message = stringField(request.message, "message", maxRequest);
				if (request.streamingBehavior !== undefined && !["steer", "followUp"].includes(request.streamingBehavior)) {
					throw new Error("Invalid streaming behavior.");
				}
				if (supportsReview && message.trim() === "/review") return startReview(id);
				if (/^\s*[/!@]/.test(message)) throw new Error("Slash commands, manual shell commands and attachments are unavailable in sandbox RPC.");
				if (!selectedModel()) throw new Error("No model available. Configure login in ordinary Codey and restart the sandbox.");
				const active = { cancelled: false };
				turn = active;
				let acknowledged = false;
				active.done = session.prompt(message, {
					source: "rpc", expandPromptTemplates: false,
					preflightResult(disposition) {
						acknowledged = true;
						if (active.cancelled || closing) void stopTurn()?.catch(() => {});
						respond(id, type, { disposition });
					},
				}).catch(() => {
					if (!acknowledged) fail(id, type, "The sandbox model could not start this prompt.");
				}).finally(() => { turn = undefined; });
				return;
			}
			case "set_model": {
				const provider = stringField(request.provider, "provider");
				const modelId = stringField(request.modelId, "model ID");
				const selected = runtime.getAvailableSnapshot().find((item) => item.provider === provider && item.id === modelId);
				if (!selected) throw new Error("Model is not in the sandbox catalog.");
				return mutate(async () => { await session.setModel(selected); return wireModel(selected); });
			}
			case "set_codey_service_tier": {
				if (!speed) throw new Error("Codey speed is unavailable in this RPC mode.");
				const model = selectedModel();
				speed.choose(request.tier, model, model && runtime.isUsingOAuth(model.provider));
				return { requested: request.tier };
			}
			case "set_thinking_level":
				if (!THINKING_LEVEL_OPTIONS.includes(request.level)) throw new Error("Invalid thinking level.");
				if (!session.getAvailableThinkingLevels().includes(request.level)) throw new Error("Thinking level unavailable for the selected model.");
				session.setThinkingLevel(request.level);
				return;
			case "set_session_name":
				session.setSessionName(stringField(request.name, "name"));
				return;
			case "new_session":
			case "switch_session": {
				const path = type === "switch_session" ? stringField(request.sessionPath, "session path", 4096) : undefined;
				return mutate(async () => {
					await replace(path, path === undefined ? selectedModel() : undefined);
					return { cancelled: false };
				});
			}
		}
	}

	function mutate(fn) {
		const work = fn().finally(() => { mutation = undefined; });
		mutation = work;
		return work;
	}

	function onFrame(frame) {
		if (closing) return;
		let request;
		try {
			request = JSON.parse(utf8.decode(frame));
			if (!request || Array.isArray(request) || typeof request !== "object" ||
				typeof request.type !== "string" || !/^[a-z_]{1,64}$/.test(request.type) ||
				(request.id !== undefined && (typeof request.id !== "string" || request.id.length > 256))) throw new Error();
		} catch {
			fail(undefined, "parse", "Invalid RPC JSONL request.");
			return;
		}
		const { id, type } = request;
		try {
			const result = dispatch(request);
			if (type === "prompt") return;
			if (result instanceof Promise) void result.then((data) => respond(id, type, data), (error) => {
				const message = error instanceof SandboxRpcResumeError ? error.message : "The sandbox RPC operation failed.";
				fail(id, type, message);
			});
			else respond(id, type, result);
		} catch (error) {
			fail(id, type, error.message);
		}
	}

	process.stdout.on("error", disconnect);
	for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, disconnect);
	try {
		await replace(launchPath, model);
		try {
			await readFrames(process.stdin, maxRequest, onFrame, () => fail(undefined, "parse", "RPC frame exceeded 256 KiB."));
		} catch (error) {
			if (!closing) throw error;
		}
	} finally {
		disconnect();
		await mutation?.catch(() => {});
		await turn?.done;
		try { await stopTurn(); } finally {
			unsubscribe?.();
			try { session?.dispose(); } finally { release?.(); }
		}
		for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.off(signal, disconnect);
	}
}

function wireModel(model, usingOAuth) {
	if (!model) return undefined;
	// Configured model headers and endpoint URLs can include host credentials.
	const { id, provider, name, api, input, reasoning, contextWindow, maxTokens, cost } = model;
	const supported = reasoning && getSupportedThinkingLevels(model);
	const thinkingLevelMap = supported && Object.fromEntries(
		THINKING_LEVEL_OPTIONS.map((level) => [level, supported.includes(level) ? level : null]),
	);
	const tiers = codexSpeedTiers(model, usingOAuth);
	return { id, provider, name, api, input, reasoning, contextWindow, maxTokens, cost,
		...(thinkingLevelMap ? { thinkingLevelMap } : {}),
		...(tiers.length ? { codeyServiceTierOptions: tiers } : {}),
	};
}

function stringField(value, field, limit = 512) {
	if (typeof value !== "string" || value.length > limit || !value.trim() || value.includes("\0")) {
		throw new Error(`Invalid RPC ${field}.`);
	}
	return value;
}
