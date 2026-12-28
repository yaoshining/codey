// 只折叠已结束的工具行。参数流、编辑预览、展开详情仍由原渲染器处理。
import { formatReadLineRange } from "@earendil-works/pi-coding-agent";
import { Box, Container, Spacer, truncateToWidth } from "@earendil-works/pi-tui";
import { taskListLines } from "../extensions/task-list.mjs";
import { inset, paint, singleLine, splitLine, usePixels } from "./style.mjs";

const labels = new Map([["bash", "Shell"], ["powershell", "PowerShell"], ["read", "Read"], ["edit", "Edit"], ["write", "Write"]]);

export function registerTools(pi) {
	const builtins = new Map();
	for (const { name, sourceInfo } of pi.getAllTools()) {
		if (labels.has(name) && sourceInfo.path === "builtin:" + name) builtins.set(name, labels.get(name));
		if (name === "update_plan" && sourceInfo.path === "builtin:codey-task-list") builtins.set(name, "Task");
	}
	pi.registerToolRenderer((name, next) => {
		const base = next();
		if (!base?.renderCall || !base.renderResult) return base;
		if (builtins.has(name)) return compactTool(name, builtins.get(name), base);
		if (name.startsWith("mcp__") && pi.getAllTools().some((tool) =>
			tool.name === name && tool.sourceInfo.path === "builtin:mcp")) {
			return compactTool(name, "MCP", base);
		}
		return base;
	});
}

export function compactTool(name, label, base) {
	return {
		renderShell: "self",
		renderCall(args, theme, context) {
			if (!context.isPartial && !context.expanded) return new Spacer(0);
			const state = context.state;
			state.nativeCall = base.renderCall(args, theme, { ...context, lastComponent: state.nativeCall });
			return state.nativeCall;
		},
		renderResult(result, options, theme, ctx) {
			// Pi 的图片转换和缩放失败只有文本提示；仅在渲染时走错误路径，否则原生折叠态也会隐藏原因。
			const part = result.content[0];
			const omitted = name === "read" && result.content.length === 1 && part.type === "text" &&
				/^Read image file .+ \[image\/[\w.+-]+\]\n\[Image omitted: [^\n]+\]$/s.test(part.text);
			const context = omitted ? { ...ctx, isError: true } : ctx;
			const { state, isError } = context;
			const details = result.details;
			const delegate = options.expanded || options.isPartial;
			const keepBody = isError || details?.truncation || details?.fullOutputPath || details?.fullOutputError ||
				details?.imageUnsupportedByModel || result.content.some((part) => part.type === "image");
			// 流式 Shell 的原生结果持有计时器，必须收到最后一帧才能停止。
			if (delegate || keepBody || state.nativeResult) {
				state.nativeResult = base.renderResult(result, options, theme, { ...context, lastComponent: state.nativeResult });
				if (delegate) return state.nativeResult;
			}
			const component = new Container();
			component.addChild(summary(name, label, result, theme, context, !keepBody));
			if (keepBody) {
				const body = new Box(context.outputPad, 0);
				body.addChild(state.nativeResult);
				component.addChild(body);
			}
			return component;
		},
	};
}

function lineCount(text) {
	if (!text) return "0 行";
	let count = text.endsWith("\n") ? 0 : 1;
	for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) count++;
	return count + " 行";
}

function summary(name, label, result, theme, context, preview) {
	const { args, durationMs, isError, outputPad } = context;
	const symbol = isError ? "!" : usePixels(theme) ? "✓" : "[ok]";
	const mark = paint(theme, isError ? "error" : "success", symbol, true);
	const title = paint(theme, isError ? "error" : "toolTitle", label.padEnd(8), true);
	const detail = result.details;
	const text = result.content.find((part) => part.type === "text")?.text ?? "";
	let subject = args?.path ?? args?.file_path;
	let stat = "";
	const body = [];

	if (name === "update_plan") {
		const snapshot = detail?.codeyTaskList;
		if (snapshot && preview) {
			const lines = taskListLines(snapshot);
			subject = lines.find((line) => line.startsWith("[>]")) ?? lines.find((line) => line.startsWith("[ ]")) ?? lines.at(-1);
			if (snapshot.explanation) body.push(paint(theme, "muted", singleLine(snapshot.explanation)));
		}
	} else if (label === "MCP") {
		subject = detail?.server && detail?.tool ? `${detail.server}.${detail.tool}` : name;
	} else if (name === "bash" || name === "powershell") {
		subject = args?.command;
	} else if (name === "read") {
		const range = formatReadLineRange(args?.offset, args?.limit);
		if (range && typeof subject === "string") subject += range;
		if (preview) stat = lineCount(text.replace(/\n\n\[\d+ more lines in file\. Use offset=\d+ to continue\.\]$/, ""));
	} else if (name === "write" && preview && typeof args?.content === "string") {
		stat = lineCount(args.content);
	} else if (name === "edit" && preview && typeof detail?.diff === "string") {
		const changed = detail.diff.split("\n").filter((line) => /^[+-]/.test(line));
		const added = changed.filter((line) => line.startsWith("+")).length;
		const removed = changed.length - added;
		stat = paint(theme, "toolDiffAdded", "+" + added) + "  " + paint(theme, "toolDiffRemoved", "-" + removed);
		for (const line of changed.slice(0, 6)) {
			const token = line.startsWith("+") ? "toolDiffAdded" : "toolDiffRemoved";
			body.push(paint(theme, token, singleLine(line.replaceAll("\t", "    "))));
		}
		if (changed.length > 6) body.push(paint(theme, "dim", `… 另有 ${changed.length - 6} 行`));
	}
	const target = typeof subject === "string" ? singleLine(subject) : "";
	if (preview && (label === "MCP" || name === "bash" || name === "powershell")) {
		const first = text.trimStart().split("\n", 1)[0];
		if (first) body.push(paint(theme, "muted", (usePixels(theme) ? "└ " : "> ") + singleLine(first)));
	}
	const time = durationMs === undefined || !preview ? "" : durationMs < 1000 ? Math.round(durationMs) + " ms" : (durationMs / 1000).toFixed(1) + " s";
	return {
		invalidate() {},
		render(width) {
			const margin = Math.max(outputPad, inset(width));
			const pad = " ".repeat(margin);
			const room = Math.max(0, width - margin * 2);
			const detail = [stat, room >= 90 && time].filter(Boolean).join("     ");
			const call = mark + "  " + title + " " + target;
			return [
				truncateToWidth(pad + splitLine(room, call, room >= 40 ? detail : ""), width),
				...body.map((line) => truncateToWidth(pad + "   " + line, width)),
			];
		},
	};
}
