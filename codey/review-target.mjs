// Parse review arguments and validate a local single-commit target.
export const emptyReviewTree = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const fullCommit = /^[a-f0-9]{40}$/i;
const commitUsage = "Use /review --commit <full 40-character Git commit SHA>. Abbreviations and revision expressions are not supported.";

export const missingReviewCommit = "The requested SHA is not a local Git commit.";
export const mergeReviewCommit = "Reviewing a merge commit is not supported. Select a non-merge commit.";

export function isCommitReviewArg(text) {
	return /^--commit(?:[\s=]|$)/.test(text);
}

export function parseReviewArgs(args, { allowCommit = false } = {}) {
	const text = args.trim();
	if (isCommitReviewArg(text)) {
		if (!allowCommit) throw new Error("Commit review is available in the Codey terminal, not in RPC.");
		const match = /^--commit[ \t]+(\S+)$/.exec(text);
		if (!match || !fullCommit.test(match[1])) throw new Error(commitUsage);
		return { commit: match[1].toLowerCase() };
	}
	if (/\s/.test(text)) throw new Error("Usage: /review [base-branch] or /review --commit <full-sha>");
	return text ? { base: text } : {};
}

// Also used by the review worker at its message boundary.
export function validateReviewCommitSha(commit) {
	if (typeof commit !== "string" || !fullCommit.test(commit)) throw new Error(commitUsage);
}

// Read the actual parent from the Git object header, including in shallow checkouts.
export function reviewCommitParent(text) {
	const end = text.indexOf("\n\n");
	const header = end < 0 ? text : text.slice(0, end);
	const parents = header.split(/\r?\n/).filter((line) => line.startsWith("parent "));
	if (parents.length > 1) throw new Error(mergeReviewCommit);
	const parent = parents[0]?.slice("parent ".length);
	if (parent !== undefined && !fullCommit.test(parent)) throw new Error("The Git commit has an invalid parent.");
	return parent;
}

export function reviewScope(base, commit) {
	if (commit) return `commit ${commit}`;
	return base ? `commits since merge base with ${base}` : "current changes";
}
