// Catalog policy and request hooks for ChatGPT OAuth only. No account entitlement is inferred.
export const codexSpeedVersion = 1;
export const codexSpeedCommand = "codey-service-tier";
const provider = "openai-codex";
const api = "openai-codex-responses";
const endpoint = "https://chatgpt.com/backend-api";
const names = { priority: "Fast", ultrafast: "Ultrafast" };
export const speedNames = { default: "Standard", ...names };
const fast = ["priority"];
const both = ["priority", "ultrafast"];

// Exact built-in model IDs from the official Codex speed guide. Installed availability is intersected separately.
const knownModels = {
	"gpt-6.3-astra": fast,
	"gpt-6.2-astra": both, "gpt-6.2-sol": both, "gpt-6.1-sol": both, "gpt-6-astra": both,
	"gpt-6.1-terra": fast, "gpt-6-sol": fast, "gpt-6-luna": fast,
};

export function codexSpeedTiers(model, usingOAuth) {
	if (!usingOAuth || model?.provider !== provider || model.api !== api || model.baseUrl !== endpoint) return [];
	return Object.hasOwn(knownModels, model.id) ? knownModels[model.id] : [];
}

export const codexSpeedUnavailable = "Codey speed requires a supported OpenAI Codex model and ChatGPT sign-in. Select Standard or check your login.";

export async function codexSpeedCatalog() {
	const { ReadOnlyAuthStorage } = await import("../../packages/coding-agent/src/core/auth-storage.ts");
	const credentials = await new ReadOnlyAuthStorage().list();
	return {
		version: codexSpeedVersion,
		auth: "chatgpt-oauth",
		eligibility: "unverified",
		models: credentials.some((item) => item.providerId === provider && item.type === "oauth") ? knownModels : {},
	};
}

export function createCodexSpeed({ notify } = {}) {
	let selected, pending, httpStatus, lastNotice, refresh;
	const setSelection = (next) => {
		const changed = selected?.tier !== next?.tier;
		selected = next;
		pending = undefined;
		httpStatus = undefined;
		lastNotice = undefined;
		if (changed) refresh?.();
	};
	const reset = () => setSelection(undefined);
	const report = (ctx, message, level) => {
		if (message === lastNotice) return;
		lastNotice = message;
		if (notify) notify(message, level);
		else ctx.ui.notify(message, level);
	};
	const choose = (tier, model, usingOAuth) => {
		if (tier === "default") return reset();
		if (!codexSpeedTiers(model, usingOAuth).includes(tier)) {
			reset();
			throw new Error(codexSpeedUnavailable);
		}
		setSelection({ id: model.id, tier });
	};
	function activate(pi, cli = false) {
		if (cli) pi.registerCommand(codexSpeedCommand, {
			description: "Request a ChatGPT speed for the next turn (default, priority or ultrafast)",
			handler: async (args, ctx) => {
				if (!ctx.isIdle()) throw new Error("Wait for the current turn before selecting a speed.");
				try {
					choose(args.trim() || "default", ctx.model, ctx.model && ctx.modelRegistry.isUsingOAuth(ctx.model));
				} catch {
					// Pi marks extension commands handled even on failure. Block the next turn visibly.
					setSelection({ invalid: true });
					if (ctx.mode === "tui") ctx.ui.notify(codexSpeedUnavailable, "warning");
				}
			},
		});
		pi.on("model_select", reset);
		pi.on("input", (_event, ctx) => {
			if (selected?.invalid) {
				reset();
				report(ctx, codexSpeedUnavailable, "warning");
				return { action: "handled" };
			}
		});
		pi.on("before_provider_request", (event, ctx) => {
			if (!selected || selected.invalid) return;
			const model = ctx.model;
			const request = event.payload;
			if (!codexSpeedTiers(model, model && ctx.modelRegistry.isUsingOAuth(model)).includes(selected.tier) ||
				model.id !== selected.id || !request || typeof request !== "object" || request.model !== selected.id) {
				report(ctx, codexSpeedUnavailable, "warning");
				ctx.abort();
				return;
			}
			pending = selected;
			httpStatus = undefined;
			return { ...request, service_tier: selected.tier };
		});
		pi.on("after_provider_response", ({ status }) => {
			if (pending) httpStatus = status;
		});
		pi.on("provider_stream_event", ({ provider: from, api: protocol, model, data }, ctx) => {
			if (from !== provider || protocol !== api || model !== pending?.id) return;
			const tier = pending.tier;
			if (data?.type === "error" || data?.type === "response.failed") {
				pending = undefined;
				report(ctx, `ChatGPT rejected the request with ${names[tier]} selected.`, "warning");
			} else if (["response.completed", "response.done", "response.incomplete"].includes(data?.type)) {
				pending = undefined;
				const actual = data.response?.service_tier;
				if (actual === tier) report(ctx, `ChatGPT confirmed ${names[tier]} for this response.`, "info");
				else if (actual === "default" || actual === "standard" || Object.hasOwn(names, actual)) {
					report(ctx, `Requested ${names[tier]}; ChatGPT reported ${names[actual] ?? "Standard"}.`, "warning");
				} else {
					report(ctx, `Requested ${names[tier]}; ChatGPT did not confirm the speed used.`, "warning");
				}
			}
		});
		pi.on("agent_end", (_event, ctx) => {
			if (pending) {
				const name = names[pending.tier];
				report(ctx, httpStatus >= 400
					? `ChatGPT returned HTTP ${httpStatus} with ${name} selected; speed was not confirmed.`
					: `Requested ${name}; ChatGPT did not confirm the speed used.`, "warning");
			}
			reset();
		});
	}
	return {
		activate, choose, reset,
		// The terminal command does not produce a message to trigger a redraw.
		onChange(listener) {
			refresh = listener;
			return () => { refresh = undefined; };
		},
		get tier() { return selected?.tier; },
	};
}

// The terminal picker and /codey-service-tier must use the same one-turn selection.
const terminalSpeeds = new WeakMap();

export function terminalSpeed(ctx) {
	return terminalSpeeds.get(ctx.ui);
}

export default function codexSpeed(pi) {
	const speed = createCodexSpeed();
	speed.activate(pi, true);
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode === "tui") terminalSpeeds.set(ctx.ui, speed);
	});
}
