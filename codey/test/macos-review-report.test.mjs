import assert from "node:assert/strict";
import test from "node:test";
import { appendReviewDelta, parseSandboxReview, reviewReportEvents, streamReview } from "../sandbox/macos/review.mjs";

const text = "A reviewed change.";
const usage = { input: 40, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 45,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const result = { role: "assistant", api: "openai-completions", provider: "fixture", model: "fixture",
	stopReason: "stop", timestamp: 1, usage };

test("Sandbox review matches only the dedicated slash command and one local branch", () => {
	assert.deepEqual(parseSandboxReview(" /review "), { base: undefined });
	assert.deepEqual(parseSandboxReview("/review\tfeature/task "), { base: "feature/task" });
	assert.equal(parseSandboxReview("/review-other main"), undefined);
	for (const message of ["/review main other", "/review\nmain", "/review HEAD", "/review main^", "/review --help"]) {
		assert.throws(() => parseSandboxReview(message), /with a local branch name/);
	}
});

test("Commit review is opt-in and never falls back to a branch", () => {
	const sha = "ABC123".repeat(6) + "ABCD";
	const parse = (args) => parseSandboxReview(`/review ${args}`, { allowCommit: true });
	assert.deepEqual(parse(`--commit ${sha}`), { commit: sha.toLowerCase() });
	assert.throws(() => parseSandboxReview(`/review --commit ${sha}`), /not in RPC/);
	for (const args of ["--commit", "--commit HEAD", "--commit abc", `--commit=${sha}`, `--commit ${sha} main`]) {
		assert.throws(() => parse(args), /full 40-character/);
	}
});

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
		const reviewed = await streamReview({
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

test("Review report caps final and fallback UTF-8 text at the same complete character", () => {
	const prefix = "中".repeat(10_900);
	const tail = "🙂".repeat(100);
	const fallback = appendReviewDelta(appendReviewDelta(prefix, tail), "ignored after overflow");
	const parts = [{ type: "text", text: prefix }, { type: "text", text: tail },
		{ type: "text", text: "ignored after overflow" }];
	const finalEvents = reviewReportEvents({ ...result, content: parts }, "");
	assert.deepEqual(reviewReportEvents({ ...result, content: [] }, fallback), finalEvents);
	const output = finalEvents.at(-1).message.content[0].text;
	assert.ok(Buffer.byteLength(output) <= 32 * 1024);
	assert.match(output, /^中+🙂+\n\n\[Review output truncated\]$/u);
	assert.equal(finalEvents[2].assistantMessageEvent.delta, output);
});

test("Review report preserves ASCII at the exact byte limit", () => {
	const text = "x".repeat(32 * 1024);
	const events = reviewReportEvents({ ...result, content: [{ type: "text", text }] }, "");
	assert.equal(events.at(-1).message.content[0].text, text);
});
