---
title: API Overview
sidebar_position: 1
---

# API overview

Routerly exposes two groups of HTTP endpoints:

| Group | Path prefix | Auth method | Purpose |
|-------|-------------|-------------|---------|
| **LLM Proxy** | `/v1/*` | Bearer router token | Forward requests to LLM providers |
| **Management API** | `/api/*` | Bearer JWT (dashboard session) | Configure models, routers, users, etc. |

---

## Authentication

### LLM proxy (`/v1/*`)

Pass your **router token** as a Bearer token:

```http
Authorization: Bearer sk-rt-YOUR_ROUTER_TOKEN
```

Router tokens start with `sk-rt-` and are created in the router's **Tokens** tab.

### Management API (`/api/*`)

First obtain a JWT by logging in:

```bash
curl -X POST http://localhost:3000/api/auth/login \
  -H "Content-Type: application/json" \
  -d '{"email":"admin@example.com","password":"your-password"}'
```

Response:
```json
{
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "expiresIn": 86400
}
```

Then pass the JWT as a Bearer token:

```http
Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...
```

JWTs expire after 24 hours. Re-authenticate to get a new token.

---

## Error format

A management API error returns a JSON body with a stable code and an English sentence:

```json
{
  "error": "error_code",
  "message": "Human-readable description",
  "params": {}
}
```

The codes, their parameters and the routes that send them are in [Management API errors](./errors.md). The LLM endpoints answer in the form of their own protocol.

Common error codes:

| HTTP status | `error` value | Meaning |
|-------------|--------------|---------|
| `400` | `validation_failed` | Request body is invalid |
| `401` | `unauthorized` | Missing or invalid token |
| `403` | `forbidden` | Valid token but insufficient permissions |
| `404` | `not_found`, or a code naming the resource (e.g. `user_not_found`) | Resource does not exist |
| `409` | a code naming the conflict (e.g. `email_taken`) | Duplicate or conflicting resource |
| `429` | `insufficient_quota` / `rate_limit_error` | Every model of the router is over a budget limit (OpenAI / Anthropic lane) |
| `429` | `rate_limit_error` (code `provider_limit_paused` on the OpenAI lane) | Every model of the router is paused by a limit its provider declared (quota window or `Retry-After`): nothing is called, `retry-after` gives the seconds to the first reset and the message names each connection and its reset in ISO UTC. See [Provider limit](../service/endpoints.md#provider-limit-every-model-paused-rout-1089) |
| `429` | `rate_limit_error` | Every candidate is excluded and at least one exclusion ends with time (a cooldown, or a `rate-limit` policy window): `retry-after` gives the seconds to the first recovery; the message says why, by category, e.g. `No model of this router is currently available: 1 in cooldown, 4 excluded by the policies capability, context.` |
| `503` | `api_error` (Anthropic lane) / `server_error` (OpenAI lane), header `x-should-retry: false` | No model of the router can serve the request and nothing ends with time (policy exclusions such as `capability` or `context`, a lockout, a router without chat models): retrying the same request cannot help, so the SDKs and Claude Code do not retry. The message says why, e.g. `No model of this router can serve this request: 3 excluded by the policy context.` A connection with an open circuit breaker is still tried last. With a model locked out after an auth error, the remembered provider `401`, `403` or `404` is returned instead |

---

## Request tracing

Proxied responses carry no Routerly headers: the trace lives on the management
API, not on the LLM wire.

- **Live** — send your own correlation id on the request
  (`x-routerly-trace: <id>`) and read the entries as they happen on
  `GET /api/traces/stream?correlationId=<id>`.
- **Afterwards** — every request's trace is stored on its usage record and is
  visible in the Usage page or via the [Usage API](./management.md#usage).

---

## Health check

```
GET /health
```

Unauthenticated. Returns `200 OK` with:

```json
{ "status": "ok", "version": "1.2.3" }
```

Suitable for load-balancer health probes.
