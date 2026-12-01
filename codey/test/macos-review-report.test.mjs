import assert from "node:assert/strict";
import test from "node:test";
import { appendReviewDelta, reviewReportEvents, streamCurrentReview } from "../sandbox/macos/review.mjs";

const text = "A reviewed change.";
const usage = { input: 40, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 45,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const result = { role: "assistant", api: "openai-completions", provider: "fixture", model: "fixture",
	stopReason: "stop", timestamp: 1, usage };

for (const kind of ["delta-only", "final-only"]) {
	test(`Review report has the same text and usage for a ${kind} model`, async () => {
		let fallback = "";
		const response = {
			async *[Symbol.asyncIterator]() {
				if (kind === "delta-only") yield { type: "text_delta", delta: text };
			},
			async result() {
				return { ...result, content: kind === "final-only"
					? [{ type: "thinking", thinking: "Do not publish" }, { type: "text", text }]
					: [] };
			},
		};
		const reviewed = await streamCurrentReview({
			sandbox: { review: async () => ({ patches: ["fixture diff"] }) },
			runtime: { stream(_model, context) { assert.deepEqual(context.tools, []); return response; } },
			model: { id: "fixture" },
			signal: new AbortController().signal,
			onDelta(delta) { fallback = appendReviewDelta(fallback, delta); return Boolean(fallback); },
		});
		assert.equal(reviewed.notice, undefined);
		const events = reviewReportEvents(reviewed.result, fallback);
		assert.deepEqual(events[0].message.content, []);
		assert.deepEqual(events[2].assistantMessageEvent, { type: "text_delta", contentIndex: 0, delta: text });
		assert.deepEqual(events[3].assistantMessageEvent, { type: "text_end", contentIndex: 0, content: text });
		assert.deepEqual(events[2].usage, usage);
		assert.deepEqual(events[4].message, { ...result, content: [{ type: "text", text }] });
	});
}
