// Connect only transports explicitly supplied by the strict ACP client. They live on the host.
import {
	createMcpToolName, isMcpInputSchemaDeclarable, McpClient, McpError, McpHttpError, McpInitializeRejectedError,
	normalizeMcpInputSchema, STATELESS_PROTOCOL_VERSION, StreamableHttpTransport, toMcpModelContent,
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

export async function connectBotMcp(servers, signal) {
	let discoverySignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
	const clients = [];
	const tools = [];
	const names = new Set();
	const close = async () => { await Promise.allSettled(clients.map((client) => client.close())); };
	try {
		for (const { name, endpoint, headers } of servers) {
			const client = new McpClient({ name: "Codey", version: codeyVersion, requestTimeoutMs: timeoutMs });
			clients.push(client);
			try {
				discoverySignal.throwIfAborted();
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
				const initialized = await client.connect(transport);
				// The stateless client can automatically reissue tools/call on a header mismatch.
				if (initialized.protocolVersion === STATELESS_PROTOCOL_VERSION) throw new Error("MCP initialize is required.");
				const listed = await client.listTools({ signal: discoverySignal, maxTools: maxTools - tools.length });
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
				throw new Error(`Could not initialize or list tools for MCP gateway ${name}${status(error)}.`);
			}
		}
		discoverySignal = undefined;
		return { tools, close };
	} catch (error) {
		await close();
		throw error;
	}
}
