// Collect a bounded diff with the Seatbelt review worker, then call the model without tools.
import { reviewText, runReview } from "../../review-run.mjs";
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
export async function streamReview({ sandbox, runtime, model, signal, base, commit, onProgress, onDelta }) {
	const { patches } = await sandbox.review(signal, base, commit);
	signal.throwIfAborted();
	if (!patches.length) return { notice: "No changes to review." };
	if (!model) throw new Error("No models available. Configure login in ordinary Codey and restart the sandbox.");
	let streamed = false;
	const review = await runReview({ model, patches, signal, request, onProgress });
	if (!streamed && review.text) onDelta(review.text);
	return review;

	async function request(context, options, stage) {
		const response = runtime.stream(model, context, options);
		let fallback = "";
		for await (const event of response) {
			options.signal.throwIfAborted();
			if (event.type !== "text_delta") continue;
			// Stream the original single-pass review immediately. Batch drafts stay private
			// until a complete summary (or the individual reports) can be published.
			if (stage === "single" && onDelta(event.delta)) streamed = true;
			fallback = appendReviewDelta(fallback, event.delta);
		}
		const result = await response.result();
		if (!fallback || result.content.some((part) => part.type === "text" && part.text)) return result;
		const truncated = fallback.endsWith(truncationSentinel);
		return {
			...result,
			stopReason: truncated && result.stopReason === "stop" ? "length" : result.stopReason,
			content: [{ type: "text", text: truncated ? fallback.slice(0, -1) + truncationNotice : fallback }],
		};
	}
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
