// Native provider for the Huawei DevEco model gateway.
// Implements DevEco Code's own Huawei-account login (tempToken -> JWT ->
// jwToken/check) in-process, matching the public opencode-deveco wire
// protocol. The gateway receives Codey's own client identity; DevEco Code's
// credentials are never imported.
import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { codeyVersion } from "../version.mjs";
import { openAICompletionsApi } from "../../packages/ai/src/api/openai-completions.lazy.ts";
import { waitForCallbackOrManualInput } from "../../packages/ai/src/auth/oauth/callback-server.ts";
import { oauthErrorHtml, oauthSuccessHtml } from "../../packages/ai/src/utils/oauth-page.ts";

const PROVIDER_ID = "deveco";
const PROVIDER_NAME = "Huawei DevEco";
const CATALOG_LIMIT = 500;
const MAX_DISCOVERED_CONTEXT = 10_000_000;
const MAX_DISCOVERED_OUTPUT = 1_000_000;
const UNKNOWN_PRICING = "pricing unknown";
const UNKNOWN_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
const ACCESS_TOKEN_EXPIRES_MS = 30 * 60 * 1000;
const LOGIN_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const DEVECO_DEFAULTS = {
	loginBaseUrl: "https://cn.devecostudio.huawei.com",
	authPath: "console/DevEcoIDE/apply",
	tempTokenCheckPath: "authrouter/auth/api/temptoken/check",
	jwtTokenCheckPath: "authrouter/auth/api/jwToken/check",
	appId: "1008",
	site: "CN",
	callbackPorts: [10101, 34567, 34568, 34569, 34570],
	catalogEndpoint: "https://cn.devecostudio.huawei.com/codeGenie/modelConfig",
	queueEndpoint: "https://cn.devecostudio.huawei.com/sse/codeGenie/exitSessionQueue",
	modelBaseUrl: "https://cn.devecostudio.huawei.com/sse/codeGenie/maas/v2",
};

function knownEfforts(value) {
	return Array.isArray(value) ? [...new Set(value.filter(level => EFFORT_ORDER.includes(level)))] : [];
}

function catalogEfforts(raw) {
	if (typeof raw !== "string" || raw.length > 4096) return undefined;
	try {
		const value = JSON.parse(raw);
		const levels = Array.isArray(value) ? value : value?.level;
		return Array.isArray(levels) ? knownEfforts(levels) : undefined;
	} catch { return undefined; }
}

function huaweiUrl(input, field, stripTrailingSlash = false, allowQuery = false) {
	let url;
	try { url = new URL(input); } catch { throw new Error(`Invalid DevEco ${field} URL.`); }
	if (typeof input !== "string" || input.length > 2048 || url.protocol !== "https:" ||
		url.username || url.password || (!allowQuery && url.search) || url.hash || url.port ||
		!(url.hostname === "huawei.com" || url.hostname.endsWith(".huawei.com"))) {
		throw new Error(`DevEco ${field} must be an approved HTTPS Huawei service URL.`);
	}
	return stripTrailingSlash ? url.href.replace(/\/+$/, "") : url.href;
}

function huaweiPath(value, field) {
	if (typeof value !== "string" || !value.trim() || value.length > 2048 || /[\s?#]/.test(value)) {
		throw new Error(`Invalid DevEco ${field}.`);
	}
	return value.trim();
}

function devEcoUrl(base, path) {
	return `${base}/${path.replace(/^\/+/, "")}`;
}

function positiveInteger(value, field) {
	if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid DevEco ${field}.`);
	return value;
}

// An explicit profile remains an optional operator-defined allowlist.
// Auto discovery is a separate fixed configuration, not an option accepted
// from the JSON profile or any remote service.
export function parseDevecoProfile(raw) {
	if (!raw) return undefined;
	return parseProfile(raw, false);
}

export function defaultDevecoProfile() {
	return parseProfile("{}", true);
}

function parseProfile(raw, discover) {
	if (typeof raw !== "string" || raw.length > 64 * 1024) throw new Error("Invalid DevEco OAuth profile size.");
	let profile;
	try { profile = JSON.parse(raw); } catch { throw new Error("Invalid CODEY_DEVECO_OAUTH_PROFILE JSON."); }
	if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
		throw new Error("A DevEco OAuth profile object is required.");
	}
	const loginBaseUrl = huaweiUrl(profile.loginBaseUrl ?? DEVECO_DEFAULTS.loginBaseUrl, "login", true);
	const authPath = huaweiPath(profile.authPath ?? DEVECO_DEFAULTS.authPath, "login path");
	const tempTokenCheckPath = huaweiPath(profile.tempTokenCheckPath ?? DEVECO_DEFAULTS.tempTokenCheckPath, "token exchange path");
	const jwtTokenCheckPath = huaweiPath(profile.jwtTokenCheckPath ?? DEVECO_DEFAULTS.jwtTokenCheckPath, "token check path");
	const appId = profile.appId ?? DEVECO_DEFAULTS.appId;
	if (typeof appId !== "string" || !/^[A-Za-z0-9]{1,64}$/.test(appId)) throw new Error("Invalid DevEco login application ID.");
	const site = profile.site ?? DEVECO_DEFAULTS.site;
	if (typeof site !== "string" || !/^[A-Za-z]{2,8}$/.test(site)) throw new Error("Invalid DevEco site.");
	const callbackPorts = profile.callbackPorts ?? DEVECO_DEFAULTS.callbackPorts;
	if (!Array.isArray(callbackPorts) || !callbackPorts.length || callbackPorts.length > 16 ||
		callbackPorts.some((port) => !Number.isInteger(port) || port < 1 || port > 65535)) {
		throw new Error("Invalid DevEco callback ports.");
	}
	if (!discover && (!Array.isArray(profile.models) || !profile.models.length || profile.models.length > CATALOG_LIMIT)) {
		throw new Error("DevEco requires approved model capability metadata; model IDs and limits must not be guessed.");
	}
	const models = new Map();
	for (const model of (discover ? [] : profile.models)) {
		if (!model || typeof model.id !== "string" || !/^[A-Za-z0-9._:/-]{1,200}$/.test(model.id) ||
			models.has(model.id) || typeof model.name !== "string" || !model.name.trim() ||
			model.name.length > 200 || !model.cost || typeof model.reasoning !== "boolean" ||
			!Array.isArray(model.input) || !model.input.includes("text") ||
			model.input.some((kind) => kind !== "text" && kind !== "image")) {
			throw new Error("Invalid or duplicate DevEco model capability.");
		}
		const contextWindow = positiveInteger(model.contextWindow, "context window");
		const maxTokens = positiveInteger(model.maxTokens, "maximum output tokens");
		if (maxTokens > contextWindow) throw new Error("DevEco output limit exceeds its context window.");
		const cost = {};
		for (const field of ["input", "output", "cacheRead", "cacheWrite"]) {
			if (typeof model.cost[field] !== "number" || !Number.isFinite(model.cost[field]) || model.cost[field] < 0) {
				throw new Error("DevEco model cost must be explicitly configured.");
			}
			cost[field] = model.cost[field];
		}
		const efforts = knownEfforts(model.reasoningEfforts);
		if (model.reasoningEfforts !== undefined && (!model.reasoning || !Array.isArray(model.reasoningEfforts) ||
			!efforts.length || model.reasoningEfforts.some(level => !EFFORT_ORDER.includes(level)))) {
			throw new Error("Invalid approved DevEco reasoning efforts.");
		}
		models.set(model.id, {
			id: model.id, name: model.name, reasoning: model.reasoning, input: [...new Set(model.input)],
			cost, contextWindow, maxTokens, ...(efforts.length ? { reasoningEfforts: efforts } : {}),
		});
	}
	const modelBaseUrl = huaweiUrl(profile.modelBaseUrl ?? DEVECO_DEFAULTS.modelBaseUrl, "model", true);
	const catalogFormat = profile.catalogFormat ?? "deveco-model-config";
	if (!["openai", "deveco-model-config"].includes(catalogFormat)) {
		throw new Error("Unknown DevEco catalog protocol.");
	}
	const catalogEndpointExplicit = profile.catalogEndpoint !== undefined;
	if (!catalogEndpointExplicit && catalogFormat === "deveco-model-config" && modelBaseUrl !== DEVECO_DEFAULTS.modelBaseUrl) {
		throw new Error("A custom DevEco model gateway must name its catalogEndpoint.");
	}
	const catalogEndpoint = catalogEndpointExplicit
		? huaweiUrl(profile.catalogEndpoint, "catalog", false, true)
		: (catalogFormat === "deveco-model-config"
			? huaweiUrl(`${DEVECO_DEFAULTS.catalogEndpoint}?localVersion=0&pluginVersion=CLI.${codeyVersion}`, "catalog", false, true)
			: modelBaseUrl + "/models");
	// Only default the queue endpoint when the whole gateway uses the DevEco
	// defaults; a custom catalog host must also name its own queue endpoint.
	const queueEndpoint = profile.queueEndpoint !== undefined
		? huaweiUrl(profile.queueEndpoint, "queue")
		: (catalogFormat === "deveco-model-config" && !catalogEndpointExplicit
			? huaweiUrl(DEVECO_DEFAULTS.queueEndpoint, "queue")
			: undefined);
	if (queueEndpoint && (catalogFormat !== "deveco-model-config" ||
		new URL(queueEndpoint).origin !== new URL(modelBaseUrl).origin)) {
		throw new Error("DevEco queue endpoint must belong to the approved model gateway.");
	}
	// Bind the credential/cache to the exact login and gateway configuration.
	const binding = createHash("sha256").update([
		loginBaseUrl, authPath, tempTokenCheckPath, jwtTokenCheckPath, appId, site, modelBaseUrl,
		catalogFormat, discover ? DEVECO_DEFAULTS.catalogEndpoint : catalogEndpoint, queueEndpoint ?? "",
		// The fixed gateway's generated version query is compatibility metadata,
		// not a different login destination. Keep default logins across upgrades.
		...(discover ? ["authenticated-catalog-v1"] : []),
	].join("\0")).digest("hex");
	return {
		loginBaseUrl, authPath, tempTokenCheckPath, jwtTokenCheckPath, appId, site, callbackPorts,
		modelBaseUrl, binding, models, catalogFormat, catalogEndpoint, queueEndpoint, discover,
	};
}

function assertCredential(profile, credential) {
	if (credential?.type !== "oauth" || credential.devecoBinding !== profile.binding ||
		typeof credential.devecoLoginId !== "string" || !credential.devecoLoginId ||
		typeof credential.access !== "string" || !credential.access ||
		typeof credential.refresh !== "string" || !credential.refresh) {
		throw new Error("DevEco credentials do not belong to this approved application and gateway. Sign in again.");
	}
}

const GATEWAY_ERROR_TYPES = new Map([
	["authentication_error", "The access token was rejected."],
	["permission_error", "The client or account is not entitled to this service."],
	["CreditInsufficient", "The account does not have enough model credits."],
	["CreditAccountNotFound", "The account has no model credit account."],
	["CreditAccountUnavailable", "The model credit account is unavailable."],
	["CreditServiceUnavailable", "The model credit service is unavailable."],
	["InvalidModel", "The selected model is not available to this account."],
	["ModelNotFound", "The selected model is not available to this account."],
	["ModelNotFoundError", "The selected model is not available to this account."],
	["QueueCapacityExceeded", "The model queue is full."],
	["QueueFull", "The model queue is full."],
	["QueueExceeded", "The model queue is full."],
	["ModelServiceRateLimit", "The model service is rate limited."],
	["OverLimitRequestBody", "Input exceeds the context window of this model."],
]);
const GATEWAY_ERROR_CODES = new Set([
	"insufficient_credit", "CreditExhausted", "model_not_found", "InvalidModel", "QueueCapacityExceeded",
	"queue_full", "rate_limit_exceeded", "invalid_api_key", "access_denied", "insufficient_scope",
]);
// DevEco business codes that mean the gateway token is missing or was rejected.
const DEVECO_AUTH_ERROR_CODES = new Set(["4016", "5002"]);
const FIRST_EVENT_LIMIT = 64 * 1024;
const CALLBACK_BODY_LIMIT = 8 * 1024;
const SSE_FRAME_LIMIT = 1024 * 1024;

function gatewayError(payload) {
	const error = payload?.error ?? payload;
	let type = GATEWAY_ERROR_TYPES.has(error?.type) ? error.type : undefined;
	// DevEco answers business failures with either the OpenAI-style error
	// object or its own { errorCode, errorMsg } envelope.
	const rawCode = error?.code ?? error?.errorCode ?? payload?.errorCode ?? payload?.code;
	const candidate = typeof rawCode === "string" || typeof rawCode === "number" ? String(rawCode) : "";
	const code = /^\d{1,10}$/.test(candidate) || GATEWAY_ERROR_CODES.has(candidate) ? candidate : undefined;
	if (!type && code && DEVECO_AUTH_ERROR_CODES.has(code)) type = "authentication_error";
	return { type, code, message: GATEWAY_ERROR_TYPES.get(type) };
}

function responseStatus(status, { code, type }) {
	return `HTTP ${status}${code ? `, business ${code}` : ""}${type ? `, ${type}` : ""}`;
}

// Error responses may contain credentials or diagnostic dumps. Bound the read
// and only surface known identifiers and numeric business codes, never prose.
async function readErrorJson(response) {
	const reader = response.body?.getReader();
	if (!reader) return undefined;
	const decoder = new TextDecoder();
	let size = 0;
	let text = "";
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return JSON.parse(text + decoder.decode());
			size += value.byteLength;
			if (size > FIRST_EVENT_LIMIT) return undefined;
			text += decoder.decode(value, { stream: true });
		}
	} catch { return undefined; }
	finally { void reader.cancel().catch(() => {}); }
}

function parseJwtPayload(jwtToken) {
	try {
		const part = jwtToken.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
		const json = Buffer.from(part.padEnd(part.length + ((4 - (part.length % 4)) % 4), "="), "base64").toString("utf8");
		return JSON.parse(json);
	} catch { return {}; }
}

function parseRealName(value) {
	if (typeof value === "boolean") return value;
	return value === "true";
}

async function exchangeTempToken(profile, tempToken, signal, request) {
	signal.throwIfAborted();
	const url = new URL(devEcoUrl(profile.loginBaseUrl, profile.tempTokenCheckPath));
	url.search = new URLSearchParams({ tempToken, site: profile.site, version: "1.0.0", appid: profile.appId }).toString();
	const response = await request(url.href, {
		redirect: "error",
		headers: { "user-agent": LOGIN_USER_AGENT, "accept-language": "zh-CN" },
		signal,
	});
	if (!response.ok) throw new Error(`DevEco login token exchange failed (HTTP ${response.status}).`);
	const jwtToken = (await response.text()).trim();
	if (jwtToken.split(".").length !== 3) throw new Error("DevEco login returned an invalid token.");
	return jwtToken;
}

async function checkJwtToken(profile, jwtToken, refresh, signal, request) {
	signal.throwIfAborted();
	const response = await request(devEcoUrl(profile.loginBaseUrl, profile.jwtTokenCheckPath), {
		redirect: "error",
		headers: { refresh: refresh ? "true" : "false", jwtToken, "user-agent": LOGIN_USER_AGENT, "accept-language": "zh-CN" },
		signal,
	});
	let data;
	if (response.ok) {
		try { data = await response.json(); } catch { throw new Error("DevEco sign-in returned invalid JSON."); }
	} else data = await readErrorJson(response);
	signal.throwIfAborted();
	const userInfo = data?.userInfo;
	if (!response.ok || data?.status !== true || !userInfo || typeof userInfo !== "object") {
		throw new Error(`DevEco sign-in check failed (HTTP ${response.status}).`);
	}
	return userInfo;
}

function buildDevecoCredential(profile, jwtToken, userInfo, previous) {
	const payload = parseJwtPayload(jwtToken);
	const nationalCode = (userInfo.nationalCode ?? payload.nationalCode ?? previous?.devecoCountryCode ?? "CN").trim().toUpperCase();
	if (nationalCode && nationalCode !== "CN") throw new Error("DevEco Code only supports China-region Huawei accounts.");
	const access = userInfo.accessToken;
	if (typeof access !== "string" || !access) throw new Error("DevEco sign-in did not issue a gateway access token.");
	return {
		type: "oauth",
		access,
		refresh: jwtToken,
		expires: Date.now() + ACCESS_TOKEN_EXPIRES_MS,
		devecoBinding: profile.binding,
		devecoLoginId: previous?.devecoLoginId ?? randomUUID(),
		devecoRefreshToken: typeof userInfo.refreshToken === "string" ? userInfo.refreshToken : "",
		devecoUserId: typeof payload.userId === "string" ? payload.userId : previous?.devecoUserId ?? "",
		devecoUserName: typeof payload.userName === "string" ? payload.userName : previous?.devecoUserName ?? "",
		devecoCountryCode: nationalCode || "CN",
		devecoIsRealName: parseRealName(userInfo.realName),
	};
}

function sendCallbackPage(response, status, html) {
	try {
		response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
		response.end(html);
	} catch {}
}

function startDevecoCallbackServer(clientSecret, signal, ports, timeoutMs = 180_000) {
	let resolveWait = () => {};
	let rejectWait = () => {};
	const waitPromise = new Promise((resolve, reject) => { resolveWait = resolve; rejectWait = reject; });
	waitPromise.catch(() => undefined);
	let settled = false;
	let claimed = false;
	let timer;
	const onAbort = () => finish({ error: new Error("Login cancelled") });
	const finish = (result) => {
		if (settled) return;
		settled = true;
		if (timer) clearTimeout(timer);
		signal?.removeEventListener("abort", onAbort);
		if ("error" in result) rejectWait(result.error);
		else resolveWait(result.value);
	};
	const handle = async (request, response) => {
		const url = new URL(request.url ?? "/", "http://127.0.0.1");
		if (url.pathname !== "/callback") {
			response.writeHead(404);
			response.end("Not Found");
			return;
		}
		let body = "";
		if (request.method === "POST") {
			const chunks = [];
			let size = 0;
			for await (const chunk of request.iterator({ destroyOnReturn: false })) {
				size += chunk.byteLength;
				if (size > CALLBACK_BODY_LIMIT) {
					response.setHeader("connection", "close");
					response.once("finish", () => request.destroy());
					sendCallbackPage(response, 413, oauthErrorHtml("Huawei sign-in callback is too large."));
					return;
				}
				chunks.push(chunk);
			}
			body = Buffer.concat(chunks, size).toString("utf8");
		}
		const params = body && body.trim() ? new URLSearchParams(body) : url.searchParams;
		const code = params.get("code");
		// A callback that is not ours (wrong clientSecret) is silently ignored.
		if (!code || code !== clientSecret) return;
		if (claimed || settled) return;
		const quit = params.get("quit");
		if (quit === "true" || quit === "access_denied") {
			sendCallbackPage(response, 400, oauthErrorHtml("Huawei sign-in cancelled."));
			finish({ error: new Error(quit === "access_denied" ? "Huawei authorization was denied." : "Huawei sign-in was cancelled.") });
			return;
		}
		const tempToken = params.get("tempToken");
		const siteId = params.get("siteId");
		if (!tempToken || !siteId) {
			sendCallbackPage(response, 400, oauthErrorHtml("Huawei sign-in did not return a token."));
			finish({ error: new Error("Huawei sign-in did not return a token.") });
			return;
		}
		if (siteId !== "1") {
			sendCallbackPage(response, 400, oauthErrorHtml("Only China-region Huawei accounts are supported."));
			finish({ error: new Error("DevEco Code only supports China-region Huawei accounts.") });
			return;
		}
		claimed = true;
		sendCallbackPage(response, 200, oauthSuccessHtml(`Signed in to ${PROVIDER_NAME}. You may now close this page.`));
		finish({ value: { tempToken, siteId } });
	};
	const server = createServer((request, response) => {
		request.on("error", () => {});
		response.on("error", () => {});
		handle(request, response).catch(() => {});
	});
	const listenOn = (port) => new Promise((resolve, reject) => {
		const onError = (error) => { server.off("listening", onListening); reject(error); };
		const onListening = () => {
			server.off("error", onError);
			const address = server.address();
			resolve(typeof address === "object" && address ? address.port : port);
		};
		server.once("error", onError);
		server.once("listening", onListening);
		server.listen(port, "127.0.0.1");
	});
	return (async () => {
		let port;
		for (const candidate of [...ports, 0]) {
			try { port = await listenOn(candidate); break; }
			catch (error) { if (error?.code !== "EADDRINUSE") throw error; }
		}
		if (port === undefined) throw new Error("All DevEco callback ports are in use.");
		server.on("error", (error) => finish({ error }));
		signal?.addEventListener("abort", onAbort, { once: true });
		timer = setTimeout(() => finish({ error: new Error(`${PROVIDER_NAME} sign-in timed out`) }), timeoutMs);
		return {
			port,
			wait: () => waitPromise,
			cancel: () => { if (!claimed) finish({ value: undefined }); },
			close: () => {
				finish({ error: new Error("DevEco callback server closed") });
				server.close();
				server.closeAllConnections();
			},
		};
	})();
}

function parseDevecoCallback(address, clientSecret) {
	let url;
	try { url = new URL(address.trim()); } catch { throw new Error("Expected the full Huawei callback URL."); }
	if (url.searchParams.get("code") !== clientSecret) throw new Error("DevEco callback mismatch.");
	const quit = url.searchParams.get("quit");
	if (quit === "true" || quit === "access_denied") {
		throw new Error(quit === "access_denied" ? "Huawei authorization was denied." : "Huawei sign-in was cancelled.");
	}
	const tempToken = url.searchParams.get("tempToken");
	const siteId = url.searchParams.get("siteId");
	if (!tempToken || !siteId) throw new Error("Huawei sign-in did not return a token.");
	return { tempToken, siteId };
}

export function createDevecoOAuth(profile, request = globalThis.fetch) {
	return {
		name: PROVIDER_NAME,
		loginLabel: "Sign in with Huawei account",
		async login(interaction) {
			const { signal } = interaction;
			signal.throwIfAborted();
			const clientSecret = randomUUID().replaceAll("-", "");
			const callback = await startDevecoCallbackServer(clientSecret, signal, profile.callbackPorts);
			try {
				const auth = new URL(devEcoUrl(profile.loginBaseUrl, profile.authPath));
				auth.search = new URLSearchParams({ port: String(callback.port), appid: profile.appId, code: clientSecret }).toString();
				interaction.notify({ type: "auth_url", url: auth.href, instructions: "Complete the Huawei sign-in in your browser. Only China-region accounts are supported." });
				const result = await waitForCallbackOrManualInput(interaction, callback, {
					message: "Paste the full Huawei callback URL if the browser cannot return automatically.",
					placeholder: "http://127.0.0.1:<port>/callback?code=...&tempToken=...&siteId=1",
				});
				const callbackData = result.type === "callback" ? result.value : parseDevecoCallback(result.input, clientSecret);
				if (callbackData.siteId !== "1") throw new Error("DevEco Code only supports China-region Huawei accounts.");
				const jwtToken = await exchangeTempToken(profile, callbackData.tempToken, signal, request);
				const userInfo = await checkJwtToken(profile, jwtToken, false, signal, request);
				return buildDevecoCredential(profile, jwtToken, userInfo);
			} finally { callback.close(); }
		},
		async refresh(credential, signal) {
			assertCredential(profile, credential);
			signal.throwIfAborted();
			const exp = parseJwtPayload(credential.refresh).exp;
			if (exp && Date.now() >= exp * 1000) throw new Error("DevEco sign-in has expired. Sign in again.");
			const userInfo = await checkJwtToken(profile, credential.refresh, true, signal, request);
			return buildDevecoCredential(profile, credential.refresh, userInfo, credential);
		},
		async toAuth(credential) {
			assertCredential(profile, credential);
			if (credential.devecoIsRealName === false) {
				throw new Error("Complete HUAWEI real-name authentication to use DevEco models.");
			}
			return { apiKey: credential.access, baseUrl: profile.modelBaseUrl };
		},
	};
}

function source(profile, credential) {
	return `${profile.binding}:${credential.devecoLoginId}`;
}

// Dynamic records may authorize only capabilities explicitly returned by the
// authenticated modelConfig endpoint. Do not trust remote display names, costs,
// routing URLs, headers, or other arbitrary model metadata.
function discoveredModel(profile, record) {
	if (!record || typeof record.id !== "string" || !/^[A-Za-z0-9._:/-]{1,200}$/.test(record.id) ||
		!Number.isSafeInteger(record.contextWindow) || record.contextWindow <= 0 || record.contextWindow > MAX_DISCOVERED_CONTEXT ||
		!Number.isSafeInteger(record.maxTokens) || record.maxTokens <= 0 || record.maxTokens > MAX_DISCOVERED_OUTPUT ||
		record.maxTokens > record.contextWindow || !Array.isArray(record.input) || !record.input.includes("text") ||
		!record.input.every(kind => kind === "text" || kind === "image") || typeof record.reasoning !== "boolean") return undefined;
	const efforts = record.reasoning ? knownEfforts(record.reasoningEfforts) : [];
	return {
		id: record.id, name: `${record.id} (${UNKNOWN_PRICING})`, label: UNKNOWN_PRICING,
		contextWindow: record.contextWindow, maxTokens: record.maxTokens, input: [...new Set(record.input)],
		reasoning: record.reasoning, reasoningEfforts: efforts,
		thinkingLevelMap: Object.fromEntries(EFFORT_ORDER.filter(level => level !== "none").map(level => [level, efforts.includes(level) ? level : null])),
		// Pi currently requires numeric cost; zero is an accounting sentinel,
		// not an assertion of free usage. The model name and label make this explicit.
		cost: { ...UNKNOWN_COST }, provider: PROVIDER_ID, api: "openai-completions", baseUrl: profile.modelBaseUrl,
	};
}

function readCatalog(profile, payload) {
	if (profile.catalogFormat === "openai") {
		if (!Array.isArray(payload?.data) || payload.data.length > 10_000) {
			throw new Error("Invalid DevEco model catalog.");
		}
		return payload.data.map((record) => ({ id: record?.id }));
	}
	const groups = payload?.body?.inner_models;
	if (payload?.code !== 200 || !Array.isArray(groups) || groups.length > 100) {
		throw new Error("Invalid DevEco model configuration.");
	}
	const discovered = [];
	const seen = new Set();
	const duplicates = new Set();
	for (const group of groups) {
		if (!Array.isArray(group?.model_configs) || group.model_configs.length > CATALOG_LIMIT) {
			throw new Error("Invalid DevEco model configuration group.");
		}
		for (const record of group.model_configs) {
			const id = record?.model_id;
			const approved = profile.models.get(id);
			if (!approved && !profile.discover) continue;
			if (profile.discover) {
				if (typeof id !== "string" || !/^[A-Za-z0-9._:/-]{1,200}$/.test(id)) continue;
				if (seen.has(id)) { duplicates.add(id); continue; }
				seen.add(id);
				if (seen.size > CATALOG_LIMIT) throw new Error("DevEco catalog exceeds model limit.");
			}
			const limit = (value) => {
				if (typeof value === "string" && /^[1-9][0-9]{0,9}$/.test(value)) value = Number(value);
				return Number.isSafeInteger(value) && value > 0 ? value : undefined;
			};
			const contextWindow = limit(record.context_window);
			const maxTokens = limit(record.output);
			if (!contextWindow || !maxTokens || !Array.isArray(record.input_modalities) ||
				!record.input_modalities.includes("text")) continue;
			if (profile.discover) {
				discovered.push({ id, contextWindow, maxTokens,
					input: ["text", "image"].filter(modality => record.input_modalities.includes(modality)),
					reasoning: record.thinking_mode === "on", reasoningEfforts: catalogEfforts(record.reasoning_effort),
				});
			} else {
				const context = Math.min(contextWindow, approved.contextWindow);
				discovered.push({
					id: approved.id, contextWindow: context,
					maxTokens: Math.min(maxTokens, approved.maxTokens, context),
					input: approved.input.filter((modality) => record.input_modalities.includes(modality)),
					reasoning: approved.reasoning && record.thinking_mode === "on",
					reasoningEfforts: catalogEfforts(record.reasoning_effort),
				});
			}
		}
	}
	return profile.discover ? discovered.filter(record => !duplicates.has(record.id)) : discovered;
}

function boundedModel(profile, record) {
	const approved = profile.models.get(record?.id);
	if (!approved) return undefined;
	const contextWindow = Number.isSafeInteger(record.contextWindow) && record.contextWindow > 0
		? Math.min(record.contextWindow, approved.contextWindow) : approved.contextWindow;
	const maxTokens = Number.isSafeInteger(record.maxTokens) && record.maxTokens > 0
		? Math.min(record.maxTokens, approved.maxTokens, contextWindow) : Math.min(approved.maxTokens, contextWindow);
	const input = Array.isArray(record.input)
		? approved.input.filter((modality) => record.input.includes(modality)) : approved.input;
	if (!input.includes("text")) return undefined;
	const reasoning = approved.reasoning && record.reasoning !== false;
	const hasEffortMetadata = Array.isArray(record.reasoningEfforts) || Array.isArray(approved.reasoningEfforts);
	const declared = Array.isArray(record.reasoningEfforts) ? knownEfforts(record.reasoningEfforts) : approved.reasoningEfforts ?? [];
	const efforts = reasoning ? declared.filter(level => !approved.reasoningEfforts || approved.reasoningEfforts.includes(level)) : [];
	const { reasoningEfforts: _approvedEfforts, ...metadata } = approved;
	// Pi only exposes extended tiers through this map. Populate it exclusively
	// from the approved/discovered intersection; null hides unavailable tiers.
	const thinkingLevelMap = reasoning && hasEffortMetadata
		? Object.fromEntries(EFFORT_ORDER.filter(level => level !== "none").map(level => [level, efforts.includes(level) ? level : null]))
		: undefined;
	return {
		...metadata, contextWindow, maxTokens, input, reasoning,
		...(reasoning && hasEffortMetadata ? { reasoningEfforts: efforts, thinkingLevelMap } : {}),
		provider: PROVIDER_ID, api: "openai-completions", baseUrl: profile.modelBaseUrl,
	};
}

// Adapt the wire protocol inside the provider, without a loopback proxy.
// Protocol differences are handled here rather than modifying Pi's shared API.
export function normalizeDevecoRequest(body, model) {
	if (!body || typeof body !== "object" || Array.isArray(body) || body.model !== model.id || body.stream !== true) {
		throw new Error("DevEco requires a streaming request for the selected model.");
	}
	const outgoing = { ...body };
	if (Array.isArray(body.messages)) {
		outgoing.messages = body.messages.map(message => message?.role === "developer" ? { ...message, role: "system" } : message);
	}
	// Explicitly cap the actual API field. Do not allow an ignored newer
	// OpenAI field to turn a bounded generation into an unlimited one.
	const requested = [body.max_tokens, body.max_completion_tokens].filter(value => value !== undefined);
	if (requested.some(value => !Number.isSafeInteger(value) || value <= 0)) throw new Error("Invalid DevEco output token limit.");
	const cap = positiveInteger(model.maxTokens, "maximum output tokens");
	outgoing.max_tokens = Math.min(cap, ...requested);
	delete outgoing.max_completion_tokens;
	delete outgoing.store;
	delete outgoing.prompt_cache_key;
	delete outgoing.prompt_cache_retention;
	// The DevEco chat template can emit reasoning on its own SSE field rather
	// than interleaving it with answer text. Pi already understands reasoning_content.
	if (model.reasoning === true) {
		const kwargs = body.chat_template_kwargs;
		if (kwargs === undefined || (kwargs && typeof kwargs === "object" && !Array.isArray(kwargs))) {
			outgoing.chat_template_kwargs = { enable_thinking: true, ...kwargs };
		}
		if (body.reasoning_effort !== undefined) {
			const raw = typeof body.reasoning_effort === "string" ? body.reasoning_effort.trim().toLowerCase() : "";
			const requested = raw === "off" ? "none" : raw;
			const levels = knownEfforts(model.reasoningEfforts);
			if (!EFFORT_ORDER.includes(requested)) throw new Error("Unsupported DevEco reasoning effort.");
			if (requested === "none") {
				// Explicit off is authoritative even if the template or adapter defaults on.
				const kwargs = outgoing.chat_template_kwargs;
				outgoing.chat_template_kwargs = { ...(kwargs && typeof kwargs === "object" && !Array.isArray(kwargs) ? kwargs : {}), enable_thinking: false };
				outgoing.thinking = { type: "disabled" };
				if (levels.includes("none")) outgoing.reasoning_effort = "none";
				else delete outgoing.reasoning_effort;
			} else if (Array.isArray(model.reasoningEfforts) && !levels.length) {
				throw new Error("No common approved DevEco reasoning effort is available.");
			} else if (!levels.length || levels.includes(requested)) outgoing.reasoning_effort = requested;
			else {
				const target = EFFORT_ORDER.indexOf(requested);
				// Match the closest advertised tier, choosing a weaker tier on ties.
				outgoing.reasoning_effort = [...levels].sort((a, b) =>
					Math.abs(EFFORT_ORDER.indexOf(a) - target) - Math.abs(EFFORT_ORDER.indexOf(b) - target) ||
					EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b))[0];
			}
		}
	}
	const choice = body.tool_choice;
	if (choice !== undefined) {
		const type = typeof choice === "string" ? choice : choice?.type;
		if (["auto", "none", "required"].includes(type)) outgoing.tool_choice = type;
		else if (type === "function" || type === "tool") {
			const name = choice.function?.name ?? choice.name;
			const permitted = Array.isArray(body.tools) ? body.tools.filter(tool => tool?.type === "function" && tool.function?.name === name) : [];
			if (typeof name !== "string" || permitted.length !== 1) throw new Error("DevEco cannot honor the requested named tool.");
			outgoing.tools = permitted;
			outgoing.tool_choice = "required";
		} else throw new Error("Unsupported DevEco tool selection.");
	}
	return outgoing;
}

async function nativeRequestBody(input, init, model, explicitOff) {
	let raw = init?.body;
	if (raw === undefined && input instanceof Request) raw = await input.clone().text();
	if (typeof raw !== "string") throw new Error("DevEco requires a JSON request body.");
	let body;
	try { body = JSON.parse(raw); } catch { throw new Error("Invalid DevEco JSON request body."); }
	// streamSimple drops the explicit off selection before producing the body.
	if (model.reasoning && (explicitOff || (Array.isArray(model.reasoningEfforts) && !model.reasoningEfforts.some(level => level !== "none")))) {
		body = { ...body, reasoning_effort: "off" };
	}
	return JSON.stringify(normalizeDevecoRequest(body, model));
}

// Only business errors that arrive before any meaningful SSE event may be
// safely retried. Never replay a request after output or tool calls began.
const CAPACITY_DELAYS = [10, 20, 30];

function initialGatewayError(frame) {
	try {
		const event = JSON.parse(frame);
		if (Array.isArray(event?.choices) && event.choices.length) return undefined;
		const error = gatewayError(event);
		if (error.type || (event?.error && error.code) || error.code === "401" || error.code === "403") return error;
	} catch {}
}

function gatewayChatFailure(response, error, status = response.status, retryAfter) {
	const headers = new Headers({ "x-codey-deveco-wire-status": String(response.status) });
	const retry = retryAfter ?? response.headers.get("retry-after");
	if (retry && (/^\d{1,8}(?:\.\d{1,3})?$/.test(retry) || /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(retry))) headers.set("retry-after", retry);
	const retryMs = response.headers.get("retry-after-ms");
	if (retryMs && /^\d{1,9}$/.test(retryMs)) headers.set("retry-after-ms", retryMs);
	if (status === 304) return new Response(null, { status, headers });
	const overflow = error.type === "OverLimitRequestBody" && error.code === "400";
	if (overflow) headers.set("x-codey-deveco-business-code", error.code);
	return Response.json({ error: {
		type: error.type ?? "invalid_request_error",
		code: overflow ? "context_length_exceeded" : error.code,
		message: `DevEco gateway (${responseStatus(response.status, error)}): ${error.message ?? "The gateway rejected the request."}`,
	} }, { status, headers });
}

// Redact error frames even after assistant output has started. Never change a
// midstream error into a retryable HTTP failure, and retain successful frames.
function sanitizeSseFrame(frame) {
	const lines = frame.split(/\r\n|\r|\n/);
	const data = lines.filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
	const eventError = lines.some(line => /^event:\s*error\s*$/.test(line));
	if (!eventError && !data) return frame;
	if (!eventError && data === "[DONE]") return frame;
	let event;
	try { event = JSON.parse(data); } catch {}
	if (event && !eventError && !event.error && !initialGatewayError(data)) return frame;
	const error = gatewayError(event);
	return "data: " + JSON.stringify({ error: {
		type: error.type ?? "invalid_request_error", code: error.code,
		message: `DevEco gateway (${responseStatus(200, error)}): ${error.message ?? "The gateway rejected the request."}`,
	} });
}

async function prepareSseResponse(response, attempt, release, detach, signal) {
	const reader = response.body?.getReader();
	if (!reader) { detach(); return response; }
	const chunks = [];
	let bytes = 0;
	let pending = "";
	const decoder = new TextDecoder();
	let done = false;
	let initialError;
	try {
		while (bytes < FIRST_EVENT_LIMIT) {
			const next = await reader.read();
			if (next.done) { done = true; break; }
			chunks.push(next.value);
			const inspected = next.value.subarray(0, FIRST_EVENT_LIMIT - bytes);
			bytes += inspected.byteLength;
			pending += decoder.decode(inspected, { stream: true });
			let first;
			for (;;) {
				const match = /(?:\r\n|\r(?!\n)|\n){2}/.exec(pending);
				if (!match) break;
				const frame = pending.slice(0, match.index);
				pending = pending.slice(match.index + match[0].length);
				// SSE comments and empty heartbeat frames are not model output.
				const data = frame.split(/\r\n|\r|\n/).filter(line => line.startsWith("data:"))
					.map(line => line.slice(5).trimStart()).join("\n");
				if (data) { first = data; break; }
			}
			if (first !== undefined) { initialError = initialGatewayError(first); break; }
		}
	} catch (error) {
		detach();
		try { await reader.cancel(); } catch {}
		throw error;
	}
	if (initialError) {
		detach();
		try { await reader.cancel(); } catch {}
		// An SSE denial is not an HTTP auth failure. Only the explicit capacity
		// signal is retryable, and only before the gateway has emitted output.
		if (initialError.type === "ModelServiceRateLimit" && initialError.code === "403") {
			return gatewayChatFailure(response, initialError, 429, String(CAPACITY_DELAYS[Math.min(attempt, 2)]));
		}
		return gatewayChatFailure(response, initialError, 400);
	}
	let index = 0;
	const streamDecoder = new TextDecoder();
	const encoder = new TextEncoder();
	let streamPending = "";
	const emitFrames = (controller, text, final = false) => {
		streamPending += text;
		for (;;) {
			const match = /(?:\r\n|\r(?!\n)|\n){2}/.exec(streamPending);
			if (!match) break;
			if (match.index > SSE_FRAME_LIMIT) throw new Error("DevEco SSE frame exceeded the size limit.");
			const frame = streamPending.slice(0, match.index);
			streamPending = streamPending.slice(match.index + match[0].length);
			controller.enqueue(encoder.encode(sanitizeSseFrame(frame) + match[0]));
		}
		if (streamPending.length > SSE_FRAME_LIMIT) throw new Error("DevEco SSE frame exceeded the size limit.");
		if (final && streamPending) {
			controller.enqueue(encoder.encode(sanitizeSseFrame(streamPending) + "\n\n"));
			streamPending = "";
		}
	};
	const stream = new ReadableStream({
		async pull(controller) {
			try {
				if (index < chunks.length) { emitFrames(controller, streamDecoder.decode(chunks[index++], { stream: true })); return; }
				if (!done) {
					const next = await reader.read();
					done = next.done;
					if (!done) { emitFrames(controller, streamDecoder.decode(next.value, { stream: true })); return; }
				}
				emitFrames(controller, streamDecoder.decode(), true);
				detach();
				controller.close();
			} catch (error) { detach(); void reader.cancel().catch(() => {}); controller.error(error instanceof Error && error.message === "DevEco SSE frame exceeded the size limit." ? error : new Error("DevEco gateway stream was interrupted.")); }
		},
		async cancel(reason) {
			detach();
			await Promise.allSettled([reader.cancel(reason), signal?.aborted || reason?.name === "AbortError" ? release() : Promise.resolve()]);
		},
	});
	const headers = new Headers(response.headers);
	headers.delete("content-length");
	headers.delete("content-encoding");
	return new Response(stream, { status: response.status, statusText: response.statusText, headers });
}

export function createDevecoProvider(profile, request = globalThis.fetch, streams = openAICompletionsApi()) {
	let models = [];
	let activeSource;
	let activeAccessHash;
	const oauth = createDevecoOAuth(profile, request);
	const accessHash = (access) => createHash("sha256").update(access).digest("hex");
	if (profile.discover) {
		const toAuth = oauth.toAuth;
		oauth.toAuth = async (credential) => {
			const auth = await toAuth(credential);
			// A token renewal may happen separately from catalog refresh. It can
			// update the credential only for the same login instance.
			if (activeSource === source(profile, credential)) activeAccessHash = accessHash(auth.apiKey);
			return auth;
		};
	}
	const runtimeId = randomUUID();
	const scopedOptions = (model, options) => {
		if (profile.catalogFormat !== "deveco-model-config") {
			return { ...options, fetch: (input, init) => {
				const url = new URL(input instanceof Request ? input.url : input);
				if (url.href !== profile.modelBaseUrl + "/chat/completions") {
					throw new Error("DevEco model request attempted an unapproved endpoint.");
				}
				return (options?.fetch ?? request)(input, { ...init, redirect: "error" });
			} };
		}
		const transport = options?.fetch ?? request;
		const requestSource = activeSource;
		// Derive opaque identifiers from Codey's own session, not project paths
		// or Huawei client identities. Bind continuity to the active login.
		const continuity = !options?.disableContinuation && typeof options?.sessionId === "string" && options.sessionId.length > 0;
		const hash = (purpose) => createHash("sha256").update(JSON.stringify([
			profile.binding, activeSource ?? runtimeId, model.id, options?.sessionId, purpose,
		])).digest("hex");
		const sessionId = continuity ? "ses_" + hash("session").slice(0, 26) : undefined;
		const chatId = continuity ? hash("chat").slice(0, 32) : randomUUID().replaceAll("-", "");
		const taskId = "msg_" + randomUUID().replaceAll("-", "").slice(0, 26);
		let capacityAttempt = 0;
		return {
			...options,
			maxRetries: Math.min(3, Math.max(0, options?.maxRetries ?? 3)),
			fetch: async (input, init) => {
				const url = new URL(input instanceof Request ? input.url : input);
				if (url.href !== profile.modelBaseUrl + "/chat/completions") {
					throw new Error("DevEco model request attempted an unapproved endpoint.");
				}
				const headers = new Headers(input instanceof Request ? input.headers : undefined);
				for (const [key, value] of new Headers(init?.headers)) headers.set(key, value);
				headers.set("accept", "text/event-stream");
				headers.set("lang", "en");
				headers.set("chat-id", chatId);
				// Never impersonate the DevEco application. The gateway receives
				// Codey's real identity, and may reject an unauthorized client.
				headers.set("x-deveco-client", "codey@" + codeyVersion);
				headers.set("user-agent", "Codey/" + codeyVersion);
				headers.set("x-deveco-improvement-enabled", "false");
				headers.set("x-deveco-task", taskId);
				for (const header of ["x-deveco-project", "x-deveco-parent-session", "x-deveco-request", "x-session-affinity", "x-deveco-agent",
					"session-id", "x-deveco-session"]) headers.delete(header);
				if (sessionId) {
					headers.set("session-id", sessionId);
					headers.set("x-deveco-session", sessionId);
				}
				const explicitOff = options?.reasoning === "off" || options?.reasoningEffort === "off" || options?.reasoningEffort === "none";
				const body = await nativeRequestBody(input, init, model, explicitOff);
				headers.set("content-type", "application/json");
				headers.delete("content-length");
				const auth = headers.get("authorization");
				if (profile.discover && (activeSource !== requestSource || !activeAccessHash ||
					!auth?.startsWith("Bearer ") || accessHash(auth.slice(7)) !== activeAccessHash)) {
					throw new Error("DevEco request requires the credential belonging to the authenticated catalog.");
				}
				const transportSignal = init?.signal !== undefined ? init.signal : input instanceof Request ? input.signal : undefined;
				const signals = [...new Set([options?.signal, transportSignal].filter(Boolean))];
				const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
				let active = true;
				let releasePromise;
				const release = () => {
					if (releasePromise) return releasePromise;
					if (!profile.queueEndpoint || !sessionId || !auth?.startsWith("Bearer ")) return Promise.resolve();
					// This endpoint is opt-in, exact, same-origin and uses only
					// the current request's own session/task. Cleanup is best-effort.
					const queue = new URL(profile.queueEndpoint);
					queue.searchParams.set("modelId", model.id);
					releasePromise = Promise.resolve().then(() => transport(queue.href, {
						method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
						headers: {
							authorization: auth, "content-type": "application/json", "session-id": sessionId,
							"x-deveco-session": sessionId, "x-deveco-task": taskId, "chat-id": chatId,
						},
					})).then(async response => { try { await response.body?.cancel(); } catch {} }).catch(() => {});
					return releasePromise;
				};
				const onAbort = () => { if (active) void release(); };
				const detach = () => { active = false; signal?.removeEventListener("abort", onAbort); };
				signal?.throwIfAborted();
				signal?.addEventListener("abort", onAbort, { once: true });
				try {
					const response = await transport(input, { ...init, body, headers, redirect: "error", signal });
					if (!response.ok) {
						const error = gatewayError(await readErrorJson(response));
						signal?.throwIfAborted();
						detach();
						return gatewayChatFailure(response, error);
					}
					if (response.status === 200 && response.headers.get("content-type")?.includes("application/json")) {
						// DevEco reports missing/invalid gateway tokens and other
						// business failures as an HTTP 200 JSON envelope, not SSE.
						const error = gatewayError(await readErrorJson(response));
						signal?.throwIfAborted();
						detach();
						return gatewayChatFailure(response, error, 400);
					}
					if (response.status !== 200 || !response.headers.get("content-type")?.includes("text/event-stream")) {
						const error = gatewayError(await readErrorJson(response));
						detach();
						return gatewayChatFailure(response, error, 400);
					}
					const checked = await prepareSseResponse(response, capacityAttempt, release, detach, signal);
					if (checked.status === 429 && checked.headers.get("x-codey-deveco-wire-status") === "200") capacityAttempt++;
					return checked;
				} catch (error) { detach(); throw error; }
			},
		};
	};
	const asModel = (record) => profile.discover ? discoveredModel(profile, record) : boundedModel(profile, record);
	const canonicalModel = (requested) => {
		const approved = profile.models.get(requested?.id);
		const discovered = models.find(item => item.id === requested?.id);
		if (profile.discover ? !activeSource || !discovered : !approved || (activeSource && !discovered)) throw new Error("DevEco model is not authorized by the current catalog.");
		return structuredClone(asModel(discovered ?? approved));
	};
	const restoredModel = (model) => {
		if (!model || model.provider !== PROVIDER_ID || (!profile.discover && !profile.models.has(model.id))) return undefined;
		if (profile.catalogFormat === "deveco-model-config" && (!Number.isSafeInteger(model.contextWindow) || model.contextWindow <= 0 ||
			!Number.isSafeInteger(model.maxTokens) || model.maxTokens <= 0 || model.maxTokens > model.contextWindow ||
			!Array.isArray(model.input) || !model.input.includes("text") || typeof model.reasoning !== "boolean")) return undefined;
		return asModel(model);
	};
	return {
		id: PROVIDER_ID,
		name: PROVIDER_NAME,
		baseUrl: profile.modelBaseUrl,
		auth: { oauth },
		getModels: () => structuredClone(models),
		async refreshModels(context) {
			const credential = context.credential;
			if (!credential) {
				await context.publish({ ...(profile.discover && context.stored ? { persist: null } : {}), update: () => { models = []; activeSource = undefined; activeAccessHash = undefined; } });
				return;
			}
			try {
				assertCredential(profile, credential);
				if (profile.discover) await oauth.toAuth(credential);
			} catch (error) {
				await context.publish({ update: () => { models = []; activeSource = undefined; activeAccessHash = undefined; } });
				throw error;
			}
			const catalogSource = source(profile, credential);
			let restored = activeSource === catalogSource ? models : context.stored?.source === catalogSource &&
				Array.isArray(context.stored.models) && context.stored.models.length <= CATALOG_LIMIT
				? context.stored.models.map(restoredModel).filter(Boolean)
				: [];
			if (profile.discover) {
				const counts = new Map();
				for (const model of restored) counts.set(model.id, (counts.get(model.id) ?? 0) + 1);
				restored = restored.filter(model => counts.get(model.id) === 1);
			}
			if (!await context.publish({ update: () => { models = restored; activeSource = catalogSource; activeAccessHash = accessHash(credential.access); } }) ||
				!context.allowNetwork || context.signal.aborted) return;
			const response = await request(profile.catalogEndpoint, {
				headers: { authorization: `Bearer ${credential.access}`, accept: "application/json" },
				redirect: "error", signal: context.signal,
			});
			const invalidateCatalog = () => context.publish({ persist: { models: [], checkedAt: Date.now(), source: catalogSource },
				update: () => { models = []; activeSource = catalogSource; } });
			let catalog;
			if (response.ok) {
				try { catalog = await response.json(); } catch {
					if (profile.discover) await invalidateCatalog();
					throw new Error("Invalid DevEco model catalog JSON.");
				}
			} else catalog = await readErrorJson(response);
			context.signal.throwIfAborted();
			const error = gatewayError(catalog);
			const denied = [401, 403].includes(response.status) || ["401", "403", "access_denied", "insufficient_scope"].includes(error.code) ||
				["authentication_error", "permission_error"].includes(error.type);
			if (denied || (profile.discover && response.ok && catalog?.code !== 200)) await invalidateCatalog();
			if (!response.ok || denied || (profile.catalogFormat === "deveco-model-config" && catalog?.code !== 200 && error.code)) {
				throw new Error(`DevEco model catalog ${denied ? "access denied" : "request failed"} (${responseStatus(response.status, error)}).`);
			}
			let records;
			try { records = readCatalog(profile, catalog); } catch (error) {
				if (profile.discover) await invalidateCatalog();
				throw error;
			}
			const refreshed = [...new Map(records.map(asModel).filter(Boolean).map((model) => [model.id, model])).values()];
			context.signal.throwIfAborted();
			await context.publish({ persist: { models: structuredClone(refreshed), checkedAt: Date.now(), source: catalogSource },
				update: () => { models = refreshed; activeSource = catalogSource; } });
		},
		filterModels(catalog, credential) {
			try { assertCredential(profile, credential); } catch { return []; }
			if (activeSource !== source(profile, credential) || (profile.discover && credential.devecoIsRealName === false)) return [];
			return structuredClone(models.filter((model) => catalog.some((item) => item?.id === model.id)));
		},
		chatApis: ["openai-completions"],
		stream: (model, context, options) => {
			const canonical = canonicalModel(model);
			return streams.stream(canonical, context, scopedOptions(canonical, options));
		},
		streamSimple: (model, context, options) => {
			const canonical = canonicalModel(model);
			return streams.streamSimple(canonical, context, scopedOptions(canonical, options));
		},
	};
}

// Metadata-only desktop discovery uses the same profile, credential and cache
// restoration rules as the native runtime, without opening an auth/session store
// or resolving/renewing access tokens. A stale access token can be renewed by a
// later real turn; an explicitly expired login JWT cannot.
export async function cachedDevecoModels(credential, stored, env = process.env) {
	if (!credential || !stored || !Number.isFinite(stored.checkedAt) || stored.checkedAt <= 0) return [];
	try {
		const profile = parseDevecoProfile(env.CODEY_DEVECO_OAUTH_PROFILE) ?? defaultDevecoProfile();
		assertCredential(profile, credential);
		if (credential.devecoCountryCode !== undefined && credential.devecoCountryCode !== "CN") return [];
		const jwt = credential.refresh.split(".");
		if (jwt.length !== 3 || !jwt.every(Boolean)) return [];
		// Decode local JWT claims only to recognize an expired login. This is
		// not signature validation; the trust source is the private OAuth cache.
		const claims = JSON.parse(Buffer.from(jwt[1], "base64url").toString("utf8"));
		if (!claims || typeof claims !== "object" || Array.isArray(claims)) return [];
		const exp = claims.exp;
		if (exp !== undefined && (!Number.isFinite(exp) || exp <= 0 || Date.now() >= exp * 1000)) return [];
		const provider = createDevecoProvider(profile, () => { throw new Error("Network unavailable in passive DevEco discovery."); });
		await provider.auth.oauth.toAuth(credential);
		await provider.refreshModels({ credential, stored, allowNetwork: false, signal: new AbortController().signal,
			async publish({ update }) { update?.(); return true; },
		});
		return provider.filterModels(provider.getModels(), credential);
	} catch { return []; }
}

export function configuredDevecoProvider(env = process.env) {
	const profile = parseDevecoProfile(env.CODEY_DEVECO_OAUTH_PROFILE) ?? defaultDevecoProfile();
	return createDevecoProvider(profile);
}

export default function devecoProviderExtension(pi) {
	const provider = configuredDevecoProvider();
	// Only ordinary interactive Codey needs to defer post-login selection until
	// the dynamic catalog arrives. Passive ACP/host discovery must not initiate
	// a network refresh through Pi's initial-model recommendation path.
	if (!process.env.CODEY_DEVECO_OAUTH_PROFILE) provider.getDefaultModelId = () => undefined;
	pi.registerProvider(provider);
}
