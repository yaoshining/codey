# Codey Changelog

Codey has its own [Semantic Versioning](https://semver.org/) independently of the embedded Pi runtime. `codey --version` displays the Codey version; `codey --pi-version` displays the pinned Pi version. Releases use `codey-vMAJOR.MINOR.PATCH` tags. Increment PATCH for compatible fixes, MINOR for meaningful new capabilities (including incompatible changes while 0.x), and MAJOR for stable breaking changes. Update `codey/version.mjs` and this changelog together before tagging. Never overwrite a released tag or asset.

Unreleased
----------

## 0.4.0

### Added

- `codey update` installs verified official Codey releases on macOS, Linux and Windows. `codey update --check` reports availability without downloading assets. Self-update preserves previous releases and user data and never updates Pi. Use `codey update-resources` for explicit extension or model catalog updates.

## 0.3.0

### Security

- Update bundled production WebSocket and glob-matching dependencies (`ws` 8.23.4, `minimatch` 11.0.25, `@isaacs/nonrecursive-glob-match` 1.1.14, `brace-expansion` 5.1.6) to address upstream denial-of-service advisories; regenerate both locked dependency trees.

### Added

- Strict Bot ACP v4 explicitly authorized macOS managed-host full access, separately detected from the existing workspace-bound v1–v3 modes. Host capability preflight verifies both inherited process identity and actual termination of a marked detached descendant before advertising support. Structured file tools remain offline, MCP is gateway-only, Skills remain digest-pinned, and cleanup failures fail closed.

### Fixed

- Classify strict Bot ACP MCP initialization, discovery and transport failures as typed, sanitized `-32010` startup errors rather than missing model credentials (`-32000`); use `-32011` for an unavailable model or empty catalog. Failed session setup preserves the previous session, cleans up attempted MCP clients, and allows retry without falsely prompting for login. Streamable HTTP resolves the matching SSE response without waiting for the stream to end.

## 0.2.2

Fixes passive Y3 model discovery while retaining the native DevEco login and Pi 1.12.0 runtime.

### Fixed

- Include the native Huawei DevEco login-bound model cache in the existing offline `--custom-provider-catalog` v1 inventory used by Y3's ordinary Codey RPC discovery. The no-extensions RPC probe remains unchanged; Y3 can merge the cached DevEco models with its regular inventory after the user signs in through Codey. The v1 provider display label is `DevEco` (identifier-safe); the full Huawei DevEco label remains available in Codey and ACP. This preserves Y3's strict catalog decoder and prevents a single invalid label from hiding other custom providers. Discovery does not execute extensions, open a session, refresh credentials, query the gateway, or expose tokens. A conflicting legacy custom `deveco` profile remains private and intact; Codey warns about the reserved native ID and directs the user to add the custom gateway under another unused ID through `/provider`. A renewable but expired access token does not hide previously discovered models; logout, login/profile mismatch, an invalid cache or an expired refresh JWT hides the entry until the user signs in or refreshes in normal Codey.

## 0.2.1

Simplifies the existing native Huawei DevEco integration; the embedded Pi runtime remains 1.12.0.

### Fixed

- Huawei DevEco is available in `/login` by default. After the user's browser consent, Codey automatically discovers the authenticated model catalog without an environment profile. Explicit `CODEY_DEVECO_OAUTH_PROFILE` remains an optional operator allowlist with tighter capability limits and local pricing estimates. Existing 0.2.0 profile-based users switching to default discovery should sign in once again.
- Validate authenticated catalog IDs, limits, modalities and reasoning tiers, isolate the cache by login and gateway, and bind model transport to the current login's credential. Unknown catalog pricing is labeled clearly; local accounting is not an assertion of actual charges or free usage.
- Preserve the passive Y3 Codey model discovery path: a normal Codey login writes the catalog and subsequent Y3 refresh exposes `deveco/<model-id>` without environment variables, extra ACP providers, a proxy or another OAuth request.

### Release infrastructure

- Ordinary pull requests and merges run code and installer checks but skip the five-platform release archive build, publishing and website synchronization. Formal version tags run the release pipeline.

## 0.2.0

Codey adds an independently configurable native Huawei DevEco provider and a redesigned interactive terminal. The embedded Pi runtime remains 1.12.0.

### Added

- Opt-in Huawei DevEco native OAuth login, authenticated model discovery, streaming text and tool calls in Codey's own process. No ACP or separate proxy is needed. Configure an approved `CODEY_DEVECO_OAUTH_PROFILE` before `codey auth login deveco`; availability and account entitlement depend on the configured service. See [DevEco provider configuration](docs/deveco-provider.md).
- A refreshed interactive terminal with welcome view, input, status bar, tool summary, task progress, `/tasks`, `/codey-model`, and `$` skill completion. Set `CODEY_TUI=0` to retain the native appearance. `/exit` is an alias for `/quit`.
- Model-context-aware `/review`: reviews fit in one request where possible, or are split into bounded batches and summarized. The UI reports progress and incomplete reviews. Large reviews may make multiple billable requests; cross-batch findings are not guaranteed.

### Fixed

- Codey-branded OAuth callback pages, leaving standalone Pi branding intact; DevEco registration is available to early CLI authentication commands as well as normal terminal sessions.
- Validate credential/profile binding locally before no-refresh authentication status or credential access; isolate distinct login instances, constrain callback size, and redact upstream HTTP/SSE errors without replaying a started response.
- Preserve explicit disabled reasoning and only expose approved/discovered reasoning tiers; unavailable or empty intersections do not turn on thinking.
- Preserve review hunk positions, short-terminal menu navigation, and image-conversion failure messages.

### Release infrastructure

- Publish five platform-specific CI-built archives with SHA-256 manifests; sync verified formal release metadata and immutable Changelog entries to the website after publication. Merge to main alone does not trigger a release.

## 0.1.1

Synchronizes the embedded runtime to [Pi 1.12.0](https://github.com/earendil-works/pi/releases/tag/v1.12.0) (upstream commit `145f6b3`). The Codey version, settings, sessions and strict Bot protocols remain independent.

### Fixed

- Update `semver` to 7.8.6 to address the upstream moderate ReDoS advisory ([GHSA-rfgr-cjwv-66j6](https://github.com/advisories/GHSA-rfgr-cjwv-66j6)).
- Preserve accurate Bash completion/timeout reporting when a shell exits during process setup.
- Keep original remote files intact if cancellation occurs before a staged write commits; preserve partially staged changes during pre-commit formatting.
- Clarify Google AI Ultra reauthentication messages and retain upstream Radius MCP login and configuration improvements.

### Changed

- Synchronize published Pi runtime packages and model metadata, retaining Codey's ACP v3, 128 KiB Skills, workspace trust, `.codey/` configuration, MCP, review and versioned release installers. Existing desktop app sources remain unchanged; upstream Chord internals follow the released runtime.
- Keep version-pinned platform packages, checksum manifests and installation compatibility; no automatic user-data migration.

## 0.1.0

First published Codey release. Based on Pi 1.11.0.

### Added

- Independent Codey CLI, settings, trust, model providers, sessions and Pi-compatible `codey-t3` entry without replacing stock Pi.
- Native task lists, structured questions, planning, review, Git worktrees, and workspace trust controls.
- MCP configuration, OAuth, provider model discovery and Y3 cross-provider integration.
- macOS strict Bot ACP: read-only (v1), supervised write (v2), and v3 permission selections for supervised, auto-accept edits, automatic offline commands, and full access within the authorized Bot workspace. Gateway-only MCP, Skills allowlists, explicit permission ceilings, cancellation and revocation remain enforced.
- Platform-specific CI-built release archives for macOS arm64/x64, Linux arm64/x64 and Windows x64, with locked production dependencies and pinned model metadata. Release installation no longer fetches Git source or runs npm install. macOS packages include a native process cleanup helper, avoiding compiler startup during strict Bot sessions.
- SHA-256 manifest, version-pinned release installers, relocated archive and installed CLI smoke checks before publication.

### Improved

- Prefer `.codey/` project configuration with legacy `.pi/` fallback without migrating user files.
- ChatGPT/Codex models and supported speed and reasoning selections, alongside other configured model providers.
- Strict Bot Skill authorization now accepts SKILL.md up to 128 KiB, including larger DevEco Skills; named validation errors and SHA-256 pinning remain intact.
- Preserve existing Codey/Pi data, previous installed revisions, and ordinary ACP compatibility during upgrades.

### Platform and integration notes

- Node.js 22.19 or newer is required; native Windows x64 uses the ordinary Codey provider. Strict Bot Seatbelt capabilities are macOS-only and fail closed elsewhere.
- Y3 must read the new `strictPermissions` v3 capability to expose the additional Bot permission selections. Larger strict Skills also require the corresponding Y3 allowance increase.
