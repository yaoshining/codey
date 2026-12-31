// Shared release asset policy for the updater and the official website sync.
import { createHash } from "node:crypto";

export const repository = "https://github.com/yaoshining/codey";
export const websiteManifestUrl = "https://codey.softeehub.com/version.json";
export const stableVersion = /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
export const releasePlatforms = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"];
export const assetProofFormat = "codey-release-assets-v1";
const sha256 = /^[0-9a-f]{64}$/;
const checksumLimit = 64 * 1024;
const installerLimit = 1024 * 1024;
const archiveLimit = 1024 * 1024 * 1024;

export function releaseVersion(tag) {
	return typeof tag === "string" && tag.startsWith("codey-v") && stableVersion.test(tag.slice(7)) ? tag.slice(7) : undefined;
}

export function validateWebsiteVersion(value) {
	if (!value || typeof value.version !== "string" || value.version !== releaseVersion(value.tag) ||
		typeof value.piVersion !== "string" || !stableVersion.test(value.piVersion) ||
		typeof value.publishedAt !== "string" || !Number.isFinite(Date.parse(value.publishedAt))) {
		throw new Error("Invalid website version manifest.");
	}
	return value;
}

export function releaseAssetSpecs(version, platforms = releasePlatforms) {
	return [["SHA256SUMS", checksumLimit],
		...(platforms.includes("win32-x64") ? [["Install-Codey.ps1", installerLimit]] : []),
		...(platforms.some((platform) => platform !== "win32-x64") ? [["install-release.sh", installerLimit]] : []),
		...platforms.map((platform) => [`codey-${version}-${platform}.tar.gz`, archiveLimit])];
}

export function githubAssets(release, specs) {
	return specs.map(([name, limit]) => {
		const url = assetUrl(release.tag_name, name);
		const entry = lookupAsset(release.assets, name);
		if (entry?.state !== "uploaded" || entry.browser_download_url !== url ||
			typeof entry.digest !== "string" || !entry.digest.startsWith("sha256:") ||
			!validAsset(entry.size, entry.digest.slice(7), limit)) {
			throw new Error(`Missing or invalid official release asset: ${name}.`);
		}
		return { name, url, size: entry.size, digest: entry.digest.slice(7) };
	});
}

export function websiteAssets(manifest) {
	const { releaseAssets, version, tag } = manifest;
	const specs = releaseAssetSpecs(version);
	if (releaseAssets?.format !== assetProofFormat || !Array.isArray(releaseAssets.assets) ||
		releaseAssets.assets.length !== specs.length) throw new Error("Missing or incomplete website release asset proof.");
	return specs.map(([name, limit]) => {
		const entry = lookupAsset(releaseAssets.assets, name);
		if (!entry || Object.keys(entry).length !== 3 || !validAsset(entry.size, entry.sha256, limit)) {
			throw new Error(`Missing or invalid website release asset proof: ${name}.`);
		}
		return { name, url: assetUrl(tag, name), size: entry.size, digest: entry.sha256 };
	});
}

function assetUrl(tag, name) {
	return `${repository}/releases/download/${tag}/${name}`;
}

function lookupAsset(assets, name) {
	const matches = Array.isArray(assets) ? assets.filter((entry) => entry?.name === name) : [];
	return matches.length === 1 ? matches[0] : undefined;
}

function validAsset(size, digest, limit) {
	return Number.isSafeInteger(size) && size > 0 && size <= limit && typeof digest === "string" && sha256.test(digest);
}

export async function readReleaseChecksums(request, sums, entries, signal) {
	const manifest = await readReleaseText(await getAsset(request, sums.url, signal), sums.size, sums.digest);
	const lines = manifest.split(/\r?\n/).map((line) => line.trim().split(/\s+/));
	for (const entry of entries) {
		const matches = lines.filter((fields) => fields[1] === entry.name);
		if (matches.length !== 1 || matches[0].length !== 2 || matches[0][0] !== entry.digest) {
			throw new Error(`Missing, duplicate or mismatched SHA256SUMS entry for ${entry.name}.`);
		}
	}
}

export async function getAsset(request, url, signal) {
	const deadline = AbortSignal.any([signal, AbortSignal.timeout(10 * 60_000)]);
	for (let redirects = 0; ; redirects++) {
		const response = await request(url, { redirect: "manual", signal: deadline });
		if (response.status === 200 && response.body) return response;
		await response.body?.cancel();
		const location = response.headers.get("location");
		if (redirects >= 3 || ![301, 302, 303, 307, 308].includes(response.status) || !location) {
			throw new Error(`GitHub asset download failed (HTTP ${response.status}).`);
		}
		const next = new URL(location, url);
		if (!["https://release-assets.githubusercontent.com", "https://objects.githubusercontent.com"].includes(next.origin) || next.username || next.password) {
			throw new Error("Refusing a release asset redirect outside GitHub's HTTPS asset hosts.");
		}
		url = next.href;
	}
}

export async function readReleaseText(response, limit, digest) {
	const chunks = [];
	let bytes = 0;
	for await (const chunk of response.body) {
		bytes += chunk.length;
		if (bytes > limit) throw new Error("Release response exceeds its expected size.");
		chunks.push(chunk);
	}
	const data = Buffer.concat(chunks, bytes);
	if (digest && (bytes !== limit || createHash("sha256").update(data).digest("hex") !== digest)) {
		throw new Error("SHA256SUMS checksum or size mismatch.");
	}
	return data.toString("utf8");
}
