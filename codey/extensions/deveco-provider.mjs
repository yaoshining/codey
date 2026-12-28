// Opt-in native provider for an independently authorized DevEco model gateway.
// Do not use DevEco CLI's application identity or its existing credentials.
import { createHash, randomUUID } from "node:crypto";
import { codeyVersion } from "../version.mjs";
import { openAICompletionsApi } from "../../packages/ai/src/api/openai-completions.lazy.ts";
import {
	authorizationCodeFromRedirect,
	catchOAuthRedirectInApp,
	startOAuthCallbackServer,
	waitForCallbackOrManualInput,
} from "../../packages/ai/src/auth/oauth/callback-server.ts";
import { generatePKCE } from "../../packages/ai/src/auth/oauth/pkce.ts";

const PROVIDER_ID = "deveco";
const PROVIDER_NAME = "Huawei DevEco (authorized gateway)";
const CATALOG_LIMIT = 500;
const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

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

function positiveInteger(value, field) {
	if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid DevEco ${field}.`);
	return value;
}

// Only an explicit host-side profile enables the provider. There are no default
// client IDs, scopes, endpoints, models, or claims of subscription entitlement.
export function parseDevecoProfile(raw) {
	if (!raw) return undefined;
	if (typeof raw !== "string" || raw.length > 64 * 1024) throw new Error("Invalid DevEco OAuth profile size.");
	let profile;
	try { profile = JSON.parse(raw); } catch { throw new Error("Invalid CODEY_DEVECO_OAUTH_PROFILE JSON."); }
	if (!profile || typeof profile !== "object" || Array.isArray(profile) ||
		typeof profile.clientId !== "string" || !/^[A-Za-z0-9._:-]{1,200}$/.test(profile.clientId) ||
		typeof profile.scope !== "string" || !profile.scope.trim() || profile.scope.length > 2048) {
		throw new Error("A separately approved DevEco OAuth client ID and model-access scope are required.");
	}
	const scopes = [...new Set(profile.scope.trim().split(/\s+/))].sort();
	if (scopes.every((scope) => ["openid", "profile", "email", "offline_access"].includes(scope))) {
		throw new Error("DevEco model access requires a service-authorized scope, not just account login.");
	}
	let redirect;
	try { redirect = new URL(profile.redirectUri); } catch { throw new Error("Invalid DevEco OAuth callback."); }
	if (redirect.protocol !== "http:" || redirect.hostname !== "127.0.0.1" || !redirect.port ||
		redirect.username || redirect.password || redirect.search || redirect.hash || redirect.pathname === "/") {
		throw new Error("Register a fixed HTTP 127.0.0.1 loopback callback with the authorized Huawei OAuth application.");
	}
	if (!Array.isArray(profile.models) || !profile.models.length || profile.models.length > CATALOG_LIMIT) {
		throw new Error("DevEco requires approved model capability metadata; model IDs and limits must not be guessed.");
	}
	const models = new Map();
	for (const model of profile.models) {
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
	const authorizationEndpoint = huaweiUrl(profile.authorizationEndpoint, "authorization");
	const tokenEndpoint = huaweiUrl(profile.tokenEndpoint, "token");
	const modelBaseUrl = huaweiUrl(profile.modelBaseUrl, "model", true);
	const scope = scopes.join(" ");
	const redirectUri = redirect.href;
	const catalogFormat = profile.catalogFormat ?? "openai";
	if (!["openai", "deveco-model-config"].includes(catalogFormat)) {
		throw new Error("Unknown DevEco catalog protocol.");
	}
	const catalogEndpoint = catalogFormat === "deveco-model-config"
		? huaweiUrl(profile.catalogEndpoint, "catalog", false, true)
		: modelBaseUrl + "/models";
	const queueEndpoint = profile.queueEndpoint === undefined ? undefined
		: huaweiUrl(profile.queueEndpoint, "queue");
	if (queueEndpoint && (catalogFormat !== "deveco-model-config" ||
		new URL(queueEndpoint).origin !== new URL(modelBaseUrl).origin)) {
		throw new Error("DevEco queue endpoint must belong to the approved model gateway.");
	}
	// Bind the OAuth credential/cache to the exact catalog and protocol too.
	const binding = createHash("sha256").update([
		profile.clientId, scope, authorizationEndpoint, tokenEndpoint, modelBaseUrl, redirectUri,
		catalogFormat, catalogEndpoint, queueEndpoint ?? "",
	].join("\0")).digest("hex");
	return {
		clientId: profile.clientId, scope, authorizationEndpoint, tokenEndpoint, modelBaseUrl,
		redirectUri, binding, models, catalogFormat, catalogEndpoint, queueEndpoint,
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

async function exchangeToken(profile, fields, signal, request, previous) {
	signal.throwIfAborted();
	const response = await request(profile.tokenEndpoint, {
		method: "POST",
		redirect: "error",
		headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
		body: new URLSearchParams({ client_id: profile.clientId, ...fields }),
		signal,
	});
	// Do not include provider response bodies, authorization codes, or tokens in errors.
	if (!response.ok) throw new Error(`DevEco OAuth token exchange failed (HTTP ${response.status}).`);
	let data;
	try { data = await response.json(); } catch { throw new Error("DevEco OAuth returned invalid JSON."); }
	const refresh = data?.refresh_token ?? previous?.refresh;
	const seconds = Number(data?.expires_in);
	if (typeof data?.access_token !== "string" || !data.access_token || typeof refresh !== "string" || !refresh ||
		!Number.isFinite(seconds) || seconds <= 0 || seconds > 31_536_000 ||
		(data.token_type !== undefined && String(data.token_type).toLowerCase() !== "bearer")) {
		throw new Error("DevEco OAuth returned an invalid or incomplete token response.");
	}
	if (data.scope !== undefined && (typeof data.scope !== "string" ||
		!profile.scope.split(" ").every((scope) => data.scope.split(/\s+/).includes(scope)))) {
		throw new Error("DevEco OAuth did not grant all requested scopes.");
	}
	signal.throwIfAborted();
	return {
		type: "oauth", access: data.access_token, refresh, expires: Date.now() + seconds * 1000,
		devecoBinding: profile.binding, devecoLoginId: previous?.devecoLoginId ?? randomUUID(),
	};
}

export function createDevecoOAuth(profile, request = globalThis.fetch) {
	return {
		name: PROVIDER_NAME,
		loginLabel: "Sign in to authorized Huawei DevEco",
		async login(interaction) {
			const { signal } = interaction;
			signal.throwIfAborted();
			const state = randomUUID();
			const { verifier, challenge } = await generatePKCE();
			const redirect = new URL(profile.redirectUri);
			const verifyCallbackAddress = (address) => {
				let actual;
				try { actual = new URL(address.trim()); } catch { throw new Error("Invalid DevEco callback URL."); }
				if (actual.origin + actual.pathname !== redirect.origin + redirect.pathname || actual.hash ||
					actual.username || actual.password) throw new Error("DevEco callback URI mismatch.");
				return actual.href;
			};
			const complete = (code, redirectUri) => {
				if (redirectUri !== profile.redirectUri) throw new Error("DevEco callback URI mismatch.");
				return exchangeToken(profile, {
					grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: verifier,
				}, signal, request);
			};
			const checkedInteraction = interaction.catchRedirect ? { ...interaction,
				catchRedirect: async (request) => {
					const caught = await interaction.catchRedirect(request);
					if (!caught) return undefined;
					if (caught.uri !== profile.redirectUri) throw new Error("DevEco callback URI mismatch.");
					return { uri: caught.uri, wait: async () => verifyCallbackAddress(await caught.wait()) };
				},
			} : interaction;
			const callback = await catchOAuthRedirectInApp(checkedInteraction, {
				providerName: PROVIDER_NAME, accepts: { type: "exact", uri: profile.redirectUri }, state, complete,
			}) ?? await startOAuthCallbackServer({
				providerName: PROVIDER_NAME, host: redirect.hostname, port: Number(redirect.port),
				path: redirect.pathname, state, signal, timeoutMs: 180_000, complete,
			});
			try {
				if (callback.redirectUri !== profile.redirectUri) throw new Error("DevEco callback URI mismatch.");
				const auth = new URL(profile.authorizationEndpoint);
				auth.search = new URLSearchParams({
					client_id: profile.clientId, redirect_uri: profile.redirectUri, response_type: "code",
					scope: profile.scope, state, code_challenge: challenge, code_challenge_method: "S256",
				}).toString();
				interaction.notify({ type: "auth_url", url: auth.href, instructions: "Complete the Huawei authorization in your browser. Review the application and scope before consenting." });
				const result = await waitForCallbackOrManualInput(interaction, callback, {
					message: "Paste the full Huawei callback URL if the browser cannot return automatically.",
					placeholder: profile.redirectUri,
				});
				if (result.type === "callback") return result.value;
				return complete(authorizationCodeFromRedirect(verifyCallbackAddress(result.input), PROVIDER_NAME, state), profile.redirectUri);
			} finally { callback.close(); }
		},
		async refresh(credential, signal) {
			assertCredential(profile, credential);
			return exchangeToken(profile, { grant_type: "refresh_token", refresh_token: credential.refresh }, signal, request, credential);
		},
		async toAuth(credential) {
			assertCredential(profile, credential);
			return { apiKey: credential.access, baseUrl: profile.modelBaseUrl };
		},
	};
}

function source(profile, credential) {
	return `${profile.binding}:${credential.devecoLoginId}`;
}

// Native DevEco discovery uses a nested modelConfig response. Intersect it
// with explicit authorized metadata; never infer billing or enable unapproved
// model IDs. This parser is independently implemented for the public wire shape.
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
	for (const group of groups) {
		if (!Array.isArray(group?.model_configs) || group.model_configs.length > CATALOG_LIMIT) {
			throw new Error("Invalid DevEco model configuration group.");
		}
		for (const record of group.model_configs) {
			const approved = profile.models.get(record?.model_id);
			if (!approved) continue;
			const limit = (value) => {
				if (typeof value === "string" && /^[1-9][0-9]{0,9}$/.test(value)) value = Number(value);
				return Number.isSafeInteger(value) && value > 0 ? value : undefined;
			};
			const contextWindow = limit(record.context_window);
			const maxTokens = limit(record.output);
			// Prefer bounded, complete capabilities rather than default guesses.
			if (!contextWindow || !maxTokens || !Array.isArray(record.input_modalities) ||
				!record.input_modalities.includes("text")) continue;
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
	return discovered;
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
	return {
		...metadata, contextWindow, maxTokens, input, reasoning,
		...(reasoning && hasEffortMetadata ? { reasoningEfforts: efforts } : {}),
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
			if (requested === "none" && !levels.includes("none")) {
				// Express off without promoting the request into nonzero thinking.
				delete outgoing.reasoning_effort;
				outgoing.thinking = { type: "disabled" };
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

async function nativeRequestBody(input, init, model) {
	let raw = init?.body;
	if (raw === undefined && input instanceof Request) raw = await input.clone().text();
	if (typeof raw !== "string") throw new Error("DevEco requires a JSON request body.");
	let body;
	try { body = JSON.parse(raw); } catch { throw new Error("Invalid DevEco JSON request body."); }
	return JSON.stringify(normalizeDevecoRequest(body, model));
}

// Only business errors that arrive before any meaningful SSE event may be
// safely retried. Never replay a request after output or tool calls began.
const FIRST_EVENT_LIMIT = 64 * 1024;
const CAPACITY_DELAYS = [10, 20, 30];

function initialGatewayError(frame) {
	try {
		const event = JSON.parse(frame);
		const error = event?.error ?? event;
		if (error?.type === "ModelServiceRateLimit" && String(error.code) === "403") return "capacity";
		if (error?.type === "OverLimitRequestBody" && String(error.code) === "400") return "context";
	} catch {}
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
		// Use the existing Pi retry budget/backoff, carrying the original wire
		// status and the precise business error instead of conflating it with
		// invalid OAuth. No 401, generic 403 or midstream error is converted.
		if (initialError === "context") return Response.json({ error: {
			type: "invalid_request_error", code: "context_length_exceeded",
			message: "Input exceeds the context window of this model.",
		} }, { status: 400, headers: { "x-codey-deveco-wire-status": "200" } });
		const headers = new Headers({
			"content-type": "application/json", "retry-after": String(CAPACITY_DELAYS[Math.min(attempt, 2)]),
			"x-codey-deveco-wire-status": "200",
		});
		return new Response(JSON.stringify({ error: {
			type: "ModelServiceRateLimit", code: "403",
			message: "DevEco model service rate limit (HTTP 200, SSE business 403). Please retry later.",
		} }), { status: 429, headers });
	}
	let index = 0;
	const stream = new ReadableStream({
		async pull(controller) {
			if (index < chunks.length) { controller.enqueue(chunks[index++]); return; }
			try {
				if (!done) {
					const next = await reader.read();
					done = next.done;
					if (!done) { controller.enqueue(next.value); return; }
				}
				detach();
				controller.close();
			} catch (error) { detach(); controller.error(error); }
		},
		async cancel(reason) {
			detach();
			await Promise.allSettled([reader.cancel(reason), signal?.aborted || reason?.name === "AbortError" ? release() : Promise.resolve()]);
		},
	});
	return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export function createDevecoProvider(profile, request = globalThis.fetch, streams = openAICompletionsApi()) {
	let models = [];
	let activeSource;
	const oauth = createDevecoOAuth(profile, request);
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
				const body = await nativeRequestBody(input, init, model);
				headers.set("content-type", "application/json");
				headers.delete("content-length");
				const auth = headers.get("authorization");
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
					if (response.status !== 200 || !response.headers.get("content-type")?.includes("text/event-stream")) {
						detach();
						return response;
					}
					const checked = await prepareSseResponse(response, capacityAttempt, release, detach, signal);
					if (checked.status === 429 && checked.headers.get("x-codey-deveco-wire-status") === "200") capacityAttempt++;
					return checked;
				} catch (error) { detach(); throw error; }
			},
		};
	};
	const asModel = (record) => boundedModel(profile, record);
	const canonicalModel = (requested) => {
		const approved = profile.models.get(requested?.id);
		const discovered = models.find(item => item.id === requested?.id);
		if (!approved || (activeSource && !discovered)) throw new Error("DevEco model is not authorized by the current catalog.");
		return structuredClone(asModel(discovered ?? approved));
	};
	const restoredModel = (model) => {
		if (!model || model.provider !== PROVIDER_ID || !profile.models.has(model.id)) return undefined;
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
				await context.publish({ update: () => { models = []; activeSource = undefined; } });
				return;
			}
			assertCredential(profile, credential);
			const catalogSource = source(profile, credential);
			const restored = activeSource === catalogSource ? models : context.stored?.source === catalogSource &&
				Array.isArray(context.stored.models) && context.stored.models.length <= CATALOG_LIMIT
				? context.stored.models.map(restoredModel).filter(Boolean)
				: [];
			if (!await context.publish({ update: () => { models = restored; activeSource = catalogSource; } }) ||
				!context.allowNetwork || context.signal.aborted) return;
			const response = await request(profile.catalogEndpoint, {
				headers: { authorization: `Bearer ${credential.access}`, accept: "application/json" },
				redirect: "error", signal: context.signal,
			});
			const invalidateCatalog = () => context.publish({ persist: { models: [], checkedAt: Date.now(), source: catalogSource },
				update: () => { models = []; activeSource = catalogSource; } });
			if (!response.ok) {
				if (response.status === 401 || response.status === 403) await invalidateCatalog();
				throw new Error(`DevEco model catalog request failed (HTTP ${response.status}).`);
			}
			let catalog;
			try { catalog = await response.json(); } catch { throw new Error("Invalid DevEco model catalog JSON."); }
			if (profile.catalogFormat === "deveco-model-config" && ["401", "403"].includes(String(catalog?.code))) {
				await invalidateCatalog();
				throw new Error(`DevEco model catalog access denied (business ${catalog.code}).`);
			}
			const records = readCatalog(profile, catalog);
			const refreshed = [...new Map(records.map(asModel).filter(Boolean).map((model) => [model.id, model])).values()];
			context.signal.throwIfAborted();
			await context.publish({ persist: { models: structuredClone(refreshed), checkedAt: Date.now(), source: catalogSource },
				update: () => { models = refreshed; activeSource = catalogSource; } });
		},
		filterModels(catalog, credential) {
			try { assertCredential(profile, credential); } catch { return []; }
			if (activeSource !== source(profile, credential)) return [];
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

export function configuredDevecoProvider(env = process.env) {
	const profile = parseDevecoProfile(env.CODEY_DEVECO_OAUTH_PROFILE);
	return profile ? createDevecoProvider(profile) : undefined;
}

export default function devecoProviderExtension(pi) {
	const provider = configuredDevecoProvider();
	if (provider) pi.registerProvider(provider);
}
