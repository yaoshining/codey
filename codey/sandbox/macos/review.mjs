// Collect a bounded diff with the Seatbelt review worker, then call the model without tools.
import { stripVTControlCharacters } from "node:util";
import { reviewSystemPrompt } from "../../review-prompt.mjs";

/** Review only the current checkout's changes. Send neither session history nor tools to the model. */
export async function streamCurrentReview({ sandbox, runtime, model, signal, onDelta }) {
	const { patches } = await sandbox.review(signal);
	signal.throwIfAborted();
	if (!patches.length) return { notice: "No changes to review." };
	if (!model) throw new Error("No models available. Configure login in ordinary Codey and restart the sandbox.");
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
	const response = runtime.stream(model, {
		systemPrompt: reviewSystemPrompt,
		messages: [{ role: "user", content: JSON.stringify(patches), timestamp: Date.now() }],
		tools: [],
	}, { maxTokens: 4096, cacheRetention: "none", signal: deadline });
	let hasText = false;
	for await (const event of response) {
		deadline.throwIfAborted();
		if (event.type === "text_delta" && onDelta(event.delta)) hasText = true;
	}
	deadline.throwIfAborted();
	const result = await response.result();
	if (result.stopReason === "error" || result.stopReason === "aborted") throw new Error("The model request failed.");
	if (!hasText) {
		for (const block of result.content) {
			if (block.type === "text" && onDelta(block.text)) hasText = true;
		}
	}
	return {
		result,
		notice: !hasText ? "The model returned no review text."
			: result.stopReason === "length" ? "The model reached its output limit." : undefined,
	};
}

const maxReviewReport = 32 * 1024;

function reviewText(value) {
	return stripVTControlCharacters(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

/** Emit standard Pi assistant events with identical text in the delta and final message. */
export function reviewReportEvents(result, fallback) {
	let report = "";
	let truncated = false;
	for (const block of result.content) {
		if (block.type !== "text") continue;
		const clean = reviewText(block.text);
		const room = maxReviewReport - report.length;
		report += clean.slice(0, room);
		truncated ||= clean.length > room;
		if (truncated) break;
	}
	if (!report) {
		report = fallback.slice(0, maxReviewReport);
		truncated = fallback.length > maxReviewReport;
	}
	if (!report) return [];
	const text = truncated ? `${report}\n\n[Review output truncated]` : report;
	const { api, provider, model, usage, stopReason, timestamp } = result;
	const message = { role: "assistant", api, provider, model, usage, stopReason, timestamp,
		content: [{ type: "text", text }] };
	return [
		{ type: "message_start", message: { ...message, content: [] } },
		{ type: "message_update", usage, assistantMessageEvent: { type: "text_start", contentIndex: 0 } },
		{ type: "message_update", usage, assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: text } },
		{ type: "message_update", usage, assistantMessageEvent: { type: "text_end", contentIndex: 0, content: text } },
		{ type: "message_end", message },
	];
}

/** Clean and bound a delta-only fallback, reserving one extra character as a truncation sentinel. */
export function appendReviewDelta(fallback, delta) {
	return fallback + reviewText(delta).slice(0, maxReviewReport + 1 - fallback.length);
}
