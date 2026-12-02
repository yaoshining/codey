// Route a single terminal input without exposing the regular sandbox tools to Plan.
import { planTextLimit } from "../../extensions/plan.mjs";
import { runNativePlan } from "./plan.mjs";

export async function runTerminalPlan({ action, text, plan, sandbox, runtime, model, input, signal, ask }) {
	if (action === "cancel") {
		plan.discard();
		console.log("Plan discarded. Returned to sandbox execution mode.");
		return;
	}
	if (action === "execute") {
		if (!plan.active) throw new Error("Plan mode is inactive.");
		const { token, timeout, message } = plan.requestExecution("sandbox");
		const wait = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
		const confirmation = `confirm ${token.slice(0, 8)}`;
		try {
			console.log(message);
			const reply = await input.question(`Type ${confirmation} to leave Plan, or press Enter to stay: `, { signal: wait });
			if (!wait.aborted && reply === confirmation) {
				plan.confirm(token);
				console.log("Returned to sandbox execution mode. Send a new message to continue.");
				return;
			}
		} catch (error) {
			if (!wait.aborted) throw error;
		} finally {
			plan.invalidate();
		}
		console.log("Plan confirmation canceled. Plan remains read-only.");
		return;
	}
	if (!plan.active) {
		plan.enter();
		console.log("Plan mode · read-only. Describe the task or ask a question.");
	}
	const prompt = action ?? text;
	if (!prompt) return;
	if (action === null && /^[\/!@]/.test(prompt)) {
		console.log("This command is unavailable in Plan mode. Use /plan execute or /plan cancel to leave Plan.");
		return;
	}
	if (prompt.length > planTextLimit) throw new Error("Invalid or oversized Plan prompt.");
	if (!model) throw new Error("Select a configured model before planning.");

	const { user } = plan.begin(prompt);
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
	console.log("Exploring the workspace (read-only)…");
	try {
		const result = await runNativePlan({
			sandbox, runtime, model, history: plan.history, prompt, signal: deadline,
			ask, report: (notice) => console.log(notice),
		});
		deadline.throwIfAborted();
		if (result) {
			plan.finish(user, result);
			console.log(result.text);
		}
	} catch {
		console.log(signal.aborted ? "Plan turn canceled. Plan remains read-only."
			: deadline.aborted ? "The Plan turn timed out." : "The Plan turn could not be completed.");
	}
}
