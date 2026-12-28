// Serve an explicit subset of Pi JSONL on the isolated SDK session.
import { randomUUID } from "node:crypto";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { THINKING_LEVEL_OPTIONS } from "../../../packages/coding-agent/src/core/defaults.ts";
import { toJsonEvent } from "../../../packages/coding-agent/src/modes/json-event.ts";
import { serializeJsonLine } from "../../../packages/coding-agent/src/modes/rpc/jsonl.ts";
import { nativeAnswer, nativeQuestionDialog, questionTimeout } from "../../extensions/ask-user.mjs";
import { codexSpeedTiers, codexSpeedVersion, createCodexSpeed } from "../../extensions/codex-speed.mjs";
import { planTextLimit } from "../../extensions/plan.mjs";
import { readFrames } from "./jsonl.mjs";
import { nativePlanSession, nativePlanVersion, parseNativePlan, runNativePlan } from "./plan.mjs";
import { finalizedQuestionText } from "./questions.mjs";
import { ReviewError } from "../../review-batches.mjs";
import { mergeReviewCommit, missingReviewCommit } from "../../review-target.mjs";
import { missingReviewAncestor, missingReviewBranch, unsupportedReviewCheckout } from "./review-git.mjs";
import { appendReviewDelta, assistantTextEvents, parseSandboxReview, reviewReportEvents, reviewScope, streamReview } from "./review.mjs";
import { SandboxRpcResumeError, sandboxRpcSessions } from "./rpc-sessions.mjs";

const maxRequest = 256 * 1024;
const maxOutput = 16 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const extraFields = new Map([
	["prompt", ["message", "streamingBehavior"]], ["set_model", ["provider", "modelId"]],
	["set_thinking_level", ["level"]], ["set_codey_service_tier", ["tier"]], ["set_session_name", ["name"]],
	["switch_session", ["sessionPath"]], ["get_entries", ["since"]], ["enable_codey_question_ui", ["version"]],
	["confirm_codey_plan", ["token"]],
]);
const commands = new Set([
	...extraFields.keys(), "get_state", "get_commands", "get_available_models", "get_available_thinking_levels",
	"abort", "clear_queue", "new_session", "get_messages", "get_last_assistant_text", "get_session_stats",
]);

export const nativeAutoVersion = 1;

export async function runSandboxRpc({ workspace, home, runtime, launchPath, ephemeral, model, createSession, wireWrite, sandbox, nativeAuto }) {
	const open = sandboxRpcSessions(home, workspace, ephemeral, nativeAuto);
	const supportsReview = nativeAuto?.toolsEnabled === true;
	const supportsQuestions = nativeAuto?.toolsEnabled === true;
	const supportsPlan = Boolean(sandbox.inspectPlan);
	let session, plan, speed, unsubscribe, release, turn, mutation, pendingQuestion, closing = false;
	let questionsEnabled = false;
	const questionUI = supportsQuestions ? { present: presentQuestion, enabled: () => questionsEnabled } : undefined;

	function presentQuestion(question, signal) {
		if (!questionsEnabled || closing || !turn || turn.cancelled || pendingQuestion || signal?.aborted) {
			return { status: "cancelled" };
		}
		const deadline = AbortSignal.timeout(questionTimeout);
		const wait = signal ? AbortSignal.any([signal, deadline]) : deadline;
		return new Promise((resolve) => {
			const cancel = () => pending.finish();
			const pending = {
				id: randomUUID(), owner: turn, question, wait,
				finish(answer) {
					if (pendingQuestion !== pending) return;
					pendingQuestion = undefined;
					wait.removeEventListener("abort", cancel);
					resolve(answer ? { status: "answered", questionId: question.id, answer } : { status: "cancelled" });
				},
			};
			pendingQuestion = pending;
			wait.addEventListener("abort", cancel, { once: true });
			try {
				output({ type: "extension_ui_request", id: pending.id, method: "select",
					...nativeQuestionDialog(question), timeout: questionTimeout });
			} catch {
				cancel();
				disconnect();
			}
		});
	}

	function answerQuestion(request) {
		const pending = pendingQuestion;
		if (!pending || request.id !== pending.id || turn !== pending.owner || turn.cancelled || pending.wait.aborted) return;
		if (Object.keys(request).some((key) => !["type", "id", "value", "cancelled"].includes(key))) return;
		if (request.cancelled === true && request.value === undefined) {
			pending.finish();
		} else if (request.cancelled === undefined || request.cancelled === false) {
			let answer;
			try { answer = nativeAnswer(pending.question, request.value); } catch { /* Invalid tagged answer. */ }
			pending.finish(answer);
		}
	}

	async function replace(path, selected) {
		if (session?.sessionFile && session.sessionFile === path) return;
		const file = open(path);
		let next;
		const nextSpeed = nativeAuto && createCodexSpeed({
			notify: (message, level) => output({ type: "codey_service_tier", message, level }),
		});
		try {
			const planHandoff = file.planCapable ? () => turn?.planHandoff : undefined;
			next = (await createSession(file.manager, selected, nextSpeed, questionUI, planHandoff)).session;
		} catch (error) {
			file.release();
			throw error;
		}
		unsubscribe?.();
		session?.dispose();
		release?.();
		session = next;
		plan = file.planCapable ? nativePlanSession(next.sessionManager) : undefined;
		speed = nextSpeed;
		release = file.release;
		unsubscribe = session.subscribe((event) => {
			try {
				const question = finalizedQuestionText(event);
				if (question) {
					// Older adapters render deltas and use message_end only to close the item.
					output({ type: "message_update", usage: event.message.usage, assistantMessageEvent: {
						type: "text_delta", contentIndex: question.index, delta: question.text,
					} });
				}
				output(toJsonEvent(event));
			} catch { disconnect(); }
		});
	}
	function stopTurn() {
		plan?.invalidate();
		if (turn) {
			turn.cancelled = true;
			pendingQuestion?.finish();
			turn.reviewController?.abort();
			if (turn.planController) {
				turn.planController.abort();
				return turn.done;
			}
		}
		return session?.abort();
	}
	function disconnect() {
		if (closing) return;
		closing = true;
		process.stdin.destroy();
		void stopTurn()?.catch(() => {});
	}
	function output(value) {
		if (closing) return;
		const line = serializeJsonLine(value);
		if (process.stdout.writableLength + Buffer.byteLength(line) > maxOutput) {
			console.error("Codey macOS sandbox: RPC output exceeded the client buffer limit.");
			disconnect();
			process.stdout.destroy();
			return;
		}
		wireWrite(line);
	}
	function respond(id, command, data) {
		output({ id, type: "response", command, success: true, data });
	}
	function fail(id, command, error) {
		output({ id, type: "response", command, success: false, error });
	}

	function startReview(id, { base, commit }) {
		const reviewController = new AbortController();
		const active = { cancelled: false, reviewController };
		turn = active;
		const notify = (message, notifyType = "info") =>
			output({ type: "extension_ui_request", method: "notify", message, notifyType });
		notify(`>> Code review started: ${reviewScope(base, commit)} <<`);
		let report = "";
		let failure;
		active.done = streamReview({
			sandbox, runtime, model: selectedModel(), signal: reviewController.signal, base, commit, onProgress: notify,
			onDelta(value) {
				const previousLength = report.length;
				report = appendReviewDelta(report, value);
				return report.length > previousLength;
			},
		}).then(({ result, notice }) => {
			if (active.cancelled) return;
			if (result) {
				for (const event of reviewReportEvents(result, report)) output(event);
			}
			if (notice) notify(notice);
		}, (error) => {
			if (active.cancelled) return;
			const message = error?.message;
			const reason = error instanceof ReviewError || message?.startsWith("No models available.") ||
				[unsupportedReviewCheckout, missingReviewBranch, missingReviewAncestor, missingReviewCommit, mergeReviewCommit].includes(message)
				? message : `Could not collect or review ${base || commit ? "committed" : "current"} changes within the sandbox limits.`;
			notify(reason, "error");
			failure = reason;
		}).finally(() => {
			if (active.cancelled) notify("Code review canceled.");
			notify("<< Code review finished >>");
			turn = undefined;
			if (failure) fail(id, "prompt", failure);
			else respond(id, "prompt", { disposition: "handled" });
			output({ type: "agent_settled", aborted: active.cancelled });
		});
	}

	function notifyPlan(message, notifyType = "info") {
		output({ type: "extension_ui_request", method: "notify", message, notifyType });
	}

	function startPlan(id, prompt) {
		if (prompt.length > planTextLimit || !prompt.trim()) throw new Error("Invalid or oversized Plan prompt.");
		const model = selectedModel();
		if (!model) throw new Error("Select a configured model before planning.");
		const { user, entry } = plan.begin(prompt);
		const planController = new AbortController();
		const active = { cancelled: false, planController };
		const signal = AbortSignal.any([planController.signal, AbortSignal.timeout(120_000)]);
		turn = active;
		output({ type: "entry_appended", entry });
		notifyPlan("Exploring the workspace (read-only)…");
		let failure;
		active.done = runNativePlan({
			sandbox, runtime, model, history: plan.history, prompt, signal,
			ask: questionsEnabled ? presentQuestion : undefined, report: notifyPlan,
		}).then((result) => {
			signal.throwIfAborted();
			if (!result) return;
			output({ type: "entry_appended", entry: plan.finish(user, result) });
			for (const event of assistantTextEvents({ ...result.response, stopReason: "stop" }, result.text)) output(event);
		}).catch(() => {
			if (!active.cancelled) {
				failure = signal.aborted ? "The Plan turn timed out." : "The Plan turn could not be completed.";
				notifyPlan(failure, "error");
			}
		}).finally(() => {
			pendingQuestion?.finish();
			turn = undefined;
			if (active.cancelled) notifyPlan("Plan turn canceled. Plan remains read-only.");
			if (failure) fail(id, "prompt", failure);
			else respond(id, "prompt", { disposition: "handled" });
			output({ type: "agent_settled", aborted: active.cancelled });
		});
	}

	function planPrompt(id, action) {
		if (action === "execute") {
			if (!plan.active) throw new Error("Plan mode is inactive.");
			respond(id, "prompt", { disposition: "handled", codeyPlanConfirmation: plan.requestExecution() });
			return;
		}
		if (action === "cancel" && !plan.active) {
			respond(id, "prompt", { disposition: "handled" });
			return;
		}
		if (!plan.active || action === "cancel") {
			plan.enter();
			notifyPlan(action === "cancel" ? "Plan discarded. Plan remains read-only." : "Plan · read-only");
		}
		if (action && action !== "cancel") startPlan(id, action);
		else respond(id, "prompt", { disposition: "handled" });
	}

	function selectedModel() {
		const current = session.model;
		return current && runtime.hasConfiguredAuth(current.provider) ? current : undefined;
	}

	function dispatch(request) {
		const { type, id } = request;
		if (!commands.has(type)) throw new Error("Command is unavailable in the macOS sandbox RPC mode.");
		const fields = extraFields.get(type) ?? [];
		if (Object.keys(request).some((key) => key !== "id" && key !== "type" && !fields.includes(key))) {
			throw new Error("Unsupported RPC fields for this command.");
		}
		switch (type) {
			case "get_state":
				return {
					model: wireModel(selectedModel()), sessionId: session.sessionId, sessionFile: session.sessionFile,
					sessionName: session.sessionName, thinkingLevel: session.thinkingLevel,
					isStreaming: Boolean(turn) || session.isStreaming, isCompacting: false, autoCompactionEnabled: false,
					steeringMode: session.steeringMode, followUpMode: session.followUpMode,
					messageCount: session.messages.length, pendingMessageCount: 0,
					...(nativeAuto ? { codeyNativeAuto: { version: nativeAutoVersion, backend: "seatbelt",
						policy: "workspace-write", workspace, toolsEnabled: nativeAuto.toolsEnabled },
						codeyServiceTierVersion: codexSpeedVersion } : {}),
					...(supportsQuestions ? { codeyQuestionVersion: 1 } : {}),
					...(supportsPlan && plan ? { codeyPlanVersion: nativePlanVersion, codeyPlanActive: plan.active } : {}),
					...(supportsReview ? { codeyCurrentReviewVersion: 1, codeyBaseReviewVersion: 1, codeyCommitReviewVersion: 1 } : {}),
				};
			case "get_commands": return { commands: [
				...(supportsReview ? [{ name: "review", description: "Review current changes, a local base branch, or --commit <full-sha> in the sandbox", source: "builtin" }] : []),
				...(supportsPlan && plan ? [{ name: "plan", description: "Explore and plan read-only in native Auto", source: "builtin" }] : []),
			] };
			case "get_available_models": return { models: runtime.getAvailableSnapshot().map((model) => wireModel(model, nativeAuto && runtime.isUsingOAuth(model.provider))) };
			case "get_available_thinking_levels": return { levels: session.getAvailableThinkingLevels() };
			case "get_messages": return { messages: session.messages };
			case "get_last_assistant_text": return { text: session.getLastAssistantText() };
			case "get_session_stats": return session.getSessionStats();
			case "get_entries": {
				const manager = session.sessionManager;
				let entries = manager.getEntries();
				if (request.since !== undefined) {
					stringField(request.since, "entry ID");
					const index = entries.findIndex((entry) => entry.id === request.since);
					if (index === -1) throw new Error("Session entry not found.");
					entries = entries.slice(index + 1);
				}
				return { entries, leafId: manager.getLeafId() };
			}
			case "clear_queue": return { steering: [], followUp: [] };
			case "abort": return stopTurn();
		}
		if (turn || mutation || !session.isIdle) throw new Error("Wait for the active operation or send abort.");
		switch (type) {
			case "enable_codey_question_ui":
				if (!supportsQuestions || request.version !== 1) throw new Error("Codey structured questions version is unavailable.");
				questionsEnabled = true;
				return { version: 1 };
			case "confirm_codey_plan":
				if (!supportsPlan || !plan) throw new Error("Plan confirmation is unavailable in this RPC mode.");
				plan.confirm(stringField(request.token, "Plan confirmation token", 64));
				notifyPlan("Auto execution mode. Send a new message to continue.");
				return { active: false };
			case "prompt": {
				const message = stringField(request.message, "message", maxRequest);
				if (request.streamingBehavior !== undefined && !["steer", "followUp"].includes(request.streamingBehavior)) {
					throw new Error("Invalid streaming behavior.");
				}
				plan?.invalidate();
				const action = supportsQuestions && parseNativePlan(message);
				if (typeof action === "string") {
					if (!plan) throw new Error("Start a native Auto session with --native-auto-plan to use read-only Plan.");
					return planPrompt(id, action);
				}
				const review = !plan?.active && supportsReview && parseSandboxReview(message, { allowCommit: true });
				if (review) return startReview(id, review);
				if (/^\s*[/!@]/.test(message)) throw new Error("Slash commands, manual shell commands and attachments are unavailable in sandbox RPC.");
				if (plan?.active) {
					if (!supportsPlan) throw new Error("Reopen this active Plan with the native Auto tools enabled.");
					return startPlan(id, message);
				}
				if (!selectedModel()) throw new Error("No model available. Configure login in ordinary Codey and restart the sandbox.");
				const active = { cancelled: false, planHandoff: plan?.pendingHandoff() };
				turn = active;
				let acknowledged = false;
				active.done = session.prompt(message, {
					source: "rpc", expandPromptTemplates: false,
					preflightResult(disposition) {
						acknowledged = true;
						if (active.cancelled || closing) void stopTurn()?.catch(() => {});
						respond(id, type, { disposition });
					},
				}).catch(() => {
					if (!acknowledged) fail(id, type, "The sandbox model could not start this prompt.");
				}).finally(() => {
					pendingQuestion?.finish();
					turn = undefined;
				});
				return;
			}
			case "set_model": {
				const provider = stringField(request.provider, "provider");
				const modelId = stringField(request.modelId, "model ID");
				const selected = runtime.getAvailableSnapshot().find((item) => item.provider === provider && item.id === modelId);
				if (!selected) throw new Error("Model is not in the sandbox catalog.");
				return mutate(async () => { await session.setModel(selected); return wireModel(selected); });
			}
			case "set_codey_service_tier": {
				if (!speed) throw new Error("Codey speed is unavailable in this RPC mode.");
				const model = selectedModel();
				speed.choose(request.tier, model, model && runtime.isUsingOAuth(model.provider));
				return { requested: request.tier };
			}
			case "set_thinking_level":
				if (!THINKING_LEVEL_OPTIONS.includes(request.level)) throw new Error("Invalid thinking level.");
				if (!session.getAvailableThinkingLevels().includes(request.level)) throw new Error("Thinking level unavailable for the selected model.");
				session.setThinkingLevel(request.level);
				return;
			case "set_session_name":
				session.setSessionName(stringField(request.name, "name"));
				return;
			case "new_session":
			case "switch_session": {
				const path = type === "switch_session" ? stringField(request.sessionPath, "session path", 4096) : undefined;
				return mutate(async () => {
					await replace(path, path === undefined ? selectedModel() : undefined);
					return { cancelled: false };
				});
			}
		}
	}

	function mutate(fn) {
		const work = fn().finally(() => { mutation = undefined; });
		mutation = work;
		return work;
	}

	function onFrame(frame) {
		if (closing) return;
		let request;
		try {
			request = JSON.parse(utf8.decode(frame));
			if (!request || Array.isArray(request) || typeof request !== "object" ||
				typeof request.type !== "string" || !/^[a-z_]{1,64}$/.test(request.type) ||
				(request.id !== undefined && (typeof request.id !== "string" || request.id.length > 256))) throw new Error();
		} catch {
			fail(undefined, "parse", "Invalid RPC JSONL request.");
			return;
		}
		const { id, type } = request;
		try {
			if (type === "extension_ui_response" && questionsEnabled) {
				answerQuestion(request);
				return;
			}
			const result = dispatch(request);
			if (type === "prompt") return;
			if (result instanceof Promise) void result.then((data) => respond(id, type, data), (error) => {
				const message = error instanceof SandboxRpcResumeError ? error.message : "The sandbox RPC operation failed.";
				fail(id, type, message);
			});
			else respond(id, type, result);
		} catch (error) {
			fail(id, type, error.message);
		}
	}

	process.stdout.on("error", disconnect);
	for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, disconnect);
	try {
		await replace(launchPath, model);
		try {
			await readFrames(process.stdin, maxRequest, onFrame, () => fail(undefined, "parse", "RPC frame exceeded 256 KiB."));
		} catch (error) {
			if (!closing) throw error;
		}
	} finally {
		disconnect();
		await mutation?.catch(() => {});
		await turn?.done;
		try { await stopTurn(); } finally {
			unsubscribe?.();
			try { session?.dispose(); } finally { release?.(); }
		}
		for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.off(signal, disconnect);
	}
}

function wireModel(model, usingOAuth) {
	if (!model) return undefined;
	// Configured model headers and endpoint URLs can include host credentials.
	const { id, provider, name, api, input, reasoning, contextWindow, maxTokens, cost } = model;
	const supported = reasoning && getSupportedThinkingLevels(model);
	const thinkingLevelMap = supported && Object.fromEntries(
		THINKING_LEVEL_OPTIONS.map((level) => [level, supported.includes(level) ? level : null]),
	);
	const tiers = codexSpeedTiers(model, usingOAuth);
	return { id, provider, name, api, input, reasoning, contextWindow, maxTokens, cost,
		...(thinkingLevelMap ? { thinkingLevelMap } : {}),
		...(tiers.length ? { codeyServiceTierOptions: tiers } : {}),
	};
}

function stringField(value, field, limit = 512) {
	if (typeof value !== "string" || value.length > limit || !value.trim() || value.includes("\0")) {
		throw new Error(`Invalid RPC ${field}.`);
	}
	return value;
}
