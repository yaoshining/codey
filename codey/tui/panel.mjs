// Codey 的临时面板。只有普通终端安装了外观扩展时才装饰菜单，确认和凭据输入仍走原路径。
import { getSelectPageIndex, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { inset, keyLabel, paint, singleLine, splitLine, usePixels } from "./style.mjs";

const menus = new WeakMap();
const margin = 1;

export function enableMenus(ui, footer) {
	menus.set(ui, footer);
}

export function panelOptions(message) {
	return { overlay: true, overlayOptions: { width: 90, margin }, blocked: { kind: "question", message } };
}

export function panelWidth(width) {
	return width - 2 * inset(width);
}

export function panel(theme, width, title, command, rows, keys, actions, height = Infinity) {
	const room = panelWidth(width);
	const pad = " ".repeat(inset(width));
	const line = usePixels(theme) ? "─" : "-";
	const rule = paint(theme, "border", line.repeat(room));
	const accent = Math.min(width, 8);
	const top = paint(theme, "accent", line.repeat(accent)) + paint(theme, "border", line.repeat(width - accent));
	const head = paint(theme, "accent", "C>  ", true) + paint(theme, "text", title, true);
	const hints = actions.map(([action, label]) => {
		const key = keyLabel(keys, action);
		return key && paint(theme, "text", key, true) + paint(theme, "muted", " " + label);
	}).filter(Boolean);
	const help = hints.join(room >= 82 ? "   " : "  ");
	const caption = splitLine(room, head, room >= 45 ? paint(theme, "accent", command) : "");
	const content = [caption, "", ...rows, rule, help, ""];
	function draw(row) {
		const text = pad + truncateToWidth(row, room, "…", true) + pad;
		return paint(theme, "customMessageBg", paint(theme, "text", text));
	}
	if (content.length + 1 <= height) return [top, ...content.map(draw)];
	// 短屏先去掉装饰，优先保留选项和警告。
	const compact = rows.slice(0, height);
	if (compact.length < height) compact.unshift(caption);
	if (compact.length < height) compact.push(help);
	return compact.map(draw);
}

// 只用于选项固定的入口。动态目标（分支名、端点、路径等）由原选择器完整展示。
export function selectAction(ctx, title, choices, { command, heading, labels, note, signal }) {
	const { ui } = ctx;
	const data = menus.get(ui);
	if (!data) return ui.select(title, choices, { signal });
	if (signal?.aborted) return;
	return ui.custom((tui, theme, keys, done) => {
		let selected = 0;
		let pageSize = choices.length;
		const cancel = () => done();
		signal?.addEventListener("abort", cancel, { once: true });
		return {
			invalidate() {},
			dispose() { signal?.removeEventListener("abort", cancel); },
			render(width) {
				const room = panelWidth(width);
				const height = Math.max(1, tui.terminal.rows - 2 * margin);
				const notes = wrapTextWithAnsi(note, Math.max(1, room));
				const available = height - notes.length - 2; // 标题、按键提示各一行
				pageSize = Math.min(choices.length, Math.max(1, available));
				const first = Math.max(0, Math.min(selected - Math.floor(pageSize / 2), choices.length - pageSize));
				const rows = [];
				for (let i = first; i < first + pageSize; i++) {
					const label = (i === selected ? "> " : "  ") + labels[i];
					const row = splitLine(room, label, room >= 56 ? paint(theme, "muted", choices[i]) : "");
					rows.push(i === selected ? paint(theme, "selectedBg", paint(theme, "accent", row, true)) : row);
				}
				if (available >= choices.length + 2) {
					const model = ctx.model;
					const info = command === "/provider" ? "内置提供方请用 /login" :
						[data.getGitBranch(), command === "/worktree" ? "HEAD" : model?.name || model?.id].filter(Boolean).join("  /  ");
					rows.unshift(paint(theme, "toolTitle", singleLine(info)));
					rows.push("");
				}
				rows.push(...notes.map((part) => paint(theme, "warning", part)));
				const count = pageSize < choices.length ? `  ${selected + 1}/${choices.length}` : "";
				return panel(theme, width, heading + count + "  /  " + title, command, rows, keys, [
					["tui.select.up", "上移"], ["tui.select.down", "下移"], ["tui.select.confirm", "继续"], ["tui.select.cancel", "取消"],
				], height);
			},
			handleInput(input) {
				if (keys.matches(input, "tui.select.cancel")) return cancel();
				if (keys.matches(input, "tui.select.confirm")) return done(choices[selected]);
				if (keys.matches(input, "tui.select.up")) selected = Math.max(0, selected - 1);
				else if (keys.matches(input, "tui.select.down")) selected = Math.min(choices.length - 1, selected + 1);
				else selected = getSelectPageIndex(keys, input, selected, choices.length, pageSize) ?? selected;
				tui.requestRender();
			},
		};
	}, panelOptions(heading));
}
