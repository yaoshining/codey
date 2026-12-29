import { probeBotCapabilities, runWritablePreflight } from "./bot-capabilities.mjs";

import { runHostManagedPreflight } from "./macos/host-managed.mjs";

const option = process.argv[2];
if (option === "--writable-preflight" || option === "--host-managed-preflight") {
	const controller = new AbortController();
	// Abort kills the active Seatbelt worker before waiting for its reaper.
	const cancel = () => controller.abort();
	process.on("SIGTERM", cancel);
	try {
		await (option === "--writable-preflight" ? runWritablePreflight : runHostManagedPreflight)(controller.signal);
	}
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
