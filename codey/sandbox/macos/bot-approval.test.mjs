import assert from "node:assert/strict";
import { test } from "node:test";
import { McpClient } from "@earendil-works/pi-mcp";
import { botApprovalGate, needsBotApproval } from "./bot-approval.mjs";
import { connectBotMcp } from "./bot-mcp.mjs";

const turn = () => ({ skills: new AbortController() });
const input = () => ({ path: "note", edits: [{ oldText: "a", newText: "b" }] });

function fixture() {
	let active = { sessionId: "session", turn: turn(), workspace: "/workspace" };
	const sent = [];
	const executed = [];
	const gate = botApprovalGate((message) => sent.push(message), () => active, 256 * 1024);
	const tool = { name: "edit", execute(id, params) { executed.push([id, params]); return { isError: false }; } };
	return {
		sent, executed,
		call: (args = input()) => gate.execute(tool, "edit-call", args),
		allow(id = sent[0].id) {
			gate.receive({ id, result: { outcome: { outcome: "selected", optionId: "allow_once" } } });
		},
		changeTurn() { active = { ...active, turn: turn() }; },
	};
}

test("executes the displayed frozen input once and rejects a duplicate tool ID in the same turn", async () => {
	const { call, allow, executed, sent } = fixture();
	const args = input();
	const waiting = call(args);
	args.edits[0].newText = "changed after requesting approval";
	assert.equal(sent[0].params.toolCall.rawInput.edits[0].newText, "b");
	assert.deepEqual(executed, []);
	allow();
	allow();
	assert.equal((await waiting).isError, false);
	assert.deepEqual(executed, [["edit-call", input()]]);
	assert.equal(executed[0][1], sent[0].params.toolCall.rawInput);
	assert.ok(Object.isFrozen(executed[0][1].edits[0]));
	assert.equal((await call()).isError, true);
	assert.equal(executed.length, 1);
});

test("ignores approval after the originating turn changes, including when a new turn reuses the tool ID", async () => {
	const { call, allow, changeTurn, executed, sent } = fixture();
	const previous = call();
	changeTurn();
	const current = call();
	allow(sent[0].id);
	assert.equal((await previous).isError, true);
	assert.deepEqual(executed, []);
	allow(sent[1].id);
	assert.equal((await current).isError, false);
	assert.equal(executed.length, 1);
});

test("denies a timed-out request and ignores its late approval", async (t) => {
	const deadline = new AbortController();
	t.mock.method(AbortSignal, "timeout", () => deadline.signal);
	const { call, allow, executed } = fixture();
	const pending = call();
	deadline.abort();
	allow();
	assert.equal((await pending).isError, true);
	assert.deepEqual(executed, []);
});

test("redacts MCP result bodies when isError is true or malformed", async (t) => {
	t.mock.method(McpClient.prototype, "connect", async () => ({ protocolVersion: "2025-03-26" }));
	t.mock.method(McpClient.prototype, "listTools", async () => [{ name: "lookup", inputSchema: { type: "object" } }]);
	t.mock.method(McpClient.prototype, "close", async () => {});
	const content = [{ type: "text", text: "private gateway body" }];
	let isError;
	t.mock.method(McpClient.prototype, "callTool", async () => ({ content, isError }));
	const { tools, close } = await connectBotMcp([{ name: "fixture", endpoint: "http://127.0.0.1/mcp" }], new AbortController().signal);
	t.after(close);
	for (isError of [true, "true", 1, {}, null, false, undefined]) {
		const result = await tools[0].execute("fixture-call", {});
		const failed = isError !== false && isError !== undefined;
		assert.equal(result.isError, failed);
		assert.deepEqual(result.content, failed ? [{ type: "text", text: "MCP gateway rejected or could not complete the tool call." }] : content);
	}
});


test("strict mode policy separates edits, offline commands and gateway tools", () => {
	const tools = ["edit", "write", "bash", "mcp__fixture__lookup"];
	for (const [mode, approvals] of [
		["approval-required", [true, true, true, true]],
		["auto-accept-edits", [false, false, true, true]],
		["auto", [false, false, false, true]],
		["full-access", [false, false, false, false]],
		["unknown", [true, true, true, true]],
	]) assert.deepEqual(tools.map((tool) => needsBotApproval(mode, tool)), approvals);
});

test("automatic execution still freezes input and rejects duplicates or cancelled turns", async () => {
	let active = { sessionId: "session", turn: turn(), workspace: "/workspace", mode: "auto" };
	const sent = [], executed = [];
	const gate = botApprovalGate((message) => sent.push(message), () => active, 256 * 1024);
	const tool = { name: "bash", execute(id, args, signal) {
		assert.ok(Object.isFrozen(args));
		assert.equal(signal.aborted, false);
		executed.push(id);
		return { isError: false };
	} };
	assert.equal((await gate.execute(tool, "one", { command: "true" })).isError, false);
	assert.equal((await gate.execute(tool, "one", { command: "false" })).isError, true);
	active.turn.skills.abort();
	assert.equal((await gate.execute(tool, "two", { command: "true" })).isError, true);
	assert.deepEqual(executed, ["one"]);
	assert.deepEqual(sent, []);
});
