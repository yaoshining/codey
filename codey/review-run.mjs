// 普通终端和沙箱共用审查流程。只有最终报告进入界面，各批之间不共享对话。
import { stripVTControlCharacters } from "node:util";
import { combineUsage } from "../packages/coding-agent/src/core/usage-totals.ts";
import { raceWithAbortSignal } from "../packages/coding-agent/src/utils/abort.ts";
import { reviewBatches, ReviewError } from "./review-batches.mjs";
import { reviewBatchPrompt, reviewSummaryPrompt, reviewSystemPrompt } from "./review-prompt.mjs";

export function reviewText(value) {
	return stripVTControlCharacters(value).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

export async function runReview({ model, patches, signal, request, onProgress = () => {} }) {
	signal.throwIfAborted();
	const { maxTokens, batches, summaryBytes } = reviewBatches(model, patches);
	let usage;
	async function ask(stage, systemPrompt, content) {
		signal.throwIfAborted();
		const deadline = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
		const context = { systemPrompt, messages: [{ role: "user", content, timestamp: Date.now() }], tools: [] };
		const options = { maxTokens, cacheRetention: "none", signal: deadline };
		const result = await raceWithAbortSignal(request(context, options, stage), deadline);
		deadline.throwIfAborted();
		if (result.usage) usage = usage ? combineUsage(usage, result.usage) : result.usage;
		if (result.stopReason === "error" || result.stopReason === "aborted") throw new ReviewError("The model request failed.");
		const text = reviewText(result.content.filter((part) => part.type === "text")
			.map((part) => part.text).join("\n")).trim();
		const notice = !text ? "The model returned no review text."
			: result.stopReason === "length" ? "The model reached its output limit." : undefined;
		return { result: { ...result, usage }, text, notice };
	}

	const count = batches.length;
	if (count === 1) return ask("single", reviewSystemPrompt, batches[0]);
	onProgress(`Review split into ${count} batches. Up to ${count + 1} model requests may incur charges. Cross-batch issues may be missed.`);
	const reports = [];
	let last;
	for (const [index, content] of batches.entries()) {
		onProgress(`Review batch ${index + 1}/${count}`);
		try {
			last = await ask("batch", reviewBatchPrompt, content);
			if (last.notice) throw new ReviewError(last.notice);
		} catch (error) {
			signal.throwIfAborted();
			const reason = error instanceof ReviewError ? error.message : "The model request failed or timed out.";
			throw new ReviewError(`Review incomplete: ${index}/${count} batches completed. ${reason}`);
		}
		reports.push({ batch: index + 1, report: last.text });
	}

	// 只汇总报告，不再次发送仓库内容。报告过长或汇总失败时保留各批结果，不截断输入。
	const content = JSON.stringify(reports);
	let notice = "Reports exceed the summary budget. Showing individual batch reports.";
	if (Buffer.byteLength(content) <= summaryBytes) {
		onProgress(`Summarizing ${count} review batches…`);
		try {
			const summary = await ask("summary", reviewSummaryPrompt, content);
			if (!summary.notice) return summary;
		} catch {
			signal.throwIfAborted();
		}
		notice = "Review summary unavailable. Showing individual batch reports.";
	}
	const text = reports.map(({ batch, report }) => `Batch ${batch}/${count}\n${report}`).join("\n\n");
	return { result: { ...last.result, usage, content: [{ type: "text", text }] }, text, notice };
}
