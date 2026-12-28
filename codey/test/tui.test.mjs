// Run with node --import ./packages/coding-agent/src/experimental/source-resolver.ts --test codey/test/tui.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { stripVTControlCharacters } from "node:util";
import { createReadToolDefinition } from "@earendil-works/pi-coding-agent";
import { CURSOR_MARKER, Text, visibleWidth } from "@earendil-works/pi-tui";
import { KeybindingsManager } from "../../packages/coding-agent/src/core/keybindings.ts";
import { getEditorTheme, getThemeByName, initTheme } from "../../packages/coding-agent/src/modes/interactive/theme/theme.ts";
import codexSpeed, { terminalSpeed } from "../extensions/codex-speed.mjs";
import codeyTui from "../extensions/tui.mjs";
import { CodeyEditor, skillAliases } from "../tui/editor.mjs";
import { footer } from "../tui/footer.mjs";
import { modelPicker, registerModelPicker } from "../tui/model.mjs";
import { enableMenus, selectAction } from "../tui/panel.mjs";
import { paint, singleLine } from "../tui/style.mjs";
import { registerTasks } from "../tui/tasks.mjs";
import { compactTool, registerTools } from "../tui/tools.mjs";
import { welcome } from "../tui/welcome.mjs";

initTheme("dark");
const theme = getThemeByName("dark");
const keys = new KeybindingsManager({ "app.tools.expand": "ctrl+y" });
const widths = [16, 23, 24, 40, 59, 60, 79, 80, 99, 100, 115, 116, 120];
const screen = (rows = 24) => ({ terminal: { rows }, requestRender() {} });

function view(lines, width) {
	for (const line of lines) {
		assert.ok(visibleWidth(line) <= width, `Overflow at ${width}: ${stripVTControlCharacters(line)}`);
		assert.doesNotMatch(line, /[\r\n]/);
	}
	return stripVTControlCharacters(lines.join("\n"));
}

function environment(t, values) {
	for (const [key, value] of Object.entries(values)) {
		const previous = process.env[key];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
		t.after(() => {
			if (previous === undefined) delete process.env[key];
			else process.env[key] = previous;
		});
	}
}

test("A resizes without cutting the artwork, respects disabled commands and degrades without color", (t) => {
	environment(t, { TERM: "xterm-256color", TERM_PROGRAM: undefined, NO_COLOR: undefined, FORCE_COLOR: undefined });
	for (const appearance of ["dark", "light"]) {
		const tui = screen(35);
		const commands = ["plan", "worktree"].map((name) => ({ name, source: "extension" }));
		const header = welcome(tui, getThemeByName(appearance), commands);
		for (const width of widths) view(header.render(width), width);
		const wide = header.render(120);
		assert.ok(wide.some((line) => visibleWidth(line) > 110));
		assert.doesNotMatch(view(wide, 120), /\/review/);
		tui.terminal.rows = 24;
		const compact = header.render(80);
		assert.ok(compact.every((line) => visibleWidth(line) < 60));
		assert.match(view(compact, 80), /█[\s\S]+\/plan[\s\S]+\/resume/);
		commands.push({ name: "review", source: "extension" }, { name: "skill:orders", source: "skill" });
		const withSkills = welcome(tui, theme, commands).render(80);
		assert.ok(withSkills.length <= 12);
		assert.match(view(withSkills, 80), /█[\s\S]+\/review[\s\S]+\/resume/);
		assert.equal(welcome(tui, theme, commands, "header").render(80).length, 15);
		header.setExpanded(true);
		assert.match(view(header.render(80), 80), /\/codey-model[\s\S]+\/tasks/);
	}
	const custom = { name: "custom", getColorMode: () => "truecolor", style: (_text, style) => style };
	assert.deepEqual(paint(custom, "toolTitle", "Read"), { fg: "toolTitle", bold: false });
	assert.deepEqual(paint(custom, "selectedBg", "Row"), { bg: "selectedBg" });
	process.env.NO_COLOR = "1";
	const plain = welcome(screen(35), theme, []).render(120).join("\n");
	assert.match(plain, /Codey >/);
	assert.doesNotMatch(plain, /[▀▄█\x1b]/);
	delete process.env.NO_COLOR;
	process.env.TERM = "xterm";
	assert.equal(paint({ getColorMode: () => "256color" }, "accent", "A"), "\x1b[33mA\x1b[39m");
	assert.equal(singleLine("brief\x1b[31m!\n\u202e"), "brief!  ");
});

test("the Pi editor retains its cursor, wrapped Unicode text, paste, history and configured bindings", () => {
	const state = { started: false, skills: false };
	const editor = new CodeyEditor(screen(), getEditorTheme(), keys, theme, state);
	editor.focused = true;
	for (const width of widths) {
		const lines = editor.render(width);
		assert.ok(lines[1].includes(CURSOR_MARKER));
		view([...lines, ...editor.hints(width)], width);
	}
	assert.doesNotMatch(view(editor.hints(80), 80), /技能/);
	assert.equal(editor.getText(), "");
	const content = "中文 e\u0301 / file.txt\n".repeat(35) + "尾行";
	editor.handleInput("\x1b[200~" + content + "\x1b[201~");
	assert.equal(editor.getExpandedText(), content);
	editor.setText(content);
	for (const width of widths) {
		const lines = editor.render(width);
		assert.equal(lines.join("").split(CURSOR_MARKER).length, 2);
		view(lines, width);
	}
	assert.equal(editor.getText(), content);
	editor.setText("");
	editor.addToHistory("上次的消息");
	editor.handleInput("\x1b[A");
	assert.equal(editor.getText(), "上次的消息");
	state.started = true;
	assert.match(view(editor.hints(80), 80), /Ctrl\+Y 工具详情/);
	state.plan = true;
	assert.match(view(editor.hints(80), 80), /\/plan execute/);
	editor.focused = false;
	assert.deepEqual(editor.hints(80), []);
});

test("$ only completes a leading skill token; ordinary suggestions and completion still delegate", async () => {
	const item = { label: "$orders", value: "/skill:orders" };
	const base = { getSuggestions: () => "native", applyCompletion: () => "native" };
	const aliases = skillAliases(base, [item]);
	assert.deepEqual(await aliases.getSuggestions(["$or"], 0, 3), { prefix: "$or", items: [item] });
	assert.deepEqual(aliases.applyCompletion(["$or详情"], 0, 3, item, "$or"), {
		lines: ["/skill:orders 详情"], cursorLine: 0, cursorCol: 14,
	});
	for (const text of ["@src", "/model", "echo $or", "$missing"]) {
		assert.equal(await aliases.getSuggestions([text], 0, text.length), "native");
	}
	assert.equal(aliases.applyCompletion(["@"], 0, 1, { value: "@src" }, "@"), "native");
});

test("footer keeps Plan, external statuses and branch updates, without recomputing usage on each frame", () => {
	let leaf = "one", reads = 0, disposed = false;
	const state = { plan: true };
	const data = {
		onBranchChange: () => () => { disposed = true; }, getGitBranch: () => "feature/订单",
		getExtensionStatuses: () => new Map([["codey-plan-state", "native-plan"], ["other", "queued\n3"]]),
	};
	const ctx = {
		cwd: "/long/".repeat(18) + "storefront", model: { provider: "fixture", id: "model" },
		modelRegistry: { getProviderDisplayName: () => "模型" }, getContextUsage: () => ({ percent: ++reads }),
		sessionManager: { getLeafId: () => leaf, getSessionName: () => "订单" },
	};
	const component = footer(screen(), theme, data, ctx, state);
	for (const width of widths) view(component.render(width), width);
	const text = view(component.render(80), 80);
	assert.match(text, /storefront.*feature\/订单.*只读规划/);
	assert.match(text, /queued 3/);
	assert.doesNotMatch(text, /native-plan/);
	assert.equal(reads, 1);
	leaf = "two";
	assert.match(view(component.render(80), 80), /2%/);
	component.dispose();
	assert.equal(disposed, true);
});

test("tool summaries defer streaming, errors, truncation, images and expanded detail to the original renderer", () => {
	const frames = [];
	const base = {
		renderCall: () => new Text("original call", 0, 0),
		renderResult(_result, options, _theme, ctx) {
			frames.push(options.isPartial);
			return ctx.lastComponent ?? new Text("original body", 0, 0);
		},
	};
	let resolve;
	registerTools({ getAllTools: () => [{ name: "bash", sourceInfo: { path: "other" } }], registerToolRenderer(fn) { resolve = fn; } });
	assert.equal(resolve("bash", () => base), base);
	const read = compactTool("read", "Read", base);
	const lines = read.renderResult({ content: [{ type: "text", text: "one\ntwo\n" }] }, {}, theme, {
		args: { path: "notes", offset: 2, limit: 2 }, outputPad: 1, state: {},
	});
	assert.match(view(lines.render(80), 80), /notes:2-3.*2 行/);
	const shell = compactTool("bash", "Shell", base);
	const ctx = { args: { command: "echo hi" }, outputPad: 1, state: {}, durationMs: 85, isPartial: true };
	const result = { content: [{ type: "text", text: "hi\nsecond line" }] };
	const render = (params) => shell.renderResult(params, ctx, theme, ctx).render(120);
	assert.match(view(shell.renderCall(ctx.args, theme, ctx).render(80), 80), /original call/);
	assert.match(view(render(result), 120), /original body/);
	ctx.isPartial = false;
	const summary = view(render(result), 120);
	assert.deepEqual(frames, [true, false]); // A streamed shell must release its timer on the final frame.
	assert.match(summary, /Shell.*echo hi.*85 ms/);
	assert.doesNotMatch(summary, /second line|original body/);
	ctx.expanded = true;
	assert.match(view(render(result), 120), /original body/);
	ctx.expanded = false;
	assert.match(view(render({ ...result, details: { fullOutputPath: "log" } }), 120), /original body/);
	assert.match(view(render({ content: [{ type: "image" }] }), 120), /original body/);
	ctx.isError = true;
	assert.match(view(render(result), 120), /!.*Shell[\s\S]+original body/);
	const edit = compactTool("edit", "Edit", base);
	const changes = { ...result, details: { diff: " 1 before\n-2 old\n+2 新内容\n+3 next" } };
	const body = edit.renderResult(changes, {}, theme, { args: { path: "订单.ts" }, outputPad: 1, state: {} });
	for (const width of widths) view(body.render(width), width);
	assert.match(view(body.render(80), 80), /订单.ts.*\+2 +-1[\s\S]+\+2 新内容/);
});

test("a text-only image failure shows the native reason, not a successful read count", async () => {
	const tool = createReadToolDefinition(process.cwd(), { operations: {
		async access() {}, async detectImageMimeType() { return "image/bmp"; },
		async readFile() { return Buffer.from("invalid bitmap"); },
	} });
	const read = compactTool("read", "Read", tool);
	const ctx = { args: { path: "broken.bmp" }, outputPad: 1, state: {}, isError: false };
	const result = await tool.execute("broken", ctx.args);
	const render = (value) => view(read.renderResult(value, {}, theme, ctx).render(120), 120);
	const failure = render(result);
	assert.match(failure, /!.*Read.*broken\.bmp[\s\S]+Image omitted: could not be converted/);
	assert.doesNotMatch(failure, /✓|\[ok\]|2 行/);
	assert.equal(ctx.isError, false);
	const text = "Read image file photo [image/png]\n[Image omitted: could not be resized below the inline image size limit.]";
	assert.match(render({ content: [{ type: "text", text }] }), /Image omitted: could not be resized/);
	assert.match(render({ content: [{ type: "text", text: "Example:\n" + text }] }), /3 行/);
});

test("only successful top-level task receipts update the widget; prompts hide it and a new turn clears it", () => {
	const hooks = new Map();
	let widget;
	const state = {};
	registerTasks({ on: (name, fn) => hooks.set(name, fn), registerCommand() {} }, {
		setWidget(name, factory) { assert.equal(name, "codey-tasks"); widget = factory?.(screen(), theme); },
	}, state);
	const update = hooks.get("tool_execution_end");
	const event = { type: "tool_execution_end", toolName: "update_plan", result: { details: {
		codeyTaskList: { version: 1, plan: [{ step: "检查", status: "completed" }, { step: "修复", status: "in_progress" }] },
	} } };
	update({ ...event, isError: true });
	update({ ...event, parentToolCallId: "nested" });
	assert.equal(widget, undefined);
	update(event);
	assert.match(view(widget.render(80), 80), /1\/2.*修复.*\/tasks/);
	state.prompting = true;
	assert.deepEqual(widget.render(80), []);
	hooks.get("session_tree")();
	assert.equal(widget, undefined);
	update(event);
	hooks.get("agent_start")();
	assert.equal(widget, undefined);
});

test("the model picker stages supported levels and a one-turn OAuth speed without changing state on cancel", async () => {
	const model = { provider: "openai-codex", id: "gpt-6.3-astra", api: "openai-codex-responses", reasoning: true,
		baseUrl: "https://chatgpt.com/backend-api", contextWindow: 272000, thinkingLevelMap: { minimal: null, off: null } };
	const hooks = new Map();
	let command;
	const pi = {
		on: (name, fn) => hooks.set(name, fn), registerCommand(_name, options) { command = options.handler; },
		getSettings: () => ({}), setThinkingLevel(value) { ctx.thinkingLevel = value; },
	};
	let input = ["\t", "\x1b[C", "\t", "\x1b[C", "\x1b"];
	const ctx = {
		mode: "tui", model, thinkingLevel: "low", scopedModels: [{ model }], isIdle: () => true, hasPendingMessages: () => false,
		modelRegistry: { getProviderDisplayName: () => "OpenAI Codex", getAvailable: () => [model], isUsingOAuth: () => true },
		ui: { custom(factory) {
			let result;
			const picker = factory(screen(), theme, keys, (answer) => { result = answer; });
			for (const width of widths) view(picker.render(width), width);
			const rows = view(picker.render(78), 78);
			assert.match(rows, /Fast/);
			assert.doesNotMatch(rows, /Ultrafast|minimal/);
			for (const key of input) picker.handleInput(key);
			return result;
		} },
	};
	codexSpeed(pi);
	hooks.get("session_start")({}, ctx);
	const speed = terminalSpeed(ctx);
	const refresh = [];
	const off = speed.onChange(() => refresh.push(speed.tier));
	registerModelPicker(pi, speed);
	await command("astra", ctx);
	assert.equal(ctx.thinkingLevel, "low");
	assert.equal(speed.tier, undefined);
	input = [...input.slice(0, -1), "\r"];
	await command("openai-codex/gpt", ctx);
	assert.equal(ctx.thinkingLevel, "medium");
	assert.equal(speed.tier, "priority");
	hooks.get("agent_end")({}, ctx);
	assert.equal(speed.tier, undefined);
	assert.deepEqual(refresh, ["priority", undefined]);
	off();
	ctx.modelRegistry.isUsingOAuth = () => false;
	const picker = modelPicker({ tui: screen(), theme, keys, done() {}, ctx, models: [model], query: "", speed, settings: {} });
	assert.doesNotMatch(view(picker.render(80), 80), /Fast|加速/);
});

test("the model command filters the scope, refuses busy turns and stops if a model becomes unavailable", async () => {
	let command, selection;
	const model = { provider: "sample", id: "local", name: "订单", reasoning: true };
	const other = { ...model, id: "out-of-scope" };
	const notices = [];
	const pi = {
		registerCommand(_name, options) { command = options.handler; }, getSettings: () => ({}),
		async setModel(target) { selection = target; return false; },
		setThinkingLevel() { assert.fail("Cannot set thinking on a failed switch"); },
	};
	registerModelPicker(pi);
	const ctx = {
		thinkingLevel: "low", scopedModels: [{ model, thinkingLevel: "high" }],
		isIdle: () => true, hasPendingMessages: () => true,
		modelRegistry: { getAvailable: () => [model, other], getProviderDisplayName: () => "本地" },
		ui: {
			notify: (message) => notices.push(message),
			custom(factory) {
				let answer;
				const picker = factory(screen(), theme, keys, (result) => { answer = result; });
				picker.focused = true;
				const rows = picker.render(78);
				assert.ok(rows.join("").includes(CURSOR_MARKER));
				assert.match(view(rows, 78), /\[high\][\s\S]+1\/1.*sample\/local/);
				picker.handleInput("\r");
				return answer;
			},
		},
	};
	await command("", ctx);
	assert.equal(selection, undefined);
	ctx.hasPendingMessages = () => false;
	await command("本地 订单", ctx);
	assert.equal(selection, model);
	assert.match(notices[0], /等待/);
	assert.match(notices[1], /模型不可用/);
});

test("fixed menus preserve original action values, cancellation and the unstyled fallback", () => {
	const choices = ["First", "Second"];
	const opts = { heading: "选择", command: "/worktree", labels: ["第一个", "第二个"], note: "未提交的改动留在原目录。" };
	const ctx = { ui: { select: (_title, actions) => actions[0] } };
	assert.equal(selectAction(ctx, "Menu", choices, opts), "First");
	enableMenus(ctx.ui, { getGitBranch: () => "feature/订单" });
	let panel, result;
	ctx.ui.custom = (factory) => {
		panel = factory(screen(), theme, keys, (value) => { result = value; });
	};
	const controller = new AbortController();
	selectAction(ctx, "Menu", choices, { ...opts, signal: controller.signal });
	for (const width of widths) view(panel.render(width), width);
	panel.handleInput("\x1b[B");
	panel.handleInput("\r");
	assert.equal(result, "Second");
	panel.dispose();
	controller.abort();
	assert.equal(result, "Second");
	const interrupted = new AbortController();
	selectAction(ctx, "Menu", choices, { ...opts, signal: interrupted.signal });
	interrupted.abort();
	assert.equal(result, undefined);
});

test("short menus scroll with the selection, keep warnings visible and resize without changing the action", () => {
	const tui = screen(10);
	const choices = ["Add", "Edit", "Replace", "Rename", "Delete", "Reasoning", "Limits"];
	const labels = ["添加", "编辑", "更换", "重命名", "删除", "配置推理深度", "配置模型限额"];
	let menu, result;
	const ui = { custom(factory) { menu = factory(tui, theme, keys, (value) => { result = value; }); } };
	enableMenus(ui, { getGitBranch: () => "main" });
	selectAction({ ui }, "Custom providers", choices, {
		command: "/provider", heading: "自定义提供方", labels, note: "保存配置并不代表已验证连接。",
	});
	function render(width) {
		const lines = menu.render(width);
		assert.ok(lines.length <= Math.max(1, tui.terminal.rows - 2));
		return view(lines, width);
	}
	const visible = render(78).split("\n").filter((row) => labels.some((label) => row.includes(label))).length;
	assert.ok(visible > 0 && visible < choices.length);
	menu.handleInput("\x1b[6~");
	assert.ok(render(78).includes("> " + labels[visible]));
	menu.handleInput("\x1b[5~");
	for (const label of labels) {
		const text = render(78);
		assert.ok(text.includes("> " + label));
		assert.match(text, /保存配置并不代表已验证连接。/);
		menu.handleInput("\x1b[B");
	}
	tui.terminal.rows = 5;
	assert.match(render(30), /> 配置模型限额/);
	tui.terminal.rows = 24;
	assert.match(render(78), /添加[\s\S]+> 配置模型限额/);
	menu.handleInput("\x1b[A");
	assert.match(render(78), /> 配置推理深度/);
	menu.handleInput("\r");
	assert.equal(result, "Reasoning");
});

test("quiet or resumed sessions omit the header; prompts pause the indicator without losing active tools", (t) => {
	environment(t, { CODEY_TUI: undefined });
	for (const quietStartup of [true, false]) {
		const handlers = new Map();
		const emit = (name, event = {}) => handlers.get(name).forEach((fn) => fn({ ...event, type: name }));
		const calls = [], visible = [];
		const ui = {
			theme,
			setHeader(factory) { assert.deepEqual(factory(screen(), theme).render(120), []); },
			setFooter(factory) { factory(screen(), theme, { onBranchChange() {}, getExtensionStatuses: () => new Map() }); },
			setEditorComponent(factory) { factory(screen(), getEditorTheme(), keys); },
			setWidget() {}, setWorkingIndicator() {}, setHiddenThinkingLabel() {},
			setWorkingMessage: (value) => calls.push(value), setWorkingVisible: (value) => visible.push(value),
		};
		codeyTui({
			on(name, fn) {
				if (!handlers.has(name)) handlers.set(name, []);
				handlers.get(name).push(fn);
			},
			getSettings: () => ({ quietStartup }), getCommands: () => [], getAllTools: () => [],
			registerCommand() {}, registerToolRenderer() {},
		});
		handlers.get("session_start")[0]({}, { ui, hasUI: true, mode: "tui", cwd: "/project",
			sessionManager: { getBranch: () => quietStartup ? [] : [{ type: "message" }] } });
		emit("agent_start");
		emit("message_update", { assistantMessageEvent: { type: "thinking_start" } });
		emit("tool_execution_start", { toolCallId: "a", toolName: "read" });
		emit("tool_execution_start", { toolCallId: "b", toolName: "bash" });
		emit("tool_execution_start", { parentToolCallId: "b", toolName: "nested" });
		emit("ui_prompt_start");
		emit("ui_prompt_end");
		emit("tool_execution_end", { toolCallId: "b", toolName: "bash" });
		emit("agent_settled");
		assert.deepEqual(visible, [false, true]);
		assert.deepEqual(calls, ["处理中", "思考中", "正在调用 read", "正在调用 bash", "正在调用 read", undefined]);
	}
});

test("non-interactive hosts and explicit opt-out never register TUI handlers, commands or renderers", (t) => {
	let start;
	codeyTui({ on(event, fn) { assert.equal(event, "session_start"); start = fn; } });
	for (const mode of ["rpc", "print", "json"]) start({}, { mode });
	environment(t, { CODEY_TUI: "0" });
	start({}, { mode: "tui", hasUI: true });
});
