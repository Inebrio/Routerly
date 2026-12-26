---
title: HTTP Endpoints
sidebar_position: 2
---

# HTTP endpoints

The service exposes five groups of HTTP endpoints on the same port (default: `3000`):

| Group | Path prefix | Auth | Purpose |
|-------|-------------|------|---------|
| [LLM Proxy](#llm-proxy) | `/v1/*` | Bearer router token (`sk-rt-…`) | Forward requests to LLM providers |
| [Pass-Through Proxy](#pass-through-proxy) | any other path | Bearer router token (`sk-rt-…`) | Transparently forward any unhandled provider endpoint |
| [Management API](#management-api) | `/api/*` | Bearer JWT (dashboard session) | Configure models, routers, users |
| [MCP server](#mcp-server) | `/mcp` | Bearer personal MCP token (`sk-rt-mcp-…`) | Model Context Protocol tools for MCP clients |
| [Dashboard](#dashboard) | `/dashboard/*` | Browser session (cookie) | Serve the React web UI |
| [Health](#health-check) | `/health` | None | Liveness probe |

For the full request/response schemas of each route, see [API — LLM Proxy](../api/llm-proxy) and [API — Management](../api/management).

---

## LLM proxy

These routes accept the same request bodies as the original provider APIs. Authentication is via a **router token** (`Authorization: Bearer sk-rt-…`).

Every request goes through the full routing and budget stack before being forwarded to a provider.

### `POST /v1/chat/completions`

OpenAI Chat Completions format. Supports both streaming (`"stream": true`) and non-streaming responses.

```http
POST /v1/chat/completions
Authorization: Bearer sk-rt-YOUR_ROUTER_TOKEN
Content-Type: application/json

{
  "model": "gpt-5-mini",
  "messages": [{ "role": "user", "content": "Hello!" }],
  "stream": false
}
```

The `model` field is the model ID registered in your router. Routerly ignores it as an upstream model directive — the routing engine picks the actual provider model based on your policies.

### `POST /v1/responses`

OpenAI Responses API format (newer API surface). Uses `input` instead of `messages`, and streams only when `"stream": true`. Routerly normalises it to the `chat/completions` shape internally before routing, then answers in the Responses wire format — a `response` object, or the typed `event:`-named SSE sequence that ends on `response.completed` with no `[DONE]` sentinel.

`previous_response_id` is rejected with HTTP 400: Routerly keeps no conversation state, so the full `input` list must be sent each turn. See the [LLM Proxy API](../api/llm-proxy.md#responses-api) for the supported item types and event sequence.

```http
POST /v1/responses
Authorization: Bearer sk-rt-YOUR_ROUTER_TOKEN
Content-Type: application/json

{
  "model": "gpt-5-mini",
  "input": [{ "role": "user", "content": "Hello!" }]
}
```

### `POST /v1/messages`

Anthropic Messages API format. The request body matches the Anthropic SDK wire format exactly.

```http
POST /v1/messages
Authorization: Bearer sk-rt-YOUR_ROUTER_TOKEN
Content-Type: application/json

{
  "model": "claude-haiku-4-5",
  "max_tokens": 1024,
  "messages": [{ "role": "user", "content": "Hello!" }]
}
```

Routerly proxies this to the Anthropic provider adapter. If the selected model is an OpenAI model, the adapter translates the request format automatically.

### `GET /v1/models`

Returns the list of models available in the router associated with the token, in the OpenAI `GET /v1/models` response format.

```http
GET /v1/models
Authorization: Bearer sk-rt-YOUR_ROUTER_TOKEN
```

### Error format

All LLM Proxy errors follow the OpenAI error envelope:

```json
{
  "error": {
    "message": "Usage limit exceeded for user ann@example.com: daily limit of $5.00 reached. Resets at 2026-12-11T00:00:00.000Z.",
    "type": "insufficient_quota"
  }
}
```

Common status codes:

| Code | Cause |
|------|-------|
| `401` | Missing or invalid router token |
| `429` | Budget exhausted: every model of the router is over a limit (`insufficient_quota` on the OpenAI lane, `rate_limit_error` on the Anthropic lane). Also when every model is paused by a limit its provider declared (`rate_limit_error`, code `provider_limit_paused`, see below), and when every candidate was tried or removed and a candidate failed with a rate limit or is in cooldown: the client retries after `Retry-After` |
| `503` | No model passed the routing filters (all excluded, for example by capability or health), or every candidate failed with a transient error (timeout, 5xx, network): the client retries after `Retry-After` |
| `504` | Provider timeout |

#### Provider limit: every model paused (ROUT-1089)

When the provider declared the end of a pause (a quota window header such as Anthropic's unified `7d` window, or `Retry-After`), the connection is not called until then, not even as a last resort. A pause Routerly chose itself (progressive wait without data from the provider) keeps the last-resort fallback. If every model of the router is paused this way, nothing is sent upstream and the client gets `429` with `retry-after` in seconds until the first reset, on `/v1/messages`, `/v1/chat/completions` and `/v1/responses`, streaming or not:

```json
{ "type": "error", "error": { "type": "rate_limit_error", "message": "Provider usage limit reached on connection \"Claude Max\" (window unified-7d, resets at 2026-12-10T08:00:00.000Z): no model of this router can serve the request until then. Retry after 2026-12-10T08:00:00.000Z." } }
```

On the OpenAI-shaped endpoints the body is `{ "error": { "message": "…", "type": "rate_limit_error", "param": null, "code": "provider_limit_paused" } }`. The message names each paused connection (its label), the quota window when the provider named one and the reset in ISO 8601 UTC. A model of another connection that is free serves the request instead. The usage row is an error with status `429` and code `provider_limit_paused`; the trace has `resilience:exhausted` (`paused`: model, connection, `until`, `window`, `origin`; `retryAfter`; the client message). The pause ends by itself at the declared time; `POST /api/resilience/reset` (or `routerly resilience reset`) ends it at once. The same applies when the client names the model with `model-preference` `required`. When a provider's own `429` is returned to the client because no alternative is left and it has no `Retry-After`, Routerly adds one from the reset the same answer declared.

When every candidate of a router has been tried and none answered, the status is decided by the whole request, not by the last attempt (ROUT-1002). A transient failure of any candidate (429, 408, 5xx, network) or a cooldown that removed a candidate gives a retriable status (`429` or `503`) with `Retry-After`. Only when no candidate failed transiently is the last deterministic answer of a provider (`400`, `401`, `403`, `404`, `413`, `422`) returned.

---

## Pass-through proxy

Any path that Routerly does not explicitly handle is transparently forwarded to the router's upstream provider. Only the API key is swapped — method, headers, body, and query string are passed through verbatim. This makes Routerly a true drop-in replacement for the full provider API surface, not just chat completions.

A router with Security on and an active check is the exception: the text of the formats Routerly can read is checked, and the calls it cannot read are refused with `422`. See [Security: forwarded paths](../concepts/security.md#forwarded-paths).

**Authentication:** same `Authorization: Bearer sk-rt-YOUR_ROUTER_TOKEN` header required for the LLM Proxy.

### What it enables

| Provider | Endpoints now available via Routerly |
|----------|--------------------------------------|
| OpenAI | `/v1/embeddings`, `/v1/audio/transcriptions`, `/v1/audio/speech`, `/v1/files`, `/v1/fine-tuning/*`, and any future endpoints |
| Anthropic | `/v1/complete`, `/v1/messages/batches`, `/v1/models`, and any future endpoints |
| Ollama | `/api/embeddings`, `/api/tags`, `/api/pull`, and more |
| Custom providers | Any path your upstream accepts |

### Model selection

When the request body contains a `model` field, Routerly matches it against the router's configured models (by ID or upstream model ID) and uses the corresponding provider credentials. If no match is found, or the request has no body, it falls back to the first configured model in the router.

### Reserved namespaces

The following paths are **never** proxied and always return a Routerly-native response:

| Path | Behaviour |
|------|-----------|
| `/` | Redirect to `/dashboard/` |
| `/health` | Health check response |
| `/api/*` | Management API |
| `/dashboard*` | Dashboard static files |

Any request to these paths with a router token receives a standard 404, not a proxy attempt.

### Example: embeddings

```http
POST /v1/embeddings
Authorization: Bearer sk-rt-YOUR_ROUTER_TOKEN
Content-Type: application/json

{
  "model": "text-embedding-3-small",
  "input": "The quick brown fox"
}
```

Routerly finds the configured model matching `text-embedding-3-small`, injects the upstream API key, and forwards the request to `https://api.openai.com/v1/embeddings`. The response is streamed back as-is. With security checks on, `input` is checked (and redacted) first.

The `model` field accepts either the provider's bare name (as above) or the registered Routerly id (e.g. `vendor/text-embedding-3-small`): the id is replaced with the upstream model name before forwarding, as on the chat lane.

#### Adding an embedding model to a router

`/v1/embeddings` only finds models that are in the router's model list, so the embedding model must be added to the router first. This is for clients that call the endpoint themselves (for example to fill a vector database). It is different from the embedding model used by the internal `semantic-intent` policy, which is chosen in that policy's settings and does not need to be in the router's list.

- **Dashboard:** open the router, go to **Routing**, and use **Embedding models for clients** (below the chat target models). Pick a model with the embedding capability and save. Embedding models are listed only there: they are not offered as chat targets.
- **CLI:** `routerly router model add my-router vendor/my-embedding-model`. `routerly router model list my-router` shows a `Type` column (`chat` or `embedding`).

An embedding model in a router is never selected for chat requests. If a router contains only embedding models, a chat request fails with `no_models_available: router has only embedding models`. Add a chat model to serve chat.

### Error codes

| Code | Cause |
|------|-------|
| `401` | Missing or invalid router token |
| `400 content_filter` | A guardrail blocked the call (`/v1/completions` answers `200` with `finish_reason: content_filter`) |
| `422 security_unreadable_format` | Security checks are on and the path, method, body or answer cannot be read |
| `422 pii_reversible_unsupported` | The router uses reversible PII redaction |
| `429 insufficient_quota` | The guardrail judge is over its budget |
| `502 no_upstream` | Router has no configured models |
| `502 upstream_error` | Network error reaching the upstream provider |

---

## Management API

The Management API is used by the dashboard and the CLI. Authentication is via a **JWT** obtained from `POST /api/auth/login`.

Full endpoint catalogue: [API — Management](../api/management).

### Key routes

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/auth/login` | Obtain a JWT |
| `GET` | `/api/models` | List registered models |
| `POST` | `/api/models` | Register a new model |
| `GET` | `/api/models/:id` | One model (with `detected` and `effective` reasoning) |
| `PUT` | `/api/models/:id` | Update a model |
| `POST` | `/api/models/:id/detect` | Probe the model's reasoning again (Ollama; `model:write`) |
| `DELETE` | `/api/models/:id` | Remove a model |
| `GET` | `/api/routers` | List routers |
| `GET` | `/api/routers/:id` | Read one router |
| `POST` | `/api/routers` | Create a router |
| `GET` | `/api/profiles[/:id]` | List profiles, or read one |
| `GET` | `/api/usage` | Query usage records |
| `GET` | `/api/usage/storage` | Size of `usage.ndjson` and `activity.ndjson`, the retention in force and the state of the retention sweep (`settings:read`) |
| `GET` | `/api/usage/:id` | Read one usage record by record id or trace id |
| `GET` | `/api/settings` | Read service settings |
| `PUT` | `/api/settings` | Update service settings |
| `GET` | `/api/users` | List users (admin only) |
| `GET` | `/api/notifications/inbox` | List the current user's in-app notifications |
| `POST` | `/api/notifications/inbox/read` | Mark notifications as read (`ids[]` or `all`) |
| `GET` | `/api/me/mcp-tools[?tokenId=]` | List the MCP tools the caller's permissions open, or those of one of their MCP tokens |
| `GET` | `/api/me/access-tokens` | List the caller's personal access tokens (no hash) |
| `POST` | `/api/me/access-tokens` | Create a token, for the management API (`api`) or MCP (`mcp`); raw value returned once |
| `DELETE` | `/api/me/access-tokens/:id` | Revoke a token |
| `GET` `POST` `DELETE` | `/api/me/mcp-tokens[/:id]` | Deprecated aliases of the above, fixed to `mcp` |

#### Personal access tokens

Long-lived tokens for automations. Send an `sk-rt-api-…` token as `Authorization: Bearer …` to any management route; it replaces the JWT. An `sk-rt-mcp-…` token is accepted only by `/mcp`, and an `api` token only by `/api`.

- An `api` token has a mandatory expiry (at most 365 days) and a permission scope that is a non-empty subset of the creator's own. Effective permissions are the scope intersected with the owner's current role: demoting the user narrows the token at once.
- A token cannot reach `/api/auth/*` or any `/api/me*` route except `GET /api/me`, so it cannot mint tokens, change credentials or touch 2FA. `GET /api/me` also returns `tokenExpiresAt`.
- Only the SHA-256 hash is stored. An expired, revoked or unknown token gets `401`.
- Every request made with a token writes an audit entry with action `access_token:use` and the token name. The service logs a warning at startup and daily for tokens expiring within 7 days.
- Errors follow the management contract (`{ error, message, fields? }`); see [Personal Access tokens](../api/management.md#personal-access-tokens).

---

## MCP server

Routerly's `mcp` module exposes the gateway's own management API as tools to
[Model Context Protocol](https://modelcontextprotocol.io/) clients (Claude
Code, Claude Desktop, Codex, OpenCode, OpenClaw, and similar). This is a
distinct surface from the LLM Proxy: `/mcp` never forwards anything to an
upstream provider, it only reads and writes Routerly's own configuration and
usage data through a fixed set of built-in tools. See
[Concepts: MCP server](../concepts/mcp.md) for the full tool list and both
transports.

### `POST /mcp`

Streamable HTTP transport, JSON-RPC 2.0. Self-authenticating: this route is
excluded from the standard router-token auth guard and validates the token
itself.

**Authentication:** `Authorization: Bearer sk-rt-mcp-YOUR_MCP_TOKEN`, a
personal MCP token. Router tokens (`sk-rt-…`) are rejected: the token
identifies a **user**, and the call runs with that user's permissions.

```http
POST /mcp
Authorization: Bearer sk-rt-mcp-YOUR_MCP_TOKEN
Content-Type: application/json
Accept: application/json, text/event-stream

{ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }
```

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "tools": [
      { "name": "list_models", "description": "...", "inputSchema": { "type": "object", "properties": {} } }
    ]
  }
}
```

`tools/list` returns only the tools the token can call (its owner's role and its
scope; [write tools need an explicit scope](../concepts/mcp.md#write-scope)), and
`tools/call` applies the same rule again, so an under-permissioned client can
neither see nor reach a tool it cannot use.

### stdio transport

For local MCP clients that spawn a subprocess (Claude Desktop and similar),
run:

```bash
routerly mcp serve
```

This is a thin wrapper: it resolves an MCP token, then spawns the Routerly
service binary with `ROUTERLY_MCP_STDIO=1` and `ROUTERLY_MCP_TOKEN=<token>`
set, which starts only the stdio MCP server bound to that token owner's
identity. The tool list is built once at startup, so a role change reaches it
only after a restart; tools that go through the management API resolve the token
again on every call. See
[Reference: Environment variables](../reference/environment-variables.md#mcp-server-variables)
if you are connecting a real MCP client directly to the service binary
instead of via the CLI.

### Error codes

| Code | Cause |
|------|-------|
| `401` | Missing `Authorization` header |
| `401` | Unknown or revoked token, or a router token used in place of an MCP token |
| `401` | Token past its `expiresAt` |

A `tools/call` the caller lacks the permission for does not fail at the HTTP
level (still `200`); the JSON-RPC result carries `isError: true` with an
explanatory message.

---

## Dashboard

When `dashboardEnabled: true` (default), the service bundles and serves the React web UI as static files.

| Path | Behaviour |
|------|-----------|
| `GET /dashboard/` | Serves `index.html` (React app entry point) |
| `GET /dashboard/*` | Static assets (JS, CSS, icons) — falls back to `index.html` for client-side routes |
| `GET /dashboard` | Redirects to `/dashboard/` |
| `GET /` | Redirects to `/dashboard/` |

To disable the dashboard (e.g. in a headless production deployment):

```json
// settings.json
{ "dashboardEnabled": false }
```

---

## Health check

```http
GET /health
```

No authentication required. Returns HTTP 200 with a JSON body:

```json
{
  "status": "ok",
  "version": "0.1.5",
  "timestamp": "2026-03-27T12:00:00.000Z"
}
```

Suitable for Docker `HEALTHCHECK`, Kubernetes liveness probes, and load balancer checks.

---

## Traces

LLM Proxy responses carry no Routerly headers. To follow a request, send your own
correlation id on it and read the entries on the management API while they happen:

```http
POST /v1/chat/completions
x-routerly-trace: my-request-42
```

```http
GET /api/traces/stream?correlationId=my-request-42
```

The id is consumed by Routerly: it is not forwarded upstream and changes neither
the request nor the response payload. Once the request is done, its trace is on
the usage record, and the dashboard shows it in Usage and in the Playground.

The record and its trace also say what the client asked (`request:received`: shape, model as requested, counts, the effort, output cap and verbosity the client sent, when it sent them), how the answer ended (`stopReason`, `toolCalls`), the routing `purpose` of a routing call, and, on a subscription connection, `billing` and the quota the provider reported on that call. Counts and settings only, never prompt or answer text. Fields are additive; see [Management API](../api/management.md).

---

## Related

- [API — LLM Proxy](../api/llm-proxy) — full request/response schemas
- [API — Management](../api/management) — full management endpoint catalogue
- [Service — Routing Engine](./routing-engine) — how the model is selected for each request
- [Concepts: MCP server](../concepts/mcp): MCP tools, transports, and personal tokens
