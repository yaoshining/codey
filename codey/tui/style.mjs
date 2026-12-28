// 只为 Codey 组件着色，不切换 Pi 主题，不修改终端背景。
import { stripVTControlCharacters } from "node:util";
import { parseColor, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

const palette = {
	accent: ["#FFB865", "#9E4007"],
	text: ["#CFD6DC", "#424A50"],
	muted: ["#A8B4C0", "#5D656A"],
	dim: ["#899BAE", "#657176"],
	border: ["#314558", "#CDD2D0"],
	toolTitle: ["#8DCCEE", "#145877"],
	success: ["#85DCAB", "#176648"],
	error: ["#FF948B", "#AC3027"],
	warning: ["#FFCD81", "#914305"],
	toolDiffAdded: ["#92E9B2", "#126040"],
	toolDiffRemoved: ["#FFACAB", "#993241"],
	userMessageBg: ["#111F2D", "#E9EAE5"],
	customMessageBg: ["#152534", "#FAFAF7"],
	selectedBg: ["#4D311F", "#FFE2C4"],
};
const colors = Object.fromEntries(Object.entries(palette).map(([name, pair]) => [name, pair.map(parseColor)]));

export function plainTerminal() {
	return Boolean(process.env.NO_COLOR) || process.env.FORCE_COLOR === "0" || process.env.TERM === "dumb";
}

function richColor(theme) {
	return theme.getColorMode() === "truecolor" || /256|direct/.test(process.env.TERM ?? "");
}

export function usePixels(theme) {
	return !plainTerminal() && process.env.TERM_PROGRAM !== "Apple_Terminal" && richColor(theme);
}

// Pi 的主题只输出真彩或 256 色。低色深时只用 ANSI 基本色，不假定底色。
const ansi = { accent: 33, toolTitle: 36, error: 31, warning: 33, success: 32, toolDiffAdded: 32, toolDiffRemoved: 31 };

export function paint(theme, token, text, bold = false) {
	if (plainTerminal() || !text) return text;
	if (!richColor(theme)) {
		if (token === "selectedBg") return `\x1b[7m${text}\x1b[27m`;
		const code = ansi[token];
		return code ? `\x1b[${code}m${text}\x1b[39m` : text;
	}
	const branded = theme.name === "system" || theme.name === "dark" || theme.name === "light";
	const color = branded ? colors[token]?.[theme.appearance === "light" ? 1 : 0] ?? token : token;
	return theme.style(text, token.endsWith("Bg") ? { bg: color } : { fg: color, bold });
}

export function singleLine(text) {
	return stripVTControlCharacters(text).replace(/[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/gu, " ");
}

export function inset(width) {
	return width >= 100 ? 3 : width >= 60 ? 2 : width >= 24 ? 1 : 0;
}

// 优先为右侧的权限、错误或计数保留空间。
export function splitLine(width, left, right) {
	const room = width - visibleWidth(right);
	if (room <= 1) return truncateToWidth(right, width, "");
	const start = truncateToWidth(left, room - 1);
	return start + " ".repeat(room - visibleWidth(start)) + right;
}

export function meter(theme, percent, size, token) {
	const filled = Math.max(0, Math.min(size, Math.round(size * percent / 100)));
	return paint(theme, token, "━".repeat(filled)) + paint(theme, "border", "━".repeat(size - filled));
}

const keyNames = { escape: "Esc", pageUp: "PgUp", pageDown: "PgDn" };

export function keyLabel(keys, action) {
	const first = keys.getKeys(action)[0];
	return first?.split("+").map((part) => keyNames[part] ?? part.charAt(0).toUpperCase() + part.slice(1)).join("+") ?? "";
}
