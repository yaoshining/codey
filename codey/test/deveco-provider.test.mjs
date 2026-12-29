import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, readFileSync, existsSync, chmodSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeContext } from "../../packages/ai/src/utils/transcript.ts";
import test from "node:test";
import {
	cachedDevecoModels, configuredDevecoProvider, createDevecoOAuth, createDevecoProvider, defaultDevecoProfile, parseDevecoProfile, normalizeDevecoRequest,
} from "../extensions/deveco-provider.mjs";
import { codeyVersion } from "../version.mjs";

const config = {
	loginBaseUrl: "https://oauth-login.cloud.huawei.com",
	modelBaseUrl: "https://approved-models.huawei.com/v1",
	catalogFormat: "openai",
	models: [{
		id: "authorized-model", name: "Authorized test model", reasoning: false, input: ["text"],
		contextWindow: 8192, maxTokens: 1024, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	}],
};
const profile = parseDevecoProfile(JSON.stringify(config));
const syntheticJwt = "e30." + Buffer.from(JSON.stringify({ userId: "synthetic-user", userName: "Synthetic User", exp: 4102444800 })).toString("base64url") + ".signature";
const jwtCheckResponse = (overrides = {}) => Response.json({
	status: true, userInfo: { accessToken: "synthetic-access", refreshToken: "synthetic-refresh", nationalCode: "CN", realName: true, ...overrides },
});
const saved = {
	type: "oauth", access: "synthetic-access", refresh: syntheticJwt, expires: Date.now() + 3600000,
	devecoBinding: profile.binding, devecoLoginId: "synthetic-login",
};
const signal = new AbortController().signal;

test("default profile targets the real DevEco gateway with the catalog version query", () => {
	const defaults = parseDevecoProfile(JSON.stringify({
		models: [{ ...config.models[0], id: "DeepSeek-V4.1-Flash-1214", reasoning: true, contextWindow: 1000000, maxTokens: 131072 }],
	}));
	assert.equal(defaults.loginBaseUrl, "https://cn.devecostudio.huawei.com");
	assert.equal(defaults.modelBaseUrl, "https://cn.devecostudio.huawei.com/sse/codeGenie/maas/v2");
	assert.equal(defaults.catalogEndpoint, `https://cn.devecostudio.huawei.com/codeGenie/modelConfig?localVersion=0&pluginVersion=CLI.${codeyVersion}`);
	assert.equal(defaults.queueEndpoint, "https://cn.devecostudio.huawei.com/sse/codeGenie/exitSessionQueue");
	assert.equal(defaults.catalogFormat, "deveco-model-config");
	assert.equal(defaults.appId, "1008");
});

test("DevEco registers without a profile while explicit profile metadata remains validated", () => {
	const provider = configuredDevecoProvider({});
	assert.equal(provider.id, "deveco");
	assert.equal(provider.name, "Huawei DevEco");
	assert.deepEqual(provider.getModels(), []);
	assert.equal(provider.auth.oauth.loginLabel, "Sign in with Huawei account");
	assert.throws(() => provider.streamSimple({ id: "unverified" }, {}, {}), /not authorized/);
	assert.throws(() => parseDevecoProfile(JSON.stringify({ discover: true })), /capability/);
	for (const base of ["https://huawei.com.evil.test/v1", "http://approved-models.huawei.com/v1", "https://user@approved-models.huawei.com/v1", "https://approved-models.huawei.com/v1?secret=1"]) {
		assert.throws(() => parseDevecoProfile(JSON.stringify({ ...config, modelBaseUrl: base })), /Huawei service URL/);
	}
	assert.throws(() => parseDevecoProfile(JSON.stringify({ ...config, loginBaseUrl: "https://evil.test" })), /Huawei service URL/);
	assert.throws(() => parseDevecoProfile(JSON.stringify({ ...config, appId: "not valid!" })), /application ID/);
	assert.throws(() => parseDevecoProfile(JSON.stringify({ ...config, callbackPorts: [] })), /callback ports/);
	assert.throws(() => parseDevecoProfile(JSON.stringify({ ...config, catalogFormat: "weird" })), /catalog protocol/);
	assert.throws(() => parseDevecoProfile(JSON.stringify({ ...config, models: [] })), /capability/);
});

// A browser callback that hits the real loopback server the login flow starts.
function loopbackInteraction() {
	let authUrl;
	return {
		signal,
		get authUrl() { return authUrl; },
		notify(event) {
			const url = new URL(event.url);
			authUrl = url;
			const callback = new URL(`http://127.0.0.1:${url.searchParams.get("port")}/callback`);
			callback.searchParams.set("code", url.searchParams.get("code"));
			callback.searchParams.set("tempToken", "mock-temp-token");
			callback.searchParams.set("siteId", "1");
			void fetch(callback.href);
		},
		prompt() { return new Promise(() => {}); },
	};
}

// A manual paste that bypasses the loopback server (e.g. over SSH).
function manualInteraction({ wrongCode = false, quit, siteId = "1" } = {}) {
	let authUrl;
	let pasted;
	return {
		signal,
		get authUrl() { return authUrl; },
		notify(event) {
			const url = new URL(event.url);
			authUrl = url;
			const callback = new URL(`http://127.0.0.1:${url.searchParams.get("port")}/callback`);
			callback.searchParams.set("code", wrongCode ? "wrong-secret" : url.searchParams.get("code"));
			if (quit) callback.searchParams.set("quit", quit);
			callback.searchParams.set("tempToken", "mock-temp-token");
			callback.searchParams.set("siteId", siteId);
			pasted = callback.href;
		},
		prompt({ type }) {
			if (type === "manual_code") return Promise.resolve(pasted);
			return new Promise(() => {});
		},
	};
}

test("login exchanges tempToken -> JWT -> jwToken/check and stores the gateway credential", async () => {
	const calls = [];
	const interaction = loopbackInteraction();
	const oauth = createDevecoOAuth(profile, async (url, options) => {
		calls.push([url, options]);
		if (url.includes("/temptoken/check")) {
			const params = new URL(url).searchParams;
			assert.equal(params.get("tempToken"), "mock-temp-token");
			assert.equal(params.get("site"), "CN");
			assert.equal(params.get("version"), "1.0.0");
			assert.equal(params.get("appid"), "1008");
			assert.equal(options.redirect, "error");
			return new Response(syntheticJwt, { status: 200 });
		}
		if (url.includes("/jwToken/check")) {
			assert.equal(options.headers.jwtToken, syntheticJwt);
			assert.equal(options.headers.refresh, "false");
			return jwtCheckResponse();
		}
		throw new Error("unexpected " + url);
	});
	const credential = await oauth.login(interaction);
	assert.equal(interaction.authUrl.searchParams.get("appid"), "1008");
	assert.ok(Number(interaction.authUrl.searchParams.get("port")) > 0);
	assert.match(interaction.authUrl.searchParams.get("code"), /^[0-9a-f]{32}$/);
	assert.equal(calls.length, 2);
	assert.equal(credential.access, "synthetic-access");
	assert.equal(credential.refresh, syntheticJwt);
	assert.equal(credential.devecoBinding, profile.binding);
	assert.match(credential.devecoLoginId, /^[0-9a-f-]{36}$/);
	assert.equal(credential.devecoUserId, "synthetic-user");
	const relogin = await oauth.login(manualInteraction());
	assert.equal(relogin.devecoUserId, credential.devecoUserId);
	assert.notEqual(relogin.devecoLoginId, credential.devecoLoginId);
	assert.equal(credential.devecoIsRealName, true);
	assert.deepEqual(await oauth.toAuth(credential), { apiKey: "synthetic-access", baseUrl: profile.modelBaseUrl });
});

test("manual paste validates the callback and reports cancellation and region refusals", async () => {
	let called = 0;
	const oauth = createDevecoOAuth(profile, async () => { called++; return jwtCheckResponse(); });
	await assert.rejects(oauth.login(manualInteraction({ wrongCode: true })), /callback mismatch/);
	assert.equal(called, 0);
	await assert.rejects(oauth.login(manualInteraction({ quit: "true" })), /cancelled/);
	assert.equal(called, 0);
	await assert.rejects(oauth.login(manualInteraction({ quit: "access_denied" })), /denied/);
	assert.equal(called, 0);
	await assert.rejects(oauth.login(manualInteraction({ siteId: "2" })), /China-region/);
	assert.equal(called, 0);
});

test("refresh exchanges the stored JWT and preserves the login-scoped binding", async () => {
	const oauth = createDevecoOAuth(profile, async (url, options) => {
		assert.ok(url.includes("/jwToken/check"));
		assert.equal(options.headers.jwtToken, syntheticJwt);
		assert.equal(options.headers.refresh, "true");
		return jwtCheckResponse({ accessToken: "new-access", refreshToken: "rotated-refresh" });
	});
	const renewed = await oauth.refresh(saved, signal);
	assert.equal(renewed.access, "new-access");
	assert.equal(renewed.refresh, syntheticJwt);
	assert.equal(renewed.devecoRefreshToken, "rotated-refresh");
	assert.equal(renewed.devecoLoginId, saved.devecoLoginId);
	let called = 0;
	const strict = createDevecoOAuth(profile, async () => { called++; return jwtCheckResponse(); });
	await assert.rejects(strict.refresh({ ...saved, devecoBinding: "different" }, signal), /do not belong/);
	assert.equal(called, 0);
});

test("toAuth refuses an account that has not completed HUAWEI real-name verification", async () => {
	const oauth = createDevecoOAuth(profile);
	await assert.rejects(oauth.toAuth({ ...saved, devecoIsRealName: false }), /real-name/);
	assert.deepEqual(await oauth.toAuth(saved), { apiKey: "synthetic-access", baseUrl: profile.modelBaseUrl });
});

test("model discovery uses only authorized metadata, preserves login-scoped offline cache and exact origin", async () => {
	let requestCount = 0;
	let stored;
	let streamCall;
	const provider = createDevecoProvider(profile, async (url, options) => {
		requestCount++;
		assert.equal(url, config.modelBaseUrl + "/models");
		assert.equal(options.headers.authorization, "Bearer synthetic-access");
		assert.equal(options.redirect, "error");
		return Response.json({ data: [{ id: "authorized-model" }, { id: "unknown-model" }] });
	}, {
		stream() {},
		streamSimple(model, context, options) { streamCall = [model, context, options]; return "stream"; },
	});
	const context = {
		credential: saved, allowNetwork: true, signal,
		async publish({ persist, update }) { if (persist) stored = persist; update?.(); return true; },
	};
	await provider.refreshModels(context);
	assert.equal(requestCount, 1);
	assert.deepEqual(provider.getModels().map((model) => model.id), ["authorized-model"]);
	assert.equal(provider.getModels()[0].api, "openai-completions");
	assert.equal(provider.filterModels(provider.getModels(), { ...saved, devecoBinding: "wrong" }).length, 0);
	assert.equal(provider.filterModels(provider.getModels(), { ...saved, devecoLoginId: "another-login" }).length, 0);
	assert.equal(provider.streamSimple({ ...provider.getModels()[0], baseUrl: "https://untrusted.test" }, {}, {}), "stream");
	assert.equal(streamCall[0].baseUrl, config.modelBaseUrl);
	await provider.refreshModels({ ...context, allowNetwork: false, stored });
	assert.equal(provider.getModels().length, 1);
	assert.equal(requestCount, 1);
	await provider.refreshModels({ ...context, credential: { ...saved, devecoLoginId: "other-login" }, allowNetwork: false, stored });
	assert.equal(provider.getModels().length, 0);
	assert.equal(requestCount, 1);
});

test("Codey host runtime restores only the authorized same-login catalog without network", (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "codey-deveco-host-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const agent = join(home, ".codey", "agent");
	const workspace = join(root, "workspace");
	const hostDir = join(root, "host");
	mkdirSync(agent, { recursive: true });
	mkdirSync(workspace);
	mkdirSync(hostDir);
	const model = {
		...config.models[0], provider: "deveco", api: "openai-completions", baseUrl: profile.modelBaseUrl,
	};
	writeFileSync(join(agent, "auth.json"), JSON.stringify({ deveco: saved }), { mode: 0o600 });
	writeFileSync(join(agent, "models-store.json"), JSON.stringify({
		deveco: { models: [model], checkedAt: Date.now(), source: profile.binding + ":" + saved.devecoLoginId },
	}), { mode: 0o600 });
	const resolver = new URL("../../packages/coding-agent/src/experimental/source-resolver.ts", import.meta.url);
	const hostModule = new URL("../sandbox/macos/host-model.mjs", import.meta.url);
	const script = `
import assert from "node:assert/strict";
import { Socket } from "node:net";
import { hostModel } from ${JSON.stringify(hostModule.href)};
let attempts = 0;
function blocked() { attempts++; throw new Error("Unexpected network"); }
globalThis.fetch = blocked;
Socket.prototype.connect = blocked;
const result = await hostModel(${JSON.stringify(home)}, ${JSON.stringify(workspace)}, ${JSON.stringify(hostDir)});
assert.equal(result.warning, undefined);
assert.ok(result.managedProviders.has("deveco"));
assert.ok(result.runtime.isUsingOAuth("deveco"));
assert.ok(result.runtime.getAvailableSnapshot().some((model) => model.provider === "deveco" && model.id === "authorized-model"));
assert.equal(attempts, 0);
`;
	const run = spawnSync(process.execPath, ["--import", resolver.href, "--input-type=module", "-e", script], {
		cwd: workspace,
		env: { HOME: home, PATH: process.env.PATH, CODEY_DEVECO_OAUTH_PROFILE: JSON.stringify(config) },
		encoding: "utf8", timeout: 30_000,
	});
	assert.equal(run.status, 0, run.error?.message ?? run.stderr);
});

test("native Pi text and tool-call streaming targets the authorized model endpoint and refuses redirects", async () => {
	const provider = createDevecoProvider(profile);
	const model = { ...config.models[0], provider: "deveco", api: "openai-completions", baseUrl: "https://untrusted.test/v1" };
	const context = normalizeContext({
		messages: [{ role: "user", content: "Read the synthetic fixture", timestamp: Date.now() }],
		tools: [{ name: "fixture_read", description: "Read a synthetic fixture", parameters: {
			type: "object", properties: { filename: { type: "string" } }, required: ["filename"],
		} }],
	});
	let seen = 0;
	const chunk = (delta, finish_reason = null) => ({
		id: "synthetic-completion", object: "chat.completion.chunk", created: 1700000000,
		model: model.id, choices: [{ index: 0, delta, finish_reason }],
	});
	const events = [
		chunk({ role: "assistant", content: "Inspecting." }),
		chunk({ tool_calls: [{ index: 0, id: "synthetic-call", type: "function",
			function: { name: "fixture_read", arguments: '{"filename":"fixture.txt"}' } }] }),
		chunk({}, "tool_calls"),
	];
	const result = await provider.streamSimple(model, context, {
		apiKey: "synthetic-access", maxRetries: 0, fetch: async (input, init) => {
			const req = new Request(input, init);
			assert.equal(req.url, config.modelBaseUrl + "/chat/completions");
			assert.equal(req.redirect, "error");
			assert.equal(req.headers.get("authorization"), "Bearer synthetic-access");
			const body = await req.json();
			assert.equal(body.model, model.id);
			assert.equal(body.tools[0].function.name, "fixture_read");
			seen++;
			return new Response(events.map((event) => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n", {
				headers: { "content-type": "text/event-stream" },
			});
		},
	}).result();
	assert.equal(seen, 1);
	assert.equal(result.stopReason, "toolUse", result.errorMessage);
	assert.ok(result.content.some((block) => block.type === "text" && block.text === "Inspecting."));
	assert.ok(result.content.some((block) => block.type === "toolCall" && block.name === "fixture_read" &&
		block.arguments.filename === "fixture.txt"));
});

test("the normal Codey CLI lists configured DevEco cached models offline without secrets or network", (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "codey-deveco-cli-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const agent = join(home, ".codey", "agent");
	const workspace = join(root, "workspace");
	mkdirSync(agent, { recursive: true });
	mkdirSync(workspace);
	const model = { ...config.models[0], provider: "deveco", api: "openai-completions", baseUrl: profile.modelBaseUrl };
	writeFileSync(join(agent, "auth.json"), JSON.stringify({ deveco: saved }), { mode: 0o600 });
	writeFileSync(join(agent, "models-store.json"), JSON.stringify({
		deveco: { models: [model], checkedAt: Date.now(), source: profile.binding + ":" + saved.devecoLoginId },
	}), { mode: 0o600 });
	const guard = join(root, "no-network.mjs");
	writeFileSync(guard, 'import { Socket } from "node:net"; Socket.prototype.connect = () => { throw new Error("Unexpected network"); }; globalThis.fetch = () => { throw new Error("Unexpected network"); };');
	const entry = new URL("../bin/codey", import.meta.url);
	const run = spawnSync(fileURLToPath(entry), ["--list-models", "deveco", "--offline", "--no-session", "--no-tools", "--no-mcp"], {
		cwd: workspace,
		env: { HOME: home, PATH: process.env.PATH, CODEY_CODING_AGENT_DIR: agent,
			CODEY_DEVECO_OAUTH_PROFILE: JSON.stringify(config), NODE_OPTIONS: `--import=${guard}`, TERM: "dumb", NO_COLOR: "1" },
		encoding: "utf8", timeout: 30_000,
	});
	assert.equal(run.status, 0, run.error?.message ?? run.stderr);
	assert.match(run.stdout, /deveco/);
	assert.match(run.stdout, /authorized-model/);
	assert.doesNotMatch(run.stdout + run.stderr, /synthetic-access|synthetic-refresh/);
});


test("Codey CLI auth recognizes DevEco before extensions, without exposing credentials or enabling other providers", (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "codey-deveco-auth-cli-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "home");
	const agent = join(home, ".codey", "agent");
	const workspace = join(root, "workspace");
	mkdirSync(agent, { recursive: true });
	mkdirSync(workspace);
	const guard = join(root, "no-network.mjs");
	writeFileSync(guard, 'import { Socket } from "node:net"; Socket.prototype.connect = () => { throw new Error("Unexpected network"); }; globalThis.fetch = () => { throw new Error("Unexpected network"); };');
	const entry = fileURLToPath(new URL("../bin/codey", import.meta.url));
	const env = { HOME: home, PATH: process.env.PATH, CODEY_CODING_AGENT_DIR: agent,
		CODEY_DEVECO_OAUTH_PROFILE: JSON.stringify(config), NODE_OPTIONS: `--import=${guard}`, TERM: "dumb", NO_COLOR: "1" };
	const check = (provider, overrides = {}, flags = []) => {
		const run = spawnSync(entry, ["auth", "check", "--provider", provider, "--no-refresh", "--json", "--offline", ...flags], {
			cwd: workspace, env: { ...env, ...overrides }, encoding: "utf8", timeout: 30_000,
		});
		assert.equal(run.error, undefined);
		assert.doesNotMatch(run.stdout + run.stderr, /synthetic-access|synthetic-refresh/);
		return JSON.parse(run.stdout);
	};
	assert.deepEqual(check("deveco"), { status: "not_ready", provider: "deveco", reason: "credentials_not_configured" });
	assert.equal(check("deveco", { CODEY_DEVECO_OAUTH_PROFILE: "" }).reason, "credentials_not_configured");
	writeFileSync(join(agent, "auth.json"), JSON.stringify({ deveco: saved }), { mode: 0o600 });
	assert.deepEqual(check("deveco"), { status: "ready", provider: "deveco", authType: "oauth" });
	assert.deepEqual(check("openai"), check("openai", { CODEY_DEVECO_OAUTH_PROFILE: "" }));
	const mismatched = { CODEY_DEVECO_OAUTH_PROFILE: JSON.stringify({ ...config, appId: "12345" }) };
	assert.equal(check("deveco", mismatched).status, "invalid");
	assert.equal(check("deveco", mismatched, ["--credentials"]).credentials, undefined);
	assert.equal(check("deveco", { CODEY_DEVECO_OAUTH_PROFILE: "{" }).status, "invalid");
	for (const name of ["DevEco", " Huawei DevEco "]) {
		const login = spawnSync(entry, ["auth", "login", name, "--offline"], { cwd: workspace, env: { ...env, CODEY_DEVECO_OAUTH_PROFILE: "" }, encoding: "utf8", timeout: 30000 });
		assert.match(login.stderr, /requires an interactive terminal/);
		assert.doesNotMatch(login.stderr, /Unknown provider/);
	}
	const help = spawnSync(entry, ["auth", "login", "deveco", "--help"], { cwd: workspace,
		env: { ...env, CODEY_DEVECO_OAUTH_PROFILE: "{" }, encoding: "utf8", timeout: 30000 });
	assert.equal(help.status, 0, help.stderr);
	assert.match(help.stdout, /Usage:/);
});

const gatewayProfile = parseDevecoProfile(JSON.stringify({
	...config, catalogFormat: "deveco-model-config",
	catalogEndpoint: "https://approved-models.huawei.com/modelConfig?localVersion=0",
}));
const gatewayCredential = { ...saved, devecoBinding: gatewayProfile.binding };
const nestedCatalog = { code: 200, body: { inner_models: [{ model_configs: [
	{ model_id: "authorized-model", context_window: 4096, output: "512",
		input_modalities: ["text", "image"], thinking_mode: "on" },
	{ model_id: "unapproved-model", context_window: 80000, output: 1000, input_modalities: ["text"] },
] }] } };

test("native DevEco catalog maps nested wire capabilities without enabling unknown models", async () => {
	assert.notEqual(gatewayProfile.binding, profile.binding);
	assert.throws(() => parseDevecoProfile(JSON.stringify({
		...config, catalogFormat: "deveco-model-config",
		catalogEndpoint: "https://approved-models.huawei.com.evil.example/modelConfig",
	})), /Huawei service URL/);
	let stored;
	const provider = createDevecoProvider(gatewayProfile, async (url, init) => {
		assert.equal(url, gatewayProfile.catalogEndpoint);
		assert.equal(init.redirect, "error");
		assert.equal(init.headers.authorization, "Bearer synthetic-access");
		return Response.json(nestedCatalog);
	});
	const context = { credential: gatewayCredential, signal, allowNetwork: true,
		async publish({ persist, update }) { if (persist) stored = persist; update?.(); return true; } };
	await provider.refreshModels(context);
	assert.equal(provider.getModels().length, 1);
	const [model] = provider.getModels();
	assert.equal(model.id, "authorized-model");
	assert.equal(model.contextWindow, 4096);
	assert.equal(model.maxTokens, 512);
	assert.deepEqual(model.input, ["text"]);
	assert.equal(model.reasoning, false);
	const cold = createDevecoProvider(gatewayProfile, async () => { throw new Error("unexpected network"); });
	await cold.refreshModels({ ...context, allowNetwork: false, stored });
	assert.equal(cold.getModels()[0].contextWindow, 4096);
	assert.equal(cold.getModels()[0].maxTokens, 512);
	assert.deepEqual(cold.filterModels(cold.getModels(), saved), []);
});

test("native DevEco rejects bad or unauthorized catalogs instead of inventing models", async () => {
	const context = { credential: gatewayCredential, signal, allowNetwork: true,
		async publish({ update }) { update?.(); return true; } };
	const forbidden = createDevecoProvider(gatewayProfile, async () => Response.json({
		error: { type: "permission_error", code: "insufficient_scope", message: "secret" },
	}, { status: 403 }));
	await assert.rejects(forbidden.refreshModels(context), (error) =>
		/HTTP 403, business insufficient_scope, permission_error/.test(error.message) && !error.message.includes("secret"));
	assert.deepEqual(forbidden.getModels(), []);
	const corrupt = createDevecoProvider(gatewayProfile, async () => Response.json({ code: 403, body: {} }));
	await assert.rejects(corrupt.refreshModels(context), /business 403/);
	assert.deepEqual(corrupt.getModels(), []);
	const incomplete = createDevecoProvider(gatewayProfile, async () => Response.json({
		code: 200, body: { inner_models: [{ model_configs: [{ model_id: "authorized-model", context_window: 4096,
				output: "512trailing", input_modalities: ["text"] }] }] },
	}));
	await incomplete.refreshModels(context);
	assert.deepEqual(incomplete.getModels(), []);
});

test("native direct gateway uses Pi SSE without an agent process or proxy", async () => {
	const provider = createDevecoProvider(gatewayProfile);
	const model = { ...config.models[0], provider: "deveco", api: "openai-completions", baseUrl: gatewayProfile.modelBaseUrl };
	const messages = normalizeContext({ messages: [{ role: "user", content: "Hi", timestamp: Date.now() }] });
	const result = await provider.streamSimple(model, messages, {
		apiKey: "synthetic-access", maxRetries: 0,
		fetch: async (input, init) => {
			const req = new Request(input, init);
			assert.equal(req.url, gatewayProfile.modelBaseUrl + "/chat/completions");
			assert.equal(req.redirect, "error");
			assert.equal(req.headers.get("authorization"), "Bearer synthetic-access");
			assert.equal(req.headers.get("accept"), "text/event-stream");
			assert.match(req.headers.get("chat-id"), /^[0-9a-f]{32}$/);
			assert.match(req.headers.get("x-deveco-client"), /^codey@/);
			assert.match(req.headers.get("user-agent"), /^Codey\//);
			assert.equal(req.headers.get("x-deveco-improvement-enabled"), "false");
			assert.match(req.headers.get("x-deveco-task"), /^msg_[0-9a-f]{26}$/);
			const body = await req.json();
			assert.equal(body.stream, true);
			assert.equal(body.model, model.id);
			assert.equal(body.max_tokens, 1024);
			assert.equal(body.max_completion_tokens, undefined);
			assert.equal(body.store, undefined);
			const event = { id: "fixture", object: "chat.completion.chunk", created: 1700000000, model: model.id,
				choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }] };
			return new Response("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n", {
				headers: { "content-type": "text/event-stream" },
			});
		},
	}).result();
	assert.equal(result.stopReason, "stop", result.errorMessage);
	assert.ok(result.content.some((block) => block.type === "text" && block.text === "ok"));
});


function mockGatewayTransport(profile = gatewayProfile, fetchImpl) {
	let opts;
	const provider = createDevecoProvider(profile, fetchImpl, {
		stream(_model, _context, options) { opts = options; return options; },
		streamSimple(_model, _context, options) { opts = options; return options; },
	});
	const model = { ...config.models[0], provider: "deveco", api: "openai-completions", baseUrl: profile.modelBaseUrl };
	function start(options) { return provider.streamSimple(model, {}, options); }
	async function send(options = opts) {
		return options.fetch(profile.modelBaseUrl + "/chat/completions", {
			method: "POST", headers: { authorization: "Bearer synthetic-access",
				"x-deveco-session": "untrusted-external", "x-deveco-client": "deveco-code@stolen", "user-agent": "spoof", "x-deveco-agent": "external", "x-deveco-improvement-enabled": "true" },
			body: JSON.stringify({ model: model.id, stream: true }),
		});
	}
	return { start, send };
}

const toSse = (data) => new Response(data, { status: 200, headers: { "content-type": "text/event-stream" } });
const okEvent = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';
const capacityEvent = 'data: {"error":{"type":"ModelServiceRateLimit","code":"403","message":"busy"}}\n\n';

test("DevEco binds opaque session/chat IDs, uses own identity and different task IDs per turn", async () => {
	const seen = [];
	const gateway = mockGatewayTransport(gatewayProfile, async (_url, init) => {
		seen.push(Object.fromEntries(init.headers));
		return toSse(okEvent);
	});
	const first = gateway.start({ sessionId: "/private/user/session-A" });
	await (await gateway.send(first)).text();
	await (await gateway.send(first)).text();
	await (await gateway.send(gateway.start({sessionId: "/private/user/session-A"}))).text();
	await (await gateway.send(gateway.start({sessionId: "/private/user/session-B"}))).text();
	await (await gateway.send(gateway.start({sessionId: "/private/user/session-A", disableContinuation: true}))).text();
	assert.equal(seen[0]["session-id"], seen[1]["session-id"]);
	assert.equal(seen[0]["session-id"], seen[2]["session-id"]);
	assert.match(seen[0]["session-id"], /^ses_[a-f0-9]{26}$/);
	assert.equal(seen[0]["chat-id"], seen[2]["chat-id"]);
	assert.equal(seen[0]["x-deveco-task"], seen[1]["x-deveco-task"]);
	assert.notEqual(seen[0]["x-deveco-task"], seen[2]["x-deveco-task"]);
	assert.notEqual(seen[0]["session-id"], seen[3]["session-id"]);
	assert.equal(seen[4]["session-id"], undefined);
	assert.equal(seen[4]["x-deveco-session"], undefined);
	assert.ok(seen.every(h => /^codey@/.test(h["x-deveco-client"]) && /^Codey\//.test(h["user-agent"]) && h["x-deveco-agent"] === undefined && h["x-deveco-improvement-enabled"] === "false" && h.lang === "en"));
	assert.ok(!JSON.stringify(seen).includes("/private/user"));
});

test("DevEco maps only initial typed service capacity error to bounded Pi retry scheduling", async () => {
	let n = 0;
	const gateway = mockGatewayTransport(gatewayProfile, async () => {
		n++;
		if (n <= 4) return toSse(": heartbeat\n\n" + capacityEvent);
		if (n === 5) return toSse(okEvent + capacityEvent);
		if (n === 6) return toSse('data: {"error":{"type":"AuthorizationError","code":"403"}}\n\n');
		return Response.json({ error: "forbidden" }, { status: 403 });
	});
	const opts = gateway.start({ sessionId:"fake", maxRetries: 10 });
	assert.equal(opts.maxRetries, 3);
	for (const delay of [10, 20, 30, 30]) {
		const result = await gateway.send(opts);
		assert.equal(result.status, 429);
		assert.equal(result.headers.get("retry-after"), String(delay));
		assert.equal(result.headers.get("x-codey-deveco-wire-status"), "200");
		assert.equal((await result.json()).error.type, "ModelServiceRateLimit");
	}
	const midstream = await gateway.send(opts);
	assert.equal(midstream.status, 200);
	const midstreamBody = await midstream.text();
	assert.ok(midstreamBody.startsWith(okEvent));
	assert.match(midstreamBody, /ModelServiceRateLimit/);
	assert.doesNotMatch(midstreamBody, /"message":"busy"/);
	const authEvent = await gateway.send(opts);
	assert.equal(authEvent.status, 400);
	assert.equal(authEvent.headers.get("retry-after"), null);
	assert.match((await authEvent.json()).error.message, /HTTP 200, business 403/);
	assert.equal((await gateway.send(opts)).status, 403);
	assert.equal(gateway.start({maxRetries: 0}).maxRetries, 0);
});

test("gateway refusals report the HTTP and business codes without leaking the upstream payload", async () => {
	const cases = [
		[Response.json({ error: { type: "permission_error", code: "insufficient_scope", message: "private detail" } }, { status: 403 }),
			403, "HTTP 403, business insufficient_scope, permission_error"],
		[toSse('data: {"type":"CreditAccountNotFound","code":403,"message":"private detail"}\n\n'),
			400, "HTTP 200, business 403, CreditAccountNotFound"],
		[toSse('data: {"code":403,"message":"private detail"}\n\n'), 400, "HTTP 200, business 403"],
	];
	for (const [upstream, status, diagnostic] of cases) {
		const gateway = mockGatewayTransport(gatewayProfile, async () => upstream);
		const response = await gateway.send(gateway.start({ maxRetries: 0 }));
		assert.equal(response.status, status);
		assert.equal(response.headers.get("retry-after"), null);
		const body = await response.text();
		assert.ok(body.includes(diagnostic));
		assert.ok(!body.includes("private detail"));
	}
});

test("real DevEco JSON envelope errors surface the business code without a refresh or leaking prose", async () => {
	const cases = [
		[{ errorCode: 4016, errorMsg: "invalid accessToken.", id: "x" }, "authentication_error", "4016"],
		[{ errorCode: 5002, errorMsg: "Request parameter error. authorization is null.", id: "x" }, "authentication_error", "5002"],
		[{ error: { message: "请求异常", type: "BadRequest", code: "400" } }, "invalid_request_error", "400"],
	];
	for (const [upstream, type, code] of cases) {
		const gateway = mockGatewayTransport(gatewayProfile, async () => Response.json(upstream));
		const response = await gateway.send(gateway.start({ maxRetries: 0 }));
		assert.equal(response.status, 400);
		assert.equal(response.headers.get("x-codey-deveco-wire-status"), "200");
		assert.equal(response.headers.get("retry-after"), null);
		const body = await response.json();
		assert.equal(body.error.type, type);
		assert.equal(body.error.code, code);
		assert.ok(body.error.message.includes(`business ${code}`));
		assert.ok(!body.error.message.includes("accessToken") && !body.error.message.includes("authorization") && !body.error.message.includes("请求异常"));
	}
});

test("DevEco queue cleanup only targets explicitly approved same-origin own session on abort", async () => {
	assert.throws(() => parseDevecoProfile(JSON.stringify({
		...config, catalogFormat: "deveco-model-config", catalogEndpoint: gatewayProfile.catalogEndpoint,
		queueEndpoint: "https://another.huawei.com/exit",
	})), /approved model gateway/);
	const qp = parseDevecoProfile(JSON.stringify({...config, catalogFormat: "deveco-model-config",
		catalogEndpoint: gatewayProfile.catalogEndpoint, queueEndpoint: "https://approved-models.huawei.com/exitSessionQueue"}));
	const seen=[];
	const gateway=mockGatewayTransport(qp, async (url,init)=>{
		seen.push([String(url),new Headers(init.headers)]);
		if(String(url).includes("exitSessionQueue")) return Response.json({ok:true});
		return toSse(okEvent);
	});
	const normal=gateway.start({sessionId:"normal"});
	await (await gateway.send(normal)).text();
	assert.equal(seen.length,1);
	const controller=new AbortController();
	const cancelled=gateway.start({sessionId:"cancelled",signal:controller.signal});
	const stream=await gateway.send(cancelled);
	controller.abort();
	await stream.body.cancel(new DOMException("aborted", "AbortError"));
	await new Promise(resolve=>setImmediate(resolve));
	assert.equal(seen.length,3);
	assert.match(seen[2][0], /exitSessionQueue\?modelId=authorized-model$/);
	for(const key of ["session-id","chat-id","x-deveco-task"]) assert.equal(seen[1][1].get(key),seen[2][1].get(key));
	assert.equal(seen[2][1].get("authorization"),"Bearer synthetic-access");
});

test("real Pi SSE adapter surfaces DevEco service capacity without treating it as success or refreshing OAuth", async () => {
	const provider = createDevecoProvider(gatewayProfile);
	const model = { ...config.models[0], provider: "deveco", api: "openai-completions", baseUrl: gatewayProfile.modelBaseUrl };
	const responses=[];
	let calls=0;
	const result=await provider.streamSimple(model, normalizeContext({
		messages:[{role:"user",content:"Hi",timestamp:Date.now()}],
	}), { apiKey:"synthetic-access",maxRetries:0,
		onResponse(response){responses.push(response);},
		fetch:async(input,init)=>{
			calls++;
			assert.equal(new Request(input,init).url,gatewayProfile.modelBaseUrl+"/chat/completions");
			return toSse(capacityEvent);
		}
	}).result();
	assert.equal(calls,1);
	assert.equal(result.stopReason,"error");
	assert.match(result.errorMessage,/ModelServiceRateLimit|model service rate limit/);
	assert.equal(responses[0].status,429);
	assert.equal(responses[0].headers["x-codey-deveco-wire-status"],"200");
});


test("native request conversion preserves tool intent, caps output and keeps original input immutable", () => {
	const model = { id: "authorized-model", maxTokens: 512 };
	const input = { model: model.id, stream: true, messages: [{ role: "developer", content: "instruction" }, { role: "user", content: "Hi" }],
		max_completion_tokens: 1000, max_tokens: 800, store: false, prompt_cache_key: "private", tool_choice: { type: "function", function: { name: "chosen" } },
		tools: [{ type: "function", function: { name: "chosen" } }, { type: "function", function: { name: "other" } }] };
	const result = normalizeDevecoRequest(input, model);
	assert.equal(result.max_tokens, 512);
	assert.equal(result.max_completion_tokens, undefined);
	assert.equal(result.store, undefined);
	assert.equal(result.prompt_cache_key, undefined);
	assert.equal(result.messages[0].role, "system");
	assert.equal(result.tool_choice, "required");
	assert.deepEqual(result.tools, [input.tools[0]]);
	assert.equal(input.messages[0].role, "developer");
	assert.equal(input.tools.length, 2);
	assert.equal(normalizeDevecoRequest({model:model.id,stream:true},model).max_tokens,512);
	assert.throws(() => normalizeDevecoRequest({...input,tool_choice:{type:"function",function:{name:"unknown"}}},model),/cannot honor/);
	assert.throws(() => normalizeDevecoRequest({...input,max_tokens:-1},model),/output token/);
	assert.throws(() => normalizeDevecoRequest({...input,model:"different"},model),/selected model/);
});

test("DevEco request uses separately reported thinking and only advertised effort tiers", () => {
	const model = { id: "authorized-model", maxTokens: 512, reasoning: true, reasoningEfforts: ["low", "high", "max"] };
	const input = { model: model.id, stream: true, reasoning_effort: "medium", chat_template_kwargs: { other: true },
		messages: [{ role: "assistant", content: "literal </think> code" }] };
	const result = normalizeDevecoRequest(input, model);
	assert.equal(result.reasoning_effort, "low");
	assert.deepEqual(result.chat_template_kwargs, { enable_thinking: true, other: true });
	assert.equal(result.messages[0].content, input.messages[0].content);
	assert.deepEqual(input.chat_template_kwargs, { other: true });
	const off = normalizeDevecoRequest({ ...input, reasoning_effort: "off", chat_template_kwargs: { enable_thinking: false } }, model);
	assert.equal(off.reasoning_effort, undefined);
	assert.deepEqual(off.thinking, { type: "disabled" });
	assert.equal(off.chat_template_kwargs.enable_thinking, false);
	assert.throws(() => normalizeDevecoRequest({ ...input, reasoning_effort: "unknown" }, model), /Unsupported DevEco reasoning effort/);
	assert.equal(normalizeDevecoRequest({ model: model.id, stream: true }, { ...model, reasoning: false }).chat_template_kwargs, undefined);
});

test("DevEco nested catalog and offline restore bound reasoning tiers to authorized model", async () => {
	const approved = parseDevecoProfile(JSON.stringify({ ...config, catalogFormat: "deveco-model-config",
		catalogEndpoint: "https://approved-models.huawei.com/modelConfig", models: [{ ...config.models[0],
			reasoning: true, reasoningEfforts: ["low", "high"] }] }));
	const credential = { ...saved, devecoBinding: approved.binding };
	const record = structuredClone(nestedCatalog);
	record.body.inner_models[0].model_configs[0].reasoning_effort = JSON.stringify({ level: ["low", "high", "max", "unknown"], default: "high" });
	let stored;
	const provider = createDevecoProvider(approved, async () => Response.json(record));
	const ctx = { credential, signal, allowNetwork: true, async publish({ persist, update }) { if (persist) stored = persist; update?.(); return true; } };
	await provider.refreshModels(ctx);
	assert.deepEqual(provider.getModels()[0].reasoningEfforts, ["low", "high"]);
	const cold = createDevecoProvider(approved, async () => { throw new Error("unexpected network"); });
	await cold.refreshModels({ ...ctx, allowNetwork: false, stored });
	assert.deepEqual(cold.getModels()[0].reasoningEfforts, ["low", "high"]);
	record.body.inner_models[0].model_configs[0].reasoning_effort = JSON.stringify(["max"]);
	await provider.refreshModels(ctx);
	assert.deepEqual(provider.getModels()[0].reasoningEfforts, []);
	await cold.refreshModels({ ...ctx, allowNetwork: false, stored });
	// A fresh reader cannot resurrect the old approved list after a disjoint catalog.
	const fresh = createDevecoProvider(approved, async () => { throw new Error("unexpected network"); });
	await fresh.refreshModels({ ...ctx, allowNetwork: false, stored });
	assert.deepEqual(fresh.getModels()[0].reasoningEfforts, []);
	assert.throws(() => normalizeDevecoRequest({ model: "authorized-model", stream: true, reasoning_effort: "high" }, fresh.getModels()[0]), /No common approved/);
});

test("real DevEco Pi streamSimple preserves off and approved max, while hiding unapproved extended tiers", async () => {
	const approved = parseDevecoProfile(JSON.stringify({ ...config, catalogFormat: "deveco-model-config",
		catalogEndpoint: "https://approved-models.huawei.com/modelConfig", models: [{ ...config.models[0], reasoning: true,
			reasoningEfforts: ["none", "high", "max"] }] }));
	const credential = { ...saved, devecoBinding: approved.binding };
	const record = structuredClone(nestedCatalog);
	record.body.inner_models[0].model_configs[0].reasoning_effort = JSON.stringify(["none", "high", "xhigh", "max"]);
	const provider = createDevecoProvider(approved, async () => Response.json(record));
	let stored;
	const ctx = { credential, signal, allowNetwork: true, async publish({ persist, update }) { if (persist) stored = persist; update?.(); return true; } };
	await provider.refreshModels(ctx);
	const model = provider.getModels()[0];
	assert.equal(model.thinkingLevelMap.high, "high");
	assert.equal(model.thinkingLevelMap.max, "max");
	assert.equal(model.thinkingLevelMap.xhigh, null);
	assert.equal(model.thinkingLevelMap.medium, null);
	const cold = createDevecoProvider(approved, async () => { throw new Error("unexpected network"); });
	await cold.refreshModels({ ...ctx, allowNetwork: false, stored });
	assert.deepEqual(cold.getModels()[0].thinkingLevelMap, model.thinkingLevelMap);
	for (const reasoning of ["off", "max"]) {
		let invoked = 0;
		const result = await provider.streamSimple(model, normalizeContext({ messages: [{ role: "user", content: "Hi", timestamp: 1 }] }), {
			apiKey: "synthetic-access", maxRetries: 0, reasoning,
			fetch: async (input, init) => {
				invoked++;
				const body = await new Request(input, init).json();
				assert.equal(body.chat_template_kwargs.enable_thinking, reasoning !== "off");
				assert.equal(body.reasoning_effort, reasoning === "off" ? "none" : "max");
				if (reasoning === "off") assert.deepEqual(body.thinking, { type: "disabled" });
				return toSse('data: ' + JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1,
					model: model.id, choices: [{ index: 0, delta: { role: "assistant", content: "answer" }, finish_reason: "stop" }] }) + "\n\ndata: [DONE]\n\n");
			},
		}).result();
		assert.equal(invoked, 1);
		assert.equal(result.stopReason, "stop", result.errorMessage);
	}
});

test("real Pi SSE preserves separately reported DevEco reasoning and answer", async () => {
	const approved = parseDevecoProfile(JSON.stringify({ ...config, catalogFormat: "deveco-model-config",
		catalogEndpoint: "https://approved-models.huawei.com/modelConfig", models: [{ ...config.models[0], reasoning: true }] }));
	const provider = createDevecoProvider(approved);
	const model = { ...config.models[0], reasoning: true, provider: "deveco", api: "openai-completions", baseUrl: approved.modelBaseUrl };
	const result = await provider.streamSimple(model, normalizeContext({ messages: [{ role: "user", content: "Hi", timestamp: 1 }] }), {
		apiKey: "synthetic-access", maxRetries: 0,
		fetch: async (input, init) => {
			const req = new Request(input, init);
			assert.equal((await req.json()).chat_template_kwargs.enable_thinking, true);
			const chunk = (delta, finish_reason = null) => ({ id: "fixture", object: "chat.completion.chunk", created: 1,
				model: model.id, choices: [{ index: 0, delta, finish_reason }] });
			return toSse([chunk({ role: "assistant", reasoning_content: "synthetic thought" }), chunk({ content: "answer" }, "stop")]
				.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n");
		},
	}).result();
	assert.equal(result.stopReason, "stop", result.errorMessage);
	assert.ok(result.content.some(block => block.type === "thinking" && block.thinking === "synthetic thought"));
	assert.ok(result.content.some(block => block.type === "text" && block.text === "answer"));
});

test("DevEco recognizes explicit initial context overflow without retry or auth refresh", async () => {
	const overflow = 'data: {"error":{"type":"OverLimitRequestBody","code":"400","message":"private detail"}}\n\n';
	let n=0;
	const gateway=mockGatewayTransport(gatewayProfile,async()=>toSse(n++===0?overflow:okEvent+overflow));
	const opts=gateway.start({maxRetries:0});
	const first=await gateway.send(opts);
	assert.equal(first.status,400);
	assert.equal(first.headers.get("x-codey-deveco-wire-status"),"200");
	const error=(await first.json()).error;
	assert.equal(error.code,"context_length_exceeded");
	assert.ok(!error.message.includes("private detail"));
	const second=await gateway.send(opts);
	assert.equal(second.status,200);
	const midstreamBody = await second.text();
	assert.ok(midstreamBody.startsWith(okEvent));
	assert.match(midstreamBody, /OverLimitRequestBody/);
	assert.doesNotMatch(midstreamBody, /private detail/);
});


test("discovered model bounds survive forged caller records and catalog authorization loss", async () => {
	let deny=false;
	let stored;
	let sent;
	const provider=createDevecoProvider(gatewayProfile,async()=>deny?Response.json({}, {status:403}):Response.json(nestedCatalog),{
		streamSimple(model){sent=model;return model;},stream(model){sent=model;return model;}
	});
	const context={credential:gatewayCredential,signal,allowNetwork:true,async publish({persist,update}){if(persist)stored=persist;update?.();return true;}};
	await provider.refreshModels(context);
	const forged={...provider.getModels()[0],maxTokens:999999,contextWindow:999999,baseUrl:"https://bad.example"};
	assert.equal(provider.filterModels([forged],gatewayCredential)[0].maxTokens,512);
	provider.streamSimple(forged,{},{});
	assert.equal(sent.maxTokens,512);
	assert.equal(sent.baseUrl,gatewayProfile.modelBaseUrl);
	assert.throws(()=>provider.stream({...forged,id:"unknown"},{},{}),/not authorized/);
	const cold=createDevecoProvider(gatewayProfile);
	await cold.refreshModels({...context,allowNetwork:false,stored:{...stored,models:[null,{...forged,maxTokens:undefined}]}});
	assert.deepEqual(cold.getModels(),[]);
	deny=true;
	await assert.rejects(provider.refreshModels(context),/HTTP 403/);
	assert.deepEqual(stored.models,[]);
	assert.deepEqual(provider.getModels(),[]);
	assert.throws(()=>provider.streamSimple(forged,{},{}),/not authorized/);
});

test("capacity detection is independent of a large first network chunk and SSE line format", async () => {
	const gateway=mockGatewayTransport(gatewayProfile,async()=>toSse(capacityEvent.replaceAll("\n","\r")+":"+"x".repeat(100000)));
	const response=await gateway.send(gateway.start({maxRetries:0}));
	assert.equal(response.status,429);
});

test("caller-only and request-only abort reach transport and release own queue once", async () => {
	const qp=parseDevecoProfile(JSON.stringify({...config,catalogFormat:"deveco-model-config",catalogEndpoint:gatewayProfile.catalogEndpoint,queueEndpoint:"https://approved-models.huawei.com/exitSessionQueue"}));
	for(const mode of ["caller","request","sdk"]){
		let modelSignal;let cleanup=0;
		const provider=createDevecoProvider(qp,async(url,init)=>{
			if(String(url).includes("exitSessionQueue")){cleanup++;return Response.json({ok:true});}
			modelSignal=init.signal;
			return new Promise((resolve,reject)=>modelSignal.addEventListener("abort",()=>reject(modelSignal.reason),{once:true}));
		},{streamSimple(_model,_context,options){return options;}});
		const model={...config.models[0],provider:"deveco",api:"openai-completions"};
		const caller=new AbortController(),sdk=new AbortController();
		const opts=provider.streamSimple(model,{}, {sessionId:"abort-test", signal:mode==="caller"||mode==="sdk"?caller.signal:undefined});
		const request=new Request(qp.modelBaseUrl+"/chat/completions",{method:"POST",headers:{authorization:"Bearer synthetic-access"},body:JSON.stringify({model:model.id,stream:true}),signal:sdk.signal});
		const pending=opts.fetch(request,mode==="sdk"?{signal:sdk.signal}:{});
		for(let attempt=0;!modelSignal&&attempt<100;attempt++)await new Promise(resolve=>setTimeout(resolve,1));
		assert.ok(modelSignal);
		(mode==="caller"?caller:sdk).abort();
		await assert.rejects(pending,/abort/i);
		assert.ok(modelSignal.aborted);
		await new Promise(resolve=>setImmediate(resolve));
		assert.equal(cleanup,1);
	}
});


test("native business denial revokes warm catalog and model accessors cannot mutate bounds", async () => {
	let deny=false;let stored;
	const provider=createDevecoProvider(gatewayProfile,async()=>Response.json(deny?{code:403,body:{}}:nestedCatalog),{
		streamSimple(model){return model;}
	});
	const context={credential:gatewayCredential,signal,allowNetwork:true,async publish({persist,update}){if(persist)stored=persist;update?.();return true;}};
	await provider.refreshModels(context);
	const exposed=provider.getModels()[0];
	exposed.maxTokens=99999;exposed.input.push("image");
	const filtered=provider.filterModels([exposed],gatewayCredential)[0];
	filtered.contextWindow=99999;filtered.cost.input=0;
	stored.models[0].maxTokens=99999;
	const actual=provider.streamSimple(filtered,{},{});
	assert.equal(actual.maxTokens,512);assert.equal(actual.contextWindow,4096);
	assert.deepEqual(actual.input,["text"]);assert.equal(actual.cost.input,1);
	deny=true;
	await assert.rejects(provider.refreshModels(context),/business 403/);
	assert.deepEqual(provider.getModels(),[]);assert.deepEqual(stored.models,[]);
	assert.throws(()=>provider.streamSimple(filtered,{},{}),/not authorized/);
});

test("callback rejects an oversized POST without consuming the valid login nonce", async () => {
	let oversizeStatus;
	const interaction = { signal, notify(event) {
		const url = new URL(event.url);
		const callback = new URL(`http://127.0.0.1:${url.searchParams.get("port")}/callback`);
		const params = new URLSearchParams({ code: url.searchParams.get("code"), tempToken: "mock-temp-token", siteId: "1" });
		void (async () => {
			const tooLarge = await fetch(callback.href, { method: "POST", body: "x=" + "a".repeat(9000) });
			oversizeStatus = tooLarge.status;
			await tooLarge.text();
			await fetch(callback.href, { method: "POST", body: params });
		})();
	}, prompt() { return new Promise(() => {}); } };
	const oauth = createDevecoOAuth(profile, async url => url.includes("temptoken/check") ? new Response(syntheticJwt) : jwtCheckResponse());
	const credential = await oauth.login(interaction);
	assert.equal(oversizeStatus, 413);
	assert.equal(credential.access, "synthetic-access");
});

test("custom DevEco gateways must explicitly identify their catalog even with a valid queue", () => {
	assert.throws(() => parseDevecoProfile(JSON.stringify({ ...config, catalogFormat: "deveco-model-config",
		queueEndpoint: "https://approved-models.huawei.com/queue" })), /must name its catalogEndpoint/);
});

test("all native HTTP errors are redacted and safe retry headers retained", async () => {
	for (const status of [400, 429, 500]) {
		const gateway = mockGatewayTransport(gatewayProfile, async () => Response.json({ error: { message: "PRIVATE_FIXTURE" } },
			{ status, headers: { "retry-after": "7", "retry-after-ms": "2000" } }));
		const response = await gateway.send(gateway.start({ maxRetries: 0 }));
		assert.equal(response.status, status);
		assert.equal(response.headers.get("retry-after"), "7");
		assert.equal(response.headers.get("retry-after-ms"), "2000");
		const result = await response.text();
		assert.match(result, new RegExp(`HTTP ${status}`));
		assert.doesNotMatch(result, /PRIVATE_FIXTURE/);
	}
});

test("actual Pi adapter sanitizes a split midstream error without replaying the request", async () => {
	const provider = createDevecoProvider(gatewayProfile);
	const model = { ...config.models[0], provider: "deveco", api: "openai-completions", baseUrl: gatewayProfile.modelBaseUrl };
	let calls = 0;
	const first = 'data: ' + JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: model.id,
		choices: [{ index: 0, delta: { role: "assistant", content: "partial answer" }, finish_reason: null }] }) + "\n\n";
	const chunks = [first + 'data: {"error":{"type":"ModelServiceRateLimit","code":"403","message":"PRIVATE_', 'FIXTURE"}}\n\n'];
	const result = await provider.streamSimple(model, normalizeContext({ messages: [{ role: "user", content: "Hi", timestamp: 1 }] }), {
		apiKey: "synthetic-access", maxRetries: 0, fetch: async () => {
			calls++;
			const encoder = new TextEncoder();
			return new Response(new ReadableStream({ start(c) { for (const chunk of chunks) c.enqueue(encoder.encode(chunk)); c.close(); } }), { headers: { "content-type": "text/event-stream" } });
		},
	}).result();
	assert.equal(calls, 1);
	assert.equal(result.stopReason, "error");
	assert.match(result.errorMessage, /ModelServiceRateLimit/);
	assert.doesNotMatch(result.errorMessage, /PRIVATE_FIXTURE/);
	assert.ok(result.content.some(block => block.type === "text" && block.text.includes("partial answer")));
});

test("real Pi streamSimple disables thinking on empty approved/catalog tier intersection", async () => {
	const approved = parseDevecoProfile(JSON.stringify({ ...config, catalogFormat: "deveco-model-config",
		catalogEndpoint: "https://approved-models.huawei.com/modelConfig", models: [{ ...config.models[0], reasoning: true, reasoningEfforts: ["low", "high"] }] }));
	const catalog = structuredClone(nestedCatalog);
	catalog.body.inner_models[0].model_configs[0].reasoning_effort = JSON.stringify(["max"]);
	const provider = createDevecoProvider(approved, async () => Response.json(catalog));
	await provider.refreshModels({ credential: { ...saved, devecoBinding: approved.binding }, signal, allowNetwork: true,
		async publish({update}) { update?.(); return true; } });
	const model = provider.getModels()[0];
	assert.deepEqual(model.reasoningEfforts, []);
	let calls = 0;
	const result = await provider.streamSimple(model, normalizeContext({ messages: [{ role: "user", content: "Hi", timestamp: 1 }] }), {
		apiKey: "synthetic-access", maxRetries: 0, reasoning: "high", fetch: async (input, init) => {
			calls++;
			const body = await new Request(input, init).json();
			assert.equal(body.chat_template_kwargs.enable_thinking, false);
			assert.deepEqual(body.thinking, { type: "disabled" });
			assert.equal(body.reasoning_effort, undefined);
			return toSse('data: ' + JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: model.id,
				choices: [{ index: 0, delta: { role: "assistant", content: "answer" }, finish_reason: "stop" }] }) + "\n\ndata: [DONE]\n\n");
		},
	}).result();
	assert.equal(calls, 1);
	assert.equal(result.stopReason, "stop", result.errorMessage);
});


test("default login and authenticated discovery need no profile; cache is restricted to the exact login", async () => {
	const defaults = defaultDevecoProfile();
	assert.notEqual(defaults.binding, parseDevecoProfile(JSON.stringify({ models: config.models })).binding);
	let catalog = { code: 200, body: { inner_models: [{ model_configs: [
		{ model_id: "synthetic-model", context_window: "1000000", output: 16384, input_modalities: ["text", "image", "audio"],
			thinking_mode: "on", reasoning_effort: JSON.stringify({ level: ["low", "high", "bogus"] }),
			name: "untrusted\nname", baseUrl: "https://untrusted.test", cost: { input: -1, output: 0 } },
		{ model_id: "synthetic-off", context_window: 8192, output: 1024, input_modalities: ["text"], thinking_mode: "on" },
		{ model_id: "duplicate", context_window: 8192, output: 1024, input_modalities: ["text"] },
		{ model_id: "duplicate", context_window: 8192, output: 1024, input_modalities: ["text"] },
		{ model_id: "invalid", context_window: 10, output: 100, input_modalities: ["text"] },
		{ model_id: "absurd", context_window: 100000000, output: 100, input_modalities: ["text"] },
		{ model_id: "invalid\nname", context_window: 4096, output: 100, input_modalities: ["text"] },
		{ model_id: "image-only", context_window: 4096, output: 100, input_modalities: ["image"] },
	] }] } };
	let stored;
	let calls = 0;
	const transport = async (url, init) => {
		if (url.includes("/temptoken/check")) return new Response(syntheticJwt);
		if (url.includes("/jwToken/check")) return jwtCheckResponse();
		assert.equal(url, defaults.catalogEndpoint);
		assert.equal(init.headers.authorization, "Bearer synthetic-access");
		assert.equal(init.redirect, "error");
		calls++;
		return Response.json(catalog);
	};
	let streamModel;
	const provider = createDevecoProvider(defaults, transport, { streamSimple(model) { streamModel = model; return "synthetic"; } });
	const context = { signal, allowNetwork: true, async publish({ persist, update }) { if (persist !== undefined) stored = persist; update?.(); return true; } };
	await provider.refreshModels(context);
	assert.equal(calls, 0);
	const credential = await provider.auth.oauth.login(manualInteraction());
	await provider.refreshModels({ ...context, credential });
	assert.equal(calls, 1);
	assert.deepEqual(provider.getModels().map(model => model.id), ["synthetic-model", "synthetic-off"]);
	const [model, off] = provider.getModels();
	assert.equal(model.baseUrl, defaults.modelBaseUrl);
	assert.equal(model.name, "synthetic-model (pricing unknown)");
	assert.equal(model.label, "pricing unknown");
	assert.deepEqual(model.cost, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	assert.deepEqual(model.input, ["text", "image"]);
	assert.deepEqual(model.reasoningEfforts, ["low", "high"]);
	assert.equal(model.thinkingLevelMap.medium, null);
	assert.equal(off.thinkingLevelMap.high, null);
	assert.deepEqual(off.reasoningEfforts, []);
	assert.throws(() => provider.streamSimple({ id: "invalid" }, {}, {}), /not authorized/);
	assert.equal(provider.streamSimple({ ...model, maxTokens: 999999, baseUrl: "https://untrusted.test" }, {}, {}), "synthetic");
	assert.equal(streamModel.maxTokens, 16384);
	assert.equal(streamModel.baseUrl, defaults.modelBaseUrl);
	const cold = createDevecoProvider(defaults, () => { throw new Error("network forbidden"); });
	const old = structuredClone(stored);
	await cold.refreshModels({ ...context, credential, allowNetwork: false, stored });
	assert.deepEqual(cold.getModels(), provider.getModels());
	assert.equal(cold.filterModels(cold.getModels(), { ...credential, devecoLoginId: "somebody-else" }).length, 0);
	const relogin = await provider.auth.oauth.login(manualInteraction());
	await cold.refreshModels({ ...context, credential: relogin, allowNetwork: false, stored: old });
	assert.deepEqual(cold.getModels(), []);
	await provider.refreshModels({ ...context, credential, allowNetwork: false, stored: old });
	catalog = { code: 403, body: {} };
	await assert.rejects(provider.refreshModels({ ...context, credential }), /access denied/);
	assert.deepEqual(provider.getModels(), []);
	await cold.refreshModels({ ...context, credential, allowNetwork: false, stored });
	assert.deepEqual(cold.getModels(), []);
	await provider.refreshModels({ ...context, stored: old, allowNetwork: false });
	assert.equal(stored, null);
});


test("default discovered models stream natively with the current login credential only", async () => {
	const defaults = defaultDevecoProfile();
	const credential = { ...saved, devecoBinding: defaults.binding, devecoIsRealName: true };
	const provider = createDevecoProvider(defaults, () => Promise.resolve(Response.json({ code: 200, body: { inner_models: [{ model_configs: [
		{ model_id: "synthetic-native", context_window: 8192, output: 1024, input_modalities: ["text"], thinking_mode: "on", reasoning_effort: '["low"]' },
	] }] } })));
	await provider.refreshModels({ credential, signal, allowNetwork: true, async publish({ update }) { update?.(); return true; } });
	const [model] = provider.getModels();
	const messages = normalizeContext({ messages: [{ role: "user", content: "Hi", timestamp: Date.now() }] });
	let calls = 0;
	const fetch = async (input, init) => {
		calls++;
		const req = new Request(input, init);
		assert.equal(req.url, defaults.modelBaseUrl + "/chat/completions");
		assert.equal(req.headers.get("authorization"), "Bearer synthetic-access");
		assert.equal(req.headers.get("x-deveco-client"), `codey@${codeyVersion}`);
		const body = await req.json();
		assert.equal(body.model, model.id);
		assert.equal(body.max_tokens, 1024);
		const event = { id: "fixture", object: "chat.completion.chunk", created: 1700000000, model: model.id,
			choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }] };
		return new Response("data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } });
	};
	const options = { apiKey: credential.access, maxRetries: 0, fetch };
	const result = await provider.streamSimple(model, messages, options).result();
	assert.equal(result.stopReason, "stop", result.errorMessage);
	assert.ok(result.content.some(block => block.type === "text" && block.text === "ok"));
	assert.equal(calls, 1);
	const wrong = await provider.streamSimple(model, messages, { ...options, apiKey: "another-login-access" }).result();
	assert.equal(wrong.stopReason, "error");
	assert.equal(calls, 1);
	await provider.auth.oauth.toAuth({ ...credential, access: "renewed-token" });
	const expired = await provider.streamSimple(model, messages, options).result();
	assert.equal(expired.stopReason, "error");
	assert.equal(calls, 1);
});


test("native login persists a default catalog that Codey's passive Y3 ACP discovery lists without network or profile", (t) => {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "codey-deveco-acp-")));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const resolver = new URL("../../packages/coding-agent/src/experimental/source-resolver.ts", import.meta.url);
	const runtimeModule = new URL("../../packages/coding-agent/src/core/model-runtime.ts", import.meta.url);
	const modelResolver = new URL("../../packages/coding-agent/src/core/model-resolver.ts", import.meta.url);
	const hostModule = new URL("../sandbox/macos/host-model.mjs", import.meta.url);
	const acpModule = new URL("../sandbox/macos/acp.mjs", import.meta.url);
	const providerModule = new URL("../extensions/deveco-provider.mjs", import.meta.url);
	const script = `
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, existsSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { ModelRuntime } from ${JSON.stringify(runtimeModule.href)};
import { findInitialModel } from ${JSON.stringify(modelResolver.href)};
import { hostModel } from ${JSON.stringify(hostModule.href)};
import { runSandboxAcp } from ${JSON.stringify(acpModule.href)};
import { defaultDevecoProfile, createDevecoProvider } from ${JSON.stringify(providerModule.href)};
const root = process.argv[1];
const home = join(root, "home");
const agent = join(home, ".codey", "agent");
const hostDir = join(root, "host");
mkdirSync(agent, { recursive: true });
mkdirSync(hostDir);
const profile = defaultDevecoProfile();
const runtime = await ModelRuntime.create({ authPath: join(agent, "auth.json"), modelsPath: join(agent, "models.json"), allowModelNetwork: false });
let catalogRequests = 0;
const provider = createDevecoProvider(profile, async (url, options) => {
	if (url.includes("/temptoken/check")) return new Response(${JSON.stringify(syntheticJwt)});
	if (url.includes("/jwToken/check")) return Response.json({status:true,userInfo:{accessToken:"synthetic-access",nationalCode:"CN",realName:true}});
	assert.equal(url, profile.catalogEndpoint);
	assert.equal(options.headers.authorization, "Bearer synthetic-access");
	catalogRequests++;
	return Response.json({code:200,body:{inner_models:[{model_configs:[{model_id:"synthetic-y3-model",context_window:8192,output:1024,input_modalities:["text"],thinking_mode:"on",reasoning_effort:'["low"]'}]}]}});
});
runtime.registerNativeProvider(provider);
let callback;
await runtime.login("deveco", "oauth", {
	signal: new AbortController().signal,
	notify(event) {
		const url = new URL(event.url);
		callback = "http://127.0.0.1:" + url.searchParams.get("port") + "/callback?code=" + url.searchParams.get("code") + "&tempToken=synthetic-temp&siteId=1";
	},
	prompt(prompt) { return prompt.type === "manual_code" ? Promise.resolve(callback) : new Promise(() => {}); },
});
const refresh = await runtime.refresh({ providers:["deveco"], allowNetwork:true });
assert.equal(refresh.errors.size, 0);
assert.ok(catalogRequests > 0);
assert.ok(runtime.getAvailableSnapshot().some(model => model.provider === "deveco" && model.id === "synthetic-y3-model"));
await runtime.dispose();
const auth = readFileSync(join(agent, "auth.json"), "utf8");
const cache = readFileSync(join(agent, "models-store.json"), "utf8");
assert.ok(JSON.parse(cache).deveco.models.some(model => model.id === "synthetic-y3-model"));
let connections = 0;
function noNetwork() { connections++; throw new Error("Unexpected passive probe network"); }
Socket.prototype.connect = noNetwork;
globalThis.fetch = noNetwork;
const input = new PassThrough();
const stdout = new PassThrough();
let host;
let answer;
const done = runSandboxAcp({ home, input, stdout, wireWrite(line) {
	const event = JSON.parse(line);
	if (event.id !== undefined) answer?.(event);
}, async prepare(metadataOnly) {
	assert.equal(metadataOnly, true);
	host = await hostModel(home, undefined, hostDir);
	assert.equal(host.warning, undefined);
	const { defaultProvider, defaultModel, defaultThinkingLevel } = host.settings;
	const selected = await findInitialModel({ scopedModels:[], isContinuing:false, defaultProvider, defaultModelId:defaultModel, modelRuntime: host.runtime });
	return { runtime:host.runtime, model:selected.model, defaultThinkingLevel, managedProviders:host.managedProviders };
}});
async function rpc(id, method, params) {
	const result = await new Promise(resolve => { answer = resolve; input.write(JSON.stringify({jsonrpc:"2.0",id,method,params}) + "\\n"); });
	await setImmediate();
	assert.equal(result.error, undefined, JSON.stringify(result.error));
	return result.result;
}
try {
	const init = await rpc(1,"initialize",{protocolVersion:1,clientInfo:{name:"t3-code-provider-test",version:"test"}});
	assert.equal(init.agentCapabilities.loadSession,false);
	const session = await rpc(2,"session/new",{cwd:root,mcpServers:[]});
	const id = "deveco/synthetic-y3-model";
	const model = session.models.availableModels.find(m => m.modelId === id);
	assert.ok(model);
	assert.deepEqual(model._meta["com.github.yaoshining.codey/subProvider"],{id:"deveco",displayName:"Huawei DevEco"});
	assert.deepEqual(model._meta.reasoningEfforts.map(e=>e.value),["off","low"]);
	assert.ok(session.configOptions.find(o=>o.id==="model").options.some(o=>o.value===id));
	await rpc(3,"session/delete",{sessionId:session.sessionId});
} finally { input.end(); await done; await host?.runtime.dispose(); }
assert.equal(connections,0);
assert.equal(readFileSync(join(agent,"auth.json"),"utf8"),auth);
assert.equal(readFileSync(join(agent,"models-store.json"),"utf8"),cache);
assert.equal(existsSync(join(agent,"models.json")),false);
`;
	const result = spawnSync(process.execPath, ["--import", resolver.href, "--input-type=module", "-e", script, root], {
		cwd: root, env: { HOME: join(root, "home"), PATH: process.env.PATH, CODEY_CODING_AGENT_DIR: join(root, "home", ".codey", "agent") },
		encoding: "utf8", timeout: 30_000,
	});
	assert.ifError(result.error);
	assert.equal(result.status, 0, result.stderr);
});


function cachedDefaultFixture() {
	const defaults = defaultDevecoProfile();
	const credential = { ...saved, devecoBinding: defaults.binding, devecoIsRealName: true, devecoCountryCode: "CN" };
	const model = { provider: "deveco", id: "synthetic-y3-default", api: "openai-completions", name: "ignored-cache-name",
		contextWindow:8192, maxTokens:1024, input:["text", "image"], reasoning:true, reasoningEfforts:["low", "high"],
		cost:{input:123,output:123}, baseUrl:"https://untrusted.invalid", headers:{authorization:"synthetic-cache-secret"} };
	return { credential, stored:{source:`${defaults.binding}:${credential.devecoLoginId}`, checkedAt:Date.now(), models:[model]} };
}

test("passive DevEco metadata uses the native login-scoped catalog; expired access can be renewed by a later turn", async () => {
	const { credential, stored } = cachedDefaultFixture();
	const models = await cachedDevecoModels({...credential, expires:1}, stored, {});
	assert.equal(models.length,1);
	assert.equal(models[0].id,"synthetic-y3-default");
	assert.equal(models[0].name,"synthetic-y3-default (pricing unknown)");
	assert.equal(models[0].thinkingLevelMap.medium,null);
	assert.equal(models[0].thinkingLevelMap.low,"low");
	assert.equal(models[0].headers,undefined);
	assert.equal(models[0].baseUrl,defaultDevecoProfile().modelBaseUrl);
	assert.deepEqual(models[0].cost,{input:0,output:0,cacheRead:0,cacheWrite:0});
	const expiredJwt="e30."+Buffer.from(JSON.stringify({exp:1})).toString("base64url")+".signature";
	for (const auth of [undefined, {...credential,type:"api_key"}, {...credential,access:""}, {...credential,refresh:"malformed"},
		{...credential,refresh:"a.invalid.b"}, {...credential,refresh:expiredJwt}, {...credential,devecoLoginId:"different-login"},
		{...credential,devecoBinding:"wrong-profile"}, {...credential,devecoIsRealName:false}, {...credential,devecoCountryCode:"US"}]) {
		assert.deepEqual(await cachedDevecoModels(auth,stored,{}),[]);
	}
	for (const cache of [undefined, {...stored, source:"old-source"}, {...stored, checkedAt:0}, {...stored, models:[]},
		{...stored,models:[stored.models[0],stored.models[0]]}, {...stored,models:[{...stored.models[0],maxTokens:99999}]}]) {
		assert.deepEqual(await cachedDevecoModels(credential,cache,{}),[]);
	}
	assert.deepEqual(await cachedDevecoModels(credential,stored,{CODEY_DEVECO_OAUTH_PROFILE:JSON.stringify(config)}),[]);
	assert.deepEqual(await cachedDevecoModels(credential,stored,{CODEY_DEVECO_OAUTH_PROFILE:"{"}),[]);
	const explicit = { ...saved, devecoIsRealName:true };
	const explicitStored = { source:`${profile.binding}:${explicit.devecoLoginId}`,checkedAt:Date.now(),models:[
		{...config.models[0],provider:"deveco",maxTokens:99999},
		{...config.models[0],provider:"deveco",id:"not-approved"},
	] };
	const allowed=await cachedDevecoModels(explicit,explicitStored,{CODEY_DEVECO_OAUTH_PROFILE:JSON.stringify(config)});
	assert.deepEqual(allowed.map(m=>[m.id,m.maxTokens]),[["authorized-model",1024]]);
	assert.deepEqual(await cachedDevecoModels({...explicit,devecoIsRealName:false},explicitStored,{CODEY_DEVECO_OAUTH_PROFILE:JSON.stringify(config)}),[]);
});

test("Y3 ordinary RPC union sees native cached DevEco through the actual version-1 passive CLI; no-extensions is unchanged", (t) => {
	const home = realpathSync(mkdtempSync(join(tmpdir(),"codey-deveco-y3-rpc-")));
	t.after(()=>rmSync(home,{recursive:true,force:true}));
	const agent=join(home,".codey","agent");
	mkdirSync(join(agent,"custom-providers"),{recursive:true,mode:0o700});
	mkdirSync(join(agent,"extensions"),{mode:0o700});
	const workspace=join(home,"workspace"); mkdirSync(workspace);
	const sentinel=join(home,"extension-executed");
	writeFileSync(join(agent,"extensions","marker.ts"),`import {writeFileSync} from "node:fs"; writeFileSync(${JSON.stringify(sentinel)},"loaded"); export default ()=>{};`);
	const guard=join(home,"block-network.mjs");
	const networkMarker=join(home,"network-attempt");
	writeFileSync(guard,`import {appendFileSync} from "node:fs"; import {Socket} from "node:net"; function blocked(){appendFileSync(${JSON.stringify(networkMarker)},"blocked\\n"); throw new Error("Network blocked by fixture");} Socket.prototype.connect=blocked; Object.defineProperty(globalThis,"fetch",{get:()=>blocked,set:()=>{},configurable:false});`);
	const {credential,stored}=cachedDefaultFixture();
	const authPath=join(agent,"auth.json"), cachePath=join(agent,"models-store.json");
	const auth=JSON.stringify({deveco:{...credential,expires:1}}), cache=JSON.stringify({deveco:stored});
	writeFileSync(authPath,auth,{mode:0o600});
	writeFileSync(cachePath,cache,{mode:0o600});
	const custom=JSON.stringify({displayName:"LiteLLM",api:"openai-responses",auth:"key",key:"synthetic-litellm-secret",baseUrl:"https://private.invalid/v1",models:["openai/synthetic-litellm"]});
	writeFileSync(join(agent,"custom-providers","litellm.json"),custom,{mode:0o600});
	writeFileSync(join(agent,"custom-providers","deveco.json"),custom,{mode:0o600});
	const entry=fileURLToPath(new URL("../bin/codey",import.meta.url));
	const env={HOME:home,PATH:process.env.PATH,NODE_OPTIONS:`--import=${guard}`,TERM:"dumb",NO_COLOR:"1"};
	const passive=["--mode","rpc","--no-session","--no-extensions","--no-tools","--no-mcp","--no-approve","--offline"];
	const run=(args,input="",overrides={})=>{
		const result=spawnSync(entry,args,{cwd:workspace,env:{...env,...overrides},input,encoding:"utf8",timeout:30_000});
		assert.ifError(result.error); assert.equal(result.status,0,result.stderr);
		assert.doesNotMatch(result.stdout+result.stderr,/synthetic-access|synthetic-refresh|synthetic-cache-secret|synthetic-litellm-secret/);
		return result;
	};
	const rawProbe=run(["--custom-provider-catalog",...passive]); assert.equal(rawProbe.stderr,"");
	const catalog=JSON.parse(rawProbe.stdout);
	assert.equal(catalog.version,1);
	// The actual Y3 v1 Schema decoder rejects the entire inventory if any
	// providerLabel contains spaces (provider-pi/src/server/status.ts).
	assert.ok(catalog.models.every(m=>/^[A-Za-z][A-Za-z0-9_-]{0,39}$/.test(m.providerLabel)));
	assert.deepEqual(catalog.models.map(m=>[m.provider,m.providerLabel,m.id]),[["litellm","LiteLLM","openai/synthetic-litellm"],["deveco","DevEco","synthetic-y3-default"]]);
	assert.deepEqual(Object.keys(catalog.models[1]).sort(),["provider","providerLabel","api","id","name","reasoning","thinkingLevelMap","contextWindow","maxTokens"].sort());
	assert.doesNotMatch(rawProbe.stdout,/untrusted\.invalid|private\.invalid|devecoBinding|devecoLoginId/);
	const ordinary=run(passive,JSON.stringify({id:"models",type:"get_available_models"})+"\n");
	const reply=ordinary.stdout.trim().split("\n").map(v=>JSON.parse(v)).find(v=>v.id==="models");
	assert.equal(reply.success,true);
	assert.equal(reply.data.models.some(m=>m.provider==="deveco"),false);
	const union=new Map([...reply.data.models,...catalog.models].map(m=>[`${m.provider}/${m.id}`,m]));
	assert.ok(union.has("deveco/synthetic-y3-default"));
	assert.ok(union.has("litellm/openai/synthetic-litellm"));
	assert.equal(existsSync(sentinel),false);
	assert.equal(existsSync(networkMarker),false);
	assert.equal(readFileSync(authPath,"utf8"),auth);
	assert.equal(readFileSync(cachePath,"utf8"),cache);
	assert.equal(existsSync(join(agent,"sessions")),false);
	assert.deepEqual(JSON.parse(run(["--custom-provider-catalog"],"",{CODEY_CODING_AGENT_DIR:join(home,"unselected-profile")}).stdout),{version:1,models:[]});
	// Fresh authorized access is selected through the actual real-work RPC launch (extensions enabled); no prompt/inference.
	writeFileSync(authPath,JSON.stringify({deveco:credential}));
	const selected=run(["--mode","rpc","--model","deveco/synthetic-y3-default","--no-session","--offline","--no-tools","--no-mcp","--no-approve"],JSON.stringify({id:"state",type:"get_state"})+"\n");
	const state=selected.stdout.trim().split("\n").map(v=>JSON.parse(v)).find(v=>v.id==="state");
	assert.equal(state.success,true);
	assert.equal(state.data.model.provider,"deveco"); assert.equal(state.data.model.id,"synthetic-y3-default");
	assert.equal(existsSync(networkMarker),false);
	// A private cache is required. A non-user-writable default-directory path may not redirect to workspace-controlled data.
	if(process.platform!=="win32") {
		chmodSync(cachePath,0o666);
		assert.equal(JSON.parse(run(["--custom-provider-catalog",...passive]).stdout).models.some(m=>m.provider==="deveco"),false);
		chmodSync(cachePath,0o600);
		const redirected=join(home,"redirected-cache.json"); writeFileSync(redirected,cache,{mode:0o600});
		rmSync(cachePath); symlinkSync(redirected,cachePath);
		assert.equal(JSON.parse(run(["--custom-provider-catalog",...passive]).stdout).models.some(m=>m.provider==="deveco"),false);
	}
});
