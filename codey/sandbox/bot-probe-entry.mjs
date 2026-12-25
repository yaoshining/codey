import { probeBotCapabilities, runWritablePreflight } from "./bot-capabilities.mjs";

if (process.argv[2] === "--writable-preflight") {
	const controller = new AbortController();
	// Abort kills the active Seatbelt worker before waiting for its reaper.
	const cancel = () => controller.abort();
	process.on("SIGTERM", cancel);
	try { await runWritablePreflight(controller.signal); }
	catch { process.exitCode = 1; }
	finally { process.off("SIGTERM", cancel); }
} else {
	console.log(JSON.stringify(await probeBotCapabilities()));
}
