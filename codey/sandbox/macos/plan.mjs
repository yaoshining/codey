// Native Auto Plan state lives in the private sandbox session, outside the workspace.
import { randomUUID } from "node:crypto";
import { askUserTool, questionAsText } from "../../extensions/ask-user.mjs";
import { displayPlanText, planHistoryLimit, planTextLimit, planTurn } from "../../extensions/plan.mjs";
import { PlanDataLimit, planTools } from "../../extensions/plan-read.mjs";

const stateType = "codey-native-auto-plan-state";
const dialogueType = "codey-native-auto-plan-dialogue";
const handoffType = "codey-plan-context";
export const nativePlanVersion = 1;

export function parseNativePlan(message) {
	const match = /^\/plan(?:\s+([\s\S]*))?$/.exec(message.trim());
	return match && (match[1] ?? "");
}

/** Read a saved Plan dialogue message for model history or client replay. */
export function planDialogueMessage(entry) {
	if (entry.type !== "custom" || entry.customType !== dialogueType) return;
	const { role, content, timestamp, waiting } = entry.data ?? {};
	if ((role !== "user" && role !== "assistant") || typeof content !== "string" ||
		content.length > planTextLimit || !Number.isFinite(timestamp)) return;
	return { role, content, timestamp, waiting };
}

export function nativePlanSession(manager, { restore = true } = {}) {
	const branch = restore ? manager.getBranch() : [];
	const index = branch.findLastIndex((entry) => entry.type === "custom" && entry.customType === stateType);
	const state = branch[index];
	let active = state?.data?.active === true;
	let history = [];
	let lastPlan, confirmation;
	let handoffId = !active && typeof state?.data?.planEntryId === "string" ? state.id : undefined;
	if (active) {
		let user;
		for (const entry of branch.slice(index + 1)) {
			const dialogue = planDialogueMessage(entry);
			if (!dialogue) continue;
			const { role, content, timestamp, waiting } = dialogue;
			if (role === "user") {
				user = { role, content, timestamp };
				lastPlan = undefined;
			} else if (role === "assistant" && user) {
				history.push(user, { role, content, timestamp });
				history = history.slice(-planHistoryLimit);
				lastPlan = waiting ? undefined : entry.id;
				user = undefined;
			}
		}
	}
	return {
		get active() { return active; },
		get history() { return history; },
		invalidate() { confirmation = undefined; },
		enter() {
			manager.appendCustomEntry(stateType, { active: true });
			active = true;
			history = [];
			lastPlan = confirmation = handoffId = undefined;
		},
		discard() {
			manager.appendCustomEntry(stateType, { active: false });
			active = false;
			history = [];
			lastPlan = confirmation = handoffId = undefined;
		},
		requestExecution(mode = "Auto") {
			if (!lastPlan) throw new Error(`Complete a Plan reply before switching to ${mode} execution.`);
			confirmation = { token: randomUUID(), expiresAt: performance.now() + 120_000 };
			return { token: confirmation.token, timeout: 120_000, message: `Switch to the original ${mode} execution mode? Send a new task after confirming.` };
		},
		confirm(token) {
			if (!active || !confirmation || token !== confirmation.token || performance.now() >= confirmation.expiresAt) {
				throw new Error("Plan confirmation is missing, stale, or belongs to another session. Use /plan execute again.");
			}
			handoffId = manager.appendCustomEntry(stateType, { active: false, planEntryId: lastPlan });
			active = false;
			history = [];
			lastPlan = confirmation = undefined;
		},
		pendingHandoff() {
			if (!handoffId) return;
			const saved = manager.getBranch();
			const index = saved.findIndex((entry) => entry.id === handoffId);
			// Pi persists this custom message alongside the accepted user message
			// before inference. Rejected prompts never consume the saved reference.
			if (saved.slice(index + 1).some((entry) =>
				entry.type === "custom_message" && entry.customType === handoffType && entry.details?.handoffId === handoffId)) {
				handoffId = undefined;
				return;
			}
			const planEntryId = saved[index]?.data?.planEntryId;
			if (typeof planEntryId !== "string") return;
			const reply = manager.getEntry(planEntryId);
			const text = reply?.data?.content;
			if (reply?.type !== "custom" || reply.customType !== dialogueType || reply.data?.role !== "assistant" ||
				reply.data.waiting || typeof text !== "string" || text.length > planTextLimit) return;
			return { id: handoffId, text };
		},
		begin(prompt) {
			const user = { role: "user", content: displayPlanText(prompt), timestamp: Date.now() };
			const id = manager.appendCustomEntry(dialogueType, user);
			lastPlan = undefined;
			return { user, entry: manager.getEntry(id) };
		},
		finish(user, { text, waiting }) {
			const answer = { role: "assistant", content: text, timestamp: Date.now() };
			const id = manager.appendCustomEntry(dialogueType, { ...answer, ...(waiting ? { waiting: true } : {}) });
			history = [...history, user, answer].slice(-planHistoryLimit);
			lastPlan = waiting ? undefined : id;
			return manager.getEntry(id);
		},
	};
}

// Attach the confirmed reference only to the first accepted execution turn.
export function registerNativePlanHandoff(pi, currentHandoff) {
	pi.on("before_agent_start", (event) => {
		const handoff = currentHandoff();
		if (event.messageType !== "user" || !handoff) return;
		return { message: {
			customType: handoffType,
			content: `The user confirmed switching to ${handoff.mode ?? "Auto"}. Here is the Plan reply for reference only. Follow the user's new request.\n\n${handoff.text}`,
			display: false,
			details: { handoffId: handoff.id },
		} };
	});
	pi.on("context", ({ messages }) => {
		const id = currentHandoff()?.id;
		return { messages: messages.filter((message) => message.role !== "custom" || message.customType !== handoffType ||
			(id !== undefined && message.details?.handoffId === id)) };
	});
}

export function runNativePlan({ sandbox, runtime, model, history, prompt, signal, ask, report }) {
	return planTurn({
		model, modelRegistry: runtime, history, prompt, signal, report, tools: [...planTools, askUserTool],
		ask: ask ?? ((question) => ({ status: "waiting", text: questionAsText(question) })),
		async inspect(tool, input, budget, signal) {
			const result = await sandbox.inspectPlan(tool, input, budget.remaining, signal);
			if (!Number.isSafeInteger(result.remaining) || result.remaining < 0 || result.remaining > budget.remaining) {
				throw new Error("Invalid Plan inspection result.");
			}
			budget.remaining = result.remaining;
			if (result.limited) throw new PlanDataLimit();
			if (typeof result.text !== "string") throw new Error("Path unavailable.");
			return result.text;
		},
	});
}
