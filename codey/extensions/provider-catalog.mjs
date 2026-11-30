// A passive catalog for desktop adapters, not an agent session or a network probe.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { getAgentDir } from "../../packages/coding-agent/src/config.ts";
import { describeProviderModels } from "./provider-protocols.mjs";
import { providerStore } from "./provider-store.mjs";

export function customProviderBuiltinIds() {
	const ids = new Set(builtinProviders().map(({ id }) => id.toLowerCase()));
	ids.add("llama.cpp");
	return ids;
}

export function customProviderCatalog() {
	const home = realpathSync(homedir());
	// Match /provider's supported storage, and never fall back to the default
	// when the caller intentionally selected a different profile.
	if (getAgentDir() !== join(home, ".codey", "agent")) return { version: 1, models: [] };
	const builtins = customProviderBuiltinIds();
	// This command never launches Pi, a workspace extension, MCP, or tools.
	// The invocation's working directory is not treated as an agent workspace.
	const { entries } = providerStore(home).list();
	const models = entries.flatMap(({ profile }) => {
		if (builtins.has(profile.id)) return [];
		return describeProviderModels(profile).models.map((model) => ({
			provider: model.provider,
			providerLabel: profile.displayName,
			api: model.api,
			id: model.id,
			name: model.name,
			reasoning: model.reasoning,
			...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
			contextWindow: model.contextWindow,
			maxTokens: model.maxTokens,
		}));
	});
	return { version: 1, models };
}
