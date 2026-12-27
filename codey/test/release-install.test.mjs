import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const script = fileURLToPath(new URL("../install-release.sh", import.meta.url));
const revision = "0123456789abcdef0123456789abcdef01234567";

test("release downloader verifies selected asset before invoking the bundled installer", { skip: process.platform === "win32" }, t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "codey-release-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, "bin"), assets = join(dir, "assets"), payload = join(dir, "payload");
  for (const path of [bin, assets, payload, join(payload, "codey")]) mkdirSync(path);
  const asset = `codey-0.1.0-${process.platform}-${process.arch}.tar.gz`;
  writeFileSync(join(payload, "codey/release-bundle.mjs"), `console.log(${JSON.stringify(revision)});`);
  writeFileSync(join(payload, "codey/install.sh"), `#!/bin/bash\nset -eu\ntest "$1" = ${revision}\ntest "$CODEY_RELEASE_VERSION" = 0.1.0\ntest -d "$CODEY_RELEASE_DIR"\nprintf 'installed' > "$TEST_MARKER"\n`);
  execFileSync("tar", ["-czf", join(assets, asset), "-C", payload, "."]);
  const sha = createHash("sha256").update(readFileSync(join(assets, asset))).digest("hex");
  writeFileSync(join(bin, "curl"), `#!/bin/bash\nset -eu\nwhile [[ $# -gt 0 ]]; do case "$1" in https://github.com/yaoshining/codey/releases/download/codey-v0.1.0/*) name="\${1##*/}";; -o) shift; out="$1";; esac; shift; done\ncp "$TEST_ASSETS/$name" "$out"\n`, { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, TEST_ASSETS: assets, TEST_MARKER: join(dir, "installed") };
  const run = version => spawnSync("bash", [script, version], { env, encoding: "utf8", timeout: 10000 });
  for (const manifest of [`${"0".repeat(64)}  ${asset}\n`, `${sha}  ${asset}\n${sha}  ${asset}\n`, `${sha}  different.tar.gz\n`]) {
    writeFileSync(join(assets, "SHA256SUMS"), manifest);
    assert.notEqual(run("0.1.0").status, 0);
  }
  writeFileSync(join(assets, "SHA256SUMS"), `${sha}  ${asset}\n`);
  assert.notEqual(run("../../other").status, 0);
  assert.throws(() => readFileSync(env.TEST_MARKER));
  const result = run("0.1.0");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(env.TEST_MARKER, "utf8"), "installed");
});
