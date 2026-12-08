---
title: MCP server
sidebar_position: 9
---

# MCP server

Routerly's `mcp` module exposes the gateway's own management API as tools to
[Model Context Protocol](https://modelcontextprotocol.io/) clients: Claude
Code, Claude Desktop, Codex, ChatGPT Desktop, OpenCode, OpenClaw, Cursor, Cline,
Zed, and any other MCP-compatible client. It lets an agent inspect and, for a small write set, adjust Routerly
directly from the conversation, without a human going through the CLI or
dashboard.

This is a distinct surface from the LLM Proxy (`/v1/*`, `/anthropic/*`):
`/mcp` never forwards a request to an upstream LLM provider. It only reads
and writes Routerly's own configuration and usage data.

To wire a specific client to it, see
[Guides: Connect an MCP client](../guides/mcp-clients.md).

---

## MCP is personal

An MCP token belongs to a **user**, not to a router. Connecting a client to
Routerly is the same act as logging into the dashboard: the client acts as
you, and it can never do more than your role lets you do. Reading needs
nothing else; changing configuration also needs a token whose scope names the
permission (see [Write tools need an explicit scope](#write-scope)).

| | |
|---|---|
| **Owner** | The user who created it. Each user manages their own tokens. |
| **Prefix** | `sk-rt-mcp-…`, distinct from the `sk-rt-…` router tokens used by the LLM Proxy. |
| **Storage** | SHA-256 hash only, on the owner's user record. The raw value is shown once at creation and is never retrievable afterwards. |
| **Grants** | The token's scope intersected with the owner's role, resolved at call time; without a scope, every permission of the role, for read tools only. Change the role, and every token of that user changes with it. |
| **Expiry** | Optional. An expired token is rejected with `401`, it is not deleted. |
| **Revocation** | Immediate: revoking a token stops every client using it on the next call. |

Create and revoke tokens from the dashboard's
[Profile: Access tokens tab](../dashboard/profile.md#tokens-tab) or with
[`routerly token`](../cli/commands.md#routerly-token).

:::note Upgrading from an earlier version
Before 0.4.0, `/mcp` was authenticated by a **router token** carrying the
`mcp` and `mcp:write` scopes, and the tool browser was a gateway-wide page
gated by the `mcp:read` permission. Those scopes and the `mcp:read` /
`mcp:manage` permissions no longer exist: they are dropped from roles and
tokens automatically on first start after the upgrade. A client still
authenticating with a router token gets `401` and must be re-pointed at a
personal MCP token.
:::

---

## Transports

Two transports ship, both authenticated by the same personal MCP token:

| Transport | Endpoint | Use case |
|-----------|----------|----------|
| **Streamable HTTP** | `POST /mcp` | Remote MCP clients, JSON-RPC 2.0 over HTTP, `Authorization: Bearer sk-rt-mcp-…` |
| **stdio** | `routerly mcp serve` | Local desktop clients that spawn a subprocess and speak MCP over its stdin/stdout |

The stdio transport is a local wrapper: `routerly mcp serve` resolves an MCP
token, then spawns the Routerly service binary with `ROUTERLY_MCP_STDIO=1`
and `ROUTERLY_MCP_TOKEN=<token>` set, which starts only the stdio server on
that token owner's identity. See
[CLI: `routerly mcp`](../cli/commands.md#routerly-mcp) and
[Reference: Environment variables](../reference/environment-variables.md#mcp-server-variables).

For any client, `routerly mcp connect <client>` (and the dashboard's token
page) prints the exact configuration snippet with your service's address.
Clients that speak only stdio but sit on another machine — Claude Desktop —
bridge the HTTP endpoint through `mcp-remote`; see
[Guides: Connect an MCP client](../guides/mcp-clients.md).

Both transports run the exact same tool registry and the exact same
permission checks, so a tool call behaves identically whichever transport it
arrives on. One difference of note: HTTP resolves the token on every request,
while stdio builds its tool list once at startup, so a role change reaches the
list of a running stdio session only after a restart. Tools that go through the
management API (below) resolve the token again on every call, so a revocation or
a demotion reaches them at once.

### How tools reach Routerly

Tools such as `get_router_config`, `list_profiles` and `get_profile` call the
management API inside the service, with the identity of your token: the same
permission checks, router assignment and rules as an
[API token](../api/management.md#personal-access-tokens) (no sign-in, personal
or first-run routes). Nothing goes over the network, and one MCP call is
recorded as one use of the token.

---

## Permissions

There is no MCP-specific permission. Each tool declares the ordinary
dashboard permission it needs, and the caller's role and token scope decide:

- `tools/list` returns only the tools the token can call. A tool it cannot use
  is not advertised at all.
- `tools/call` applies the same rule again and returns an `isError` result if
  it fails. Filtering and enforcement are independent, so an under-permissioned
  client can never reach a handler. Every refused call is recorded in the audit
  log as `mcp:<tool>` with result `forbidden` and the reason (`no_permission` or
  `needs_scope`).

### Write tools need an explicit scope {#write-scope}

A tool that changes configuration (`create_router_token`, `update_router_config`,
`reorder_router_models`, `set_router_quota_last_resort`, `set_router_fixed_effort`, `set_router_quota_consumption_alert`, `set_usage_alerts`,
`set_router_cache_settings`, `set_auxiliary_requests`, `set_routing_models`, `set_summary_fallback_models`, `set_inertia_policy`, `set_connection_quota_cost`, `resume_connection`, `set_quota_weights`, `set_model_kind`, `revert_config_change`, `set_profile_policy`, `set_router_profiles`, `update_profile`, `update_settings`) is listed and callable only when the token **has a scope** and that scope contains
the tool's permission (and your role still holds it). A token without a scope
only reads, whatever your role is. Create a token for writing with:

```bash
routerly token create agent --for mcp --scope router:read,token:write
```

or in the dashboard, **Profile → Access tokens → New token**, use *MCP*, tick
**Limit to some of my permissions** and include the write permissions. The token
`routerly mcp test` and `routerly mcp serve` create for themselves has no scope:
pass `--token` (or set `ROUTERLY_MCP_TOKEN`) to write.

:::note Upgrading
Until this release a token without a scope could create router tokens. On the
first start after the upgrade, unscoped MCP tokens whose owner holds
`token:write` keep `create_router_token` (`legacyWriteTools` on the token,
shown in the token list; `users.json` is backed up first). It ends when the
token is revoked and cannot be given to another token. The other write tools
are not kept: `toggle_model` (since removed) flipped a flag routing did not read, and
`reorder_router_models`, `set_router_quota_last_resort`, `set_router_quota_consumption_alert`,
`set_router_cache_settings` and `set_connection_quota_cost` arrive in this same release. Tokens created from now on need a scope for every write tool.
:::

| Caller | Read tools | Write tools |
|--------|------------|-------------|
| Admin, operator | every tool their permissions cover | only with a token scoped to `token:write` / `router:write` / `connections:manage` (plus `optimizers:manage` for `inhibitCacheRewrites`) |
| Viewer | every read tool | never |
| Custom role | the read tools of its permissions | with the permission **and** a scope naming it |

See [Dashboard: Users & Roles](../dashboard/users-and-roles.md) for the
permission catalogue, and `routerly mcp tools --token-id <id|name>` for the
exact list of one token.

### Router scope

Router-scoped tools take an optional `routerId` (id or name) and resolve it
against the routers the owner can reach: the user's assigned routers, plus
any router they are a member of, or every router when the user is scoped to
none. When exactly one router is reachable, `routerId` may be omitted. A
router outside that set is reported as not found, so it is
indistinguishable from one that does not exist.

---

## The built-in tools

Routerly ships 42 built-in tools, 24 read and 18 write. A tool only appears in
the registry when its backing module is bootstrapped: for example
`get_metrics_snapshot` is absent if the observability module is not running
on that instance.

### Read tools

| Tool | Permission | Does |
|------|------------|------|
| `list_models` | `model:read` | Lists the models configured on the gateway (id, provider, context window, `enabled`, `status`: `enabled`, `disabled`, `new` or `unavailable`, `kind`: `chat`, `embedding` or `decision`). Optional input `kind` keeps only the models of that kind. No secrets. |
| `get_model` | `model:read` | Gets one configured model by id, with its `kind`. No secrets. For a quota model, `get_model` and `list_models` add `quota`: `reason` (`subscription`, `flag`, `declared-window`) and either `pricePerMillion` (the average price [`cheapest`](./routing.md#quota-cost) compares) with `costFrom` (`quotaCost` or `model`) and `priceProvider` when taken from the pay-per-use twin, or `priceUnknown`. |
| `test_model` | `model:read` | Tests one configured model with a real call to its provider (`id`): a chat model gets a short ping, an [embedding model](./models.md#model-kind) an embeddings call, a decision model one yes/no question: the probe of the dashboard **Test** button and `POST /api/models/:id/test`. Returns `{ ok, kind, latencyMs, code?, detail?, missing? }` (`code`: `model_not_offered`, `unreachable`, `not_testable`, ...); an unknown id is a tool error. The call is a real upstream request, billed by the provider. It only reports: the model is never marked unavailable or disabled (that stays with the dashboard, `routerly model test` and the API, for callers with `model:write`). Admin, operator and viewer hold `model:read`; a token needs it in its scope. |
| `route_preview` | `router:read` | Previews which model(s) a router would route a request to (ordered candidates + trace), no upstream call. When the first one draws on a quota the trace has [`router:quota-selected`](./routing.md#quota-models-last-quotalastresort) with the reason. When `model` names a model of a router that inhibits costlier models (`inhibitCostlierModels`), costlier candidates are left out as on a real request and the trace has [`router:promotion-guard`](./routing.md#no-promotion-beyond-the-requested-model), repeated in the `promotionGuard` field (absent when the ceiling left nothing to say); when every candidate costs more, the result is `models: []` with `refused` and `promotionGuard` instead of an error. Models paused by a cooldown or lockout are left out as on a real request; the live resilience state is only read (no breaker probe is spent, nothing is recorded; on the stdio transport there is no live state and nothing is left out). When every model is paused by a limit its provider declared (quota window or `Retry-After`), the result is `models: []` with `refused` (the text of the [`429` the client gets](../service/endpoints.md#provider-limit-every-model-paused-rout-1089)) and `providerLimitPaused` (`paused`: `modelId`, `connection`, `until` in epoch ms, `window`, `origin`; `retryAfter` in seconds) instead of an error. Exception: with the ranking algorithm `decision-model` the preview asks the decision model, as a real request would; that call is billed as routing cost. The same holds for a Router with the `decision` routing policy. With an enabled [call configuration](./call-configuration.md) the result also has `callConfig` (`tier`, `source`, `signals`, `desired`); with a configuration that does nothing it is `{ tier: null, reason: "off" \| "no_policy" }`; both carry `fixedEffortPerTask` (`true` or `false`, `false` when unset): whether the configuration in force, the linked routing profile's or else the router's, keeps the [effort of a task's first step](./call-configuration.md#fixed-effort-per-task) (the preview neither reads nor writes that memory); the trace entry `router:call-config` lists what each candidate would apply or skip. The preview input has no tools, so tools never raise the tier there. For routers of kind `router`, each entry of `models` also carries `compactor`, a dry decision for that candidate (`decision`: `fits`, `would-compact`, `would-skip`, `unchecked`, `disabled`, plus `fits`, `wouldCompact`, `estimatedTokens`, and `window` and `target` when the candidate has a known context window). Nothing is compacted and no model is called. See [Compactor](./compactor.md#preview). For routers of kind `orchestrator` the result is `{kind, rankingAlgorithm, candidates, skipped}`: `candidates` lists the candidate routers in the order the runtime would try them (`rank`, `routerId`, `name`, `score`, same as `orchestrator:recap`), `skipped` lists candidates that are deleted or not of kind `router`. The per-candidate budget gate is not evaluated. When the router has enabled optimizer steps, the result also has `optimizerCache`: `mode` (`none`, `protected` or `rewrite`, see [Prompt cache](./optimizers.md#prompt-cache)) and `steps` (`id`, `cacheSafety`, `skipped`). With `inertia` in [mode `always`](./routing.md#inertia-mode-always) the trace has a `router:cache-affinity` entry (`kept`, `released` with its `reason`, or `not_applied`) and `router:result` has `note: "cache_affinity_kept"`; the preview reads the conversation memory and never writes it. Without `tokenId` it finds only the conversations of requests without a router token; with `tokenId` (the id of a token of this router, never its secret, plus the optional `conversationId` the client sends) it reads the memory the real calls of that token wrote, so a held model shows as `kept`. A `tokenId` that is not a token of this router, or has expired, is the error `tokenId is not a token of this router` and nothing is previewed. The token only selects the memory: routing-model calls, limits and the tool-loop memory of the preview are not charged to it. `auxiliary` (`classifier`, `title`, `summary` or `other`, optional) simulates an [accessory request](./routing.md#accessory-requests) of that kind: on a router of kind `router` with `auxiliaryRequests` on, the answer follows the rule (dedicated or requested model first, then the reserves; no routing model is called, no call configuration, compactor or optimizer applies, so `callConfig`, `optimizerCache` and the per-candidate `compactor` are absent) and the trace carries `router:auxiliary` and `router:result` with `note: auxiliary_request`; with the rule off it is previewed as any request. Ignored for an orchestrator, which is previewed down to its candidate routers only. |
| `get_usage_summary` | `report:read` | Summarizes usage over a trailing window (default 24h, `windowHours`) or `from`/`to` (ISO 8601), for one router (`routerId`) or all the routers the token reaches: call count, cost, input/output tokens, the prompt cache (`cachedInputTokens`, `cacheCreationInputTokens`, `uncachedInputTokens`, `null` when no call reported them, plus `unknownCacheCalls`, as in `GET /api/usage`), and `cacheSwitch` (model changes in the prompt cache: switches, rewritten tokens, cost; the same figures as `GET /api/usage`), and `cacheQuota`, the block of `GET /api/usage?cacheQuota=1` for the same routers and window, unchanged (`total`, `byRouter`, `byModel`: hit rate, cache writes per message, model changes per task, routing calls per request, quota tokens of the period, last hour and peak hour, share of the connection; `null` when there is nothing to measure, with the calls each measure leaves out; `usageAlerts`: per router, the state of each saved [consumption alert](./routing.md#consumption-alerts) over the last 60 minutes whatever the window, `enabled`, `threshold`, `value` and `exceeded`: `true`, `false` or `null` when it cannot be measured). A cost nobody knows is `null`, never summed as 0: `unpricedCalls` and `unknownTokenCalls` count the calls left out. `auxiliary` (`all`, `only`, `exclude`, `classifier`, `title`, `summary`, `other`) keeps only [accessory requests](./routing.md#accessory-requests) or only work; `byAuxiliary` counts each accessory kind in the window, before the filter. With `groupBy` (`hour`, `day`, `model`, `token`, `router`), `tokenIds` (router token ids, to tell clients apart), `experimentIds` (only the calls made with the token of these experiments) or `compare: "previous"` the answer is that of [`GET /api/usage/aggregate`](../api/management.md#usage-aggregate): one row per group with calls, errors, tokens, cache, median and p95 latency and cost, and with `compare` the previous window and the difference. Read with the identity of the token: routers it cannot reach are never read. Admin, operator and viewer hold `report:read`; a role without it does not see the tool and a call is refused. |
| `get_call` | `report:read` | Summarizes one call by record id or trace id (`id`): request (model asked, messages, tools, provider-counted input tokens, Routerly's estimates, effort, output limit), decision (served model, `changed`, reason code, deciding policy, tier, and `effortReason` with [fixed effort per task](./call-configuration.md#fixed-effort-per-task) on: `first_round`, `remembered`, `changed`, `not_remembered`, absent with the option off), response (outcome, output tokens, stop reason, tool calls, latency) and cost (cost or subscription quota, optimizer and compactor savings, comparison with the requested model, routing calls). The same `summary` as `GET /api/usage/:id`, with the essential record fields; codes and numbers only, never prompt or response text; unknown values absent or `null`. A call of a router the token cannot reach is reported as not found. |
| `get_budget_status` | `report:read` | Reports current budget/limit usage per model for a router. |
| `get_quota_consumption` | `report:read` | Tokens consumed on [quota models](./routing.md#quota-consumption) per UTC hour, router and router token, the totals, the same tokens over time (`series`) and the state of the hourly alerts: the answer of [`GET /api/usage/quota-consumption`](../api/management.md#quota-consumption). Optional `routerId` (id or name) and `period` (`daily` default, `weekly`, `monthly`, `all`). Admin, operator and viewer hold `report:read`; a role without it does not see the tool and a call is refused. |
| `list_requests` | `report:read` | The requests Routerly recorded, newest first: [`GET /api/usage`](../api/management.md#usage) without the totals. Each record carries router, model, `callType`, `requestType`, `outcome`, `errorStatus` (the HTTP status of a failed attempt; absent = unknown), `inputTokens`, `outputTokens`, `cachedInputTokens` and `cacheCreationInputTokens` (`null`: not measured), `latencyMs`, `ttftMs` (`null`: not streamed), `cost` in USD (`null`: unknown, never `0`), `sessionId`, `endUserId`, `tokenId`, `experimentId` and `experimentVariantId` (present on calls made with an experiment token) and `traceId` (`null`: no trace was captured, e.g. the native Anthropic lane). Filters: `routerId` (id or name), `modelIds`, `tokenIds`, `experimentIds`, `callType`, `requestType`, `outcome`, `status` (HTTP statuses, e.g. `[429, 503]`, or `"unknown"`), `sessionId`, `endUserId`, and the window, `period` (default `monthly`) or `from`/`to` as ISO 8601: a date-time without a zone is UTC, a bare date covers the whole day in the server's time zone. `page` and `pageSize` (max 200); a page past the last is empty, so a paging loop never reads a record twice. Only the routers the token can reach are read. Admin, operator and viewer hold `report:read`; a role without it does not see the tool and a call is refused. |
| `list_errors` | `report:read` | The failed requests (outcome `error` or `timeout`), newest first, with the model, `errorStatus` and `errorMessage`, plus `errorsByModel`: for each model its `errors` and their split by HTTP status (`unknown` counts the failed calls whose record carries no status: older records and errors that carry none, never guessed from the text). A view over [`GET /api/usage`](../api/management.md#usage) with `outcome=error`, so it agrees with `list_requests`. Filters: `routerId`, `modelIds`, `status`, the window (`period` or `from`/`to`), `page`, `pageSize`. A request refused before any attempt (no valid token, unknown router, malformed body) writes no record and is not listed. Admin, operator and viewer hold `report:read`; a role without it does not see the tool and a call is refused. |
| `get_request` | `report:read` | One request by record `id` or `traceId`: the record with its trace (the router's decision: scores per model, routing calls, optimizer and compactor steps) and the `events` of the whole request ([`GET /api/timeline/:id`](../api/management.md#timeline)). `hasTrace: false` says the call has no trace and only the record comes back. Prompt and answer text is returned only with `includeContent: true` **and** `trace:read` (admin by default), and each view is audited as `trace:content-view`; otherwise the trace has no text and `contentReturned` is `false` (`contentWithheld` says why when the token lacks `trace:read`). An unknown id, or one on a router the token cannot reach, is `404 Record not found`. |
| `get_metrics_snapshot` | `report:read` | Aggregate request/token/cost/latency metrics for one router, plus `fallbacks` (requests answered by a fallback model since the service started, with `quota`), and `cacheQuota`: the cache and quota measures of the last 24 hours for that router, the block of `GET /api/usage?cacheQuota=1` unchanged. Other routers' data is never returned; a role without `report:read` does not see the tool and a call is refused. |
| `get_model_health` | `report:read` | Operational status of each model over the last five minutes (the same numbers as `GET /api/health/providers`), with the error rate of requests with tools, and per model `circuitState`, `cooldownUntil` and `lockoutUntil`. The answer is `{ liveState, models, resilience }`. `resilience` is the full breaker list of `GET /api/resilience`, returned only to a token that also holds `resilience:read` (admin; operator and viewer see the per-model cooldown and circuit but not the list, and `resilience` says `available: false` with the reason). A pause started by a provider limit carries `reason`, `window` and `origin` on its entry (ROUT-1200). On the **stdio** transport the server is a separate process and the gateway's in-memory state (circuit, cooldown, lockout) is not reachable: `liveState.available` is `false`, those three fields are `null` and `resilience` is unavailable, never "all closed"; use the HTTP transport for the live state. The figures from usage are real on both transports. Usage is limited to the routers the token reaches. |
| `list_routers` | `router:read` | Lists the routers the token owner can reach (id, name, model count, `models`: the target models `{modelId, prompt?}` in routing order, `quotaLastResort`, `quotaConsumptionAlert` (object or `null`), `usageAlerts` (the saved [consumption alerts](./routing.md#consumption-alerts) or `null`; their state needs `report:read` and is in `cacheQuota.usageAlerts` of `get_usage_summary`), `auxiliaryRequests` (object or `null` = off), `keepModelInToolLoop`, `inhibitCacheRewrites` and `inhibitCostlierModels` (`false` = nothing is inhibited), `fixedEffortPerTask` (the router's own [call configuration](./call-configuration.md#fixed-effort-per-task) setting, `false` when unset; while a routing profile is linked its configuration applies instead, read it with `get_profile`), `revision` (the same as `GET /api/routers`, see [Router revision](#router-revision)); the switches are read-only here; `routingWarnings`: the same advice as `GET /api/routers` (ROUT-1112), `[]` when none, absent on an orchestrator; suggestions from the registry only if the token also carries `model:read`). |
| `list_experiments` | `experiments:read` | Lists the A/B experiments (`id`, `name`, `rotation`, `variants: [{variantId, routerId, name?, weight?}]`) through `GET /api/experiments`; never tokens or judge settings. Admin, operator and viewer hold the permission (ROUT-1224). |
| `get_experiment_metrics` | `experiments:read` | Per-variant metrics of one experiment, the same JSON as `GET /api/experiments/:id/metrics` (`totalCalls`, `uncountedRecords`, `variants`, `ready`); optional `from`/`to` (ISO 8601), a malformed one is refused with `400 invalid_window`, an unknown id answers `404 Not found`. Admin, operator and viewer hold the permission (ROUT-1224). |
| `get_router` | `router:read` | Gets one reachable router (`routerId`: id or name, optional with a single router): id, name, kind, model count, models (`modelId`, `enabled`), `quotaLastResort`, `quotaConsumptionAlert` (object or `null`), `usageAlerts` (object or `null`, state in `get_usage_summary`), `auxiliaryRequests` (object or `null` = off), `keepModelInToolLoop`, `inhibitCacheRewrites`, `inhibitCostlierModels` (`false` = nothing is inhibited), `fixedEffortPerTask` (as in `list_routers`), `revision` (see [Router revision](#router-revision)). `keepModelInToolLoop`: [keep the same model for every tool step of a task](./routing.md#same-model-during-tool-use-keepmodelintoolloop), on all protocols (Chat Completions, Messages, Responses). Off by default: every step is routed again. Read-only: it is changed with the API, the CLI or the dashboard. No tokens, prompts or policy settings. Admin, operator and viewer hold `router:read`; a role without it does not see the tool and a call is refused. |
| `get_router_config` | `router:read` | Full configuration of one router (`routerId`, id or name), as returned by [`GET /api/routers/:id`](../api/management.md#get-router) without the deprecated `allowCacheRewrites` and `allowCostlierModels` aliases: models, `policies` and `effectiveRouting`, `inhibitCacheRewrites`, `inhibitCostlierModels`, `keepModelInToolLoop`, `quotaPriority`, `optimizers` and `optimizersEnabled`, `compactor`, `callConfig`, `routingModelId`. A field that is absent is not set. For the short read-only view (switches and model order, no policy settings) use `get_router`. For a linked profile, read its settings with `get_profile` and the id in `effectiveRouting` or `optimizerProfileId`. Token values are never returned. An enabled `inertia` entry without `mode` predates the rule that requires it: it scores only until a mode is chosen with `set_inertia_policy`. |
| `get_router_cache_settings` | `router:read` | The [prompt cache](./compactor.md#prompt-cache) settings of one router (`routerId`, id or name): the answer of [`GET /api/routers/:id/cache-settings`](../api/management.md#router-cache-settings): `inhibitCacheRewrites`, `inhibitCostlierModels`, `hasPromptCache` per model, the optimizer steps skipped to keep the cache, whether the compactor waits. No secrets. Admin, operator and viewer hold `router:read`. |
| `list_profiles` | `profiles:read` | Lists routing, optimizer and security profiles (`id`, `kind`, `label`, `version`, `builtin`, `baseId`), optionally of one `kind`. |
| `get_profile` | `profiles:read` | One profile by `id`, with all its settings. |
| `list_connections` | `connections:read` | Lists the provider connections: `id`, `label`, `providerId`, `enabled`, `quotaModel` (its models draw on a quota), `quotaBased`, `quotaCost` and `quotaWeights` (the saved [quota weights](../reference/quota-sources.md#quota-weights)) when set, `pause` (the [connection pause](../api/management.md#connection-pause): `null` or `{ until, window?, source, scope, modelIds? }`) and `liveState`. No credentials, endpoints or privacy declarations. Admin, operator and viewer hold `connections:read`. On the **stdio** transport, or with the resilience module off, `liveState.available` is `false` with the reason and `pause` is omitted, never `null`. |
| `get_connection_quota` | `connections:read` | `{ id }`: the body of `GET /api/connections/{id}/quota` (`windows` with unit, reset and origin, an empty list = no reading; `weights`; `pause`) plus `liveState`. An unknown id is an error (`404`). On **stdio** the pause and the header readings live in the gateway process: `liveState.available` is `false`, `pause` is omitted and only declared and measured windows can appear. Admin, operator and viewer hold `connections:read`. |
| `get_router_routing` | `router:read` | The routing a router really applies (`routerId`, id or name): routing profile, ranking algorithm, effective policies and `llmRouting`: the model, reserve models and `timeoutMs` of the `llm` routing policy with `source` (`policy` or `router`). Absent when no `llm` policy is on; `llmPolicy` then shows what a disabled one holds. Same data as `routerly router routing show --json`. Admin, operator and viewer hold `router:read`. |
| `list_config_changes` | `audit:read` | The configuration changes of the [audit log](../api/management.md), newest first: who (`userId`, `email`), what (`action`, `details.changes`: `{field, before, after}`, secrets redacted), how (`details.via`: `session`, `api_token` or `mcp`, plus `details.tokenId`) and `result`. It is `GET /api/audit` with `withChanges`. Filters: `routerId`, `userId`, `action`, `result`, `from`, `to`, `page`, `pageSize` (max 200); `id` returns one entry (`GET /api/audit/:id`), with `revert` (fields undone, skipped, permissions `requires`, `reason` when it cannot be undone) and `revertedBy` (the entries that undid it). Changes to a router the user is not assigned to are not listed. Admin and viewer hold `audit:read`; operator does not, so the tool is not listed for it. |
| `get_settings` | `settings:read` | The gateway address and the history retention in force with the storage it governs, from [`GET /api/settings`](../api/management.md) and [`GET /api/usage/storage`](../api/management.md): `{ publicUrl, detectedUrl, usageRetention, traceContentRetentionHours, storage }`. `publicUrl` is the configured address (`null` when not set: clients then get the address they used); `detectedUrl` is the address the MCP request reached Routerly on, reverse-proxy headers included (`null` on stdio, which has no network request). `usageRetention` is `{ maxAgeDays?, maxSizeMb? }` or `null` (no limit); `traceContentRetentionHours` is the effective time captured text is kept (`24` when not set, `0` = never stored). `storage` has `usage` and `activity` (`bytes`, `records`, `oldestAt`) and `sweep`, the last retention sweep (`null` before the first round since the service started). On the **stdio** transport the server is a separate process and the sweep state is not reachable: `sweep` is `{ status: "unavailable", reason }`, while the file sizes are still read. Admin, operator and viewer hold `settings:read`; a token without it in its scope is refused. |

`route_preview` with the `llm` routing policy: like the `decision` policy, the preview asks the routing model (and, when it fails, its reserves) as a real request would, and the trace has the `llm-policy:*` entries and the attempts of the reserves. The trace returned by `route_preview` never carries prompt or answer text (no `content`), whatever the Router's trace content setting: only the live trace of a real request honours that opt-in. When the `decision` policy [abstains](./routing.md#decision), the entry `policy:result:decision` has an empty `routing` and lists every candidate in `unscored` with the reason code.

`list_models` and `get_model` answer the [model kind](./models.md#model-kind) as `kind`; a [decision model](./decision-providers.md) also keeps `decision: true` for older clients (absent on every other model).

### Write tools

| Tool | Permission | Does |
|------|------------|------|
| `create_router_token` | `token:write` | Mints a new API token on a router. Returns only `id`/`tokenSnippet`/`createdAt`/`scopes`; the raw token is never returned to the MCP client. |
| `update_router_config` | `router:write` (plus `optimizers:manage` for `optimizers`, `optimizersEnabled`, `compactor`) | Changes the configuration of one router (`routerId`, id or name). Only these fields, and only those given, are written: `models` (`[{ modelId, prompt? }]` in routing order, the whole list: a model left out leaves the router, a row without `prompt` removes its saved prompt; `enabled` and limits of each row are kept), `routingModelId`, `fallbackRoutingModelIds`, `policies` (the whole list, each `{ type, enabled, config }` with the policy parameters in `config`), `keepModelInToolLoop`, `quotaPriority`, `optimizersEnabled`, `optimizers`, `compactor`, `callConfig`. `null` removes `optimizers`, `compactor`, `callConfig`, `routingModelId`, `fallbackRoutingModelIds`, `policies`, `keepModelInToolLoop` or `quotaPriority`. Any other key, or no field at all, is an error and nothing is sent. It is `PUT /api/routers/:id`: same validation (an invalid value is a `400` naming the field in `fields[].path`, nothing written), router scope, optional [`revision`](#router-revision) and audit (`router:update`, `via: mcp`). Without `optimizers:manage` a call that touches `optimizers`, `optimizersEnabled` or `compactor` is a `403` and nothing is written, the other fields of the same call included. Answers `{ router, warnings, changeId, notices }`: `router` as `get_router_config` returns it, `warnings` of the API (models not in the registry), `changeId` the entry to pass to `revert_config_change` (`null` when nothing changed), `notices` the fields saved but not applied: `policies`/`callConfig` while a routing profile is linked, `optimizers` while an optimizer profile (or *no profile*) is set or `optimizersEnabled` is off, a `compactor` saved with `enabled: false`. Admin and operator hold both permissions; a viewer cannot call it, and a token needs them in its scope. It replaces `toggle_model`. |
| `reorder_router_models` | `router:write` | Sets the routing order of a router's target models. `modelIds` must list every model of the router exactly once (the pass-through entry included), otherwise the call fails and nothing is written. Each row keeps its prompt, `enabled` flag and limits. Returns the saved order. It is `PUT /api/routers/:id` with `models`, so the change is audited (`router:update`, with before and after) and can be undone with `revert_config_change`. |
| `set_router_quota_last_resort` | `router:write` | Sets `quotaLastResort` on a router of kind `router`: quota models (subscriptions, quota-based connections) go last. It is `PUT /api/routers/:id`: validation, router scope and an audit entry (`router:update`, with `changes`, `via: mcp` and the token id) are the API's, so `revert_config_change` can undo it. |
| `set_router_fixed_effort` | `router:write` | Turns [fixed effort per task](./call-configuration.md#fixed-effort-per-task) on or off in a router's call settings: `routerId`, `enabled` (boolean), optional [`revision`](#router-revision). Only `callConfig.fixedEffortPerTask` changes, always to the value given (`false` is saved; absent is off; no first-enable preselection as in the dashboard and CLI). A router without call settings (`callConfig is not set on this router; set it with update_router_config`) or of a kind other than `router` is refused and nothing is written. It is `PUT /api/routers/:id`: validation, router scope, `409 revision_conflict` on a stale revision and an audit entry (`router:update`, `via: mcp`), so `revert_config_change` can undo it. Answers `{ routerId, fixedEffortPerTask, revision, notices }`; `notices` says when a linked routing profile's call settings apply instead. Admin and operator hold `router:write`; a viewer cannot call it, and a token needs `router:write` in its scope. For routing profiles use `update_profile`. |
| `set_router_quota_consumption_alert` | `router:write` | Sets the [hourly token alert on quota models](./routing.md#quota-consumption) of a router of kind `router`: `routerId`, `enabled`, `tokensPerHour`, or `clear: true` to remove it. A value left out keeps the saved one; enabling needs a threshold, saved or given. Same write and validation as `PUT /api/routers/:id`. Admin and operator hold `router:write`; a viewer cannot call it, and a token needs `router:write` in its scope. |
| `set_usage_alerts` | `router:write` | Sets the [consumption alerts](./routing.md#consumption-alerts) of a router of kind `router`: `routerId`, `quotaRate` (`enabled`, `maxTokensPerHour`: weighted quota tokens of the last 60 minutes) and `cacheWrites` (`enabled`, `maxTokensPerMessage`: cache write tokens per message, judged from 5 requests with cache writes). `null` removes an alert, an alert left out is kept, a field left out keeps the saved one; enabling needs a threshold, saved or given; turning off keeps the threshold. Optional `revision`. Same write and validation as `PUT /api/routers/:id` (`usageAlerts`): a threshold of 0, decimal or an unknown key is refused with the field, and nothing changes. The state is read with `get_usage_summary` (`report:read`). Admin and operator hold `router:write`; a viewer cannot call it, and a token needs `router:write` in its scope. |
| `set_router_cache_settings` | `router:write` | Sets `inhibitCacheRewrites` (rewriting a cached prefix makes the provider write the whole context again, at 1.25x the input price) and/or `inhibitCostlierModels` (the requested model is a price ceiling; acts on routers of kind `router` only) on a router; a value left out is kept, and at least one is required. Same write and validation as `PUT /api/routers/:id`. Admin and operator hold `router:write`; `inhibitCacheRewrites` also needs `optimizers:manage`, and without it nothing is written. A viewer cannot call it, and a token needs these permissions in its scope. |
| `set_auxiliary_requests` | `router:write` | Sets which model serves the auxiliary requests of a client (title, summary and the like) on a router of kind `router`: `auxiliaryRequests: { enabled, serveWith: 'client-model' \| 'models', modelIds }`, or `null` to remove it (off, the default). With `serveWith: 'models'` `modelIds` lists chat models in order (the rest are reserves) and needs at least one. Same write, validation and audit as `PUT /api/routers/:id`. Admin and operator hold `router:write`; a viewer cannot call it, and a token needs this permission in its scope. |
| `set_routing_models` | `router:write` | Sets `model`, `fallbackModelIds` (reserves, `[]` clears) and `timeoutMs` (500-120000, `null` clears) on the `llm` policy the router already has, on or off; never creates or switches on a policy. Refused when the router is linked to a routing profile or has no `llm` policy, and with models not in the registry. It is `PUT /api/routers/:id`, so validation and audit are the API's. Needs a token with a write scope; admin and operator hold `router:write`, viewer does not. `route_preview` shows the attempts of the routing models in its trace. |
| `set_summary_fallback_models` | `router:write` and `optimizers:manage` | Sets the ordered reserve models of the compactor's LLM summary on a router (`routerId`, `summaryFallbackModelIds`: the full ordered list, `[]` clears). When the summary model fails, times out or answers nothing usable, the reserves are tried in order; the summary model itself is never changed. Refused when the router has no compactor (the tool does not add one), and with models not in the registry or repeating the summary model. It is `PUT /api/routers/:id`, so validation and audit are the API's. Needs a token whose scope holds both permissions (`--scope router:write,optimizers:manage`); admin and operator hold both, viewer neither. Without `optimizers:manage` the tool answers `Permission denied: optimizers:manage is also required…` with the scope to use, and nothing is written. `revision` (optional) refuses the write with `revision_conflict` when the router changed since it was read; the answer carries the new `revision`. `get_router_config` returns the saved list. |
| `set_inertia_policy` | `router:write` | Sets the router's own `inertia` policy: `enabled` (`false` keeps the settings), `mode` (`always` or `savings`; required while the policy is enabled, so `null` removes it only from a disabled policy), `ttlMinutes` (1-60), `fullStrengthTokens` (1000-1000000), `expectedCalls` (1-100), each number `null` back to the default. A value not given is kept; a router without the policy gets it at the end of the list only with `enabled: true`. The merged policy is checked field by field (`config.ttlMinutes: ttlMinutes must be between 1 and 60`, `config.mode: mode is required when the policy is enabled: always or savings`) before any write: a refused call writes nothing and the revision does not change. Refused for a router linked to a routing profile (use `set_profile_policy`) and for an orchestrator. It is `PUT /api/routers/:id`, so validation, revision and audit are the API's. Needs a token with a write scope; admin and operator hold `router:write`, viewer does not. Answers `routerId`, `enabled`, `config` and the new `revision`. |
| `revert_config_change` | `router:write` (or `settings:write`, `profiles:manage`) | Undoes one change listed by `list_config_changes` (`id`): the `before` values go back through the route that made the change, as the caller, and a new entry (`revertOf`) records it. `409 config_change_conflict` when the configuration changed after that entry (nothing is written); `confirmDisableSecurity: true` is needed only when the undo switches a router's security off. An undo that makes the usage or captured-text retention stricter is refused with `422 data_loss_unconfirmed` (records would be deleted and the undo does not bring them back) unless `confirmDataLoss: true` is given; an undo that widens it needs no confirmation. It is `POST /api/audit/:id/revert`: permission and router scope are the API's, and the token needs the permission in its scope. Admin and operator hold `router:write`; a viewer cannot call it. |
| `update_settings` | `settings:write` (plus `trace:capture` for `traceContentRetentionHours`) | Changes the history retention, and nothing else: `usageRetention` (`{ maxAgeDays?, maxSizeMb? }`, positive integers; `{}` or `null` removes both limits) and `traceContentRetentionHours` (integer `0`-`8760`; `null` goes back to 24). Any other field, or no field at all, is refused and nothing is sent. A stricter retention deletes records at the next sweep, so it is refused with `422 data_loss_unconfirmed` (naming the fields in `fields[].path`, nothing written) unless `confirmDataLoss: true` is given. It is `PUT /api/settings`: same validation (`400` naming the field), the `trace:capture` check (`403`, nothing written) and audit (`settings:update`, `via: mcp`). Answers `{ usageRetention, traceContentRetentionHours, changeId }`: pass `changeId` to `revert_config_change` (`null` when nothing changed). Only admin holds `settings:write` (operator and viewer cannot call it), and a token needs it in its scope. |
| `set_model_kind` | `model:write` | Sets the [kind](./models.md#model-kind) of a model (`id`, `kind`: `chat`, `embedding` or `decision`). It is `PUT /api/models/:id` with `kind`: same validation (a decision provider only accepts `decision`), catalog pin and audit (`model:update`). Returns `{ id, kind }`, plus `warnings` naming the routers, profiles and experiments when the model is in use (it is changed anyway). Admin and operator hold `model:write`; a viewer cannot call it, and a token needs `model:write` in its scope. |
| `resume_connection` | `resilience:manage` | `{ id }`: resumes a connection paused by a provider limit now, resetting the connection's resilience state (as a connection reset: pause and breaker) and ending only the limit pause of each of its models (a model lockout or breaker of another cause stays). Same as `POST /api/resilience/reset { level: "connection", id, includeModels: true }`, same audit; returns `{ ok, modelIds }`. An unknown id is an error. Only admin holds `resilience:manage`: operator, viewer and a token whose scope lacks it are refused. Not available on **stdio** (the pause lives in the gateway): it answers an error and changes nothing. |
| `set_connection_quota_cost` | `connections:manage` | Sets (`connection`: id or label, `inputPerMillion`, `outputPerMillion`) or removes (`clear: true`) the [equivalent price](./routing.md#quota-cost) of a connection. Same write, validation and audit as `PATCH /api/connections/:id`. Admin and operator hold `connections:manage`; a viewer cannot call it. |
| `set_quota_weights` | `connections:manage` | Sets (`connection`: id or label, any of `input`, `output`, `cacheRead`, `cacheWrite`, numbers >= 0) or removes (`clear: true`) the [quota weights](../reference/quota-sources.md#quota-weights) of a connection that serves a model of the router (`routerId`, optional with a single router); any other connection is refused and nothing is written. The weights given replace the saved ones; declared windows and `freeWindow` are kept, a quota left empty is removed. Same write, validation (`400 validation_failed` with `fields`) and audit as `PATCH /api/connections/:id`. Returns the connection (`quotaWeights`: the saved values) and `weights`: the effective weights of each model with their origin (`set`, `price`, `unknown`). Admin and operator hold `connections:manage`; a viewer cannot call it. |
| `set_profile_policy` | `profiles:manage` | Enables or disables one [routing policy](./routing.md) of a routing profile (`profileId`, `type`, `enabled`; optional `config` replaces the stored settings and is checked field by field, with the same validators as the API, for `inertia` and `window-pacing`). An enabled `inertia` needs `config.mode` (`always` or `savings`): the entry as it will be written, merged with the stored one, is checked before the write, so enabling a stored `inertia` without mode, or sending `mode: null` on an enabled one, is refused and nothing changes. Enabling adds the policy when missing or turns it on; disabling keeps the stored settings. Built-in profiles are refused (clone one first), and so is a profile that is not a routing profile or a policy that is not configured when disabling. It is `PATCH /api/profiles/:id` with the full `policies` list: same validation and audit (`profile:update`), so `revert_config_change` can undo it. Admin and operator hold `profiles:manage`; a viewer cannot call it, and a token needs the permission in its scope. |
| `set_router_profiles` | `router:write` | Chooses the profiles of one router (`routerId`, id or name): `routing`, `optimizer`, `security`. Each takes a profile id (`list_profiles`, built-ins included) to use that profile, `{ "mode": "custom" }` to go back to the router's own settings, or `null` (`optimizer` and `security` only) for no profile at all; `routing: null` is a `400`. Only the kinds given change, and the router's own settings are kept either way. It is [`PUT /api/routers/:id/profiles`](../api/management.md#assign-router-profiles): same validation (an unknown profile, or one of another kind, is `404 profile_not_found` naming the kind), optional `revision`, audit (`router:profiles:update`). Answers `router` (as the API, without the deprecated `allow*` aliases), `changeId` (pass it to `revert_config_change`; `null` when nothing changed) and `notices`: with a routing profile assigned, the router's own policies and call settings no longer apply. A router the token's owner is not assigned to is not found. Admin and operator hold `router:write`; a viewer cannot call it, and a token needs the permission in its scope. |
| `update_profile` | `profiles:manage` (plus `trace:capture` to change `traceContent`) | Changes the fields of one user profile (`profileId`). Routing profiles: `label`, `policies` (the whole list), `selector`, `fallbackStrategy`, `callConfig`, `privacyRequirements`, `rankingAlgorithm`, `rankingDecision`, `traceContent`; optimizer profiles: `label`, `optimizers`; security profiles: `label`, `guardrails`, `pii`. Only the fields given change; `null` removes `fallbackStrategy`, `callConfig`, `privacyRequirements`, `rankingAlgorithm`, `rankingDecision` or `traceContent`; any other key is refused before the call. It is [`PATCH /api/profiles/:id`](../api/management.md#update-profile): same validation (a `400` names the field, including a field of another kind as `field_not_in_kind`; nothing is written), built-ins refused with `409 immutable_builtin_profile` (clone one first), unknown id `404`, version bump and audit (`profile:update`). Answers `profile` (as `get_profile`) and `changeId` (`null` when nothing changed). Changing `traceContent` without `trace:capture` (an operator) is a `403` and nothing is written. Admin and operator hold `profiles:manage`; a viewer cannot call it, and a token needs the permission in its scope. |

### Router revision {#router-revision}

`list_routers`, `get_router` and `get_router_config` carry the router's `revision`, the same value as [`GET /api/routers`](../api/management.md#get-router): a hash of what is stored, ignoring tokens, members and Playground presets. The tools that change an existing router accept it as an optional `revision` with the meaning of `PUT /api/routers/:id`: `update_router_config`, `reorder_router_models`, `set_router_quota_last_resort`, `set_router_fixed_effort`, `set_router_quota_consumption_alert`, `set_usage_alerts`, `set_router_cache_settings`, `set_auxiliary_requests`, `set_routing_models` and `set_inertia_policy`.

- Same revision as the stored router: the change is written and the answer carries the new `revision` (`update_router_config`: in `router.revision`).
- The router changed since it was read: nothing is written and the result is an error `409 revision_conflict: The resource was changed after it was read; read it again and retry. (revision: does not match the current revision) Current revision: <revision>`. Of two calls sent with the same revision, only the first is written.
- No `revision`: written as before, without the check; the answer still carries the new `revision`. A `revision` that is not a string is refused and nothing is written.

The permission check comes first: a token without `router:write` in force gets the permission error, never `revision_conflict`, and a router outside the owner's assignment is not accessible. `create_router_token` adds a token and does not take a revision.

Every successful write tool call is recorded in the audit log as `mcp:<tool>` (user of the token, `routerId`, the tool's result; never the raw token).

---

## Errors

| Where | Condition | Result |
|-------|-----------|--------|
| HTTP | No `Authorization` header | `401` `Missing or invalid Authorization header. Expected: Bearer <mcp-token>` |
| HTTP | Unknown token, or a router token used by mistake | `401` `Invalid MCP token.` |
| HTTP | Token past its expiry | `401` `MCP token expired.` |
| stdio | `ROUTERLY_MCP_TOKEN` missing or rejected | The process exits with a non-zero code and the message on stderr; stdout carries only JSON-RPC |
| Tool call | Caller lacks the tool's permission | `200` with `isError: true`: `Permission denied: <permission> is required to call <tool>.` (a scoped token is also told which scope to create) |
| Tool call | Write tool, token without a scope | `200` with `isError: true`: `Permission denied: <tool> changes configuration and this token has no explicit permission scope. Create an MCP token that includes <permission> (…)` |
| Tool call | The management API refuses the request behind a tool | `200` with `isError: true`: `<status> <code>: <message>`, e.g. `404 profile_not_found: Profile not found` |
| Tool call | A router write with a stale `revision` | `200` with `isError: true`: `409 revision_conflict: … Current revision: <revision>`; nothing written ([Router revision](#router-revision)) |

---

## Related

- [Concepts: MCP gateway](./mcp-gateway.md): reach other MCP servers' tools through this same endpoint, with permissions, limits and log
- [Guides: Connect an MCP client](../guides/mcp-clients.md): verified setup for Claude Code, Claude Desktop, Codex, ChatGPT Desktop, OpenCode, OpenClaw, Cursor, Cline, and Zed
- [Dashboard: Profile: Access tokens tab](../dashboard/profile.md#tokens-tab): create, list, and revoke your tokens
- [CLI: `routerly mcp`](../cli/commands.md#routerly-mcp): `tools`, `test`, `serve`, `token`
- [Service: MCP server](../service/endpoints.md#mcp-server): the `/mcp` HTTP endpoint reference
- [API: Management: Personal MCP Surface](../api/management.md#personal-mcp-surface): `/api/me/mcp-tools` and `/api/me/mcp-tokens`
