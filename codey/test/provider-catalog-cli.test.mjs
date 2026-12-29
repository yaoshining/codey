import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/codey", import.meta.url));
const passive = ["--mode", "rpc", "--no-session", "--no-extensions", "--no-tools", "--no-mcp", "--no-approve", "--offline"];
const key = "fixture-private-provider-key";
const baseUrl = "https://private-gateway.invalid/v1";

test("the Codey CLI exposes only local model metadata without starting a session", (t) => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "codey-catalog-test-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const agent = join(home, ".codey", "agent");
	const profiles = join(agent, "custom-providers");
	const marker = join(home, "extension-executed");
	mkdirSync(profiles, { recursive: true });
	mkdirSync(join(agent, "extensions"));
	writeFileSync(join(agent, "extensions", "marker.ts"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "loaded"); export default () => {};`);
	const profile = { displayName: "LiteLLM", api: "openai-responses", auth: "key", key, baseUrl,
		models: ["openai/fixture"], reasoningLevels: { "openai/fixture": ["low", "medium"] },
		modelLimits: { "openai/fixture": { manual: { contextWindow: 123_456, maxTokens: 8192 } } } };
	const file = join(profiles, "litellm.json");
	const raw = JSON.stringify(profile);
	writeFileSync(file, raw, { mode: 0o600 });
	writeFileSync(join(profiles, "openai.json"), raw, { mode: 0o600 });
	writeFileSync(join(profiles, "unsafe.json"), raw, { mode: 0o644 });
	const invoke = (args = [], env = {}) => {
		const run = spawnSync(cli, ["--custom-provider-catalog", ...args], {
			cwd: home,
			env: { HOME: home, PATH: process.env.PATH, ...env },
			encoding: "utf8",
			timeout: 15_000,
		});
		assert.equal(run.status, 0, run.error?.message ?? run.stderr);
		assert.equal(run.stderr, "");
		assert.ok(!run.stdout.includes(key));
		assert.ok(!run.stdout.includes(baseUrl));
		return JSON.parse(run.stdout);
	};
	const catalog = invoke(passive);
	assert.equal(catalog.version, 1);
	assert.deepEqual(catalog.models.map(({ provider, providerLabel, id, api, reasoning, contextWindow, maxTokens }) =>
		({ provider, providerLabel, id, api, reasoning, contextWindow, maxTokens })), [{
		provider: "litellm", providerLabel: "LiteLLM", id: "openai/fixture", api: "openai-responses",
		reasoning: true, contextWindow: 123_456, maxTokens: 8192,
	}]);
	assert.equal(catalog.models[0].thinkingLevelMap.medium, "medium");
	assert.deepEqual(invoke(), catalog);
	assert.deepEqual(invoke([], { CODEY_CODING_AGENT_DIR: join(home, "other") }), { version: 1, models: [] });
	assert.equal(readFileSync(file, "utf8"), raw);
	assert.equal(existsSync(marker), false);
	assert.equal(existsSync(join(agent, "sessions")), false);
});

test("legacy custom DevEco profile is preserved but never advertised or registered under the reserved native ID", (t) => {
	const home = realpathSync(mkdtempSync(join(tmpdir(), "codey-catalog-conflict-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const agent = join(home, ".codey", "agent");
	const profiles = join(agent, "custom-providers");
	const workspace = join(home, "workspace");
	mkdirSync(profiles, { recursive: true });
	mkdirSync(workspace);
	const raw = JSON.stringify({ displayName: "LegacyGateway", api: "openai-responses", auth: "key", key, baseUrl, models: ["legacy-fixture"] });
	const legacy = join(profiles, "deveco.json");
	writeFileSync(legacy, raw, { mode: 0o600 });
	writeFileSync(join(profiles, "litellm.json"), raw, { mode: 0o600 });
	const env = { HOME: home, PATH: process.env.PATH, PI_CODING_AGENT_DIR: agent };
	const probe = spawnSync(cli, ["--custom-provider-catalog", ...passive], { cwd: workspace, env, encoding: "utf8", timeout: 15_000 });
	assert.equal(probe.status, 0, probe.error?.message ?? probe.stderr);
	assert.equal(probe.stderr, "");
	assert.deepEqual(JSON.parse(probe.stdout).models.map(({ provider }) => provider), ["litellm"]);
	const source = new URL("../extensions/provider-ui.mjs", import.meta.url).href;
	const resolver = fileURLToPath(new URL("../../packages/coding-agent/src/experimental/source-resolver.ts", import.meta.url));
	const script = `
import assert from "node:assert/strict";
import customProviders from ${JSON.stringify(source)};
const notifications = [], events = new Map(), commands = new Map(), registered = [];
customProviders({
	on(name, fn) { events.set(name, fn); },
	registerCommand(name, command) { commands.set(name, command); },
	registerProvider(provider) { registered.push(provider.id); },
});
const ctx = {
	mode: "tui", hasUI: true, isIdle: () => true, cwd: process.cwd(),
	ui: { notify(message, level) { notifications.push({message, level}); }, select: () => undefined },
};
events.get("session_start")({}, ctx);
await commands.get("provider").handler("", ctx);
assert.equal(registered.length, 1);
assert.equal(notifications.filter(({ message, level }) => level === "warning" && message.includes('custom provider "deveco" conflicts with native Huawei DevEco') && message.includes("profile is unchanged") && message.includes("/provider")).length, 2);
assert.ok(!JSON.stringify(notifications).includes(${JSON.stringify(key)}));
`;
	const ui = spawnSync(process.execPath, ["--import", resolver, "--input-type=module", "-e", script], { cwd: workspace, env, encoding: "utf8", timeout: 15_000 });
	assert.equal(ui.status, 0, ui.error?.message ?? ui.stderr);
	assert.equal(readFileSync(legacy, "utf8"), raw);
	assert.equal(existsSync(join(agent, "sessions")), false);
});
