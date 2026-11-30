import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { bridgeOAuthStore } from "../extensions/mcp-bridge-oauth-store.mjs";
import { providerStore } from "../extensions/provider-store.mjs";

test("Windows profiles and OAuth grants retain privacy and can be updated", {
	skip: process.platform !== "win32", timeout: 120_000,
}, async (t) => {
	// Inherit the user's DACL, not any machine-wide temporary-directory ACL.
	const home = realpathSync.native(mkdtempSync(join(homedir(), "codey-win-fixture-")));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	// Hosted runners can inherit extra machine/group grants. Set a known private
	// DACL on the synthetic home, never on the real profile.
	const user = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
		"[Security.Principal.WindowsIdentity]::GetCurrent().User.Value"], { encoding: "utf8" }).trim();
	assert.match(user, /^S-1-(?:\d+-)*\d+$/);
	execFileSync("icacls.exe", [home, "/inheritance:r", "/grant:r", `*${user}:(OI)(CI)F`,
		"*S-1-5-18:(OI)(CI)F", "*S-1-5-32-544:(OI)(CI)F"]);
	const store = providerStore(home);
	const profile = {
		id: "fixture", displayName: "Fixture", baseUrl: "https://fixture.invalid/v1",
		api: "openai-responses", auth: "key", key: "fixture-key", models: ["openai/fixture"],
	};
	store.save(profile);
	const first = store.list();
	assert.deepEqual(first.errors, []);
	assert.equal(first.entries[0].profile.key, profile.key);
	store.renameDisplayName("fixture", first.entries[0].revision, "Revised");
	assert.equal(store.list().entries[0].profile.displayName, "Revised");

	const cli = fileURLToPath(new URL("../windows.mjs", import.meta.url));
	const catalog = spawnSync(process.execPath, [cli, "--custom-provider-catalog", "--mode", "rpc", "--no-session",
		"--no-extensions", "--no-tools", "--no-mcp", "--no-approve", "--offline"], {
		cwd: home, env: { ...process.env, USERPROFILE: home, HOME: home, PI_OFFLINE: "1" },
		encoding: "utf8", timeout: 30_000,
	});
	assert.equal(catalog.status, 0, catalog.error?.message ?? catalog.stderr);
	assert.doesNotMatch(catalog.stdout, /fixture-key|fixture\.invalid/);
	assert.equal(JSON.parse(catalog.stdout).models[0].id, "openai/fixture");

	const grantDir = join(home, ".codey", "agent", "mcp-direct");
	mkdirSync(grantDir);
	const grantPath = join(grantDir, ".oauth-test.json");
	const grant = bridgeOAuthStore(grantPath);
	await grant.locked(() => grant.save({ tokens: { access_token: "fixture-one" } }));
	await grant.locked(() => grant.save({ tokens: { access_token: "fixture-two" } }));
	assert.equal(grant.load().tokens.access_token, "fixture-two");

	const profilePath = join(home, ".codey", "agent", "custom-providers", "fixture.json");
	execFileSync("icacls.exe", [profilePath, "/grant", "*S-1-1-0:(R)"]);
	assert.equal(store.list().entries.length, 0);
	assert.equal(store.list().errors.length, 1);
	execFileSync("icacls.exe", [grantPath, "/grant", "*S-1-1-0:(R)"]);
	assert.throws(() => grant.load(), /Invalid private/);
});
