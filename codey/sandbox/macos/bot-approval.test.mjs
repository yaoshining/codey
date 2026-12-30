import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { McpClient, McpConnectionClosedError, McpError, McpHttpError, McpInitializeRejectedError, McpTimeoutError } from "@earendil-works/pi-mcp";
import { runSandboxAcp } from "./acp.mjs";
import { botApprovalGate, needsBotApproval } from "./bot-approval.mjs";
import { BotMcpStartupError, connectBotMcp } from "./bot-mcp.mjs";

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

test("classifies startup failures without disclosing upstream messages or data", async (t) => {
	const server = { name: "fixture", endpoint: "http://127.0.0.1/mcp" };
	const signal = new AbortController().signal;
	const secret = "not-for-the-ACP-client";
	const cases = [
		[new McpTimeoutError(10), "timeout", true],
		[new McpConnectionClosedError(secret), "disconnected", true],
		[new TypeError(secret, { cause: new AggregateError([Object.assign(new Error(secret), { code: "ECONNREFUSED" })]) }), "disconnected", true],
		[new McpError(-32603, secret, { secret }), "protocol_error", false],
		[new McpHttpError(200, secret), "protocol_error", false],
		...[400, 401, 403, 404, 408, 429, 502, 503].map((status) => [
			new McpHttpError(status, secret, secret), "http_error", status === 408 || status === 429 || status >= 500, status,
		]),
		[new McpInitializeRejectedError(secret, new McpError(-32601, secret), new McpHttpError(503, secret)), "http_error", true, 503],
		[new McpInitializeRejectedError(secret, new McpError(-32601, secret), new McpConnectionClosedError(secret)), "disconnected", true],
		[new McpInitializeRejectedError(secret, new McpHttpError(400, secret), new McpError(-32601, secret)), "http_error", false, 400],
	];
	let nextError;
	t.mock.method(McpClient.prototype, "connect", async () => { throw nextError; });
	for (const [error, reason, retryable, httpStatus] of cases) {
		nextError = error;
		await assert.rejects(connectBotMcp([server], signal), (failure) => {
			assert.ok(failure instanceof BotMcpStartupError);
			assert.equal(failure.code, -32010);
			assert.equal(failure.message, "Could not connect to MCP server.");
			assert.deepEqual(failure.data, {
				kind: "mcp_startup_failed", serverIndex: 0, serverName: "t3-code", isBuiltinGateway: true, stage: "initialize", reason, retryable,
				...(httpStatus === undefined ? {} : { httpStatus }),
			});
			return true;
		});
	}
});

test("redacts unsafe server names from startup errors", () => {
	const signal = new AbortController().signal;
	const names = [
		"https://localhost/mcp", "local/path", "bad\n", "-leading", "Authorization", "X-Api-Key", "Cookie", "Set-Cookie",
		"proxy-authorization", "x-auth-token", "Bearer-private", "token=private", "key=private", "client-secret",
		"prefix-sk-secret", "ghp_secret", "glpat-secret", "xoxb-private", "69c07ed74b984f1a956bd0a6",
		"AKUzPsDJY0dqWM3gNofDAUNfow", "Q6mz-f9B_xV3e", "abc123_456def", "A".repeat(41), undefined,
	];
	const endpoint = "http://127.0.0.1/mcp/up/external";
	for (const name of names) {
		const error = new BotMcpStartupError({ name, endpoint }, 2, "connect", new Error(), signal);
		assert.equal(error.data.serverName, "external-mcp");
		assert.equal(error.data.serverIndex, 2);
		assert.equal(error.data.isBuiltinGateway, false);
	}
	const name = "safe.gateway_1";
	const failure = (server) => new BotMcpStartupError(server, 0, "connect", new Error(), signal).data.serverName;
	assert.equal(failure({ name, endpoint }), name);
	assert.equal(failure({ name, endpoint, headers: { authorization: `Bearer ${name}` } }), "external-mcp");
	assert.equal(failure({ name, endpoint: "http://127.0.0.1/mcp" }), "t3-code");
});

test("closes every attempted client on tool validation failure and retries with new clients", async (t) => {
	const opened = [];
	const closed = [];
	const server = (name) => ({ name, endpoint: `http://127.0.0.1/mcp/up/${name}` });
	const servers = ["first", "second", "third"].map(server);
	const signal = new AbortController().signal;
	let invalid = true;
	t.mock.method(McpClient.prototype, "connect", async function () {
		opened.push(this);
		return { protocolVersion: "2025-03-26" };
	});
	t.mock.method(McpClient.prototype, "listTools", async function () {
		const properties = invalid && this === opened[1] ? { "unsupported<": { type: "string" } } : {};
		return [{ name: "lookup", inputSchema: { type: "object", properties } }];
	});
	t.mock.method(McpClient.prototype, "close", async function () { closed.push(this); });
	await assert.rejects(connectBotMcp(servers, signal), (error) => {
		assert.ok(error instanceof BotMcpStartupError);
		assert.deepEqual(error.data, {
			kind: "mcp_startup_failed", serverIndex: 1, serverName: "second", isBuiltinGateway: false, stage: "tool_validation",
			reason: "tool_validation_failed", retryable: false,
		});
		return true;
	});
	assert.equal(opened.length, 2);
	assert.deepEqual(closed, opened);
	invalid = false;
	const recovered = await connectBotMcp(servers, signal);
	assert.deepEqual(recovered.tools.map(({ name }) => name), ["mcp__first__lookup", "mcp__second__lookup", "mcp__third__lookup"]);
	assert.equal(new Set(opened).size, 5);
	await recovered.close();
	assert.deepEqual(closed, opened);
});

function acpFixture(t, options) {
	const input = new PassThrough();
	const stdout = new PassThrough();
	let nextId = 0;
	let receive;
	const done = runSandboxAcp({
		...options, input, stdout,
		wireWrite(line) {
			const response = JSON.parse(line);
			if (response.id === nextId) receive(response);
		},
	});
	t.after(async () => { input.end(); await done; });
	return async (method, params) => {
		const response = new Promise((resolve) => { receive = resolve; });
		input.write(JSON.stringify({ jsonrpc: "2.0", id: ++nextId, method, params }) + "\n");
		const result = await response;
		await setImmediate();
		return result;
	};
}

for (const metadataOnly of [false, true]) {
	test(`ACP distinguishes missing credentials from an empty catalog (discovery: ${metadataOnly})`, { timeout: 5000 }, async (t) => {
		let models = [];
		let checkedAuth;
		const home = realpathSync(process.cwd());
		const workspace = join(home, "codey");
		const runtime = {
			getAvailableSnapshot: () => [], getModels: () => models, getProviders: () => [{ id: "fixture" }],
			getError: () => undefined, hasConfiguredAuth: () => false, checkAuth: async () => checkedAuth,
		};
		const request = acpFixture(t, {
			home,
			...(metadataOnly ? {} : { allowedSkills: new Map(), permissionCeiling: "read-only" }),
			prepare: async () => ({ workspace, runtime, managedProviders: new Map() }),
		});
		assert.ok((await request("initialize", {
			protocolVersion: 1, clientInfo: { name: metadataOnly ? "t3-code-provider-test" : "fixture" },
		})).result);
		const params = { cwd: workspace, mcpServers: [] };
		const empty = await request("session/new", params);
		assert.equal(empty.error.code, -32011);
		assert.deepEqual(empty.error.data, { kind: "model_unavailable" });

		models = [{ provider: "fixture", id: "model" }];
		checkedAuth = { type: "api_key" };
		assert.equal((await request("session/new", params)).error.code, -32011);

		checkedAuth = undefined;
		const unauthenticated = await request("session/new", params);
		assert.equal(unauthenticated.error.code, -32000);
		assert.match(unauthenticated.error.message, /\/login/);
	});
}

test("ACP keeps the old session on setup failure and the new session on retirement failure", { timeout: 5000 }, async (t) => {
	const root = mkdtempSync(join(realpathSync(process.cwd()), ".acp-test-"));
	const home = join(root, "home");
	const workspace = join(root, "workspace");
	mkdirSync(home);
	mkdirSync(workspace);
	const opened = [], closed = [], disposed = [];
	let failSetup = false;
	let originalPath;
	let selectedSession;
	const model = { provider: "fixture", id: "model", name: "Fixture" };
	t.mock.method(McpClient.prototype, "connect", async function () {
		opened.push(this);
		return { protocolVersion: "2025-03-26" };
	});
	t.mock.method(McpClient.prototype, "listTools", async () => []);
	t.mock.method(McpClient.prototype, "close", async function () { closed.push(this); });
	const blockRelease = (path) => mkdirSync(join(`${path}.lock`, "fixture"));
	const request = acpFixture(t, {
		home, allowedSkills: new Map(), permissionCeiling: "read-only",
		prepare: async () => ({
			workspace, model, managedProviders: new Map(),
			runtime: {
				getAvailableSnapshot: () => [model], hasConfiguredAuth: () => false,
				getProvider: () => ({ id: model.provider }), checkAuth: async () => undefined,
			},
			async createSession(manager) {
				const path = manager.getSessionFile();
				originalPath ??= path;
				if (failSetup) {
					blockRelease(path);
					throw new Error("session creation failed");
				}
				selectedSession = { sessionManager: manager, model, dispose: () => disposed.push(path) };
				return { session: selectedSession };
			},
		}),
	});
	t.after(() => rmSync(root, { recursive: true, force: true }));
	assert.ok((await request("initialize", { protocolVersion: 1 })).result);
	const params = { cwd: workspace, mcpServers: [{ type: "http", name: "gateway", url: "http://127.0.0.1/mcp" }] };
	const { result: original } = await request("session/new", params);
	const selectModel = (sessionId) => request("session/set_config_option", { sessionId, configId: "model", value: "not-found" });

	failSetup = true;
	assert.equal((await request("session/new", params)).error.code, -32603);
	assert.deepEqual(disposed, []);
	assert.deepEqual(closed, [opened[1]]);
	assert.equal((await selectModel(original.sessionId)).error.message, "Model is unavailable.");

	failSetup = false;
	blockRelease(originalPath);
	const { result: replacement } = await request("session/new", params);
	assert.notEqual(replacement.sessionId, original.sessionId);
	assert.deepEqual(disposed, [originalPath]);
	assert.deepEqual(closed, [opened[1], opened[0]]);
	assert.equal((await selectModel(original.sessionId)).error.message, "Unknown Codey ACP session.");
	assert.equal((await selectModel(replacement.sessionId)).error.message, "Model is unavailable.");

	const prompt = { sessionId: replacement.sessionId, prompt: [{ type: "text", text: "hello" }] };
	assert.equal((await request("session/prompt", prompt)).error.code, -32000);
	selectedSession.model = undefined;
	const unselected = await request("session/prompt", prompt);
	assert.equal(unselected.error.code, -32011);
	assert.deepEqual(unselected.error.data, { kind: "model_unavailable" });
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
