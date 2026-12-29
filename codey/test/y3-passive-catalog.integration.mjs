// Run with Bun and a real Y3 source checkout (with its dependencies installed).
// Uses Y3's own decoder, not a second hand-maintained copy of its wire schema.
// Usage: bun codey/test/y3-passive-catalog.integration.mjs <Y3 provider-pi dir> <Codey binary> [required provider IDs...]
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const [providerDir, codey, ...requiredProviders] = process.argv.slice(2);
assert.ok(providerDir && codey, "Expected the Y3 provider-pi directory and Codey executable.");
const root = resolve(providerDir);
const args = ["--custom-provider-catalog", "--mode", "rpc", "--no-session", "--no-extensions", "--no-tools", "--no-mcp", "--no-approve", "--offline"];
const child = spawnSync(resolve(codey), args, { encoding: "utf8", timeout: 30_000 });
assert.ifError(child.error);
assert.equal(child.status, 0, "Codey's passive catalog command failed.");
// Bun resolves these static imports from the actual Y3 provider-pi workspace.
// The provider's sanitized JSON is the only data sent to the decoder process.
const script = `
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as Schema from "effect/Schema";
import { PositiveInt } from "@t3tools/contracts";
const source = readFileSync("src/server/status.ts", "utf8");
const begin = source.indexOf("const catalogText =");
const end = source.indexOf("interface PiDiscovery", begin);
assert.ok(begin >= 0 && end > begin, "Y3's catalog decoder declaration changed; update this integration boundary.");
const block = source.slice(begin, end).replace("(maxLength: number)", "(maxLength)");
assert.ok(block.includes("const decodeCodeyCustomCatalog ="));
const decode = new Function("Schema", "PositiveInt", block + "\\nreturn decodeCodeyCustomCatalog;")(Schema, PositiveInt);
const decoded = decode(await Bun.stdin.text());
assert.equal(decoded._tag, "Some", "The actual Y3 v1 decoder rejected Codey's passive model inventory.");
const counts = new Map();
for (const model of decoded.value.models) counts.set(model.provider, (counts.get(model.provider) ?? 0) + 1);
for (const provider of ${JSON.stringify(requiredProviders)}) assert.ok(counts.has(provider), "Missing required provider: " + provider);
for (const [provider, count] of counts) console.log(provider + ": " + count);
console.log("Y3 strict v1 decoder accepted " + decoded.value.models.length + " model entries.");
`;
const decoder = spawnSync(process.execPath, ["-e", script], { cwd: root, input: child.stdout, encoding: "utf8", timeout: 30_000 });
assert.ifError(decoder.error);
assert.equal(decoder.status, 0, "Actual Y3 decoder acceptance failed.");
console.log(decoder.stdout.trim());
