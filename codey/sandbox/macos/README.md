# macOS Seatbelt sandbox

```bash
codey --sandbox workspace-write
codey --sandbox workspace-write --workspace "/path/to/task"
codey --sandbox workspace-write --provider openai --model <model-id>
```

The current folder or the explicitly selected workspace is editable in place, including uncommitted files. An existing linked Git worktree works as a folder. A new conversation runs in memory in a separate terminal interface. It supports text prompts, `!command`, `!!command`, `/help`, `/quit` and its alias `/exit`. The model can call `read`, `write`, `edit`, `ls` and `bash`. `!!` keeps its results outside model context.

Codey makes model requests on the host with built-in provider support and plain model configuration from `~/.codey/agent`. Choose the provider and model with CLI flags or set their defaults in that directory. Executable credential values and JS provider extensions are unsupported. OAuth refresh can update the selected host credential. Content you send, including permitted tool output, can reach the selected model.

On startup Codey selects models from the installed catalog and a copy of the existing local model cache, using the host's configured credentials. A custom `models.json` is optional. Startup does not fetch model catalogs. To sign in, exit the sandbox, run regular `codey` and use `/login` there, then reopen the sandbox.

The worker uses a private temporary directory and only system shell commands on PATH. It has no tool network access and receives a fixed, small environment. Seatbelt restricts reads and writes to the workspace and private temporary directory, with readonly access to the runtime and required system paths. Git administration and common secret names such as `.env`, `.ssh`, `.aws`, `.npmrc`, private keys and Codey/Pi configuration directories are protected. Keep other secrets outside the workspace. System tools and scripts that require additional libraries, file access or network may be unavailable.

When a task needs to read a public HTTPS URL, the model can call `https_read`. The terminal shows the operation, working directory and destination. Type the displayed approval code to allow just that read, or press Enter to deny it. Unanswered requests expire after 30 seconds. The host performs one HTTPS GET for the displayed URL using a public IPv4 address and TLS certificate validation. It accepts bounded text responses and cannot upload files, send credentials, or follow redirects. Shell commands stay offline, including `curl` and `npm install`. `git pull` also needs access to protected Git metadata.

The user can authorize exact hostnames for `https_read` in a selected workspace:

```bash
codey --sandbox workspace-write --workspace /path/to/project --list-domains
codey --sandbox workspace-write --workspace /path/to/project --allow-domain docs.example.org
codey --sandbox workspace-write --workspace /path/to/project --remove-domain docs.example.org
```

Omit `--workspace` to use the current directory. The list starts empty and is stored under `~/.codey/agent/sandbox-network-domains` on the host. A grant uses the canonical workspace directory, so a symlink alias shares that list and another worktree has its own. Exact grants cover every permitted URL path on that hostname. Subdomains and wildcards are excluded. HTTPS, port 443, public IPv4, TLS verification, response limits, and the restrictions on queries and redirects still apply. Removing a grant restores the prompt on the next read.

`/review` streams a read-only review of staged, unstaged, and nonignored untracked text from the root of a local Git checkout. It uses Apple Git (Xcode or Command Line Tools), collects the patch in a separate offline Seatbelt worker and sends it to the selected host model with no tools or conversation history. Press Ctrl+C to cancel. The review does not write a report, change the checkout or index, or feed its patch into later conversation turns. It refuses protected paths, symlinks, hard-linked working files and non-text changes. Collection is limited to 100 changes, 1 MiB per file or Git blob, and 1 MiB of JSON-encoded worker output. Keep other secrets outside the workspace.

The [review budget](../../README.md#review-changes) follows the model's context window. Small reviews stream in one request. Larger reviews show progress and use up to 16 sequential batches and one summary request, each potentially billable. Only the summary or, if unavailable, the individual reports are displayed. The existing 32 KiB RPC and ACP report display limit still applies; truncated output is marked.

The worker uses a scratch Git directory without repository filters, hooks, external diff or host Git configuration. Workspace and Git metadata writes are denied. Review supports standard SHA-1 checkouts, including registered linked worktrees. Current-change review reads the selected checkout’s index and HEAD, along with shared branch refs, objects and excludes from the registered repository.

Use `/review main` to review committed changes from the merge base of the local `main` branch and the selected checkout’s HEAD. The worker reads local refs and objects and ignores staged, unstaged and untracked changes. Supply a local branch name using ASCII letters, digits, dots, underscores, slashes or hyphens. Tags, remote-tracking refs and revision expressions are unavailable.

Use `/review --commit <full-sha>` in the sandbox terminal to review one local non-merge commit against its parent. A root commit is compared with the empty tree. The review-only worker accepts a full 40-character SHA and does not read the workspace index or working files for this target. Native Auto RPC clients can use this target when `get_state.codeyCommitReviewVersion` is `1`. Local sandbox ACP also accepts the same command.

In the interactive sandbox terminal, use `/plan` or `/plan <task>` for read-only inspection and clarification. Plan uses the narrower Seatbelt file worker. Shell, HTTPS approvals, review and worktree commands are unavailable while planning. Ctrl+C cancels the current Plan turn. Use `/plan cancel` to discard the plan and return to the previous sandbox mode. Use `/plan execute` and confirm to return with the plan as context for your next message. Confirmation does not submit an execution request.

Native Auto RPC clients can submit `/review` after checking `get_state.codeyCurrentReviewVersion` or `/review <local-branch>` after checking `get_state.codeyBaseReviewVersion`. Results and notices stay in the client turn. The assistant report carries the sum of usage returned by the model, including any usage returned for an unsuccessful summary. If the review fails or is canceled without a report, there is no assistant usage event. Requests already sent may still incur charges. Other slash commands, extensions, MCP, automatic package or project resource discovery and attachments are unavailable. Codey stops if the Seatbelt launcher or its startup check fails.

Start from the source repository root and use `/worktree` to create a managed checkout from the current HEAD. You can copy the current in-memory conversation or start an empty one. The new checkout does not copy uncommitted files. Browse can switch to another managed checkout, copy its canonical path, or delete it if it is inactive and clean, including ignored and untracked files. Git branches are kept. A failed switch leaves the previous sandbox and conversation active.

The user-only manager runs fixed Apple Git commands under a separate offline policy and checks the source, checkout registration, and private Codey receipt before switching or deleting. It ignores host Git configuration and rejects unsupported local configuration and alternate object databases. Every switched workspace gets a new worker policy and its own existing domain grants. Model tools still cannot access shared Git metadata. A session launched directly inside a linked checkout can edit files. Start at the source repository root to use the manager.

If HEAD tracks protected paths such as `.pi` or `.env`, Seatbelt can refuse checkout creation. The existing conversation stays active and the terminal reports where a partial checkout may remain.

Seatbelt uses Apple's deprecated `/usr/bin/sandbox-exec`. This is an opt-in host-kernel boundary for the tools, with no VM or container resource limits. Validate the target macOS and Node combination before relying on it. A controlled test uses only synthetic paths and a loopback mock model:

```bash
python3 codey/sandbox/macos/integration.py ./codey/bin/codey
python3 codey/sandbox/macos/linked-review.integration.py ./codey/bin/codey
```

The test requires `pexpect`. Ordinary Codey and the Linux Docker sandbox remain available from their existing commands.

## RPC

Run `codey --sandbox workspace-write --mode rpc` from the selected workspace. Stdout carries Pi-compatible JSONL responses and streaming events; diagnostics go to stderr. The available commands are `get_state`, `get_commands`, `get_available_models`, `get_available_thinking_levels`, `set_model`, `set_thinking_level`, `set_session_name`, `prompt`, `abort`, `clear_queue`, `new_session`, `switch_session`, `get_entries`, `get_messages`, `get_last_assistant_text` and `get_session_stats`. Prompts are text-only, with one active turn at a time. Model file and shell calls remain inside Seatbelt. The network approval tool and its domain grants are unavailable in RPC.

RPC stores conversations under the host's private `~/.codey/agent/sandbox-rpc` directory, keyed by canonical workspace. Only regular, private, same-workspace RPC sessions up to 16 MiB can reopen. `--no-session` runs in memory. Startup or protocol errors do not switch to ordinary Codey. T3's launch setup is documented in the [wiki](../../../docs/wiki/Workflow.md#t3-code).

```bash
python3 codey/sandbox/macos/rpc.integration.py ./codey/bin/codey
```

## Native Codey RPC Auto

An opted-in native client launches the real Codey executable:

```sh
codey --sandbox=workspace-write --mode rpc --native-auto --workspace /absolute/project
```

Use the normal Pi JSONL framing. Before opening a turn, send `get_state` and require
`data.codeyNativeAuto` to report `version: 1`, `backend: "seatbelt"`,
`policy: "workspace-write"`, the canonical `workspace`, and `toolsEnabled: true`.
The capability is present only after the Seatbelt startup check and session initialization.
For a catalog probe, add `--no-session --no-tools` and expect `toolsEnabled: false`.
An absent or unexpected capability is a handshake error. A successful handshake with no model
is an authentication or configuration issue.

File tools and model-initiated Bash share the existing Seatbelt policy. Ordinary workspace edits
and offline commands can run inside it. The policy denies tool network access, writes outside
the permitted roots, and access to protected paths. MCP, extensions, manual shell, and
approval or escalation RPCs are unavailable. `abort` cancels the turn and active worker.
The trusted host still handles the model connection and its credentials. There is no model
reviewer in this execution path.

A process with no `--session` exits with status 78 and emits the following single startup frame
when the platform lacks Seatbelt or its preflight cannot establish the boundary:

```json
{"type":"codey_native_auto_unavailable","version":1,"reason":"seatbelt_unavailable"}
```

Codey exits without opening a session or running a prompt. Only a client starting a **new**
conversation may handle this frame and exit status by visibly switching the effective mode to
Supervised and opening its existing supervised transport. Require both the frame and the exit
status, and send no prompt before the handshake. Preserve existing approvals on that transport.
If the client's policy requires OS isolation, stop and show the startup error.
Do not retry a running or denied tool on the host. Workspace validation, authentication,
unrecognized responses, session errors, and transport failures do not authorize fallback.

Auto saves sessions in `~/.codey/agent/sandbox-rpc-auto` scoped to the canonical workspace.
Remember the effective mode with the native session reference. Restore an Auto conversation
with that same mode and workspace. Keep existing ordinary, ACP, and legacy sandbox RPC sessions
on their own transport. Codey does not migrate or downgrade an existing Auto conversation.

## Strict Bot ACP v1

Run `codey acp --probe-bot-capabilities` before configuring a Bot. It exits 0 and prints one JSON object with `protocolVersion: 1`, Node's `platform`, `readOnlySandbox` (`supported` or `unavailable`), `mcpIsolation: "gateway_only"`, `skillsIsolation: "allowlist_only"`, and `reasons` (an empty array on success, otherwise `sandbox_unsupported_platform` or `sandbox_preflight_failed`). The real worker verifies workspace read access, write denial in both Node and Bash, scratch writes, and denial of an outside canary. It needs no model, credentials, or session store.

Launch `codey acp --sandbox=read-only --strict-bot [--allowed-skills-file=<path>]` from the project or set `--workspace` explicitly. Only use the connection if `initialize` reports `agentCapabilities._meta.y3BotStrict` with `protocolVersion: 1`, `sandbox: "read-only"`, `mode: "supervised"` and the same isolation values as the probe. The initialization preflight uses the canonical workspace. Do not fall back to non-strict ACP on error.

Both `session/new` and `session/load` take fresh `mcpServers`, using ACP's `{type: "http", name, url, headers: [{name, value}]}` shape or `[]`. Codey uses MCP Streamable HTTP with an `initialize` handshake; it never discovers servers or loads extensions from disk. Transport headers and MCP session IDs stay inside the host adapter. Gateway denials are reported as failed tool calls without reconnecting or retrying the call. Plan and review are not supported in this mode.

## Strict Bot ACP v2 (writable)

The probe adds a `strictWritable` object without changing any v1 fields. Look for `protocolVersion: 2`, `status: "supported"` and `runtimeModes: ["approval-required"]`. The v2 worker must write a workspace canary and be denied external writes, Git writes, and a loopback connection. This check loads no model and does not contact a server.

```sh
codey acp --strict-bot --strict-bot-protocol=2 --sandbox=workspace-write \
  --bot-runtime-mode=approval-required --workspace=/absolute/canonical/project
```

Standard ACP still negotiates protocol version 1. Require `agentCapabilities._meta.y3BotStrict` to attest protocol 2, the canonical workspace, `runtimeMode: "approval-required"`, and `approval: "acp_request_permission_once"`. Codey preflights that workspace again during initialization; it does not fall back. A linked worktree is accepted only with its Git directories outside the workspace. Symlinked Git metadata and hard-linked workspace files are rejected.

Each `edit`, `write`, `bash`, and MCP tool call sends its actual input in ACP `session/request_permission`. Only `allow_once` can execute a call. Rejecting, cancelling, disconnecting, or not answering within two minutes leaves the call unexecuted. `read` and `ls` do not ask. Approvals cannot expand the workspace, enable network access for the worker, or open Git and protected credential paths. No client filesystem or terminal calls are used.

Optionally add `--bot-mcp-gateway=https://gateway.example`. This must be an origin with no credentials, path, query, or fragment. Only HTTP MCP servers on that exact origin at `/mcp` or `/mcp/up/<name>` are accepted; redirects are not followed. Without a gateway, send `mcpServers: []`. Pass `--allowed-skills-file=<path>` to allow explicit Skills. Use a private regular file (mode 0600) outside the workspace. For a Skill inside a writable root, include a trusted `sha256` (64 lowercase hexadecimal characters) alongside `name` and `path`. A SKILL.md may contain up to 128 KiB (including frontmatter; frontmatter remains limited to 8 KiB). The expanded skill text is also limited to 128 KiB. Codey verifies any supplied digest and refuses to start if the bytes do not match. The selected definitions are frozen at launch; writing a new Skill or extension in the workspace does not load it. Versioned macOS release archives include the native process cleanup helper; source installations use the macOS Command Line Tools (or Xcode) to build it.

After `npm ci --ignore-scripts` and `node codey/hydrate-model-data.mjs`, run the real Seatbelt integration with `python3 codey/sandbox/macos/strict-bot.integration.py codey/bin/codey` for v1 and `python3 codey/sandbox/macos/strict-bot-writable.integration.py codey/bin/codey` for v2. Both the model and the MCP gateway in the tests are local mocks.


## Strict Bot ACP v3 (permission modes)

The probe additionally reports `strictPermissions` with protocol 3 and `permissionSemantics: "workspace_bound"`. Existing v1 and v2 attestations do not change. A v3-aware host checks `status: "supported"`, chooses one advertised mode, and passes it as the explicit launch ceiling:

```sh
codey acp --strict-bot --strict-bot-protocol=3 --sandbox=workspace-write \
  --bot-runtime-mode=auto --workspace=/absolute/canonical/project
```

| Mode | File edits | Offline bash | Authorized MCP |
| --- | --- | --- | --- |
| `approval-required` | Ask | Ask | Ask |
| `auto-accept-edits` | Auto | Ask | Ask |
| `auto` | Auto | Auto | Ask |
| `full-access` | Auto | Auto | Auto |

The host must verify protocol 3, the canonical workspace, `approval: "bounded_permission_modes"`, `permissionSemantics: "workspace_bound"`, and the requested `runtimeMode` before sending a prompt. The ACP permission mode extension advertises only the modes up to the launch ceiling; `setMode` cannot elevate above it. A new or reopened session uses the explicit host launch policy, not approvals serialized in old history. Reloading the current session preserves its current lowered mode. V3 shares the v2 host-owned session directory, with fresh MCP authorization on each load.

All four modes retain the exact v2 Seatbelt workspace scope, Git/credential protection, offline worker, fixed Skills and gateway-only MCP allowlist. `auto` is deterministic for sandbox-local operations, not an AI approval reviewer. `full-access` means no per-call prompts **within the authorized Bot scope**, not an unrestricted host shell. The v1 read-only mode remains separate. Do not use a non-strict ACP fallback when the capability or attestation is missing.

## Strict Bot ACP v4 (Host Full Access)

This is a separate, user-granted macOS capability, not an escalation of v3. Check that the probe's `strictHostAccess` object reports protocol 4, `status: "supported"` and `runtimeModes: ["full-access"]`; otherwise do not launch. A probe failure lists the reason and advertises no modes.

```sh
codey acp --strict-bot --strict-bot-protocol=4 --bot-access-scope=host \
  --bot-runtime-mode=full-access --workspace=/absolute/canonical/project \
  --bot-mcp-gateway=https://gateway.example --allowed-skills-file=/private/path/allowed.json
```

Do not pass a `--sandbox` or Plan flag. Standard ACP still negotiates version 1. Verify `agentCapabilities._meta.y3BotStrict` against the grant and canonical workspace before using the connection:

```json
{
  "protocolVersion": 4,
  "accessScope": "host",
  "permissionSemantics": "host_full_access",
  "runtimeMode": "full-access",
  "workspace": "/absolute/canonical/project",
  "backend": "darwin-host-managed",
  "mcpIsolation": "gateway_only",
  "skillsIsolation": "allowlist_only",
  "hostNetwork": "allow",
  "localDevices": "allow",
  "workerNetwork": "deny",
  "httpMcp": true
}
```

Host bash runs in the bound workspace as the current OS user, with normal host file, network, and device permissions. Structured file tools can access host files but run without network. The shell's Seatbelt tag is for cleanup, not workspace confinement: Codey reaps inherited processes, including those that leave the process group. Cancel stops the current turn; closing the session or ACP process ends the grant. Codey cannot undo commands or stop unrelated services that receive requests over the host network. To switch back to workspace isolation, close and launch the appropriate earlier protocol; never fall back to non-strict ACP.

For both `session/new` and `session/load`, send at least one explicit HTTP MCP route on the bound gateway. Only the v2 gateway routes are accepted; host shell network access does not enable MCP discovery or additional MCP transports. Supply a private Skills manifest outside the workspace, using `[]` if no Skills are granted. Every entry requires a trusted SHA-256 digest, even if its file is outside the workspace. The verified launch snapshot and both 128 KiB limits apply.

Run the local mock integration with `python3 -u codey/sandbox/macos/strict-bot-host.integration.py codey/bin/codey`. Append an absolute `adb` path to also run a read-only `adb devices -l` through the v4 shell.
