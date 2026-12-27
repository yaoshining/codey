// Build and verify an installable Codey runtime payload from a reviewed checkout.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { codeyVersion } from "./version.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const platform = `${process.platform}-${process.arch}`;
const platforms = ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "win32-x64"];
const marker = ".codey-release.json";
const reaperPath = "codey/sandbox/macos/reap-worker.release";
// Avoid GNU tar interpreting Windows drive-letter archive paths as remote hosts.
const tar = process.platform === "win32" ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
const within = (base, path) => {
  const rel = relative(base, path);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
};
const run = (bin, args, cwd) => execFileSync(bin, args, { cwd, stdio: "inherit" });
function validateVersion(version) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error("Expected a stable Codey SemVer version.");
}
function safePath(base, name) {
  if (typeof name !== "string" || !name || name.includes("\\") || name.split("/").some(part => !part || part === "." || part === "..")) throw new Error("Invalid release link path.");
  const path = resolve(base, name);
  if (!within(base, path)) throw new Error("Release link escaped its payload.");
  return path;
}
function inspectLinks(base) {
  const links = [];
  // Windows junctions cannot be archived as relocatable links. Restore only the
  // relative, in-payload workspace/dependency directories after extraction.
  function visit(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) {
        const target = realpathSync(path);
        if (!within(base, target)) throw new Error(`Non-portable dependency link: ${relative(base, path)}`);
        if (process.platform === "win32") {
          if (!lstatSync(target).isDirectory()) throw new Error("Windows release contains a file symlink.");
          links.push({ path: relative(base, path).split(sep).join("/"), target: relative(base, target).split(sep).join("/") });
          unlinkSync(path);
        }
      } else if (stat.isDirectory()) visit(path);
    }
  }
  visit(base);
  return links;
}
function verify(base, expectedVersion, expectedRevision) {
  base = realpathSync(base);
  const data = JSON.parse(readFileSync(join(base, marker), "utf8"));
  validateVersion(data.version);
  if (data.format !== "codey-release-v1" || !/^[a-f0-9]{40}$/.test(data.revision) ||
      data.version !== expectedVersion || (expectedRevision && data.revision !== expectedRevision) || data.platform !== platform ||
      !platforms.includes(platform) || !Array.isArray(data.windowsLinks) ||
      readFileSync(join(base, ".codey-source-revision"), "utf8").trim() !== data.revision || existsSync(join(base, ".git"))) {
    throw new Error("Release metadata does not match the requested version, revision or platform.");
  }
  if (process.platform !== "win32" && data.windowsLinks.length) throw new Error("Unexpected Windows links.");
  if (process.platform === "darwin") {
    const helper = join(base, reaperPath), stat = lstatSync(helper);
    if (!stat.isFile() || stat.size <= 0 || stat.size > 1024 * 1024 || !(stat.mode & 0o100) ||
        !/^[a-f0-9]{64}$/.test(data.reaperSha256 ?? "") ||
        createHash("sha256").update(readFileSync(helper)).digest("hex") !== data.reaperSha256) throw new Error("Missing or invalid bundled macOS process cleanup helper.");
  } else if (data.reaperSha256 !== undefined || existsSync(join(base, reaperPath))) throw new Error("Unexpected macOS process cleanup helper.");
  for (const link of data.windowsLinks) {
    const path = safePath(base, link.path), target = safePath(base, link.target);
    if (!link.path.split("/").includes("node_modules") || !within(base, realpathSync(dirname(path))) ||
        !within(base, realpathSync(target)) || !lstatSync(target).isDirectory()) throw new Error("Invalid workspace dependency link.");
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat) {
      if (!stat.isSymbolicLink() || realpathSync(path) !== realpathSync(target)) throw new Error("Conflicting release link.");
    } else symlinkSync(target, path, "junction");
  }
  return data;
}
function build(out) {
  validateVersion(codeyVersion);
  if (!platforms.includes(platform)) throw new Error(`Unsupported release platform ${platform}`);
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
  if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error("Invalid source revision.");
  const temp = mkdtempSync(join(realpathSync(tmpdir()), "codey-release-"));
  const payload = join(temp, "payload"), extracted = join(temp, "relocated payload # test");
  try {
    mkdirSync(payload);
    const files = execFileSync("git", ["ls-files", "-z"], { cwd: root, maxBuffer: 16 * 1024 * 1024 }).toString().split("\0").filter(Boolean);
    for (const name of files) {
      if (process.platform === "win32" && name === "codey/bin/codey-t3") continue;
      const source = join(root, name), target = join(payload, name);
      mkdirSync(dirname(target), { recursive: true });
      cpSync(source, target, { verbatimSymlinks: true });
    }
    const npmArgs = ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline", "--fetch-retries=3"];
    if (process.platform === "win32") run(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", "npm.cmd", ...npmArgs], payload);
    else run("npm", npmArgs, payload);
    run(process.execPath, ["codey/hydrate-model-data.mjs"], payload);
    // Compile the architecture-specific cleanup helper exactly once in native CI.
    // This removes a cold Xcode compiler invocation from every strict Bot startup.
    let reaperSha256;
    if (process.platform === "darwin") {
      const helper = join(payload, reaperPath);
      execFileSync("/usr/bin/cc", ["-O2", "-Wall", "-Wextra", "-Werror",
        join(payload, "codey/sandbox/macos/reap-worker.c"), "-o", helper],
        { cwd: payload, stdio: "inherit", timeout: 60000 });
      reaperSha256 = createHash("sha256").update(readFileSync(helper)).digest("hex");
    }
    run(process.execPath, ["codey/smoke.mjs"], payload);
    const windowsLinks = inspectLinks(realpathSync(payload));
    writeFileSync(join(payload, ".codey-source-revision"), `${revision}\n`);
    writeFileSync(join(payload, marker), JSON.stringify({ format: "codey-release-v1", version: codeyVersion, revision, platform, windowsLinks, ...(reaperSha256 ? { reaperSha256 } : {}) }, null, 2) + "\n");
    mkdirSync(out, { recursive: true });
    const archive = join(out, `codey-${codeyVersion}-${platform}.tar.gz`);
    run(tar, ["-czf", archive, "-C", payload, "."], root);
    // Validate the actual shipped archive after relocation, not the build checkout.
    mkdirSync(extracted);
    run(tar, ["-xzf", archive, "-C", extracted], root);
    verify(extracted, codeyVersion, revision);
    run(process.execPath, ["codey/smoke.mjs"], extracted);
    const probeEntry = "codey/sandbox/bot-probe-entry.mjs";
    if (process.platform === "darwin") {
      // Run the real backend first. A timed-out quick capability probe returns
      // before its aborted worker has completed cleanup, so starting a second
      // preflight immediately can contend with that cleanup on slow CI hosts.
      // This mandatory check has the full backend startup/cleanup budget.
      execFileSync(process.execPath, [probeEntry, "--writable-preflight"], { cwd: extracted, stdio: "inherit", timeout: 60000 });
    }
    const probe = JSON.parse(execFileSync(process.execPath, [probeEntry], { cwd: extracted, encoding: "utf8", timeout: 30000 }));
    console.log(`Relocated Bot capability probe: ${JSON.stringify(probe)}`);
    if (probe.protocolVersion !== 1 || probe.strictWritable?.protocolVersion !== 2 || probe.strictPermissions?.protocolVersion !== 3) throw new Error("Incorrect Bot capability protocol in release artifact.");
    if (process.platform === "darwin") {
      if (probe.readOnlySandbox !== "supported") throw new Error("macOS release read-only sandbox probe did not pass.");
      if (probe.strictPermissions.status !== "supported") {
        // On a busy CI runner, compilation and startup can exceed the public
        // capability probe's 2s budget, even when the actual backend works.
        // Accept only its explicit timeout, never an unavailable/failed backend.
        if (probe.strictPermissions.reasons?.length !== 1 || probe.strictPermissions.reasons[0] !== "writable_sandbox_preflight_timeout") throw new Error("macOS release writable sandbox probe did not pass.");
        console.log("Writable capability probe timed out; the mandatory real sandbox startup check already passed.");
      }
    }
    if (process.platform !== "darwin" && (probe.readOnlySandbox !== "unavailable" || probe.strictPermissions.status !== "unavailable")) throw new Error("Unsupported platform must not advertise a sandbox.");
    console.log(`Verified ${archive} ${createHash("sha256").update(readFileSync(archive)).digest("hex")}`);
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
const [command, arg, version, revision] = process.argv.slice(2);
if (command === "build" && arg && !version) build(resolve(arg));
else if (command === "verify" && arg && version) console.log(verify(resolve(arg), version, revision).revision);
else throw new Error("Usage: node codey/release-bundle.mjs build <output-dir> | verify <payload-dir> <version> [revision]");
