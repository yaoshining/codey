// Synchronize the published, immutable Codey release manifest to the static website.
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import {
  assetProofFormat, githubAssets, readReleaseChecksums, releaseAssetSpecs, releaseVersion,
  stableVersion, validateWebsiteVersion, websiteAssets, websiteManifestUrl,
} from "./release-assets.mjs";

const source = "/repos/yaoshining/codey";
const target = "/repos/yaoshining/codey-website/contents/public/version.json";
const site = new URL(websiteManifestUrl).origin;

export function compareVersions(a, b) {
  if (!stableVersion.test(a) || !stableVersion.test(b)) throw new Error("Not a stable semantic version");
  const left = a.split(".").map(BigInt);
  const right = b.split(".").map(BigInt);
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return left[i] > right[i] ? 1 : -1;
  }
  return 0;
}

export async function manifestFromRelease(release, codeyVersion, piVersion, requestAssets = fetch) {
  const tag = release.tag_name;
  if (release.draft !== false || release.prerelease !== false || !codeyVersion || releaseVersion(tag) !== codeyVersion ||
      typeof piVersion !== "string" || !stableVersion.test(piVersion) ||
      typeof release.published_at !== "string" || !Number.isFinite(Date.parse(release.published_at))) {
    throw new Error("Latest release is not a verified stable Codey release");
  }
  const assets = githubAssets(release, releaseAssetSpecs(codeyVersion));
  const [sums, ...entries] = assets;
  // The publish job creates SHA256SUMS from the files it uploads. Authenticate
  // those exact bytes with GitHub's API digest and compare every published asset.
  await readReleaseChecksums(requestAssets, sums, entries, AbortSignal.timeout(30_000));
  return { version: codeyVersion, piVersion, tag, publishedAt: release.published_at,
    releaseAssets: { format: assetProofFormat, assets: assets.map(({ name, size, digest }) => ({ name, size, sha256: digest })) } };
}

// Preserve all released sections, excluding only the authoring preamble.
function parseReleaseSections(content, latest) {
  if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > 750_000) {
    throw new Error("Invalid or oversized release changelog");
  }
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const versions = [];
  const starts = [];
  let fence;
  for (let i = 0; i < lines.length; i++) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]);
    if (marker) {
      const symbol = marker[1][0];
      if (!fence) fence = { symbol, length: marker[1].length };
      else if (symbol === fence.symbol && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (fence) continue;
    const heading = /^ {0,3}##[ \t]+(.+?)\s*$/.exec(lines[i]);
    if (!heading) continue;
    const version = heading[1];
    if (!stableVersion.test(version) || (versions.length && compareVersions(versions.at(-1), version) <= 0)) {
      throw new Error("Changelog must contain unique, descending stable releases");
    }
    versions.push(version);
    starts.push(i);
  }
  if (fence || versions[0] !== latest || !versions.length) {
    throw new Error("Release tag has no matching latest changelog");
  }
  const sections = new Map();
  for (let i = 0; i < starts.length; i++) {
    let begin = starts[i] + 1;
    let end = starts[i + 1] ?? lines.length;
    // Ignore blank separator lines, not significant indentation or hard breaks.
    while (begin < end && !lines[begin].trim()) begin++;
    while (end > begin && !lines[end - 1].trim()) end--;
    if (begin === end) throw new Error("Empty release changelog entry: " + versions[i]);
    sections.set(versions[i], lines.slice(begin, end).join("\n") + "\n");
  }
  const markdown = lines.slice(starts[0]).join("\n").trimEnd() + "\n";
  return { markdown, versions, sections, latestNotes: sections.get(latest) };
}

export function releaseChangelog(content, latest) {
  const { markdown, versions } = parseReleaseSections(content, latest);
  const sha256 = createHash("sha256").update(markdown, "utf8").digest("hex");
  return { markdown, sha256, versions };
}

export function latestReleaseNotes(content, latest) {
  return parseReleaseSections(content, latest).latestNotes;
}

function decodeContent(file) {
  if (file.type !== "file" || file.encoding !== "base64" || typeof file.content !== "string") {
    throw new Error("Invalid GitHub file response");
  }
  return Buffer.from(file.content, "base64").toString("utf8");
}

function validateManifest(value) {
  validateWebsiteVersion(value);
  if (value.releaseAssets !== undefined) websiteAssets(value);
  if (value.changelog !== undefined) {
    const parsed = releaseChangelog(value.changelog?.markdown, value.version);
    const versions = value.changelog.versions;
    if (!Array.isArray(versions) || versions.length !== parsed.versions.length ||
        !parsed.versions.every((version, index) => version === versions[index]) ||
        parsed.sha256 !== value.changelog.sha256 || parsed.markdown !== value.changelog.markdown) {
      throw new Error("Website changelog integrity mismatch");
    }
  }
  return value;
}

function sameManifest(a, b) {
  return a.version === b.version && a.piVersion === b.piVersion && a.tag === b.tag &&
    a.publishedAt === b.publishedAt && a.changelog?.sha256 === b.changelog?.sha256 && sameAssetProof(a, b);
}

function sameAssetProof(a, b) {
  if (!a.releaseAssets || !b.releaseAssets) return a.releaseAssets === b.releaseAssets;
  const other = websiteAssets(b);
  return websiteAssets(a).every(({ name, size, digest }, index) =>
    name === other[index].name && size === other[index].size && digest === other[index].digest);
}

/** Read the *current* latest release, never the triggering tag or an untrusted payload. */
export async function readLatest(request, requestAssets = fetch) {
  const release = await request(`${source}/releases/latest`);
  if (!releaseVersion(release?.tag_name)) {
    throw new Error("Latest release tag is not a stable Codey tag");
  }
  const ref = encodeURIComponent(release.tag_name);
  const [versionFile, piFile, notesFile] = await Promise.all([
    request(`${source}/contents/codey/version.mjs?ref=${ref}`),
    request(`${source}/contents/packages/coding-agent/package.json?ref=${ref}`),
    request(`${source}/contents/codey/CHANGELOG.md?ref=${ref}`),
  ]);
  const version = /^export const codeyVersion = "([0-9.]+)";\s*$/.exec(decodeContent(versionFile))?.[1];
  const piVersion = JSON.parse(decodeContent(piFile)).version;
  if (!version) throw new Error("Release tag has no matching version");
  const changelog = releaseChangelog(decodeContent(notesFile), version);
  return { ...await manifestFromRelease(release, version, piVersion, requestAssets), changelog };
}

/** Update version and all release notes atomically in one manifest commit. */
export async function syncWebsite(sourceRequest, websiteRequest, requestAssets = fetch) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const manifest = await readLatest(sourceRequest, requestAssets);
    const file = await websiteRequest(`${target}?ref=main`);
    const previous = validateManifest(JSON.parse(decodeContent(file)));
    const order = compareVersions(manifest.version, previous.version);
    if (order < 0) throw new Error("Refusing to regress the website version");
    if (previous.changelog) {
      const old = parseReleaseSections(previous.changelog.markdown, previous.version).sections;
      const next = parseReleaseSections(manifest.changelog.markdown, manifest.version).sections;
      for (const [version, notes] of old) {
        if (!next.has(version)) throw new Error("Refusing to remove published changelog history");
        if (next.get(version) !== notes) throw new Error("Refusing to change notes for an immutable release: " + version);
      }
      if (order === 0 && previous.changelog.sha256 !== manifest.changelog.sha256) {
        throw new Error("Refusing to change notes for the existing immutable release");
      }
    }
    if (order === 0 && previous.releaseAssets !== undefined && !sameAssetProof(manifest, previous)) {
      throw new Error("Refusing to change asset proof for the existing immutable release");
    }
    if (sameManifest(manifest, previous)) return { manifest, changed: false };
    if (typeof file.sha !== "string" || !/^[a-f0-9]{40}$/.test(file.sha)) throw new Error("Missing website blob SHA");
    try {
      await websiteRequest(target, {
        method: "PUT",
        body: {
          message: `chore: sync Codey ${manifest.version} release`,
          branch: "main",
          content: Buffer.from(JSON.stringify(manifest, null, 2) + "\n").toString("base64"),
          sha: file.sha,
        },
      });
      return { manifest, changed: true };
    } catch (error) {
      // A concurrent website edit may change the blob. Re-read both repositories.
      if (![409, 422].includes(error.status) || attempt === 2) throw error;
    }
  }
  throw new Error("Website sync did not converge");
}

function githubRequest(token) {
  return async (path, { method = "GET", body } = {}) => {
    const response = await fetch(`https://api.github.com${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(30_000),
      redirect: "error",
    });
    if (!response.ok) throw Object.assign(new Error(`GitHub API ${method} failed: HTTP ${response.status}`), { status: response.status });
    return response.json();
  };
}

async function verifyDeployment(manifest) {
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const response = await fetch(websiteManifestUrl, { signal: AbortSignal.timeout(15_000), redirect: "error" });
      if (response.ok && /\bno-store\b/i.test(response.headers.get("cache-control") || "") &&
          sameManifest(validateManifest(await response.json()), manifest)) {
        const page = await fetch(`${site}/install/`, { signal: AbortSignal.timeout(15_000), redirect: "error" });
        if (page.ok) {
          const html = await page.text();
          if (html.includes(`data-codey-version="${manifest.version}"`) &&
              html.includes(`/releases/download/${manifest.tag}/install-release.sh`)) {
            const notes = await fetch(`${site}/releases/`, { signal: AbortSignal.timeout(15_000), redirect: "error" });
            if (notes.ok) {
              const notesHtml = await notes.text();
              if (notesHtml.includes(`data-changelog-sha256="${manifest.changelog.sha256}"`) &&
                  notesHtml.includes(`data-changelog-version="${manifest.version}"`) &&
                  manifest.changelog.versions.every((v) => notesHtml.includes(`data-release-note="${v}"`))) return;
            }
          }
        }
      }
    } catch {
      // Deployment may still be progressing; only an exact public match succeeds.
    }
    if (attempt !== 29) await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
  throw new Error("EdgeOne production deployment not yet verified; retry website sync after checking build status");
}

async function main() {
  const sourceRequest = githubRequest(process.env.GH_TOKEN);
  if (process.argv[2] === "--preview") {
    process.stdout.write(JSON.stringify(await readLatest(sourceRequest), null, 2) + "\n");
    return;
  }
  const token = process.env.CODEY_WEBSITE_SYNC_TOKEN;
  if (!token) throw new Error("Set the repository-scoped CODEY_WEBSITE_SYNC_TOKEN secret before syncing");
  const { manifest, changed } = await syncWebsite(sourceRequest, githubRequest(token));
  console.log(`Website version and changelog ${changed ? "updated" : "already current"}: ${manifest.tag}`);
  await verifyDeployment(manifest);
  console.log(`Verified EdgeOne production version, changelog, and no-store: ${manifest.version}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
