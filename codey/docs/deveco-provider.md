# DevEco native provider feasibility prototype

Status: **not a working public DevEco subscription integration**. Huawei's
[DevEco CLI source](https://gitcode.com/openharmony-sig/deveco-cli/blob/develop/README.md#workflow-运行)
contains a direct HTTP SDK route for its own OAuth identity. It does not
document third-party Codey access to that subscription. A separately authorized
client and model service scope/endpoint are required before live verification.
The DevEco CLI source license does not by itself establish service entitlement.

The prototype registers a native openai-completions provider (not ACP and not a
DevEco Agent subprocess), only when the host sets CODEY_DEVECO_OAUTH_PROFILE to
a JSON object describing an approved OAuth client. No default client identifier,
scope, token endpoint, model service URL or model name is supplied. Do not copy
DevEco Code token/auth/key files, embed another product's application identity,
or assume that a successful Huawei Account login grants free model access.

Required fields:
- clientId: your approved public OAuth client for model service access.
- scope: service-approved scopes; account-identity scopes alone are insufficient.
- authorizationEndpoint, tokenEndpoint: approved HTTPS Huawei URLs for the
  OAuth Authorization Code + PKCE route.
- redirectUri: exact registered HTTP 127.0.0.1 loopback callback with port/path.
- modelBaseUrl: approved HTTPS Huawei OpenAI-compatible model service.
- models: approved model capability records (id, name, reasoning, input,
  contextWindow, maxTokens and cost/input/output/cacheRead/cacheWrite).
  Model discovery intersects the server response with these known
  capabilities instead of inventing limits. Set cost to zero only when the
  verified service terms authorize zero-cost usage.

- catalogFormat: `openai` (default) or `deveco-model-config` for the nested
  DevEco gateway catalog contract. The latter requires catalogEndpoint, the
  exact approved HTTPS Huawei modelConfig URL; no default application or
  version identity is assumed. Catalog capabilities only narrow approved
  metadata, and an invalid response never registers new models.
  The native Pi transport requests SSE with Codey's own client identity;
  opaque, login-scoped session and chat identifiers remain stable across turns,
  with a unique task identifier per logical request. Replay requests disable
  continuation. For an initial, explicit `ModelServiceRateLimit` business
  error (HTTP 200, SSE 403), the adapter preserves the wire status and maps
  the error to Pi's existing bounded 10/20/30-second retry framework. It never
  retries an already-started response or converts unrelated 401/403 errors.
  An initial explicit `OverLimitRequestBody`/400 is mapped to a non-retryable
  context-length error. The in-process adapter converts developer messages
  to system messages, uses and clamps the gateway's `max_tokens` field,
  removes incompatible OpenAI cache/store fields, and preserves forced tool
  intent by sending `required` with the selected tool only. A nonexistent
  selected tool is an error, not permission to call an arbitrary tool.
  Reasoning-capable models request a distinct `reasoning_content` stream via
  the chat template, preserving an explicit caller setting. Optional
  `reasoningEfforts` in the approved model metadata narrows the levels actually
  declared by the DevEco catalog. The adapter maps a requested level to a known
  advertised tier (weaker on ties); a disjoint declaration is rejected and does
  not reappear from cache. Explicit off requests are not promoted to a more
  expensive level; whether the gateway honors disabled thinking requires live
  verification. Literal assistant message text is preserved. The request uses
  the real Codey user-agent, suppresses untrusted agent/project affinity, and
  does not opt into service improvement telemetry.
  Architectural reference: [opencode-deveco](https://github.com/wenyinos/opencode-deveco),
  reviewed for the documented wire protocol; this implementation does not
  incorporate its source code or its proprietary-client login assumptions.
- queueEndpoint (optional): separately approved exact same-origin HTTPS
  session cancellation endpoint. On user abort, the provider sends at most
  one best-effort cleanup request using its own current session/task,
  with a five-second deadline. No guessed queue endpoint or shared-session
  cleanup. No extra local proxy, ACP subprocess, impersonated client identity
  or credential import is needed for this transport.

Use Codey's /login to authorize the configured application in a browser.
Credentials are owned by Codey's existing OAuth credential store. The token
exchange and catalog requests reject redirects, bind credentials to their exact
client/scope/gateway, and never use DevEco Code credentials. Catalog cache entries
are bound to the login instance. Codey's normal Pi stream and tool loop handle
ordinary text/tool output. No real subscription, live API call, model
entitlement, usage, or strict Bot permission acceptance is claimed by mocked tests.

Before activation in production:
1. Obtain Huawei's documented third-party model access and approved client.
2. Verify actual consent, callback, refresh, expiry/revocation, and account change.
3. Verify the approved catalog endpoint, text streaming, tool calls, errors, rate limits, cost/usage, and
   model-specific capability metadata against an authorized account.
4. Verify Codey's ordinary native CLI flow on the real provider; do not claim
   public support until these gates pass. No ACP process is used in this task.
