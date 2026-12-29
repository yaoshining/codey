# DevEco native provider

Status: **working in-process Huawei DevEco integration**, using DevEco Code's
own Huawei-account login (tempToken → JWT → jwToken/check). The wire protocol
matches the public [opencode-deveco](https://github.com/wenyinos/opencode-deveco)
project, which has been verified to reach Huawei's DeepSeek models after a
Huawei-account sign-in. Codey runs the same protocol inside its own provider —
no ACP, no sidecar proxy, no imported DevEco Code credentials.

## Quick start (Codey 0.2.1+)

1. In Codey, run `/login` and choose **Huawei DevEco** (or run
   `codey auth login deveco`).
2. Sign in to your China-region Huawei account in the browser.
3. Codey requests the authorized model catalog from the fixed Huawei gateway.
   Use `/model` (or `codey --list-models deveco`) to select an available model.
   For Y3 ordinary RPC discovery, use Codey 0.2.2 or newer and refresh the
   Codey provider after normal Codey login. The passive
   Codey ACP discovery reads the cached `deveco/<model-id>` entries; ordinary
   Y3 RPC discovery merges the offline `--custom-provider-catalog` v1 inventory.
   Neither probe initiates Huawei OAuth or a catalog network request. If no models appear,
   renew login or refresh the catalog in ordinary Codey and re-probe.

No environment variable, separately deployed proxy or ACP process is needed.
Only authenticated catalog entries with supported model IDs, text input, sane
context and output limits are listed. Unadvertised reasoning levels are not
invented. Unknown pricing is shown as `pricing unknown`; the numeric zero
accounting sentinel is not a price or a claim of free usage. Token usage can be
shown, but the actual charges/credits depend on Huawei's service and account.

If an older custom gateway was saved with the ID `deveco`, native Huawei DevEco now reserves that ID. Codey retains the old private profile and warns at startup and in the provider manager. To use the custom gateway again, in ordinary Codey use `/provider` → **Add provider**, choose a different unused provider name, and enter the original gateway settings and credentials. Codey never automatically renames or deletes the old profile, changes the native Huawei login, or rewrites historical sessions.

## Optional advanced profile

For operators who require a narrower allowlist, explicit price estimates or a
custom approved Huawei gateway, set `CODEY_DEVECO_OAUTH_PROFILE` to a JSON
object. Endpoints default to the public DevEco gateway the community project
uses (`https://cn.devecostudio.huawei.com`); the model allowlist is required in
this mode. An old explicit profile's credentials and cache are not reused in
normal automatic discovery mode: remove the variable and sign in again when
switching. No default subscription entitlement or free usage is claimed.

Required fields:
- `models`: approved model capability records (id, name, reasoning, input,
  contextWindow, maxTokens and cost/input/output/cacheRead/cacheWrite).
  Model discovery intersects the server response with these known
  capabilities instead of inventing limits, and the catalog only narrows them.
  List the models you accept (for example the channel's
  `DeepSeek-V4.1-Flash-1214`). Set cost to zero only when the verified service
  terms authorize zero-cost usage.

Optional fields (defaults match the opencode-deveco project):
- `loginBaseUrl` (default `https://cn.devecostudio.huawei.com`), `authPath`
  (default `console/DevEcoIDE/apply`), `tempTokenCheckPath` (default
  `authrouter/auth/api/temptoken/check`), `jwtTokenCheckPath` (default
  `authrouter/auth/api/jwToken/check`): the Huawei-account login endpoints.
- `appId` (default `1008`): the Huawei login page application id.
- `site` (default `CN`), `callbackPorts` (default `[10101, 34567, 34568,
  34569, 34570]`): login-site and loopback callback ports.
- `modelBaseUrl` (default `https://cn.devecostudio.huawei.com/sse/codeGenie/maas/v2`):
  the OpenAI-compatible chat endpoint.
- `catalogFormat`: `deveco-model-config` (default) or `openai`.
- `catalogEndpoint` (default `https://cn.devecostudio.huawei.com/codeGenie/modelConfig`):
  the dynamic model list. Only defaults when the gateway uses the DevEco
  defaults; a custom host must name its own.
- `queueEndpoint` (optional, default `https://cn.devecostudio.huawei.com/sse/codeGenie/exitSessionQueue`):
  the same-origin session queue-release endpoint.

Login is DevEco Code's own OAuth: Codey starts a loopback callback server,
opens `console/DevEcoIDE/apply` with the port, `appid` and a per-login
`clientSecret`, and the browser returns a `tempToken` plus `siteId`. A
`tempToken` is exchanged for a JWT, and `jwToken/check` issues the short-lived
gateway access token (30 minutes). Refresh calls `jwToken/check` with the
stored JWT. Only China-site (`siteId=1`) and China-region (`nationalCode=CN`)
accounts are accepted, matching the community gate. The credential stores the
JWT (as the refresh token), the gateway access token, the account id, country
and real-name status. `toAuth` refuses an account that has not completed
HUAWEI real-name verification, which the upstream otherwise fails opaquely.

The native Pi transport requests SSE with Codey's own client identity; opaque,
login-scoped session and chat identifiers remain stable across turns, with a
unique task identifier per logical request. Replay requests disable
continuation. For an initial, explicit `ModelServiceRateLimit` business error
(HTTP 200, SSE 403), the adapter preserves the wire status and maps the error
to Pi's existing bounded 10/20/30-second retry framework. It never retries an
already-started response or converts unrelated 401/403 errors. An initial
explicit `OverLimitRequestBody`/400 is mapped to a non-retryable context-length
error. OAuth exchange, catalog and initial inference refusals report the
original HTTP status plus recognized business codes/types when supplied. Error
bodies and server-provided prose are not printed. An SSE permission or credit
refusal is not a transport HTTP 401 and must not trigger a login refresh. The
in-process adapter converts developer messages to system messages, uses and
clamps the gateway's `max_tokens` field, removes incompatible OpenAI
cache/store fields, and preserves forced tool intent by sending `required`
with the selected tool only. A nonexistent selected tool is an error.
Reasoning-capable models request a distinct `reasoning_content` stream via the
chat template, preserving an explicit caller setting. Optional
`reasoningEfforts` in the approved model metadata narrows the levels actually
declared by the DevEco catalog; the adapter maps a requested level to a known
advertised tier (weaker on ties). Explicit off requests are not promoted to a
more expensive level. Literal assistant message text is preserved. The request
uses the real Codey user-agent, suppresses untrusted agent/project affinity,
and does not opt into service improvement telemetry.

Use Codey's `/login` (or `codey auth login deveco`) to sign in to the Huawei
account in a browser. Credentials are owned by Codey's existing OAuth
credential store and bound to the exact login and gateway configuration.
Catalog cache entries are bound to the login instance. Codey's normal Pi
stream and tool loop handle ordinary text/tool output.

## Protocol comparison

Compared against [opencode-deveco `93eb424`](https://github.com/wenyinos/opencode-deveco/tree/93eb4242a400edce1be0878da3333b1801583f48).

| Area | Community implementation | Codey behavior |
| --- | --- | --- |
| Login and renewal | `auth-login.ts`: browser returns a temporary token, exchanged for a JWT; a client-specific check endpoint issues and refreshes gateway tokens. Region and real-name checks are tied to that flow. | Same tempToken → JWT → jwToken/check protocol, in-process. China site and China-region account are enforced; unverified real-name accounts are refused at `toAuth` with a clear message. |
| Catalog and inference | `models.ts`, `proxy.ts`: bearer-authenticated `modelConfig`, plus streaming `POST …/chat/completions` under the model API prefix. The catalog uses version query parameters; chat includes community client/product headers. | Same nested catalog and OpenAI-style SSE framing. Send Codey's own identity, not the community app id, version fingerprint, or credentials. |
| Conversation | `proxy.ts`: `Session-Id` and `Chat-Id` associate turns; `x-deveco-task` identifies the request. | Keep session/chat stable per Codey session, model and login; keep task stable on retry. Do not send project or parent identity. Replay uses no session affinity. |
| Request and tools | `openai-normalize.ts`: system role, `max_tokens`, named tool translated to `required` with one declaration; `models.ts` advertises tools when `tool_call_mode` is `tool_calls`. | Same request mappings; Pi consumes streamed `tool_calls` and submits standard `tool` results. |
| Reasoning | `models.ts`, `openai-normalize.ts`: advertised levels/default, nearest tier, separate reasoning channel; the community reports some models ignore off. | Intersect advertised tiers with configured bounds and prefer the weaker tie. Keep literal assistant content; separate `reasoning_content` from the answer. |
| Rate limits | `proxy.ts`, `upstream-error.ts`: local concurrency gate, polling for queue-wait hints, and typed credit/model/queue failures. | Use Pi's bounded retries only for the explicit early SSE capacity signal; do not infer safe replay from queue message text. Credit/permission failures are distinct from rate limiting; no retry after output starts. |
| Cancellation | `proxy.ts`: cancel the upstream stream when the local caller disconnects and release its server queue slot. | Abort upstream fetch/reading; optionally send one release for the aborted request to the exact approved same-origin endpoint. No sidecar or local inference proxy. |

## Live acceptance

Use an empty temporary `HOME`, temporary `CODEY_CODING_AGENT_DIR` and an empty
working directory. Test default discovery with no profile variable set. Use `codey auth login deveco`
and consent to the Huawei account in a browser; never reuse an existing
Huawei/DevEco token file. Verify the refresh grant using the newly issued
credential, then check the authenticated catalog (`codey --list-models deveco`).
Select an authorized model and verify a streamed text turn followed by a tool
call against a synthetic fixture and a final response after the tool result.
Use `--no-session --no-mcp` and do not expose real project files to the model.
Record the stage, HTTP status and business code/type on failure; do not record
tokens, callback URLs, or raw response bodies. Remove the temporary home,
session files, credential store and logs on exit; leave the user's existing
files untouched.

Live verification still requires a China-region Huawei account that meets the
service's real-name and entitlement requirements; the community project's
success is evidence the protocol works, not that a specific account is
entitled to model access.
