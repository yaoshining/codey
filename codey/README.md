# Codey CLI

`codey` starts this repository's Pi CLI with its own default user directory, `~/.codey/agent`. The wrapper preserves arguments, working directory, input, output, exit status and signals. It sets directory overrides and Codey branding for the child process. The launcher handles Codey self-update separately; Pi package names, lockfiles and runtime identity remain unchanged.

`codey --help` and `codey auth --help` use the Codey command name and effective directory. Internal `APP_NAME` remains `pi`: the interactive interface, other subcommand help and OAuth may still display Pi. MCP's automatic choice between client metadata documents and dynamic client registration remains Pi's original behavior.

## 普通交互终端

直接运行 `codey`。宽屏显示像素山景，窄屏收起插画；已有对话不再显示欢迎区。设置 `quietStartup: "header"` 可保留欢迎区但收起 Pi 的资源清单，设为 `true` 可隐藏两者。

- `Ctrl+O` 展开或收起工具详情和欢迎区帮助。输入首词时可用 `$` 补全技能，确认后写入原生 `/skill:名称`。
- `/tasks` 查看本轮最近一次任务更新，只读。开始新一轮或切换会话后清空。
- `/exit` 和 `/quit` 都会正常退出终端，保留原有会话恢复提示。
- `/codey-model [关键词]` 搜索当前可用模型。用上下键选择，Tab 切换设置，左右键调整，Enter 应用，Esc 取消。支持加速的 ChatGPT OAuth 模型可请求下一轮速度，以服务商回执为准。
- `/model`、`Ctrl+L`、`/mcp`、权限确认及凭据输入仍由 Pi 处理。以上为默认按键，提示跟随快捷键配置。

`CODEY_TUI=0 codey` 可单次恢复原生界面，不必停用其他扩展。外观扩展不用于打印、RPC、ACP 或独立沙箱终端。

## User directories and explicit sharing

For project configuration, Codey uses `.codey/` in the working directory. If it is absent, Codey uses the entire legacy `.pi/` directory instead. Both layouts require the same project trust decision. When both are present, only `.codey/` is loaded, even if it is empty. `.agents/skills/` discovery is unchanged.

To migrate, move the Codey project files into `.codey/` yourself, or copy them if you still use Pi in that checkout. Review existing files in `.codey/` before copying. Restart Codey after moving directories, and use `/trust` if the folder has no saved decision. Codey never moves or rewrites repository files as part of this migration. Native Pi still uses `.pi/`.

The default Codey invocation does not inspect, copy or migrate `~/.pi/agent`. It starts with separate Codey settings, credentials, sessions and `trust.json`. An ordinary `pi` invocation from an independent shell keeps its original directory and help. No shell alias or global Pi package is replaced.

Nonempty overrides have this precedence:

| Setting | Highest to lowest priority |
| --- | --- |
| Agent directory | `--agent-dir`, `CODEY_CODING_AGENT_DIR`, `PI_CODING_AGENT_DIR`, `~/.codey/agent` |
| Session directory | `--session-dir`, `CODEY_CODING_AGENT_SESSION_DIR`, `PI_CODING_AGENT_SESSION_DIR`, upstream configured/default session directory |

Empty environment values count as absent. Codey maps the selected values to Pi's existing environment variables only in the launched process; it does not modify the parent shell. `PI_PACKAGE_DIR`, provider credential variables, `PI_OFFLINE` and other Pi switches pass through unchanged. Codey does not set `piConfig.name` or replace the package asset root, so themes, documentation, templates and version metadata retain their upstream locations.

Pi 1.7.0 adds `--agent-dir` in ordinary mode and carries the effective directory in the resume command when needed. Codey's exit hint and terminal resume report use the `codey` entry point. The terminal report also carries the upstream restrictions and resource flags from the original invocation.

To explicitly share the old Pi state without copying it:

```bash
CODEY_CODING_AGENT_DIR="$HOME/.pi/agent" codey
```

This shares **writable** settings, credentials, sessions and trust records. Normal Pi startup may migrate legacy configuration or sessions **inside the directory you selected**. It is not a read-only mode. The legacy `PI_CODING_AGENT_DIR` override also remains supported. No sharing command is run automatically.

The Codey launcher passes branding directly to the host. Pi runtime markers (`AI_AGENT=pi`, `PI_CODING_AGENT=true`) and shell-tool `PI_*` session metadata remain unchanged. Child processes inherit the directory overrides, so a nested Pi launched inside Codey can share its selected state. Launch stock Pi from an independent shell for its normal defaults.

## Install a published release

Use the [latest GitHub Release](https://github.com/yaoshining/codey/releases/latest). Codey 0.3.0 packages support macOS arm64/x64, Linux arm64/x64 and native Windows x64, with locked production dependencies and verified model metadata. Installation requires Node.js 22.19+ for the native architecture and standard archive/checksum tools; it does not download Git source, run npm install, require sudo, or modify a global Pi installation.

### macOS and Linux

With curl:

```bash
curl -fL --retry 3 https://github.com/yaoshining/codey/releases/download/codey-v0.3.0/install-release.sh -o install-codey.sh && bash install-codey.sh 0.3.0
```

With wget:

```bash
wget -O install-codey.sh https://github.com/yaoshining/codey/releases/download/codey-v0.3.0/install-release.sh && bash install-codey.sh 0.3.0
```

The Unix release script itself uses curl for the manifest and runtime archive; wget is an alternative for fetching the installer. No Git or npm is required to install a released bundle. To use the current shell:

```bash
export PATH="$HOME/.local/bin:$PATH"
codey --version
codey --pi-version
codey acp --probe-bot-capabilities
```

### Native Windows x64

Use PowerShell with native x64 Node.js 22.19+:

```powershell
Invoke-WebRequest https://github.com/yaoshining/codey/releases/download/codey-v0.3.0/Install-Codey.ps1 -OutFile Install-Codey.ps1
if ((Get-FileHash .\Install-Codey.ps1 -Algorithm SHA256 -ErrorAction Stop).Hash -eq '42e95725a0632bec2ff045bd3eac13b770e59f79783dc9c49fdfd0858bd7b920') {
    Unblock-File .\Install-Codey.ps1 -ErrorAction Stop
    powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\Install-Codey.ps1 0.3.0
} else {
    throw 'Release installer SHA256 mismatch.'
}
codey --version
codey --pi-version
```

The command verifies the published 0.3.0 installer SHA-256 before unblocking that file only. `RemoteSigned` applies to the new PowerShell process, not the machine or user policy. If your device is managed by an organization, follow its Group Policy. For other releases, verify the corresponding installer digest.

### Upgrade, rollback and stable links

The installers select the host architecture, verify `SHA256SUMS`, and smoke-test before switching the managed launchers. Release bundles are stored separately from source checkouts under `~/.local/share/codey/release-<commit>` (Unix) or `%LOCALAPPDATA%\Codey\release-<commit>` (Windows). Earlier releases and source revisions remain intact for rollback; user configuration and sessions are preserved. A missing platform or checksum fails closed; there is no source download fallback.

Starting with the first release that includes the self-updater, run it through the managed launcher:

```text
codey update --check  # Show current and latest Codey versions; no assets are downloaded
codey update          # Verify and install a newer release, then switch the launcher
```

Self-update uses only the official `yaoshining/codey` stable GitHub release and the archive for your native platform. It verifies the installer and archive against `SHA256SUMS` and GitHub's asset digests, then reuses the installed platform installer to smoke-test before activation. It does not run the downloaded installer, use npm or GitHub tokens, update Pi, modify shell startup files or PATH, or touch settings, login data or sessions. Custom install and bin directories are inferred from the active launcher, not from environment overrides.

If GitHub explicitly rate-limits the API, Codey compares GitHub's official latest-release redirect with `https://codey.softeehub.com/version.json`. When both agree, Codey can report the latest version without downloading assets. To install during a rate limit, the website manifest must also include the complete asset sizes and GitHub digests verified by release CI. The official GitHub downloads must match that proof and `SHA256SUMS`. Older manifests without asset proof support version checks only. If the sources disagree or the proof is missing, retry after the API limit resets.

An older latest release is never installed automatically. Source installations, development checkouts, unmanaged and inactive launchers, and `PI_OFFLINE=1` refuse self-update. Network, checksum, and smoke-test failures leave the selected release unchanged. The installer rejects concurrent writes to the same install root and checks that the active release has not changed since the update began. After an interruption, run `codey --version` to check whether activation completed. If a force-killed installer left `.codey-install.lock` in the install root, remove that lock only after confirming no Codey installer is running.

For an intentional rollback, or to upgrade from an older Codey without self-update (including 0.3.0), download and verify the installer for the desired release tag and supply its exact Codey version. Use the same `CODEY_INSTALL_DIR` and `CODEY_BIN_DIR` when using custom locations. Codey's version is independent of Pi. To manage extensions or model catalogs, use `codey update-resources --help`; stock `pi update` is unchanged.

Use these stable links on websites:

- [Latest release](https://github.com/yaoshining/codey/releases/latest)
- [Latest Unix installer](https://github.com/yaoshining/codey/releases/latest/download/install-release.sh)
- [Latest Windows installer](https://github.com/yaoshining/codey/releases/latest/download/Install-Codey.ps1)

Published release installers require an explicit version argument. For a version-independent website command, resolve the official latest release link to a validated `codey-vMAJOR.MINOR.PATCH` tag and use that tag for both the installer URL and version argument. The [latest release API](https://api.github.com/repos/yaoshining/codey/releases/latest) also provides the tag and assets, subject to GitHub API rate limits. Do not create or move a Git tag named `latest`. For example, this Unix command resolves the version once and uses the same pinned release for both downloads, so it remains valid after new releases:

```bash
VERSION="$(curl -fsSL --retry 3 -o /dev/null -w '%{url_effective}' https://github.com/yaoshining/codey/releases/latest | node -e 'const u=new URL(require("node:fs").readFileSync(0,"utf8")); const m=/^[/]yaoshining[/]codey[/]releases[/]tag[/]codey-v([0-9]+[.][0-9]+[.][0-9]+)$/.exec(u.pathname); if (u.origin!=="https://github.com" || !m) process.exit(1); console.log(m[1])')" &&
curl -fL --retry 3 "https://github.com/yaoshining/codey/releases/download/codey-v$VERSION/install-release.sh" -o install-codey.sh &&
bash install-codey.sh "$VERSION"
```

Codey versions and release notes are tracked in [CHANGELOG.md](CHANGELOG.md). A matching `codey-vMAJOR.MINOR.PATCH` tag from main triggers the native package matrix and publishes only after package and installation tests pass.

### What's new in 0.3.0

Codey 0.3.0 updates vulnerable bundled production dependencies, adds separately detected and explicitly authorized macOS managed-host ACP v4 access without changing workspace-bound v1–v3 semantics, and fixes typed MCP startup errors, session retention and SSE response handling. See the [full changelog](CHANGELOG.md) for details.

Codey 0.2.2 fixes passive Y3 RPC model discovery so authorized DevEco models and existing custom provider models appear together. Codey 0.2.1 simplified [Huawei DevEco OAuth and native model streaming](docs/deveco-provider.md): select Huawei DevEco from `/login`, authorize once, then choose any authenticated discovered model. If you used the 0.2.0 explicit profile and want default discovery, unset it and sign in again. Refresh the Codey provider in Y3 to list the cached models; a catalog probe remains offline. The previous 0.2.0 redesigned interactive terminal (`CODEY_TUI=0` restores the native appearance), `/exit`, and bounded model-context-aware review batching are retained. The embedded Pi runtime remains 1.12.0. It retains independent Codey/Pi versions, published runtime archives, native macOS process cleanup, Y3 strict Bot ACP v3 permission modes, and the 128 KiB limit for pinned and expanded Bot Skills. See the [strict Bot ACP contracts](sandbox/macos/README.md) and [full changelog](CHANGELOG.md). Ordinary ACP and RPC remain compatible. macOS strict Bot isolation is not available on Windows or Linux, and Y3 must implement the matching protocol and skill limit to expose the new options.

## Install a reviewed commit

Requirements: macOS or Linux, Git, curl, tar, npm and Node.js **22.19 or newer**. The installer does not install Node or require sudo. It installs this checkout from GitHub, using its existing lockfile with `npm ci --ignore-scripts`. It runs from source, so no build or npm publication is required.

Pi's source runtime also needs gitignored model JSON. Codey restores only that metadata from the official `pi-ai` npm archive for the matching source version, pinned by SHA-512 in `model-data.json`, then validates it with Pi's existing validator. It does not run the archive's code, install a registry CLI, regenerate source or contact model providers. When upstream bumps `pi-ai`, this Codey pin must be updated and verified for the new version.

Replace `FULL_COMMIT_SHA` below with the reviewed 40-character commit. Use the same value in both places:

```bash
(set -o pipefail; curl -fsSL https://raw.githubusercontent.com/yaoshining/codey/FULL_COMMIT_SHA/codey/install.sh | bash -s -- FULL_COMMIT_SHA) && export PATH="$HOME/.local/bin:$PATH"
```

If GitHub's Git fetch hangs or fails (for example, `early EOF`), run the same pinned installer with `CODEY_SOURCE_ARCHIVE=1` set on the Bash side of the pipe: replace `| bash -s` with `| CODEY_SOURCE_ARCHIVE=1 bash -s`. This requests the pinned source tarball from GitHub instead of fetching Git objects. The installer checks the archive's commit ID and runs the same install smoke checks before switching the launchers. The npm downloads are still required.

If you already downloaded the pinned archive from GitHub (for example with aria2), pass its absolute file path as `CODEY_SOURCE_ARCHIVE_FILE` to the installer instead. Use a trusted source archive; the installer checks its embedded commit ID and does not download the archive again. npm downloads are still required.

The final `export` enables the command in the current terminal. The installer adds the same PATH entry to zsh's `${ZDOTDIR:-$HOME}/.zshrc`, or Bash's `.bashrc` and first active login profile. Other shells receive a PATH instruction. Existing file contents are preserved, and rerunning the same installation does not duplicate the PATH entry.

The installer places an isolated checkout at `~/.local/share/codey/<commit>` and creates `codey` and `codey-t3` symlinks in `~/.local/bin`. Before updating the links, it runs `codey/smoke.mjs` with a temporary HOME containing distinct fake Pi and Codey models. It checks version output and verifies that read-only RPC selects the Codey model through either Codey entry and the Pi model through stock Pi. A SHA-256 comparison checks that the Codey entries leave the Pi fixture untouched. The check uses offline mode, blocks sockets and sends no prompt.

The installer reuses an already installed revision and refuses to overwrite an unrelated command. Installation downloads npm dependencies but does not call a model provider or change Pi globally.

To customize locations, pass absolute `CODEY_INSTALL_DIR` and `CODEY_BIN_DIR` variables to the **bash process** in the pipeline. The current-terminal PATH export must then use that bin directory as well. Example from a checkout whose commit is already pushed:

```bash
CODEY_INSTALL_DIR="$HOME/Applications/Codey" CODEY_BIN_DIR="$HOME/bin" bash codey/install.sh "$(git rev-parse HEAD)"
export PATH="$HOME/bin:$PATH"
```

Start in the project you want to work on:

```bash
cd /path/to/project
codey
```

Run `codey --help` for usage. `codey --version` and its compatibility alias `codey --codey-version` report the Codey version shown in the terminal. `codey --pi-version` reports the underlying Pi runtime version. Update a source installation by rerunning its installer with a new reviewed commit. Prior checkouts remain available for rollback by rerunning the installer with their commit. The MCP OAuth identity remains compatible with Pi. `/bug` still reports to the upstream Pi project, and Pi runtime release notices refer to upstream releases.

To uninstall, remove the `~/.local/bin/codey` and `~/.local/bin/codey-t3` symlinks and the Codey checkout directory, then remove the `# Codey CLI path` line and following export from the shell startup files. Pi's settings and any separately installed `pi` are unaffected.

## Install on Windows x64

For the recommended prebuilt release, use [Native Windows x64](#native-windows-x64) above. For a reviewed source commit instead, use PowerShell with Git for Windows and Node.js **x64 22.19 or newer** on PATH. No administrator privileges, WSL, or Linux tooling are needed. Replace the placeholder with a reviewed 40-character commit:

```powershell
$revision = 'FULL_COMMIT_SHA'
$installer = Join-Path $env:TEMP ("codey-install-" + [guid]::NewGuid() + ".ps1")
try {
    Invoke-WebRequest "https://raw.githubusercontent.com/yaoshining/codey/$revision/codey/install.ps1" -OutFile $installer
    & $installer $revision
} finally {
    Remove-Item -LiteralPath $installer -ErrorAction SilentlyContinue
}
codey --version
```

The installer writes into `%LOCALAPPDATA%\Codey` and adds its `bin` directory to your user PATH. It keeps your settings and sessions in `%USERPROFILE%\.codey\agent` and does not change Pi. Rerun with another reviewed commit to update or roll back. Use the native **Codey** provider in Y3, without sandbox options; if PATH has not refreshed, select the installed `codey.cmd` explicitly. `codey-t3.cmd` is the legacy Pi-compatible version probe alias.

The Windows build uses Codey's normal CLI, provider wizard, MCP, review, planning, task list, and Git worktrees. Host settings and OAuth credentials use Windows ACL checks. The macOS isolation path, including Seatbelt Auto and the sandbox-backed ACP entry, is not available on Windows; these flags fail rather than silently dropping isolation.

To uninstall, remove the Codey install directory and its bin entry from your user PATH. Keep `%USERPROFILE%\.codey` if you want to preserve settings and sessions.

## Trust a CA for one MCP endpoint

For a server configured in the default global `~/.codey/agent/mcp.json`, obtain its CA certificate or self-signed server certificate from the service administrator. Verify its SHA-256 fingerprint through a trusted channel. Place the public PEM in `~/.codey/agent/mcp-cas/` and add a `~/.codey/agent/mcp-ca.json` entry with the same server name and exact HTTPS endpoint:

```json
{
  "Pomodoist": {
    "url": "https://192.0.2.10:8443/mcp",
    "caFile": "pomodoist.pem"
  }
}
```

Replace the example URL and filename with your values. The files must be user-owned regular files and the directories must be user-owned, with no group or public write access. Keep the CA file and configuration in the host directory. Certificate chains and identities are checked. For an IP URL the certificate must contain that IP in its IP SAN, or you can use a DNS hostname covered by its SAN. Restart ordinary `codey` and check `/mcp`. Remove the sidecar entry and restart to restore the default trust store for that server.

This CA applies to the configured server and exact endpoint in Codey sessions. The scoped connection rejects redirects and connects directly. Other MCP servers and separate OAuth endpoints use their usual trust. The standalone `codey mcp` commands and browser sign-in use their existing trust mechanisms. MCP remains unavailable in the macOS sandbox.

## T3 Code v0.1.11

In the T3 Code Pi provider settings for your Codey instance, set **Binary path** to the absolute path of the installed `codey-t3` entry, normally `$HOME/.local/bin/codey-t3` on the machine running the T3 server. Use your custom binary directory if you set `CODEY_BIN_DIR`. Refresh the provider after saving.

T3 v0.1.11 probes its configured binary with `--version` and rejects versions below Pi 0.84.3 before RPC discovery. The `codey-t3` entry answers that standalone probe with the actual Pi runtime version and forwards normal calls to Codey, using the same settings, sessions, and extensions. The installer adds both entries to the same directory.

## Run and verify from a checkout

```bash
npm ci --ignore-scripts
node codey/hydrate-model-data.mjs
./codey/bin/codey --version
./codey/bin/codey --pi-version
PI_OFFLINE=1 ./codey/bin/codey --help
node --import ./packages/coding-agent/src/experimental/source-resolver.ts --test codey/test/*.test.mjs
npm run check
```

The wrapper uses the same source resolver as `pi-test.sh`, with a file URL so installation paths can contain spaces and URL metacharacters. Unlike the development helper, it does not consume the special `--no-env` argument. The existing `pi-test.sh` and `pi-test.ps1` are unchanged. Run `node codey/smoke.mjs` to repeat the installation's isolated RPC check.

Tests cover argument and stream forwarding, cwd, exit status, process signals, symlinks, installation failures, repeat installation and shell PATH setup. Real CLI tests use temporary HOME directories, distinct fake credentials/models/sessions, old-tree hashes and metadata, explicit overrides, project configuration precedence and trust, resource loading and HTML export. No prompt is sent. The MCP tests invoke real `codey mcp login` against in-memory responses for both metadata-document-only and dynamic-registration-only servers; fake browser launchers complete only local callbacks and external sockets are blocked. To test an installed copy, run `CODEY_TEST_BIN="$HOME/.local/bin/codey" node --test codey/test/runtime.test.mjs codey/test/mcp-oauth.test.mjs`.

To reproduce CI from a clean checkout: run `npm ci --ignore-scripts`, `node codey/hydrate-model-data.mjs`, `npm run build:offline`, then `npm run check`. This tests the same model metadata as the installer without regenerating it from live catalogs.

These tests run on the host platform; passing on Linux does not establish that the CLI was tested on macOS. The wrapper and installer use macOS-compatible Bash syntax and avoid GNU-only path tools.

## Work in a separate Git checkout

Run `/worktree` in the interactive terminal and choose an action:

- **Continue current conversation** creates a checkout from `HEAD` and copies the active conversation into a new session there. Resuming that session uses the new checkout. The original session stays in its original directory.
- **Start new conversation** creates a checkout from `HEAD` with empty conversation history.
- **Browse worktrees** lists managed checkouts in this repository. Select one to start a new conversation there, copy its absolute path, or delete it. The current checkout cannot be deleted. Switching requires a saved-session launch.

You can also create and manage worktrees from your shell:

```bash
codey worktree fix-tests --base main
codey worktree list
codey worktree delete <id>
```

The first command creates branch `codey/fix-tests` and opens a fresh session. The default base is the current `HEAD`. Managed checkouts live under `~/.codey/worktrees/<random-id>/<project>/`. For a custom location, use `--path <directory>` with an existing parent outside managed storage. Relative paths are resolved from your current directory. Existing sibling checkouts and custom paths remain available through Git. Run `codey worktree --help` for the options.

The new checkout starts with committed files from the selected base. Your original index, uncommitted files and sessions stay in place. Git shares refs and objects across worktrees. The command skips Git checkout hooks and submodule initialization. Codey loads project settings from the new checkout under its normal trust rules.

Commit your task changes before running `/review main` to review the branch. Checkouts remain when you quit or if startup fails. Deletion uses the ID from the repository's managed list and keeps the branch. Codey refuses to delete the current checkout from its root or a child directory and keeps checkouts with changes or untracked files, including ignored files. Worktrees isolate checkouts and share your filesystem permissions.

## Run an offline Docker sandbox

Use `codey sandbox` to start an isolated Codey terminal from a selected Git commit. See the [offline sandbox guide](sandbox/README.md) for the image build, dry run, retained results and integration check.

On macOS, `codey --sandbox workspace-write` opens a separate terminal session using the current files. See the [macOS sandbox guide](sandbox/macos/README.md) for compatibility and tool boundaries.

## Review changes

In an interactive Codey session, run `/review` to review the repository's staged, unstaged and untracked changes. Run `/review main` or `/review origin/main` to review only committed changes from the merge base with that local or remote-tracking branch to HEAD. Staged, unstaged and untracked changes are excluded in branch mode. Codey uses the refs already on disk.

Run `/review --interactive` in the ordinary or macOS sandbox terminal to choose a scope. The menu offers up to 20 local branches or recent non-merge commits from HEAD, with manual entry for targets outside the list. Canceling the menu sends no review request.

Run `/review --commit <full-sha>` in the ordinary or macOS sandbox terminal to review one local non-merge commit. Supply the full 40-character SHA. Codey compares the selected commit with its parent, or with the empty tree for a root commit. It reads no staged, unstaged or untracked changes. Native Auto RPC clients can use the same syntax after detecting `get_state.codeyCommitReviewVersion: 1`.

Codey estimates the input budget from the selected model's context window, reserving space for its reply and token-count differences. A patch that fits takes one request. Larger patches are split by file, hunk or line, with file and line positions for continuations. If an unresolved merge conflict produces a combined diff that cannot fit in one batch, Codey stops before sending any patch. Resolve the conflict or select a larger context. Codey reports progress, reviews the batches in order, then asks the same model to merge the findings. Cross-batch interactions can be missed. If the reports do not fit or summarization fails, Codey shows the individual reports instead.

Press Esc (or your configured interrupt key) to cancel. RPC clients receive progress and results as notifications. A failed batch stops the review and indicates incomplete coverage. To bound local resources and charges, ordinary Codey refuses more than 4 MiB of diff, an untracked file over 4 MiB, more than 100 untracked files, or more than 16 review batches before sending any patch. Ignored files, submodule contents, non-regular untracked files and binary contents are outside the review. The [macOS sandbox](sandbox/macos/README.md) has separate collection limits.

The selected model receives the patch as data, without conversation history, tools or an execution loop. Codey collects the patch with fixed read-only Git commands. The findings can be stored in the normal session transcript. The review request and transcript entries stay outside later model turns, and the command leaves the worktree and index untouched. The patch can include unpublished code or secrets in changed files, and the selected provider may charge for each batch and the summary, even if the review fails or you cancel it. Offline mode blocks model requests. Disable the built-in command with `--no-extensions` or `-builtin:codey-review` in the `extensions` setting.

## Offline custom-provider discovery

Desktop integrations can run `codey --custom-provider-catalog` to read the
saved `/provider` model inventory and the authenticated Huawei DevEco cache as JSON. Version 1 returns
`{ "version": 1, "models": [...] }` with provider/model identity, provider
display label, protocol, reasoning settings, and context/output limits. It
does not return credentials or endpoint URLs, start a session, run
extensions, or contact the provider. It reads the default Codey agent
directory only; an explicit non-default directory yields an empty catalog.
For DevEco, complete `/login` in ordinary Codey first, then refresh the Codey provider in the desktop app. Only a cache bound to the same current login and approved gateway is included; a passive probe does not renew tokens.
This is separate from the normal RPC inventory and does not change the
meaning of `--no-extensions`.
