import assert from "node:assert/strict";
import { test } from "node:test";
import { compareVersions, manifestFromRelease, readLatest, syncWebsite } from "../sync-website-version.mjs";

const platforms = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"];
const makeRelease = (version) => ({
  tag_name: `codey-v${version}`, draft: false, prerelease: false, published_at: "2026-12-27T17:24:22Z",
  assets: [...platforms.map((p) => `codey-${version}-${p}.tar.gz`), "install-release.sh", "Install-Codey.ps1", "SHA256SUMS"]
    .map((name) => ({ name, state: "uploaded", size: 1 })),
});
const file = (content) => ({ type: "file", encoding: "base64", content: Buffer.from(content).toString("base64"), sha: "a".repeat(40) });
const manifest = (version) => ({ version, piVersion: "1.12.0", tag: `codey-v${version}`, publishedAt: "2026-12-27T17:24:22Z" });
const source = (version) => async (path) => {
  if (path.endsWith("/releases/latest")) return makeRelease(version);
  assert.ok(path.endsWith(`?ref=codey-v${version}`));
  if (path.includes("version.mjs")) return file(`export const codeyVersion = "${version}";\n`);
  if (path.includes("package.json")) return file('{"version":"1.12.0"}');
  if (path.includes("CHANGELOG.md")) return file(`## ${version}\nA release.\n`);
  throw new Error(path);
};
test("only matching stable complete releases are accepted", () => {
  const release = makeRelease("0.1.1");
  assert.deepEqual(manifestFromRelease(release, "0.1.1", "1.12.0"), manifest("0.1.1"));
  assert.throws(() => manifestFromRelease({ ...release, draft: true }, "0.1.1", "1.12.0"));
  assert.throws(() => manifestFromRelease({ ...release, prerelease: true }, "0.1.1", "1.12.0"));
  assert.throws(() => manifestFromRelease({ ...release, assets: release.assets.slice(0, -1) }, "0.1.1", "1.12.0"));
  assert.throws(() => manifestFromRelease(release, "0.1.0", "1.12.0"));
  assert.equal(compareVersions("0.10.0", "0.9.99"), 1);
  assert.throws(() => compareVersions("0.01.0", "0.1.1"));
});
test("reads pinned version, Pi package and matching changelog, never executable source", async () => {
  assert.deepEqual(await readLatest(source("0.1.1")), manifest("0.1.1"));
  await assert.rejects(readLatest(async (path) => path.includes("CHANGELOG") ? file("## 0.1.0") : source("0.1.1")(path)), /changelog/);
});
test("updates only target version.json on main using existing blob SHA", async () => {
  const writes = [];
  const website = async (path, options) => {
    if (!options) return file(JSON.stringify(manifest("0.1.0")));
    writes.push({ path, ...options });
  };
  const result = await syncWebsite(source("0.1.1"), website);
  assert.deepEqual(result, { manifest: manifest("0.1.1"), changed: true });
  assert.equal(writes.length, 1);
  assert.equal(writes[0].path, "/repos/yaoshining/codey-website/contents/public/version.json");
  assert.equal(writes[0].body.branch, "main");
  assert.equal(writes[0].body.sha, "a".repeat(40));
  assert.deepEqual(JSON.parse(Buffer.from(writes[0].body.content, "base64")), manifest("0.1.1"));
});
test("unchanged manifest does not create a commit; older release never overwrites", async () => {
  const website = async (path, options) => {
    assert.equal(options, undefined);
    return file(JSON.stringify(manifest("0.1.1")));
  };
  assert.equal((await syncWebsite(source("0.1.1"), website)).changed, false);
  await assert.rejects(syncWebsite(source("0.1.0"), website), /regress/);
});
test("conflict retries re-read latest and do not overwrite a newer release", async () => {
  let current = "0.1.0";
  let latest = "0.1.1";
  let writes = 0;
  const site = async (path, options) => {
    if (!options) return file(JSON.stringify(manifest(current)));
    writes++;
    current = latest = "0.1.2";
    throw Object.assign(new Error("conflict"), { status: 409 });
  };
  const result = await syncWebsite((path) => source(latest)(path), site);
  assert.equal(writes, 1);
  assert.equal(result.changed, false);
  assert.equal(result.manifest.version, "0.1.2");
});
