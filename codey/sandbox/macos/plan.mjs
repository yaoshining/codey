// Native Auto Plan state lives in the private sandbox session, outside the workspace.
import { randomUUID } from "node:crypto";
import { askUserTool, questionAsText } from "../../extensions/ask-user.mjs";
import { displayPlanText, planHistoryLimit, planTextLimit, planTurn } from "../../extensions/plan.mjs";
import { PlanDataLimit, planTools } from "../../extensions/plan-read.mjs";

const stateType = "codey-native-auto-plan-state";
const dialogueType = "codey-native-auto-plan-dialogue";
export const nativePlanVersion = 1;

export function parseNativePlan(message) {
	const match = /^\/plan(?:\s+([\s\S]*))?$/.exec(message.trim());
	return match && (match[1] ?? "");
}

export function nativePlanSession(manager) {
	const branch = manager.getBranch();
	const index = branch.findLastIndex((entry) => entry.type === "custom" && entry.customType === stateType);
	let active = branch[index]?.data?.active === true;
	let history = [];
	let lastPlan, confirmation, handoff;
	if (active) {
		let user;
		for (const entry of branch.slice(index + 1)) {
			if (entry.type !== "custom" || entry.customType !== dialogueType) continue;
			const { role, content, timestamp, waiting } = entry.data ?? {};
			if (typeof content !== "string" || content.length > planTextLimit || !Number.isFinite(timestamp)) continue;
			if (role === "user") {
				user = { role, content, timestamp };
				lastPlan = undefined;
			} else if (role === "assistant" && user) {
				history.push(user, { role, content, timestamp });
				history = history.slice(-planHistoryLimit);
				lastPlan = waiting ? undefined : content;
				user = undefined;
			}
		}
	}
	return {
		get active() { return active; },
		get lastPlan() { return lastPlan; },
		get history() { return history; },
		invalidate() { confirmation = undefined; },
		enter() {
			manager.appendCustomEntry(stateType, { active: true });
			active = true;
			history = [];
			lastPlan = confirmation = handoff = undefined;
		},
		requestExecution() {
			if (!lastPlan) throw new Error("Complete a Plan reply before switching to Auto execution.");
			confirmation = { token: randomUUID(), expiresAt: performance.now() + 120_000 };
			return { token: confirmation.token, timeout: 120_000, message: "Switch to the original Auto execution mode? Send a new task after confirming." };
		},
		confirm(token) {
			if (!active || !confirmation || token !== confirmation.token || performance.now() >= confirmation.expiresAt) {
				throw new Error("Plan confirmation is missing, stale, or belongs to another session. Use /plan execute again.");
			}
			manager.appendCustomEntry(stateType, { active: false });
			handoff = lastPlan;
			active = false;
			history = [];
			lastPlan = confirmation = undefined;
		},
		takeHandoff() {
			const text = handoff;
			handoff = undefined;
			return text;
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
			lastPlan = waiting ? undefined : text;
			return manager.getEntry(id);
		},
	};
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
