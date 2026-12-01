// Collect a bounded diff with the Seatbelt review worker, then call the model without tools.
import { reviewSystemPrompt } from "../../extensions/review.mjs";

/** Review only the current checkout's changes. Send neither session history nor tools to the model. */
export async function streamCurrentReview({ sandbox, runtime, model, signal, onDelta }) {
	const { patches } = await sandbox.review(signal);
	signal.throwIfAborted();
	if (!patches.length) return "No changes to review.";
	if (!model) throw new Error("No models available. Configure login in ordinary Codey and restart the sandbox.");
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
	const response = runtime.stream(model, {
		systemPrompt: reviewSystemPrompt,
		messages: [{ role: "user", content: JSON.stringify(patches), timestamp: Date.now() }],
		tools: [],
	}, { maxTokens: 4096, cacheRetention: "none", signal: deadline });
	let hasText = false;
	for await (const event of response) {
		deadline.throwIfAborted();
		if (event.type === "text_delta" && onDelta(event.delta)) hasText = true;
	}
	deadline.throwIfAborted();
	const result = await response.result();
	if (result.stopReason === "error" || result.stopReason === "aborted") throw new Error("The model request failed.");
	if (!hasText) return "The model returned no review text.";
	if (result.stopReason === "length") return "The model reached its output limit.";
}
