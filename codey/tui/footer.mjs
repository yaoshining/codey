// 分支沿用 Pi 的监听器；上下文统计需要遍历会话，只在分支叶节点或模型变化时重算。
import { homedir } from "node:os";
import { basename, sep } from "node:path";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { codexSpeedTiers, speedNames } from "../extensions/codex-speed.mjs";
import { inset, meter, paint, singleLine, splitLine, usePixels } from "./style.mjs";

export function footer(tui, theme, data, ctx, state) {
	const home = homedir();
	const cwd = singleLine(ctx.cwd === home ? "~" : ctx.cwd.startsWith(home + sep) ? "~" + ctx.cwd.slice(home.length) : ctx.cwd);
	const short = "..." + sep + singleLine(basename(ctx.cwd));
	const redraw = () => tui.requestRender();
	const stopBranch = data.onBranchChange(redraw);
	const stopSpeed = state.speed?.onChange(redraw);
	let stats;
	return {
		dispose() {
			stopBranch();
			stopSpeed?.();
		},
		invalidate() { stats = undefined; },
		render(width) {
			const model = ctx.model;
			const leaf = ctx.sessionManager.getLeafId();
			if (!stats || stats.leaf !== leaf || stats.model !== model) {
				stats = { leaf, model, percent: ctx.getContextUsage()?.percent };
			}
			const margin = inset(width);
			const pad = " ".repeat(margin);
			const room = width - 2 * margin;
			const branch = data.getGitBranch();
			const session = ctx.sessionManager.getSessionName();
			const mode = state.plan ? paint(theme, "toolTitle", width >= 50 ? "只读规划  /  Plan · read-only" : "PLAN 只读", true)
				: paint(theme, "text", width >= 50 ? "执行  /  本机 · 无沙箱" : "无沙箱");
			const ref = branch ? paint(theme, "toolTitle", "  (" + singleLine(branch) + ")") : "";
			const space = room - visibleWidth(mode) - visibleWidth(ref) - 1;
			const path = visibleWidth(cwd) > space && visibleWidth(short) < visibleWidth(cwd) ? short : cwd;
			const project = paint(theme, "text", path, true) + ref +
				(session ? paint(theme, "muted", "  ·  " + singleLine(session)) : "");
			const lines = [
				pad + splitLine(room, project, mode),
				pad + splitLine(room, modelLabel(theme, ctx, state, width), contextLabel(theme, stats.percent, width)),
			];
			const statuses = [];
			for (const [key, value] of data.getExtensionStatuses()) {
				if (key !== "codey-plan-state") statuses.push(value.replace(/[\r\n\t]/g, " "));
			}
			if (statuses.length) lines.push(pad + truncateToWidth(statuses.join("   "), room));
			return tui.terminal.rows >= 31 ? ["", ...lines, ""] : lines;
		},
	};
}

function modelLabel(theme, ctx, state, width) {
	const model = ctx.model;
	if (!model) return paint(theme, "warning", "未选择模型  /model");
	const provider = ctx.modelRegistry.getProviderDisplayName(model.provider);
	const parts = [
		(width >= 66 ? paint(theme, "muted", singleLine(provider) + " / ") : "") +
			paint(theme, "text", singleLine(model.name || model.id), true),
	];
	if (model.reasoning) parts.push(paint(theme, "text", ctx.thinkingLevel));
	if (state.speed?.tier) parts.push(paint(theme, "accent", "请求 " + speedNames[state.speed.tier], true));
	else if (state.speed && width >= 80 && model.provider === "openai-codex" &&
		codexSpeedTiers(model, ctx.modelRegistry.isUsingOAuth(model)).length) {
		parts.push(paint(theme, "muted", speedNames.default));
	}
	return parts.join(paint(theme, "dim", "  ·  "));
}

function contextLabel(theme, percent, width) {
	const tone = percent > 90 ? "error" : percent > 70 ? "warning" : "toolTitle";
	const value = percent == null ? "--" : Math.round(percent) + "%";
	const bar = width >= 76 && percent != null && usePixels(theme)
		? meter(theme, percent, width >= 100 ? 10 : 6, tone) + "  " : "";
	const title = width >= 100 ? "上下文  " : width >= 32 ? "ctx  " : "";
	return paint(theme, "muted", title) + bar + paint(theme, tone, value);
}
