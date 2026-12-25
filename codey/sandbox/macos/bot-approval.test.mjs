import assert from "node:assert/strict";
import { test } from "node:test";
import { botApprovalGate } from "./bot-approval.mjs";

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
