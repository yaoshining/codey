// Collect a bounded diff with the Seatbelt review worker, then call the model without tools.
import { stripVTControlCharacters } from "node:util";
import { reviewSystemPrompt } from "../../review-prompt.mjs";
import { invalidReviewBranch, isLocalReviewBranch } from "./review-git.mjs";
import { isCommitReviewArg, parseReviewArgs } from "../../review-target.mjs";
export { reviewScope } from "../../review-target.mjs";

/** Match the review command and validate its optional local branch. */
export function parseSandboxReview(message, options) {
	const text = message.trim();
	if (!/^\/review(?:\s|$)/.test(text)) return;
	const args = text.slice("/review".length);
	if (isCommitReviewArg(args.trimStart())) return parseReviewArgs(args, options);
	const match = /^\/review(?:[ \t]+([^\s]+))?$/.exec(text);
	if (!match || (match[1] && !isLocalReviewBranch(match[1]))) throw new Error(invalidReviewBranch);
	return { base: match[1] };
}

/** Stream a bounded review without sending session history or tools to the model. */
export async function streamReview({ sandbox, runtime, model, signal, base, commit, onDelta }) {
	const { patches } = await sandbox.review(signal, base, commit);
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
const truncationNotice = "\n\n[Review output truncated]";
const truncationSentinel = "\0"; // reviewText removes NUL from model output.

function utf8Prefix(value, room) {
	if (Buffer.byteLength(value) <= room) return value;
	let end = 0;
	for (const character of value) {
		room -= Buffer.byteLength(character);
		if (room < 0) break;
		end += character.length;
	}
	return value.slice(0, end);
}

function reviewText(value) {
	return stripVTControlCharacters(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

/** Emit standard Pi assistant events with identical text in the delta and final message. */
export function reviewReportEvents(result, fallback) {
	let report = "";
	for (const block of result.content) {
		if (block.type !== "text") continue;
		report = appendReviewDelta(report, block.text);
		if (report.endsWith(truncationSentinel)) break;
	}
	report ||= fallback;
	if (!report) return [];
	const text = report.endsWith(truncationSentinel)
		? utf8Prefix(report.slice(0, -1), maxReviewReport - Buffer.byteLength(truncationNotice)) + truncationNotice
		: report;
	return assistantTextEvents(result, text);
}

/** Emit standard Pi assistant events for caller-bounded, display-safe text. */
export function assistantTextEvents(result, text) {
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

/** Clean and bound a delta-only fallback, remembering if later text must be discarded. */
export function appendReviewDelta(fallback, delta) {
	if (fallback.endsWith(truncationSentinel)) return fallback;
	const clean = reviewText(delta);
	const room = maxReviewReport - Buffer.byteLength(fallback);
	const prefix = utf8Prefix(clean, room);
	return fallback + prefix + (prefix.length < clean.length ? truncationSentinel : "");
}
