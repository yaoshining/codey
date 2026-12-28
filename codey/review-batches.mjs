// 先规划完整审查，再发出第一个请求。补丁按原顺序切分，定位信息单独传递。
import { reviewBatchPrompt, reviewSummaryPrompt, reviewSystemPrompt } from "./review-prompt.mjs";

const maxBatches = 16;

// 只把 Codey 生成的错误转发给沙箱客户端，避免带出 Git 或提供方的原始错误。
export class ReviewError extends Error {}

export function reviewBatches(model, patches) {
	const window = model.contextWindow ?? 32_000;
	const maxTokens = Math.min(model.maxTokens ?? 4096, 4096, Math.floor(window / 4));
	const input = Math.min(window - maxTokens, model.maxInputTokens ?? window);
	// 代码、转义字符和非英文文本通常比普通文章密集。按 2 UTF-8 字节/token 估算，
	// 再为分词差异和消息封装留出 20% 和 256 tokens。审查不带会话历史。
	const bytes = Math.floor(input * 0.8 - 256) * 2;
	const content = JSON.stringify(patches);
	if (maxTokens < 1 || bytes < Buffer.byteLength(reviewSystemPrompt) + 2) throw smallWindow();
	if (Buffer.byteLength(content) + Buffer.byteLength(reviewSystemPrompt) <= bytes) {
		return { maxTokens, batches: [content] };
	}
	const limit = bytes - Buffer.byteLength(reviewBatchPrompt);
	const batches = [];
	let entries = [];
	let size = 2; // JSON 数组的方括号
	for (const { kind, patch } of patches) {
		// 普通 Git 一次返回多个文件，未解决的冲突有独立的 combined diff 文件头。
		for (const file of patch.split(/(?<=\n)(?=diff --(?:git|cc|combined) )/)) {
			for (const entry of fileFragments(kind, file, limit - 2)) {
				const length = Buffer.byteLength(entry);
				if (entries.length && size + 1 + length > limit) {
					batches.push(`[${entries.join(",")}]`);
					if (batches.length >= maxBatches) {
						throw new ReviewError(`Review needs more than ${maxBatches} batches. Choose a larger context or review a smaller change.`);
					}
					entries = [];
					size = 2;
				}
				size += length + (entries.length ? 1 : 0);
				entries.push(entry);
			}
		}
	}
	batches.push(`[${entries.join(",")}]`);
	return { maxTokens, batches, summaryBytes: bytes - Buffer.byteLength(reviewSummaryPrompt) };
}

function smallWindow() {
	return new ReviewError("The model context is too small for this review. Choose a larger context.");
}

function* fileFragments(kind, patch, limit) {
	const whole = JSON.stringify({ kind, patch });
	if (Buffer.byteLength(whole) <= limit) {
		yield whole;
		return;
	}
	// 多个父版本各有一列标记和行号，不能套用统一 diff 的续片位置。
	if (/^diff --(?:cc|combined) /.test(patch)) {
		throw new ReviewError("Cannot split a combined diff. Resolve the merge conflicts or choose a larger context.");
	}
	const firstHunk = patch.indexOf("\n@@ ");
	const header = patch.slice(0, firstHunk < 0 ? patch.indexOf("\n") + 1 : firstHunk + 1);
	const bodyStart = firstHunk < 0 ? header.length : patch.indexOf("\n", header.length) + 1;
	const position = { header, oldLine: 1, newLine: 1 };
	for (let start = 0; start < patch.length;) {
		const entry = { kind, patch: "" };
		if (start) entry.continuation = position;
		const room = limit - Buffer.byteLength(JSON.stringify(entry));
		const end = fragmentEnd(patch, start, room, bodyStart);
		if (end <= start || end < header.length) throw smallWindow();
		entry.patch = patch.slice(start, end);
		yield JSON.stringify(entry);
		advancePosition(position, patch, start, end);
		start = end;
	}
}

// 按序列化后的实际字节数找前缀。先在 hunk 之间切，其次在行间；超长行按码点切开。
function fragmentEnd(patch, start, room, bodyStart) {
	let low = start;
	let high = Math.min(patch.length, start + room);
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (Buffer.byteLength(JSON.stringify(patch.slice(start, mid))) - 2 <= room) low = mid;
		else high = mid - 1;
	}
	if (low === patch.length) return low;
	const prefix = patch.slice(start, low);
	const hunk = prefix.lastIndexOf("\n@@ ");
	if (hunk >= 0 && start + hunk + 1 > bodyStart) return start + hunk + 1;
	const line = prefix.lastIndexOf("\n");
	// 不要为超长首行单独发一批只有文件头的请求。
	if (line >= 0 && start + line + 1 > bodyStart) return start + line + 1;
	return low > start && patch.codePointAt(low - 1) > 0xffff ? low - 1 : low;
}

function advancePosition(position, patch, offset, end) {
	// 新片段从 @@ 开始时，位置取新 hunk 的行号，而不是上一个 hunk 的末尾。
	while (offset <= end) {
		// diff.suppressBlankEmpty 省略空白上下文行的空格前缀，仍需同时推进两侧行号。
		const marker = patch[offset] === "\n" ? " " : patch[offset];
		if (!position.continuedLine && marker === "@") {
			const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(patch.slice(offset));
			if (match) {
				position.oldLine = Number(match[1]);
				position.newLine = Number(match[2]);
			}
		}
		if (offset === end) return;
		if (!position.continuedLine && (marker === "+" || marker === "-" || marker === " ")) {
			position.marker = marker;
		}
		const newline = patch.indexOf("\n", offset);
		position.continuedLine = newline < 0 || newline >= end;
		if (position.continuedLine) return;
		if (position.marker === "-" || position.marker === " ") position.oldLine++;
		if (position.marker === "+" || position.marker === " ") position.newLine++;
		delete position.marker;
		offset = newline + 1;
	}
}
