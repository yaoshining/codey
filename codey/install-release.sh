#!/usr/bin/env bash
# Download the verified CI runtime bundle, not source or npm dependencies.
set -euo pipefail
fail() { printf 'Codey: %s\n' "$*" >&2; exit 1; }
VERSION="${1:-}"
[[ "$#" -eq 1 && "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail 'Usage: bash install-release.sh <version>'
for tool in curl tar node; do command -v "$tool" >/dev/null || fail "$tool is required."; done
case "$(uname -s)" in Darwin) system=darwin;; Linux) system=linux;; *) fail 'Unsupported system.';; esac
case "$(uname -m)" in arm64|aarch64) arch=arm64;; x86_64|amd64) arch=x64;; *) fail 'Unsupported architecture.';; esac
[[ "$(node -p process.platform+\"-\"+process.arch)" = "$system-$arch" ]] || fail 'Node.js architecture must match the host.'
asset="codey-$VERSION-$system-$arch.tar.gz"
base="https://github.com/yaoshining/codey/releases/download/codey-v$VERSION"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
curl --fail --location --silent --show-error --retry 3 "$base/SHA256SUMS" -o "$tmp/SHA256SUMS"
curl --fail --location --silent --show-error --retry 3 "$base/$asset" -o "$tmp/$asset"
expected="$(awk -v asset="$asset" '$2 == asset { print $1; count++ } END { if (count != 1) exit 1 }' "$tmp/SHA256SUMS")" || fail 'Missing or duplicate checksum.'
[[ "$expected" =~ ^[a-f0-9]{64}$ ]] || fail 'Invalid release checksum.'
if command -v sha256sum >/dev/null; then actual="$(sha256sum "$tmp/$asset" | awk '{print $1}')"; else actual="$(shasum -a 256 "$tmp/$asset" | awk '{print $1}')"; fi
[[ "$actual" = "$expected" ]] || fail 'Release archive checksum mismatch.'
mkdir "$tmp/payload"
tar -xzf "$tmp/$asset" -C "$tmp/payload"
revision="$(node "$tmp/payload/codey/release-bundle.mjs" verify "$tmp/payload" "$VERSION")"
CODEY_RELEASE_DIR="$tmp/payload" CODEY_RELEASE_VERSION="$VERSION" bash "$tmp/payload/codey/install.sh" "$revision"
