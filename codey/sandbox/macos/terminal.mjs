// Lightweight terminal host for the opt-in macOS sandbox. No Pi CLI discovery.
import { randomBytes } from "node:crypto";
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { basename, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { findInitialModel } from "../../../packages/coding-agent/src/core/model-resolver.ts";
import { createAgentSession } from "../../../packages/coding-agent/src/core/sdk.ts";
import { SessionManager } from "../../../packages/coding-agent/src/core/session-manager.ts";
import { SettingsManager } from "../../../packages/coding-agent/src/core/settings-manager.ts";
import { takeOverStdout } from "../../../packages/coding-agent/src/core/output-guard.ts";
import { serializeJsonLine } from "../../../packages/coding-agent/src/modes/rpc/jsonl.ts";
import { styleInfo, styleReviewMarker } from "../../branding.mjs";
import { chooseReviewScope, interactiveReviewOption } from "../../review-picker.mjs";
import { askUserTool } from "../../extensions/ask-user.mjs";
import { taskListLines, taskListSnapshot, taskListTool } from "../../extensions/task-list.mjs";
import { runSandboxAcp } from "./acp.mjs";
import { strictPermissionModes } from "../bot-capabilities.mjs";
import { parseBotGateway } from "./bot-mcp.mjs";
import { isInSkillWritableRoot, manageSkillTrust, readAllowedSkills } from "./acp-skills.mjs";
import { hostModel } from "./host-model.mjs";
import { openHostManaged } from "./host-managed.mjs";
import { httpsReadTool } from "./https-read.mjs";
import { projectDomains } from "./project-domains.mjs";
import { nativePlanSession, parseNativePlan } from "./plan.mjs";
import { runTerminalPlan } from "./terminal-plan.mjs";
import { finalizedQuestionText, sandboxQuestionExtensions, terminalQuestion } from "./questions.mjs";
import { openSeatbelt, SeatbeltUnavailableError, validateWorkspaceRoots } from "./seatbelt.mjs";
import { nativeAutoVersion, runSandboxRpc } from "./rpc.mjs";
import { parseSandboxReview, reviewScope, streamReview } from "./review.mjs";
import { toolDefinitions } from "./tools.mjs";
import { pickTerminalOption, worktreeMenu } from "./worktree-menu.mjs";

const help = `Usage: codey --sandbox workspace-write [--workspace <directory>] [--provider <name> --model <id>]
       codey --sandbox workspace-write --mode rpc [--workspace <directory>] [--no-session]
       codey --sandbox workspace-write --mode rpc --native-auto [--native-auto-plan] [--workspace <directory>]
       codey --sandbox workspace-write [--workspace <directory>] --list-domains
       codey --sandbox workspace-write [--workspace <directory>] --allow-domain <hostname>
       codey --sandbox workspace-write [--workspace <directory>] --remove-domain <hostname>

Open an interactive macOS session using the current files. Shell and file tools
run offline in Seatbelt. A model can request one HTTPS read for your approval.
Model requests run on the host.
Plan: /plan [task] to explore read-only, /plan execute to confirm leaving Plan, /plan cancel to discard.
Review: /review [local-branch], /review --commit <full-sha>, /review --interactive to choose a scope.
Patches can include secrets. Large reviews may use multiple paid model requests.
Other terminal commands: /worktree, /help, /quit or /exit, !command, !!command.`;
const loginGuidance = "Exit with /quit, run regular codey and use /login there, then reopen this sandbox.";
const noModel = `No models available. ${loginGuidance}`;

function display(value) {
	return stripVTControlCharacters(String(value)).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

function terminalApproval(input, workspace, closed) {
	let pending = false;
	return async (url, signal) => {
		if (pending || closed.aborted || signal?.aborted) return false;
		pending = true;
		const answer = `approve ${randomBytes(4).toString("hex")}`;
		const signals = [closed, AbortSignal.timeout(30_000)];
		if (signal) signals.push(signal);
		const decision = AbortSignal.any(signals);
		try {
			console.log(`\nNetwork approval requested\nOperation: HTTPS GET ${url}\nWorking directory: ${JSON.stringify(workspace)}\nDestination: ${new URL(url).host}:443`);
			const reply = await input.question(`Type ${answer} to allow this request once, or press Enter to deny: `, { signal: decision });
			return !decision.aborted && reply === answer;
		} catch (error) {
			if (!decision.aborted) throw error;
			return false;
		} finally {
			pending = false;
		}
	};
}

function sandboxResources(extensions) {
	return {
		getExtensions: () => extensions,
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => undefined,
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [],
		getAppendSystemPromptSources: () => [],
		extendResources: () => {},
		reload: async () => {},
	};
}

async function launch() {
	const acp = process.env.CODEY_ACP_ENTRY === "1";
	if (acp && process.argv[2] === "skills") {
		console.log(manageSkillTrust(realpathSync(homedir()), process.argv.slice(3)));
		return;
	}
	const { values, tokens } = parseArgs({
		tokens: true,
		options: {
			sandbox: { type: "string" },
			"acp-permissions": { type: "boolean" },
			"strict-bot": { type: "boolean" },
			"strict-bot-protocol": { type: "string" },
			"bot-access-scope": { type: "string" },
			"bot-runtime-mode": { type: "string" },
			"bot-mcp-gateway": { type: "string" },
			"allowed-skills-file": { type: "string" },
			"acp-plan": { type: "boolean" },
			"native-auto": { type: "boolean" },
			"native-auto-plan": { type: "boolean" },
			workspace: { type: "string" },
			mode: { type: "string" },
			session: { type: "string" },
			"no-session": { type: "boolean" },
			"no-tools": { type: "boolean" },
			"no-extensions": { type: "boolean" },
			"no-approve": { type: "boolean" },
			offline: { type: "boolean" },
			extension: { type: "string", multiple: true },
			provider: { type: "string" },
			model: { type: "string" },
			"list-domains": { type: "boolean" },
			"allow-domain": { type: "string" },
			"remove-domain": { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
	const strictBot = values["strict-bot"] === true;
	const strictProtocol = values["strict-bot-protocol"];
	const strictWritable = strictProtocol === "2" || strictProtocol === "3";
	const botRuntimeMode = values["bot-runtime-mode"];
	const accessScope = values["bot-access-scope"];
	const strictHostAccess = strictProtocol === "4";
	const hostFlags = tokens.some((token) => token.kind === "option" &&
		(token.name === "bot-access-scope" || (token.name === "strict-bot-protocol" && token.value === "4")));
	if (hostFlags) {
		const names = tokens.filter((token) => token.kind === "option").map((token) => token.name);
		if (!acp || !strictBot || !strictHostAccess || accessScope !== "host" || botRuntimeMode !== "full-access" ||
			!values.workspace || !values["allowed-skills-file"] || !values["bot-mcp-gateway"] ||
			values.sandbox !== undefined || values["acp-plan"] !== undefined || values["acp-permissions"] !== undefined ||
			new Set(names).size !== names.length) {
			throw new Error("Strict Bot host access requires codey acp --strict-bot --strict-bot-protocol=4 --bot-access-scope=host --bot-runtime-mode=full-access --workspace=<canonical-directory> --allowed-skills-file=<path> --bot-mcp-gateway=<origin>, without sandbox, Plan, permissions or duplicate options.");
		}
	} else if (strictWritable) {
		const supported = strictProtocol === "2" ? ["approval-required"] : strictPermissionModes;
		if (!acp || !strictBot || values.sandbox !== "workspace-write" || !supported.includes(botRuntimeMode) ||
			!values.workspace || values["acp-permissions"]) {
			throw new Error("Strict Bot writable protocol requires codey acp --strict-bot --sandbox=workspace-write --bot-runtime-mode=<supported mode> --workspace=<directory>.");
		}
	} else {
		if (["strict-bot-protocol", "bot-runtime-mode", "bot-mcp-gateway"].some((key) => values[key] !== undefined)) {
			throw new Error("Unsupported strict Bot protocol or option.");
		}
		if (strictBot && (!acp || values.sandbox !== "read-only")) {
			throw new Error("--strict-bot requires codey acp --sandbox=read-only.");
		}
	}
	if (values["allowed-skills-file"] !== undefined && !strictBot) throw new Error("--allowed-skills-file requires --strict-bot.");
	if (strictBot && values["acp-plan"]) throw new Error("Plan mode is unavailable with --strict-bot.");
	const gatewayOrigin = strictWritable || strictHostAccess ? (values["bot-mcp-gateway"] === undefined ? null :
		parseBotGateway(values["bot-mcp-gateway"])) : undefined;
	if (acp) {
		const acpHelp = "Usage: codey acp --sandbox=workspace-write [--acp-permissions] [--acp-plan] [--workspace <directory>] [--provider <name> --model <id>]\n       codey acp --sandbox=read-only [--acp-plan] [--workspace <directory>] [--provider <name> --model <id>]\n       codey acp --sandbox=read-only --strict-bot [--allowed-skills-file=<path>]\n       codey acp --strict-bot --strict-bot-protocol=2 --sandbox=workspace-write --bot-runtime-mode=approval-required --workspace=<directory> [--allowed-skills-file=<path>] [--bot-mcp-gateway=<origin>]\n       codey acp --strict-bot --strict-bot-protocol=3 --sandbox=workspace-write --bot-runtime-mode=<approval-required|auto-accept-edits|auto|full-access> --workspace=<directory> [--allowed-skills-file=<path>] [--bot-mcp-gateway=<origin>]\n       codey acp --strict-bot --strict-bot-protocol=4 --bot-access-scope=host --bot-runtime-mode=full-access --workspace=<canonical-directory> --allowed-skills-file=<path> --bot-mcp-gateway=<origin>\n       codey acp --probe-bot-capabilities\n       codey acp skills --help";
		if (values.help) return console.log(acpHelp);
		if (!strictHostAccess && !["workspace-write", "read-only"].includes(values.sandbox)) throw new Error(acpHelp);
		if (Object.keys(values).some((key) => !["sandbox", "acp-permissions", "acp-plan", "workspace", "provider", "model", "strict-bot", "allowed-skills-file", "strict-bot-protocol", "bot-runtime-mode", "bot-mcp-gateway", "bot-access-scope"].includes(key))) {
			throw new Error("Unsupported option for Codey ACP.");
		}
	} else if (values["acp-permissions"] || values["acp-plan"] || values.sandbox !== "workspace-write") {
		throw new Error(help);
	}
	const permissionCeiling = acp && (values.sandbox === "read-only" || values["acp-permissions"] || strictWritable) ? values.sandbox : undefined;
	if (values.help) return console.log(help);
	const rpc = values.mode === "rpc";
	const nativeAuto = values["native-auto"];
	const nativeAutoPlan = values["native-auto-plan"];
	if (nativeAutoPlan && !nativeAuto) throw new Error("--native-auto-plan requires --native-auto.");
	if (values.mode !== undefined && !rpc) throw new Error("Only --mode rpc is supported with workspace-write.");
	if (nativeAuto && (!rpc || values.extension !== undefined)) {
		throw new Error("--native-auto requires sandbox RPC without injected extensions.");
	}
	const rpcOnly = ["session", "no-session", "no-tools", "no-extensions", "no-approve", "offline", "extension"];
	if (!rpc && rpcOnly.some((flag) => values[flag] !== undefined)) throw new Error("RPC launch options require --mode rpc.");
	if (values.session !== undefined && values["no-session"]) throw new Error("Choose a saved sandbox session or --no-session.");
	if (values.extension && (process.env.CODEY_SANDBOX_T3 !== "1" ||
		values.extension.length !== 1 || basename(values.extension[0]) !== "pi-t3-mcp-extension.ts")) {
		throw new Error("Extensions are unavailable in the macOS sandbox.");
	}
	const wireWrite = rpc || acp ? process.stdout.write.bind(process.stdout) : undefined;
	if (rpc || acp) takeOverStdout();
	function reportUnavailable(error) {
		console.error(`Codey native Auto: ${display(error.message)} No prompt or tool was run.`);
		wireWrite(serializeJsonLine({ type: "codey_native_auto_unavailable", version: nativeAutoVersion,
			reason: "seatbelt_unavailable" }));
		process.exitCode = 78;
	}
	const management = [values["list-domains"], values["allow-domain"], values["remove-domain"]]
		.filter((value) => value !== undefined).length;
	if (management > 1 || (management && (rpc || values.provider !== undefined || values.model !== undefined))) {
		throw new Error("Choose one project domain action without model options.");
	}
	if (management) {
		const workspace = realpathSync(resolve(values.workspace ?? process.cwd()));
		if (!lstatSync(workspace).isDirectory()) throw new Error("The workspace must be a directory.");
		const domains = projectDomains(realpathSync(homedir()), workspace);
		if (values["list-domains"]) {
			const entries = domains.list();
			console.log(entries.length ? entries.join("\n") : "No HTTPS domains allowed for this workspace.");
		} else if (values["allow-domain"] !== undefined) {
			console.log(`Allowed HTTPS reads for ${domains.change("add", values["allow-domain"])} in ${JSON.stringify(workspace)}.`);
		} else {
			console.log(`Removed HTTPS permission for ${domains.change("remove", values["remove-domain"])} in ${JSON.stringify(workspace)}.`);
		}
		return;
	}
	let nativeWorkspace;
	if (nativeAuto) {
		if (Boolean(values.provider) !== Boolean(values.model)) throw new Error("Specify --provider and --model together.");
		nativeWorkspace = realpathSync(resolve(values.workspace ?? process.cwd()));
		if (!lstatSync(nativeWorkspace).isDirectory()) throw new Error("The workspace must be a directory.");
	}
	if (process.platform !== "darwin") {
		const error = new Error(strictHostAccess ? "Strict Bot managed host access requires macOS." : `${values.sandbox} requires macOS Seatbelt.`);
		if (nativeAuto && !nativeAutoPlan && values.session === undefined) {
			validateWorkspaceRoots(nativeWorkspace, realpathSync(homedir()));
			return reportUnavailable(error);
		}
		throw new Error(`${error.message} No tool was run.`);
	}
	if (!rpc && !acp && (!process.stdin.isTTY || !process.stdout.isTTY)) throw new Error("An interactive Codey terminal is required. Use --mode rpc for JSONL.");
	if (Boolean(values.provider) !== Boolean(values.model)) throw new Error("Specify --provider and --model together.");

	const home = realpathSync(homedir());
	const boundWorkspace = strictWritable || strictHostAccess ? realpathSync(values.workspace) : undefined;
	if (strictHostAccess && values.workspace !== boundWorkspace) throw new Error("Host access requires a canonical --workspace path.");
	if (boundWorkspace && !lstatSync(boundWorkspace).isDirectory()) throw new Error("The workspace must be a directory.");
	const skillsPath = values["allowed-skills-file"];
	const skillsManifest = (strictWritable || strictHostAccess) && skillsPath !== undefined ? realpathSync(skillsPath) : undefined;
	let scratchRoot;
	let hostDir;
	let runtime;
	let input;
	let initial;
	const startup = new AbortController();
	const startupSignals = rpc ? ["SIGTERM", "SIGINT", "SIGHUP"] : [];
	const cancelStartup = () => startup.abort();
	const finishedStartup = () => {
		for (const signal of startupSignals) process.off(signal, cancelStartup);
	};
	for (const signal of startupSignals) process.on(signal, cancelStartup);
	async function prepare(metadataOnly, signal) {
		let workspace;
		if (!metadataOnly) {
			workspace = boundWorkspace ?? nativeWorkspace ?? realpathSync(resolve(values.workspace ?? process.cwd()));
			if (!lstatSync(workspace).isDirectory()) throw new Error("The workspace must be a directory.");
			initial = strictHostAccess ? await openHostManaged(workspace, home, signal) : await openSeatbelt(workspace, home, signal, {
				permissionCeiling, strictReadOnly: strictBot && !strictWritable, strictWritable, skillsManifest, scratchRoot,
				planInspection: (!rpc && !acp) || (acp && values["acp-plan"]) || (nativeAutoPlan && !values["no-tools"]),
			});
		}
		hostDir = mkdtempSync("/private/tmp/codey-sandbox-model-");
		// Even ambient credential checks must not resolve relative paths from the probe caller's cwd.
		if (metadataOnly) process.chdir(hostDir);
		const host = await hostModel(home, workspace, hostDir);
		runtime = host.runtime;
		signal.throwIfAborted();
		if (host.warning) console.error(host.warning);
		let model = values.provider && runtime.getModel(values.provider, values.model);
		if (values.provider && !model) throw new Error("The selected provider/model is unavailable.");
		// An explicit selection can arrive while a newly registered provider's auth
		// snapshot is being published. Confirm it through the underlying auth check.
		if (model && !runtime.hasConfiguredAuth(model.provider) &&
			!await runtime.checkAuth(model.provider, { signal })) {
			throw new Error(`Authentication is unavailable for "${model.provider}". ${loginGuidance}`);
		}
		const { defaultProvider, defaultModel, defaultThinkingLevel } = host.settings;
		if (!model) {
			const selection = await findInitialModel({
				scopedModels: [], isContinuing: false, defaultProvider, defaultModelId: defaultModel, modelRuntime: runtime,
			});
			model = selection.model;
		}
		const { managedProviders } = host;
		if (metadataOnly) return { runtime, model, defaultThinkingLevel, managedProviders };
		const newSession = async (cwd, sandbox, sessionManager, currentModel, extras = [], presentQuestion, codexSpeed, canPresentQuestion = () => Boolean(presentQuestion), planHandoff, skillGuidance, approveTool) => {
			const settingsManager = SettingsManager.inMemory({
				defaultProvider, defaultModel, defaultThinkingLevel, blockImages: true,
				...((rpc || acp) ? { compaction: { enabled: false }, retry: { enabled: false } } : {}),
			});
			const customTools = values["no-tools"] ? [] : toolDefinitions(cwd).map((definition) => ({
				...definition,
				execute: async (_id, args, signal) => {
					const execute = strictWritable && (definition.name === "read" || definition.name === "ls")
						? sandbox.executeReadOnly : sandbox.execute;
					const { content, isError } = await execute(definition.name, args, signal);
					return { content, details: undefined, isError };
				},
			}));
			customTools.push(...extras);
			if (approveTool) {
				for (const [index, tool] of customTools.entries()) {
					if (tool.name === "read" || tool.name === "ls") continue;
					customTools[index] = { ...tool, executionMode: "sequential",
						execute: (id, args, signal, update) => approveTool(tool, id, args, signal, update) };
				}
			}
			if ((nativeAuto || acp) && !values["no-tools"]) customTools.push(taskListTool);
			const tools = customTools.map(({ name }) => name);
			if (!values["no-tools"]) tools.push(askUserTool.name);
			const extensions = await sandboxQuestionExtensions(cwd, !values["no-tools"], presentQuestion, canPresentQuestion, codexSpeed, planHandoff, skillGuidance);
			return createAgentSession({
				cwd, agentDir: host.agentDir, modelRuntime: runtime, model: currentModel || undefined,
				settingsManager, resourceLoader: sandboxResources(extensions), sessionManager,
				tools, customTools,
			});
		};
		return { workspace, runtime, model, newSession, defaultThinkingLevel, managedProviders,
			...(acp ? { runProjectSkill: initial.executeReadOnly ?? initial.execute, sandbox: initial } : {}),
			createSession: (manager, currentModel, permission, presentQuestion, planHandoff, extras, skillGuidance, approveTool) => newSession(workspace, !strictBot && permission ? {
				execute: (name, args, signal) => {
					// Bash stays read-only in both modes, including any surviving child process.
					const execute = permission.mode === "auto-accept-edits" && (name === "edit" || name === "write")
						? initial.execute : initial.executeReadOnly;
					return execute(name, args, signal);
				},
			} : initial, manager, currentModel, extras, presentQuestion, undefined, undefined, planHandoff, skillGuidance, approveTool) };
	}
	try {
		if (acp) {
			if (strictWritable) scratchRoot = mkdtempSync("/private/tmp/codey-sandbox-worker-");
			const writableRoots = strictWritable ? [boundWorkspace, scratchRoot] : undefined;
			const manifestExcludedRoots = strictHostAccess ? [boundWorkspace] : writableRoots;
			if (skillsManifest && isInSkillWritableRoot(skillsManifest, manifestExcludedRoots)) {
				throw new Error("The private allowed-skills file must be outside writable roots.");
			}
			const allowedSkills = strictBot ? readAllowedSkills(skillsManifest ?? skillsPath, writableRoots,
				{ requireDigests: strictHostAccess }) : undefined;
			return await runSandboxAcp({ home, prepare, wireWrite, permissionCeiling, allowedSkills, strictWritable, gatewayOrigin, accessScope,
				strictProtocol: strictProtocol === undefined ? 2 : Number(strictProtocol), botRuntimeMode, planEnabled: values["acp-plan"] === true });
		}
		let prepared;
		try {
			prepared = await prepare(false, startup.signal);
		} catch (error) {
			if (nativeAuto && !nativeAutoPlan && values.session === undefined && !startup.signal.aborted &&
				error instanceof SeatbeltUnavailableError) return reportUnavailable(error);
			throw error;
		}
		const { workspace, model, newSession } = prepared;
		if (rpc) {
			startup.signal.throwIfAborted();
			finishedStartup();
			if (values.extension) console.error("Codey macOS sandbox: T3's injected extension is disabled.");
			return await runSandboxRpc({
				workspace, home, runtime, launchPath: values.session, ephemeral: values["no-session"], model, wireWrite, sandbox: initial,
				nativeAuto: nativeAuto ? { toolsEnabled: !values["no-tools"], planEnabled: nativeAutoPlan === true } : undefined,
				createSession: (manager, currentModel, codexSpeed, questionUI, planHandoff) =>
					newSession(workspace, initial, manager, currentModel, [], questionUI?.present, codexSpeed, questionUI?.enabled, planHandoff),
			});
		}
		input = createInterface({ input: process.stdin, output: process.stdout, prompt: "codey-sandbox> " });
		const closed = new AbortController();
		input.once("close", () => closed.abort());
		const ask = (question, signal) => terminalQuestion(input, closed.signal, question, signal);
		async function createSession(cwd, sandbox, current) {
			const manager = SessionManager.inMemory(cwd);
			const sessionManager = current ? SessionManager.inMemory(cwd, undefined, [
				manager.getHeader(), ...structuredClone(current.sessionManager.getBranch()),
			]) : manager;
			// A workspace switch can copy conversation history, but its Plan starts fresh.
			const plan = nativePlanSession(sessionManager, { restore: false });
			let handoff;
			const { session } = await newSession(cwd, sandbox, sessionManager, model, [
				httpsReadTool(terminalApproval(input, cwd, closed.signal), projectDomains(home, cwd).has),
				taskListTool,
			], ask, undefined, () => true, () => handoff);
			async function prompt(text) {
				const pending = plan.pendingHandoff();
				handoff = pending && { ...pending, mode: "sandbox execution" };
				try {
					await session.prompt(text, { expandPromptTemplates: false });
				} finally {
					handoff = undefined;
				}
			}
			return { session, plan, prompt };
		}
		const state = { workspace, sandbox: initial, ...await createSession(workspace, initial) };
		initial = undefined;
		// The SDK's Agent can expose a placeholder even when model selection returned nothing.
		await readCommands(state, home, runtime, model, input, createSession, ask);
	} finally {
		finishedStartup();
		input?.close();
		try {
			await runtime?.settleCredentialWrites();
		} finally {
			try { await initial?.close(); } finally {
				if (scratchRoot) rmSync(scratchRoot, { recursive: true, force: true });
				if (hostDir) rmSync(hostDir, { recursive: true, force: true });
			}
		}
	}
}

async function reviewChanges(sandbox, runtime, model, signal, base, commit) {
	console.log(styleReviewMarker(`>> Code review started: ${reviewScope(base, commit)} <<`));
	try {
		let wroteText = false;
		let notice;
		try {
			({ notice } = await streamReview({ sandbox, runtime, model, signal, base, commit, onProgress: console.log, onDelta(value) {
				const delta = display(value);
				if (!delta) return false;
				process.stdout.write(delta);
				wroteText = true;
				return true;
			} }));
		} finally {
			if (wroteText) process.stdout.write("\n");
		}
		if (notice) console.log(notice);
	} catch (error) {
		console.log(signal.aborted ? "Code review canceled." : `Review could not finish: ${display(error.message)}`);
	} finally {
		console.log(styleReviewMarker("<< Code review finished >>"));
	}
}

async function readCommands(state, home, runtime, model, input, createSession, ask) {
	const root = state.workspace;
	console.log(`Codey macOS sandbox (workspace-write): ${display(root)}`);
	if (model) console.log(`Model: ${display(model.provider)}/${display(model.id)}`);
	else console.error(noModel);
	console.log("Shell and file tools are offline. HTTPS reads require approval or a project domain grant. Type /help for commands, /quit or /exit to close.");
	let active;
	input.once("close", () => active?.abort());
	input.on("SIGINT", () => {
		if (active) {
			active.abort();
			if (!state.plan.active) void state.session.abort();
		} else {
			input.close();
		}
	});
	function onEvent(event) {
		const snapshot = taskListSnapshot(event);
		if (snapshot && !active?.signal.aborted) console.log(["Task list", ...taskListLines(snapshot)].join("\n"));
		if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
			process.stdout.write(display(event.assistantMessageEvent.delta));
		}
		if (event.type === "message_end" && event.message.role === "assistant") {
			if (event.message.errorMessage) console.error(display(event.message.errorMessage));
			process.stdout.write("\n");
			const question = finalizedQuestionText(event);
			if (question) console.log(question.text);
		}
	}
	let unsubscribe = state.session.subscribe(onEvent);
	async function switchWorkspace(request, signal) {
		request.verify();
		const sandbox = await openSeatbelt(request.path, home, signal, { planInspection: true });
		let next;
		try {
			signal.throwIfAborted();
			request.verify();
			next = await createSession(request.path, sandbox, request.keepHistory ? state.session : undefined);
			signal.throwIfAborted();
		} catch (error) {
			try { next?.session.dispose(); } finally { sandbox.close(); }
			throw error;
		}
		const old = { ...state };
		unsubscribe();
		Object.assign(state, { workspace: request.path, sandbox, ...next });
		unsubscribe = state.session.subscribe(onEvent);
		try {
			try { old.session.dispose(); } finally { old.sandbox.close(); }
		} catch {
			console.error("Could not finish cleaning up the previous sandbox.");
		}
		console.log(styleInfo(`• Working directory changed to: ${display(request.path)}`));
	}
	try {
		input.prompt();
		for await (const line of input) {
			const text = line.trim();
			if (text === "/quit" || text === "/exit") break;
			active = new AbortController();
			const interactiveReview = /^\/review[ \t]+/.test(text) && text.slice("/review".length).trim() === interactiveReviewOption;
			try {
				const planAction = parseNativePlan(text);
				const review = !state.plan.active && !interactiveReview && parseSandboxReview(text, { allowCommit: true });
				if (text === "/help") console.log(help);
				else if (planAction !== null || (state.plan.active && text)) {
					await runTerminalPlan({ action: planAction, text, plan: state.plan, sandbox: state.sandbox,
						runtime, model, input, signal: active.signal, ask });
				}
				else if (interactiveReview) {
					const signal = active.signal;
					const target = await chooseReviewScope({
						select: (title, choices) => pickTerminalOption(input, signal, title, choices),
						input: (title) => input.question(`${title}, or press Enter to cancel: `, { signal }),
						targets: state.sandbox.reviewTargets,
					}, signal);
					if (target) await reviewChanges(state.sandbox, runtime, model, signal, target.base, target.commit);
				}
				else if (review) await reviewChanges(state.sandbox, runtime, model, active.signal, review.base, review.commit);
				else if (text === "/worktree") {
					const request = await worktreeMenu(input, root, home, state.workspace, active.signal);
					if (request) {
						try { await switchWorkspace(request, active.signal); }
						catch (error) { throw new Error(`Could not switch to ${request.path}. ${error.message}`); }
					}
				}
				else if (/^\/worktree\s/.test(text)) console.log("Usage: /worktree");
				else if (text === "/login" || text.startsWith("/login ")) console.log(loginGuidance);
				else if (text.startsWith("/") || text.startsWith("@")) console.log("This command or attachment is unavailable in the macOS sandbox.");
				else if (text.startsWith("!")) {
					const excludeFromContext = text.startsWith("!!");
					const command = text.slice(excludeFromContext ? 2 : 1).trim();
					if (command) {
						const result = await state.sandbox.execute("bash", { command }, active.signal);
						const output = result.content.map((entry) => entry.text).join("\n");
						console.log(display(output));
						state.session.recordBashResult(command, { output, exitCode: result.exitCode ?? 0, cancelled: false, truncated: false }, { excludeFromContext });
					}
				} else if (text) {
					if (model) await state.prompt(text);
					else console.error(noModel);
				}
			} catch (error) {
				if (/^(Authentication failed for |No API key found for )/.test(error.message) && model) {
					console.error(`Authentication is unavailable for "${display(model.provider)}". ${loginGuidance}`);
				} else if (active.signal.aborted && text === "/worktree") console.log("Worktree action canceled.");
				else if (active.signal.aborted && interactiveReview) console.log("Review selection canceled.");
				else console.error(display(error.message));
			} finally {
				active = undefined;
			}
			input.setPrompt(state.plan.active ? "codey-plan> " : "codey-sandbox> ");
			input.prompt();
		}
	} finally {
		unsubscribe();
		input.close();
		try { await state.session.abort(); } finally {
			try { state.session.dispose(); } finally { state.sandbox.close(); }
		}
	}
}

try {
	await launch();
} catch (error) {
	console.error(`Codey macOS sandbox: ${display(error.message)}`);
	process.exitCode = 1;
}
