// Codey Windows installer managed bootstrap.
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";

const { checkout } = JSON.parse(readFileSync(new URL("./.codey-current.json", import.meta.url), "utf8"));
if (typeof checkout !== "string" || !isAbsolute(checkout) || !/[\\/](?:release-)?[0-9a-f]{40}$/.test(checkout)) {
	throw new Error("Invalid Codey installation pointer. Rerun the Windows installer.");
}
await import(pathToFileURL(join(checkout, "codey", "windows.mjs")).href);
