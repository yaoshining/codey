<p align="center">
  <img src="docs/assets/codey-mark.svg" alt="Codey logo" width="128" height="128">
</p>

<h1 align="center">Codey</h1>

<p align="center">An extensible terminal coding agent built on Pi.</p>

Codey is a fork of [Pi](https://github.com/earendil-works/pi) for working on code from the terminal. Start it in a project directory to explore files, make edits, run commands, and return to saved sessions.

Codey has its own CLI, settings and session directory (`~/.codey/agent`), while retaining Pi's extensible runtime. Your existing Pi installation and data remain separate; Codey does not automatically import them.

**[Codey 中文使用手册](docs/wiki/README.md)** covers installation, providers, MCP, code review, worktrees, T3 and sandboxes.

## Install Codey

[Latest release](https://github.com/yaoshining/codey/releases/latest) · [Changelog](codey/CHANGELOG.md) · [All releases](https://github.com/yaoshining/codey/releases)

The latest versioned release, **Codey 0.3.0**, is built on Pi 1.12.0. Prebuilt bundles are available for macOS and Linux (arm64/x64) and native Windows x64. Install Node.js **22.19 or newer** for your platform first. The release installer verifies the archive's SHA-256 checksum and runs an installation check. It does not clone source, run npm install, require administrator privileges, or replace Pi.

### macOS and Linux

Install with curl:

```bash
curl -fL --retry 3 https://github.com/yaoshining/codey/releases/download/codey-v0.3.0/install-release.sh -o install-codey.sh && bash install-codey.sh 0.3.0
```

Or download the installer with wget:

```bash
wget -O install-codey.sh https://github.com/yaoshining/codey/releases/download/codey-v0.3.0/install-release.sh && bash install-codey.sh 0.3.0
```

The current Unix installer uses curl internally for the checksum manifest and runtime bundle, so curl is required even when wget downloads the script.

### Windows x64 (PowerShell)

```powershell
Invoke-WebRequest https://github.com/yaoshining/codey/releases/download/codey-v0.3.0/Install-Codey.ps1 -OutFile Install-Codey.ps1
if ((Get-FileHash .\Install-Codey.ps1 -Algorithm SHA256 -ErrorAction Stop).Hash -eq '42e95725a0632bec2ff045bd3eac13b770e59f79783dc9c49fdfd0858bd7b920') {
    Unblock-File .\Install-Codey.ps1 -ErrorAction Stop
    powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\Install-Codey.ps1 0.3.0
} else {
    throw 'Release installer SHA256 mismatch.'
}
```

The command verifies the published 0.3.0 installer SHA-256 before unblocking that file only. `RemoteSigned` applies to the new PowerShell process, not the machine or user policy. If your device is managed by an organization, follow its Group Policy. For other releases, verify the corresponding installer digest.

Use native x64 Node.js, without WSL. Open a new terminal after installation if the PATH has not refreshed.

### Verify and start

```bash
codey --version
codey --pi-version
codey
```

On macOS or Linux, run `export PATH="$HOME/.local/bin:$PATH"` if the current shell cannot find Codey. On first use, run `/login` to configure your model provider. See the [installation and upgrade guide](codey/README.md#install-a-published-release) for version pinning, rollback, and advanced source installations.

## Highlights in 0.3.0

- **Security updates:** patched bundled WebSocket and glob-matching production dependencies.
- **ACP v4 managed host access:** explicitly authorized macOS host access is separately detected, with process-identity and termination checks; workspace-bound v1–v3 behavior is unchanged.
- **MCP startup and streaming:** typed, sanitized setup errors preserve previous sessions on failure and avoid false login prompts; matching SSE responses no longer wait for stream closure.

- **Y3 model discovery fix:** cached, authorized Huawei DevEco models and existing custom models (such as LiteLLM) appear together in the normal offline Codey RPC catalog. Refresh the Codey provider in Y3 after login; no additional OAuth or gateway request is needed.
- **New interactive terminal:** refreshed welcome view, input, status bar, task and tool summaries, `/tasks`, `/codey-model`, `$` completion and `/exit`. `CODEY_TUI=0` restores native appearance.
- **Huawei DevEco:** account OAuth and native model streaming with automatic authenticated model discovery. Choose Huawei DevEco in `/login` or run `codey auth login deveco`; the profile is optional. Existing 0.2.0 profile users switching to default discovery sign in once again. Refresh the Codey provider in Y3 to see the newly cached models. [DevEco configuration](codey/docs/deveco-provider.md).
- **Model-aware review:** bounded review batches and summaries for larger diffs, with progress and incomplete-result reporting. Multiple requests can incur costs.
- **Pi runtime:** remains Pi 1.12.0, retaining the previous semver security and process-handling improvements.
- **Independent CLI:** separate Codey settings, sessions, provider configuration, credentials and project trust; `.codey/` project configuration takes precedence over the legacy `.pi/` layout. Compatible `codey-t3` entry for older Pi provider probes.
- **Multiple models and integrations:** supported model discovery, custom providers, reasoning and service-tier selections, MCP connections and OAuth.
- **Development workflows:** planning, structured questions, native task lists, code review, Git worktrees and persistent sessions.
- **Y3 Code integration:** native Codey provider, RPC and ACP interfaces. On macOS, [strict Bot isolation](codey/sandbox/macos/README.md) supports read-only (v1), supervised workspace-write (v2), and v3 permission modes: approval-required, auto-accept-edits, auto and full-access. In v3, full-access remains limited to the authorized Bot workspace and allowed tools; separately negotiated v4 host access requires explicit authorization.
- **Larger skills:** strict Bot Skills and expanded guidance up to 128 KiB, with hash pinning, allowlists and explicit validation errors.
- **Versioned releases:** Codey and Pi versions are independent. Five tested CI bundles include locked production dependencies and, on macOS, a native process cleanup helper.

Strict Bot Seatbelt capabilities are macOS-only; Linux and Windows support ordinary Codey sessions, and unsupported strict modes fail closed. A Y3 client must support the corresponding ACP capability and 128 KiB Skill allowance to expose these permissions and skills.

## Run from source

You need Git and Node.js 22.19 or newer. On macOS or Linux:

```bash
git clone https://github.com/yaoshining/codey.git
cd codey
npm ci --ignore-scripts
node codey/hydrate-model-data.mjs
./codey/bin/codey --help
```

To work on another project, launch from that project's directory:

```bash
cd /path/to/project
/path/to/codey/codey/bin/codey
```

For native Windows x64 source installation, see the [advanced PowerShell instructions](codey/README.md#install-on-windows-x64). Configure model access using the [provider setup guide](packages/coding-agent/docs/providers.md).

## Extend or automate it

These capabilities come from Pi:

- Add custom tools and commands with [TypeScript extensions](packages/coding-agent/docs/extensions.md). Add reusable workflows with [skills](packages/coding-agent/docs/skills.md) and [prompt templates](packages/coding-agent/docs/prompt-templates.md).
- Use [print or JSON mode](packages/coding-agent/docs/cli.md) for scripts, [RPC](packages/coding-agent/docs/rpc.md) from another process, or the [TypeScript SDK](packages/coding-agent/docs/sdk.md) to embed the agent.

The agent runs with the permissions of the process that starts it. See the [isolation guide](packages/coding-agent/docs/containerization.md) for options to restrict filesystem, process, and network access.

## Upstream and license

Codey is based on [Pi by Mario Zechner and the Pi contributors](https://github.com/earendil-works/pi). The [upstream documentation](https://pi.dev/docs/latest) covers inherited behavior. The source is available under the [MIT license](LICENSE).
