// 普通 Codey 终端的外观扩展。RPC、打印模式及独立沙箱不安装这些组件。
import { CodeyEditor, skillAliases } from "../tui/editor.mjs";
import { footer } from "../tui/footer.mjs";
import { registerModelPicker } from "../tui/model.mjs";
import { enableMenus } from "../tui/panel.mjs";
import { keyLabel, singleLine, usePixels } from "../tui/style.mjs";
import { registerTasks } from "../tui/tasks.mjs";
import { registerTools } from "../tui/tools.mjs";
import { welcome } from "../tui/welcome.mjs";
import { terminalSpeed } from "./codex-speed.mjs";

export default function codeyTui(pi) {
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui" || !ctx.hasUI || process.env.CODEY_TUI === "0") return;
		const ui = ctx.ui;
		const settings = pi.getSettings();
		const commands = pi.getCommands();
		const skills = settings.enableSkillCommands === false ? [] : commands
			.filter((command) => command.source === "skill")
			.map(({ name, description }) => ({ value: "/" + name, label: "$" + name.slice("skill:".length), description }));
		const started = ctx.sessionManager.getBranch().some((entry) =>
			entry.type === "message" || (entry.type === "custom" && entry.customType === "codey-plan-dialogue"));
		let data;
		const speed = terminalSpeed(ctx);
		const state = {
			started, busy: false, prompting: false, skills: skills.length > 0,
			get reasoning() { return ctx.model?.reasoning; },
			speed,
			get plan() { return data.getExtensionStatuses().has("codey-plan-state"); },
		};
		if (started || settings.quietStartup === true) {
			ui.setHeader(() => ({ render: () => [], invalidate() {} }));
		} else {
			ui.setHeader((tui, theme) => welcome(tui, theme, commands, settings.quietStartup));
		}
		ui.setFooter((tui, theme, provider) => {
			data = provider;
			enableMenus(ui, data);
			return footer(tui, theme, data, ctx, state);
		});
		let editor;
		ui.setEditorComponent((tui, theme, keys) => {
			const toggle = keyLabel(keys, "app.thinking.toggle");
			ui.setHiddenThinkingLabel(toggle ? "思考过程已折叠    " + toggle : "思考过程已折叠");
			editor = new CodeyEditor(tui, theme, keys, ui.theme, state);
			return editor;
		});
		if (skills.length) ui.addAutocompleteProvider((current) => skillAliases(current, skills));
		ui.setWidget("codey-hints", () => ({
			render: (width) => editor.hints(width),
			invalidate() {},
		}), { placement: "belowEditor" });
		registerTools(pi);
		registerTasks(pi, ui, state);
		registerModelPicker(pi, speed);
		workingStatus(pi, ui, state);
	});
}

function workingStatus(pi, ui, state) {
	const pending = new Map();
	ui.setWorkingIndicator({ frames: usePixels(ui.theme) ? ["▄ ▄", "▄▀▄", "▀▄▀", " ▄ "] : [">_"], intervalMs: 160 });
	pi.on("agent_start", () => {
		state.started = true;
		state.busy = true;
		ui.setWorkingMessage("处理中");
	});
	pi.on("message_update", ({ assistantMessageEvent }) => {
		if (assistantMessageEvent.type === "thinking_start") ui.setWorkingMessage("思考中");
		if (assistantMessageEvent.type === "text_start") ui.setWorkingMessage("正在回复");
		if (assistantMessageEvent.type === "toolcall_start") ui.setWorkingMessage("准备调用工具");
	});
	pi.on("tool_execution_start", ({ parentToolCallId, toolCallId, toolName }) => {
		if (parentToolCallId !== undefined) return;
		const name = singleLine(toolName);
		pending.set(toolCallId, name);
		ui.setWorkingMessage("正在调用 " + name);
	});
	pi.on("tool_execution_end", ({ parentToolCallId, toolCallId }) => {
		if (parentToolCallId !== undefined) return;
		pending.delete(toolCallId);
		ui.setWorkingMessage(pending.size ? "正在调用 " + pending.values().next().value : "处理中");
	});
	pi.on("ui_prompt_start", () => {
		state.prompting = true;
		if (state.busy) ui.setWorkingVisible(false);
	});
	pi.on("ui_prompt_end", () => {
		state.prompting = false;
		if (state.busy) ui.setWorkingVisible(true);
	});
	pi.on("agent_settled", () => {
		state.busy = false;
		pending.clear();
		if (state.prompting) ui.setWorkingVisible(true);
		ui.setWorkingMessage();
	});
}
