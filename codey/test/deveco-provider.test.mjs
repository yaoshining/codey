import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeContext } from "../../packages/ai/src/utils/transcript.ts";
import test from "node:test";
import {
	configuredDevecoProvider, createDevecoOAuth, createDevecoProvider, parseDevecoProfile, normalizeDevecoRequest,
} from "../extensions/deveco-provider.mjs";

const config = {
	clientId: "registered-codey-test",
	scope: "openid offline_access approved-model-scope",
	authorizationEndpoint: "https://oauth-login.cloud.huawei.com/oauth2/v3/authorize",
	tokenEndpoint: "https://oauth-login.cloud.huawei.com/oauth2/v3/token",
	redirectUri: "http://127.0.0.1:19491/codey/deveco",
	modelBaseUrl: "https://approved-models.huawei.com/v1",
	models: [{
		id: "authorized-model", name: "Authorized test model", reasoning: false, input: ["text"],
		contextWindow: 8192, maxTokens: 1024, cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	}],
};
const profile = parseDevecoProfile(JSON.stringify(config));
const tokenResponse = (overrides = {}) => Response.json({
	access_token: "synthetic-access", refresh_token: "synthetic-refresh", expires_in: 3600, token_type: "Bearer", ...overrides,
});
const saved = {
	type: "oauth", access: "synthetic-access", refresh: "synthetic-refresh", expires: Date.now() + 3600000,
	devecoBinding: profile.binding, devecoLoginId: "synthetic-login",
};
const signal = new AbortController().signal;

test("DevEco provider is disabled without independently approved configuration", () => {
	assert.equal(configuredDevecoProvider({}), undefined);
	assert.throws(() => parseDevecoProfile(JSON.stringify({ ...config, scope: "openid profile" })), /model access/);
	for (const base of ["https://huawei.com.evil.test/v1", "http://approved-models.huawei.com/v1", "https://user@approved-models.huawei.com/v1", "https://approved-models.huawei.com/v1?secret=1"]) {
		assert.throws(() => parseDevecoProfile(JSON.stringify({ ...config, modelBaseUrl: base })), /Huawei service URL/);
	}
	assert.throws(() => parseDevecoProfile(JSON.stringify({ ...config, redirectUri: "https://evil.test/callback" })), /loopback/);
	assert.throws(() => parseDevecoProfile(JSON.stringify({ ...config, models: [] })), /capability/);
});

function mockInteraction(transformState = (state) => state, transformUri = (uri) => uri) {
	let resolve;
	let uri;
	let authUrl;
	const wait = new Promise((r) => { resolve = r; });
	return {
		signal,
		get authUrl() { return authUrl; },
		async catchRedirect({ accepts }) {
			uri = accepts.uri;
			return { uri, wait: () => wait };
		},
		notify(event) {
			const url = new URL(event.url);
			authUrl = url;
			const callback = new URL(transformUri(uri));
			callback.searchParams.set("state", transformState(url.searchParams.get("state")));
			callback.searchParams.set("code", "mock-authorization-code");
			resolve(callback.href);
		},
		prompt() { return new Promise(() => {}); },
	};
}

test("OAuth login uses independent application, state and PKCE; saves only app-bound credentials", async () => {
	const calls = [];
	const interaction = mockInteraction();
	const oauth = createDevecoOAuth(profile, async (url, options) => {
		calls.push([url, options]);
		return tokenResponse();
	});
	const credential = await oauth.login(interaction);
	assert.equal(interaction.authUrl.searchParams.get("client_id"), config.clientId);
	assert.equal(interaction.authUrl.searchParams.get("redirect_uri"), config.redirectUri);
	assert.equal(interaction.authUrl.searchParams.get("scope"), profile.scope);
	assert.equal(interaction.authUrl.searchParams.get("code_challenge_method"), "S256");
	assert.ok(interaction.authUrl.searchParams.get("state"));
	assert.equal(calls.length, 1);
	assert.equal(calls[0][0], config.tokenEndpoint);
	assert.equal(calls[0][1].redirect, "error");
	assert.equal(calls[0][1].body.get("grant_type"), "authorization_code");
	assert.equal(calls[0][1].body.get("code"), "mock-authorization-code");
	assert.ok(calls[0][1].body.get("code_verifier"));
	assert.equal(credential.devecoBinding, profile.binding);
	assert.ok(credential.devecoLoginId);
	assert.deepEqual(await oauth.toAuth(credential), { apiKey: "synthetic-access", baseUrl: profile.modelBaseUrl });
});

test("OAuth rejects wrong state before token exchange, refuses another app/gateway and redacts failures", async () => {
	let called = 0;
	const oauth = createDevecoOAuth(profile, async () => {
		called++;
		return Response.json({ leaked: "never-print-this" }, { status: 403 });
	});
	await assert.rejects(oauth.login(mockInteraction(() => "wrong-state")), /State mismatch/);
	assert.equal(called, 0);
	await assert.rejects(oauth.login(mockInteraction(undefined, () => "https://untrusted.test/callback")), /callback URI mismatch/);
	assert.equal(called, 0);
	await assert.rejects(oauth.refresh({ ...saved, devecoBinding: "different" }, signal), /do not belong/);
	assert.equal(called, 0);
	await assert.rejects(oauth.refresh(saved, signal), (error) =>
		/HTTP 403/.test(error.message) && !error.message.includes("never-print-this"));
	assert.equal(called, 1);
});

test("refresh keeps login-scoped catalog binding, handles rotated token", async () => {
	const oauth = createDevecoOAuth(profile, async (url, options) => {
		assert.equal(url, config.tokenEndpoint);
		assert.equal(options.body.get("grant_type"), "refresh_token");
		assert.equal(options.body.get("refresh_token"), saved.refresh);
		return tokenResponse({ refresh_token: "rotated-refresh", access_token: "new-access" });
	});
	const renewed = await oauth.refresh(saved, signal);
	assert.equal(renewed.refresh, "rotated-refresh");
	assert.equal(renewed.access, "new-access");
	assert.equal(renewed.devecoLoginId, saved.devecoLoginId);
	const restricted = createDevecoOAuth(profile, async () => tokenResponse({ scope: "openid" }));
	await assert.rejects(restricted.refresh(saved, signal), /did not grant all requested scopes/);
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
	const forbidden = createDevecoProvider(gatewayProfile, async () => Response.json({ private: "secret" }, { status: 403 }));
	await assert.rejects(forbidden.refreshModels(context), (error) => /403/.test(error.message) && !error.message.includes("secret"));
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
	assert.equal(await midstream.text(), okEvent + capacityEvent);
	const authEvent = await gateway.send(opts);
	assert.equal(authEvent.status, 200);
	assert.match(await authEvent.text(), /AuthorizationError/);
	assert.equal((await gateway.send(opts)).status, 403);
	assert.equal(gateway.start({maxRetries: 0}).maxRetries, 0);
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
	assert.equal(await second.text(),okEvent+overflow);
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
