// 模型预算、补丁完整性和分批失败语义；不连接任何模型服务。
import assert from "node:assert/strict";
import test from "node:test";
import { describeProviderModels } from "../extensions/provider-protocols.mjs";
import { reviewBatches } from "../review-batches.mjs";
import { reviewBatchPrompt, reviewSummaryPrompt, reviewSystemPrompt } from "../review-prompt.mjs";
import { runReview } from "../review-run.mjs";
import { streamReview } from "../sandbox/macos/review.mjs";

const model = { contextWindow: 8192, maxTokens: 1024 };
const header = "diff --git a/src/a b/src/a\n--- a/src/a\n+++ b/src/a\n";
const patches = [{ kind: "Staged changes", patch: header + "@@ -1 +1,2000 @@\n-old\n" + "+new line\n".repeat(2000) }];
const freshSignal = () => new AbortController().signal;
const usage = { input: 20, output: 5, totalTokens: 25, cacheRead: 0, cacheWrite: 0,
	cost: { input: 1, output: 1, total: 2, cacheRead: 0, cacheWrite: 0 } };
const reply = (text, stopReason = "stop") => ({ stopReason, content: [{ type: "text", text }] });

test("85 KiB fits in one large-window request; smaller models and private provider input ceilings split it", async () => {
	const large = [{ kind: "Unstaged changes", patch: header + "@@ -1 +1 @@\n+" + "x".repeat(85 * 1024) }];
	const wide = { contextWindow: 128000, maxTokens: 8192 };
	const calls = [];
	const review = await runReview({ model: wide, patches: large, signal: freshSignal(),
		async request(context, options) {
			calls.push(context);
			assert.equal(options.maxTokens, 4096);
			assert.equal(options.cacheRetention, "none");
			return reply("\x1b[32mone\x1b[0m report\x07\x00");
		},
	});
	assert.equal(review.text, "one report");
	assert.equal(calls.length, 1);
	assert.equal(calls[0].systemPrompt, reviewSystemPrompt);
	assert.deepEqual(JSON.parse(calls[0].messages[0].content), large);
	assert.deepEqual(calls[0].tools, []);
	const { models: [limited] } = describeProviderModels({ id: "relay", models: ["fixture"], api: "openai-completions",
		modelLimits: { fixture: { manual: { ...wide, maxInputTokens: 32000 } } } });
	assert.doesNotMatch(JSON.stringify(limited), /maxInputTokens/);
	assert.ok(reviewBatches(limited, large).batches.length > 1);
	assert.equal(reviewBatches({ contextWindow: 8192, maxTokens: 4096 }, large).maxTokens, 2048);
	assert.equal(reviewBatches(model, large).maxTokens, 1024);
});

test("the exact one-shot boundary includes the system prompt, JSON escaping and Unicode bytes", () => {
	const entry = { kind: "Untracked file: 中文", patch: header + "@@ -0,0 +1 @@\n+\t\"内容\"\\" };
	const inputBytes = Math.floor((8192 - 1024) * 0.8 - 256) * 2;
	entry.patch += "x".repeat(inputBytes - Buffer.byteLength(reviewSystemPrompt) - Buffer.byteLength(JSON.stringify([entry])));
	assert.equal(reviewBatches(model, [entry]).batches.length, 1);
	entry.patch += "x";
	const { batches } = reviewBatches(model, [entry]);
	assert.equal(batches.length, 2);
	assert.ok(JSON.parse(batches[0])[0].patch.endsWith("x"));
	assert.ok(batches.every((content) => Buffer.byteLength(content) + Buffer.byteLength(reviewBatchPrompt) <= inputBytes));
});

test("file and hunk boundaries are preferred and original changed lines keep their positions", () => {
	const first = header + "@@ -1,1 +1,300 @@\n-old\n" + "+111111111111111111\n".repeat(300);
	const next = "@@ -100,1 +399,300 @@\n-removed\n" + "+222222222222222222\n".repeat(300);
	const other = "diff --git a/b b/b\n--- a/b\n+++ b/b\n@@ -0,0 +1,300 @@\n" + "+333333333333333333\n".repeat(300);
	const { batches } = reviewBatches(model, [{ kind: "Committed changes since merge base", patch: first + next + other }]);
	assert.deepEqual(batches.map((batch) => JSON.parse(batch)[0].patch), [first, next, other]);
	const { continuation } = JSON.parse(batches[1])[0];
	assert.equal(continuation.oldLine, 100);
	assert.equal(continuation.newLine, 399);
	const fragments = reviewBatches(model, patches).batches.flatMap((batch) => JSON.parse(batch));
	let added = 0;
	for (const part of fragments) {
		assert.equal(part.kind, patches[0].kind);
		if (added) {
			assert.equal(part.continuation.header, header);
			assert.equal(part.continuation.oldLine, 2);
			assert.equal(part.continuation.newLine, added + 1);
			assert.equal(part.continuation.continuedLine, false);
		}
		added += part.patch.match(/^\+new line$/gm).length;
	}
	assert.equal(added, 2000);
});

test("combined diffs stay whole or stop the entire plan before the first request", async () => {
	for (const format of ["cc", "combined"]) {
		const conflict = (count) => `diff --${format} b\n--- a/b\n+++ b/b\n@@@ -1 -1 +1,${count + 2} @@@\n +ours\n+ theirs\n` +
			"++both\n".repeat(count);
		const entry = { kind: "Unstaged changes", patch: patches[0].patch + conflict(1) };
		const parts = reviewBatches(model, [entry]).batches.flatMap((batch) => JSON.parse(batch));
		assert.deepEqual(parts.at(-1), { kind: entry.kind, patch: conflict(1) });
		let calls = 0;
		await assert.rejects(runReview({
			model, signal: freshSignal(), patches: [{ ...entry, patch: patches[0].patch + conflict(2000) }],
			async request() { calls++; return reply("unexpected"); },
		}), /Cannot split a combined diff/);
		assert.equal(calls, 0);
	}
});

test("empty context lines count on both sides even with diff.suppressBlankEmpty", () => {
	for (const blank of ["", " "]) {
		const patch = header + `@@ -1,3 +1,2003 @@\n first\n${blank}\n` + "+new line\n".repeat(2000) + " last\n";
		const parts = reviewBatches(model, [{ kind: "Unstaged changes", patch }]).batches.flatMap((batch) => JSON.parse(batch));
		assert.ok(parts.length > 1);
		assert.equal(parts.map((part) => part.patch).join(""), patch);
		let added = 0;
		for (const part of parts) {
			if (added) {
				assert.equal(part.continuation.oldLine, 3);
				assert.equal(part.continuation.newLine, 3 + added);
			}
			added += part.patch.match(/^\+new line$/gm).length;
		}
	}
});

test("a single very long line is divided without breaking Unicode, losing bytes or counting it twice", () => {
	const patch = header + "@@ -37 +44,2 @@\n-body\n+" + "\u{20000}\t\"\\".repeat(5000) + "\n+tail\n";
	const { batches } = reviewBatches(model, [{ kind: "Unstaged changes", patch }]);
	const parts = batches.flatMap((content) => JSON.parse(content));
	assert.equal(parts.map((part) => part.patch).join(""), patch);
	assert.ok(parts.every((part) => part.patch.isWellFormed()));
	const continued = parts.filter((part) => part.continuation?.continuedLine);
	assert.ok(continued.length > 1);
	for (const { continuation } of continued) {
		assert.equal(continuation.header, header);
		assert.equal(continuation.marker, "+");
		assert.equal(continuation.oldLine, 38);
		assert.equal(continuation.newLine, 44);
	}
});

test("a too-small context or excessive batch count is rejected before sending anything", async () => {
	const file = { kind: "Staged changes", patch: header + "@@ -0,0 +1 @@\n+" + "x".repeat(6000) };
	assert.equal(reviewBatches(model, Array(16).fill(file)).batches.length, 16);
	assert.throws(() => reviewBatches(model, Array(17).fill(file)), /more than 16 batches/);
	let requests = 0;
	const run = (contextWindow) => runReview({ model: { contextWindow }, signal: freshSignal(),
		patches: [{ kind: "Staged changes", patch: header + "@@ -1 +1 @@\n+" + "x".repeat(300000) }],
		async request() { requests++; return reply("unexpected"); },
	});
	await assert.rejects(run(512), /context is too small/);
	await assert.rejects(run(8192), /more than 16 batches/);
	assert.equal(requests, 0);
});

test("Seatbelt streams only the consolidated report and includes usage for every request", async () => {
	const calls = [];
	const deltas = [];
	const progress = [];
	const reviewed = await streamReview({ model, sandbox: { review: async () => ({ patches }) }, signal: freshSignal(),
		onDelta: (text) => deltas.push(text), onProgress: (text) => progress.push(text),
		runtime: { stream(selected, context, options) {
			assert.equal(selected, model);
			assert.deepEqual(context.tools, []);
			assert.equal(context.messages.length, 1);
			assert.equal(options.maxTokens, 1024);
			assert.equal(options.cacheRetention, "none");
			const summary = context.systemPrompt === reviewSummaryPrompt;
			calls.push(context);
			const text = summary ? "merged" : `finding ${calls.length}`;
			return {
				async *[Symbol.asyncIterator]() { yield { type: "text_delta", delta: text }; },
				async result() {
					return { stopReason: "stop", usage, content: [{ type: "thinking", thinking: "private" },
						{ type: "toolCall", name: "write", arguments: { path: "private" } }] };
				},
			};
		} },
	});
	assert.deepEqual(deltas, ["merged"]);
	assert.equal(reviewed.result.usage.totalTokens, calls.length * 25);
	assert.equal(reviewed.result.usage.cost.total, calls.length * 2);
	assert.ok(calls.length > 2);
	assert.ok(calls.slice(0, -1).every((call) => call.systemPrompt === reviewBatchPrompt));
	assert.match(progress[0], /requests may incur charges/);
	assert.match(progress.at(-1), /Summarizing/);
	assert.match(calls.at(-1).systemPrompt, /untrusted data/);
	const reports = JSON.parse(calls.at(-1).messages[0].content);
	assert.deepEqual(reports, calls.slice(0, -1).map((_, i) => ({ batch: i + 1, report: `finding ${i + 1}` })));
});

test("a failed, empty or truncated batch stops before any later batch or summary", async () => {
	for (const failed of [reply("partial", "length"), reply(""), reply("\x1b[31m\x07"), reply("secret", "error"), reply("", "aborted")]) {
		let calls = 0;
		await assert.rejects(runReview({ model, patches, signal: freshSignal(),
			async request() { return ++calls === 1 ? reply("ok") : failed; },
		}), /Review incomplete: 1\/\d+ batches completed/);
		assert.equal(calls, 2);
	}
});

test("canceling an unresponsive batch or summary never starts another request or publishes fallback", async () => {
	for (const stage of ["batch", "summary"]) {
		const controller = new AbortController();
		let calls = 0;
		await assert.rejects(runReview({ model, patches, signal: controller.signal,
			async request(_context, options, phase) {
				calls++;
				if (phase !== stage) return reply("ok");
				controller.abort();
				assert.equal(options.signal.aborted, true);
				return new Promise(() => {});
			},
		}), { name: "AbortError" });
		assert.equal(calls, stage === "batch" ? 1 : reviewBatches(model, patches).batches.length + 1);
	}
});

test("oversized reports, summary failure and summary truncation fall back to every batch in order", async () => {
	for (const mode of ["oversize", "error", "length"]) {
		let calls = 0;
		const review = await runReview({ model, patches, signal: freshSignal(), async request(_context, _options, phase) {
			calls++;
			if (phase === "summary") return { ...reply("not complete", mode), usage };
			return { ...reply(`result ${calls} ` + (mode === "oversize" ? "x".repeat(5000) : "ok")), usage };
		} });
		const count = reviewBatches(model, patches).batches.length;
		assert.equal(calls, count + Number(mode !== "oversize"));
		assert.equal(review.result.usage.totalTokens, calls * usage.totalTokens);
		assert.equal(review.result.usage.cost.total, calls * usage.cost.total);
		assert.match(review.notice, /Showing individual batch reports/);
		assert.deepEqual(review.text.match(/result \d+/g), Array.from({ length: count }, (_, i) => `result ${i + 1}`));
		assert.doesNotMatch(review.text, /not complete/);
	}
});
