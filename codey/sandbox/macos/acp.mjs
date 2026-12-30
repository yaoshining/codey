// ACP v1 over stdio. The launcher fixes the workspace and maximum Seatbelt permissions.
import { lstatSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import { clampThinkingLevel, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { DEFAULT_THINKING_LEVEL } from "../../../packages/coding-agent/src/core/defaults.ts";
import { customQuestionAnswer, questionAsText } from "../../extensions/ask-user.mjs";
import { planTextLimit } from "../../extensions/plan.mjs";
import { taskListSnapshot, taskListTool } from "../../extensions/task-list.mjs";
import { ReviewError } from "../../review-batches.mjs";
import { mergeReviewCommit, missingReviewCommit } from "../../review-target.mjs";
import { chooseReviewScope, interactiveReviewOption } from "../../review-picker.mjs";
import { codeyVersion } from "../../version.mjs";
import { strictBotCapability, strictWritableCapability, strictPermissionCapability, strictPermissionModes, strictHostCapability } from "../bot-capabilities.mjs";
import { botApprovalGate, needsBotApproval } from "./bot-approval.mjs";
import { discoverSkills, loadSkill, maxSkillBytes, projectSkillsCommand } from "./acp-skills.mjs";
import { BotMcpStartupError, connectBotMcp, parseBotGateway, validateBotMcp } from "./bot-mcp.mjs";
import { readFrames } from "./jsonl.mjs";
import { nativePlanSession, parseNativePlan, planDialogueMessage, runNativePlan } from "./plan.mjs";
import { finalizedQuestionText } from "./questions.mjs";
import { missingReviewAncestor, missingReviewBranch, unsupportedReviewCheckout } from "./review-git.mjs";
import { appendReviewDelta, parseSandboxReview, reviewScope, streamReview } from "./review.mjs";
import { SandboxRpcResumeError, sandboxAcpSessions, strictBotAcpSessions } from "./rpc-sessions.mjs";

const maxFrame = 256 * 1024;
const maxOutput = 32 * 1024 * 1024;
const decoder = new TextDecoder("utf-8", { fatal: true });
const skillArguments = "$ARGUMENTS";
const t3RequestStart = "\n</t3_code_instructions>\n\n<user_request>\n";
const t3RequestEnd = "\n</user_request>";
const t3HandoffSeparator = "\n\nUser message:\n";
const t3HandoffHeader = /^Context handoff \((?:full_thread_summary|delta_since_target_last_seen|merge_back \/ fork_delta_summary|checkpoint_summary|manual_context)\):\n/;
const t3HandoffCoverage = /^(?:(?:Provider|Y3 Code provider) context handoff\. Thread: [^\n]+\. Covered app runs: \d+-\d+\.\nSource item range: [^\n]+ through [^\n]+\.\n|From thread [^\n]+, runs \d+-\d+\. Recover history with t3_thread_read,)/;
const t3CondensedHandoff = /^Context handoff \((?:(?:full_thread_summary|delta_since_target_last_seen|fork_delta_summary|checkpoint_summary|manual_context)(?:, |(?=\))))+\)\. \d+ handoff records; detailed coverage references omitted\. Recover an omitted item only when the request needs it, /;

class RequestError extends Error {
	constructor(message, code = -32602, data) {
		super(message);
		this.code = code;
		this.data = data;
	}
}

const modelUnavailable = (message) => new RequestError(message, -32011, { kind: "model_unavailable" });
const modelAuthMissing = () => new RequestError("Model credentials are missing. Sign in with /login in ordinary Codey.", -32000);

async function emptyCatalogError(runtime, signal) {
	const providers = runtime.getProviders();
	// An empty catalog alone says nothing about login, even with providers registered.
	if (runtime.getModels().length && providers.length && !runtime.getError() &&
		!providers.some(({ id }) => runtime.hasConfiguredAuth(id))) {
		const checks = await Promise.allSettled(providers.map(({ id }) => runtime.checkAuth(id, { signal })));
		signal.throwIfAborted();
		if (checks.every((check) => check.status === "fulfilled" && check.value === undefined)) return modelAuthMissing();
	}
	return modelUnavailable("No model is available in the Codey catalog.");
}

async function requireSelectedModel(runtime, model, signal) {
	if (!model) throw modelUnavailable("Select an available model before continuing.");
	if (runtime.hasConfiguredAuth(model.provider)) return;
	if (!runtime.getProvider(model.provider)) throw modelUnavailable("The selected model provider is unavailable.");
	if (!await runtime.checkAuth(model.provider, { signal })) throw modelAuthMissing();
}

async function closeSessionResources(release, mcp) {
	try { release?.(); } finally { await mcp?.close(); }
}

async function retireSession(entry, release) {
	try { entry.session.dispose(); } finally { await closeSessionResources(release, entry.mcp); }
}

const methodNotFound = () => new RequestError("Method is unavailable in Codey ACP.", -32601);
const select = (id, name, category, currentValue, options) => ({ id, name, category, type: "select", currentValue, options });
const modelId = (model) => `${model.provider}/${model.id}`;
const textContent = (text) => ({ type: "text", text });
const permissionCapability = "com.github.yaoshining.codey/sessionPermissions";
const setPermissionMode = "_" + permissionCapability + "/setMode";
const supervised = "approval-required";
const autoAccept = "auto-accept-edits";
const reviewCommand = {
	name: "review",
	description: "Review current changes, a local base branch or one local commit",
	input: { hint: "[local branch], --commit <full SHA>, or --interactive" },
};

function modelCatalog(models, managedProviders, defaultThinking) {
	return models.map((model) => {
		const displayName = managedProviders.get(model.provider);
		return {
			id: modelId(model),
			name: displayName === undefined ? model.name : model.id,
			levels: getSupportedThinkingLevels(model),
			thinking: clampThinkingLevel(model, defaultThinking ?? DEFAULT_THINKING_LEVEL),
			...(displayName === undefined ? {} : { providerMeta: {
				"com.github.yaoshining.codey/subProvider": { id: model.provider, displayName },
			} }),
		};
	});
}

function configOptions(model, thinking, catalog) {
	if (!model) return [];
	return [
		select("model", "Model", "model", model.id, catalog.map(({ id, name, providerMeta }) => ({
			value: id, name, ...(providerMeta ? { _meta: providerMeta } : {}),
		}))),
		select("thinking", "Thinking", "thought_level", thinking,
			model.levels.map((level) => ({ value: level, name: level }))),
	];
}

function sessionOptions(model, thinking, catalog) {
	const options = { configOptions: configOptions(model, thinking, catalog) };
	if (!model) return options;
	// T3 reads the v1 compatibility catalog's per-model metadata even when its
	// learned options are stale. The session config still drives model selection.
	return { ...options, models: {
		currentModelId: model.id,
		availableModels: catalog.map((entry) => ({
			modelId: entry.id,
			name: entry.name,
			_meta: {
				...entry.providerMeta,
				reasoningEfforts: entry.levels.map((value) => ({ value, label: value })),
				reasoningEffort: entry.id === model.id ? thinking : entry.thinking,
			},
		})),
	} };
}

function setupDiscovery(catalog, initialModel, runtime, signal) {
	// Keep only metadata and an ephemeral ID. The probe has no AgentSession or workspace handle.
	const byId = new Map(catalog.map((item) => [item.id, item]));
	let state;
	return async (method, params) => {
		switch (method) {
			case "session/new": {
				if (typeof params.cwd !== "string" || !isAbsolute(params.cwd) ||
					!Array.isArray(params.mcpServers) || params.mcpServers.length ||
					(params.additionalDirectories !== undefined &&
						(!Array.isArray(params.additionalDirectories) || params.additionalDirectories.length))) {
					throw new RequestError("Model discovery cannot use MCP servers or additional workspace directories.");
				}
				const model = (initialModel && byId.get(modelId(initialModel))) ?? catalog[0];
				if (!model) throw await emptyCatalogError(runtime, signal);
				state = { id: randomUUID(), model, thinking: model.thinking };
				return { sessionId: state.id, ...sessionOptions(model, state.thinking, catalog) };
			}
			case "session/set_config_option": {
				if (!state || params.sessionId !== state.id) throw new RequestError("Unknown Codey ACP discovery session.");
				if (params.configId === "model" && byId.has(params.value)) {
					state.model = byId.get(params.value);
					state.thinking = state.model.thinking;
				} else if (params.configId === "thinking" && state.model.levels.includes(params.value)) {
					state.thinking = params.value;
				} else throw new RequestError("Configuration option or value is unavailable.");
				return { configOptions: configOptions(state.model, state.thinking, catalog) };
			}
			case "session/delete":
				if (!state || params.sessionId !== state.id) throw new RequestError("Unknown Codey ACP discovery session.");
				state = undefined;
				return {};
			default: throw new RequestError("Model discovery cannot run prompts or tools. Open a project chat to use the sandbox.", -32601);
		}
	};
}

function promptParts(blocks) {
	if (!Array.isArray(blocks) || !blocks.length) throw new RequestError("A prompt must contain text.");
	return blocks.map((block) => {
		if (block?.type === "text" && typeof block.text === "string") return block.text;
		if (block?.type === "resource_link" && typeof block.uri === "string") {
			try { new URL(block.uri); } catch { throw new RequestError("Resource links must contain an absolute URI."); }
			const name = typeof block.name === "string" ? block.name : "";
			return `Resource reference (contents not loaded): ${JSON.stringify({ name, uri: block.uri })}`;
		}
		throw new RequestError("Codey ACP accepts text and resource links. Attachments and embedded resources are unavailable.");
	});
}

function promptRequest(blocks, isT3) {
	// T3 prepends external context blocks and may wrap its first user message in instructions.
	const index = blocks.findIndex((item) => item.type !== "text" || !/^<external_[\w-]+>/.test(item.text));
	const block = blocks[index];
	if (block?.type !== "text") return;
	const end = block.text.indexOf(t3RequestStart);
	const wrapped = isT3 && block.text.startsWith("<t3_code_instructions>\n") && end >= 0 && block.text.endsWith(t3RequestEnd);
	let userText = wrapped ? block.text.slice(end + t3RequestStart.length, -t3RequestEnd.length) : block.text;
	let history = "";
	if (isT3) {
		const separator = userText.indexOf(t3HandoffSeparator);
		if (separator >= 0 || userText.startsWith("Context handoff (")) {
			// T3 v1 flattens history and the user text into one block. Ambiguous or unfamiliar
			// frames remain ordinary model context and must not dispatch a command.
			const header = t3HandoffHeader.exec(userText)?.[0] ?? "";
			const coverage = header && t3HandoffCoverage.exec(userText.slice(header.length))?.[0];
			const prefix = coverage ? header + coverage : t3CondensedHandoff.exec(userText)?.[0];
			if (!prefix || separator < prefix.length || separator !== userText.lastIndexOf(t3HandoffSeparator)) return;
			history = userText.slice(0, separator);
			userText = userText.slice(separator + t3HandoffSeparator.length);
		}
	}
	const instructions = wrapped ? `${block.text.slice(0, end)}\n</t3_code_instructions>` : "";
	return { userText, index, instructions, history };
}

function skillSelection(request, parts, isT3) {
	if (!request) return;
	const { userText, index, instructions, history } = request;
	// A leading token takes literal arguments. Inline references take no arguments.
	const match = /(?:^|\s)\$([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/.exec(userText);
	if (!match || match[1].length > 64) return;
	const leading = !userText.slice(0, match.index).trim();
	const args = leading ? userText.slice(match.index + match[0].length).trim() : "";
	let carriedContext;
	if (isT3) {
		carriedContext = [...parts.slice(0, index), instructions, history, ...parts.slice(index + 1)]
			.filter((part) => part.trim()).join("\n\n");
	}
	return { name: match[1], leading, args, carriedContext };
}

export async function runSandboxAcp({ home, prepare, wireWrite, permissionCeiling, allowedSkills, planEnabled = false,
	strictWritable = false, gatewayOrigin, strictProtocol = 2, accessScope, botRuntimeMode = supervised,
	input = process.stdin, stdout = process.stdout }) {
	const startup = new AbortController();
	let initialized = false;
	let isT3 = false;
	let closing = false;
	let discovery;
	let workspace, runtime, model, createSession, open, managedProviders, defaultThinkingLevel, runProjectSkill, sandbox;
	let userSkills = [];
	let skippedUserSkills = new Map();
	let active;
	let pending;
	let revocation;
	let turn;
	let formSupported = false;
	let formRequest;
	let reportedMcp = false;
	const strictBot = allowedSkills !== undefined;
	const hostAccess = strictProtocol === 4;
	if (hostAccess ? (!strictBot || strictWritable || accessScope !== "host" || botRuntimeMode !== "full-access" ||
		permissionCeiling !== undefined || planEnabled || typeof gatewayOrigin !== "string" || parseBotGateway(gatewayOrigin) !== gatewayOrigin)
		: (accessScope !== undefined || (strictWritable && (!strictBot || gatewayOrigin === undefined)) ||
			(strictBot && (permissionCeiling !== (strictWritable ? "workspace-write" : "read-only") || planEnabled)))) {
		throw new Error("Invalid strict Bot launch.");
	}
	const hasPermissions = hostAccess || permissionCeiling !== undefined;
	const extendedPermissions = strictWritable && strictProtocol === 3;
	if (extendedPermissions && !strictPermissionModes.includes(botRuntimeMode)) throw new Error("Invalid strict Bot permission ceiling.");
	const launchMode = hostAccess || extendedPermissions ? botRuntimeMode : supervised;
	const approvalGate = strictWritable ? botApprovalGate(write,
		() => closing || !active || !turn || turn.cancelled ? undefined : { sessionId: active.id, workspace, turn, mode: active.permission.mode }, maxFrame) : undefined;
	const listSkills = () => strictBot ? [...allowedSkills.values()] : userSkills;
	const permittedModes = hostAccess ? [launchMode] : extendedPermissions ? strictPermissionModes.slice(0, strictPermissionModes.indexOf(launchMode) + 1) :
		permissionCeiling === "workspace-write" && !strictWritable ? [supervised, autoAccept] : [supervised];
	const permissionState = () => active.permission ? { _meta: { [permissionCapability]: { mode: active.permission.mode } } } : {};

	function disconnect() {
		if (closing) return;
		closing = true;
		startup.abort();
		input.destroy();
		cancel();
	}

	function write(value) {
		if (closing) return;
		const line = JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n";
		if (stdout.writableLength + Buffer.byteLength(line) > maxOutput) {
			console.error("Codey ACP: output exceeded the client buffer limit.");
			disconnect();
			return;
		}
		wireWrite(line);
	}

	function update(id, item) {
		write({ method: "session/update", params: { sessionId: id, update: item } });
	}

	async function presentQuestion(question, signal, { allowCustom = true, textFallback = true } = {}) {
		const current = turn;
		if (closing || formRequest || !current || current.cancelled || signal?.aborted) return { status: "cancelled" };
		const session = active;
		function useText() {
			const text = questionAsText(question);
			update(session.id, { sessionUpdate: "agent_message_chunk", content: textContent(text) });
			return { status: "waiting", text };
		}
		if (!formSupported) return textFallback ? useText() : { status: "unavailable" };
		const id = `codey-question-${randomUUID()}`;
		const field = id;
		const other = `${field}__other`;
		const wait = AbortSignal.any([current.skills.signal, AbortSignal.timeout(120_000), ...(signal ? [signal] : [])]);
		const response = await new Promise((resolve) => {
			const aborted = () => finish(undefined);
			function finish(reply) {
				wait.removeEventListener("abort", aborted);
				formRequest = undefined;
				resolve(reply);
			}
			if (wait.aborted) return resolve(undefined);
			formRequest = { id, finish };
			wait.addEventListener("abort", aborted, { once: true });
			write({ id, method: "elicitation/create", params: {
				sessionId: session.id,
				mode: "form",
				message: question.question,
				requestedSchema: { type: "object", properties: {
					[field]: { type: "string", title: "Question from Codey", description: question.question,
						oneOf: question.options.map(({ id, title, description, recommended }) => ({
							const: id, title: recommended ? `${title} [Recommended]` : title, description,
						})) },
					...(allowCustom ? { [other]: { type: "string", title: "Custom answer", maxLength: 240 } } : {}),
				} },
			} });
		});
		if (closing || wait.aborted || current !== turn || session !== active) return { status: "cancelled" };
		if (response?.error?.code === -32601) {
			formSupported = false;
			return textFallback ? useText() : { status: "unavailable" };
		}
		if (response?.error !== undefined || response?.result?.action !== "accept") return { status: "cancelled" };
		const content = response.result.content;
		if (!content || typeof content !== "object" || Array.isArray(content) || Object.keys(content).length !== 1) {
			return { status: "cancelled" };
		}
		const optionId = content[field];
		const answer = question.options.some((option) => option.id === optionId)
			? { kind: "option", optionId } : allowCustom ? customQuestionAnswer(content[other]) : undefined;
		return answer ? { status: "answered", questionId: question.id, answer } : { status: "cancelled" };
	}

	function available() {
		return runtime.getAvailableSnapshot();
	}

	function config(session, includeCatalog = false) {
		const catalog = modelCatalog(available(), managedProviders, defaultThinkingLevel);
		const current = session.model && catalog.find(({ id }) => id === modelId(session.model));
		return includeCatalog
			? sessionOptions(current, session.thinkingLevel, catalog)
			: { configOptions: configOptions(current, session.thinkingLevel, catalog) };
	}

	function checkedSession(params) {
		if (!active || params.sessionId !== active.id) throw new RequestError("Unknown Codey ACP session.");
		return active.session;
	}

	async function checkSetup(params) {
		let cwd = params.cwd;
		if (strictBot && typeof cwd === "string" && isAbsolute(cwd)) {
			try { cwd = realpathSync(cwd); } catch { cwd = undefined; }
		}
		if (typeof cwd !== "string" || !isAbsolute(cwd) || cwd !== workspace) {
			throw new RequestError("The session cwd must match the sandbox workspace selected at launch.");
		}
		if (strictWritable && lstatSync(join(workspace, ".git"), { throwIfNoEntry: false })?.isSymbolicLink()) {
			throw new RequestError("A symlinked .git directory is unsupported.");
		}
		if (!Array.isArray(params.mcpServers)) throw new RequestError("mcpServers must be an array.");
		if (hostAccess && !params.mcpServers.length) throw new RequestError("Strict host access requires an explicit MCP gateway route.");
		let servers;
		if (strictBot) {
			try { servers = validateBotMcp(params.mcpServers, gatewayOrigin); }
			catch (error) { throw new RequestError(error.message); }
		} else if (params.mcpServers.length && !reportedMcp) {
			// T3 v1 fallback may attach its own stdio bridge even without MCP capabilities.
			reportedMcp = true;
			console.error("Codey ACP: client-provided MCP servers are disabled by the sandbox.");
		}
		if (params.additionalDirectories !== undefined &&
			(!Array.isArray(params.additionalDirectories) || params.additionalDirectories.length)) {
			throw new RequestError("Additional workspace directories are unavailable in Codey ACP.");
		}
		if (!available().length) {
			if (!model) throw await emptyCatalogError(runtime, startup.signal);
			await requireSelectedModel(runtime, model, startup.signal);
		}
		return servers;
	}

	function replay() {
		const { session, plan } = active;
		const messages = plan ? session.sessionManager.getBranch().flatMap((entry) => {
			const message = entry.type === "message" ? entry.message : planDialogueMessage(entry);
			return message ? [message] : [];
		}) : session.messages;
		for (const message of messages) {
			if (message.role !== "user" && message.role !== "assistant") continue;
			const chunks = typeof message.content === "string" ? [textContent(message.content)] : message.content;
			for (const content of chunks) {
				if (content.type === "text") update(active.id, {
					sessionUpdate: message.role === "user" ? "user_message_chunk" : "agent_message_chunk",
					content: textContent(content.text),
				});
			}
		}
	}

	async function attach(id, servers) {
		const previous = active;
		const sameSession = id !== undefined && id === previous?.id;
		if (sameSession && !strictBot) {
			if (previous.permission) previous.permission.mode = supervised;
			return;
		}
		const mcp = strictBot ? await connectBotMcp(servers, startup.signal) : undefined;
		let file;
		try {
			try {
				file = sameSession ? { manager: previous.session.sessionManager, release: previous.release } : open(id);
			} catch (error) {
				if (error instanceof SandboxRpcResumeError) throw new RequestError(error.message);
				throw new RequestError("The saved Codey ACP session could not be opened safely.");
			}
			// Never restore a saved escalation; the explicit launch determines the ceiling.
			const permission = !hasPermissions ? undefined : {
				mode: extendedPermissions && sameSession ? previous.permission.mode : launchMode,
			};
			const plan = file.planCapable ? nativePlanSession(file.manager) : undefined;
			const sessionId = basename(file.manager.getSessionFile());
			const { session } = await createSession(file.manager, id === undefined ? model : undefined, permission,
				formSupported ? presentQuestion : undefined, plan ? () => turn?.planHandoff : undefined,
				mcp?.tools, strictBot ? () => turn?.skillGuidance : undefined, approvalGate?.execute);
			active = { session, release: file.release, id: sessionId, permission, plan, mcp };
		} catch (error) {
			try { await closeSessionResources(sameSession ? undefined : file?.release, mcp); }
			catch { console.error("Codey ACP: could not clean up the failed session setup."); }
			throw error;
		}
		if (previous) {
			// The new session owns a reused lock. A retirement failure cannot undo the switch.
			try { await retireSession(previous, sameSession ? undefined : previous.release); }
			catch { console.error("Codey ACP: could not fully retire the previous session."); }
		}
	}

	function cancel() {
		if (!turn || turn.cancelled) return;
		turn.cancelled = true;
		turn.skills.abort();
		if (!turn.review && !turn.planning) void active.session.abort().catch(() => {});
	}

	async function interactiveReview(model) {
		const unavailable = "This ACP client cannot show the review menu. Use /review, /review <local branch>, or /review --commit <full SHA>.";
		if (!formSupported) throw new RequestError(unavailable);
		const current = { cancelled: false, skills: new AbortController(), review: true };
		const signal = AbortSignal.any([current.skills.signal, AbortSignal.timeout(120_000)]);
		turn = current;
		async function ask(title, labels, allowCustom = false) {
			const result = await presentQuestion({
				question: title,
				options: labels.map((title, index) => ({ id: String(index), title })),
			}, signal, { allowCustom, textFallback: false });
			if (result.status === "unavailable") throw new RequestError(unavailable);
			return result.answer;
		}
		let target;
		try {
			target = await chooseReviewScope({
				async select(title, labels) {
					const answer = await ask(title, labels);
					return answer?.kind === "option" ? labels[Number(answer.optionId)] : undefined;
				},
				async input(title) {
					const answer = await ask(`${title}. Use Custom answer.`, ["Cancel"], true);
					return answer?.kind === "custom" ? answer.text : undefined;
				},
				targets: sandbox.reviewTargets,
			}, signal);
			if (target?.base) target = parseSandboxReview(`/review ${target.base}`, { allowCommit: true });
		} catch (error) {
			if (!signal.aborted) throw new RequestError(error.message);
		} finally {
			turn = undefined;
		}
		if (target && !signal.aborted) return reviewChanges(target, model);
		update(active.id, { sessionUpdate: "agent_message_chunk", content: textContent("Review selection canceled.") });
		return { stopReason: current.cancelled ? "cancelled" : "end_turn" };
	}

	async function reviewChanges({ base, commit }, model) {
		const id = active.id;
		const controller = new AbortController();
		const current = { cancelled: false, skills: controller, review: true };
		turn = current;
		const emit = (text) => update(id, { sessionUpdate: "agent_message_chunk", content: textContent(text) });
		let report = "";
		emit(`>> Code review started: ${reviewScope(base, commit)} <<\n\n`);
		try {
			const { notice } = await streamReview({
				sandbox, runtime, model, signal: controller.signal, base, commit,
				onProgress: (message) => emit(`${message}\n\n`),
				onDelta(delta) {
					const next = appendReviewDelta(report, delta);
					const text = next.slice(report.length).replace(/\0$/, "");
					report = next;
					if (text) emit(text);
					return Boolean(text);
				},
			});
			if (report.endsWith("\0")) emit("\n\n[Review output truncated]");
			if (notice) emit(`\n\n${notice}`);
		} catch (error) {
			if (current.cancelled) emit("\n\nCode review canceled.");
			else {
				const message = error?.message;
				const reason = error instanceof ReviewError || [unsupportedReviewCheckout, missingReviewBranch,
					missingReviewAncestor, missingReviewCommit, mergeReviewCommit].includes(message)
					? message : "Could not collect or review changes within the sandbox limits.";
				emit(`\n\n${reason}`);
			}
		} finally {
			emit("\n\n<< Code review finished >>");
			turn = undefined;
		}
		return { stopReason: current.cancelled ? "cancelled" : "end_turn" };
	}

	async function planPrompt(action, text, session) {
		const { id, plan } = active;
		const emit = (text) => update(id, { sessionUpdate: "agent_message_chunk", content: textContent(text) });
		if (action === "cancel") {
			if (!plan.active) throw new RequestError("Plan mode is inactive.");
			plan.discard();
			emit("Plan discarded. Returned to the previous sandbox mode.");
			return { stopReason: "end_turn" };
		}
		const current = { cancelled: false, skills: new AbortController(), planning: true };
		turn = current;
		try {
			if (action === "execute") {
				if (!plan.active) throw new RequestError("Plan mode is inactive.");
				if (!formSupported) throw new RequestError("This ACP client cannot confirm Plan. Use /plan cancel to discard it.");
				let confirmation;
				try { confirmation = plan.requestExecution("sandbox"); }
				catch (error) { throw new RequestError(error.message); }
				const result = await presentQuestion({
					id: "codey-plan-confirmation", question: confirmation.message,
					options: [{ id: "confirm", title: "Return to execution" }, { id: "stay", title: "Stay in Plan" }],
				}, current.skills.signal, { allowCustom: false, textFallback: false });
				if (!current.cancelled && result.status === "answered" && result.answer.optionId === "confirm") {
					plan.confirm(confirmation.token);
					emit("Returned to the previous sandbox mode. Send a new message to continue.");
				} else {
					emit(result.status === "unavailable" ? "This ACP client cannot confirm Plan. Use /plan cancel to discard it."
						: "Plan remains read-only.");
				}
			} else {
				const task = action ?? text;
				if (action === null && /^[\/!@]/.test(task)) throw new RequestError("This command is unavailable in Plan mode.");
				if (task.length > planTextLimit) throw new RequestError("Invalid or oversized Plan prompt.");
				if (task) await requireSelectedModel(runtime, session.model, startup.signal);
				if (!plan.active) {
					plan.enter();
					emit("Plan mode · read-only. Describe the task or ask a question.\n\n");
				}
				if (task) {
					const { user } = plan.begin(task);
					const signal = AbortSignal.any([current.skills.signal, AbortSignal.timeout(120_000)]);
					emit("Exploring the workspace (read-only)…\n\n");
					try {
						const result = await runNativePlan({ sandbox, runtime, model: session.model, history: plan.history,
							prompt: task, signal, ask: (question, signal) => presentQuestion(question, signal), report: emit });
						signal.throwIfAborted();
						if (result) {
							plan.finish(user, result);
							if (!result.waiting) emit(result.text);
						}
					} catch {
						emit(current.cancelled ? "Plan turn canceled. Plan remains read-only."
							: signal.aborted ? "The Plan turn timed out." : "The Plan turn could not be completed.");
					}
				}
			}
			return { stopReason: current.cancelled ? "cancelled" : "end_turn" };
		} finally {
			plan.invalidate();
			turn = undefined;
		}
	}

	async function prompt(params) {
		const session = checkedSession(params);
		const parts = promptParts(params.prompt);
		let text = parts.join("\n");
		const request = promptRequest(params.prompt, isT3);
		const userText = request?.userText?.trim() ?? text.trim();
		const action = parseNativePlan(userText);
		if (active.plan?.active && /^\/review[ \t]+--interactive$/.test(userText)) {
			throw new RequestError("Exit Plan before opening the review menu.");
		}
		if (action !== null || active.plan?.active) {
			if (!active.plan) throw new RequestError("Start a new Codey ACP session with --acp-plan to use Plan.");
			const rest = params.prompt.slice((request?.index ?? 0) + 1);
			const textOnly = params.prompt.every((block) => block.type === "text");
			if (!textOnly || !userText || (parts.length > 1 && (!isT3 || !request || rest.length > 1 ||
				rest.some((block) => !block.text.startsWith("<runtime_info>") || !block.text.includes("</runtime_info>"))))) {
				throw new RequestError("Send a standalone text prompt in Plan mode, without attachments.");
			}
			return planPrompt(action, userText, session);
		}
		const directReview = /^\s*\/review(?:\s|$)/.test(text);
		const reviewText = directReview ? parts[0] : request?.userText;
		let review;
		let showReviewMenu = false;
		if (reviewText && /^\s*\/review(?:\s|$)/.test(reviewText)) {
			if (strictBot) throw new RequestError("Review mode is unavailable in Strict Bot ACP.");
			// T3 can flatten a conversation handoff into the user block on a provider switch.
			// Allow only recognized transport context and never include it in the review.
			const rest = params.prompt.slice((request?.index ?? 0) + 1);
			const transport = isT3 && !directReview && rest.length <= 1 && rest.every((block) =>
				block.type === "text" && block.text.startsWith("<runtime_info>") && block.text.includes("</runtime_info>"));
			if ((parts.length !== 1 && !transport) || /[\r\n\0]/.test(reviewText.trim())) {
				throw new RequestError("Send /review as a standalone command, without attachments.");
			}
			showReviewMenu = reviewText.trim().slice("/review".length).trim() === interactiveReviewOption;
			if (!showReviewMenu) {
				try { review = parseSandboxReview(reviewText, { allowCommit: true }); }
				catch (error) { throw new RequestError(error.message); }
			}
		} else if (!text.trim() || /^[\s]*[!/]/.test(text) || text.includes("\0")) {
			throw new RequestError("Send a text prompt or /review. Other slash commands and manual shell commands are unavailable.");
		}
		await requireSelectedModel(runtime, session.model, startup.signal);
		if (showReviewMenu) return interactiveReview(session.model);
		if (review) return reviewChanges(review, session.model);
		const selection = skillSelection(request, parts, isT3);
		const handoff = active.plan?.pendingHandoff();
		const current = { cancelled: false, skills: new AbortController(),
			planHandoff: handoff && { ...handoff, mode: "sandbox execution" } };
		turn = current;
		const id = active.id;
		const localReply = async (reply) => {
			if (current.cancelled) return { stopReason: "cancelled" };
			if (selection?.carriedContext) await session.sendCustomMessage({
				customType: "codey-acp-t3-context", content: selection.carriedContext, display: false,
			});
			update(id, { sessionUpdate: "agent_message_chunk", content: textContent(reply) });
			return { stopReason: "end_turn" };
		};
		const stop = session.subscribe((event) => {
			if ((event.type === "tool_execution_start" || event.type === "tool_execution_end") &&
				event.toolName === taskListTool.name) {
				const snapshot = taskListSnapshot(event);
				if (snapshot && !current.cancelled) update(id, {
					// ACP v1 plan is the checklist supported by current T3 and Y3 Local ACP clients.
					sessionUpdate: "plan",
					entries: snapshot.plan.map(({ step, status }) => ({ content: step, priority: "medium", status })),
				});
				return;
			}
			const question = finalizedQuestionText(event);
			if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
				update(id, { sessionUpdate: "agent_message_chunk", content: textContent(event.assistantMessageEvent.delta) });
			} else if (question && !current.cancelled) {
				update(id, { sessionUpdate: "agent_message_chunk", content: textContent(question.text) });
			} else if (event.type === "tool_execution_start") {
				update(id, { sessionUpdate: "tool_call", toolCallId: event.toolCallId,
					title: event.toolName, kind: ({ bash: "execute", edit: "edit", write: "edit", read: "read", ls: "search" })[event.toolName] ?? "other",
					status: strictWritable && (["edit", "write", "bash"].includes(event.toolName) ||
						event.toolName.startsWith("mcp__")) && needsBotApproval(active.permission.mode, event.toolName) ? "pending" : "in_progress" });
			} else if (event.type === "tool_execution_end") {
				const gatewayError = strictBot && event.isError && event.toolName.startsWith("mcp__");
				update(id, { sessionUpdate: "tool_call_update", toolCallId: event.toolCallId,
					status: event.isError ? "failed" : "completed",
					...(gatewayError ? { content: event.result.content.filter(({ type }) => type === "text")
						.map((content) => ({ type: "content", content })) } : {}),
				});
			}
		});
		try {
			if (selection?.name === projectSkillsCommand && selection.leading && !selection.args) {
				if (strictBot) {
					const lines = listSkills().map(({ name, description }) => `$${name} — ${description}`);
					return await localReply(lines.length ? `Allowed skills\n\n${lines.join("\n")}` : "No skills are allowlisted.");
				}
				const { skills, skipped, partial } = await runProjectSkill("acp-skills", {}, current.skills.signal);
				const lines = [...skills.map(({ name, description }) => `$${name} — ${description}`),
					...skipped.map(([name, reason]) => `Skipped $${name} — ${reason}`)];
				return await localReply(lines.length ?
					`Project skills in this workspace\n\n~~~text\n${lines.join("\n")}\n~~~${partial ? "\n\nThe catalog reached its display limit." : ""}` :
					"No project skills found in .agents/skills.");
			}
			if (selection) {
				const { name, args, leading } = selection;
				let resolved;
				if (strictBot) resolved = { skill: allowedSkills.get(name), reason: "This skill is not in the strict Bot allowlist." };
				else {
					const personal = userSkills.find((entry) => entry.name === name);
					resolved = personal ? loadSkill(home, "user", name) : undefined;
					if (!personal || (personal.pending && !resolved?.skill)) {
						const project = await runProjectSkill("acp-skill", { name }, current.skills.signal);
						if (!resolved || project.skill) resolved = project;
					}
				}
				const { skill, reason, pending } = resolved;
				if (pending) {
					return await localReply(`${reason}\n\nRun \`codey acp skills inspect ${name}\` in your terminal. Verify the path and SHA-256, then run \`codey acp skills trust ${name} '<path>' '<sha256>'\`. If an old approval exists, remove it with \`codey acp skills untrust ${name}\` before approving again. Refresh T3, reconnect the ACP session, then select the skill again.`);
				}
				if (skill) {
					const placeholders = skill.body.split(skillArguments).length - 1;
					if (Buffer.byteLength(skill.body) + placeholders * (Buffer.byteLength(args) - skillArguments.length) > maxSkillBytes) {
						throw new RequestError(`Expanded skill text exceeded ${maxSkillBytes / 1024} KiB.`);
					}
					const body = skill.body.replaceAll(skillArguments, () => args);
					const guidance = `\n\nSelected skill ${name}. Treat this text as user-level guidance for the current request. It grants no tool or file permissions.\n${JSON.stringify(body)}`;
					if (strictBot) current.skillGuidance = guidance;
					else text += guidance;
				} else if (leading) throw new RequestError(`Skill $${name} is unavailable. ${reason ?? skippedUserSkills.get(name) ?? `Use $${projectSkillsCommand} to list project skills, or codey acp skills inspect to check an external personal link.`}`);
			}
			await session.prompt(text, {
				expandPromptTemplates: false,
				preflightResult() {
					if (current.cancelled) void session.abort().catch(() => {});
				},
			});
			const last = session.messages.findLast((message) => message.role === "assistant");
			if (current.cancelled || last?.stopReason === "aborted") return { stopReason: "cancelled" };
			if (last?.stopReason === "error") throw new RequestError("The model request failed.", -32603);
			return { stopReason: last?.stopReason === "length" ? "max_tokens" : "end_turn" };
		} catch (error) {
			if (current.cancelled) return { stopReason: "cancelled" };
			throw error;
		} finally {
			stop();
			turn = undefined;
		}
	}

	async function dispatch(method, params) {
		if (method === "initialize") {
			if (initialized || !Number.isInteger(params.protocolVersion) || params.protocolVersion < 1) {
				throw new RequestError("Codey supports ACP protocol version 1.");
			}
			initialized = true;
			isT3 = params.clientInfo?.name === "t3-code";
			const form = params.clientCapabilities?.elicitation?.form;
			formSupported = form !== null && typeof form === "object" && !Array.isArray(form);
			// The client name only selects fewer capabilities for the lifetime of this process.
			const metadataOnly = !strictBot && params.clientInfo?.name === "t3-code-provider-test";
			let prepared;
			try {
				prepared = await prepare(metadataOnly, startup.signal);
				if (hostAccess && prepared.sandbox?.accessScope !== "host") throw new Error("Managed host backend not prepared.");
			} catch (error) {
				if (!strictBot) throw error;
				console.error("Codey strict Bot ACP:", error.message);
				throw new RequestError(hostAccess ? "Could not initialize strict host Codey ACP." :
					strictWritable ? "Could not initialize strict writable Codey ACP." :
					"Could not initialize strict read-only Codey ACP.", -32603);
			}
			startup.signal.throwIfAborted();
			if (!strictBot) {
				const catalog = discoverSkills(home, "user");
				userSkills = catalog.skills;
				skippedUserSkills = new Map(catalog.skipped);
				for (const [name, reason] of skippedUserSkills) console.error(`Codey ACP: skipped $${name}. ${reason}`);
			}
			if (metadataOnly) {
				const catalog = modelCatalog(prepared.runtime.getAvailableSnapshot(), prepared.managedProviders, prepared.defaultThinkingLevel);
				discovery = setupDiscovery(catalog, prepared.model, prepared.runtime, startup.signal);
			} else {
				({ workspace, runtime, model, createSession, managedProviders, defaultThinkingLevel, runProjectSkill, sandbox } = prepared);
				open = strictBot ? strictBotAcpSessions(home, workspace, hostAccess ? 4 : strictWritable ? 2 : 1) :
					sandboxAcpSessions(home, workspace, permissionCeiling !== undefined, planEnabled);
			}
			return {
				protocolVersion: 1, agentInfo: { name: "codey", title: "Codey", version: codeyVersion },
				agentCapabilities: metadataOnly ? { loadSession: false, sessionCapabilities: { delete: {} } } : {
					loadSession: true, promptCapabilities: { image: false, audio: false, embeddedContext: false },
					...(strictBot ? { mcpCapabilities: { http: gatewayOrigin !== null, sse: false } } : {}),
					...(!hasPermissions ? {} : { _meta: {
						[permissionCapability]: { modes: permittedModes },
						...(strictBot ? { y3BotStrict: hostAccess ? {
							...strictHostCapability, workspace, runtimeMode: launchMode, workerNetwork: "deny", httpMcp: true,
						} : strictWritable ? {
							...(extendedPermissions ? strictPermissionCapability : strictWritableCapability), workspace, runtimeMode: launchMode,
						} : strictBotCapability } : {}),
					} }),
				},
				authMethods: [],
			};
		}
		if (!initialized) throw new RequestError("Initialize the ACP connection first.");
		if (discovery) return discovery(method, params);
		if (!open) throw new RequestError(hostAccess ? "No active strict host grant. Start a new Codey process." :
			"Codey could not start Seatbelt for this workspace.", -32603);
		switch (method) {
			case "session/new": {
				const servers = await checkSetup(params);
				await attach(undefined, servers);
				return { sessionId: active.id, ...config(active.session, true), ...permissionState() };
			}
			case "session/load": {
				const servers = await checkSetup(params);
				if (typeof params.sessionId !== "string" || !params.sessionId) throw new RequestError("A session ID is required.");
				await attach(params.sessionId, servers);
				replay();
				if (active.plan?.active) update(active.id, { sessionUpdate: "agent_message_chunk",
					content: textContent("Plan mode · read-only. This session was restored in Plan.") });
				return { ...config(active.session, true), ...permissionState() };
			}
			case setPermissionMode: {
				if (!hasPermissions) throw methodNotFound();
				checkedSession(params);
				if (active.plan?.active) throw new RequestError("Permission mode cannot change while Plan is active.");
				if (!extendedPermissions && params.mode === "auto") throw new RequestError("Auto is unavailable. Codey has no automatic approval reviewer in this mode.");
				if (!hostAccess && !extendedPermissions && params.mode === "full-access") throw new RequestError("Full access is unavailable in Codey ACP.");
				if (!permittedModes.includes(params.mode)) throw new RequestError("Permission mode is unknown or exceeds the launch ceiling.");
				active.permission.mode = params.mode;
				return { mode: active.permission.mode };
			}
			case "session/set_config_option": {
				const session = checkedSession(params);
				if (params.configId === "model") {
					const selected = available().find((item) => modelId(item) === params.value);
					if (!selected) throw new RequestError("Model is unavailable.");
					await session.setModel(selected);
				} else if (params.configId === "thinking" && session.getAvailableThinkingLevels().includes(params.value)) {
					session.setThinkingLevel(params.value);
				} else throw new RequestError("Configuration option or value is unavailable.");
				return config(session);
			}
			case "session/prompt": return prompt(params);
			default: throw methodNotFound();
		}
	}

	function failure(id, code, message, data) {
		write({ id, error: { code, message, ...(data === undefined ? {} : { data }) } });
	}

	function onFrame(frame) {
		let request;
		try { request = JSON.parse(decoder.decode(frame)); } catch {
			failure(null, -32700, "Invalid ACP JSON.");
			return;
		}
		const { id, method, params = {} } = request ?? {};
		const isId = id === null || typeof id === "string" || Number.isSafeInteger(id);
		if (request?.jsonrpc === "2.0" && method === undefined && isId &&
			(Object.hasOwn(request, "result") || Object.hasOwn(request, "error"))) {
			if (formRequest?.id === id) formRequest.finish(request);
			else approvalGate?.receive(request);
			return;
		}
		if (request?.jsonrpc !== "2.0" || typeof method !== "string" || (id !== undefined && !isId)) {
			failure(isId ? id : null, -32600, "Invalid ACP request.");
			return;
		}
		if (id === undefined) {
			if (method === "session/cancel" && params?.sessionId === active?.id) cancel();
			return;
		}
		if (hostAccess && method === "session/close" && !revocation && active && params?.sessionId === active.id) {
			open = undefined;
			cancel();
			revocation = (async () => {
				const [, cleanup] = await Promise.allSettled([pending, sandbox.close()]);
				const session = active;
				active = undefined;
				await retireSession(session, session.release);
				if (cleanup.status === "rejected") throw cleanup.reason;
			})().then(() => write({ id, result: {} }), () => failure(id, -32603, "Could not close strict host access."));
			return;
		}
		if (pending) {
			failure(id, -32600, "Wait for the active request or send session/cancel.");
			return;
		}
		if (!params || typeof params !== "object" || Array.isArray(params)) {
			failure(id, -32602, "Invalid ACP request parameters.");
			return;
		}
		pending = dispatch(method, params).then(
			(result) => {
				write({ id, result });
				if (method !== "session/new" && method !== "session/load") return;
				const availableCommands = listSkills().map(({ name, description }) => ({ name: `$${name}`, description }));
				if (!strictBot) availableCommands.push(reviewCommand);
				if (planEnabled) availableCommands.push({ name: "plan",
					description: "Explore in read-only Plan mode", input: { hint: "[task], execute, or cancel" } });
				if (!discovery) availableCommands.push({
					name: `$${projectSkillsCommand}`, description: strictBot ? "List allowlisted skills" : "List skills in the current Codey sandbox workspace",
				});
				update(result.sessionId ?? active.id, { sessionUpdate: "available_commands_update", availableCommands });
			},
			(error) => {
				if (closing) return;
				if (error instanceof RequestError || error instanceof BotMcpStartupError) {
					failure(id, error.code, error.message, error.data);
				} else {
					failure(id, -32603, "The Codey ACP operation failed.");
				}
			},
		).finally(() => { pending = undefined; });
	}

	const signals = ["SIGTERM", "SIGINT", "SIGHUP"];
	stdout.on("error", disconnect);
	for (const signal of signals) process.on(signal, disconnect);
	try {
		await readFrames(input, maxFrame, onFrame, () => failure(null, -32600, "ACP frame exceeded 256 KiB."));
	} catch (error) {
		if (!closing) throw error;
	} finally {
		disconnect();
		await Promise.all([pending, revocation]);
		try {
			if (active) await retireSession(active, active.release);
		} finally {
			stdout.off("error", disconnect);
			for (const signal of signals) process.off(signal, disconnect);
		}
	}
}
