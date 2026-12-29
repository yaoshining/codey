// A passive catalog for desktop adapters, not an agent session or a network probe.
import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";
import { getAgentDir } from "../../packages/coding-agent/src/config.ts";
import { cachedDevecoModels } from "./deveco-provider.mjs";
import { hostFilePermissions } from "./host-file-permissions.mjs";
import { describeProviderModels } from "./provider-protocols.mjs";
import { providerStore } from "./provider-store.mjs";

export function customProviderBuiltinIds() {
	const ids = new Set(builtinProviders().map(({ id }) => id.toLowerCase()));
	ids.add("llama.cpp");
	ids.add("deveco");
	return ids;
}

// The default agent directory is a host-owned path, not a project workspace.
// Never instantiate the writable/locking auth or model stores in this probe.
function readPrivateJson(path) {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const stat = fstatSync(fd);
		if (!stat.isFile() || stat.size > 4 * 1024 * 1024 || !hostFilePermissions(path, stat, true)) return undefined;
		const value = JSON.parse(readFileSync(fd, "utf8").replace(/^\uFEFF/, ""));
		return value && typeof value === "object" && !Array.isArray(value) ? value : undefined;
	} finally { closeSync(fd); }
}

function modelMetadata(model, providerLabel) {
	return {
		provider: model.provider,
		providerLabel,
		api: model.api,
		id: model.id,
		name: model.name,
		reasoning: model.reasoning,
		...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
	};
}

async function devecoCatalog(home, agent) {
	try {
		for (const path of [join(home, ".codey"), agent]) {
			const stat = lstatSync(path, { throwIfNoEntry: false });
			if (!stat?.isDirectory() || !hostFilePermissions(path, stat)) return [];
		}
		const authPath = join(agent, "auth.json");
		const credential = readPrivateJson(authPath)?.deveco;
		if (!credential) return [];
		const stored = readPrivateJson(join(agent, "models-store.json"))?.deveco;
		const models = await cachedDevecoModels(credential, stored);
		if (!models.length) return [];
		// Auth might change while the cache is being read (logout or another
		// login). Fail closed if the probe did not observe one stable identity.
		const current = readPrivateJson(authPath)?.deveco;
		if (!current || current.type !== credential.type || current.devecoLoginId !== credential.devecoLoginId ||
			current.devecoBinding !== credential.devecoBinding || current.refresh !== credential.refresh ||
			current.devecoIsRealName !== credential.devecoIsRealName || current.devecoCountryCode !== credential.devecoCountryCode) return [];
		// Y3 v1 providerLabel is an identifier-style display label (no spaces).
		// The native provider and ACP may still use the full Huawei DevEco name.
		return models.map(model => modelMetadata(model, "DevEco"));
	} catch { return []; }
}

export async function customProviderCatalog() {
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
		return describeProviderModels(profile).models.map(model => modelMetadata(model, profile.displayName));
	});
	return { version: 1, models: [...models, ...await devecoCatalog(home, getAgentDir())] };
}
