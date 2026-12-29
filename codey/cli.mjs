// Add Codey's extension to Pi's source entry without changing Pi's launcher.
import { setOAuthPageBrand } from "../packages/ai/src/utils/oauth-page.ts";
import { setupCli } from "../packages/coding-agent/src/cli/setup.ts";
import { enableCodeyProjectConfig, VERSION } from "../packages/coding-agent/src/config.ts";
import { main } from "../packages/coding-agent/src/main.ts";
import { branding } from "./branding.mjs";
import askUser from "./extensions/ask-user.mjs";
import codexSpeed, { codexSpeedCatalog } from "./extensions/codex-speed.mjs";
import { codeyMcp } from "./extensions/mcp-ca.mjs";
import plan from "./extensions/plan.mjs";
import customProviders from "./extensions/provider-ui.mjs";
import devecoProvider, { configuredDevecoProvider } from "./extensions/deveco-provider.mjs";
import review from "./extensions/review.mjs";
import taskList from "./extensions/task-list.mjs";
import toolSearchStatus from "./extensions/tool-search-status.mjs";
import codeyTui from "./extensions/tui.mjs";
import worktree from "./extensions/worktree.mjs";
import { runWorktree } from "./worktree.mjs";

enableCodeyProjectConfig();
setOAuthPageBrand("codey");
const args = process.argv.slice(2);
// Y3 also supplies an inert RPC launch for older Codey versions that do not recognize the probe.
const passiveRpcProbe = ["--mode", "rpc", "--no-session", "--no-extensions", "--no-tools", "--no-mcp", "--no-approve", "--offline"];
if (args.length === 1 && args[0] === "--pi-version") {
	console.log(VERSION);
} else if (args.length === 1 && args[0] === "--codey-version") {
	console.log(branding.version);
} else if (args[0] === "--codex-speed-capabilities" &&
	(args.length === 1 || (args.length === passiveRpcProbe.length + 1 &&
		passiveRpcProbe.every((arg, index) => arg === args[index + 1])))) {
	console.log(JSON.stringify(await codexSpeedCatalog()));
} else if (args[0] === "--custom-provider-catalog") {
	if (args.length === 1 || (args.length === passiveRpcProbe.length + 1 &&
		passiveRpcProbe.every((arg, index) => arg === args[index + 1]))) {
		const { customProviderCatalog } = await import("./extensions/provider-catalog.mjs");
		console.log(JSON.stringify(await customProviderCatalog()));
	} else {
		console.error("Usage: codey --custom-provider-catalog");
		process.exitCode = 2;
	}
} else if (args[0] === "--codey-worktree-trust-capabilities" &&
	args.length === passiveRpcProbe.length + 1 &&
	passiveRpcProbe.every((arg, index) => arg === args[index + 1])) {
	const { worktreeTrustCapability } = await import("./worktree-trust.mjs");
	console.log(JSON.stringify(worktreeTrustCapability));
} else if (args[0] === "--codey-worktree-trust" && args.length >= 4) {
	const { prepareWorktreeTrust } = await import("./worktree-trust.mjs");
	const prepared = await prepareWorktreeTrust(args[1], args.slice(2));
	await launch(prepared.args, prepared.factory);
} else if (args[0] === "worktree") {
	await runWorktree(args.slice(1), () => launch([]));
} else {
	await launch(args);
}

// Like /quit, the terminal alias is available even without the Codey appearance or other extensions.
function exitAlias(pi) {
	pi.on("session_start", (_event, ctx) => {
		if (ctx.mode !== "tui" || pi.getCommands().some(({ name, source }) => source === "extension" && name === "exit")) return;
		pi.registerCommand("exit", {
			description: "退出 Codey（同 /quit）",
			handler: async (args, ctx) => {
				if (args.trim()) return ctx.ui.notify("Usage: /exit", "warning");
				if (!ctx.isIdle()) {
					ctx.abort();
					await ctx.waitForIdle();
				}
				ctx.shutdown();
			},
		});
	});
}

async function launch(args, projectTrustFactory) {
	setupCli();
	await main(args, {
		branding,
		authProviders: () => {
			if (!args.some((arg) => {
				const ref = arg.replace(/^--(?:provider|model)=/, "").split("/", 1)[0].trim().toLowerCase();
				return ref === "deveco" || ref === "huawei deveco";
			})) return [];
			const provider = configuredDevecoProvider();
			return provider ? [provider] : [];
		},
		extensionFactories: [
			{ name: "codey-exit", factory: exitAlias, hidden: true },
			...(projectTrustFactory ? [{ name: "codey-worktree-trust", factory: projectTrustFactory, hidden: true }] : []),
			{ name: "codey-ask-user", factory: askUser, builtin: true },
			{ name: "codey-codex-speed", factory: codexSpeed, builtin: true },
			{ name: "codey-plan", factory: plan, builtin: true },
			{ name: "mcp", factory: codeyMcp, builtin: true, replaceable: true },
			{ name: "codey-provider", factory: customProviders, builtin: true, replaceable: true },
			{ name: "codey-deveco-provider", factory: devecoProvider, builtin: true },
			{ name: "codey-review", factory: review, builtin: true, replaceable: true },
			{ name: "codey-task-list", factory: taskList, builtin: true },
			{ name: "codey-tool-search-status", factory: toolSearchStatus, builtin: true },
			{ name: "codey-worktree", factory: worktree, builtin: true, replaceable: true },
			{ name: "codey-tui", factory: codeyTui, builtin: true, replaceable: true },
		],
	});
}
