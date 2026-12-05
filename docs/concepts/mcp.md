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
you, and it can do exactly what your role lets you do, no more.

| | |
|---|---|
| **Owner** | The user who created it. Each user manages their own tokens. |
| **Prefix** | `sk-rt-mcp-…`, distinct from the `sk-rt-…` router tokens used by the LLM Proxy. |
| **Storage** | SHA-256 hash only, on the owner's user record. The raw value is shown once at creation and is never retrievable afterwards. |
| **Grants** | Every permission of the owner's role, resolved at call time. Change the role, and every token of that user changes with it. |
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

Both transports run the exact same tool registry and the exact same
permission checks, so a tool call behaves identically whichever transport it
arrives on. One difference of note: HTTP resolves the token on every request,
while stdio resolves it once at startup, so a role change reaches a running
stdio session only after a restart.

---

## Permissions

There is no MCP-specific permission. Each tool declares the ordinary
dashboard permission it needs, and the caller's role decides:

- `tools/list` returns only the tools the caller holds the permission for. A
  tool the caller cannot use is not advertised at all.
- `tools/call` re-checks the permission and returns an `isError` result,
  `Permission denied: <permission> is required to call <tool>.`, if it is
  missing. Filtering and enforcement are independent, so an under-permissioned
  client can never reach a handler.

An admin sees all 13 tools; a viewer sees only the read tools its role covers.
See [Dashboard: Users & Roles](../dashboard/users-and-roles.md) for the
permission catalogue.

### Router scope

Router-scoped tools take an optional `routerId` (id or name) and resolve it
against the routers the owner can reach: the user's assigned routers, plus
any router they are a member of, or every router when the user is scoped to
none. When exactly one router is reachable, `routerId` may be omitted. A
router outside that set is reported as not found, so it is
indistinguishable from one that does not exist.

---

## The built-in tools

Routerly ships 13 built-in tools, 9 read and 4 write. A tool only appears in
the registry when its backing module is bootstrapped: for example
`get_metrics_snapshot` is absent if the observability module is not running
on that instance.

### Read tools

| Tool | Permission | Does |
|------|------------|------|
| `list_models` | `model:read` | Lists the models configured on the gateway (id, provider, context window, `enabled`, `status`: `enabled`, `disabled`, `new` or `unavailable`). No secrets. |
| `get_model` | `model:read` | Gets one configured model by id. No secrets. |
| `route_preview` | `router:read` | Previews which model(s) a router would route a request to (ordered candidates + trace), no upstream call. When `model` names a model of a router that does not allow costlier models, costlier candidates are left out as on a real request and the trace has [`router:promotion-guard`](./routing.md#no-promotion-beyond-the-requested-model). Exception: with the ranking algorithm `decision-model` the preview asks the decision model, as a real request would; that call is billed as routing cost. The same holds for a Router with the `decision` routing policy. With an enabled [call configuration](./call-configuration.md) the result also has `callConfig` (`tier`, `source`, `signals`, `desired`); with a configuration that does nothing it is `{ tier: null, reason: "off" \| "no_policy" }`; the trace entry `router:call-config` lists what each candidate would apply or skip. The preview input has no tools, so tools never raise the tier there. For routers of kind `router`, each entry of `models` also carries `compactor`, a dry decision for that candidate (`decision`: `fits`, `would-compact`, `would-skip`, `unchecked`, `disabled`, plus `fits`, `wouldCompact`, `estimatedTokens`, and `window` and `target` when the candidate has a known context window). Nothing is compacted and no model is called. See [Compactor](./compactor.md#preview). For routers of kind `orchestrator` the result is `{kind, rankingAlgorithm, candidates, skipped}`: `candidates` lists the candidate routers in the order the runtime would try them (`rank`, `routerId`, `name`, `score`, same as `orchestrator:recap`), `skipped` lists candidates that are deleted or not of kind `router`. The per-candidate budget gate is not evaluated. When the router has enabled optimizer steps, the result also has `optimizerCache`: `mode` (`none`, `protected` or `rewrite`, see [Prompt cache](./optimizers.md#prompt-cache)) and `steps` (`id`, `cacheSafety`, `skipped`). |
| `get_usage_summary` | `report:read` | Summarizes a router's usage over a trailing window (default 24h): call count, cost, input/output tokens and cached input tokens. |
| `get_budget_status` | `report:read` | Reports current budget/limit usage per model for a router. |
| `get_metrics_snapshot` | `report:read` | Aggregate request/token/cost/latency metrics for one router. Other routers' data is never returned. |
| `get_model_health` | `report:read` | Operational status of each model over the last five minutes (the same numbers as `GET /api/health/providers`), with the error rate of requests with tools. Usage is limited to the routers the token reaches. |
| `list_routers` | `router:read` | Lists the routers the token owner can reach (id, name, model count, `models`: the target models `{modelId, prompt?}` in routing order, `quotaLastResort`, `keepModelInToolLoop`, `allowCacheRewrites` and `allowCostlierModels`; the switches are read-only here). |
| `get_router` | `router:read` | Gets one reachable router (`routerId`: id or name, optional with a single router): id, name, kind, model count, models (`modelId`, `enabled`), `quotaLastResort`, `keepModelInToolLoop`, `allowCacheRewrites`, `allowCostlierModels`. `keepModelInToolLoop`: [keep the same model for every tool step of a task](./routing.md#same-model-during-tool-use-keepmodelintoolloop), on all protocols (Chat Completions, Messages, Responses). Off by default: every step is routed again. Read-only: it is changed with the API, the CLI or the dashboard. No tokens, prompts or policy settings. Admin, operator and viewer hold `router:read`; a role without it does not see the tool and a call is refused. |

`route_preview` with the `llm` routing policy: like the `decision` policy, the preview asks the routing model (and, when it fails, its reserves) as a real request would, and the trace has the `llm-policy:*` entries and the attempts of the reserves. The trace returned by `route_preview` never carries prompt or answer text (no `content`), whatever the Router's trace content setting: only the live trace of a real request honours that opt-in.

### Write tools

| Tool | Permission | Does |
|------|------------|------|
| `create_router_token` | `token:write` | Mints a new API token on a router. Returns only `id`/`tokenSnippet`/`createdAt`/`scopes`; the raw token is never returned to the MCP client. |
| `toggle_model` | `router:write` | Flips the `enabled` flag on one of a router's model refs. The flag is persisted but not yet honored by the routing engine. |
| `reorder_router_models` | `router:write` | Sets the routing order of a router's target models. `modelIds` must list every model of the router exactly once (the pass-through entry included), otherwise the call fails and nothing is written. Each row keeps its prompt, `enabled` flag and limits. Returns the saved order. |
| `set_router_quota_last_resort` | `router:write` | Sets `quotaLastResort` on a router of kind `router`: quota models (subscriptions, quota-based connections) go last. Same write as `PUT /api/routers/:id`. |

Every write tool call is recorded in the audit log as `mcp:<tool>` (user of the token, `routerId`, `modelId`, the tool's result ids; never the raw token). A call refused for a missing permission is recorded as `forbidden`.

---

## Errors

| Where | Condition | Result |
|-------|-----------|--------|
| HTTP | No `Authorization` header | `401` `Missing or invalid Authorization header. Expected: Bearer <mcp-token>` |
| HTTP | Unknown token, or a router token used by mistake | `401` `Invalid MCP token.` |
| HTTP | Token past its expiry | `401` `MCP token expired.` |
| stdio | `ROUTERLY_MCP_TOKEN` missing or rejected | The process fails to start, with the same message on stderr |
| Tool call | Caller lacks the tool's permission | `200` with `isError: true` in the JSON-RPC result |

---

## Related

- [Concepts: MCP gateway](./mcp-gateway.md): reach other MCP servers' tools through this same endpoint, with permissions, limits and log
- [Guides: Connect an MCP client](../guides/mcp-clients.md): verified setup for Claude Code, Claude Desktop, Codex, ChatGPT Desktop, OpenCode, OpenClaw, Cursor, Cline, and Zed
- [Dashboard: Profile: Access tokens tab](../dashboard/profile.md#tokens-tab): create, list, and revoke your tokens
- [CLI: `routerly mcp`](../cli/commands.md#routerly-mcp): `tools`, `test`, `serve`, `token`
- [Service: MCP server](../service/endpoints.md#mcp-server): the `/mcp` HTTP endpoint reference
- [API: Management: Personal MCP Surface](../api/management.md#personal-mcp-surface): `/api/me/mcp-tools` and `/api/me/mcp-tokens`
