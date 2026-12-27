import { probeBotCapabilities, runWritablePreflight } from "./bot-capabilities.mjs";

if (process.argv[2] === "--writable-preflight") {
	const controller = new AbortController();
	// Abort kills the active Seatbelt worker before waiting for its reaper.
	const cancel = () => controller.abort();
	process.on("SIGTERM", cancel);
	try { await runWritablePreflight(controller.signal); }
	catch (error) {
		// The quick capability probe ignores child stderr; direct preflight callers
		// (including release CI) need the actual startup failure for diagnosis.
		console.error(error instanceof Error ? error.message : String(error));
		process.exitCode = 1;
	}
	finally { process.off("SIGTERM", cancel); }
} else {
	console.log(JSON.stringify(await probeBotCapabilities()));
}
