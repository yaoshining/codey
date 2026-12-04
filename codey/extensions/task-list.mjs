// Publish complete task-list snapshots without keeping mutable tool state.
import { Text } from "@earendil-works/pi-tui";

const statuses = ["pending", "in_progress", "completed"];
const maxSteps = 16;
const maxStepLength = 160;
const maxExplanationLength = 300;
const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const plainText = (value, max) =>
	typeof value === "string" && value.length <= max && !controls.test(value) && value.trim().length > 0;
const statusMark = { pending: "[ ]", in_progress: "[>]", completed: "[x]" };

export const taskListTool = {
	name: "update_plan",
	label: "Task list",
	description: "Show progress on a multi-step task. Send the complete ordered list each time, including completed steps. Set at most one step in_progress. Update the list as work advances. Use an empty list to clear it. This tool only reports progress.",
	parameters: {
		type: "object", additionalProperties: false, required: ["plan"],
		properties: {
			explanation: { type: "string", minLength: 1, maxLength: maxExplanationLength },
			plan: {
				type: "array", maxItems: maxSteps,
				items: {
					type: "object", additionalProperties: false, required: ["step", "status"],
					properties: {
						step: { type: "string", minLength: 1, maxLength: maxStepLength },
						status: { type: "string", enum: statuses },
					},
				},
			},
		},
	},
	exposure: "model-only",
	executionMode: "sequential",
	renderCall: (_args, theme) => new Text(theme.fg("toolTitle", "Task list"), 0, 0),
	renderResult(result) {
		const snapshot = result.details?.codeyTaskList;
		if (!snapshot) return new Text(result.content[0]?.text ?? "", 0, 0);
		return new Text(taskListLines(snapshot).join("\n"), 0, 0);
	},
	async execute(_id, { plan, explanation }, signal) {
		signal?.throwIfAborted();
		// Pi validates the schema. Enforce semantic constraints that also matter to host renderers.
		if (plan.filter(({ status }) => status === "in_progress").length > 1 ||
			plan.some(({ step }) => !plainText(step, maxStepLength)) ||
			(explanation !== undefined && !plainText(explanation, maxExplanationLength))) {
			return {
				content: [{ type: "text", text: "Use single-line, nonempty task text and at most one in_progress step." }],
				details: {},
				isError: true,
			};
		}
		return {
			content: [{ type: "text", text: "Task list updated." }],
			details: {
				codeyTaskList: {
					version: 1,
					plan: plan.map(({ step, status }) => ({ step: step.trim(), status })),
					...(explanation === undefined ? {} : { explanation: explanation.trim() }),
				},
			},
		};
	},
};

/** Read an accepted snapshot from the current session's top-level tool events. */
export function taskListSnapshot(event) {
	if (event.type !== "tool_execution_end" || event.toolName !== taskListTool.name ||
		event.isError || event.parentToolCallId !== undefined) return;
	const snapshot = event.result.details?.codeyTaskList;
	if (snapshot?.version === 1) return snapshot;
}

/** Format the lines of a snapshot returned by update_plan. */
export function taskListLines(snapshot) {
	const lines = snapshot.plan.length
		? snapshot.plan.map(({ step, status }) => `${statusMark[status]} ${step}`)
		: ["Task list cleared."];
	if (snapshot.explanation) lines.unshift(snapshot.explanation);
	return lines;
}

export default function taskList(pi) {
	pi.registerTool(taskListTool);
}
