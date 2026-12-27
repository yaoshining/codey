#!/usr/bin/env bash
# Install a pinned Codey checkout without changing an existing Pi installation.
set -euo pipefail

fail() { printf 'Codey: %s\n' "$*" >&2; exit 1; }

REVISION="${1:-}"
[[ "$#" -eq 1 && "$REVISION" =~ ^[0-9a-f]{40}$ ]] || fail "Usage: bash codey/install.sh <full commit SHA>"
if [[ -n "${CODEY_RELEASE_DIR:-}" ]]; then
  REQUIRED_TOOLS=(node cp)
else
  REQUIRED_TOOLS=(git node npm tar)
fi
for TOOL in "${REQUIRED_TOOLS[@]}"; do
  command -v "$TOOL" >/dev/null 2>&1 || fail "$TOOL is required (Node.js 22.19 or newer)."
done
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 19) ? 0 : 1)' || fail "Node.js 22.19 or newer is required."

INSTALL_DIR="${CODEY_INSTALL_DIR:-$HOME/.local/share/codey}"
BIN_DIR="${CODEY_BIN_DIR:-$HOME/.local/bin}"
[[ "$INSTALL_DIR" = /* && "$BIN_DIR" = /* ]] || fail "Installation directories must be absolute paths."
mkdir -p "$INSTALL_DIR" "$BIN_DIR"
INSTALL_DIR="$(cd -P "$INSTALL_DIR" && pwd)"
BIN_DIR="$(cd -P "$BIN_DIR" && pwd)"
# Separate release payloads from source installations at the same revision.
# Never replace the user's previous checkout, even when Git is unavailable.
CHECKOUT="$INSTALL_DIR/$REVISION"
if [[ -n "${CODEY_RELEASE_DIR:-}" ]]; then
  [[ "$CODEY_RELEASE_DIR" = /* && -d "$CODEY_RELEASE_DIR" && -n "${CODEY_RELEASE_VERSION:-}" ]] || fail "A release payload directory and version are required."
  CHECKOUT="$INSTALL_DIR/release-$REVISION"
fi
[[ ! -L "$CHECKOUT" ]] || fail "Refusing a symlinked checkout: $CHECKOUT"
ENTRY="$BIN_DIR/codey"
T3_ENTRY="$BIN_DIR/codey-t3"

# Only replace links created for a Codey checkout in this installation directory.
if [[ -e "$ENTRY" || -L "$ENTRY" ]]; then
  [[ -L "$ENTRY" ]] || fail "Refusing to overwrite $ENTRY; choose another CODEY_BIN_DIR."
  OLD_TARGET="$(readlink "$ENTRY")"
  OLD_REVISION="${OLD_TARGET#"$INSTALL_DIR"/}"
  OLD_REVISION="${OLD_REVISION%/codey/bin/codey}"
  [[ "$OLD_REVISION" =~ ^(release-)?[0-9a-f]{40}$ && "$OLD_TARGET" = "$INSTALL_DIR/$OLD_REVISION/codey/bin/codey" ]] || fail "Refusing to replace an unrelated link at $ENTRY."
fi

# The relative T3 alias follows the same checked-out revision whenever Codey is updated.
if [[ -e "$T3_ENTRY" || -L "$T3_ENTRY" ]]; then
  [[ -L "$T3_ENTRY" && "$(readlink "$T3_ENTRY")" == codey ]] || fail "Refusing to overwrite $T3_ENTRY; choose another CODEY_BIN_DIR."
fi

STAGE="$(mktemp -d "$INSTALL_DIR/.install.XXXXXX")"
trap 'rm -rf "$STAGE"' EXIT

# Hide internal success summaries, but surface both streams on failure.
run_install_check() {
  local status
  if node "$1" > "$STAGE/check-output"; then
    return 0
  else
    status=$?
    cat "$STAGE/check-output" >&2
    return "$status"
  fi
}

if [[ -e "$CHECKOUT" ]]; then
  if [[ -n "${CODEY_RELEASE_DIR:-}" ]]; then
    # Validate the existing release with the newly downloaded verified payload.
    node "$CODEY_RELEASE_DIR/codey/release-bundle.mjs" verify "$CHECKOUT" "$CODEY_RELEASE_VERSION" "$REVISION" >/dev/null
  elif [[ -f "$CHECKOUT/.codey-source-revision" && ! -e "$CHECKOUT/.git" ]]; then
    [[ "$(<"$CHECKOUT/.codey-source-revision")" = "$REVISION" ]] || fail "Existing archive has a different revision: $CHECKOUT"
  else
    [[ "$(git -C "$CHECKOUT" rev-parse HEAD)" = "$REVISION" ]] || fail "Existing checkout has a different revision: $CHECKOUT"
  fi
  run_install_check "$CHECKOUT/codey/smoke.mjs"
else
  if [[ -n "${CODEY_RELEASE_DIR:-}" ]]; then
    mkdir "$STAGE/checkout"
    cp -Rp "$CODEY_RELEASE_DIR/." "$STAGE/checkout/"
    node "$STAGE/checkout/codey/release-bundle.mjs" verify "$STAGE/checkout" "$CODEY_RELEASE_VERSION" "$REVISION" >/dev/null
  elif [[ -n "${CODEY_SOURCE_ARCHIVE_FILE:-}" || "${CODEY_SOURCE_ARCHIVE:-0}" = 1 ]]; then
    if [[ -n "${CODEY_SOURCE_ARCHIVE_FILE:-}" ]]; then
      archive="$CODEY_SOURCE_ARCHIVE_FILE"
      [[ -f "$archive" && -r "$archive" ]] || fail "Source archive is not a readable file: $archive"
      # Use a stable copy so we validate and extract the same bytes.
      cp -- "$archive" "$STAGE/source.tar.gz"
      archive="$STAGE/source.tar.gz"
    else
      archive="$STAGE/source.tar.gz"
      printf 'Downloading Codey source archive for %s\n' "$REVISION"
      curl -fL --http1.1 --connect-timeout 15 --max-time 180 --retry 2 \
        "https://codeload.github.com/yaoshining/codey/tar.gz/$REVISION" -o "$archive"
    fi
    # Drain the tar stream so gzip checks the whole download, even though Git reads only the header.
    archive_revision="$(gzip -dc "$archive" | { git get-tar-commit-id && cat >/dev/null; })" ||
      fail "Cannot read the archive commit."
    [[ "$archive_revision" = "$REVISION" ]] || fail "Downloaded archive does not match $REVISION."
    mkdir "$STAGE/checkout"
    tar -xzf "$archive" --strip-components 1 -C "$STAGE/checkout"
    printf '%s\n' "$REVISION" > "$STAGE/checkout/.codey-source-revision"
  else
    git init -q "$STAGE/checkout"
    git -C "$STAGE/checkout" fetch --quiet --depth 1 https://github.com/yaoshining/codey.git "$REVISION"
    git -C "$STAGE/checkout" checkout --quiet --detach FETCH_HEAD
    [[ "$(git -C "$STAGE/checkout" rev-parse HEAD)" = "$REVISION" ]] || fail "Downloaded checkout does not match $REVISION."
  fi
  if [[ -z "${CODEY_RELEASE_DIR:-}" ]]; then
    (cd "$STAGE/checkout" && npm ci --ignore-scripts --no-audit --no-fund)
    run_install_check "$STAGE/checkout/codey/hydrate-model-data.mjs"
  fi
  run_install_check "$STAGE/checkout/codey/smoke.mjs"
  mv "$STAGE/checkout" "$CHECKOUT"
fi

ln -s "$CHECKOUT/codey/bin/codey" "$STAGE/codey"
if [[ ! -L "$T3_ENTRY" ]]; then
  ln -s codey "$T3_ENTRY"
fi
mv -f "$STAGE/codey" "$ENTRY"

# zsh is the default macOS shell. Bash login and interactive shells read different files.
# %q quotes spaces and shell metacharacters for both Bash and zsh.
PATH_LINE="$(printf 'export PATH=%q:\"$PATH\"' "$BIN_DIR")"
add_path() {
  mkdir -p "$(dirname "$1")"
  if ! [[ -f "$1" ]] || ! grep -Fqx "$PATH_LINE" "$1"; then
    printf '\n# Codey CLI path\n%s\n' "$PATH_LINE" >> "$1"
  fi
}
case "${SHELL:-}" in
  */zsh) add_path "${ZDOTDIR:-$HOME}/.zshrc" ;;
  */bash)
    add_path "$HOME/.bashrc"
    # Bash reads only the first existing login profile in this order.
    if [[ -f "$HOME/.bash_profile" ]]; then
      add_path "$HOME/.bash_profile"
    elif [[ -f "$HOME/.bash_login" ]]; then
      add_path "$HOME/.bash_login"
    elif [[ -f "$HOME/.profile" ]]; then
      add_path "$HOME/.profile"
    else
      add_path "$HOME/.bash_profile"
    fi
    ;;
  *) printf 'Add this to your shell startup file: %s\n' "$PATH_LINE" ;;
esac

printf 'Installed Codey %s at %s\n' "$REVISION" "$ENTRY"
printf 'For this terminal, run: %s\n' "$PATH_LINE"
