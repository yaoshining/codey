// 仅展示当前会话收到的顶层 update_plan 成功回执，不从流式参数推断进度。
import { getSelectPageIndex, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { taskListLines, taskListSnapshot } from "../extensions/task-list.mjs";
import { panel, panelOptions, panelWidth } from "./panel.mjs";
import { inset, meter, paint, splitLine, usePixels } from "./style.mjs";

export function registerTasks(pi, ui, state) {
	let latest;
	pi.on("tool_execution_end", (event) => {
		const snapshot = taskListSnapshot(event);
		if (!snapshot) return;
		latest = snapshot.plan.length ? snapshot : undefined;
		ui.setWidget("codey-tasks", latest ? (_tui, theme) => ({
			invalidate() {},
			render: (width) => state.prompting ? [] : [progress(snapshot, theme, width)],
		}) : undefined);
	});
	function clear() {
		if (!latest) return;
		latest = undefined;
		ui.setWidget("codey-tasks", undefined);
	}
	pi.on("session_tree", clear);
	pi.on("agent_start", clear);
	pi.registerCommand("tasks", {
		description: "查看当前任务进度（只读）",
		async handler(_args, ctx) {
			if (!latest) return ctx.ui.notify("当前没有任务。", "info");
			await ctx.ui.custom((tui, theme, keys, done) => {
				let first = 0;
				let length = 0;
				let size = 1;
				return {
					invalidate() {},
					render(width) {
						const room = Math.max(1, panelWidth(width));
						const lines = latest ? taskListLines(latest) : ["当前没有任务。"];
						const rows = lines.flatMap((line) => {
							const tone = line.startsWith("[x]") ? "success" : line.startsWith("[>]") ? "accent" : "text";
							return wrapTextWithAnsi(line, room).map((part) => paint(theme, tone, part));
						});
						if (latest) rows.unshift(taskCount(latest.plan, theme, room), "");
						size = Math.max(1, tui.terminal.rows - 9);
						length = Math.max(1, rows.length - size + 1);
						first = Math.min(first, length - 1);
						const count = length > 1 ? `  ${first + 1}–${first + size} / ${rows.length}` : "";
						return panel(theme, width, "任务进度 · 只读" + count, "/tasks", rows.slice(first, first + size), keys, [
							["tui.select.cancel", "返回"], ["tui.select.up", "向上"], ["tui.select.down", "向下"],
							["tui.select.pageUp", "上页"], ["tui.select.pageDown", "下页"],
						]);
					},
					handleInput(data) {
						if (keys.matches(data, "tui.select.cancel")) return done();
						if (keys.matches(data, "tui.select.up")) first = Math.max(0, first - 1);
						else if (keys.matches(data, "tui.select.down")) first = Math.min(length - 1, first + 1);
						else first = getSelectPageIndex(keys, data, first, length, size) ?? first;
						tui.requestRender();
					},
				};
			}, panelOptions("查看任务进度"));
		},
	});
}

function taskCount(plan, theme, width) {
	const completed = plan.filter((step) => step.status === "completed").length;
	const tone = completed === plan.length ? "success" : "accent";
	const label = paint(theme, tone, `任务  ${completed}/${plan.length}`, true);
	const bar = width >= 76 && usePixels(theme) ? "  " + meter(theme, 100 * completed / plan.length, 12, tone) : "";
	return label + bar;
}

function progress({ plan }, theme, width) {
	const current = plan.find((step) => step.status === "in_progress") ?? plan.find((step) => step.status === "pending");
	const pad = inset(width);
	const title = taskCount(plan, theme, width) + "   " + (current?.step ?? "全部完成");
	return " ".repeat(pad) + splitLine(width - 2 * pad, title, width >= 42 ? paint(theme, "dim", "/tasks") : "");
}
