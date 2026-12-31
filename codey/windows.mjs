// Native Windows entry: share the normal Codey runtime, not the macOS sandbox.
import { homedir } from "node:os";
import { join } from "node:path";
import { probeBotCapabilities } from "./sandbox/bot-capabilities.mjs";
import { runUpdateCli } from "./update.mjs";

const t3 = process.argv[2] === "--codey-t3-entry";
if (t3) process.argv.splice(2, 1);
const args = process.argv.slice(2);
const delimiter = args.indexOf("--");
const options = delimiter < 0 ? args : args.slice(0, delimiter);
if (args[0] === "update") {
	process.exitCode = await runUpdateCli(args.slice(1), process.argv[1]);
} else if (args.length === 2 && args[0] === "acp" && args[1] === "--probe-bot-capabilities") {
	console.log(JSON.stringify(await probeBotCapabilities()));
} else if (args[0] === "sandbox" || args[0] === "acp" ||
	options.some((arg) => /^--(?:sandbox|native-auto(?:-plan)?|strict-bot-protocol|bot-access-scope)(?:=|$)/.test(arg))) {
	console.error("This Codey mode requires the macOS sandbox. On Windows use Codey directly, or select the native Codey provider in Y3.");
	process.exitCode = 78;
} else {
	delete process.env.CODEY_ACP_ENTRY;
	process.env.PI_CODING_AGENT_DIR = process.env.CODEY_CODING_AGENT_DIR ||
		process.env.PI_CODING_AGENT_DIR || join(homedir(), ".codey", "agent");
	if (process.env.CODEY_CODING_AGENT_SESSION_DIR) {
		process.env.PI_CODING_AGENT_SESSION_DIR = process.env.CODEY_CODING_AGENT_SESSION_DIR;
	}
	if (t3 && args.length === 1 && args[0] === "--version") process.argv[2] = "--pi-version";
	await import("../packages/coding-agent/src/experimental/source-resolver.ts");
	await import("./cli.mjs");
}
