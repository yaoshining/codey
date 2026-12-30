// Connect only transports explicitly supplied by the strict ACP client. They live on the host.
import {
	createMcpToolName, isMcpInputSchemaDeclarable, McpAbortError, McpClient, McpConnectionClosedError, McpError,
	McpHttpError, McpInitializeRejectedError, McpTimeoutError, normalizeMcpInputSchema, STATELESS_PROTOCOL_VERSION,
	StreamableHttpTransport, toMcpModelContent,
} from "@earendil-works/pi-mcp";
import { codeyVersion } from "../../version.mjs";

const reservedHeaders = new Set([
	"accept", "connection", "content-length", "content-type", "host", "last-event-id",
	"mcp-protocol-version", "mcp-session-id", "proxy-authorization", "transfer-encoding", "upgrade",
]);
const maxTools = 256;
const timeoutMs = 10_000;
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// Check the raw path as well as the parsed origin. URL parsing alone normalizes dot segments and backslashes.
const authority = String.raw`https?://[^/?#\\@\s\p{Cc}]+`;
const gatewayBase = new RegExp(`^${authority}/?$`, "u");
const gatewayRoute = new RegExp(`^${authority}/mcp(?:/up/[a-zA-Z0-9_-]{1,64})?$`, "u");

export function parseBotGateway(value) {
	const url = gatewayBase.test(value) ? URL.parse(value) : null;
	if (!url || value.trim() !== value) throw new Error("--bot-mcp-gateway must be an HTTP(S) origin without credentials or a path.");
	return url.origin;
}

export function validateBotMcp(entries, gatewayOrigin) {
	if (entries.length > 16) throw new Error("Strict Bot accepts at most 16 explicit MCP servers.");
	const names = new Set();
	return entries.map((entry) => {
		if (!record(entry) || entry.type !== "http") throw new Error("Strict Bot accepts only HTTP MCP servers (type: http).");
		const { name, url, headers = [] } = entry;
		if (typeof name !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(name) || names.has(name)) {
			throw new Error("Strict Bot MCP server names must be unique and use 1–64 letters, digits, hyphens or underscores.");
		}
		names.add(name);
		const endpoint = typeof url === "string" ? URL.parse(url) : null;
		if (!endpoint || !["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.hash) {
			throw new Error("Strict Bot MCP requires an absolute HTTP(S) URL without embedded credentials or a fragment.");
		}
		// undefined is the v1 lane; null means v2 with no bound gateway.
		if (gatewayOrigin !== undefined &&
			(endpoint.origin !== gatewayOrigin || !gatewayRoute.test(url) || url.trim() !== url)) {
			throw new Error("Strict Bot MCP servers must use an allowed route on the bound gateway.");
		}
		if (!Array.isArray(headers)) throw new Error("MCP headers must be an array of name/value pairs.");
		const checked = new Headers();
		try {
			for (const header of headers) {
				if (!record(header) || typeof header.name !== "string" || typeof header.value !== "string" ||
					reservedHeaders.has(header.name.toLowerCase()) || checked.has(header.name)) throw new Error();
				checked.set(header.name, header.value);
			}
		} catch {
			throw new Error("Invalid or duplicate MCP header.");
		}
		return { name, endpoint: endpoint.href, headers: Object.fromEntries(checked) };
	});
}

function status(error) {
	// The gateway can echo credentials in its error body or JSON-RPC message.
	if (error instanceof McpInitializeRejectedError) {
		return status(error.rejection) || status(error.discoverError);
	}
	if (error instanceof McpHttpError) return ` (HTTP ${error.status})`;
	if (error instanceof McpError) return ` (JSON-RPC ${error.code})`;
	return "";
}

function toolFailure(error) {
	return { details: undefined, isError: true, content: [{
		type: "text", text: `MCP gateway rejected or could not complete the tool call${status(error)}.`,
	}] };
}

const secretHeaderNames = new Set([
	"authorization", "proxy-authorization", "cookie", "set-cookie", "x-api-key", "api-key", "x-auth-token",
	"x-access-token", "x-session-id", "mcp-session-id", "x-csrf-token", "x-xsrf-token",
]);
const secretName = /authorization|cookie|token|secret|password|passwd|credential|bearer|apikey|privatekey|sessionid|(?:^|[._-])(?:sk|pk|gh[pousr]|github_pat|glpat|xox[a-z]?)[._-]/i;

function safeExternalName(server) {
	const { name, headers } = server;
	if (typeof name !== "string" || name.trim() !== name || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,39}$/.test(name)) return "external-mcp";
	const lower = name.toLowerCase();
	const parts = name.split(/[._-]+/);
	const compact = parts.join("");
	if (secretHeaderNames.has(lower) || secretName.test(name) || secretName.test(compact) ||
		Object.entries(headers ?? {}).some(([key, value]) => lower === key.toLowerCase() || value.includes(name))) return "external-mcp";
	// Check both individual chunks and the joined slug; punctuation can hide an opaque token.
	for (const part of [...parts, compact]) {
		const digits = part.match(/\d/g)?.length ?? 0;
		const distinct = new Set(part).size;
		if (part.length >= 24 || digits >= 5 || (part.length >= 10 && distinct >= 9 && digits >= 3) ||
			(part.length >= 12 && distinct >= 10 && /[a-z]/.test(part) && /[A-Z]/.test(part)) ||
			(part.length >= 16 && distinct >= 13)) return "external-mcp";
	}
	return name;
}
const networkTimeout = new Set(["ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"]);
const networkDisconnect = new Set([
	"ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_SOCKET",
]);

function startupFailure(error, signal) {
	if (error instanceof McpInitializeRejectedError) {
		const fallback = startupFailure(error.discoverError, signal);
		return fallback.reason === "protocol_error" ? startupFailure(error.rejection, signal) : fallback;
	}
	// Undici reports socket errors in the cause of a TypeError, not in the top-level error code.
	for (let current = error; current instanceof Error; current = current.cause) {
		if (current instanceof McpHttpError && Number.isInteger(current.status) && current.status >= 300 && current.status <= 599) {
			const httpStatus = current.status;
			return { reason: "http_error", httpStatus, retryable: httpStatus === 408 || httpStatus === 429 || httpStatus >= 500 };
		}
		if (current instanceof McpTimeoutError || networkTimeout.has(current.code) ||
			(current instanceof DOMException && current.name === "TimeoutError") ||
			(current instanceof McpAbortError && signal.reason?.name === "TimeoutError")) {
			return { reason: "timeout", retryable: true };
		}
		if (current instanceof McpConnectionClosedError) {
			// A socket close can carry a more specific timeout as its cause.
			const cause = startupFailure(current.cause, signal);
			return cause.reason === "protocol_error" ? { reason: "disconnected", retryable: true } : cause;
		}
		if (networkDisconnect.has(current.code)) return { reason: "disconnected", retryable: true };
		if (current instanceof AggregateError) {
			for (const cause of current.errors) {
				const failure = startupFailure(cause, signal);
				if (failure.reason !== "protocol_error") return failure;
			}
		}
	}
	return { reason: "protocol_error", retryable: false };
}

export class BotMcpStartupError extends Error {
	constructor(server, serverIndex, stage, error, signal) {
		super("Could not connect to MCP server.");
		this.name = "BotMcpStartupError";
		this.code = -32010;
		const isBuiltinGateway = URL.parse(server.endpoint)?.pathname === "/mcp";
		this.data = {
			kind: "mcp_startup_failed",
			serverIndex,
			serverName: isBuiltinGateway ? "t3-code" : safeExternalName(server),
			isBuiltinGateway,
			stage,
			...(stage === "tool_validation" ? { reason: "tool_validation_failed", retryable: false } : startupFailure(error, signal)),
		};
	}
}

export async function connectBotMcp(servers, signal) {
	let discoverySignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
	const clients = [];
	const tools = [];
	const names = new Set();
	const close = async () => { await Promise.allSettled(clients.map((client) => client.close())); };
	try {
		for (const [serverIndex, server] of servers.entries()) {
			const { name, endpoint, headers } = server;
			let stage = "connect";
			try {
				discoverySignal.throwIfAborted();
				const client = new McpClient({ name: "Codey", version: codeyVersion, requestTimeoutMs: timeoutMs });
				clients.push(client);
				const transport = new StreamableHttpTransport({
					url: endpoint, headers, openGetStream: false, maxMessageBytes: 1024 * 1024,
					reconnect: { maxRetries: 0 },
					fetch(url, init) {
						if (new URL(url).href !== endpoint) throw new Error("MCP request left the explicit endpoint.");
						const deadline = init.method === "DELETE" ? init.signal :
							AbortSignal.any([discoverySignal ?? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]), init.signal]);
						return fetch(url, { ...init, redirect: "error", credentials: "omit", signal: deadline });
					},
				});
				stage = "initialize";
				const initialized = await client.connect(transport);
				// The stateless client can automatically reissue tools/call on a header mismatch.
				if (initialized.protocolVersion === STATELESS_PROTOCOL_VERSION) throw new Error("MCP initialize is required.");
				stage = "list_tools";
				const listed = await client.listTools({ signal: discoverySignal, maxTools: maxTools - tools.length });
				stage = "tool_validation";
				for (const tool of listed) {
					const exposedName = createMcpToolName(name, tool.name, (candidate) => names.has(candidate));
					if (names.has(exposedName) || !isMcpInputSchemaDeclarable(tool.inputSchema)) {
						throw new Error("Gateway tool names or schemas are unsupported.");
					}
					names.add(exposedName);
					tools.push({
						name: exposedName, label: exposedName, description: tool.description || `Call ${tool.name} on ${name}.`,
						parameters: normalizeMcpInputSchema(tool.inputSchema),
						async execute(_id, args, toolSignal) {
							try {
								const result = await client.callTool(tool.name, args, { signal: toolSignal });
								if (result.isError !== undefined && result.isError !== false) return toolFailure();
								const content = (await toMcpModelContent(name, result)).filter(({ type }) => type === "text");
								return { content, details: undefined, isError: false };
							} catch (error) {
								return toolFailure(error);
							}
						},
					});
				}
			} catch (error) {
				signal.throwIfAborted();
				throw new BotMcpStartupError(server, serverIndex, stage, error, discoverySignal);
			}
		}
		discoverySignal = undefined;
		return { tools, close };
	} catch (error) {
		await close();
		throw error;
	}
}
