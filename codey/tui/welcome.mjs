// 首页是 Pi 的文档头，跟随会话滚动；续聊时不插入第二张欢迎页。
import { VERSION } from "@earendil-works/pi-coding-agent";
import { getKeybindings, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { branding } from "../branding.mjs";
import { welcomeArt } from "./pixels.mjs";
import { inset, keyLabel, paint, usePixels } from "./style.mjs";

const shortcuts = [
	["plan", "先规划，不改代码"],
	["review", "审查当前改动"],
	["worktree", "在独立工作树中开发"],
	["resume", "继续已有会话"],
];

export function welcome(tui, theme, commands, quietStartup) {
	const names = new Set(commands.filter((command) => command.source === "extension").map(({ name }) => name));
	const entries = shortcuts.filter(([name]) => name === "resume" || names.has(name));
	// Pi 在页头后另列已加载的技能、提示模板。为各节的标题、名称与空行留位。
	const resources = quietStartup === "header" ? [] : ["skill", "prompt"].map((source) =>
		commands.filter((command) => command.source === source)
			.map(({ name }) => source === "skill" ? name.slice("skill:".length) : "/" + name)
			.join(", ")).filter(Boolean);
	let cache;
	let expanded = false;
	return {
		setExpanded(value) {
			expanded = value;
			cache = undefined;
		},
		invalidate() { cache = undefined; },
		render(width) {
			const height = tui.terminal.rows;
			if (cache?.width === width && cache.height === height) return cache.lines;
			const resourceRows = resources.reduce((sum, list) =>
				sum + 2 + Math.ceil((2 + visibleWidth(list)) / Math.max(1, width)), 0);
			const lines = expanded ? help(width, theme, names, entries) : layout(width, height, theme, entries, resourceRows);
			cache = { width, height, lines };
			return lines;
		},
	};
}

function help(width, theme, commands, entries) {
	const keys = getKeybindings();
	const items = [
		...entries.map(([name, detail]) => ["/" + name, detail]),
		...(commands.has("review") ? [["/review --interactive", "选择审查范围"]] : []),
		...(commands.has("provider") ? [["/provider", "管理自定义模型提供方"]] : []),
		...(commands.has("mcp") ? [["/mcp", "管理 MCP 服务"]] : []),
		["/codey-model", "选择模型、推理深度与下轮速度"],
		["/tasks", "查看任务进度"],
		[keyLabel(keys, "app.interrupt"), "中断当前操作"],
		[keyLabel(keys, "app.message.followUp"), "排入下一轮"],
		[keyLabel(keys, "app.tools.expand"), "展开或收起工具详情和帮助"],
		["/hotkeys", "查看全部快捷键"],
		["/quit  /exit", "退出 Codey"],
	];
	const indent = " ".repeat(inset(width));
	return [truncateToWidth(indent + paint(theme, "accent", "Codey >", true), width), "",
		...items.filter(([key]) => key).map(([key, detail]) =>
			truncateToWidth(indent + paint(theme, "toolTitle", key.padEnd(23)) + detail, width))];
}

function layout(width, height, theme, entries, resourceRows) {
	const version = paint(theme, "muted", `v${branding.version}   /   Pi ${VERSION}`);
	// 留出编辑器、提示、页脚与 Pi 的间隔行。字标 7 行，山景 19 行。
	const room = height - (height >= 31 ? 11 : 9) - resourceRows;
	const pixels = height >= 24 && width >= 60 && room >= 8 + entries.length && usePixels(theme);
	const panoramic = pixels && width >= 116 && height >= 31 && room >= 19;
	const x = panoramic ? 5 : pixels ? 3 : inset(width);
	const indent = " ".repeat(x);
	const left = [];
	let landscape = [];
	if (pixels) {
		const art = welcomeArt(theme, panoramic);
		if (panoramic) {
			const top = Math.min(2, room - art.landscape.length);
			landscape = [...Array(top).fill(""), ...art.landscape];
			left.push(...Array(top + 1).fill(""));
		}
		const gaps = room - left.length - art.logo.length - 1 - entries.length;
		left.push(...art.logo);
		if (gaps >= 2) left.push("");
		left.push(version);
		if (gaps >= 1) left.push("");
		if (gaps >= 3) left.push("");
	} else {
		left.push(paint(theme, "accent", "Codey >", true) + "   " + version);
		if (room > entries.length + 1) left.push("");
	}
	if (room >= left.length + entries.length) {
		for (const [index, [name, detail]] of entries.entries()) {
			if (panoramic && index > 0) left.push("");
			const label = paint(theme, "accent", `/${name}`.padEnd(13), true);
			left.push(label + paint(theme, "text", detail));
		}
	}
	while (left.length < landscape.length) left.push("");
	const viewX = Math.floor((width - 116) / 2) + 60;
	return left.map((line, i) => {
		const view = landscape[i];
		const start = indent + line;
		return view ? start + " ".repeat(viewX - visibleWidth(start)) + view : truncateToWidth(start, width);
	});
}
