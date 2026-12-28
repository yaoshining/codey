// 装饰原编辑器的留白，折行、光标、输入法、粘贴、历史和按键仍由 Pi 管理。
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { inset, keyLabel, paint, splitLine, usePixels } from "./style.mjs";

export class CodeyEditor extends CustomEditor {
	#colors;
	#session;
	#keys;
	#bottom;

	constructor(tui, editorTheme, keys, theme, state) {
		super(tui, editorTheme, keys);
		this.#colors = theme;
		this.#session = state;
		this.#keys = keys;
	}

	renderTopBorder(width, hidden) {
		return hidden || width < 16 ? super.renderTopBorder(width, hidden) : "";
	}

	renderBottomBorder(width, hidden) {
		// Pi 在下边框之后追加补全菜单；它不属于输入面板。
		this.#bottom = hidden || width < 16 ? super.renderBottomBorder(width, hidden) : "";
		return this.#bottom;
	}

	render(width) {
		const margin = Math.max(0, inset(width) - 1);
		const padding = width < 16 ? 0 : margin + 4;
		super.setPaddingX(padding);
		const rows = super.render(width);
		if (width < 16) return rows;

		const theme = this.#colors;
		const state = this.#session;
		const mode = state.plan ? "toolTitle" : "accent";
		const panel = usePixels(theme);
		const rail = " ".repeat(margin) + paint(theme, mode, panel ? "▌" : " ");
		const end = rows.indexOf(this.#bottom, 2);
		const line = (content) => rail + (panel ? paint(theme, "userMessageBg", paint(theme, "text", content)) : content);
		const border = (text) => text || (panel ? line(" ".repeat(width - 2 * margin - 1))
			: " ".repeat(margin) + "-".repeat(width - 2 * margin));
		const output = [border(rows[0])];
		for (let i = 1; i < end; i++) {
			// 仅移除已知的 ASCII 边距，不切割 ANSI、字素或 Pi 的光标标记。
			let body = rows[i].slice(padding, margin ? -margin : undefined);
			if (i === 1 && end === 2 && !this.getText() && this.focused) {
				const hint = state.plan ? "继续讨论方案…" : state.busy ? "补充要求，或排入下一轮…" :
					state.started ? "输入下一条消息…" : "描述你想完成的任务…";
				const placeholder = truncateToWidth(" " + hint, width - 2 * padding - 1);
				body = body.trimEnd() + paint(theme, "dim", placeholder) +
					" ".repeat(width - padding - margin - 1 - visibleWidth(placeholder));
			}
			const prompt = i === 1 ? paint(theme, mode, " > ", true) : "   ";
			output.push(line(prompt + body));
		}
		output.push(border(rows[end]), ...rows.slice(end + 1));
		return output;
	}

	hints(width) {
		if (!this.focused || width < 28) return [];
		const theme = this.#colors;
		const { plan, busy, started, skills } = this.#session;
		const pad = inset(width);
		const hint = (action, detail) => {
			const key = keyLabel(this.#keys, action);
			return key && paint(theme, "text", key) + paint(theme, "muted", " " + detail);
		};
		const join = (...parts) => parts.filter(Boolean).join("   ");
		const tools = hint("app.tools.expand", "工具详情");
		const tab = hint("tui.input.tab", "补全");
		let left, right;
		if (this.isShowingAutocomplete()) {
			left = join(hint("tui.select.up", "上移"), hint("tui.select.down", "下移"));
			right = join(tab, hint("tui.select.cancel", "关闭候选"));
		} else if (busy) {
			left = join(hint("app.interrupt", "中断"), hint("app.message.followUp", "排队"));
			right = tools;
		} else if (plan) {
			left = paint(theme, "toolTitle", "/plan execute") + " 请求切换";
			right = hint("tui.input.submit", "继续规划");
		} else if (!started) {
			const token = (symbol, label) => paint(theme, "accent", symbol, true) + paint(theme, "muted", " " + label);
			left = join(token("@", "文件"), skills && token("$", "技能"), token("/", "命令"));
			right = join(width >= 55 && tab, width >= 70 && hint("tui.input.newLine", "换行"), hint("tui.input.submit", "发送"));
		} else {
			left = tools;
			right = join(width >= 80 && this.#session.reasoning && hint("app.thinking.cycle", "推理深度"), hint("app.model.select", "模型"));
		}
		return [" ".repeat(pad) + splitLine(width - 2 * pad, left, right)];
	}
}

// 仅在首个词提供 $ 技能补全。确认时写入原生 /skill:name，不解析或重写提交内容。
export function skillAliases(current, skills) {
	return {
		triggerCharacters: ["$"],
		async getSuggestions(lines, row, col, options) {
			const prefix = lines[row].slice(0, col);
			if (row === 0 && /^\$[^\s$]*$/.test(prefix)) {
				const items = skills.filter((item) => item.label.startsWith(prefix));
				if (items.length) return { prefix, items };
			}
			return current.getSuggestions(lines, row, col, options);
		},
		applyCompletion(lines, row, col, item, prefix) {
			if (!skills.includes(item)) return current.applyCompletion(lines, row, col, item, prefix);
			const next = [...lines];
			next[row] = item.value + " " + lines[row].slice(col);
			return { lines: next, cursorLine: row, cursorCol: item.value.length + 1 };
		},
		shouldTriggerFileCompletion: current.shouldTriggerFileCompletion?.bind(current),
	};
}
