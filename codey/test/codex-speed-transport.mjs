// Only a synthetic Responses request is allowed. Never contacts a provider.
import { appendFileSync } from "node:fs";
import { zstdDecompressSync } from "node:zlib";

const fixtureFetch = async (url, init) => {
	if (String(url) !== "https://chatgpt.com/backend-api/codex/responses" || init?.method !== "POST") {
		throw new Error("The fixture has no network access.");
	}
	const request = JSON.parse(new Headers(init.headers).get("content-encoding") === "zstd"
		? zstdDecompressSync(init.body).toString("utf8") : init.body);
	const input = JSON.stringify(request.input?.at(-1));
	const tier = request.service_tier;
	appendFileSync(process.env.CODEY_SPEED_RECORD, JSON.stringify({
		tier, model: request.model, reasoning: request.reasoning?.effort,
	}) + "\n");
	if (input.includes("reject tier")) {
		return new Response(JSON.stringify({ error: { message: "Fixture denied the requested tier." } }), {
			status: 403, headers: { "content-type": "application/json" },
		});
	}
	const actual = input.includes("downgrade tier") ? "default" : input.includes("unknown tier") ? undefined : tier;
	const item = { type: "message", id: "fixture_msg", role: "assistant", status: "completed", content: [
		{ type: "output_text", text: "Synthetic speed response" },
	] };
	const events = [
		{ type: "response.output_item.added", item: { ...item, content: [], status: "in_progress" } },
		{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", delta: "Synthetic speed response" },
		{ type: "response.output_item.done", item },
		{ type: "response.completed", response: { status: "completed", end_turn: true, service_tier: actual,
			usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } },
	];
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
};

// setupCli installs undici globals. Keep the synthetic transport installed through
// that setup and prevent the SDK's optional WebSocket attempt from opening a socket.
Object.defineProperty(globalThis, "fetch", { configurable: true, get: () => fixtureFetch, set() {} });
class DisabledWebSocket { constructor() { throw new Error("The fixture has no WebSocket access."); } }
Object.defineProperty(globalThis, "WebSocket", { configurable: true, get: () => DisabledWebSocket, set() {} });
