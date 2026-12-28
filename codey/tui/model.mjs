// /codey-model 在确认前只修改候选值。具体切换和下一轮加速仍交给 Pi 与 Codey 原有逻辑。
import { clampThinkingLevel, getSupportedThinkingLevels, modelsAreEqual } from "@earendil-works/pi-ai";
import { getSelectPageIndex, Input, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { codexSpeedTiers, speedNames } from "../extensions/codex-speed.mjs";
import { panel, panelOptions, panelWidth } from "./panel.mjs";
import { paint, singleLine, splitLine } from "./style.mjs";

export function registerModelPicker(pi, speed) {
	pi.registerCommand("codey-model", {
		description: "选择当前会话模型、推理深度和下一轮速度",
		async handler(query, ctx) {
			if (!ctx.isIdle() || ctx.hasPendingMessages()) return ctx.ui.notify("请等待当前轮次结束。", "warning");
			const available = ctx.modelRegistry.getAvailable();
			const scoped = ctx.scopedModels;
			const models = scoped.length ? available.filter((model) => scoped.some((entry) => modelsAreEqual(entry.model, model))) : available;
			if (!models.length) return ctx.ui.notify("没有可用模型。请先使用 /login 或 /provider。", "warning");
			const settings = pi.getSettings();
			const choice = await ctx.ui.custom((tui, theme, keys, done) =>
				modelPicker({ tui, theme, keys, done, ctx, models, query: query.trim(), speed, settings }), panelOptions("选择模型"));
			if (!choice || !ctx.isIdle() || ctx.hasPendingMessages()) return;
			const { model, level, tier } = choice;
			if (!modelsAreEqual(ctx.model, model) && !(await pi.setModel(model).catch(() => false))) {
				return ctx.ui.notify("模型不可用，请检查提供方登录状态。", "warning");
			}
			if (level && level !== ctx.thinkingLevel) pi.setThinkingLevel(level);
			speed?.choose(tier, model, ctx.modelRegistry.isUsingOAuth(model));
		},
	});
}

export function modelPicker({ tui, theme, keys, done, ctx, models, query, speed, settings }) {
	const registry = ctx.modelRegistry;
	const filter = new Input({ prompt: "搜索  " });
	filter.setValue(singleLine(query));
	const options = models.map((model) => {
		const provider = singleLine(registry.getProviderDisplayName(model.provider));
		const name = singleLine(model.name || model.id);
		const search = [model.provider + "/" + model.id, name, provider].join(" ").toLowerCase();
		const tiers = speed && model.provider === "openai-codex" ? codexSpeedTiers(model, registry.isUsingOAuth(model)) : [];
		return { model, provider, name, search, tiers };
	}).sort((a, b) => a.provider.localeCompare(b.provider));
	let matches, selected, level, tier, levels, tiers;
	let focus = "search";
	let pageSize = 5;

	function select(index) {
		selected = index;
		const model = matches[index]?.model;
		const current = modelsAreEqual(model, ctx.model);
		levels = model?.reasoning ? getSupportedThinkingLevels(model) : [];
		level = undefined;
		if (levels.length) {
			const scoped = ctx.scopedModels.find((entry) => modelsAreEqual(entry.model, model));
			const preferred = scoped?.thinkingLevel ?? settings.modelThinkingLevels?.[model.provider + "/" + model.id] ??
				settings.defaultThinkingLevel ?? ctx.thinkingLevel;
			level = clampThinkingLevel(model, current ? ctx.thinkingLevel : preferred);
		}
		tiers = ["default", ...(matches[index]?.tiers ?? [])];
		tier = current && tiers.includes(speed?.tier) ? speed.tier : "default";
		focus = "search";
	}

	function search() {
		const words = filter.getValue().trim().toLowerCase().split(/\s+/);
		matches = options.filter((item) => words.every((word) => item.search.includes(word)));
		select(Math.max(0, matches.findIndex(({ model }) => modelsAreEqual(ctx.model, model))));
	}
	search();

	function setting(field, label, choices, value, width) {
		const items = choices.map((item) => {
			const title = field === "tier" ? speedNames[item] : item;
			return item === value ? paint(theme, "accent", "[" + title + "]", true) : paint(theme, "muted", title);
		});
		const prefix = (focus === field ? "> " : "  ") + label + "   ";
		const list = prefix + items.join("  ");
		return visibleWidth(list) <= width ? list : prefix + items[choices.indexOf(value)];
	}

	function render(outerWidth) {
		const width = Math.max(1, panelWidth(outerWidth));
		const active = matches[selected];
		filter.focused = focused && focus === "search";
		const extra = [];
		if (active && levels.length) extra.push(setting("level", "推理深度", levels, level, width));
		if (tiers.length > 1) {
			extra.push(setting("tier", "下轮速度", tiers, tier, width));
			extra.push(paint(theme, "muted", "仅对下一轮请求加速，实际速度以服务商回执为准。"));
		}
		pageSize = Math.max(1, Math.min(10, tui.terminal.rows - 13 - extra.length));
		const first = Math.max(0, Math.min(selected - Math.floor(pageSize / 2), matches.length - pageSize));
		const rows = [...filter.render(width)];
		if (!active) rows.push("无匹配模型");
		for (const item of matches.slice(first, first + pageSize)) {
			const { model, provider, name } = item;
			const current = modelsAreEqual(model, ctx.model);
			const prefix = width >= 44 ? paint(theme, "toolTitle", provider) + " / " : "";
			const title = (active === item ? "> " : "  ") + prefix + name;
			const limit = model.contextWindow ? Math.round(model.contextWindow / 1000) + "k" : "--";
			const speedHint = item.tiers.length && width > 60 ? "  可请求加速" : "";
			const row = splitLine(width, title, (current ? "当前  " : "") + limit + speedHint);
			rows.push(active === item ? paint(theme, "selectedBg", row) : row);
		}
		if (extra.length) rows.push("", ...extra);
		if (active) rows.push(paint(theme, "dim", truncateToWidth(`${selected + 1}/${matches.length}   ` +
			singleLine(active.model.provider + "/" + active.model.id), width)));
		if (ctx.model && tui.terminal.rows >= 22) {
			const current = singleLine(ctx.model.provider + "/" + ctx.model.id);
			rows.push(paint(theme, "success", "当前  ") + current + (ctx.model.reasoning ? "  " + ctx.thinkingLevel : ""));
		}
		const help = [["tui.select.cancel", "取消"], ["tui.select.confirm", "应用"]];
		if (extra.length) help.push(["tui.input.tab", "切项"], ["tui.editor.cursorLeft", "减"], ["tui.editor.cursorRight", "加"]);
		if (width >= 72 || !extra.length) help.push(["tui.select.up", "上移"], ["tui.select.down", "下移"]);
		return panel(theme, outerWidth, "选择模型", "/codey-model", rows, keys, help);
	}

	function handleInput(data) {
		const key = (action) => keys.matches(data, action);
		const page = getSelectPageIndex(keys, data, selected, matches.length, pageSize);
		if (key("tui.select.cancel")) return done();
		if (key("tui.select.confirm")) {
			const item = matches[selected];
			if (item) done({ model: item.model, level, tier });
			return;
		}
		if (key("tui.input.tab")) {
			const fields = ["search"];
			if (levels.length) fields.push("level");
			if (tiers.length > 1) fields.push("tier");
			focus = fields[(fields.indexOf(focus) + 1) % fields.length];
		} else if (page !== undefined) select(page);
		else if (key("tui.select.up")) select(Math.max(0, selected - 1));
		else if (key("tui.select.down")) select(Math.max(0, Math.min(matches.length - 1, selected + 1)));
		else if (focus === "search") {
			const before = filter.getValue();
			filter.handleInput(data);
			if (before !== filter.getValue()) search();
		} else {
			const direction = key("tui.editor.cursorLeft") ? -1 : key("tui.editor.cursorRight") ? 1 : 0;
			const shift = (values, value) => values[(values.indexOf(value) + direction + values.length) % values.length];
			if (focus === "level") level = shift(levels, level);
			else tier = shift(tiers, tier);
		}
		tui.requestRender();
	}

	let focused = false;
	return {
		get focused() { return focused; },
		set focused(value) { focused = value; },
		invalidate() { filter.invalidate(); },
		render, handleInput,
	};
}
