// Share the scope and target choices between the ordinary and sandbox terminals.
import { stripVTControlCharacters } from "node:util";
import { validateReviewCommitSha } from "./review-target.mjs";

export const interactiveReviewOption = "--interactive";
export const reviewTargetLimit = 20;
export const recentReviewCommits = [
	"log", `--max-count=${reviewTargetLimit}`, "--no-merges", "--no-show-signature", "--no-color", "--no-decorate", "--format=%H%x09%s", "HEAD", "--",
];

const scopes = ["Current changes", "Compare with a local branch", "Review one local commit"];

export function isReviewBranchLabel(value) {
	return typeof value === "string" && value.length <= 255 && /^[^\s\p{Cc}\p{Cf}]+$/u.test(value) &&
		!value.startsWith("-") && !value.startsWith("refs/");
}

export function reviewCommitChoices(output) {
	return output.split(/\r?\n/).slice(0, reviewTargetLimit).flatMap((line) => {
		const match = /^([a-f0-9]{40})\t(.*)$/u.exec(line);
		if (!match) return [];
		const [, value, subject] = match;
		const safeSubject = stripVTControlCharacters(subject).replace(/[\p{Cc}\p{Cf}]/gu, "").trim();
		const shortSubject = Array.from(safeSubject).slice(0, 64).join("");
		return [{ value, label: `${value.slice(0, 12)}${shortSubject ? ` · ${shortSubject}` : ""}` }];
	});
}

export async function chooseReviewScope({ select, selectScope = select, input, targets }, signal) {
	const scope = await selectScope("Review scope", scopes);
	signal.throwIfAborted();
	if (!scope) return;
	if (scope === scopes[0]) return {};
	const kind = scope === scopes[1] ? "branch" : "commit";
	const manual = kind === "branch" ? "Enter a branch name" : "Enter a full commit SHA";
	const title = kind === "branch" ? "Local branches" : "Recent non-merge commits from HEAD";
	let choices;
	try {
		choices = await targets(kind, signal);
	} catch {
		// Unborn HEAD or unavailable metadata need not prevent manual selection.
		choices = [];
	}
	signal.throwIfAborted();
	const labels = [manual, ...choices.map(({ label }) => label)];
	const selection = await select(choices.length ? title : `${title} (list unavailable)`, labels);
	signal.throwIfAborted();
	if (!selection) return;
	const raw = selection === manual
		? await input(manual)
		: choices[labels.indexOf(selection) - 1]?.value;
	signal.throwIfAborted();
	const value = raw?.trim();
	if (!value) return;
	if (kind === "commit") {
		validateReviewCommitSha(value);
		return { commit: value.toLowerCase() };
	}
	if (!isReviewBranchLabel(value)) throw new Error("Enter a local Git branch name.");
	return { base: value, localOnly: true };
}
