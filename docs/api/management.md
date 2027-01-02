---
title: Management API
sidebar_position: 3
---

# Management API

The management API is used by the dashboard and CLI. All endpoints require a JWT session token.

**Base URL:** `http://localhost:3000/api`

**Authentication:** `Authorization: Bearer <jwt>`

Obtain a JWT via [POST /api/auth/login](#login).

**Errors:** `{ error, message }` with a stable code in `error`; the form and the codes of sign-in, setup, profile, users, roles and permissions are in [Management API errors](./errors.md).

---

## Authentication

### Login

```
POST /api/auth/login
```

```json
{ "email": "admin@example.com", "password": "your-password" }
```

**Response:**
```json
{
  "token": "eyJ...",
  "refreshToken": "a3f8c2...",
  "user": { "id": "uuid", "email": "admin@example.com", "role": "admin", "permissions": [] }
}
```

- `token` - short-lived JWT (1 hour). Use as `Authorization: Bearer <token>` on all other endpoints.
- `refreshToken` - opaque token used to obtain new access tokens without re-entering credentials. Store securely; see [POST /api/auth/refresh](#refresh). Rotates on every use.

### Single sign-on

OIDC and OAuth 2.0 login (authorization code + PKCE) and LDAP login with several sign-in systems active at once. Public routes:

| Route | Description |
|-------|-------------|
| `GET /api/auth/sso/config` | `{ "enabled", "localLogin": "enabled"\|"disabled", "providers": [{ "id", "label", "type", "deviceLogin" }] }`: active systems only, one login button each (`enabled` is true when there is at least one) |
| `GET /api/auth/sso/start?return=<url>&provider=<id>` | Redirects to the identity provider. `return` is a dashboard path (`/dashboard/...`) or a loopback address (`http://127.0.0.1:PORT/...`, for the CLI); nothing else is accepted. `device=<userCode>` replaces `return` (both: 400) to approve a [command line sign-in](#sso-device): the callback then returns to `/dashboard/login?device` with `sso_device=approved` and no ticket. `provider` is optional only when exactly one system is active (otherwise 400 on the field `provider`); an off or unknown system is 404 `sso_disabled` |
| `GET /api/auth/sso/callback` | Registered at the provider (the same address for every system; the `state` tells them apart). Checks state and the identity (ID token signature, issuer, audience, expiry, nonce; or the userinfo answer for OAuth 2.0 and GitHub), creates or updates the account, then redirects to `return` with `?sso_ticket=…` or `?sso_error=<code>&sso_message=…` (plus `sso_reason` when the code has [variants](./errors.md#variants) and `sso_params`, a JSON object, when the sentence has values) |
| `POST /api/auth/sso/exchange` `{ "ticket" }` | Single use, 60 seconds. Same answer as login (`token`, `refreshToken`, `user`), with `user.source: "sso"`, `ssoProviderId` and `ssoProviderLabel` |
| `POST /api/auth/sso/login` `{ "provider", "username", "password" }` | LDAP and Active Directory systems. Same answer as `exchange`. 400 `validation_failed` (missing or empty value, no connection made), 404 `sso_disabled` (unknown, off or not a directory system), 401 `sso_invalid_credentials` (unknown user, wrong password or disabled account, same message), 403 `sso_no_group`, `sso_email_in_use`, `sso_role_missing` or `sso_failed`, 502 `sso_unreachable` (directory, TLS or STARTTLS) or `sso_failed` (bind account, base DN, filter), 429 `rate_limited`. Audit `sso:login` |

Codes: `sso_disabled` (404), `sso_failed` (401/502), `sso_no_group` (user's groups map to no role; shown on `return`; an existing account is suspended), `sso_role_missing` (the mapped role does not exist; same effect as `sso_no_group`), `sso_email_in_use` (another account has the email of the identity), `sso_unreachable` (the provider or directory did not answer: on `return` for `start` and `callback`, 502 for `login`; the answer is generic, host and cause are in the service log and in the result of «Test connection»), `sso_managed` (422: `PUT /api/users/:id` on an SSO account, whose role and routers come from the groups), `account_suspended` (401: the account's login was refused, so sessions, refresh and personal tokens stop until the next successful SSO login), `sso_reauth_required` (401 on `POST /api/auth/refresh`: SSO switched off or the provider login is older than `sessionMaxHours`; sign in again), `rate_limited` (429 with `Retry-After`: more than 30 requests a minute from one IP on `start`, `callback`, `exchange`, `device`, `device/lookup`, `login`), `sso_busy` (503: too many logins in progress). `sso_domain_not_allowed` (a Google account outside the allowed domains, or a personal one), `sso_groups_overage` (Microsoft Entra: too many groups for the token), `sso_provider_exists` (409), `sso_provider_not_found` (404), `sso_identity_locked` (422: issuer, tenant or endpoints changed while accounts are linked), `sso_api_moved` (410: the old `/api/sso/config` and `/api/sso/test`), `local_login_disabled` (403 login, 401 refresh), `local_login_unsafe` (422).

#### Command line sign-in without a browser {#sso-device}

Public routes of the device flow (see the [guide](../guides/single-sign-on.md#device-login)).

| Method and path | Description |
|---|---|
| `POST /api/auth/sso/device` `{ "provider"?, "client": { "version", "host" } }` | `{ deviceCode, userCode, verificationUri, expiresIn: 600, interval: 5 }`. `provider` may be omitted when one system has `deviceLogin`. 404 `sso_disabled` (no active system), 422 `sso_device_login_off`, 400 `validation_failed` on `provider` (unknown, or several to choose from), 503 `sso_busy`, 429 `rate_limited` |
| `POST /api/auth/sso/device/lookup` `{ "userCode" }` | `{ providerId, providerLabel, requestedAt, requestIp, client }`. Unknown, expired and used codes all answer 404 `sso_device_expired`. Case and dash do not matter. Sets an `HttpOnly` cookie: `start?device=` and the callback accept only the browser that holds it |
| `POST /api/auth/sso/device/token` `{ "deviceCode" }` | Poll every `interval` seconds. 400 `sso_device_pending` while waiting; 429 `sso_device_slow_down` when too fast (add 5 s); 401 `sso_device_denied` (the message says why), `sso_device_expired` (unknown, expired or already collected) or `account_suspended`; 200 = the answer of `exchange`, once. The limit is per code, not per IP |

Errors that reach the browser on `start` and `callback` as `sso_error`: `sso_device_expired`, `sso_device_login_off`, `sso_device_provider_mismatch`, `sso_device_unconfirmed`.

#### Sign-in systems {#sso-providers}

`settings:read` to read, `settings:write` to change. The secret is stored encrypted and never returned (`clientSecretSet`).
Creating and changing a system takes a signed-in session: with an API token, `POST` and `PATCH` answer `403 token_forbidden_for_api_token`.

| Route | Description |
|-------|-------------|
| `GET /api/sso/providers`, `GET /api/sso/providers/:id` | The system with `type`, `params`, `mappings`, `defaultRoleId`, `groupsClaim`, `scopes`, `sessionMaxHours`, `deviceLogin` (absent = off), `lastTest` `{ ok, at, message, error?, reason?, params? }` ([codes](./errors.md)), `redirectUri`, `publicUrlWarning` (`true` when the redirect URI uses localhost and the caller is not on the service machine) and `linkedAccounts` |
| `GET /api/sso/redirect-uri` | `{ redirectUri, publicUrlWarning }`: the address to register, also before the first system exists |
| `POST /api/sso/providers` | `id` (`[a-z0-9-]`, never reused once accounts cite it: 409 `sso_provider_exists`), `type` (`microsoft`, `azure-b2c`, `cognito`, `google`, `keycloak`, `okta`, `github`, `oidc`, `oauth2`, `ldap`, `active-directory`), `label`, `params` (the fields of the type, see the [guide](../guides/single-sign-on.md#provider-types)), `clientId`, `clientSecret` (required for `google`, `github`, `ldap` and `active-directory`; for the last two `clientId` is the bind DN, `clientSecret` the bind password, and `scopes` and `deviceLogin` are refused), `mappings[{ group, roleId, routerIds }]`, `defaultRoleId`, `groupsClaim`, `scopes`, `sessionMaxHours` (1-720), `deviceLogin` (boolean, default off, stored only when `true`), `enabled` (default false). 422 with `fields[]` for invalid params, an unknown role or router, or a role with permissions the caller does not hold. Audit `sso:provider_create` |
| `PATCH /api/sso/providers/:id` | Any of the above except `id` and `type`; `clientSecret` omitted = keep, `""` = remove; `null` clears an optional field. Identity params change only with no linked account (422 `sso_identity_locked`). A change of identity, client or secret (any param for LDAP) clears `lastTest`. Audit `sso:provider_update` |
| `DELETE /api/sso/providers/:id` | 204. Linked accounts are suspended (`sso_provider_deleted`, audit `sso:suspend`). Audit `sso:provider_delete` |
| `POST /api/sso/providers/:id/test` | Tests and stores `lastTest`. OIDC types: the discovery document (3 s); OAuth 2.0 and GitHub: the endpoints answer (reachability only). LDAP: bind with the bind DN and read of the base DN. Answers `{ ok, at, message }` with `error`, `reason` and `params` when it failed, `reason` and `params` when it passed (see [errors](./errors.md)); `ok: false` is a result, not an HTTP error |
| `POST /api/sso/providers/test` `{ type, params, clientId?, clientSecret? }` | Same test for a form not saved yet; nothing is stored. LDAP types require `clientId` and `clientSecret`: the stored password is never used |

#### Password login {#local-login}

| Route | Permission | Description |
|-------|-----------|-------------|
| `GET /api/auth/local-login` | `settings:read` | `{ localLogin, canDisable, reason?, reasonField? }` |
| `PUT /api/auth/local-login` `{ localLogin: "enabled"\|"disabled" }` | `settings:write` | "Only SSO". Turning it off is refused with 422 `local_login_unsafe` (`reason`: `local_login_no_provider` or `local_login_no_admin`) unless a system is active and tested and a non-suspended account of such a system has `settings:write`; the same check refuses turning off or deleting the last valid system while it is on. With it off, `POST /api/auth/login` answers 403 `local_login_disabled` and local sessions are no longer refreshed. Audit `auth:local_login_disabled` / `auth:local_login_enabled` |

### Refresh

```
POST /api/auth/refresh
```

This endpoint is **public** (no `Authorization` header required).

```json
{ "refreshToken": "a3f8c2..." }
```

**Response:**
```json
{
  "token": "eyJ...",
  "refreshToken": "b9d4e1...",
  "user": { "id": "uuid", "email": "admin@example.com", "role": "admin", "permissions": [] }
}
```

Issues a new 1-hour access token **and a new refresh token** (rotation). The previous refresh token is immediately invalidated - replace it with the value returned in the response. Each login has its own refresh token (at most 10 per account, the one refreshed longest ago is dropped), so rotating one does not sign the other clients out. Returns `401` if the token is invalid or has already been used/revoked.

:::note
The CLI and dashboard perform this refresh automatically - the CLI tries silently when the token expires or is within 5 minutes of expiry; the dashboard retries on a `401` with code `unauthorized` or `account_suspended` ([errors](./errors.md)). Both clients persist the new refresh token automatically.
:::

---

## Setup

### Check setup status

```
GET /api/setup/status
```

Returns `{ "configured": false }` if no admin account exists yet; `{ "configured": true }` otherwise.

### Create first admin

```
POST /api/setup/first-admin
```

Only available when `configured: false`.

```json
{ "email": "admin@example.com", "password": "secure-password" }
```

---

## Me (Current user)

### Get profile

```
GET /api/me
```

Returns `id`, `email`, `roleId`, `permissions` (the role's current permissions, resolved on every call), `language` when set and `defaultLanguage` (the instance default language from the settings) when set. `defaultLanguage` needs no permission: every user needs it to pick the dashboard language when they have no personal choice and the browser language is not supported. The dashboard reads this route when restoring a session so a role change applies after a reload.

### Set language

```
PATCH /api/me/language
```

```json
{ "language": "it" }
```

Sets the caller's own dashboard language (1-10 characters). No extra permission: a user can change only their own. `GET /api/me` and the login response return `language`.

### Update profile

```
PUT /api/me
```

```json
{ "newEmail": "new@example.com", "currentPassword": "old", "newPassword": "new-password" }
```

---

## Models

A model listed here (`ModelConfig`-shaped) is always backed by a
[Model Instance](#model-instances) bound to a [Connection](#connections)
under the hood; these endpoints are a convenience layer over that pair. Each
model in the response carries a `connectionId` pointing at the connection it
resolves against. See [Connections](#connections) and
[Dashboard: Models: Preconfigured vs Custom Connection](../dashboard/models.md#preconfigured-vs-custom-connection)
for the higher-level explanation.

### Model catalog

```
GET /api/models/catalog
```

**Auth**: `Authorization: Bearer <jwt>` (requires `model:read`; `settings:read` is not needed)

Returns the proposed catalog models per provider (see [which models are proposed](../concepts/providers.md#which-models-are-proposed)), each flagged `isConfigured` when already registered and carrying its `kind` (`chat`, `embedding` or `decision`, see [Model kind](#model-kind); the older booleans `embedding` and `decision` stay for compatibility). It feeds the model picker, so it follows the model permissions, unlike the catalog repository settings routes (`/api/catalog/*`), which need `settings:read` or `settings:write`.

### Probe a catalog repository

```
GET /api/catalog/probe?url=<repository URL>
```

**Auth**: `settings:write`. Reads the repository the way the sync does (index, then the file it names, checksum included) and changes nothing: no status, no cache, no list. `url` is required (`400` `url required` without it).

**Response `200`:** `{ ok: true }`, or `{ ok: false, error, errorCauses }`: `error` is the English text for logs, `errorCauses` lists each failed file as `{ code, file, status?, version? }` with `code` one of `http_error`, `timeout`, `unreachable`, `invalid_content`, `checksum_mismatch`, `no_file` (`CATALOG_ERROR_CODES` in `shared`). Clients translate the code. The fallback to `providers.json` follows [providers](../concepts/providers.md#how-resolution-works).

### List models

```
GET /api/models
GET /api/models?status=enabled
```

**Auth**: `Authorization: Bearer <jwt>` (requires `model:read`)

`status` keeps only the models in that state: `enabled` (can receive traffic: this is the list of selectable models), `disabled`, `new` (loaded from the catalog, not yet enabled), `unavailable`, `connection_disabled`, `orphan` (connection deleted). A model has exactly one state; when several apply the order is `orphan`, `unavailable`, `connection_disabled`, `new`, `disabled`. Any other value is a `400` `validation_failed` on `status`.

**Response `200`:** array of models, including those on disabled connections.
Each entry includes `connectionId`; secret fields (`apiKey`, `cfClearance`,
and the other provider-specific credential fields) are always redacted, use
[Get Model API key](#get-model-api-key) to read the plaintext key.
`billing: "subscription"` is present only on a subscription model: a provider of `anthropic-oauth`, `openai-oauth` or `github-copilot` with no price above 0 (base, cache, tiers or time-of-day windows); any other model has no `billing` field. The catalog lists (`GET /api/models/catalog`, `GET /api/connections/:id/catalog`) carry it on the same rule, from the catalog price.
`GET /api/models/:id` (requires `model:read`) returns one model with the same shape as a list entry (`404` for an unknown id; a model whose connection is gone is shown, as in the list).
`detected` (Ollama models probed at least once) is what the server declares about reasoning: `{ thinking, levels?, source: "ollama", at }`; it is read only and never accepted on input, and a `PUT` never drops it. `effective` is the one reading of it, always present: `supported` (`true`/`false`/`null` = unknown: detected, else the catalog), `levels` (`null` = not declared), `origin` (`detected`, `catalog`, `unset`), `default` and `defaultLevel` (the values saved in `capabilities`; nothing is on unless set), `defaultOrigin` (`manual` when the capabilities are pinned, `catalog`, `unset`) and `storedIgnored` (`true` when the saved default is excluded by the detection, so it is not applied; `capabilities` then shows the value applied).
`connectionEnabled` is `false` when the model's connection is disabled (read only, never accepted on input).
`kind` is `chat`, `embedding` or `decision` (read from the capabilities, see [Model kind](#model-kind)).
Each entry may also carry:
- `catalogDefaults` (if model is in catalog): object with keys: `inputPerMillion`, `outputPerMillion`, `cachePerMillion`, `cacheWritePerMillion`, `pricingTiers`, `pricingSchedule`, `contextWindow`, `capabilities`, `capabilitySources` (official page URL per capability, absent when not declared) (whichever were synced from the catalog)
- `fieldOverrides` (if any): object with field names as keys, all values set to `true`
- `conformance` (if the model was checked): see [Run Model Conformance](#run-model-conformance)
- `verifiedCapabilities`, `verifiedAt` (if the model was checked): shortcuts for `conformance.verified` and `conformance.verifiedAt`
- `currentPrice` (if the model has a price): `{ inputPerMillion, outputPerMillion, window?, nextChangeAt? }`, the price a call started now pays below the first pricing tier: the active [price window](../concepts/models.md#price-windows) (`window` = its label, or `from-to timezone` when it has none) or the base price; `nextChangeAt` (ISO) is when the applied price changes next, absent when it does not change in the next 8 days

### Selecting a model: `model_not_selectable`

A write that **adds** a model which cannot receive traffic (not in state `enabled`) is refused with `400`:

```json
{
  "error": "model_not_selectable",
  "message": "Model \"openai/gpt-5.1\" cannot be selected: it is disabled. Enable it in Models (routerly model enable openai/gpt-5.1) or choose another model.",
  "fields": [{ "path": "models[1].modelId", "message": "model disabled", "modelId": "openai/gpt-5.1", "status": "disabled" }]
}
```

It applies to `POST /api/routers`, `PUT /api/routers/:id`, `PATCH /api/routers/:id/guardrails`, `PUT /api/routers/:id/tokens/:tokenId`, `POST /api/profiles`, `PATCH /api/profiles/:id`, `POST /api/experiments` and `PATCH /api/experiments/:id`: targets, policy and fallback models, ranking decision model, security rules, Compactor, Rewrite, call configuration, token restrictions and experiment judge. `status` is one of the states of [List Models](#list-models).

The rule is per resource: a model the saved router, profile or experiment already holds anywhere is accepted, so saving it unchanged, reordering and removing always work. A new resource refuses every such model. The passthrough entry is exempt. Assigning a saved profile to a router (`PUT /api/routers/:id/profiles`) and cloning a profile (`POST /api/profiles/clone`) are not checked.

### Create model

```
POST /api/models
```

**Auth**: `Authorization: Bearer <jwt>` (requires `model:write`)

```json
{
  "id": "gpt-5-mini",
  "provider": "openai",
  "apiKey": "sk-...",
  "inputPerMillion": 0.25,
  "outputPerMillion": 2.0,
  "contextWindow": 128000,
  "capabilities": { "tools": true, "json": true, "reasoningEffort": true },
  "fieldOverrides": { "inputPerMillion": true }
}
```

**Request fields:**
- `connectionId` (optional): bind the model to an existing connection instead of supplying credentials inline. When present, `apiKey`/`endpoint`/`cfClearance` and the other credential fields are ignored; the connection's provider must match `provider` (`400` otherwise, `404` if `connectionId` does not exist).
- When `connectionId` is **absent**, `apiKey`/`endpoint`/`cfClearance` (and any provider-specific credential fields) are used to create a dedicated, single-model connection with id `conn-for-<id>`, and the model binds to it. This is the same wire shape the endpoint accepted before the connections cutover, so existing integrations are unaffected.
- `cachePerMillion` / `cacheWritePerMillion` (optional): USD per 1M cache-read / cache-write tokens. When `cacheWritePerMillion` is unset, cache writes bill at `inputPerMillion`. Both are accepted by `POST` and `PUT`, and setting a different value pins the field against catalog sync (same as the other prices).
- `timeout` (optional): upstream request timeout in milliseconds, positive integer (default `60000` when omitted). Non-integer or non-positive values return `400`. Returned on the model. On `PUT`, omitting it keeps the current value and `null` resets it to the default.
- On `PUT`, `cachePerMillion` omitted keeps the stored price (also when `inputPerMillion`+`outputPerMillion` are sent); `null` removes it. `pricingTiers` omitted in a full pricing body clears the tiers.
- `cost.pricingSchedule` (optional): time-of-day [price windows](../concepts/models.md#price-windows), array of `{ label?, days?, from, to, timezone, inputPerMillion, outputPerMillion, cachePerMillion?, cacheWritePerMillion?, pricingTiers? }`. On `PUT`, omitted keeps the stored windows, also in a full pricing body (`inputPerMillion`+`outputPerMillion`, unlike `pricingTiers`); `[]` removes them. Errors: `400 validation_failed` with `fields[].path` (e.g. `cost.pricingSchedule[1].to`) for a malformed time, an unknown or mixed timezone, empty or repeated `days`, a negative price, overlapping windows or a schedule without the base price; `400 pricing_window_tiers_required` (path `cost.pricingSchedule[i].pricingTiers`) when the model has `pricingTiers` and a window has none. A malformed `cost` object (not an object, an unknown key, a negative price, `pricingTiers` or `pricingSchedule` not an array) is also a `400 validation_failed` with the path (e.g. `cost.pricingSchedule`); until this release it answered `{ "error": "<sentence>" }`. Requires `model:write` (admin, operator); a role without it gets `403`.
- `fieldOverrides` (optional): object mapping field names to `true` to lock them against catalog sync. Supported fields: `inputPerMillion`, `outputPerMillion`, `cachePerMillion`, `cacheWritePerMillion`, `pricingTiers`, `pricingSchedule`, `contextWindow`, `capabilities`.
- `kind` (optional): `chat`, `embedding` or `decision`, see [Model kind](#model-kind). Omitted: the catalog and the id decide (an embedding id such as `text-embedding-3-small` is saved as `embedding`).

**Response `201`:** the created model (redacted), including `connectionId` and `kind`.
- `catalogDefaults` (if model is in catalog): last known catalog values for each tracked field
- `fieldOverrides` (if any): which fields are locked against auto-sync

**Errors**: `409` a model with this `id` already exists · `400` `connectionId` given but its provider does not match `provider` · `400` `validation_failed` on `kind` (see [Model kind](#model-kind)) · `404` `connectionId` given but not found · `403` insufficient permissions

### Model kind

`kind` is accepted by `POST /api/models`, `PUT /api/models/:id`, `POST /api/instances`, `PATCH /api/instances/:id` and `POST /api/connections/:id/models/import`, and answered by every model and catalog response. It is written as the capability flags, never as a field of its own:

| `kind` | Stored capabilities |
|--------|---------------------|
| `chat` | `embedding` and `decision` removed; `embedding: false` when the upstream id reads as embedding (so it stays chat) |
| `embedding` | `embedding: true`, `decision` removed |
| `decision` | `decision: true`, `embedding` removed |

A request with `kind` pins `fieldOverrides.capabilities`, also when the body sends its own `fieldOverrides`: the catalog sync keeps the kind. Audited as `model:update` / `model:create` / `instance:*` / `catalog:import` with `details.kind`.

**Errors** (`400`, body `{ error: "validation_failed", code?, message, fields: [{ path: "kind", message }] }`, nothing is written):
- a value other than `chat`, `embedding`, `decision`;
- `code: "kind_conflict"`: `capabilities` in the same body says the opposite (`kind: chat` with `embedding: true` or `decision: true`; `kind: embedding` with `embedding: false` or `decision: true`; `kind: decision` with `embedding: true` or `decision: false`);
- `code: "kind_not_supported"`: a decision provider (TypeSafe AI) with a kind other than `decision`.

**Kind of a model in use.** `PUT /api/models/:id` that changes the kind of a model used by routers, profiles or experiments is saved and answers `warnings: [{ code: "kind_changed_in_use", message, usages: [{ modelId, type, id, name }] }]` (`usages` as in [Delete model](#delete-model)).

**Permissions**: the endpoint's own (`model:write` for `/api/models`, `connections:manage` for `/api/instances`, both for the import); reads need `model:read` (`connections:read` for `/api/instances`). Roles: admin and operator write, viewer reads; an API token needs the permission in its scope.

### Update model

```
PUT /api/models/:id
```

**Request body** (all fields optional):
```json
{
  "inputPerMillion": 0.5,
  "fieldOverrides": { "inputPerMillion": true, "contextWindow": false }
}
```

Changing a field value automatically sets `fieldOverrides[fieldName] = true`. To unlock a field for auto-sync, send `"fieldOverrides[fieldName] = false"`. When all overrides are cleared, the `fieldOverrides` object is removed from the model config.

**`connectionId` rebinding:**
- Send `connectionId` to rebind the model to a different existing connection (same provider-match / `400`/`404` rules as create). If the model was previously on its own dedicated `conn-for-<id>` connection and no other model still references it, that dedicated connection is deleted as part of the rebind.
- Omit `connectionId`: if the model is currently on a shared connection and the body carries no `apiKey`/`cfClearance`, the shared binding is left untouched (a plain field edit does not silently detach the model from its shared connection). If the model is on its own dedicated connection, or the body includes new credentials, the dedicated `conn-for-<id>` connection is created/updated from them (empty `apiKey`/`cfClearance` keeps the currently stored credentials).
- Renaming a model's `id` (via body `id`) also renames its dedicated connection from `conn-for-<old-id>` to `conn-for-<new-id>` when that connection is still single-model.

### Enable or disable models

```
POST /api/models/state
```

**Auth**: `Authorization: Bearer <jwt>` (requires `model:write`)

```json
{ "ids": ["openai/gpt-4o", "openai/gpt-4o-mini"], "enabled": true }
```

Sets `enabled` on every listed model and clears its `isNew` mark. All-or-nothing: an unknown id returns `404` `{ error, unknown }` and nothing is written. Audited as `model:enable` / `model:disable`. A disabled model, and one with `unavailable` set, is skipped by routing but stays in the routers that list it.

**Response `200`:** `{ models: [...] }` the updated models. **Errors**: `400` invalid body · `403`

### Delete model

```
DELETE /api/models/:id[?cascade=true]
POST /api/models/delete   { "ids": ["openai/gpt-4o", "..."], "cascade": false }
POST /api/models/usages   { "ids": ["openai/gpt-4o"] }
```

`usages` (requires `model:read`) answers `{ usages: [{ modelId, type, id, name }] }`: every router (`type` = `router`, `orchestrator`, `passthrough`; also through a router token or a policy), user profile (`profile`) and experiment (`experiment`) that uses one of the models. Shown before deleting.

Delete (requires `model:write`) is all or nothing. Without `cascade`, a model in use answers `409` `{ error, code: "model_in_use", usedBy, usages }` and nothing is deleted. With `cascade` every use is removed first (list entries are dropped; a single-model slot such as a scoring or judge model takes its first fallback, or is cleared; an experiment judge on the model is removed), then the models: if a write fails the files already written are restored. The bulk form answers `200` `{ deleted, detached }`; the single form `204`. Each model is audited as `model:delete` with the `detached` uses. `DELETE /api/instances/:id` accepts the same `cascade` parameter.

**Errors**: `400` invalid body · `404` `{ error, missing }` model not found (nothing deleted) · `409` model in use, see above · `403` insufficient permissions

If the model owned its dedicated `conn-for-<id>` connection and no other model instance references it, the connection is deleted along with the model.

### Model limit status

```
GET /api/models/:id/limits
```

Remaining quota of each limit of the model, counted over all routers. Each entry: `metric`, `window`, `value`, `current`, `remaining`, `resetsAt` (ISO, absent for an idle session), `source` (`estimated` = computed by Routerly from its usage records, `provider` = read from the provider's response headers), `scope` (`global` when counted across routers) and `reference` (source of a catalog-declared limit). Entries of limits with a `providerWindow` add `quotaSource` and `stale`, and every entry carries `limit`, the configured limit it comes from, with the field names below. Limit window types: `period`, `rolling`, `session` (`sessionHours`), `days` (`periodDays` + `anchorDate`). Metrics: `cost`, `calls`, `input_tokens`, `output_tokens`, `total_tokens`, `provider_units` (+ `unitsPerCall`). Optional `scope` (`router`|`global`), `providerWindow` (e.g. `requests`, `unified-5h`, or `balance`: the [prepaid balance floor](../concepts/budgets-and-limits.md#prepaid-balance-floor), `metric: "cost"` only, `value` = USD to keep), `providerMaxPercent` (1-100, only with a `providerWindow` other than `balance`: the model [stops at that percentage](../concepts/budgets-and-limits.md#stop-below-100-of-a-provider-window) of `value`, and the entry's `value` is that ceiling). Invalid limits are rejected with `400` and a message naming the field. When the model has no limits of its own, the limits declared by the provider catalog (`catalogDefaults.limits`) apply.

### Detect model reasoning

```
POST /api/models/:id/detect
```

**Auth**: `Authorization: Bearer <jwt>` (requires `model:write`)

Asks Ollama again whether the model reasons (the probe described in [Reasoning detected by Ollama](../concepts/models.md#reasoning-detected-by-ollama)) and stores the answer as `detected`. It never changes `capabilities` or `fieldOverrides`. Audit action `model:detect`.

**Response `200`:** `{ "changed": true, "detected": { "thinking": true, "levels": ["low","medium","high"], "source": "ollama", "at": "..." }, "effective": { ... } }` (`changed` is `false` when the answer is the same as before).

Errors: `404` unknown id; `409` the model's connection no longer exists, or is disabled (no probe is made); `400 validation_failed` the model is not on an `ollama`/`ollama-cloud` connection; `502 { "error": "detect_failed", "reason": "offline|timeout|unauthorized|not_found|bad_response", "message" }` Ollama did not answer: nothing is written and the previous `detected` stays.

**Permissions**: `model:read` for `GET`, `model:write` for `PUT` and `detect` (no new permission). Admin and operator have both; a viewer reads and gets `403` on `PUT` and `detect`; an API token needs the permission in its scope. `PUT /api/models/:id` refuses with `400 validation_failed` (`fields[].path` = `capabilities.thinking` or `capabilities.thinkingLevel`) a request that turns `thinking` on, or sets a level, that the detection excludes (model not reasoning, or a level outside `detected.levels`).

### Run model conformance

```
POST /api/models/:id/conformance
```

**Auth**: `Authorization: Bearer <jwt>` (requires `model:write`)

Runs the provider conformance corpus against the model through the production adapter path (requests are not counted in usage) and stores the result on the model. `GET /api/models` returns it as `conformance`; a model that was never checked has no such field.

**Response `200`:**
```json
{
  "verifiedAt": "2026-11-11T10:00:00.000Z",
  "status": "limited",
  "verified": { "tools": true, "json": false, "streaming": true },
  "cases": [
    { "id": "json-mode", "status": "fail", "detail": "400 ...", "durationMs": 412 }
  ]
}
```

`status` is `conformant` when no case failed, otherwise `limited`. `verified.<capability>` is `true` when all its cases passed and `false` when any failed; capabilities the model does not declare are omitted and their cases are `skip`.

**Errors**: `404` model not found · `400` embedding or decision models · `403` insufficient permissions

### Get model API key

```
GET /api/models/:id/apikey
```

**Auth**: `Authorization: Bearer <jwt>` (requires `model:write`)

Returns the plaintext credential of the connection the model is currently
bound to. To rotate the key, use [Update Model](#update-model) (or, for a
model on a preconfigured connection, [Update Connection](#update-connection))
with a new `apiKey`.

**Response `200`:**
```json
{ "apiKey": "sk-..." }
```

`apiKey` is `null` for oauth/web-session providers (`anthropic-oauth`, `openai-web`, etc.), whose credentials are never returned in plaintext.

**Errors**: `404` model not found · `403` insufficient permissions

---

## Provider descriptors

### List provider descriptors

```
GET /api/providers/descriptors
```

**Auth**: `Authorization: Bearer <jwt>` (requires `connections:read`)

Returns the static registry of provider types Routerly knows how to connect to
(distinct from the model **catalog** - see [Catalog](#catalog)). Used by the
dashboard to populate the provider dropdown when creating a connection.

`quotaRead` is `true` when Routerly can [read the quota from the provider](../reference/quota-sources.md#provider-read)
for a connection with a key at the provider's default address. For a saved connection the answer is
[`providerRead.supported`](#provider-read-state), which also looks at its credential and address.

**Response `200`:**
```json
[
  {
    "id": "openai",
    "label": "OpenAI",
    "protocol": "openai",
    "supportLevel": "native",
    "nativeCapabilities": { "vision": true, "tools": true, "json": true },
    "quotaRead": false
  },
  {
    "id": "anthropic-oauth",
    "label": "Anthropic (OAuth)",
    "protocol": "anthropic",
    "supportLevel": "oauth",
    "nativeCapabilities": { "thinking": true, "vision": true, "tools": true, "json": true }
  }
]
```

**Fields:**
- `id` - provider identifier, used as `providerId` on a connection
- `protocol` - wire protocol the connection speaks: `openai`, `anthropic`, `gemini`, or `custom`
- `supportLevel` - how credentials are supplied: `native` (plain API key), `compatible` (OpenAI-compatible custom endpoint, plain API key), `oauth` (OAuth access/refresh token pair, encrypted at rest), `web` (browser session cookie, encrypted at rest)
- `nativeCapabilities` - capability flags (`tools`, `thinking`, `vision`, `json`, `embedding`, `decision`) the provider natively supports, used as defaults for model instances

**Errors**: `403` insufficient permissions

---

## Connections

A connection stores credentials for one account with one provider (see
`providerId`, from [Provider Descriptors](#provider-descriptors)). A connection
does not expose any models by itself - create [Model Instances](#model-instances)
on top of it to make models routable.

### List connections

```
GET /api/connections[?quota=1][&routerId=<id>]
```

**Auth**: `Authorization: Bearer <jwt>` (requires `connections:read`: admin, operator and viewer)

**Response `200`:** array of connections with `credentials` always `undefined` (never returned by any connections endpoint, on any provider `supportLevel`). `resolvedEndpoint` (read-only) is the endpoint the connection really uses: its own `endpoint`, or the provider default when none was set (e.g. `http://localhost:20128/v1` for `omniroute`); absent when neither exists.
```json
[
  { "id": "conn-uuid", "providerId": "openai", "label": "Main OpenAI", "enabled": true, "resolvedEndpoint": "https://api.openai.com/v1", "pause": null }
]
```

Each connection carries `pause`, the [connection pause](#connection-pause) derived from the live resilience state (never saved; a `pause` sent to `POST` or `PATCH` is ignored). With `?quota=1` each connection also carries `windows`, the same list and field names as `GET /api/connections/{id}/quota`, and its [`providerRead`](#provider-read-state); without the parameter `windows` is absent and the answer stays light. With `routerId` only the connections of that router are listed (see [Quota of a router](#quota-of-a-router)).

**Errors**: `403` insufficient permissions

#### Connection pause

`pause` is `null` when the connection is not paused by a provider limit, otherwise:

```json
{ "until": "2026-12-08T15:00:00.000Z", "window": "unified-5h", "source": "provider", "scope": "connection" }
```

- `until`: end of the pause, ISO 8601 UTC. `window`: the rejected quota window, when the provider named one. `source`: what set the end, `provider` (the provider's reset), `retry-after` or `backoff` (no provider data).
- `scope: "connection"`: the account itself is paused. `scope: "models"`: only some of its models are (a family window such as `unified-7d_opus`); `modelIds` lists them, sorted, and `until`/`window`/`source` are those of the farthest end. A connection pause wins over the model pauses.
- A lockout, an open circuit breaker or a cooldown without `reason` is not a quota pause.
- When the resilience module is off the field is **absent**: the state is unknown, never "not paused". A disabled connection still reports its pause.
- Resume with `POST /api/resilience/reset { "level": "connection", "id": "<id>", "includeModels": true }` (see [Resilience state](#resilience-state)).

#### Provider read state

`GET /api/connections/{id}/quota` and `GET /api/connections?quota=1` carry `providerRead`, the state of the [provider read](../reference/quota-sources.md#provider-read):

```json
{ "state": "ok", "supported": true, "lastReadAt": "2026-12-09T10:00:00.000Z", "nextReadAt": "2026-12-09T10:01:00.000Z", "errorCategory": null }
```

`state`: `disabled`, `unsupported`, `ok`, `stale` or `unavailable`. `supported`: a reader exists for the connection, whether or not the read is on. `errorCategory`: `null`, `auth`, `scope` (the credential works for calls but may not read the quota), `timeout`, `network`, `invalid_response` or `rate_limited`.

### Quota of a router

```
GET /api/connections?quota=1&routerId=<id|name>
GET /api/connections/:id/quota?routerId=<id|name>
```

`routerId` takes the router id or its name; the name is looked up among all routers, so a router outside the caller's assignment answers `403` by name as well as by id.

**Auth**: `connections:read` as without the parameter, plus `router:read` and access to the router (admin, operator, viewer and API tokens that hold both). **Errors**: `403` without a permission; `403 router_not_assigned` for a router outside the caller's assignment; `404 router_not_found`.

- The list keeps the connections the router can call: those of its models and of its [dedicated accessory models](../concepts/routing.md) while that rule is on. An orchestrator lists the connections of its candidates; a passthrough router only those of its own target models.
- When the router is of kind `router` and its routing profile (or its own policies) has [`quota-throttle`](../concepts/routing.md#quota-throttle) on, each window of its connections that the policy considers carries `throttle`:

| Field | Meaning |
|---|---|
| `cap` | Cap in force, percent of the window |
| `grant` | Share of the requests let through, 0 to 1. Below 1 the connection is slowed down |
| `pacePerHour` | Percent per hour that reaches the cap exactly at the reset (0 when already at the cap) |
| `paceMark` | Percent of the window reached after one hour at that pace (by the reset if sooner), never above `cap` |

`pacePerHour` and `paceMark` appear only while the policy judges by pace (`rateControl` on and a measured series from the provider read). A window the policy cannot judge (stale, no reset time, just opened) carries `cap` alone. No `throttle` for window kinds outside the policy's `kinds`, on an orchestrator or passthrough router, with the policy off, on a router with a single model (the policies run only when there is more than one model to choose from, so no cap applies), or on a connection outside the router (the detail still answers `200`).

With two or more models of which only one is usable for a given request (limits, privacy), that request still skips the policies, whatever `grant` says.

The read changes nothing: the policy's memory is never written by it, so the next request gets the same grant. Without `routerId` both answers are as before.

### Refresh the provider quota

```
POST /api/connections/{id}/quota/refresh
```

**Auth**: `connections:manage` (admin, operator, or a token holding it; viewer gets `403`). No body.

Reads the provider's quota now instead of waiting for the interval. **Response `200`:** `{ "read": true, "providerRead": {...}, "windows": [...] }`. `read: false` means no call was made: the last attempt is less than 30 seconds old, or the provider rate limited the reads and the wait is not over. A read that fails is still a `200`, with the category in `providerRead.errorCategory`.

**Errors**: `404` unknown connection; `409 quota_provider_disabled` (connection disabled or read not turned on); `409 quota_provider_unsupported` (no reader for the provider), both `{ error, message }`.

### Create connection

```
POST /api/connections
```

**Auth**: `Authorization: Bearer <jwt>` (requires `connections:manage`)

```json
{
  "providerId": "openai",
  "label": "Main OpenAI",
  "credentials": { "apiKey": "sk-..." },
  "endpoint": "https://api.openai.com/v1",
  "enabled": true
}
```

**Fields:**
- `providerId` - must match a known provider id from [Provider Descriptors](#provider-descriptors) (required)
- `providerName` - upstream provider behind a `custom` connection, e.g. `deepseek` (optional). Free text: it names the service the `endpoint` belongs to, and models created on the connection use it as their ID prefix (`deepseek/deepseek-r1`). Routing still dispatches on `providerId`
- `label` - unique name for the connection (optional). Blank or absent means the server generates one from the provider (`openai`, then `openai-2`, `openai-3`, ...), or from `providerName` for a `custom` connection. A name another connection already uses is rejected
- `credentials` - arbitrary key-value object; shape depends on `supportLevel` (required, may be `{}`). See **Credential encryption** below
- `endpoint` - override base URL, e.g. for `custom`/Azure-style deployments (optional)
- `enabled` - whether the connection is usable by routing (required)

Responds `201 Created` with the connection (secrets redacted) and the first catalog `sync` summary.

**Credential encryption (oauth/web providers):**

For providers with `supportLevel: "oauth"` or `"web"`, plaintext credential
fields are encrypted server-side before being written to disk, and the
plaintext keys are stripped from the stored config. The API never returns
`credentials` on any response, on any provider.

| `supportLevel` | Plaintext input field | Stored (encrypted) field | Required |
|---|---|---|---|
| `oauth` | `oauthPlain` | `oauthEnc` | yes |
| `oauth` | `refreshPlain` | `refreshEnc` | no |
| `web` | `cookiePlain` | `cookieEnc` | yes |
| `web` | `cfClearancePlain` | `cfClearanceEnc` | no (openai-web only) |

OAuth tokens (`anthropic-oauth`, and `openai-oauth`'s `oauthPlain`/`refreshPlain`) are one
string: the ends are trimmed on save, and a token with a space or line break inside is refused
with `400` `oauth_token_whitespace` before anything is written (`fields` names each offending input,
for example `credentials.oauthPlain`). The stored token is never edited silently. `openai-oauth`'s
`apiKey` is the auth file path and is only trimmed. The same check applies to `POST /api/models`
and `PUT /api/models/:id` (`apiKey`, and a token copied with `cloneFrom`).

`ollama-cloud` and `minimax` need their API key: `POST /api/connections` and a `PATCH` that leaves an `ollama-cloud` or `minimax` connection without a stored key answer `400` `api_key_required` (`fields` names `credentials.apiKey`), before anything is written.

Any other field on `credentials` (e.g. `expiresAt` for oauth providers) passes
through untouched. For `native`/`compatible` providers (e.g. plain `apiKey`),
`credentials` passes through entirely untouched - plaintext-at-rest is
intentional for those providers.

**Response `200`:** the created connection, `credentials` omitted (see List Connections above).

**Errors**: `400` invalid body / unknown `providerId` / `label_taken` (`{"error":"label_taken","message":"Label \"<name>\" is already used by another connection"}`) / `oauth_token_whitespace` (an OAuth token with a space or line break inside) / `api_key_required` (an `ollama-cloud` connection without its key) · `403` insufficient permissions

### Update connection

```
PATCH /api/connections/:id
```

**Auth**: `Authorization: Bearer <jwt>` (requires `connections:manage`)

**Request body** (all fields optional, same shape as create):
```json
{ "label": "Renamed", "credentials": { "oauthPlain": "new-access-token" } }
```

`privacy` (on create and update): the connection's [privacy claims](../concepts/privacy.md#claims), `{ retention?, training?, region? }`. On update, omit it to keep the stored value, send `null` to clear it, send an object to replace it. See [Privacy metadata](#privacy-metadata-connection-instance-and-model-field).

Sending `"label": ""` regenerates the name from the provider; sending a name
another connection already uses returns `400 label_taken`.

When `credentials` is present in the body, it **replaces** the stored
credentials object wholesale (not a deep merge) - resend every field you want
to keep, following the same `oauthPlain`/`refreshPlain`/`cookiePlain`/`cfClearancePlain`
convention as create. Only the fields present in the submitted `credentials`
object are encrypted; omitted plaintext fields simply don't produce an
encrypted counterpart.

**Response `200`:** the updated connection, `credentials` omitted.

**Errors**: `400` invalid body / `oauth_token_whitespace` (see Create Connection) · `404` connection not found · `403` insufficient permissions

### Sync connection with the catalog

```
POST /api/connections/:id/sync
```

**Auth**: `Authorization: Bearer <jwt>` (requires `connections:manage`)

Loads and tracks the provider's catalog models for a connection with `catalogSync: true`. New models are created disabled with `isNew: true` and `source: "catalog"`; catalog models the catalog dropped or deprecated get `unavailable: "removed" | "deprecated"` (cleared when they return). Nothing is read from the provider (ROUT-862): the sync never calls `/models`. A catalog model whose kind no router can use (realtime, audio, image, responses-only...) is never created as `new`, and an instance of such a kind gets `unavailable: "unsupported_kind"` (disabled automatically like `removed`: event `config.model_unavailable`, restored when the catalog says it is usable again, only if the sync disabled it). An instance a model test marked (`unavailableBy: "test"`, see [Test Models](#test-models)) is left alone by the sync; `removed` and `deprecated` always win. `enabled` and values pinned in `fieldOverrides` are never changed. Audited as `catalog:sync`.

**Response `200`:** `{ added: string[], unavailable: string[], restored: string[], skipped: [{ upstreamModelId, reason }], catalogAvailable: boolean, upstream?: [{ connectionId, status: "ok" | "unsupported" | "error", error?, count? }] }`

**Errors**: `400` `catalog_sync_disabled` · `404` connection not found · `403`

`POST` and `PATCH /api/connections` accept `catalogSync` (boolean; default on for new connections except `ollama`, `custom`, `azure-openai`). Creating or enabling it runs a first sync and returns its summary as `sync`.

They also accept `quotaBased` (boolean): `true` makes the models of the connection quota models, `false` makes them pay-per-use even on a subscription provider; `null` on `PATCH` clears it back to automatic (decided by the provider and the declared windows). A non-boolean is `400`. Used by [Quota models last](../concepts/routing.md#quota-models-last-quotalastresort).

They also accept `quotaCost` (`{ "inputPerMillion": 15, "outputPerMillion": 75 }`, USD per 1M tokens): the [equivalent price](../concepts/routing.md#quota-cost) the `cheapest` and `decision` policies read for the quota models of the connection. Both numbers are required, `>= 0`, and no other key is accepted. On `PATCH` omit it to keep the stored value and send `null` to remove it (back to the public price of each model); on create `null` means none. It never changes recorded costs or budgets, and it is stored but unused on a pay-per-use connection. `GET /api/connections` returns it (`connections:read`); writing needs `connections:manage` (admin and operator; a viewer gets `403`).

An invalid body of `POST` or `PATCH /api/connections` answers `400` `{ "error": "validation_failed", "message": "Invalid connection", "fields": [{ "path": "quotaCost.outputPerMillion", "message": "..." }] }` (until this release: `{ "error": { "formErrors", "fieldErrors" } }`).

They also accept `quota` (`{ header?, headerMaxAgeSec?, declared?[], freeWindow?, weights?, alertAt?, provider? }`, `null` on `PATCH` clears it, weights included; window keys (`declared[].window`, `freeWindow`) are 1-40 lowercase letters, digits, `-` and `_`, for example `unified-7d_opus`; `quota` is replaced as a whole, so a `PATCH` that changes only the weights sends the rest of the saved quota with them; same error contract, 400 on a bad window or a `units` window without `limit`). `weights` (`{ input?, output?, cacheRead?, cacheWrite? }`, numbers `>= 0`, 0 valid, no other key) are the [quota weights](../reference/quota-sources.md#quota-weights): a negative or non-numeric value answers `400 validation_failed` with `fields` such as `quota.weights.input`. They never make a connection quota-based. `alertAt` (whole numbers 1-100, at most 10, no repeats) are the thresholds of the [quota alerts](../reference/quota-sources.md#quota-alerts) of the connection's subscription windows; absent or `[]` means no alert; `0`, `101`, `50.5`, a repeat or an 11th value answers `400 validation_failed` with `fields` such as `quota.alertAt[0]`; they are stored in ascending order. `provider` (`{ enabled?, intervalSec?, maxAgeSec?, historyHours? }`, no other key) turns on the [provider read](../reference/quota-sources.md#provider-read), off by default; a value out of range answers `400 validation_failed` with `fields` such as `quota.provider.intervalSec`. Sources, order and expiry: [real-quota sources](../reference/quota-sources.md). Limit snapshots add `quotaSource` and `stale` for limits with a `providerWindow`. `GET /api/connections/{id}/quota` (`connections:read`, `404` for an unknown connection) answers `{ windows: [{ window, kind, unit, limit, used, remaining, resetsAt?, readAt, validUntil?, origin, stale }], weights: [{ modelId, input, output, cacheRead, cacheWrite }], alertAt: number[] }`: the reading that answers for each window after the source chain, and for each model of the connection the four effective quota weights, each `{ value, origin, priceProvider? }` with `origin` `set` (on the connection), `price` (ratio of the model price to its input price; `priceProvider` names the pay-per-use twin whose list price was used) or `unknown` (`value: null`). `alertAt` is the saved list of alert thresholds, `[]` when none. The answer also carries `pause`, the [connection pause](#connection-pause) (`null`, an object, or absent when the resilience module is off). A window of `kind` `balance` is the money left on a prepaid account; `limitDerived: true` marks a `limit` derived from the highest balance since the last top-up ([prepaid balance](../reference/quota-sources.md#prepaid-balance)). An empty `windows` means no reading, never 0%.

### OpenAI account login

```
POST   /api/oauth/openai/login            { "label"?, "connectionId"? }
GET    /api/oauth/openai/login/:loginId
DELETE /api/oauth/openai/login/:loginId
```

**Auth**: `Authorization: Bearer <jwt>` (requires `connections:manage`; admin and operator hold it, a viewer gets `403`).

Device-code login for an `openai-oauth` connection. `POST` starts it and answers `{ loginId, status: "pending", verificationUrl, userCode, expiresAt, ... }`: the user opens `verificationUrl` on any device and enters `userCode`. `GET` reports the status (`pending`, `completed` with the `connectionId`, `denied`, `expired`, `cancelled`, `error`); `DELETE` cancels a pending login. Without `connectionId` a new connection is created on completion (named `label`); with it, that connection is re-authenticated. The credentials are stored encrypted in the Routerly data directory and refreshed automatically; they never appear in an answer, log or audit entry. `404` for an unknown `loginId` or a connection that is not `openai-oauth`. Audit `connection:oauth-login-start`, `connection:oauth-login`, `connection:oauth-login-cancel`. `POST /api/test/openai-oauth` also accepts `{ "connectionId" }` to test a connection's own credentials; that form refreshes the stored credentials, so it needs `connections:manage` on top of `model:read` (`403` otherwise).

### Catalog of a connection

```
GET /api/connections/:id/catalog
```

For `github-copilot` the entries are the chat models of the account's subscription (`GET /models` of its Copilot host), with catalog price and limits when the catalog knows the id, `pricing: null` otherwise. For `openai-oauth` they are the models the ChatGPT account can use (read from the Codex backend with the connection's own login; usage counts against the subscription quota, so no per-token price is shown). The import route uses the same list. Errors: `422 authorization_expired` (connect the account again), `502 github_unreachable` for `github-copilot`, `502 account_unreachable` for `openai-oauth`.

**Auth**: `Authorization: Bearer <jwt>` (requires `connections:read` and `model:read`)

The proposed catalog models of the connection's provider (see [which models are proposed](../concepts/providers.md#which-models-are-proposed)), each in the shape of `GET /api/models/catalog` but with `present` (boolean) instead of `isConfigured`: `true` when **this** connection already has that upstream model.

**Errors**: `404` `not_found` · `422` `connection_without_catalog` (the provider has no catalog models: `custom`, `azure-openai`, or a provider the catalog does not list; add its models by hand with `POST /api/models`) · `403`

### Import catalog models into a connection

```
POST /api/connections/:id/models/import
```

**Auth**: `Authorization: Bearer <jwt>` (requires `connections:manage` **and** `model:write`)

Body: `{ "models": ["<upstream id>", ...], "enabled": true, "kind": "embedding" }` (`models`: 1 to 2000 ids; `enabled` optional, default `true`; `kind` optional, applied to every selected model and pinned, absent = what the catalog and the id say, see [Model kind](#model-kind)). Creates one instance per model, id `<connection label>/<upstream id>`, `source: "catalog"` (kept in step by catalog sync), not marked `isNew`. Partial and idempotent: what cannot be imported is reported and the rest is created. Works with `catalogSync` on or off. Audited as `catalog:import`.

**Response `200`:** `{ added: string[], skipped: [{ upstreamModelId, reason }] }` with `reason` `not_in_catalog` (unknown, deprecated, or not proposed: no price, or a kind no router serves) | `already_present` | `id_taken`.

**Errors**: `400` `validation_failed` (with `fields`, also on `kind`) · `404` `not_found` · `422` `connection_without_catalog` · `403`

### Test models

```
POST /api/models/test
```

**Auth**: `model:read`; the result is stored only for callers with `model:write`. Body `{ "ids": [<model id>, ...] }`, 1 to 200; 4 are probed at a time. `POST /api/models/:id/test` tests one model.

**Response `200`:** `{ results: [{ id, ok, latencyMs, code?, kind?, missing?, detail?, error? }], marked: [<model id>], endpointSuspect: [<connection label>] }` (the single test returns the result and `marked: true`). The probe fits the kind: chat gets a short ping (budget 32 tokens; a reply cut by the limit counts as ok; `max_tokens` is swapped for `max_completion_tokens` when the provider asks), embedding an embeddings call, decision one yes/no question. Kinds a router cannot use are **not called**: `code: "not_testable"` with the `kind`, which is not an error. `code` for a failure: `model_not_offered`, `not_chat_model`, `requires_audio`, `unsupported_parameter`, `auth_failed`, `rate_limited`, `unreachable`, `upstream_error`; surfaces translate the code and show `detail` (the provider's raw text, also in `error` for older clients) only as secondary text.

**What a test marks** (only with `model:write`, in one atomic write): a 404 that proves the model is missing (`missing: true`: the body says `model_not_found`, or says the model does not exist / was not found and names the tested id) sets `unavailable: "not_offered"`; `not_chat_model` and `requires_audio` set `unavailable: "unsupported_kind"`. Both set `unavailableBy: "test"`, clear `isNew` and disable an enabled model (`autoDisabled: true`), with the event `config.model_unavailable` (the routers that use it) and the audit `model:disable` (`details.source: "test"`). Auth, rate limit, network and parameter errors, and a bare 404 (wrong endpoint), mark nothing. If every tested model of a connection (at least 2) answers `missing`, nothing is marked and the connection's label is returned in `endpointSuspect`. A successful test of a model marked by a test (or by an older sync as `not_offered`) clears the mark and, if `autoDisabled`, re-enables it (event `config.model_restored`, audit `model:enable`). A model marked `removed`, `deprecated` or `unsupported_kind` by the sync is never overwritten.

### Delete connection

```
DELETE /api/connections/:id
```

**Auth**: `Authorization: Bearer <jwt>` (requires `connections:manage`)

**Response**: `204 No Content`

**Errors**: `404` connection not found · `409` `{ error, usedBy }` the connection is still used by one or more models (`usedBy` = model ids; nothing is deleted) · `403` insufficient permissions

---

## Model instances

A model instance exposes one upstream model on top of an existing
[connection](#connections), with its own pricing, context window, limits, and
capability overrides. This is what shows up as a routable model. Every instance in a response carries its `kind`; `POST` and `PATCH` accept `kind` ([Model kind](#model-kind)).

### List instances

```
GET /api/instances
```

**Auth**: `Authorization: Bearer <jwt>` (requires `connections:read`)

**Response `200`:** array of instances.
```json
[
  {
    "id": "inst-uuid",
    "connectionId": "conn-uuid",
    "upstreamModelId": "gpt-5-mini",
    "cost": { "inputPerMillion": 0.25, "outputPerMillion": 2.0 },
    "contextWindow": 128000,
    "limits": [],
    "capabilities": { "tools": true, "json": true }
  }
]
```

**Errors**: `403` insufficient permissions

### Create instance

```
POST /api/instances
```

**Auth**: `Authorization: Bearer <jwt>` (requires `connections:manage`)

```json
{
  "connectionId": "conn-uuid",
  "upstreamModelId": "gpt-5-mini",
  "cost": { "inputPerMillion": 0.25, "outputPerMillion": 2.0 },
  "contextWindow": 128000,
  "limits": [],
  "capabilities": { "tools": true, "json": true }
}
```

**Fields:**
- `connectionId` - id of an existing connection (required)
- `upstreamModelId` - the provider's model id, e.g. `gpt-5-mini` (required)
- `cost` - `{ inputPerMillion, outputPerMillion, cachePerMillion?, cacheWritePerMillion?, pricingTiers?, pricingSchedule? }` (optional). `pricingSchedule` is checked like on `/api/models` (an invalid one is a `400`, never dropped). Absent, or `null` on POST/PUT `/api/models`, means the price is not tracked (not free: `0` is free): calls have `cost: null` and join the «calls without a price» count. A price needs `inputPerMillion` and `outputPerMillion` together, one without the other is a `400` with `fields`. When `cachePerMillion` is omitted, cache-read tokens are billed at `inputPerMillion` (and `cacheWritePerMillion` falls back the same way); the service logs a one-time warning per model on the first cache hit. Set `cachePerMillion` to price cache reads correctly.
- `contextWindow` - token limit (required)
- `limits` - array of usage limit objects, same shape as [router token limits](#create-token) (optional)
- `capabilities` - `{ tools?, thinking?, vision?, json?, embedding?, streaming?, audio?, decision? }`, overrides the connection provider's `nativeCapabilities` (optional). `functionCalling` is accepted as a legacy alias of `tools` (`tools` wins when both are sent). `decision: true` makes the model a [decision model](../concepts/decision-providers.md): it answers the decision questions over chat and is never a chat candidate of a router; `decision: false` (or a `capabilities` object without it) turns it back into a chat model, and `false` is not stored. On a decision provider (TypeSafe) `decision` is always on, whatever is sent. Unknown keys return `400`. An absent flag means unknown and compatible: only an explicit `false` excludes the model in the `capability` routing policy. `null` or `{}` clears the declarations (`PUT /api/models`, `PATCH /api/instances/:id`); omitting the field keeps them. `GET /api/models` (and the model returned by `POST`/`PUT`) reports `capabilities: null` when none are declared. Requires `model:write` (models) or `connections:manage` (instances).

**Response `200`:** the created instance.

**Errors**: `400` `validation_failed` with `fields[].path` (e.g. `contextWindow`, `cost.pricingSchedule[0].timezone`) · `400` `pricing_window_tiers_required` (same rule as `/api/models`) · `403` insufficient permissions. Until this release a malformed body answered `{ "error": { "formErrors", "fieldErrors" } }`.

### Update instance

```
PATCH /api/instances/:id
```

**Auth**: `Authorization: Bearer <jwt>` (requires `connections:manage`)

**Request body** (all fields optional, same shape as create).

**Response `200`:** the updated instance.

**Errors**: `400` `validation_failed` or `pricing_window_tiers_required`, same body as on create · `404` instance not found · `403` insufficient permissions

### Delete instance

```
DELETE /api/instances/:id
```

**Auth**: `Authorization: Bearer <jwt>` (requires `connections:manage`)

**Response**: `204 No Content`

**Errors**: `404` instance not found · `403` insufficient permissions

---

## Profiles

A profile bundles one area of a router's configuration into a reusable, named
unit. Its `kind` decides which fields it carries:

| `kind` | Fields |
|--------|--------|
| `routing` | `policies`, `selector`, `fallbackStrategy` |
| `optimizer` | `optimizers` |
| `security` | `guardrails`, `pii` |

Every profile also has `id`, `kind`, `label`, `version`, `builtin` and, when it
was produced by [Clone Profile](#clone-profile), `baseId`.

Routerly ships read-only built-ins for all three kinds (`auto`, `cheap`, `fast`,
`coding`; `optimizer-safe`, `optimizer-balanced`, `optimizer-aggressive`;
`security-injection`, `security-pii`, `security-pii-reversible`, `security-complete`).
The security presets use only judge-free policies (built-in prompt-injection detection
and PII scrubbing) and are opt-in: no router gets one unless it is assigned, and they
are code constants, so a release can improve them. Clone one to customize it.
"No optimizer" and "no security" are not entries: they
are the router's `optimizerProfileId` / `securityProfileId` set to `null` (see
[Assign Router Profiles](#assign-router-profiles)). A router either keeps its own inline
configuration for a kind or is assigned a profile of that kind via
[Assign Router Profiles](#assign-router-profiles); the three kinds are
assigned independently.

See [Concepts: Routing: Routing Profiles](../concepts/routing.md#routing-profiles)
for the selector and fallback strategy reference. Both fields are optional on
write and default to `argmax` and `next-best`. The `selector` is `argmax` or
`weighted-random`; the dashboard and the CLI set it, the API is the only surface
that sets `fallbackStrategy`.

### List profiles

```
GET /api/profiles
GET /api/profiles?kind=routing
```

**Auth**: `Authorization: Bearer <jwt>` (requires `profiles:read`)

Returns the built-ins followed by any user-created profiles. `kind` filters the
result to one kind; omit it to get all three.

**Response `200`:**
```json
[
  {
    "id": "auto",
    "kind": "routing",
    "version": 1,
    "label": "Auto",
    "policies": [
      { "type": "health", "enabled": true },
      { "type": "performance", "enabled": true },
      { "type": "cheapest", "enabled": true },
      { "type": "capability", "enabled": true }
    ],
    "selector": "argmax",
    "fallbackStrategy": "next-best",
    "builtin": true
  },
  {
    "id": "optimizer-safe",
    "kind": "optimizer",
    "version": 1,
    "label": "Safe",
    "optimizers": { "steps": [{ "id": "session-dedup", "enabled": true }] },
    "builtin": true
  },
  {
    "id": "b1e7c0f2-9a4d-4c31-8f0a-2d6b5e7c1a90",
    "kind": "security",
    "version": 1,
    "label": "My Security profile",
    "guardrails": { "detectInjection": true, "rules": [] },
    "pii": { "policies": [{ "target": "request", "entities": ["EMAIL", "PHONE", "CREDIT_CARD", "SSN", "IBAN"] }] },
    "builtin": false
  }
]
```

**Errors**: `400` `invalid_kind` · `403` insufficient permissions

### Get profile by id

```
GET /api/profiles/:id
```

**Auth**: requires `profiles:read` (admin, operator, viewer; an `api` token whose scope holds it).

One built-in or user-created profile with all its settings.

**Errors**: `403` insufficient permissions · `404 profile_not_found`

### Create profile

```
POST /api/profiles
```

**Auth**: `Authorization: Bearer <jwt>` (requires `profiles:manage`)

```json
{
  "kind": "routing",
  "label": "My Routing profile",
  "policies": [{ "type": "cheapest", "enabled": true }],
  "selector": "argmax",
  "fallbackStrategy": "abort",
  "rankingAlgorithm": "default"
}
```

**Fields:**
- `kind`: `routing` | `optimizer` | `security` (required, decides which other
  fields are accepted)
- `label`: display name (required, non-empty)
- `rankingAlgorithm`: `routing` only, `default` or `decision-model`; absent means
  `default`. Any other value is a `400`
- `rankingDecision`: `routing` only, `{ "model": "<decision model id>", "fallbackModelIds"?: [...], "timeoutMs"?: 500..120000, "minConfidence"?: 0..1 }`.
  Required when `rankingAlgorithm` is `decision-model`; the models must be
  decision models, without repeats (`400` otherwise)
- `privacyRequirements`: `routing` only, see [Privacy requirements](#privacy-requirements-router-and-profile-field)
- `baseId`: optional, the profile (same `kind`, built-ins included) this one is a copy of. Models the source already holds are accepted even if they can no longer receive traffic (see [`model_not_selectable`](#selecting-a-model-model_not_selectable)); not stored. An unknown id or another kind is a `400` `validation_failed` on `baseId`
- everything else is optional and defaults to an empty configuration, so
  `{ "kind": "security", "label": "Empty" }` is a valid body that can be filled
  in later with [Update Profile](#update-profile)

- `selector`: `routing` only, `argmax` (default) or `weighted-random`. The
  values `cheapest`, `lowest-latency` and `round-robin` were removed and answer
  `400`, naming the replacement; any other value answers `400` listing the valid
  ones:

```bash
curl -s -X POST http://localhost:3000/api/profiles \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"kind":"routing","label":"t","selector":"cheapest"}'
```

```json
{ "error": "validation_failed",
  "message": "Invalid profile: selector: selector \"cheapest\" was removed: use \"argmax\" with the \"cheapest\" policy",
  "fields": [{ "path": "selector",
    "message": "selector \"cheapest\" was removed: use \"argmax\" with the \"cheapest\" policy" }] }
```

`lowest-latency` names the `performance` policy and `round-robin` the
`fairness` policy. Profiles stored with a removed value are migrated at startup
(see [Selectors](../concepts/routing.md#selectors)).

**Response `201`:** the created profile (`builtin: false`, `version: 1`).

**Errors**: `400` invalid body (`validation_failed` with `fields[{ path, message }]`, on `POST`, `PATCH` and clone; an invalid `callConfig` alone is `invalid_call_config`) · `403` insufficient permissions

### Clone profile

```
POST /api/profiles/clone
```

**Auth**: `Authorization: Bearer <jwt>` (requires `profiles:manage`)

```json
{ "baseId": "auto", "label": "My Auto Profile" }
```

**Fields:**
- `baseId`: id of the profile to clone, built-in or user-created (required)
- `label`: display name for the new profile (required, non-empty)

**Response `200`:** the created profile, same kind and configuration as the
base (`builtin: false`, `version: 1`, `baseId` set to the source profile's id).

**Errors**: `400` invalid body · `404` `profile_not_found` (unknown `baseId`, with `fields: [{ path: "baseId" }]`) · `403` insufficient permissions

### Update profile

```
PATCH /api/profiles/:id
```

**Auth**: `Authorization: Bearer <jwt>` (requires `profiles:manage`)

**Request body**: any subset of the fields that belong to the target profile's
kind, at least one required. `kind` itself cannot be changed.

```json
{
  "label": "Renamed Profile",
  "policies": [{ "type": "cheapest", "enabled": true }],
  "selector": "argmax",
  "fallbackStrategy": "abort",
  "rankingAlgorithm": "default"
}
```

`rankingAlgorithm` (`default`, `decision-model`) and `rankingDecision` apply to
`routing` profiles; any other value is a `400`. See [Concepts: Routing](../concepts/routing.md#ranking-algorithm).

`null` removes `fallbackStrategy`, `callConfig`, `privacyRequirements`,
`rankingAlgorithm`, `rankingDecision` or `traceContent`; a body with only removals is
accepted (it is how an undo puts back a value set for the first time).

Only user-created profiles can be updated. Every successful update bumps the
profile's `version` field by 1. The profile is read, checked and written under the
file lock, so two concurrent updates of different fields are both saved, whichever
surface sends them (dashboard, CLI, API, MCP). Changing `traceContent` also needs
`trace:capture` (see [Get routing trace](#get-routing-trace)); without it the answer is `403`
and nothing is written.

**Response `200`:** the updated profile, with `changeId` when something changed
(see [List audit entries](#list-audit-entries)).

**Errors**: `400` invalid body (including a field that does not belong to this
profile's kind, or an unknown key: `field_not_in_kind`, nothing is written), with `fields: [{ path, message }]` naming the field: an unknown
routing, guardrail or embedding model (`policies`, `guardrails`), an incomplete
ranking decision (`rankingDecision`), `privacy_requirements_routing_only`
(`privacyRequirements`): an unknown model or an incomplete ranking decision answer
`validation_failed` with the sentence in `message` · `404` `profile_not_found` ·
`409` `immutable_builtin_profile` (target id matches a built-in) · `403` insufficient
permissions

### Delete profile

```
DELETE /api/profiles/:id
```

**Auth**: `Authorization: Bearer <jwt>` (requires `profiles:manage`)

**Response**: `204 No Content`

**Errors**: `404` `profile_not_found` · `409` `immutable_builtin_profile`
(target id matches a built-in) · `409` `profile_in_use` (a router still
references it, unassign it first) · `403` insufficient permissions

### Assign router profiles

```
PUT /api/routers/:id/profiles
```

**Auth**: `Authorization: Bearer <jwt>` (requires `router:write`)

```json
{ "routing": "auto", "optimizer": null, "security": { "mode": "custom" } }
```

**Fields** (at least one required). One meaning per value, for every kind:
- a string: id of an existing profile of that kind
- `{ "mode": "custom" }`: back to the router's own inline configuration for that kind
- `null` (`optimizer` and `security` only): profile mode with no profile. Nothing is
  applied for that kind: no optimizer step, or no guardrail and no PII policy. The
  router's stored custom settings are kept but not used, and are used again after
  `{ "mode": "custom" }`. `null` for `routing` is rejected (`400`): a routing profile
  always applies.

A routing profile applies to routers of kind `router` and `passthrough`. An orchestrator
orders its candidates with its own `policies` and `rankingAlgorithm` only: a string for
`routing` on it is refused with `422` `routing_profile_unsupported` (`fields: [{ path:
"routing", ... }]`) and nothing in the body is written. `{ "mode": "custom" }` is accepted
on every kind. A `PUT /api/routers/:id` that leaves a router with `kind: "orchestrator"`
removes its routing profile (the audit entry `router:update` records
`routingProfileRemoved`). Upgrading removes the profiles already assigned to orchestrators
at startup: their candidate order never used them. `routers.json` is backed up first, and
the audit entry `config:migrate` lists what changed. If a removed profile had privacy
requirements that were acting on the orchestrator's own model calls (ranking decision
model or security judges), they are merged into the orchestrator's `privacyRequirements`,
so they now apply to its candidates too; otherwise they are not copied. The profile's
trace content capture is not carried over.

The router then exposes `optimizerProfileId` / `securityProfileId` as: absent (custom),
an id, or `null` (no profile). The change entry records absent as `"custom"` and no
profile as `null`, so a move between the two is listed and can be undone. [Preview Optimizers](#preview-optimizers) of such a
router runs zero steps and reports `pipeline.kind: "none"`.

Kinds omitted from the body keep their current assignment.

**Response `200`:** the updated router (same shape as
[List Routers](#list-routers), `tokens` present with `token` values stripped).

**Errors**: `400` invalid body · `404` `router_not_found` · `404` `profile_not_found` (an id
that is not a profile of that kind, with `kind`) · `422` `routing_profile_unsupported`
(routing profile on an orchestrator, with `fields: [{ path: "routing" }]`) · `403`
insufficient permissions (`router:write`: `admin` and `operator` have it, `viewer` does
not) or `router_not_assigned` (router outside the user's assignment); the permission is
checked before the router is looked up

---

## Optimizers

Prompt/context optimizers reduce a request's token footprint before it is
forwarded to a provider. All 8 ship disabled by default; a router opts in
per-optimizer via its [`optimizers` field](#optimizers-router-field). See
[Concepts: Optimizers](../concepts/optimizers.md) for what each optimizer
does, its class (`lossless` / `recoverable` / `lossy`), the safety gate, and
which steps are language-bound.

### List optimizers

```
GET /api/optimizers
```

**Auth**: `Authorization: Bearer <jwt>` (requires `optimizers:read`)

Read-only catalog of the optimizers installed in the running service,
resolved from the in-memory registry populated at module bootstrap.

**Response `200`:**
```json
[
  { "id": "session-dedup", "klass": "lossless", "cacheSafety": "moves-prefix", "installed": true },
  { "id": "ccr", "klass": "recoverable", "cacheSafety": "moves-prefix", "installed": true },
  { "id": "rtk", "klass": "recoverable", "cacheSafety": "tail-only", "installed": true },
  { "id": "headroom", "klass": "lossless", "cacheSafety": "moves-prefix", "installed": true },
  { "id": "json-table", "klass": "recoverable", "cacheSafety": "tail-only", "installed": true },
  { "id": "relevance", "klass": "lossy", "cacheSafety": "moves-prefix", "installed": true },
  { "id": "caveman", "klass": "lossy", "cacheSafety": "tail-only", "installed": true },
  { "id": "llmlingua-2", "klass": "lossy", "cacheSafety": "tail-only", "installed": true }
]
```

`cacheSafety` says how the step treats a conversation already sent to a provider
with prompt cache: `tail-only` runs on the new messages only, `moves-prefix`
rewrites the start of the conversation and is skipped there when the router
inhibits cache rewrites (`inhibitCacheRewrites`, off by default; see
[Concepts: Prompt cache](../concepts/optimizers.md#prompt-cache)).

Returns `[]` if the optimizer modules were not bootstrapped.

**Errors**: `403` insufficient permissions

### Preview security

```
POST /api/security/preview
```

**Auth**: `Authorization: Bearer <jwt>` (requires `router:read`; the router must
be in the caller's scope, `403 router_not_assigned` otherwise)

Read-only: returns the guardrail rules and PII policies a request on the router
would run, resolved by the same code as the request pipeline. **No guardrail
runs, no model is called and nothing is written.**

```json
{ "routerId": "proj-uuid", "security": null }
```

**Fields:**
- `routerId`: the router (required); `404` if unknown
- `security`: optional, same values as in
  [`PUT /api/routers/:id/profiles`](#assign-router-profiles): omitted = what
  the router runs now; a profile id = that profile (`404 profile_not_found` if
  unknown); `null` = profile mode with no profile; `{ "mode": "custom" }` = the
  router's saved Custom rules. Use it to preview a choice before saving it

**Response `200`** (`pipeline` has the same shape as in the optimizer preview):
```json
{
  "pipeline": { "kind": "none", "label": "None" },
  "guardrails": { "rules": [] },
  "pii": { "policies": [] }
}
```

With `pipeline.kind: "none"` the lists are always empty: the rules saved under
Custom are kept on the router but not applied.

**Errors**: `400` invalid body, `403` insufficient permissions or router not
assigned, `404` router or profile not found

### Preview optimizers

```
POST /api/optimizers/preview
```

**Auth**: `Authorization: Bearer <jwt>` (requires `optimizers:read`)

Pure dry-run: applies the given steps to sample messages and reports the
token delta per step. **No upstream call is made and no router config is
written.**

```json
{
  "routerId": "proj-uuid",
  "model": "openai/gpt-4o-mini",
  "sampleMessages": [{ "role": "user", "content": "Hello, please help me with this." }],
  "steps": [
    { "id": "caveman", "enabled": true },
    { "id": "rtk", "enabled": true }
  ]
}
```

**Fields:**
- `sampleMessages`: message array to run the pipeline over, same shape as an
  [LLM Proxy](./llm-proxy.md) request's `messages` (required, min 1)
- `steps`: the optimizer steps to dry-run, same shape as the
  [`optimizers` router field](#optimizers-router-field). Optional when
  `routerId` is given: omitted, the preview runs the pipeline the router really
  uses, which is its assigned optimizer profile or, with none, its saved custom
  steps. Sent, exactly these steps run (use it to preview unsaved edits)
- `routerId`: optional. When given, the preview runs "as" that router (its
  other config is read; nothing is written); `404` if unknown. Without
  `steps`, `routerId` is required (`400` otherwise)
- `model`: optional model id the sample is addressed to. `headroom` sizes its
  budget on the requested model's context window, so without one it reports a
  skip reason instead of trimming, exactly as it would on a request naming a
  model Routerly has no window for

**Response `200`** (`pipeline.kind` is `profile`, with `profileId` and `label`, when the router's assigned profile ran; `none` when the router is in profile mode with no profile (zero steps run); `custom` otherwise):
```json
{
  "estimatedTokensBefore": 55,
  "estimatedTokensAfter": 30,
  "pipeline": { "kind": "custom", "label": "Custom" },
  "cacheMode": "none",
  "messages": [{ "role": "user", "content": "Hello, help me this." }],
  "perStep": [
    {
      "id": "caveman",
      "before": 55,
      "after": 30,
      "messages": [{ "role": "user", "content": "Hello, help me this." }]
    },
    {
      "id": "rtk",
      "before": 30,
      "after": 30,
      "messages": [{ "role": "user", "content": "Hello, help me this." }],
      "skipReason": "No redundant whitespace or repeated block found in the message text."
    }
  ]
}
```

| Field | Description |
|-------|-------------|
| `estimatedTokensBefore` / `estimatedTokensAfter` | Token estimate of the whole prompt before the first step and after the last one |
| `messages` | The prompt as the pipeline left it, ready to diff against `sampleMessages` |
| `cacheMode` | How [prompt cache](../concepts/optimizers.md#prompt-cache) affects this pipeline for `model` (or, without it, the router's candidates): `none`, `protected` or `rewrite`. The sample counts as a conversation never sent before, so in `protected` all of it is new and only the `moves-prefix` steps are skipped |
| `perStep[].before` / `perStep[].after` | Token estimate around that single step |
| `perStep[].messages` | The prompt as that step left it. Always present, so step *n*'s diff anchors on step *n-1*'s output; unchanged when the step did nothing |
| `perStep[].rolledBack` | `true` when the step produced a result the safety gate rejected, so its change was discarded. Absent otherwise |
| `perStep[].skipReason` | Why an enabled step declined to run, in the optimizer's own words. Absent when the step ran |
| `perStep[].skipCode` | `prompt-cache` when the step was skipped to keep a provider's prompt cache; clients translate it. Absent otherwise |

A `lossy` step whose result fails the safety gate reports `rolledBack: true`
and is otherwise unchanged (`before === after`), mirroring what happens on a
live request. `rolledBack` is what separates "was rejected" from "had nothing
to do", which the token delta alone cannot say. A step that declined to run
at all reports `skipReason` instead: no context window for the model, no
repeated message, text that is not English, no JSON array long enough, the
`llmlingua-2` checkpoint not downloaded.

**Errors**: `400` invalid body · `404` `routerId` given but not found ·
`403` insufficient permissions

### LLMLingua-2 checkpoints

```
GET /api/optimizers/llmlingua2/model
```

**Auth**: `Authorization: Bearer <jwt>` (requires `optimizers:read`)

State of the optional `llmlingua-2` install on **this service host**. Not
router-scoped: the runtime and the downloaded checkpoints are shared by
every router that names one. Carries no prompt content.

**Response `200`:**
```json
{
  "runtimeInstalled": true,
  "runtimeUsable": true,
  "checkpoints": [
    {
      "key": "bert-multilingual-q8",
      "label": "BERT multilingual, quantized",
      "repo": "ldenoue/llmlingua-2-bert-base-multilingual-cased-meetingbank",
      "dtype": "q8",
      "sizeMb": 182,
      "license": "The export repo declares no license; the upstream weights are Apache-2.0.",
      "note": "The default. Smallest and fastest, and enough for prose in the 104 languages BERT multilingual covers.",
      "isDefault": true,
      "state": "downloading",
      "progress": 42,
      "loadedBytes": 76000000,
      "totalBytes": 182000000
    },
    {
      "key": "xlm-roberta-large-int8",
      "label": "XLM-RoBERTa large, int8",
      "repo": "atjsh/llmlingua-2-js-xlm-roberta-large-meetingbank",
      "dtype": "int8",
      "sizeMb": 579,
      "license": "MIT.",
      "note": "Better compression quality and a declared license, at roughly three times the disk and noticeably slower inference.",
      "isDefault": false,
      "state": "absent"
    }
  ]
}
```

| Field | Description |
|-------|-------------|
| `runtimeInstalled` | Whether the optional `@huggingface/transformers` dependency is present |
| `runtimeUsable` | Present **and** its native backend (`onnxruntime-node`, glibc-only) loads on this host. `false` means no checkpoint can be downloaded or used |
| `runtimeReason` | When not usable: `not_installed` (package absent) or `load_failed` (present, native library will not load, e.g. a musl host; the official Docker image is glibc-based) |
| `runtimeDetail` | Raw technical error (e.g. `ERR_DLOPEN_FAILED: ...`), for diagnosis only |
| `checkpoints[].key` | The value a step's `model` field takes ([`optimizers` router field](#optimizers-router-field)) |
| `checkpoints[].isDefault` | The checkpoint a step with no `model` runs on. Reported rather than derived, because `ROUTERLY_LLMLINGUA_MODEL` can move it |
| `checkpoints[].state` | `absent`, `downloading` or `ready` |
| `checkpoints[].progress` | 0–100 while `downloading`, absent otherwise. `loadedBytes` / `totalBytes` accompany it when the host reports sizes |
| `checkpoints[].error` | Why the last download attempt failed. The checkpoint goes back to `absent` and can be retried |

**Errors**: `403` insufficient permissions

```
POST /api/optimizers/llmlingua2/model
```

**Auth**: `Authorization: Bearer <jwt>` (requires `optimizers:manage`)

Refused with `409` `{ "error": "optimizer_runtime_unavailable", "message": ... }`
when the runtime is not usable on this host (see `runtimeUsable` above).

Starts one checkpoint's download on the service host and returns
immediately: it is hundreds of megabytes, so the caller polls the `GET`
above rather than holding a request open.

```json
{ "key": "xlm-roberta-large-int8" }
```

`key` is optional; omitted, the default checkpoint is downloaded. It must be
one this host publishes, and free text is refused rather than fetched, since
fetching is what costs the disk.

**Response `202`:** the same body as the `GET`, with the requested
checkpoint already in `downloading`.

**Errors**: `400` unknown checkpoint key · `409` `@huggingface/transformers`
is not installed on the service host · `403` insufficient permissions

---

## Spend groups

Over MCP, `list_spend_groups` and `get_spend_group_dashboard` (`spend-groups:read`) read the list and the trend of one group; there is no MCP tool that writes groups.

A ceiling shared by several routers (organisation > team). See
[Budgets & Limits](../concepts/budgets-and-limits.md#spend-groups-organisation-and-team-budgets).
Errors follow the management API contract `{ "error", "message", "fields"? }`.

### List and read

```
GET /api/spend-groups
GET /api/spend-groups/:id
```

**Auth**: `Authorization: Bearer <jwt>` (requires `spend-groups:read`)

Each group carries `usage`: one entry per limit, in the same order, with `current`,
`remaining` and `resetsAt`, summed over the successful calls of its routers and of every child group's routers.

```json
{
  "id": "4b1c…", "name": "Acme", "parentId": null, "routerIds": ["proj-a"],
  "limits": [{ "metric": "cost", "windowType": "period", "period": "monthly", "value": 500 }],
  "usage": [{ "metric": "cost", "window": "monthly", "value": 500, "current": 120.5, "remaining": 379.5, "resetsAt": "2026-12-01T00:00:00.000Z" }],
  "createdAt": "2026-11-20T09:00:00.000Z"
}
```

### Trend of one group

```
GET /api/spend-groups/:id/dashboard
```

**Auth**: `Authorization: Bearer <jwt>` or an access token (requires `spend-groups:read`: admin, operator, viewer).
The per-token rows also need `report:read`.

| Query | Meaning |
|-------|---------|
| `limit` | Index of the group limit whose window is drawn. Default `0`. |
| `from`, `to` | Window of a group **without limits**, both together (dates or ISO timestamps, `from` before `to`). Default: the current UTC month. |

Window and sums are those of the block: `limits[i].current` is the `usage[i].current` of `GET /api/spend-groups`, and the
last point of `series` is the same figure.

```json
{
  "group": { "id": "4b1c…", "name": "Team A", "path": ["Acme", "Team A"], "routerIds": ["proj-a"], "childIds": [] },
  "limits": [{
    "index": 0, "kind": "fixed", "metric": "cost", "window": "monthly", "value": 500, "current": 300, "remaining": 200,
    "windowStart": "2026-11-01T00:00:00.000Z", "resetsAt": "2026-12-01T00:00:00.000Z", "usedFraction": 0.6, "calls": 4210,
    "pace": { "status": "over_pace", "elapsedFraction": 0.5, "projected": 600, "projectedFraction": 1.2, "exhaustsAt": "2026-11-26T00:00:00.000Z" }
  }],
  "selectedLimit": 0,
  "window": { "since": "2026-11-01T00:00:00.000Z", "until": "2026-12-01T00:00:00.000Z" },
  "series": {
    "metric": "cost", "bucket": "day", "limitValue": 500,
    "points": [{ "at": "2026-11-01T00:00:00.000Z", "value": 0 }, { "at": "2026-11-16T00:00:00.000Z", "value": 300 }],
    "projection": { "at": "2026-12-01T00:00:00.000Z", "value": 600 }
  },
  "totals": { "calls": 4230, "errors": 20, "cost": 300, "unpricedCalls": 0, "…": "…" },
  "breakdown": {
    "byRouter": [{ "key": "proj-a", "label": "proj-a", "calls": 4230, "cost": 300, "share": 1 }],
    "byModel": [], "byToken": [], "byGroup": []
  },
  "scoped": false
}
```

- `kind`: `fixed` (calendar period or N days), `rolling`, `session`. `series.bucket` is `hour` for a window of at most
  two days, `day` otherwise; a long window takes a wider step so there are at most 60 points. Points are cumulative from
  the start of the window; on a rolling limit each point is the sum of the window ending there. An idle session gives
  `window: null`, no points and empty breakdowns, and so does a limit the group does not measure (a balance floor).
- `pace` is an estimate and never changes routing. `reached`: nothing remains. Otherwise `projected` is `current`
  divided by the elapsed fraction of the window: `over_pace` (with `exhaustsAt`) when it is above the limit, else
  `on_track`. `unknown` carries `reason`: `rolling_window` (never resets), `no_active_session`, `too_little_data`
  (less than 10% of the window elapsed, or fewer than 5 calls), `not_measured`. Figures that cannot be computed are
  `null`, never `0`.
- `breakdown` rows carry the figures of [`GET /api/usage/aggregate`](#usage-aggregate) over the window, plus
  `share`: the part of the total in the unit of the selected limit (cost without limits), successful calls only; `null`
  when the total is 0 or the cost of the row is unknown. `deleted: true` marks a router, model or token no longer
  configured. `byGroup` (only with sub-groups) lists each direct child with its whole subtree, plus a `direct: true` row
  for the group's own routers. Without `report:read` there is no `byToken` and `byTokenRequires` is `"report:read"`.
- A user limited to some routers gets `scoped: true`: `group.routerIds`, breakdowns and `totals` count only those
  routers, while `limits` and `series` are the real consumption of the group (for a group without limits the series is
  restricted too).

| Status | `error` | When |
|--------|---------|------|
| 400 | `validation_failed` | `limit` out of range; `from`/`to` with limits, alone, invalid or not in order |
| 403 | `forbidden` | Missing `spend-groups:read` |
| 404 | `spend_group_not_found` | Unknown group |
| 500 | `usage_read_failed` | The usage log cannot be read (never answered as zeros) |

### Create, update, delete

```
POST   /api/spend-groups
PATCH  /api/spend-groups/:id
DELETE /api/spend-groups/:id
```

**Auth**: `Authorization: Bearer <jwt>` (requires `spend-groups:manage`)

```json
{ "name": "Team A", "description": "Support", "parentId": "<group id>", "routerIds": ["proj-a", "proj-b"],
  "limits": [{ "metric": "calls", "windowType": "period", "period": "daily", "value": 10000 }] }
```

`PATCH` takes any subset; `parentId: null` makes the group top-level; `routerIds` and `limits` replace the lists.
`metric` is one of `cost`, `calls`, `input_tokens`, `output_tokens`, `total_tokens`.
`DELETE` lifts the ceiling and moves child groups to the deleted group's parent.

| Status | `error` | When |
|--------|---------|------|
| 400 | `validation_failed` | Malformed body, bad limit (`fields` lists them) |
| 403 | `forbidden` | Missing permission |
| 404 | `spend_group_not_found` / `router_not_found` | Unknown group, parent or router |
| 409 | `spend_group_name_taken` / `spend_group_router_taken` | Duplicate name; router already in another group |
| 422 | `spend_group_cycle` / `spend_group_router_unsupported` | Parent would become its own ancestor; orchestrator or passthrough router |

Audit actions: `spend-group:create`, `spend-group:update`, `spend-group:delete`.

---

## Spend limits

Over MCP: `list_spend_limits` (`spend-groups:read`), `set_spend_limit` and `delete_spend_limit` (`spend-groups:manage`, token with a scope) call these routes. See [MCP tools](../concepts/mcp.md#the-built-in-tools).

Ceilings on a user, on a user for one model, or on either inside a spend group. See
[Budgets & Limits](../concepts/budgets-and-limits.md#spend-limits-per-user-and-per-model) for what each combination counts.
Errors follow the management API contract `{ "error", "message", "fields"? }`.

### List and read

```
GET /api/spend-limits
GET /api/spend-limits?view=all
GET /api/spend-limits/:id
```

**Auth**: `Authorization: Bearer <jwt>` or an access token (requires `spend-groups:read`: admin, operator, viewer)

```json
{
  "origin": "limit", "id": "9f0e…", "userId": "<user id>", "modelId": "openai/gpt-5.2",
  "userEmail": "ann@example.com", "modelName": "gpt-5.2",
  "limits": [{ "metric": "cost", "windowType": "period", "period": "monthly", "value": 50 }],
  "usage": [{ "metric": "cost", "window": "monthly", "value": 50, "current": 12.5, "remaining": 37.5, "resetsAt": "2026-12-01T00:00:00.000Z" }],
  "orphan": false,
  "createdAt": "2026-11-20T09:00:00.000Z"
}
```

`usage` has one entry per limit, in the same order. `userEmail`, `modelName` and `spendGroupName` name the targets.
`orphan: true` marks a limit that names a deleted user, model or group: it matches nothing, its `usage` is empty, and
the missing target has no name. It can still be edited or deleted.

`view=all` lists every ceiling that is not tied to a router or a token, in one place. `origin` and `id` say what to edit:

| `origin` | `id` | What it is |
|----------|------|------------|
| `limit` | spend limit id | A spend limit (`/api/spend-limits/:id`) |
| `group` | spend group id | The group's own limits (`/api/spend-groups/:id`) |
| `model` | model id | The model's limits with the "all routers" scope (`scope: "global"`); listed only with `model:read` |

Groups and models without such limits are not listed. Without `model:read` the `model` entries are left out, with no error.

`?userId=`, `?modelId=` and `?spendGroupId=` keep the entries naming exactly that target.

### Create, update, delete

```
POST   /api/spend-limits
PATCH  /api/spend-limits/:id
DELETE /api/spend-limits/:id
```

**Auth**: `Authorization: Bearer <jwt>` or an access token (requires `spend-groups:manage`: admin, operator)

```json
{ "userId": "<user id>", "modelId": "openai/gpt-5.2",
  "limits": [{ "metric": "calls", "windowType": "period", "period": "daily", "value": 200 }] }
```

The targets are `userId`, `modelId` and `spendGroupId`. Allowed: user; user and model; user and group; all three;
group and model. `PATCH` takes any subset: `null` removes a target, `limits` replaces the list. `limits` has at least one
entry; `metric` is one of `cost`, `calls`, `input_tokens`, `output_tokens`, `total_tokens`, on a `period` or `rolling` window.
`POST` answers `201` and `PATCH` `200` with the saved record, `DELETE` `204`.

| Status | `error` | When |
|--------|---------|------|
| 400 | `validation_failed` | Malformed body, bad limit or bad `view` (`fields` lists them) |
| 403 | `forbidden` | Missing permission |
| 404 | `spend_limit_not_found` | Unknown limit |
| 404 | `user_not_found` / `model_not_found` / `spend_group_not_found` | Unknown target |
| 409 | `spend_limit_duplicate` | A limit on the same user, model and group exists |
| 422 | `spend_limit_scope_invalid` | A model alone, a group alone or no target (`fields.path` names it) |

Audit actions: `spend-limit:create`, `spend-limit:update`, `spend-limit:delete`.

### Deleting what a limit names

Deleting a user, a model or a spend group deletes no spend limit. `GET /api/users`, `GET /api/models`,
`GET /api/models/:id`, `GET /api/spend-groups` and `GET /api/spend-groups/:id` carry `affectedSpendLimits`, the number of
spend limits naming the element (possibly `0`), for a caller with `spend-groups:read`.

---

## Configuration export

Writes the configuration the caller can read to one versioned JSON document. See
[Configuration export](../concepts/config-transfer.md) for what each section holds and how secrets are encrypted.
Errors follow the management API contract `{ "error", "message", "fields"? }`.

```
POST /api/config/export
```

**Auth**: `Authorization: Bearer <jwt>` (requires `config:export`; each section needs its read permission;
`includeTokens` or `includeCredentials` also need `config:secrets`)

```json
{ "sections": ["routers", "experiments"], "includeTokens": true, "includeCredentials": false, "passphrase": "at least 12 characters" }
```

| Field | Meaning |
|-------|---------|
| `sections` | Any of `connections`, `models`, `spendGroups`, `profiles`, `routers`, `experiments`. Absent = all six |
| `includeTokens` | Router tokens (with `routers`) and experiment tokens (with `experiments`) in the encrypted `secrets` block |
| `includeCredentials` | Full connection credentials (with `connections`) in the encrypted `secrets` block |
| `passphrase` | Required with `includeTokens` or `includeCredentials`, refused without them. At least 12 characters, counted as Unicode code points after NFC normalisation (an emoji counts once), at most 1024. Never stored, logged or returned |

| Section | Read permission |
|---------|-----------------|
| `connections`, `models` | `connections:read` |
| `spendGroups` | `spend-groups:read` |
| `profiles` | `profiles:read` |
| `routers` | `router:read` (only the routers assigned to the caller) |
| `experiments` | `experiments:read` |

The response is the document, with `Cache-Control: no-store` and
`Content-Disposition: attachment; filename="routerly-config-<date>.json"`:

```json
{
  "format": "routerly-config", "version": 1, "exportedAt": "2026-12-08T10:00:00.000Z", "routerlyVersion": "0.6.2",
  "sections": ["routers", "experiments"],
  "routers": [{ "id": "…", "name": "Support", "slug": "support", "models": […] }],
  "experiments": [{ "id": "…", "name": "A/B", "rotation": "random", "variants": […] }],
  "secrets": {
    "contains": { "tokens": true, "credentials": false },
    "kdf": { "name": "scrypt", "N": 131072, "r": 8, "p": 1, "salt": "…" },
    "cipher": { "name": "aes-256-gcm", "iv": "…", "tag": "…" },
    "data": "…"
  }
}
```

`sections` lists the sections in the file (an empty one is `[]`). The decrypted `data` is
`{ "routerTokens"?: { "<routerId>": [token, ...] }, "experimentTokens"?: { "<experimentId>": [token, ...] }, "connectionCredentials"?: { "<connectionId>": { ... } } }`;
a token is the stored token without `lastUsedAt` and `revision`, credentials are in the input shape of
`POST /api/connections` and a connection with no secret credential has no entry.

| Status | `error` | When |
|--------|---------|------|
| 400 | `validation_failed` | Unknown field or section, empty `sections`, passphrase under 12 characters, secrets without `passphrase`, `passphrase` without secrets, `includeTokens` without `routers`/`experiments`, `includeCredentials` without `connections` |
| 403 | `forbidden` | Missing `config:export`, a section's read permission (`fields` names the sections), or `config:secrets` |
| 422 | `config_credential_unreadable` | A connection's stored credential cannot be decrypted with this instance's key; `fields[0].path` is `connections.<id>`; no document is returned |
| 429 | `config_transfer_busy` | Another export or import held the encryption slot for 30 seconds; retry after `Retry-After` seconds |

Audit action: `config:export`, with `details` `{ sections, withSecrets, includeTokens, includeCredentials }`
(`result: error` and `connectionId` on `config_credential_unreadable`).

### Import preview

Says what importing an export file would do on this instance, element by element, **without writing anything**
(no configuration file, no audit entry). See [Import preview](../concepts/config-transfer.md#import-preview) for the
meaning of each action, code and note.

```
POST /api/config/import/preview
```

**Auth**: `Authorization: Bearer <jwt>` or a personal access token (requires `config:import`; each section of the file
needs its read permission, as for the export; opening the `secrets` block also needs `config:secrets`)

```json
{ "document": { "format": "routerly-config", "version": 1, "...": "..." }, "passphrase": "the export passphrase" }
```

| Field | Meaning |
|-------|---------|
| `document` | The export file, as JSON. Required. The whole request is at most 10 MB |
| `passphrase` | Opens the file's `secrets` block. Required for a file with secrets unless `ignoreSecrets` is `true`; refused for a file without secrets. Never stored, logged or returned |
| `ignoreSecrets` | `true` previews the clear part only: routers and experiments without their tokens, connections without their secret credentials. Not together with `passphrase` |

```json
{
  "items": [
    { "section": "connections", "id": "c-1", "name": "OpenAI prod", "action": "unchanged" },
    { "section": "routers", "id": "r-1", "name": "Support", "action": "update",
      "changes": [{ "field": "timeoutMs", "before": 60000, "after": 30000 }],
      "notes": [{ "note": "not_importable", "fields": ["description"] }],
      "tokens": { "add": 1, "skipped": [{ "id": "t-2", "code": "token_in_use" }] } },
    { "section": "spendGroups", "id": "g-1", "name": "Team", "action": "conflict", "code": "reference_missing",
      "detail": [{ "path": "routerIds[0]", "message": "\"r-9\" is neither in the file nor on this instance", "ref": { "section": "routers", "id": "r-9" } }] }
  ],
  "counts": { "create": 0, "update": 1, "unchanged": 1, "conflict": 1 },
  "baseRevision": "9f2c…64 hex characters",
  "secrets": "opened"
}
```

| Field | Meaning |
|-------|---------|
| `items[]` | One per element of the file, in file order (`connections`, `models`, `spendGroups`, `profiles`, `routers`, `experiments`). `id` is the file's id, or `<section>[<index>]` when the element has none; `name` is its name or label |
| `action` | `create` (id not on the instance), `update` (same id, different fields or new tokens), `unchanged`, `conflict` |
| `code` | Only with `conflict`, the first that applies: `invalid`, `not_in_scope`, `reference_missing`, `name_exists`, `router_in_other_group`. `detail` gives the field path, a fixed message and, with `reference_missing` and `router_in_other_group`, `ref` (`{ section, id }`): the element that is missing or already held |
| `changes` | With `update`: the changed fields with `before` and `after`. A changed credential is `{ "field": "credentials", "redacted": true }`, never a value |
| `notes` | `credentials_required` (a new connection that cannot work without its secret credentials: created disabled), `not_importable` (fields no route writes, listed in `fields`), `token_in_use` (tokens left out, ids in `fields`) |
| `tokens` | Routers and experiments, when the file's secrets were opened: how many tokens will be added and which are left out. Never a value |
| `baseRevision` | sha256 of the instance state the preview depends on; the import refuses a different one |
| `secrets` | `none` (the file has no secrets block), `opened`, `ignored` |

| Status | `error` | When |
|--------|---------|------|
| 400 | `validation_failed` | Missing `document`, unknown field, a broken file structure (`fields` names the place: `document.sections`, `document.routers`, ...), secrets without `passphrase` or `ignoreSecrets`, `passphrase` without secrets, `passphrase` with `ignoreSecrets`, a body that is not JSON |
| 401 | | No session or token |
| 403 | `forbidden` | Missing `config:import`, a section's read permission (`fields` names `document.sections.<section>`), or `config:secrets` to open the secrets |
| 413 | `payload_too_large` | The request is larger than 10 MB |
| 422 | `config_import_unsupported` | Not a Routerly configuration file, a `version` this Routerly does not read, a secrets block of another shape, or key-derivation parameters beyond the accepted bounds (scrypt N up to 2^20, r up to 16, p up to 4, salt 16 to 64 bytes, and at most 256 MB of memory: 128 × r × (N + 2 + p) bytes) |
| 422 | `config_import_unsupported` | The secrets block opens but its content has another shape |
| 422 | `config_import_bad_passphrase` | Wrong passphrase or a file changed after the export: one fixed message for both |
| 429 | `config_transfer_busy` | Another export or import held the decryption slot for 30 seconds; retry after `Retry-After` seconds |

An element with a malformed id or base field is not an error of the request: it is an item with `code: invalid`.

### Import a configuration file

Applies an export file: creates the elements the preview marks `create`, through the management routes and as the
caller, after copying the configuration files. See [Import](../concepts/config-transfer.md#import) for the order, what is
left out, the copies and the undo.

```
POST /api/config/import
```

**Auth**: as the [preview](#import-preview) (`config:import`, the read permission of each section of the file,
`config:secrets` to open the secrets), plus the write permission of each route the import calls (replacing a router also needs
`router:write` and the router in your assignment; a connection, model, profile, spend group or experiment needs the permission
of its own edit route).

```json
{ "document": { "format": "routerly-config", "...": "..." }, "passphrase": "the export passphrase",
  "baseRevision": "9f2c…", "onConflict": "skip", "resolutions": { "routers:r-2": "skip" } }
```

| Field | Meaning |
|-------|---------|
| `document`, `passphrase`, `ignoreSecrets` | As for the preview |
| `baseRevision` | Required: the `baseRevision` of the preview the user confirmed |
| `onConflict` | `skip` (default): existing elements that differ are left as they are. `replace`: update them with the file's version (see [Replacing existing elements](../concepts/config-transfer.md#replacing-existing-elements)) |
| `resolutions` | Per element, `<section>:<id>` → `skip` or `replace`; wins over `onConflict`. `skip`: leave a new element out, or an existing one as it is. `replace`: update an existing element. A conflicting element is never written |

```json
{
  "outcome": "success",
  "applied": [
    { "section": "connections", "id": "c-1", "name": "OpenAI prod", "steps": ["POST"] },
    { "section": "routers", "id": "r-1", "name": "Support", "steps": ["POST", "PUT", "PUT profiles"] }
  ],
  "skipped": [{ "section": "spendGroups", "id": "g-1", "name": "Team", "reason": "name_exists",
                "detail": [{ "path": "name", "message": "name already used by another spend group" }] }],
  "tokensSkipped": [{ "section": "routers", "owner": "r-1", "id": "t-2", "code": "token_in_use" }],
  "rolledBack": [], "notRolledBack": [],
  "backups": ["/var/lib/routerly/config/routers.json.bak-import-2026-12-09T10-00-00-000Z"],
  "counts": { "applied": 2, "skipped": 1, "unchanged": 12, "failed": 0, "rolledBack": 0, "notRolledBack": 0 }
}
```

| Field | Meaning |
|-------|---------|
| `outcome` | `success`, `rolled_back` (a step failed, every creation undone), `partial` (some creations could not be undone) |
| `applied[]` | Elements created or replaced, with the route steps done: `POST`, `PUT`, `PATCH`, `PUT profiles`, `POST state`, `POST token`. `updated: true` marks a replaced element, `notClearable` its fields the update route cannot write or empty (left as they are). Empty when the import was undone |
| `skipped[]` | Elements left out: `reason` is `update_needs_replace`, `not_selected` or a conflict code of the preview. `unchanged` elements are only counted |
| `tokensSkipped[]` | Tokens left out of a created router or experiment (value or id held elsewhere). Never a value |
| `failed` | The step that stopped the import: `section`, `id`, `step`, the route's `status` and its `error` body |
| `rolledBack[]`, `notRolledBack[]` | Changes undone (creations deleted, replaced elements put back), and those left in place: `changed_since_import` (changed by someone else since the import wrote it), `delete_failed` (with the route's `status`) or `restore_failed` (the route refused with `status`, or `fields` cannot be emptied), each with the `backup` of its file |
| `backups[]` | Copies of the configuration files taken before the first write |

| Status | `error` | When |
|--------|---------|------|
| 200 | | No step failed |
| 400 | `validation_failed` | As for the preview, plus a missing `baseRevision`, an `onConflict` or `resolutions` value other than `skip` and `replace`, and a `resolutions` key that names no element of the file. Checked before the secrets are opened |
| 401 | | No session or token |
| 403 | `forbidden` | As for the preview |
| 409 | `config_import_stale` | The state changed after the preview; `baseRevision` gives the current one. Nothing was written |
| 413 | `payload_too_large` | The request is larger than 10 MB |
| 422 | `config_import_unsupported`, `config_import_bad_passphrase` | As for the preview; nothing was written |
| 422 | `config_import_failed` | A step failed: the body is the result above with `failed`, `rolledBack` and `notRolledBack` |
| 429 | `config_transfer_busy` | As for the preview |
| 500 | `config_backup_failed` | A copy could not be written: nothing was imported |

Only one import runs at a time; a second import with the same `baseRevision` waits, then gets `409` because the first
one changed the state.

---

## Experiments

A/B tests that route each call to one of several routers. A variant is an
existing router taken whole, so the whole of what a router expresses (its
models, routing profile, optimizer pipeline, guardrails) becomes comparable.
See [Concepts: Experiments](../concepts/experiments.md) for how a test lives,
the rotations and how the numbers are computed.

Tokens are returned with `token` stripped on every read: the raw value exists
only in the `201` of [Create experiment](#create-experiment) and the response
of [Create experiment Token](#create-experiment-token), the same rule router
tokens follow.

### List experiments

```
GET /api/experiments
```

**Auth**: `Authorization: Bearer <jwt>` (requires `experiments:read`)

**Response `200`:**
```json
[
  {
    "id": "8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31",
    "name": "Cheap vs premium",
    "description": "Is the cheap model good enough for support replies?",
    "rotation": "sticky",
    "stickyKey": "auto",
    "variants": [
      { "id": "4d3b2a10-8c7e-4f21-9b0d-1e2f3a4b5c6d", "routerId": "proj-cheap", "name": "Cheap" },
      { "id": "6a1c9e07-5b3d-42f8-8e10-7c4d9f2b0a35", "routerId": "proj-premium", "name": "Premium" }
    ],
    "tokens": [
      {
        "id": "b7e5c3a1-9f2d-4e60-a8b3-0c1d2e3f4a5b",
        "tokenSnippet": "sk-rt-2246",
        "createdAt": "2026-08-01T10:12:03.000Z",
        "lastUsedAt": "2026-08-01T10:41:55.000Z"
      }
    ],
    "judge": { "enabled": true, "modelId": "gpt-4o", "criteria": ["Answers the question asked"], "sampleRate": 0.2 },
    "createdAt": "2026-08-01T10:12:03.000Z"
  }
]
```

| Field | Description |
|-------|-------------|
| `rotation` | `sticky` (default), `weighted` or `round-robin` |
| `stickyKey` | `auto` (default), `end-user`, `conversation` or `client`. Read only by `sticky` |
| `variants[].routerId` | The router this arm routes to |
| `variants[].name` | Display label. Absent means the router's own name is shown |
| `variants[].weight` | Share of traffic under `weighted`. Normalised against the other weights, so `1`/`1` and `50`/`50` are the same split. A missing weight counts as `1` |
| `judge` | Quality scoring. Absent when never configured, `enabled: false` when turned off |
| `judge.sampleRate` | Fraction of calls scored, `0`-`1` (the dashboard field and the CLI flag take a percentage) |
| `judgeScores` | Verdict tally per variant id: `{ count, totalScore, lastAt }`. Absent until the first verdict |
| `minSamplesPerVariant` | Overrides the default of `30` |

**Errors**: `403` insufficient permissions

### Get experiment

```
GET /api/experiments/:id
```

**Auth**: `Authorization: Bearer <jwt>` (requires `experiments:read`)

**Response `200`**: one experiment, same shape as the list entries.

**Errors**: `404` not found · `403` insufficient permissions

### Experiment metrics

```
GET /api/experiments/:id/metrics?from=<iso>&to=<iso>
```

**Auth**: `Authorization: Bearer <jwt>` (requires `experiments:read`)

The comparison, one entry per variant. Read straight off the usage log,
which the experiment stamps with its id on every call it routes, so the
numbers agree with [Usage](#usage) by construction and the experiment keeps
no counters of its own.

**Query:** `from` and `to`, both optional ISO 8601 values. Neither given
measures the whole history. An explicit window, not the period vocabulary
`/api/usage` uses: the caller already knows the window it wants. A date-only
bound (`2026-08-01`) covers the whole day, exactly as `/api/usage` reads it;
a full instant is taken as given. A bound that is not a valid date is
`400 invalid_window` (with a message naming the bound) rather than a window
silently emptied.

**Response `200`:**
```json
{
  "experimentId": "8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31",
  "minSamplesPerVariant": 30,
  "totalCalls": 214,
  "uncountedRecords": 9,
  "subscriptionCalls": 0,
  "subscriptionOnly": false,
  "ready": false,
  "variants": [
    {
      "variantId": "4d3b2a10-8c7e-4f21-9b0d-1e2f3a4b5c6d",
      "routerId": "proj-cheap",
      "name": "Cheap",
      "calls": 118,
      "errors": 2,
      "errorRate": 0.017,
      "cost": 0.4212,
      "avgCostPerCall": 0.00357,
      "subscriptionCalls": 0,
      "subscriptionOnly": false,
      "inputTokens": 91240,
      "outputTokens": 30118,
      "avgLatencyMs": 812,
      "p95LatencyMs": 1904,
      "avgTtftMs": 240,
      "judgedCalls": 24,
      "avgScore": 7.4,
      "enoughSamples": true
    }
  ]
}
```

| Field | Description |
|-------|-------------|
| `totalCalls` | Calls that enter the comparison: completion calls with `requestType` `chat` or `completion` (records that predate `requestType` count); gateway `callType`s (routing, guardrail, judge, compaction, rewrite) never enter |
| `uncountedRecords` | Records of the window that belong to the experiment — its id, or no id but one of its tokens — yet do not enter `totalCalls`: every other `requestType` (embedding, rerank, image, audio) and every gateway `callType` (routing, guardrail, judge, compaction, rewrite). Always present; the comparison can never hide records |
| `subscriptionCalls` / `subscriptionOnly` | Successful counted calls included in a subscription (see [Query usage records](#usage)), for the experiment and for each variant. `cost` is still the sum of the stored costs: a subscription call adds 0 to it. `subscriptionOnly` is `false` with no successful call |
| `ready` | Every variant reached `minSamplesPerVariant`. Until then the comparison is premature |
| `enoughSamples` | The same test for one variant |
| `errors` / `errorRate` | Calls whose outcome was neither `success` nor `blocked` |
| `p95LatencyMs` | Nearest-rank, the same method the usage route uses |
| `avgTtftMs` | Over the streamed calls only. Absent when none streamed |
| `judgedCalls` / `avgScore` | Judge verdicts, `0`-`10`. `avgScore` is absent until the first one. Both come from the running tally on the experiment, so they cover its whole life and ignore `from`/`to` |

Only the client's own chat and completion calls are counted. Router decision
calls, guardrail passes and the judge's own verdicts are gateway overhead,
and embeddings, reranks, images and audio are not conversation calls:
counting them would make the cheap variant look expensive for a reason the
operator cannot act on. None of them disappears: whatever belongs to the
experiment is reported in `uncountedRecords`.

**Errors**: `400 invalid_window` on a malformed `from`/`to` · `404` not found · `403` insufficient permissions

### Create experiment

```
POST /api/experiments
```

**Auth**: `Authorization: Bearer <jwt>` (requires `experiments:manage`)

```json
{
  "name": "Cheap vs premium",
  "description": "Is the cheap model good enough for support replies?",
  "rotation": "weighted",
  "variants": [
    { "routerId": "proj-cheap", "name": "Cheap", "weight": 80 },
    { "routerId": "proj-premium", "name": "Premium", "weight": 20 }
  ],
  "judge": { "enabled": true, "modelId": "gpt-4o", "criteria": ["Answers the question asked"], "sampleRate": 0.2 },
  "minSamplesPerVariant": 50
}
```

**Fields:** `name` (required) · `description` · `rotation` (default
`sticky`) · `stickyKey` · `variants` (default `[]`, each needs `routerId`;
`id` is generated when omitted) · `judge` · `minSamplesPerVariant` (integer
`>= 1`).

The experiment is created with its first token and routes traffic straight
away. Variants can be left empty here and added by `PATCH` later.

**Response `201`**: the experiment, plus a top-level `token` holding the raw
value. It is returned here and nowhere else.

**Errors**, in the [error contract](./errors.md): `400 validation_failed` (with
`fields`) · `404 router_not_found` (with the offending `routerIds`) ·
`409 experiment_name_taken` · `403 forbidden`

### Update experiment

```
PATCH /api/experiments/:id
```

**Auth**: `Authorization: Bearer <jwt>` (requires `experiments:manage`)

Same fields as create, all optional, at least one required. `variants` and
`judge.criteria` replace the whole list rather than merging into it.

Every field stays editable for the whole life of the experiment, including
one already serving traffic. Redesigning a test that already has traffic mixes
two different measurements under one set of numbers, so narrow the metrics
window to the period after the change.

**Response `200`**: the updated experiment.

**Errors**: `400 validation_failed` (with `fields`) · `404 experiment_not_found` ·
`404 router_not_found` · `403 forbidden`

### Clone experiment {#clone-experiment}

```
POST /api/experiments/:id/clone
```

**Auth**: `Authorization: Bearer <jwt>` (requires `experiments:manage`)

```json
{ "name": "Cheap vs premium v2", "issueToken": true }
```

Both fields are optional. `name` is a string that is not empty after trimming;
without it the copy is called `<source name> copy`, then `copy 2`, `copy 3`, ...
until the name is free (always in English: a client that wants another language
sends the name). `issueToken: false` creates the copy without a token; any
other value than a boolean is `400 validation_failed`.

**Response `201`**: the same body as [Create experiment](#create-experiment)
(`token` in clear text once, the stored tokens masked). The copy is written
under one lock together with the name check.

| Of the copy | Value |
|---|---|
| `id`, `name`, `createdAt` | new; `name` as above |
| variant `id` | new for every variant (`routerId`, `name` and `weight` are kept) |
| `tokens` | one new token; none when `issueToken` is `false`. The tokens of the source are not copied and do not open the copy |
| `judgeScores` | not copied: the verdicts belong to the source's variants |
| metrics and usage | start empty: they are read off the usage log by experiment id, and the copy has a new one |
| everything else | `description`, `rotation`, `stickyKey`, `variants`, `judge` (an off judge stays off) and `minSamplesPerVariant`, copied as stored. Nothing is defaulted |

The checks of a creation run on the source as it is now: a variant whose router
no longer exists is `404 router_not_found` with `routerIds`, and a judge model
that cannot be selected any more is `400 model_not_selectable`.

**Permissions**: `experiments:manage`. Roles: `admin` and `operator` hold it; a
read-only role and a token without it get `403` and nothing is written.

**Audit**: `experiment:clone` with `{ id, sourceId }`.

**Errors**, in the error contract (`{ error, message, fields? }`):
`404 experiment_not_found` · `404 router_not_found` · `400 validation_failed`
(`name` empty, `issueToken` not a boolean) · `400 model_not_selectable` ·
`409 experiment_name_taken` (explicit `name` in use; names are compared without
case and surrounding spaces) · `403`.

### Create experiment token

```
POST /api/experiments/:id/tokens
```

**Auth**: `Authorization: Bearer <jwt>` (requires `experiments:manage`)

An experiment can hold several tokens, which is how one test is handed to
several clients and one of them revoked later. The body is optional:
`{ "token": "sk-rt-..." }` sets the value instead of generating it, with the
rules and codes of [Manual token value](#manual-token-value) (the value is
unique across routers and experiments). The audit entry
`experiment:token:create` records `id`, `source` (`manual` or `generated`) and,
when sent, `userId`. The body also takes `userId`, the [user of the token](#token-user).

**Response `200`:**
```json
{
  "token": "sk-rt-91b0d4e7c2a58f36b1d09e4c7a2f5b8d3e6c1a0f9b4d7e2c5a8f1b6d3e0c9a4",
  "tokenInfo": {
    "id": "c8f6d4b2-0a3e-4f71-b9c4-1d2e3f4a5b6c",
    "tokenSnippet": "sk-rt-91b0",
    "createdAt": "2026-08-01T11:02:17.000Z"
  }
}
```

A client uses it exactly like a router token: same base URL, this value in
place of the router's. Each request lands on one variant and is billed to
that variant's router. Nothing about the test reaches the wire.

**Errors**: `400 validation_failed` · `400` one of the [manual value codes](#manual-token-value) · `409 token_taken` · `404` not found · `404 user_not_found` · `403` insufficient permissions

### Update experiment token

```
PUT /api/experiments/:id/tokens/:tokenId
```

**Auth**: `Authorization: Bearer <jwt>` (requires `experiments:manage`)

```json
{ "userId": "5b1e..." }
```

`userId` is required and is the only field: it assigns the [user of the token](#token-user), `null` removes it. The audit entry `experiment:token:update` records `id`, `tokenId` and `userId`.

**Response `200`:** the token without its value.

**Errors**: `400 validation_failed` · `404` not found · `404` token not found · `404 user_not_found` · `403` insufficient permissions

### Revoke experiment token

```
DELETE /api/experiments/:id/tokens/:tokenId
```

**Auth**: `Authorization: Bearer <jwt>` (requires `experiments:manage`)

**Response `204`**: no content. Any client still using the token starts
failing immediately.

**Errors**: `404` not found · `404` token not found · `403` insufficient
permissions · `403` insufficient permissions

### Delete experiment

```
DELETE /api/experiments/:id
```

**Auth**: `Authorization: Bearer <jwt>` (requires `experiments:manage`)

**Response `204`**: no content.

The experiment's tokens go with it, so every client still calling one starts
getting `401`. Move those clients to a router token first.

**Errors**: `404` not found · `403` insufficient permissions

---

## Routers

### List routers

```
GET /api/routers
```

The list follows the one router scope shared by API, trace, MCP and inbox. A user
with no `routerIds` and no *assigned* membership sees every router. A user with
`routerIds`, or with a membership added through `POST /api/routers/:id/members`
(`origin: "assigned"`), sees only those routers plus every router they are a
member of. The membership added automatically to the creator of a router
(`origin: "creator"`) never limits anyone: an unrestricted admin who creates a
router stays unrestricted. Memberships written before `origin` existed are
migrated at startup (first admin member = creator, the rest = assigned).

Each router of kind `router` carries a read-only `effectiveRouting` object, computed
by the service with the same resolvers the routing uses and never stored (so a `PUT`
cannot set it; the `PUT` response includes it): `routingProfile` and `optimizerProfile`
(`{ id, label, version, builtin }` or `null`), `policies` (the policies in force, enabled
and disabled, with their settings), `policiesSource` (`profile` when a bound routing profile
supplies them, `router` for the router's own or the default), `rankingAlgorithm`, and
`unresolvedProfileId` / `unresolvedOptimizerProfileId` when the router points at a profile
that no longer exists (the default policies then apply). `llmRouting` (`{ model, fallbackModelIds, timeoutMs?, source }`, ROUT-1118) is present when an enabled `llm` policy runs: the routing model, its reserves, the time budget and whether the policy (`policy`) or the router (`router`) names the model. It needs only `router:read`, not
`profiles:read`: the profile's full content stays behind `GET /api/profiles`. Orchestrators
have no `effectiveRouting`.

Every router of kind `router` or `passthrough` also carries a read-only `routingWarnings`
array (ROUT-1112): advice about the routing set-up, derived by the service from what the routing
really applies, never stored (a `routingWarnings` sent in a `POST` or `PUT` body is ignored).
`[]` means nothing to say; orchestrators have no field. It is on `GET /api/routers`,
`GET /api/routers/:id`, `POST /api/routers`, `PUT /api/routers/:id` and
`PUT /api/routers/:id/profiles`, which all answer with the same router shape (the profiles
answer now also carries `effectiveRouting` and the explicit switches, as the other routes do). A
*subscription* is a connection of an OAuth or web provider, or one the quota rule treats as quota-based
(`quotaBased`); `quotaBased: false` always means pay-per-use. Each warning has a `code`:

| `code` | Fields | When |
|---|---|---|
| `routing_model_shares_subscription` | `source` (`llm-policy` or `call-config`), `modelId`, `providerId`, `connectionId`, `targetModelIds`, `suggestedModelIds` | The model that routes (the first usable one of the routing chain: the `llm` policy's model and reserves, or the call configuration's `llm` policy model and reserves) is on a subscription that also serves at least one target of the router. |
| `routing_model_no_reserve` | `modelId`, `providerId`, `connectionId`, `reserves` (`none` or `same_connection`), `suggestedModelIds` | `llm` routing policy only: its model is on a subscription and no usable reserve is on another connection. |
| `targets_single_subscription` | `providerId`, `connectionId`, `targetModelIds`, `suggestedModelIds` | The router has targets and all of them are on one subscription. Never on a router with the passthrough entry: the client's own credential is not known. |
| `quota_throttle_no_effect` | `providerId`, `connectionId`, `targetModelIds`, `suggestedModelIds` (always `[]`) | The `quota-throttle` policy is on, the router has `quotaLastResort` on and every quota model among the targets is on one connection: they already go last and there is no other quota connection to move to, so the policy changes nothing. At most one warning; the fix is `quotaLastResort: false`. |

Targets are the router's enabled models that can be routed to and are chat models (not the
passthrough entry, not embedding or decision models). A model of the chain that cannot be routed
to (disabled, unavailable) is skipped, so the first usable reserve becomes the one that routes.
`suggestedModelIds` holds at most three routable chat models of another provider (`custom` is any endpoint, so a `custom` model on another connection counts as another provider), outside the
chain: first the router's own targets in their order, then, only for a caller with `model:read`, the
registry by known average price (input + output) / 2 ascending, unknown prices last, then by id.
A suggestion changes nothing: no model is added and no policy is switched on. Permissions: `router:read`
(admin, operator and viewer among the built-in roles; a user limited to some routers only gets those);
without `model:read` the suggestions come only from the router's own targets.

`keepModelInToolLoop`, `quotaPriority`, `inhibitCacheRewrites`, `inhibitCostlierModels`,
their deprecated aliases `allowCacheRewrites` and `allowCostlierModels`,
`optimizersEnabled` and `securityEnabled` are always `true` or `false`, also on a
router that never set them. Reading the list needs `router:read` (admin, operator
and viewer among the built-in roles). Routers are addressed by `id`, never by name
or slug.

### Get router

```
GET /api/routers/:id
```

**Auth**: requires `router:read` (admin, operator, viewer; an `api` token whose scope holds it).

One router, shaped exactly like an entry of [List routers](#list-routers): token
values are never returned, and token metadata only to callers holding
`token:read`, `token:write` or `router:write`.

**Errors**: `403` insufficient permissions · `403 router_not_assigned` (the caller is limited to other routers) · `404 router_not_found`

### Router cache settings {#router-cache-settings}

```
GET /api/routers/:id/cache-settings
```

**Auth**: requires `router:read` (admin, operator, viewer; an `api` token whose scope holds it).

The two inhibitions of a router and what they hold back for the
[prompt cache](../concepts/compactor.md#prompt-cache). The service computes it;
CLI (`router show`) and MCP (`get_router_cache_settings`) only read it. Writing
stays on [Update router](#update-router).

```json
{
  "inhibitCacheRewrites": true,
  "inhibitCostlierModels": false,
  "models": [{ "modelId": "anthropic/claude-sonnet-4-5", "hasPromptCache": true }],
  "optimizers": { "mode": "protected", "steps": [{ "id": "ccr", "cacheSafety": "moves-prefix", "skipped": true }] },
  "compactor": { "mode": "always", "waitsForLimit": true, "triggerPercent": 90 }
}
```

| Field | Description |
|-------|-------------|
| `models` | The router's own models, in order. `hasPromptCache: null` = the model is not configured. Empty on an orchestrator |
| `optimizers` | Absent when no optimizer step runs. `mode`: `none` (no candidate with prompt cache), `protected` (steps with `skipped: true` do not run on a model with prompt cache) or `rewrite` (not inhibited) |
| `compactor` | Absent when no compactor runs. `waitsForLimit`: on models with prompt cache it runs only over `triggerPercent` % of the context window |

**Errors**: `403` insufficient permissions · `403 router_not_assigned` · `404 router_not_found`

### Create router

```
POST /api/routers
```

```json
{
  "name": "My app",
  "timeoutMs": 30000,
  "models": [{ "modelId": "gpt-5-mini", "prompt": "Short factual answers" }],
  "autoRouting": true,
  "routingModelId": "ollama/qwen3.5:9b"
}
```

Only `name` is required. `models` holds target model references, not bare id
strings: each entry is `{ modelId, prompt? }`. **Response `201`**: the created
router plus a `token` field with the first router token in clear text, which
is the only time it is readable.

Model ids that are not in the model registry are accepted (a model may be
unmapped or managed elsewhere) but listed in a `warnings` string array on the
response, e.g. `Model "nope/x" is not in the model registry`. The field is
absent when every model is registered. `PUT /api/routers/:id` behaves the same.

**Errors**: `400` empty name · `400` invalid `timeoutMs` · `409`
`router_name_taken` (a router with that name already exists, see below) · `403`
insufficient permissions

Name rule, the same on create, update and [clone](#clone-router): names are
compared without case and surrounding spaces, among routers and orchestrators
together, and among passthrough routers on their own (a passthrough and a
router may share a name). A taken name is `409` in the error contract:

```json
{
  "error": "router_name_taken",
  "message": "A router named \"My app\" already exists",
  "fields": [{ "path": "name", "message": "A router named \"My app\" already exists" }]
}
```

For a router created with `kind: "passthrough"` (see
[Concepts: Architecture](../concepts/architecture.md#router-orchestrator-passthrough)),
no request or response field changes: `tokens[]` is still returned as-is. But
a token is now issued for it under the same condition as any other kind — a
real target model present in the submitted `models`, alongside the fixed
pass-through entry — instead of `tokens[]` being left empty unconditionally.
A passthrough router created with only the pass-through entry, the previous
default, still gets no token.

### Clone router {#clone-router}

```
POST /api/routers/:id/clone
```

```json
{ "name": "My app, staging", "issueToken": true }
```

Both fields are optional. `name` is the name of the copy: a string that is not
empty after trimming, with no length limit of its own. Without it the copy is
called `<source name> copy`, then `<source name> copy 2`, `copy 3`, ... until
the name is free (always in English: a client that wants another language sends
the name). `issueToken: false` creates the copy without a token; any other
value than a boolean is `400 validation_failed`.

**Response `201`**: the same body as [Create router](#create-router) (`token` in
clear text once, `warnings` for model ids not in the registry), for a router,
an orchestrator and a passthrough router. The copy is a new router, written
under one lock together with the name check, so two parallel requests never
get the same name: with the default name they get `copy` and `copy 2`, with the
same explicit name one is `201` and the other `409`.

| Of the copy | Value |
|---|---|
| `id`, `name` | new; `name` as above |
| `slug` (passthrough) | new and free, built from the new name (`pt-copy`, `pt-copy-2`) |
| `tokens` | one new token with no limits, labels, scopes or expiry, as on creation; none when `issueToken` is `false`, or for a passthrough router without a real model. The tokens of the source are not copied and do not open the copy |
| `members` | only the caller (the owner of an API token), as `admin`, origin `creator`; the members of the source are not copied |
| `revision`, `effectiveRouting`, `routingWarnings` | not stored: derived on every read, like on any router |
| everything else | copied as stored, deeply: kind, models, candidates of an orchestrator, policies, profiles, guardrails and PII, optimizers, Compactor, Rewrite, call configuration, privacy requirements, notifications, playground presets, switches, passthrough exceptions. Nothing is defaulted: a field the source does not have is not on the copy, and a switch that is off stays off |

Spend groups and the limits of the source's tokens are not copied: the copy
belongs to no spend group and its token has no limits.

**Permissions**: `router:write`, plus the permissions of what the source
carries, so a copy never gives a role something it could not set itself:
`optimizers:manage` when the source has optimizer steps, `optimizersEnabled`,
an enabled Compactor or Rewrite, or `inhibitCacheRewrites: true`, and
`trace:capture` when `traceContent` is `true`. A value that is off or empty
needs nothing. The check runs on the source as it is when the copy is written;
a missing permission is `403` (`Required permission: <name>`) and nothing is
written. Roles: `admin` holds all of them; the built-in `operator` holds `router:write` and
`optimizers:manage` but not `trace:capture`, so it cannot copy a router with trace
content on; a read-only role gets `403`; an API token needs the permissions in its scope. A user limited to some
routers can clone only a router of its scope (`403 router_not_assigned`
otherwise) and sees the copy, of which it is the only member. For an orchestrator the candidates are copied as they are; the response
shows them to a limited user like any other read of that orchestrator.

**Audit**: `router:clone` with `{ id, sourceId }`; event `config.router_created`.

**Errors**: `404 router_not_found` · `400 validation_failed` (`name` empty,
`issueToken` not a boolean) · `400` an orchestrator candidate that no longer
exists · `409 router_name_taken` (explicit `name` in use) · `403` as above.

### Update router

```
PUT /api/routers/:id
```

On `PUT`, the `guardrails` and `pii` fields are optional: omit a field to leave it
unchanged, send `null` to clear it, or send an object to replace it.

| Field | Type | Description |
|-------|------|-------------|
| `name` | string | Router name |
| `models` | array | Target models in routing order: `{ modelId, prompt? }[]`. The list order is the order the router tries them. Each row keeps the fields the body does not manage (`enabled`, `limits`, `limitsMode`, `thresholds`) from the stored row with the same `modelId`, so a reorder or a prompt edit keeps them; a `prompt` that is absent is removed. Omitting `models` keeps the list. A model the list does not name is removed. |
| `timeoutMs` | number | Per-attempt timeout in ms: first chunk with streaming, whole response without. `0` disables it |
| `traceContent` | boolean | Trace content opt-in. Default `false`: traces record metadata only. Set to `true` to also store prompts and answers on the trace (`entry.content`) — they then reach the trace stream, the usage record and any integration exporting traces. |
| `policies[].config.timeoutMs` (`llm`) | integer | Time budget of the `llm` routing policy, 500 to 120000 ms; absent = each model keeps its provider timeout. Any other value (not an integer, out of range, not a number) is a `400` `validation_failed` with `fields: [{ path: "policies[i].config.timeoutMs", ... }]`, on `POST` and `PUT /api/routers`. The routing profile routes (`POST` and `PATCH /api/profiles`) reject it with the same contract and paths. `routingModelId` and `fallbackModelIds` of the policy are read by the precedence in [routing concepts](../concepts/routing.md#llm): the policy's own, else the router's `routingModelId` / `fallbackRoutingModelIds`. Requires `router:write` (or `profiles:manage` on profiles), the same permissions as the rest of the policy config. |
| `policies[].config.mode` (`inertia`) | string | `always` or `savings` (see [inertia](../concepts/routing.md#inertia)). **Required while the policy is enabled**: an enabled `inertia` without `mode`, without `config`, or with `mode: null` is a `400` `validation_failed` with `fields: [{ path: "policies[i].config.mode", message: "mode is required when the policy is enabled: always or savings" }]`; any other value is a `400` on the same path (`mode must be one of always, savings`). A disabled policy may have no mode or `mode: null`. The rule applies to every write that sends `policies` (`POST` and `PUT /api/routers`, `POST` and `PATCH /api/profiles`), so a list that carries an enabled `inertia` saved before the rule without `mode` is refused until the mode is chosen or the policy disabled; writes that do not send `policies` are not affected. Requires `router:write` (or `profiles:manage` on profiles). |
| `policies[].config` (`window-pacing`, `quota-throttle`) | object | Optional settings, every field has a default. Each field is checked with the same rule as the CLI, the MCP tools and the dashboard (`policyConfigIssues` in shared): a wrong value or an unknown key is a `400` `validation_failed` with `fields[].path` such as `policies[0].config.dayCap`, `policies[0].config.soft` or `policies[0].config.kinds[0]`, and nothing is saved. `quota-throttle` fields and ranges: [routing concepts](../concepts/routing.md#quota-throttle). Not accepted on an orchestrator (`400`). Writing needs `router:write` (profiles: `profiles:manage`); a role without it gets `403`. The same `policies` rule applies to `POST` and `PATCH /api/profiles`. |
| `quotaPriority` | boolean | Default `false`. Priority router for the `quota-reserve` routing policy: it keeps using a quota-based model below the policy's `reservePercent`, while the other routers try the pay-per-use models first. Accepted by `POST` and `PUT /api/routers`; a non-boolean value is a `400` `validation_failed` with `fields: [{ path: "quotaPriority", ... }]`. Only routers of kind `router` run routing policies: `true` on a `passthrough` or `orchestrator` router is a `400` `validation_failed` (`false` is accepted), and a `PUT` that moves a router away from kind `router` drops the stored value. A `quota-reserve` policy `config.reservePercent` outside 0-100 or not an integer is a `400`. Requires `router:write`. |
| `quotaLastResort` | boolean | Kind `router` only. Quota models (subscriptions, connections with `quotaBased: true`, declared non-rolling windows) go after the other candidates, as demoted models: never removed, and a model the request names explicitly is not moved. Absent on routers saved before ROUT-1059 = `false`; `POST /api/routers` writes `true` when the field is omitted. Accepted by `POST` and `PUT /api/routers` (`router:write`); a non-boolean is `400 validation_failed` (`fields: [{ path: "quotaLastResort" }]`), `true` on a passthrough or orchestrator router is `400` too. Trace: `router:quota-model` per model moved, `router:quota-selected` when the chosen model is a quota model. See [Quota models last](../concepts/routing.md#quota-models-last-quotalastresort). |
| `quotaConsumptionAlert` | object | Kind `router` only. `{ "tokensPerHour": integer >= 1, "enabled": boolean }`: the hourly [token alert on quota models](../concepts/routing.md#quota-consumption). `enabled` absent = `false`; no router has an alert until one is saved. Accepted by `POST` and `PUT /api/routers` (`router:write`: admin and operator; a viewer gets `403`). On `PUT`, omit the field to keep the stored alert, send `null` to remove it, or an object to replace it. Anything else, an unknown key included, is `400 validation_failed` (`fields: [{ path: "quotaConsumptionAlert.tokensPerHour", ... }]`); `enabled: true` on a passthrough or orchestrator router is `400` too, and a `PUT` that moves a router away from kind `router` drops the stored alert. Returned by `GET /api/routers` only when saved. |
| `usageAlerts` | object | Kind `router` only. The [consumption alerts](../concepts/routing.md#consumption-alerts) over the last 60 minutes: `{ "quotaRate": { "enabled": boolean, "maxTokensPerHour": integer >= 1 }, "cacheWrites": { "enabled": boolean, "maxTokensPerMessage": integer >= 1 } }`, each alert optional, `enabled` required (an alert turned off keeps its threshold). No router has one until one is saved. Accepted by `POST` and `PUT /api/routers` (`router:write`: admin and operator; a viewer gets `403`). On `POST`, absent, `null` and `{}` all mean no alerts. On `PUT`, omit the field to keep the stored alerts, send `null` or `{}` to remove them, or an object to replace them all. Anything else (an unknown key, a threshold of 0, negative, decimal or not a number, `enabled` missing) is `400 validation_failed` with `fields`, for example `[{ "path": "usageAlerts.quotaRate.maxTokensPerHour", ... }]`. An enabled alert on a passthrough or orchestrator router is `400` (`path: "usageAlerts"`, "usageAlerts only applies to routers of kind router"); alerts turned off are not saved on those kinds, and a `PUT` that moves a router away from kind `router` drops them. Returned by `GET /api/routers` and `GET /api/routers/:id` only when saved; their state is in [`cacheQuota.usageAlerts`](#cache-and-quota-block) of `GET /api/usage`. |
| `keepModelInToolLoop` | boolean | Default `false`. Keep the same model for every tool step of a task, on all protocols (Chat Completions, Messages, Responses). Off by default: every step is routed again. Used by routers of kind `router`. Changing it needs `router:write` (admin and operator among the built-in roles; a viewer gets `403`). Accepted by `PUT` only. Non-boolean: `400 validation_failed`. Every response (`GET`, `POST`, `PUT`) states it as `true` or `false`; a router stored without the field reads `false`. See [Same model during tool use](../concepts/routing.md#same-model-during-tool-use-keepmodelintoolloop). |
| `reasoningOutput` | `"standard"` \| `"hide"` | Absent by default: the provider's answer goes out as it comes. `standard` gives the model's reasoning back in each endpoint's standard field, `hide` keeps it out of chat answers (the trace keeps it); see [Reasoning returned to the client](../reference/provider-compatibility.md#reasoning-returned-to-the-client). Accepted by `POST` and `PUT /api/routers`; on `PUT`, omit it to keep the stored value and send `null` to remove it. Any other value is `400 validation_failed` with `fields: [{ path: "reasoningOutput", message: "expected 'standard' or 'hide'" }]`. Changing it needs `router:write` (admin and operator among the built-in roles; a viewer gets `403`); reading it needs `router:read`. A router that never set it does not carry the field in `GET` responses. The change is audited (`router:update`, field `reasoningOutput`, before `null` when absent) and can be undone with `POST /api/audit/:id/revert`; configuration export and import carry it. |
| `auxiliaryRequests` | object or `null` | Kind `router` only. Which model serves the auxiliary requests of a client (title, summary and the like). `{ "enabled": boolean, "serveWith": "client-model" \| "models", "modelIds": string[] }`. `serveWith` is required when `enabled` is `true`: `client-model` serves them with the model the client asked for (no `modelIds`), `models` with `modelIds`, chat models in order (the rest are reserves; at least one, no repeats; each must exist, be a chat model and be selectable; it need not be one of the router's models). Absent = off, nothing is decided for them; `null` on `PUT` removes it; an absent field on `PUT` leaves it as it is. Refused with `400` and the failing field in `fields` on a model of another type, an unknown or disabled model, or a router of kind `passthrough` or `orchestrator`. Read with `router:read` (admin, operator, viewer), written with `router:write` (admin, operator); a viewer gets `403` on `POST` and `PUT`. Deleting a model listed in `modelIds` follows the usual rule (`409 model_in_use`, or removed with `cascade=true`; when it was the last of `modelIds` the whole setting is removed, so it is off); disabling it changes nothing in the router. |
| `inhibitCacheRewrites` | boolean | Default `false`: nothing is inhibited. When `true`, the optimizers send the part of the conversation already sent to a provider with prompt cache as before and skip the steps that would move it ([Concepts: Prompt cache](../concepts/optimizers.md#prompt-cache)). When `false`, the optimizers and the compactor may rewrite that part; the rewrite drops the cache, so the next request pays full price for it. Accepted by `POST` and `PUT /api/routers`; on `PUT`, omit it to keep the stored value. Changing it needs `optimizers:manage` **in addition to** `router:write`: admin and operator among the built-in roles; a viewer or a role with `router:write` alone gets `403`. Non-boolean: `400 validation_failed`. Every response states it as `true` or `false`. |
| `inhibitCostlierModels` | boolean | Default `false`: nothing is inhibited. When `true`, the model the client asks for is a [price ceiling](../concepts/routing.md#no-promotion-beyond-the-requested-model); when `false`, the router may serve a more expensive one. Only a router of kind `router` applies it; stored on another kind it has no effect. Accepted by `POST` and `PUT /api/routers`; on `PUT`, omit it to keep the stored value. Changing it needs `router:write` (admin and operator; a viewer gets `403`). Non-boolean: `400 validation_failed`. Every response states it as `true` or `false`. |
| `allowCacheRewrites` | boolean | **Deprecated** alias of `inhibitCacheRewrites` with the opposite value (`allowCacheRewrites: false` = inhibited). Accepted on `POST` and `PUT` with the same permissions, and returned on every response; it is not stored. Sending both names is accepted when they agree; when they say different things the answer is `400 validation_failed` with `fields: [{ path: "allowCacheRewrites", ... }]` and nothing is written. |
| `allowCostlierModels` | boolean | **Deprecated** alias of `inhibitCostlierModels` with the opposite value, with the same rules as `allowCacheRewrites` and the permission of `inhibitCostlierModels`. |
| `moderationFallback` | boolean | Default `false`. When `true`, a content-policy refusal (a provider error or a refusal marker in a normal answer) is retried on a model of a different provider (at most two substitutes); when `false`, the client gets the original refusal. See [Moderation fallback](../concepts/routing.md#moderation-fallback). A non-boolean value is a `400` `validation_failed` with `fields: [{ path: "moderationFallback", ... }]`. Requires `router:write`. |
| `rankingAlgorithm` | string | `default` or `decision-model`. Optional, also accepted on `POST /api/routers`; any other value is a `400` (`Invalid rankingAlgorithm`). `decision-model` needs `rankingDecision` (`{ model, fallbackModelIds?, timeoutMs?, minConfidence? }`, decision models only, `minConfidence` 0..1 with default 0.5, `400` otherwise) and is also returned in `effectiveRouting`. Absent means `default`. Ignored when a routing profile is bound to the router. A `kind: "orchestrator"` cannot have one, see [Assign router profiles](#assign-router-profiles). |
| `candidates` | array | Only on `kind: "orchestrator"`. Request body: `{ routerId, limits? }[]`. Response also resolves each candidate's `name`: `{ routerId, name, limits? }[]`. Array order **is** the priority order (index 0 = highest) — there is no `weight` field. |
| `exceptions` | array | Only on `kind: "passthrough"`. `{ id, match, targetModelId }[]`, ordered, first match wins. See [Passthrough exceptions](#passthrough-exceptions-router-field). |
| `revision` | string | Optional. The `revision` you read: if the router changed since, the write is refused with `409 revision_conflict` and nothing is written. See [Revisions](#revisions). |

**Errors name the field.** Every `400` of `PUT /api/routers/:id` on `models`, `routingModelId`, `fallbackRoutingModelIds`, `policies` and `optimizers` carries `fields: [{ path, message }]`: a wrong type (`models` not an array, a `modelId` or `routingModelId` that is not a string, `policies` not an array of `{ type, enabled?, config? }`) is `400 validation_failed` with the path of the value (`models[0].modelId`); a model id not in the registry (`models`, `routingModelId`, `fallbackRoutingModelIds`, the models of `policies`), an unknown policy type, a missing or repeated pass-through entry and an invalid `optimizers` block keep their `error` sentence (and `details` for `optimizers`) and add `fields`. A policy an orchestrator does not support is `400` on `POST` and `PUT` alike, with the `error` sentence unchanged (`Orchestrators only support these policy types: ... (got: ...)`), `code: "validation_failed"` and one `fields` entry per refused policy: `{ "path": "policies[i].type", "message": "policy type not supported by orchestrators" }`. Nothing is written. MCP `update_router_config` shows the same paths.

For a router with `kind: "passthrough"`, no request or response field
changes here either — `toRouterResponse` still returns `tokens[]` as-is.
`PUT` never issues a token: a value created by a save could not be shown.
Create one with `POST /api/routers/:id/tokens`, which returns it once. `PUT`
revokes the tokens (`tokens: []`) the moment the last real target model is
removed, leaving only the fixed pass-through entry. See
[Concepts: Architecture](../concepts/architecture.md#passthrough-which-path-a-request-takes)
for the ordering rule that decides which of a passthrough router's real
models get scored versus the pass-through entry's own raw-forward, and for
the fallback's forwarded-credential caveat.

### Revisions {#revisions}

Every router answer carries `revision`, and so does every entry of `tokens[]` and `members[]` (and the answers of `POST`/`PUT` on tokens and members). It is a 16-character hash computed from what is stored, never stored itself: the router's covers its settings but not `tokens`, `members`, Playground presets or derived fields (`effectiveRouting`, `routingWarnings`), so using a token (`lastUsedAt`), adding or removing a token or member, and saving a Playground preset leave it unchanged; a token's covers the token without its secret value and `lastUsedAt`; a member's covers the whole member.

Five writes accept an optional `revision` in the body, to be sent back as read: `PUT /api/routers/:id`, `PATCH /api/routers/:id/guardrails` and `PUT /api/routers/:id/profiles` (router revision), `PUT /api/routers/:id/tokens/:tokenId` (token revision) and `PUT /api/routers/:id/members/:userId` (member revision). Without it the write works as before. With a revision that is no longer the current one nothing is written, no audit entry is recorded and the answer is:

```json
{
  "error": "revision_conflict",
  "message": "The resource was changed after it was read; read it again and retry.",
  "fields": [{ "path": "revision" }],
  "revision": "9f2c4a7e1b3d5806"
}
```

`revision` is the current one: read the resource again, apply your change on it and retry. A `revision` that is not a string is `400 validation_failed` with `fields: [{ "path": "revision" }]`. `POST` writes (create router, token, member) ignore a `revision` in the body. The check runs after the permission checks: a caller without `router:write` (or outside its router scope, `router_not_assigned`) gets `403`, never `409`. `GET /api/routers` with `router:read` returns the revisions. No new permission: admin and operator write, read-only roles only read.

### Privacy requirements (router and profile field) {#privacy-requirements-router-and-profile-field}

A router, and a routing profile, may carry optional `privacyRequirements`: the retention, training and region a destination must declare to serve it. See [Concepts: Privacy](../concepts/privacy.md) for behaviour.

Accepted by `POST /api/routers` and `PUT /api/routers/:id` (permission `router:write`, every router kind), `POST /api/profiles` and `PATCH /api/profiles/:id` (permission `profiles:manage`, routing kind only). Omit it on update to keep the stored value; send `null` to clear it; send an object to replace it.

```json
{ "privacyRequirements": { "zeroRetention": true, "noTraining": true, "regions": ["eu", "ch"], "verifiedOnly": true } }
```

| Field | Type | Description |
|-------|------|-------------|
| `zeroRetention` | boolean | Destination `retention` must be `zero` |
| `noTraining` | boolean | Destination `training` must be `excluded` |
| `regions` | string[] | Non-empty. Each `^[a-z0-9-]{2,32}$`. Destination `region` must be one of them |
| `verifiedOnly` | boolean | `operator` claims do not satisfy |

Unknown fields are rejected.

```bash
curl -X PUT "$ROUTERLY_URL/api/routers/$ROUTER_ID" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"My app","models":[{"modelId":"gpt-5-mini"}],"privacyRequirements":{"regions":["eu"],"noTraining":true}}'
```

**Errors**: `400` `{ "error": "Invalid privacyRequirements", "details": ... }` on a router route; on a profile route the usual `400` invalid-body response. Also `403` insufficient permissions.

### Privacy metadata (connection, instance and model field) {#privacy-metadata-connection-instance-and-model-field}

`privacy` holds the declared claims of a destination: `{ retention?, training?, region? }`. A missing property is unknown.

Accepted by `POST /api/connections` and `PATCH /api/connections/:id`, `POST /api/instances` and `PATCH /api/instances/:id` (permission `connections:manage`), and `POST /api/models` and `PUT /api/models/:id` (permission `model:write`). On a connection it is the plan's claims; on an instance or model it overrides the connection's, property by property. On update, omit it to keep the stored value, send `null` to clear it.

```json
{
  "privacy": {
    "retention": { "value": "retained", "source": "operator", "verifiedAt": "2026-01-15" },
    "training":  { "value": "excluded", "source": "verified", "verifiedAt": "2026-01-15", "reference": "https://example.com/dpa" },
    "region":    { "value": "eu", "source": "verified", "verifiedAt": "2026-01-15", "expiresAt": "2027-01-15" }
  }
}
```

| Claim field | Type | Description |
|-------------|------|-------------|
| `value` | string | `retention`: `zero` or `retained`. `training`: `excluded` or `used`. `region`: `^[a-z0-9-]{2,32}$` |
| `source` | `verified` \| `operator` | Required |
| `verifiedAt` | ISO date | Required |
| `expiresAt` | ISO date | Optional. Default: `verifiedAt` + 365 days |
| `reference` | string | Optional, up to 500 characters. Never a secret |

Unknown fields are rejected. `GET /api/models` returns `privacy` (the model's own override) and `effectivePrivacy` (per property, the model's claim if any, else the connection's; read only, never accepted on input).

**Errors**: `400` `{ "error": "Invalid privacy", "details": ... }` on the model routes, the usual `400` invalid-body response on the connection and instance routes. Also `403` insufficient permissions.

### Get router privacy

```
GET /api/routers/:id/privacy
```

**Auth**: `Authorization: Bearer <jwt>` (requires `router:read`)

Returns the privacy requirements in force for a router and the eligibility of every destination. `summary` = `{ candidates, eligibleCandidates, otherExcluded, blocking }`: `blocking` is true when requirements are active and no request destination (role `candidate`) is eligible, so the router answers every request with a 503. Other roles only lose their function.

`POST /api/routers/:id/privacy/preview` with body `{ "privacyRequirements": {...} | null }` returns the same object computed on those unsaved requirements instead of the stored ones (requires `router:read`, stores nothing, 400 on an invalid body).

```bash
curl "$ROUTERLY_URL/api/routers/$ROUTER_ID/privacy" -H "Authorization: Bearer $TOKEN"
```

```json
{
  "requirements": {
    "effective": { "noTraining": true, "regions": ["eu"] },
    "router": { "regions": ["eu"] },
    "profile": { "id": "8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31", "label": "No training", "value": { "noTraining": true } },
    "active": true
  },
  "destinations": [
    {
      "modelId": "m-eu",
      "role": "candidate",
      "eligible": true,
      "reasons": [],
      "claims": {
        "region": { "value": "eu", "source": "verified", "verifiedAt": "2026-01-15", "origin": "connection", "expired": false },
        "training": { "value": "excluded", "source": "verified", "verifiedAt": "2026-01-15", "origin": "connection", "expired": false }
      }
    },
    { "modelId": "m-unknown", "role": "candidate", "eligible": false, "reasons": ["training_unknown", "region_unknown"], "claims": {} }
  ]
}
```

| Field | Description |
|-------|-------------|
| `requirements.effective` | Router, bound profile and orchestrator requirements merged (strictest) |
| `requirements.router` | The router's own, or `null` |
| `requirements.profile` | Only when a routing profile is bound |
| `requirements.active` | `false` means every destination is eligible |
| `destinations[].role` | `candidate`, `routing-llm`, `guardrail`, `semantic-intent`, `decision-policy`, `ranking-decision`, `call-config` or `auxiliary-requests` (the dedicated models of the [accessory requests rule](../concepts/routing.md#accessory-requests)) |
| `destinations[].routerId` | Orchestrator only: the candidate router the model belongs to |
| `destinations[].reasons` | Empty when eligible. See [reasons](../concepts/privacy.md#requirements) |
| `destinations[].claims` | Effective claims, each with `origin` (`connection` or `model`) and `expired` |
| `passthrough` | Only on a passthrough router with active requirements: `{ "eligible": false, "reason": "passthrough_unverifiable" }` |

**Errors**: `404` router not found · `403` insufficient permissions
### Passthrough exceptions (router field) {#passthrough-exceptions-router-field}

`PUT /api/routers/:id` accepts `exceptions`, an ordered array of
`{ id?, match, targetModelId }`. A request with the router's token whose body
`model` matches `match` is sent to `targetModelId` instead of following the
model list. `match` is exact and case-sensitive; `*` stands for any sequence of
characters. The first matching rule wins. Exceptions are never evaluated on
`/passthrough/<slug>/*`. Permission: `router:write`.

| Value sent | Effect |
|------------|--------|
| field omitted | The stored rules are kept |
| `[]` | All rules are cleared |
| array | The rules are replaced by the array |

| Field | Type | Rules |
|-------|------|-------|
| `id` | string | Identity of the rule, assigned by the service when the rule is created (`exc_` + 10 hex) and never recomputed. Send it back to keep a rule's identity when reordering or editing; omit it for a new rule. A missing or repeated id gets a fresh one |
| `match` | string | Trimmed, 1 to 200 characters |
| `targetModelId` | string | One of the router's real `models[].modelId`, never the pass-through entry |

At most 50 rules, no unknown keys. `POST /api/routers` does not accept
`exceptions`. `GET /api/routers` returns the field as
stored; the key is absent when there are no rules. Switching `kind` away from
`passthrough` drops the rules, renaming a model updates `targetModelId` in the
rules that point to it, and a `models` edit that drops a targeted model is a
`400`.

```bash
curl -X PUT http://localhost:3000/api/routers/<id> \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"my-passthrough","models":[{"modelId":"__passthrough__"},{"modelId":"openai/gpt-4o"}],
       "exceptions":[{"match":"gpt-4*","targetModelId":"openai/gpt-4o"}]}'
```

**Errors** (management error contract `{ "error": "<code>", "message": "<text>", "fields": [{ "path", "message" }] }`; indexes in `path` are 0-based):

| Status | `error` | When | `fields[].path` |
|--------|---------|------|-----------------|
| `400` | `validation_failed` | Shape violation: empty or longer than 200 characters `match`, more than 50 rules, an unknown key | `exceptions[i].match`, ... |
| `422` | `exceptions_not_supported` | Exceptions on a router that is not passthrough | `exceptions` |
| `422` | `exception_target_not_in_router` | `targetModelId` is not one of the router's real models (the pass-through entry is rejected too) | `exceptions[i].targetModelId` |
| `422` | `exception_duplicate_match` | Two rules with the same `match` | `exceptions[i].match` |

The order of the array is the matching order: to reorder rules, send the same rules (with their `id`) in the new order. On startup, rules saved before ids existed receive one (the `routers.json` file is copied to `routers.json.bak-pre-exception-ids-<timestamp>` first).

### Call configuration (router and profile field) {#call-configuration-router-and-profile-field}

A router, and a routing profile, may carry an optional `callConfig`: effort, max output tokens and verbosity chosen by request complexity. See [Concepts: Call configuration](../concepts/call-configuration.md) for behaviour.

Accepted by `POST /api/routers`, `PUT /api/routers/:id` (permission `router:write`), `POST /api/profiles` and `PATCH /api/profiles/:id` (permission `profiles:manage`, routing kind only). The `GET` responses return it as stored.

- Omit the field on `PUT` / `PATCH` to keep the stored value.
- Send `null` to clear it.
- Send an object to replace it. The whole object is replaced, there is no merge.

```json
{
  "callConfig": {
    "enabled": true,
    "clientValues": { "effort": "keep" },
    "tiers": {
      "low":  { "effort": "low",  "maxOutputTokens": 512 },
      "high": { "effort": "high", "maxOutputTokens": 8192, "verbosity": "high" }
    },
    "thresholds": { "mediumFromTokens": 2000, "highFromTokens": 16000, "highFromOutputTokens": 16000 },
    "policies": [
      { "type": "llm", "enabled": true, "config": { "model": "openai/gpt-5-nano", "timeoutMs": 5000, "mode": "values" } },
      { "type": "tokens", "enabled": true }
    ]
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `enabled` | boolean | Required. With `true`, `policies` is required too (`[]` = none): no policy is on by default |
| `tiers` | object | Required. Keys `low`, `medium`, `high`, each `{ effort?, maxOutputTokens?, verbosity? }` |
| `effort`, `verbosity` | `low` \| `medium` \| `high` | |
| `maxOutputTokens` | integer | 16 to 1000000 |
| `clientValues` | object | Per setting (`effort`, `maxOutputTokens`, `verbosity`): `keep` (default) or `override` |
| `thresholds` | object | `mediumFromTokens`, `highFromTokens`: positive integers, medium lower than high (defaults 2000 and 16000). Optional `mediumFromOutputTokens`, `highFromOutputTokens`: output tokens requested by the client, medium lower than high, absent = not used |
| `fixedEffortPerTask` | boolean | Optional, off when absent. Keeps the effort of a task's first round for its tool steps ([fixed effort per task](../concepts/call-configuration.md#fixed-effort-per-task)) |
| `policies` | array | Ordered, one per `type` (`tokens`, `llm`, `decision`), first = most relevant. Each `{ type, enabled, config? }`; `config`: `model` (required for enabled `llm` / `decision`), `timeoutMs` (500 to 60000, default 8000), `mode` (`tier` default or `values`, only on `llm` / `decision`). Absent = `[tokens]` |

Unknown fields are rejected.

```bash
curl -X PUT "$ROUTERLY_URL/api/routers/$ROUTER_ID" \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"name":"My app","models":[{"modelId":"gpt-5-mini"}],"callConfig":{"enabled":true,"policies":[{"type":"tokens","enabled":true}],"tiers":{"low":{"effort":"low","maxOutputTokens":512}}}}'
```

**Errors**: `400` `{ "error": "invalid_call_config", "message": "Invalid callConfig", "fields": [{ "path", "message" }] }` on router and profile routes alike; an enabled configuration without the `policies` key fails on path `policies`. Also `403` insufficient permissions.

The applied configuration is recorded on usage records as `callConfig` (`tier`, `source`, `applied`, `skipped`, `valuesCombined` when a policy in `values` mode contributed, `effortReason`: `first_round`, `remembered`, `changed` or `not_remembered` when `fixedEffortPerTask` is on). Validation errors carry `fields[]` with the path, e.g. `thresholds.highFromOutputTokens` or `policies.0.config.mode`.

### Content guardrails and PII (router fields)

A router may carry two optional security blocks, accepted by both
`POST /api/routers` and `PUT /api/routers/:id` and validated server-side.
Use `PATCH /api/routers/:id/guardrails` for partial updates (guardrails or PII only).

#### Guardrails

Guardrails evaluate each request and/or response against an ordered list of independent rules;
each enabled rule is evaluated in sequence and triggers its configured actions independently.

```json
{
  "guardrails": {
    "detectInjection": true,
    "rules": [
      {
        "type": "regex",
        "enabled": true,
        "target": "request",
        "block": true,
        "log": false,
        "config": { "patterns": ["competitor", "rival\\s+product"] }
      },
      {
        "type": "semantic",
        "enabled": true,
        "target": "both",
        "block": true,
        "log": true,
        "config": {
          "embeddingModelId": "text-embedding-3-small",
          "fallbackModelIds": ["text-embedding-3-large"],
          "examples": ["example of blocked content"],
          "threshold": 0.82
        }
      },
      {
        "type": "topic",
        "enabled": true,
        "target": "request",
        "inject": true,
        "config": {
          "modelId": "claude-haiku-4-5",
          "fallbackModelIds": ["gpt-4-mini"],
          "allowedTopics": "Customer support questions about our product only",
          "threshold": 0.5
        }
      },
      {
        "type": "topic",
        "enabled": true,
        "target": "response",
        "config": {
          "modelId": "claude-haiku-4-5",
          "fallbackModelIds": ["gpt-4-mini"],
          "allowedTopics": "Customer support questions about our product only",
          "threshold": 0.5
        }
      },
      {
        "type": "moderation",
        "enabled": true,
        "target": "request",
        "inject": false,
        "config": { 
          "modelId": "claude-haiku-4-5",
          "fallbackModelIds": ["gpt-4-mini"],
          "threshold": 0.5,
          "systemPrompt": "You are a content safety classifier for customer support conversations."
        }
      }
    ]
  }
}
```

**Rule types:**

| Type | Target | Config fields | Description |
|------|--------|---------------|-------------|
| `regex` | request / response / both | `patterns: string[]` | Block text matching any regex pattern (case-insensitive) |
| `semantic` | request / response / both | `embeddingModelId`, `fallbackModelIds?: string[]`, `examples: string[]`, `threshold?: number` (default 0.82) | Block semantically similar content using embedding cosine similarity; fallback models tried in order if primary fails |
| `topic` | request / response / both (or omitted for inject-only) | `modelId` (optional for inject-only), `fallbackModelIds?: string[]`, `allowedTopics: string`, `threshold?: number` (default 0.5) | LLM judge: block content not matching the allowed topics description; fallback judges tried in order if primary fails. When `target` is omitted and `inject: true`, injects only (no judge) |
| `moderation` | request / response / both (or omitted for inject-only) | `modelId` (optional for inject-only), `fallbackModelIds?: string[]`, `threshold?: number` (default 0.5), `systemPrompt?: string` | LLM judge: block harmful content (hate, violence, sexual, self-harm); fallback judges tried in order if primary fails. When `target` is omitted and `inject: true`, injects only (no judge) |

**Rule fields:**
- `enabled?: boolean`: default true when absent; when false, the rule is skipped
- `target?: 'request' | 'response' | 'both'`: which side(s) the judge evaluates. Required for regex/semantic. Optional for topic/moderation (omit to enable inject-only). When set, a judge model is required (`config.modelId`).
- `inject?: boolean`: (topic/moderation only) append this rule's instruction to the request system prompt. Independent of `target`. When true on a topic/moderation rule, the rule steers the model without calling the judge (soft enforcement).
- `block?: boolean`: auto-managed when `target` is set (always true for judged rules); accepted on input for backward compatibility but ignored.
- `log?: boolean`: auto-managed when `target` is set (always true for judged rules); accepted on input for backward compatibility but ignored.
- `blockMessage?: string`: the block message now comes from the judge's `reason` field. This field is still accepted on input for backward compatibility but is no longer surfaced by the dashboard or CLI.
- `useJudgeResponse?: boolean`: auto-managed (always true for judged rules); accepted on input for backward compatibility but ignored.
- `requestRounds?: 'every' | 'first'`: how often the request judge runs in a tool-call loop. `every` (default when absent) judges every round. `first` skips a tool round only when this server has already judged the same start of the conversation with the same rule, router and token and the rule passed it; in every other case it judges. It has no effect on Passthrough routers. The conditions are listed in [Tool-call rounds](../concepts/security.md#tool-call-rounds-requestrounds). The skipped rule is reported in the trace as `skipped` with reason `tool-loop-continuation`. On a skipped round the judge does not read what was added after the last user message; `detectInjection` still scans every round, and the response side of a `both` rule is unchanged. Any other value is rejected with 400.

- `requestScope?: 'user' | 'new' | 'conversation'`: which text of a request the rule reads. `new` (default when absent) reads the user text of the open turn (tool rounds do not close it), the new tool results (with no new user text or tool result, the last user message), a prefill and every system text; `user` only the user text of the open turn; `conversation` everything. It has no effect on the response side. Any other value is rejected with 400. See [Which text is checked](../concepts/security.md#which-text-is-checked).

**Guardrail fields** (beside `rules`, on routers and security profiles):
- `detectInjection?: boolean`
- `injectionScope?: 'user' | 'new' | 'conversation'`: the text prompt injection detection reads, same values and default as `requestScope`. Any other value is rejected with 400.

**Fallback models (topic/moderation/semantic only):**
- `fallbackModelIds?: string[]`: ordered list of model IDs to try if the primary model is unavailable or returns an error (other than budget/usage exceeded). Fallbacks are tried in order. If a model returns a usage or budget-exceeded error, the rule fails immediately without trying further fallbacks (fail-closed on budget).

**Judge scoring (topic/moderation with judge):**
- The judge responds with `{"reason": "<explanation>", "score": <0.00-10.00>}`. The reason is in the user's language and becomes the block message. The score (0.00-10.00) is normalized to 0-1 before threshold comparison. Topic rules trigger when normalized score < threshold (off-topic); moderation rules trigger when normalized score > threshold (harmful).

**detectInjection flag:**
- When `true`, run a built-in prompt-injection detector on every request before rule evaluation. A hit blocks and is logged. Injection detection does not support custom messages.

**Target values:** `request` evaluates the request; `response` evaluates the model output; `both` evaluates both sides; omitted (for topic/moderation) skips the judge entirely when `inject: true`.

**Streaming interaction:** When any enabled rule has `target` as `response` or `both` (judge on response), the entire response must be buffered before the block decision is made. In this case, streaming is disabled for the request, and the client receives the full response as a single chunk.

#### PII

```json
{
  "pii": {
    "policies": [
      {
        "enabled": true,
        "target": "both",
        "entities": ["EMAIL", "PHONE", "CREDIT_CARD", "SSN", "IBAN"],
        "outputBufferSize": 30
      },
      {
        "enabled": true,
        "target": "request",
        "entities": ["EMAIL", "PHONE"],
        "customPatterns": ["\\b[A-Z]{2}[0-9]{6,8}\\b"]
      }
    ]
  }
}
```

PII configuration contains a list of policies. All enabled policies are merged per-direction
at scrub time (request scrubbing merges policies with `target: request` or `target: both`;
response scrubbing merges policies with `target: response` or `target: both`).

**Policy fields:**
- `enabled?: boolean`: default true when absent; when false, this policy is skipped
- `target: 'request' | 'response' | 'both'`: which side(s) to scrub
- `mode?: 'redact' | 'reversible'`: absent = `redact`. `reversible` masks with numbered placeholders and restores them in the answer; it requires `target` `request` or `both` (`target: 'response'` is a 400 with `fields[0].path = "mode"`). See [Reversible mode](../concepts/security.md#reversible-mode)
- `entities?: PiiEntity[]`: entity types to detect (EMAIL, PHONE, CREDIT_CARD, SSN, IBAN). Defaults to all types when omitted.
- `customPatterns?: string[]`: additional regex patterns to scrub (case-insensitive)
- `outputBufferSize?: number`: (response scrubbing only) suffix buffer size in characters (10-500, default 30). Used to catch patterns spanning chunk boundaries when streaming. When multiple response policies are active, the largest value wins.

Matched values in message content are replaced with typed placeholders (`[EMAIL]`, `[PHONE_NUMBER]`, `[CREDIT_CARD]`, `[SSN]`, `[IBAN]`) before the request is forwarded to the provider and before the response is returned to the caller.

When a guardrail triggers or PII is redacted, the usage record gains
`guardrailTriggered` (the rule type) and/or `piiRedacted` (the list of redacted
entity types).

#### Guardrail judge calls and usage attribution

Security rules that call a model (semantic embedding, topic judge, moderation
judge) are tracked as separate usage records with `callType: "guardrail"`. These
records are attributed to the same router and token as the originating request
and are subject to the same budget limits - an over-budget judge call fails
the same as an over-budget completion. The records appear in
`GET /api/usage` alongside completion and routing records and are broken out in
the usage summary (see [Query Usage Records](#query-usage-records)).

#### Consumer impact

PII scrubbing modifies request content in-flight. The model receives placeholders
instead of original sensitive values and responds based on the modified message.
Disable specific entity types if your application requires the model to see the
original values.

A rule with `block: true` returns a wire-faithful HTTP 200 response when it
triggers. It does **not** return HTTP 400. See [LLM Proxy: Guardrail block wire format](./llm-proxy.md#guardrail-block--wire-format).

A rule with `log: true` (and `block` unset) forwards the request to the model with no
consumer-visible impact; the match is recorded on the usage record for audit purposes.
`block` and `log` are independent, so a rule may do both: block the request and record the match.

### Response rewrite (router field) {#rewrite-router-field}

A router of kind `router` may carry an optional `rewrite` block, accepted by `POST /api/routers` and `PUT /api/routers/:id` (omit on `PUT` to keep it, `null` clears it, an object is validated and replaces it). Setting or clearing it requires `optimizers:manage` **in addition to** `router:write`. See the [operator guide](../guides/response-rewrite.md).

```json
{ "rewrite": { "enabled": true, "backend": "llm", "modelId": "ollama/llama3", "intensity": "light", "timeoutMs": 30000, "maxInputChars": 20000, "maxOutputChars": 30000, "maxExtraCostUsd": 0.01, "streamBufferMaxChars": 20000, "streamBufferTimeoutMs": 60000 } }
```

- `enabled` (required, boolean). Off or absent: no extra call, no trace, response unchanged.
- `modelId`: required when `enabled`, must be a known model.
- `backend`: `llm`. `intensity`: `light`, `medium`, `strong`. Numbers are positive; `timeoutMs` 1000 to 300000.

An invalid block returns `400` with the standard contract: `{ "error": "validation_failed", "message": "Invalid rewrite config", "fields": [{ "path": "modelId", "message": "..." }] }`.

Trace entries in the `response` panel: `rewrite:applied` (`{ version, backend, modelId, verification: "unavailable", inputTokens, outputTokens, costUsd, latencyMs, chars }`), `rewrite:skipped` (`{ reason }`) and `rewrite:fallback` (`{ reason }`, the original was delivered). The rewrite call is a usage record with `callType: "rewrite"`.

### Compactor (router field) {#compactor-router-field}

A router of kind `router` may carry an optional `compactor` block, accepted by both `POST /api/routers` and `PUT /api/routers/:id`. On `PUT`, omit it to keep the stored one, send `null` to clear it, or send an object to validate and replace it. A saved block keeps its configuration while `enabled` is `false`: the router then runs as if it had no compactor. Setting or clearing it requires `optimizers:manage` **in addition to** `router:write`; a caller without it gets `403` on any request whose body includes the field. `GET /api/routers` returns it as stored. See [Concepts: Compactor](../concepts/compactor.md).

```json
{
  "compactor": {
    "enabled": true,
    "mode": "if-needed",
    "targetPercent": 80,
    "policies": [
      { "id": "clear-tool-results", "enabled": true, "keep": 3 },
      { "id": "condense", "enabled": true }
    ]
  }
}
```

**Fields:**
- `enabled` (required, boolean): `false` switches the compactor off and keeps the rest of the block. A request without the field gets `400` (`compactor.enabled`); it is never read as off. Since ROUT-926 a block saved before the field existed is read as `true`.
- `mode` (required): `never`, `if-needed`, `over-threshold` or `always`.
- `contextCheck` (optional): boolean, default `true`. `false` turns off the per-attempt context check.
- `targetPercent` (optional): 10 to 100, default 80.
- `allowedClasses`: removed (ROUT-866). A request that carries it gets `400` (`compactor.allowedClasses: removed: turn the policies on or off instead`). Turn the policies on or off with `policies[].enabled`.
- `summaryModelId` (optional): model id for `llm-summary`; required, and must be a known model, when that policy is enabled.
- `summaryFallbackModelIds` (optional): ordered array of up to 10 reserve model ids for `llm-summary`, tried in order when the summary model fails, times out or answers nothing (see [Compactor](../concepts/compactor.md#llm-summary)). No duplicates and no repeat of `summaryModelId` (`compactor.summaryFallbackModelIds`); while the block is enabled every id must be a known model, like `summaryModelId` (`compactor.summaryFallbackModelIds`, `unknown model`). A reserve must also be able to receive traffic (`400 model_not_selectable`, e.g. `compactor.summaryFallbackModelIds[1]`, `model disabled`) unless it already was a reserve of this router: a reserve disabled later can be kept, reordered or removed. At run time a disabled reserve is skipped.
- `policies` (required): ordered array of `{ id, enabled, keep? }`, `id` one of `clear-tool-results`, `condense`, `llm-summary`, `truncate-oldest`, no duplicates; `keep` is an integer >= 0.

An invalid shape returns `400` with `{ "error": "validation_failed", "message": "Invalid compactor config", "fields": [{ "path": "compactor.enabled", "message": "..." }] }`: the same body as the other validated fields, with the path of the bad field. An enabled block whose `summaryModelId` is not a known model returns `400` with `{ "error": "validation_failed", "fields": [{ "path": "compactor.summaryModelId", "message": "unknown model" }] }`. With `enabled: false` the summary model is not checked, so switching off always succeeds.

The `decision` routing policy accepts `config` `{ mode: "models" | "intents", model, fallbackModelIds?, minConfidence?, timeoutMs?, intents? }` (see [routing policies](../concepts/routing.md#decision)). For an enabled policy `mode` and `model` are required, and `model` and the reserves must be registered decision models, without repeats; `minConfidence` is 0..1, `timeoutMs` 500..120000. Mode `intents` needs at least one intent in `intents` (`{ "<name>": { "examples": [...], "candidate_models": [...] } }`), each with at least one example (`...intents.<name>.examples`) and one model (`...intents.<name>.candidate_models`), and every model must be a model of the router (`...candidate_models[k]`; on a routing profile, which has no router, a registered model). A disabled policy may be incomplete. A policy sent unchanged is not checked again. An invalid value returns `400` on router and routing profile routes: `{ "error": "validation_failed", "message": "Invalid decision policy config", "fields": [{ "path": "policies[0].config.model", "message": "model \"x\" is not a decision model" }] }`. Orchestrators refuse the type. Privacy diagnostics list its models with role `decision-policy`, and the models of the `decision-model` ranking with role `ranking-decision`.

The `context` routing policy in a router's or profile's `policies` accepts `config` `{ allowCompaction?: boolean, feasibilityRatio?: number > 1, compactScore?: number 0..1 }`; an invalid value returns `400` with `Invalid context policy config: <path>: <message>`.

The request trace carries `compactor:check` and `compactor:step` entries in the `request` panel (the `trace:recap` summarises them in `details.compactor`: `{ checks, skipped, outcome, modelId, tokensBefore, tokensAfter, steps, applied, savedTokens, cacheRewrite? }`, taken from the last check), and the usage record of a completion carries a `compactor` object (`modelId`, `contextWindow`, `target`, `tokensBefore`, `tokensAfter`, `outcome`, `steps`, `promptCache?`, `cacheRewrite?`), returned by `GET /api/usage` and `GET /api/usage/:id` (`report:read`). `promptCache` is `protected` (the router inhibits cache rewrites) or `rewrite` (it does not), absent on a model without [prompt cache](../concepts/compactor.md#prompt-cache); `cacheRewrite: true` says the compaction rewrote the conversation sent to a provider with prompt cache.

### Optimizers switch (router field, ROUT-923) {#optimizers-switch}

`optimizersEnabled` (boolean) switches the optimizer pipeline of a router on or off.
Only `true` runs it. Absent or `false` means off: no optimizer runs, the request is sent
unchanged, and the saved `optimizers` block and the bound optimizer profile are kept
untouched. A new router is off. `POST /api/routers` and `PUT /api/routers/:id` accept
it (a non-boolean is `400` `validation_failed` with `fields`), and every router response
states it explicitly (`true` or `false`, never absent). `PUT` without the field keeps the
stored value. Changing it requires `optimizers:manage` **in addition to** `router:write`
(`403` otherwise). `POST /api/optimizers/preview` on an off router without `steps` runs no
step and reports `pipeline.kind` `"disabled"`; explicit `steps` are previewed as given.

Routers that ran optimizers before this switch existed were switched on once at startup
(migration `optimizers-enabled-rout-923`, `routers.json` backed up). Routers created or
edited after that start off. A client that configures `optimizers` must also send
`optimizersEnabled: true`: configuring is not enough.

### Security switch (router field, ROUT-924) {#security-switch}

`securityEnabled` (boolean) switches the guardrails and PII policies of a router on or off.
Only `true` runs them. Absent or `false` means off: no guardrail and no PII policy runs on
the router, on any lane (the unauthenticated `/passthrough/:slug/*` lane included), and the
saved `guardrails` and `pii` blocks and the bound security profile are kept untouched. A new
router is off. `POST /api/routers` and `PUT /api/routers/:id` accept it (a non-boolean is `400`
`validation_failed` with `fields`), and every router response states it explicitly. `PUT`
without the field keeps the stored value. Changing it requires `router:write` only.

Turning the switch off from on needs `confirmDisableSecurity: true` in the same request.
Without it the request is refused with `422` `security_disable_unconfirmed`, `fields`
pointing at `securityEnabled`, and nothing is written. Turning it on, or turning it off when
it is already off, needs no confirmation. `confirmDisableSecurity` is not stored.

Each change of the value is audited once: `security:disable` or `security:enable` with the router
id. `POST /api/security/preview` on an off router without `security` in the body reports
`pipeline.kind` `"disabled"` and no rules or policies; with a `security` choice it previews
that choice as it would run with the switch on. Every preview also reports `active`:
`{ "rules": n, "piiPolicies": m }`, the enabled rules (injection detection counts as one) and
the enabled PII policies that would act on a request.

The privacy requirements (`privacyRequirements`) do not depend on this switch: they stay in force.

Routers that had guardrails or PII running before this switch existed were switched on once at
startup (migration `security-enabled-rout-924`, `routers.json` backed up). Routers created or
edited after that start off. A client that configures `guardrails` or `pii` must also send
`securityEnabled: true`: configuring is not enough.

`forwardUnreadableRequests` (boolean, routers of kind `router` and `passthrough`) lets a router with
Security on forward part of what it cannot read, unchecked: see
[what it authorises](../concepts/security.md#forwarding-what-cannot-be-read). Absent or `false` means such
requests are refused. It does not change `/passthrough/<slug>`. `POST /api/routers` and `PUT /api/routers/:id` accept it (a non-boolean is `400`
`validation_failed` with `fields`; `true` on an orchestrator is `400` `validation_failed`), every router
response states it explicitly and `PUT` without the field keeps the stored value. It requires
`router:write`; the change is in the audit log with the value before and after.

### Optimizers (router field) {#optimizers-router-field}

A router may carry an optional `optimizers` block, accepted by both
`POST /api/routers` and `PUT /api/routers/:id`. On `PUT`, the field
follows the same undefined/null/object convention as `guardrails` and `pii`:
omit it to leave the pipeline unchanged, send `null` to clear it, or send an
object to validate and replace it. Setting or clearing it requires
`optimizers:manage` **in addition to** `router:write`. A caller with
`router:write` but not `optimizers:manage` gets `403` on any request whose
body includes a non-`undefined` `optimizers` field, even if every other
field is otherwise valid.

```json
{
  "optimizers": {
    "steps": [
      { "id": "session-dedup", "enabled": true },
      { "id": "ccr", "enabled": true },
      { "id": "caveman", "enabled": true },
      { "id": "relevance", "enabled": true, "threshold": 0.3 },
      { "id": "llmlingua-2", "enabled": true, "model": "xlm-roberta-large-int8" }
    ]
  }
}
```

**Fields:**
- `steps`: array of optimizer steps. Array order is execution order, steps
  run top to bottom in the `request.preprocess` pipeline phase (required,
  may be empty)
- Each step: `id` (one of `session-dedup`, `ccr`, `rtk`, `headroom`,
  `json-table`, `relevance`, `caveman`, `llmlingua-2`; each id may appear at
  most once, and a duplicate id is rejected), `enabled: boolean`,
  `threshold?: number` (optional; a positive number, capped at `1` for
  `relevance` and `llmlingua-2`, unbounded for `ccr`, `headroom` and
  `json-table`; unused for `session-dedup`, `rtk` and `caveman`)
- `model?: string`: **`llmlingua-2` only**, the key of the checkpoint that
  step runs on, from [LLMLingua-2
  Checkpoints](#llmlingua-2-checkpoints). Unset means the host's default
  checkpoint. Set on any other id it is rejected with `400`

See [Concepts: Optimizers](../concepts/optimizers.md) for what each id does
and its class. See [Concepts: Optimizers, Threshold
Range](../concepts/optimizers.md#threshold-range) for what each id's
threshold means (`ccr`: turn count, default 3; `headroom`: reserved token
budget, default 1024; `json-table`: minimum rows, default 5; `relevance` and
`llmlingua-2`: a `0`–`1` ratio, default 0.1 and 0.5; the rest unused). Leave
threshold unset to use the built-in default.

**Errors**: `400` invalid `optimizers` config (bad shape, out-of-range
threshold, duplicate step id, unknown checkpoint key, or `model` on a step
that runs on none) · `403` insufficient permissions (`optimizers:manage`
required to set/clear)

### Delete router

```
DELETE /api/routers/:id
```

---

## Router tokens

### List tokens

```
GET /api/routers/:id/tokens
```

`lastUsedAt` is refreshed at most once a minute per token. Recording it changes only that token, under the same file lock as every save, so a request that uses the token never undoes a router save made at the same time; it does not change the router or token [revision](#revisions).

### Create token

```
POST /api/routers/:id/tokens
```

**Auth**: `router:write` or `token:write` (admin and operator; a viewer gets `403`).

```json
{
  "labels": ["prod"],
  "scopes": ["batch", "internal"],
  "tags": {
    "environment": "prod",
    "team": "backend"
  },
  "expiresAt": "2027-06-30T00:00:00Z"
}
```

**Fields** (all optional; an empty body is valid):
- `token` - the token value, typed instead of generated. See [Manual token value](#manual-token-value). Absent: Routerly generates one, as always.
- `labels`: array of free-text labels shown next to the token in the dashboard
- `scopes`: free-form scopes stored with the token. Routerly does
  not interpret them; they are yours for bookkeeping. The MCP server is
  authenticated by [personal MCP tokens](#personal-mcp-surface), not by these
  scopes
- `tags` - arbitrary key-value metadata attached to the token. Tags are included in every usage record created with this token.
- `expiresAt` - ISO date-time in the future; after it the token answers `401 token_expired`.
- `userId` - the [user of the token](#token-user); absent or `null` = not assigned.

Per-token model restrictions and spending limits are set afterwards with [Update token](#update-token).

**Response `200`:** `{ "token": "<value>", "tokenInfo": { id, tokenSnippet, createdAt, labels?, scopes?, tags?, expiresAt?, userId?, revision } }`. **The token value is in plain text here and nowhere else**, typed or generated: no list, audit entry, log or change history carries it. The audit entry `token:create` records `routerId`, `source` (`manual` or `generated`) and, when assigned, `userId`.

**Errors** (`{ error, message, fields }`): `400 validation_failed` (a field of the wrong type, `fields[].path` names it) · `400` one of the [manual value codes](#manual-token-value) · `409 token_taken` · `404` router not found · `404 user_not_found` · `403` insufficient permissions.

### Manual token value

`POST /api/routers/:id/tokens` and `POST /api/experiments/:id/tokens` accept an optional `token`. Spaces around it are removed; then the value must meet every rule below, checked in this order. The first rule it breaks answers `400` with its code, a fixed `message` and `fields: [{ "path": "token", "message": ... }]`; the value itself is never repeated in an answer.

| Code | Rule |
|---|---|
| `token_invalid_chars` | Only `A-Z`, `a-z`, `0-9`, `_` and `-`. |
| `token_prefix_required` | Starts with `sk-rt-` (case-sensitive). |
| `token_prefix_reserved` | Does not start with a prefix of another credential: `sk-rt-mcp-`, `sk-rt-api-` (personal tokens), `sk-rt-mcpgw-` (MCP gateway secrets), `sk-rt-int-` (internal keys). The prefix decides how a bearer is authenticated. |
| `token_too_long` | At most 128 characters in total. |
| `token_too_short` | At least 32 characters after `sk-rt-`. |
| `token_weak` | After `sk-rt-`: at least 10 different characters, no run of 6 or more equal or consecutive characters (`aaaaaa`, `abcdef`, `654321`), and an estimated Shannon entropy (bits per character x length) of at least 96 bits. |

A valid value must also be unused: if any router or experiment token already holds it, the answer is `409 token_taken`, which does not say who holds it. A revoked (deleted) token frees its value. Uniqueness is checked against every stored token in constant time (SHA-256 of both values compared with `timingSafeEqual`, no early exit), and two creations of the same value at the same moment, on routers or experiments, are serialized: one gets `200`, the other `409`. Token authentication on `/v1/*` compares in constant time the same way.

Without `token`, the value is generated (`sk-rt-` + 64 hex characters) and always meets these rules. The rules live in `@routerly/shared` (`routerTokenIssue`), so the CLI and the dashboard can check a value before sending it.

Only `POST /api/routers/:id/tokens`, `POST /api/experiments/:id/tokens` and the configuration import set a token value. Creating a router or an experiment always generates its first token, and a `token` or `tokens` field in the body of `POST /api/routers`, `PUT /api/routers/:id`, `PUT /api/routers/:id/tokens/:tokenId`, `POST /api/experiments` or `PATCH /api/experiments/:id` is ignored.

`routers.json` and `experiments.json` edited by hand skip these checks. At startup the service logs one warning line for each value held by more than one router or experiment token and for each value starting with a reserved prefix, naming the router or experiment and the token id, never the value; it does not refuse to start nor change the files. If a request token matches two or more stored tokens, routers and experiments together, it authenticates as the first one (a router before an experiment), as before, and the service logs it once with every holder. Revoke the duplicates and create new tokens.

### Update token

```
PUT /api/routers/:id/tokens/:tokenId
```

```json
{
  "scopes": ["batch"],
  "tags": {
    "environment": "staging"
  }
}
```

**Fields:**
- `labels`: replace the token's labels (optional)
- `scopes`: replace the token's access scopes (optional)
- `tags` - replace the token's tags. Pass an empty object `{}` to clear all tags (optional).
- `userId` - assign the [user of the token](#token-user); `null` removes it (optional).

Any field omitted from the request body is left unchanged (partial update). The audit entry `token:update` records `routerId`, `tokenId` and, when sent, `userId`.

**Auth**: `router:write` or `token:write` (admin and operator; a viewer gets `403`).

**Errors**: `400 validation_failed` · `404` router or token not found · `404 user_not_found` · `409` stale [revision](#revisions) · `403` insufficient permissions.

### Token user

A router or experiment token can be assigned to one account of this installation (local or single sign-on): `userId` is the account's id (not its email). It is returned wherever the token is read, and every call made with the token writes it on the [usage record](#usage). A token without a user has no `userId`, and neither have its records; calls made before the assignment are not changed. An unknown id answers `404 { "error": "user_not_found", "message": "User not found", "fields": [{ "path": "userId", "message": "unknown user" }] }` and nothing is written. Deleting the account leaves tokens and records as they are; set `userId` to `null` to remove the assignment. The user is not part of a configuration export.

### Delete token

```
DELETE /api/routers/:id/tokens/:tokenId
```

---

## Router members

### List members

```
GET /api/routers/:id/members
```

### Add member

```
POST /api/routers/:id/members
```

```json
{ "userId": "user-uuid", "role": "viewer" }
```

The stored member gets `origin: "assigned"`; `GET /api/routers/:id/members` data and `routerly router member list` show it.

### Update member role

```
PUT /api/routers/:id/members/:userId
```

```json
{ "role": "editor" }
```

### Remove member

```
DELETE /api/routers/:id/members/:userId
```

---

## Users

Passwords and two-factor authentication are managed from a signed-in session.
With an API token, `POST /api/users`, `POST /api/users/:id/2fa/reset` and
`PUT /api/users/:id` with `newPassword` (or with `email` on the token owner's own
account) answer `403 token_forbidden_for_api_token`. Role and router changes, and
the email of another account, follow the usual permissions (`user:write`).

### List users

```
GET /api/users
```

### Create user

```
POST /api/users
```

```json
{ "email": "user@example.com", "password": "password", "roleId": "operator" }
```

### Get user

```
GET /api/users/:id
```

### Update user

```
PUT /api/users/:id
```

### Delete user

```
DELETE /api/users/:id
```

---

## Roles

### List roles

```
GET /api/roles
```

### Create role

```
POST /api/roles
```

```json
{
  "name": "billing_reviewer",
  "permissions": ["router:read", "report:read"]
}
```

### Update role

```
PUT /api/roles/:name
```

### Delete role

```
DELETE /api/roles/:name
```

---

## Usage {#usage}

### Query usage records

```
GET /api/usage
```

Query parameters:

| Parameter | Type | Description |
|-----------|------|-------------|
| `from` | ISO date or date-time | Start of range. A date-time without a zone (`2026-12-01T10:00:00`) is UTC; a bare date starts that day in the server's time zone |
| `to` | ISO date or date-time | End of range, same rules; a bare date ends that day |
| `router` | string | Filter by router slug |
| `routerIds` | string | Comma-separated router IDs to filter by |
| `model` | string | Filter by model ID |
| `modelIds` | string | Comma-separated model IDs to filter by |
| `tokenIds` | string | Comma-separated router token IDs to filter by. Matches the token the call authenticated with, so a router's traffic can be narrowed to one client. Records written before 0.4.0 carry no `tokenId` and are excluded whenever this filter is set |
| `experimentIds` | string | Comma-separated [experiment](../concepts/experiments.md) IDs: only the calls made with the token of these experiments, totals included. A call matches when it carries one of these `experimentId`s or came in on a token of one of these experiments (records written before experiment attribution whose variant could not be recovered carry the token only). Calls outside any experiment are excluded whenever this filter is set. A deleted experiment no longer has tokens, so only its attributed calls match. Requests still in flight carry no experiment, so `inFlight` is empty under this filter |
| `callType` | string | Who made the call: `completion` (the client), `routing`, `guardrail`, `judge`, or `compaction`. `completion` also matches legacy records with no `callType` field |
| `requestType` | string | What was asked for, from the endpoint the client hit: `chat`, `completion`, `embedding`, `rerank`, `image`, `audio`. `chat` also matches records written before 0.4.0, which had no `requestType` field |
| `auxiliary` | string | [Accessory requests](../concepts/routing.md#accessory-requests): `all` (default), `only` (every accessory kind), `exclude` (work only), `classifier`, `title`, `summary`, `other`. Any other value answers `400` `{ error: "validation_failed", message, fields: [{ path: "auxiliary", message }] }` |
| `outcome` | string | `success`, `error`, `budget_exceeded`, `timeout`, `blocked`. `error` matches records that are neither `success` nor `blocked` |
| `status` | string | HTTP status of the failed attempt: a comma-separated list of statuses (`429,503`) and/or `unknown` (a failed call whose record has no status). Success records never match. A value that is neither a status 100-599 nor `unknown` answers `400` `{ error: "validation_failed", message, fields: [{ path: "status", message }] }`. `GET /api/timeline` takes the same parameter |
| `limit` | number | Max records to return (default: 100) |
| `offset` | number | Pagination offset |
| `savings` | string | `1` adds the [savings block](#savings-block) to the response. Off by default: the computation is only paid for by the callers that show it |
| `series` | string | `1` adds the [savings series](#savings-series) to the response. Same cost as `savings`, and equally off by default |
| `cacheSwitch` | string | `true` keeps only the calls that moved their conversation to another model while its prompt cache was warm (see [Model changes](#model-changes)). `summary.cacheSwitch` always counts the window, or the filtered set when the filter is on |
| `cacheQuota` | string | `1` adds the [cache and quota block](#cache-and-quota-block) to the response. Off by default; any other value is ignored |

**HTTP status of a failed call.** A usage record of a failed attempt carries `errorStatus`: the status the provider answered, or the one Routerly answered when it refused the request itself (`503` when no model of the router is available, `429` when a limit blocked it). It is absent, and shown as *unknown*, when the error carries no status (a dropped connection, a stream error event without one) and on every record written before 0.6.2: it is never deduced from the error text. On a stream, the status of the header (`200`) is not the failure: only the status the error itself carries is stored. Every `byModel` entry has `errorsByStatus`, the model's `errors` split by status (`{ "429": 2, "unknown": 1 }`, the values add up to `errors`). Requests refused before an attempt (no valid token, unknown router, malformed body) write no usage record and are not counted. Reading needs `report:read`, which admin, operator and viewer hold; a role without it gets `403`.

`callType` and `requestType` are two different questions about the same record. A semantic-intent embedding fired by the router is `callType: "routing"`, `requestType: "embedding"`; a plain chat request from a client is `callType: "completion"`, `requestType: "chat"`. A call sent to a passthrough router's model by an exception rule carries `routedBy: "exception"`; the field is absent on every other record, and the trace has a `router:exception` entry with `rule`, `match`, `requestedModel` and `targetModelId`. Calls the gateway forwards through the pass-through proxy (embeddings, images, audio) are recorded with their `requestType` and zero tokens, since their body is streamed to the client rather than parsed.

A user scoped to specific routers (by `routerIds`; router membership does not scope) only gets records of those routers from `/api/usage`, `/api/sessions` (`sessions[]`: `sessionId`, `routerId`, `firstSeen`, `lastSeen`, `requests`, `totalCost`, `totalTokens`, `unpricedCalls`, `unknownTokenCalls`, `unknownCostCalls`, `subscriptionCalls`, `subscriptionOnly`) and `/api/leaderboard`, only those routers from `GET /api/routers`, and `403` on `/api/routers/:id/...` for any other router. Users without a router scope are not restricted.

All filters are applied server-side. `routerIds`, `modelIds`, `tokenIds` and `experimentIds` accept comma-separated values for multi-value filtering; they combine with (AND) the single-value `router` and `model` parameters when both are provided, narrowing the result to records that match every active filter.

**Response summary object:**

```json
{
  "summary": {
    "totalCost": 0.1234,
    "totalCalls": 200,
    "successCalls": 188,
    "blockedCalls": 3,
    "errorCalls": 9,
    "completionCalls": 180,
    "routingCalls": 8,
    "guardrailCalls": 12,
    "completionCost": 0.1200,
    "routingCost": 0.0011,
    "guardrailCost": 0.0023,
    "latencyMedianMs": 780,
    "latencyP95Ms": 2450,
    "ttftMedianMs": 210,
    "ttftP95Ms": 900,
    "ttftSamples": 176,
    "cachedInputTokens": 90000,
    "cacheCreationInputTokens": 12000,
    "uncachedInputTokens": 40000,
    "unknownCacheCalls": 24,
    "unknownCostCalls": 5,
    "completionUnknownCostCalls": 4,
    "routingUnknownCostCalls": 0,
    "guardrailUnknownCostCalls": 1
  },
  "byModel": {
    "openai/gpt-5-mini": {
      "calls": 120,
      "cost": 0.08,
      "unpricedCalls": 3,
      "unknownCostCalls": 3,
      "success": 115,
      "avgLatencyMs": 820,
      "p95LatencyMs": 1540
    }
  },
  "byCallType": { "completion": 180, "routing": 8, "guardrail": 12 },
  "byRequestType": { "chat": 176, "embedding": 24 },
  "byAuxiliary": { "classifier": 31, "title": 4 },
  "timeline": [["2026-12-01", 0.04], ["2026-12-02", null]],
  "records": [],
  "pagination": {}
}
```

The `summary` object breaks down calls and cost by sub-activity type:

| Field | Description |
|-------|-------------|
| `completionCalls` / `completionCost` | Main model inference calls |
| `routingCalls` / `routingCost` | Model calls Routerly makes to decide routing (routing policies, ranking and call configuration), with their cost. Not the client requests that went through a router: those are `completionCalls` |
| `guardrailCalls` / `guardrailCost` | Model calls made by security rules (semantic embedding, topic judge, moderation judge) |
| `blockedCalls` | Requests blocked by a guardrail rule before reaching any model |
| `errorCalls` | Failed calls -- does **not** include blocked calls |
| `latencyMedianMs` / `latencyP95Ms` | Response time distribution over successful client calls. Routing and guardrail calls are excluded: they are gateway overhead, not client-visible time |
| `ttftMedianMs` / `ttftP95Ms` | Time-to-first-token distribution over the same calls, streamed ones only. A record written before 0.6.2 stored its whole latency as `ttftMs` on a non-streamed answer: such a record (`ttftMs >= latencyMs`) is left out |
| `ttftSamples` | Calls backing the TTFT figures. `ttftMs` is optional on the record, so this can be lower than `successCalls` |
| `answerTtftMedianMs` / `answerTtftP95Ms` / `answerTtftSamples` | The same distribution for the time to the first chunk of the **answer** (`answerTtftMs`, see [Latency and speed of a call](#call-latency-speed)), over the calls that measured it only: a record written before 0.6.2, a call that was not streamed and a call that sent no answer are left out, never counted as 0 |

`totalCost` and the `*Cost` fields cover successful calls and are `null` when the window has successful calls but none of them has a known price (an unpriced model, passthrough traffic). A client must show that as unknown, never as `0`. Known costs are summed and unknown ones skipped, so a window that mixes the two returns the known part, and `unpricedCalls` counts the successful calls it left out. `GET /api/timeline` `totals.cost` and `totals.unpricedCalls` follow the same rule.

The same rule applies to `byModel[].cost`, to each `timeline` bucket, to `totalCost` of `GET /api/sessions` and to `totalCost` and `trend[].cost` of `GET /api/leaderboard`: failed and blocked calls are never part of a cost, `null` means there are successful calls and none has a known cost, `0` means no successful call, a price of 0 or only subscription calls. `unknownCostCalls` counts the successful calls left out, whatever the cause; `unpricedCalls` those without a price; `unknownTokenCalls` those without a token count. `summary` carries `unknownCostCalls` and one count per call type (`completionUnknownCostCalls`, `routingUnknownCostCalls`, `guardrailUnknownCostCalls`). A `timeline` entry is `[key, cost]`: the cost is `null` for a bucket with successful calls and no known cost, and the bucket is absent when it has no successful call.

**Calls included in a subscription (ROUT-1338).** A successful call of a [subscription model](../concepts/models.md) (`billing: "subscription"` on the record, read by the rule described under [Get a single usage record](#get-a-single-usage-record); `usage.ndjson` is never rewritten) has no price to know: its cost is a known `0`, it is never in `unpricedCalls`, and a window made only of such calls has `totalCost: 0`, not `null`. A call with no price at all stays in `unpricedCalls`. `summary` adds `subscriptionCalls` (successful calls included in a subscription) and `subscriptionOnly` (`true` when there are successful calls and all are included in a subscription; `false` on an empty window, never `true` by vacuity), and the same pair per call type next to the three costs: `routingSubscriptionCalls` and `routingSubscriptionOnly`, `guardrailSubscriptionCalls` and `guardrailSubscriptionOnly`, `completionSubscriptionCalls` and `completionSubscriptionOnly`. Every `byModel` entry carries `subscriptionCalls` and `subscriptionOnly`. A failed or blocked call is never a subscription call and its cost stays unknown. A free model priced at 0 (`ollama`, a custom model) and an OAuth model that has a price (even only a tier) are not subscription calls: their totals are what they were. The same two fields are on `GET /api/usage/aggregate` (`totals` and rows), `GET /api/timeline` (`totals`, each group, `summary`; each usage event carries `billing: "subscription"` when it is one), `GET /api/sessions` (per session), `GET /api/leaderboard` (per model) and `GET /api/experiments/:id/metrics`. They change no stored cost, limit, budget, routing order or counter: only what is said about the calls. Reading needs the permission each route already needs.

Calls whose provider reports no token counts (web providers: `anthropic-web`, `openai-web`) carry `tokensUnknown: true` on the record, with the two token fields at 0 only as a placeholder. `summary.unknownTokenCalls` and `byModel.<id>.unknownTokenCalls` count them; `byModel` token sums cover the other calls only. A client must show a model whose `unknownTokenCalls` equals `calls` as unknown (n/a), never as `0`, and say how many calls a partial sum leaves out (ROUT-663).

**Prompt cache.** `summary` and every `byModel` entry carry:

| Field | Description |
|-------|-------------|
| `cachedInputTokens` | Input tokens read from the provider cache. `null` when no call reported reads |
| `cacheCreationInputTokens` | Input tokens written to the cache. `null` when no call reported writes |
| `uncachedInputTokens` | Input minus reads and writes, over the calls that reported cache data. `null` when none did |
| `unknownCacheCalls` | Answered calls with no cache data: the three sums leave them out. Failed or blocked calls that sent no tokens are not counted |

A client must show `null` as unknown, never as `0`. On a record, `cachedInputTokens` and `cacheCreationInputTokens` are present only when the provider reported them (`0` included), and `uncachedInputTokens` is added when at least one of them is. Records written earlier are returned unchanged. Which providers report what: [Prompt-cache accounting](../concepts/providers.md#cache-accounting).

Records of client calls also carry `taskId`: a 16-character hash of the router, the caller token and the conversation up to the last user message with new input. All rounds of one tool loop share it and a new user message changes it. No text is stored. Two conversations of the same caller with exactly the same history up to that message share the value. It is absent on internal calls, on requests without a message history and on records written earlier.

`byCallType` and `byRequestType` count the records of each kind in the window. Both are counted **before** the `callType` and `requestType` filters are applied, so they stay stable while a type filter is active: a client can build its filter controls from them and still show every value available. The other filters (period, router, model, outcome, tags) do narrow them. `byAuxiliary` counts the records of each accessory kind the same way, before the `auxiliary` filter; kinds with no record are absent, and an empty object means the window holds work only. A record of an accessory request (the client call and the model calls Routerly made for it) carries `auxiliary`: `classifier`, `title`, `summary` or `other`. The field is absent on work, including every record written before it existed. Records written before these fields existed are counted as `completion` and `chat`.

Each `byModel` entry includes:

| Field | Description |
|-------|-------------|
| `calls` | Total requests for this model in the period |
| `inputTokens` / `outputTokens` | Token totals; `inputTokens` includes the prompt cache reads and writes |
| `cachedInputTokens` / `cacheCreationInputTokens` | The part of `inputTokens` read from, and written to, the provider's prompt cache |
| `cost` | Total cost in USD; `null` when none of the model's calls has a known price (a successful call included in a subscription counts as a known 0) |
| `subscriptionCalls` / `subscriptionOnly` | Successful calls of the model included in a subscription, and whether all of its successful calls are |
| `success` | Number of successful calls |
| `avgLatencyMs` | Mean response time in milliseconds |
| `p95LatencyMs` | 95th-percentile response time in milliseconds |

Deleting a model never deletes its usage records: its calls and costs stay in `byModel` under the original model id for as long as the records are kept (see `usageRetention`). `deletedModelIds` lists the model ids that have records in the window (before the `modelIds` filter) but no longer exist in the configuration (only records priced against a model count, so passthrough client model names and records written before price snapshots are not listed), so a client can mark them and keep them in its filters. A model recreated with the same id is counted in the same `byModel` entry as before, and drops out of `deletedModelIds`.

Deleting an experiment never deletes its calls either: `deletedExperimentIds` lists the experiment ids that have records in the window (before the `experimentIds` filter) but no longer exist in the configuration, so a client can keep offering them in its experiment filter.

Every record in the `records` array carries `tokenId`, the router token the call authenticated with, taken from the bearer token that was presented and never from the payload. Records written before 0.4.0 have no such field. Internal calls that no client token stands behind, such as an experiment rotation firing on its own, are recorded without one.

A record carries `userId` when the token of the call was assigned to a [user](#token-user) at call time; otherwise the field is absent.

Guardrail judge call records appear in the `records` array with `callType: "guardrail"`. Blocked request records appear with `outcome: "blocked"` and `callType: "guardrail"`. The `errorCalls` counter excludes blocked requests -- a block is a normal guardrail outcome, not a model error.

The `outcome` filter on `GET /api/usage` accepts `blocked` in addition to `success`, `error`, and `budget_exceeded`.

### Savings block

Add `savings=1` to `GET /api/usage` to get a `savings` object alongside the rest of the response. It answers two questions over the same filtered records: what the routed traffic actually cost and took, and what it would have cost and taken had every client call gone to one fixed model instead.

```json
{
  "savings": {
    "comparedCalls": 180,
    "comparedCost": 0.12,
    "comparedLatencyMs": 148000,
    "comparedInputTokens": 420000,
    "comparedOutputTokens": 96000,
    "cache": { "inputTokens": 180000, "cost": 0.0162 },
    "baselines": [
      {
        "modelId": "openai/gpt-5-mini",
        "cost": 0.14,
        "costDelta": 0.02,
        "costDeltaPercent": 14.28,
        "latencyMs": 132000,
        "latencyDeltaMs": -16000,
        "latencySamples": 120,
        "tokensEstimated": 541800,
        "tokenDelta": 25800
      }
    ],
    "optimizers": [
      { "id": "ccr", "calls": 84, "tokensSaved": 51200, "costSaved": 0.0128, "rolledBack": 0 },
      { "id": "caveman", "calls": 12, "tokensSaved": 940, "costSaved": 0.0002, "rolledBack": 3 }
    ]
  }
}
```

| Field | Description |
|-------|-------------|
| `comparedCalls` | Client calls the counterfactual covers: successful, carrying tokens, priced against a known model |
| `comparedCost` | What those calls actually cost, in USD |
| `comparedLatencyMs` | What those calls actually took, in milliseconds, summed |
| `comparedInputTokens` / `comparedOutputTokens` | Token totals of the compared calls |
| `cache.inputTokens` | Input tokens served from prompt cache instead of being charged at full input price |
| `cache.cost` | USD those cached tokens saved against the same model's full input price |
| `baselines` | One counterfactual per baseline model, cheapest first |
| `optimizers` | One entry per optimizer that changed at least one compared call, most tokens saved first |
| `compactor` | What the [compactor](../concepts/compactor.md) did, apart from `optimizers`: `{ calls, tokensSaved, summaryCostUsd, cacheRewrites }`. Always present (zeros when it did nothing) |

Each optimizer entry:

| Field | Description |
|-------|-------------|
| `id` | The optimizer id |
| `calls` | Compared calls where it ran and changed the prompt |
| `tokensSaved` | Prompt tokens it removed, summed over those calls |
| `costSaved` | USD those tokens would have cost at the serving model's input price |
| `rolledBack` | Calls where its output was rejected by the safety gate and discarded |

Unlike the baselines, these are measured, not counterfactual: the service
records each optimizer's own before/after token estimate on the usage record
as the request is served. The array is empty when no record in the window
carries optimizer stats, which is the case for every record written before
0.4.0.

Compactor block:

| Field | Description |
|-------|-------------|
| `calls` | Compared calls whose `compactor.outcome` is `compacted` or `target-missed` |
| `tokensSaved` | Sum over those calls of `tokensBefore - tokensAfter` (never negative), the compactor's own estimate |
| `summaryCostUsd` | USD paid for the successful `callType: "compaction"` records in the window (the summary model calls). A cached summary writes no record and costs 0 |
| `cacheRewrites` | Compared calls whose compaction rewrote the conversation sent to a provider with prompt cache (`compactor.cacheRewrite`), whatever the outcome |

`compaction` records are Routerly overhead like routing and guardrail calls: they are not part of the compared calls. Their cost is summed over every record in the window, whatever the other filters leave out of the comparison.

Each baseline entry:

| Field | Description |
|-------|-------------|
| `modelId` | The baseline model |
| `cost` | The compared calls repriced at this model's rates, in USD |
| `costDelta` | `cost - comparedCost`: money saved against this baseline. Negative means routing cost more |
| `costDeltaPercent` | `costDelta` as a percentage of the baseline cost |
| `latencyMs` | Estimated total time, from this model's own median milliseconds per output token over the same window. Absent when the model produced no output token in the window |
| `latencyDeltaMs` | `latencyMs - comparedLatencyMs`: time saved against this baseline. Negative means routing was slower. Absent together with `latencyMs` |
| `latencySamples` | Calls of this model in the window backing the time estimate. `0` means there is no estimate, only the cost figure |
| `tokensEstimated` | Input plus output tokens the same conversations are estimated to take on this model, from the ratio between its tokenizer family and the family of the model that served each call |
| `tokenDelta` | `tokensEstimated - (comparedInputTokens + comparedOutputTokens)`: tokens saved against this baseline. Positive means routing moved fewer |

Baselines depend on the scope of the query. A query scoped with `routerId` counterfactuals exactly that router's enabled target models. An unscoped query counterfactuals the paid models **in play** in the window: every enabled target model of the routers that produced a record in it, plus every model that served a client call in it. Free models are excluded because they make the cost comparison meaningless, and embedding models are excluded because they cannot answer a completion call. A model that only served routing or guardrail calls is not in play either. This is the set the dashboard [Overview](../dashboard/overview.md#what-routing-saved) compares against.

:::note The token counterfactual is a ratio, not a re-tokenization
`tokensEstimated` is derived from a fixed ratio per tokenizer family (o200k, cl100k, Claude, Llama). Routerly does not retain prompts, so nothing is re-tokenized. Every surface that shows this figure declares it as an estimate.
:::

Routing and guardrail calls are excluded from the comparison: they are the gateway's own overhead, not the client's workload, and the `summary` object already reports them. Pass-through records carry no tokens and are excluded for the same reason.

:::note Repricing is an estimate, not a replay
The cost figure is exact arithmetic on the observed token counts, but a different model tokenizes the same text slightly differently and may answer at a different length. Read a baseline as "the same conversation, priced elsewhere". Measuring the real difference needs a live comparison on production traffic.
:::

The same block is rendered by [`routerly report savings`](../cli/commands.md#routerly-report-savings) and by the router's [Dashboard tab](../dashboard/routers.md#dashboard-tab).

### Model changes

Every response carries `summary.cacheSwitch` (ROUT-1108): the prompt-cache cost of model changes over the records it counts. Records that switched carry `cacheSwitch` too, and `GET /api/timeline` takes the same `cacheSwitch=true` filter and marks each event.

```json
{
  "summary": {
    "cacheSwitch": {
      "uncachedInputTokens": 1500,
      "switches": 2,
      "rewrittenTokens": 300,
      "unknownTokenSwitches": 1,
      "cost": 0.0004,
      "unpricedSwitches": 0
    }
  }
}
```

- `uncachedInputTokens`: input minus cache reads and writes over the answered calls that reported cache data, the same definition as the `cache` block; `null` when none did.
- `switches`: calls that moved their conversation to another model.
- `rewrittenTokens`: tokens those calls wrote again into cache, over the switches whose counts are known; `unknownTokenSwitches` counts the others.
- `cost`: USD of the switches whose cost is known, `null` when none is. `unpricedSwitches` counts those with tokens known but no price.

A record's `cacheSwitch` has `fromModel`, `contextTokens` (the context the previous model had cached), `rewrittenTokens` and `cost` (both `null` when unknown), and `reason: "model_change"`. With the `inertia` policy in [mode `always`](../concepts/routing.md#inertia-mode-always) it also carries `pinReleased` when another model answered instead of the one held for the conversation: `limit`, `privacy`, `resilience`, `excluded_by_policy`, `model_unavailable`, `client_model` or `demoted` (the router released the hold), or `upstream_failed` (the held model was tried and failed). It is in the list, the detail of a call (`GET /api/usage/:id`) and the timeline. `GET /api/usage?series=1` adds `cacheSwitchSeries`: the same summary per bucket. The permission is `report:read`, as for the rest of the usage endpoint.

### Routing memory

A routing call of an `llm` policy with `memory` on (ROUT-1301) carries `routingMemory` on its record, in the list and detail of `GET /api/usage`, on its `GET /api/timeline` event and in the `routing.calls` of the call `summary`: `{ "turn": 3, "loggedTurns": 2, "state": "continued" }`. `turn` is the number of the turn in the conversation; `loggedTurns` the register entries sent with the call (the entries left after a compaction); `state` is `new`, `continued`, `compacted` or `no_identity` (no conversation to remember by: `turn` and `loggedTurns` are `0`, nothing was read or written). The field is absent with `memory` off, on accessory requests and on records written before 0.6.2, and a missing value is never `0`. The tokens read from and written to the prompt cache are the record's own `cachedInputTokens` and `cacheCreationInputTokens`; no figure is recalculated. The permission is `report:read` (admin, operator and viewer have it); a role or token without it gets `403` on the list, the detail and the timeline. See [Routing memory](../concepts/routing.md#llm).

### Cache and quota block

Add `cacheQuota=1` to `GET /api/usage` to get a `cacheQuota` object (ROUT-1259): how well the prompt cache works and how many quota tokens the traffic used, over the same filtered records, as a total, per router and per model. The permission is `report:read` (admin, operator, viewer, and API tokens that hold it).

```json
"cacheQuota": {
  "total": {
    "hitRate": 0.3, "callsWithoutCacheData": 1,
    "requests": 2, "requestsWithoutTrace": 1, "cacheWriteTokensPerMessage": 400, "requestsWithCacheWrites": 1,
    "tasks": 2, "callsWithoutTask": 0, "modelSwitchesPerTask": 1,
    "routingCallsPerRequest": 1.5, "routingCallsWithoutTrace": 1,
    "quotaCalls": 2, "quotaTokens": 835, "quotaTokensLastHour": 585,
    "quotaTokensPeakHour": { "hour": "2026-12-07T10:00:00.000Z", "tokens": 585 },
    "quotaShare": null, "unweightedCalls": 0, "unknownTokenCalls": 0, "unclassifiedCalls": 0
  },
  "byRouter": { "support": { "...": "same fields" } },
  "byModel": { "anthropic-oauth/claude-sonnet": { "...": "same fields" } }
}
```

A client call below is an answered call of the client (`outcome: success`, `callType` completion); a request is the distinct `traceId` of its calls. A ratio with nothing to divide is `null`, never 0, and the calls a measure leaves out are counted beside it.

| Field | Meaning |
|-------|---------|
| `hitRate` | Cache reads / input tokens over the client calls whose provider reported cache data. `callsWithoutCacheData` counts the others |
| `cacheWriteTokensPerMessage` | Cache write tokens / requests in which the provider reported writes (0 included). Client calls without a `traceId` (records written before it existed) are counted in `requestsWithoutTrace` and left out. `requestsWithCacheWrites` is the number of requests it divides by |
| `modelSwitchesPerTask` | Model changes between consecutive client calls of the same `taskId` (ordered by time), divided by the tasks. A task with one call has 0 changes. Per model: the changes that landed on that model / the tasks it served. `callsWithoutTask` counts the client calls without a `taskId` |
| `routingCallsPerRequest` | Calls with `callType: routing` (the decision models) / requests, joined on the `traceId`; per model, over the requests that model served. `routingCallsWithoutTrace` counts routing calls without a `traceId`: they belong to their router and the total, never to a model |
| `quotaTokens` | Weighted quota tokens of the period, on the calls served by a [quota model](../concepts/routing.md#quota-models-last-quotalastresort), every caller and outcome included: see [Quota tokens](../reference/quota-sources.md#quota-tokens). `quotaCalls` counts those calls |
| `quotaTokensLastHour` | The same over the last 60 minutes, whatever the period, under the same filters |
| `quotaTokensPeakHour` | The UTC hour of the period with the most quota tokens (`hour` is its start; the earliest on a tie) |
| `quotaShare` | Share of the connection's quota tokens in the period: per router, its tokens / the tokens of the connections it used, from every router; per model, its tokens / its connection's. `null` on the total, and `null` everywhere for a user or token scoped to some routers (the share would reveal the other routers' traffic) |
| `unweightedCalls`, `unknownTokenCalls`, `unclassifiedCalls` | Quota calls left out: a component with tokens has no weight and no price; the provider reported no token counts (a failed call); the model or its connection no longer exists |

The routing and task measures read the window before the `modelIds`, `tokenIds`, `outcome`, `status` and type filters, so that filtering on one model still counts the routing calls and the model changes of its requests and tasks. Everything is computed when read with the current quota weights: changing a weight changes the past periods too.

**Consumption alerts.** `cacheQuota.usageAlerts` (ROUT-1275) states each saved [consumption alert](../concepts/routing.md#consumption-alerts), per router id, with the same measures and comparison as the minute sweep that sends the notifications:

```json
"usageAlerts": {
  "support": {
    "quotaRate": { "enabled": true, "threshold": 500, "value": 585, "exceeded": true },
    "cacheWrites": { "enabled": false, "threshold": 100, "value": null, "measuredRequests": 1, "minRequests": 5, "exceeded": null }
  }
}
```

| Field | Meaning |
|-------|---------|
| `enabled`, `threshold` | As saved in the router's `usageAlerts`. An alert turned off is judged too, to show what it would say once on |
| `value` | `quotaRate`: weighted quota tokens of the last 60 minutes. `cacheWrites`: cache write tokens per request, `null` below `minRequests` (5) requests with cache writes; `measuredRequests` counts them |
| `exceeded` | `true` over the threshold, `false` under it (a router with no call in the hour included), `null` when it cannot be measured: too few requests with cache writes, or quota calls without weights, token counts or a known model under the threshold |

Only routers of kind `router` with saved alerts appear, within the caller's scope and the `routerId` / `routerIds` filters. The window is always the last 60 minutes of the router's whole traffic: `period`, `from`, `to` and the model, token, type, outcome and status filters do not change it.

### Savings series

Add `series=1` to `GET /api/usage` to get the same comparison spread over time. It covers the same records as the savings block, cut into buckets: one per hour when `period=daily`, one per day otherwise, the same granularity as `timeline`.

```json
{
  "series": {
    "bucket": "day",
    "baselineModelId": "openai/gpt-5",
    "baselineModelIds": ["openai/gpt-5-mini", "openai/gpt-5"],
    "points": [
      {
        "bucket": "2026-07-31",
        "calls": 96,
        "cost": 0.062,
        "baselineCost": 0.184,
        "baselineCosts": { "openai/gpt-5-mini": 0.071, "openai/gpt-5": 0.184 },
        "inputTokens": 210000,
        "outputTokens": 48000,
        "cachedInputTokens": 90000,
        "latencyMs": 74000,
        "baselineLatencyMs": 96000
      }
    ]
  }
}
```

| Field | Description |
|-------|-------------|
| `bucket` | `hour` or `day`: the width of each point |
| `baselineModelId` | Model the `baselineCost` and `baselineLatencyMs` figures are priced against: the **costliest** baseline, the worst case routing avoided. Absent when no baseline costs anything |
| `baselineModelIds` | Every paid baseline `baselineCosts` is keyed by, cheapest first. Empty when no baseline costs anything |
| `points` | Oldest first, capped at the most recent 60 buckets |

Each point:

| Field | Description |
|-------|-------------|
| `bucket` | `YYYY-MM-DD` for a day bucket, `YYYY-MM-DDTHH` (UTC) for an hour bucket |
| `calls` | Compared client calls in the bucket, the same set the savings block counts |
| `cost` | USD those calls actually cost |
| `baselineCost` | The same calls repriced at `baselineModelId`. `0` when there is no baseline |
| `baselineCosts` | The same calls repriced at every paid baseline, keyed by model id. Empty when no baseline costs anything; the costliest entry equals `baselineCost` |
| `inputTokens` / `outputTokens` / `cachedInputTokens` | Token totals of the bucket |
| `latencyMs` | Summed end-to-end latency of those calls |
| `baselineLatencyMs` | Estimated summed latency on the baseline, from its throughput over the whole window. `0` when it has no sample to estimate from |

Every field is a total rather than an average, so a consumer can re-bucket or average them itself. Buckets with no compared call are left out rather than zero filled: a gap means there was no traffic, which a zero would misreport as free traffic.

The series is rendered by the dashboard [Overview](../dashboard/overview.md#what-routing-saved) and by [`routerly report savings --trend`](../cli/commands.md#routerly-report-savings).

### Usage aggregate {#usage-aggregate}

```
GET /api/usage/aggregate?groupBy=model&period=daily&compare=previous
```

Usage grouped into rows, with the same filters and windows as [`GET /api/usage`](#query-usage-records) and the same sums. Requires `report:read` (admin, operator and viewer among the built-in roles; a custom role or a token without it gets `403`). A user scoped to specific routers reads only those routers.

| Parameter | Description |
|-----------|-------------|
| `groupBy` | Required: `hour` and `day` (UTC), `model`, `token` (router token id; calls without a token are the row with `key: null`) or `router` (the row has `label`, the router name, while the router exists) |
| `period`, `from`, `to` | The window, as in `GET /api/usage` (`period` default `monthly`; `from`/`to` imply `custom`). It ends now at the latest: an open end (or one in the future) is now, and `window.to` says so |
| `compare` | `previous`: the window just before, as long as this one. Not with `period=all` or no start (`400`) |
| `compareFrom`, `compareTo` | An explicit comparison window; both or neither (`400`), not together with `compare` |
| `routerId`, `routerIds`, `modelIds`, `tokenIds`, `experimentIds`, `callType`, `requestType`, `auxiliary`, `outcome`, `endUserId`, `sessionId`, `cacheSwitch`, `tag[key]` | The filters of `GET /api/usage`, one shared implementation |

The response has `groupBy`, `window`, `compareWindow` (with `compare`), `totals` and `rows`. Each row and `totals` carry `calls`, `errors` (neither success nor guardrail block), `inputTokens`, `outputTokens`, `cachedInputTokens` and `cacheCreationInputTokens` (`null` when no call reported them, with `unknownCacheCalls`), `unknownTokenCalls` (calls without a provider token count, left out of the sums), `latencyMedianMs` and `latencyP95Ms` (`null` without a sample), `cost` (USD of the successful calls with a known price; `null` when none is known, never 0), `unpricedCalls`, `unknownCostCalls` (successful calls with no known cost, for lack of a price or of a token count, each counted once), `subscriptionCalls` and `subscriptionOnly` (the successful calls included in a subscription: their cost is a known 0, not a missing price; see [Query usage records](#usage)). Tokens count every call as `byModel` of `GET /api/usage` does, cost the successful ones as `summary.totalCost` does, so the totals are the same numbers. With a comparison each row also has `previous` (the same figures in the other window, zeros when the group had no call there) and `delta` (current minus previous, `null` where either side is unknown; `subscriptionOnly` has no difference). Rows of `hour` and `day` are chronological and the comparison lines up the hours of the two windows by position; the other groups are sorted by calls. An unreadable usage file is a `500 usage_read_failed`, never a window of zeros.

### Quota consumption {#quota-consumption}

```
GET /api/usage/quota-consumption
```

Tokens consumed on [quota models](../concepts/routing.md#quota-consumption), per UTC hour, router and router token, from the same usage records and with the same token sums as `GET /api/usage`. Every `callType` is counted, routing calls included. Requires `report:read` (admin, operator and viewer among the built-in roles; a custom role or a token without it gets `403`). A user scoped to specific routers sees only those routers, in rows, totals and alerts.

| Parameter | Type | Description |
|-----------|------|-------------|
| `period` | string | `daily` (default), `weekly`, `monthly`, `all`, or `custom` with `from` and `to` |
| `from` / `to` | ISO date | Range of `period=custom` |
| `routerId` | string | One router ID |
| `routerIds` | string | Comma-separated router IDs |
| `tokenIds` | string | Comma-separated router token IDs. Narrows `rows`, `totals` and `unclassifiedCalls`; the state in `alerts` is always the one of the whole router |
| `experimentIds` | string | Comma-separated experiment IDs: only the calls made with the token of these experiments, with the same matching rule as `GET /api/usage`. Narrows like `tokenIds` |

Another value of `period`, or a `from` / `to` that is not a date, is `400 validation_failed`. When the records cannot be read the answer is `500 { "error": "usage_read_failed" }`, never a list of zeros.

```json
{
  "rows": [
    {
      "hour": "2026-12-05T10:00:00.000Z",
      "routerId": "7c0e...",
      "tokenId": "b41f...",
      "calls": 12,
      "inputTokens": 84000,
      "cachedInputTokens": 61000,
      "cacheCreationInputTokens": 4000,
      "outputTokens": 9100,
      "unknownTokenCalls": 0
    }
  ],
  "totals": { "calls": 12, "inputTokens": 84000, "cachedInputTokens": 61000, "cacheCreationInputTokens": 4000, "outputTokens": 9100, "unknownTokenCalls": 0 },
  "series": {
    "bucket": "hour",
    "points": [
      { "bucket": "2026-12-05T09", "calls": 0, "inputTokens": 0, "outputTokens": 0, "unknownTokenCalls": 0, "unclassifiedCalls": 0 },
      { "bucket": "2026-12-05T10", "calls": 12, "inputTokens": 84000, "outputTokens": 9100, "unknownTokenCalls": 0, "unclassifiedCalls": 0 }
    ]
  },
  "unclassifiedCalls": 0,
  "alerts": [
    {
      "routerId": "7c0e...",
      "enabled": true,
      "tokensPerHour": 50000,
      "hour": "2026-12-05T10:00:00.000Z",
      "calls": 12,
      "tokens": 93100,
      "unknownTokenCalls": 0,
      "unclassifiedCalls": 0,
      "state": "high"
    }
  ]
}
```

| Field | Description |
|-------|-------------|
| `rows` | Most recent hour first. `tokenId` is `null` for calls that carry no router token |
| `rows[].routerDeleted` / `rows[].tokenDeleted` | `true`, present only then: no router has that `routerId` any more, or no router and no experiment holds that token |
| `totals` | Sum of the rows |
| `series.bucket` | `hour` when the range drawn is two days or less, `day` otherwise. The range starts with the window, or with the first usage record the caller can see (after the router and token filters) if that is later, and ends now or at `to` |
| `series.points` | Oldest first, at most the last 60. `bucket` is `YYYY-MM-DDTHH` or `YYYY-MM-DD` in UTC. A bucket with no call is `0`; `inputTokens` and `outputTokens` are `null` when the bucket has calls and none of them was measured. Empty when the window has no quota call and no unclassified one |
| `unknownTokenCalls` | Calls whose provider reported no token counts, including calls that failed or timed out after reaching the provider without any usage in their record. They are in `calls` and in no token sum: when it equals `calls` the consumption is unknown, not `0` |
| `unclassifiedCalls` | Calls whose model or connection no longer exists, so it is not known whether they drew on a quota. They are in no row and no total |
| `alerts` | The current UTC hour of every visible router that has [`quotaConsumptionAlert`](#update-router) configured, whatever `period` was asked. `tokens` is `inputTokens + outputTokens` of the hour, `null` when the hour has calls and none of them was measured |
| `alerts[].state` | `off` (alert disabled), `high` (`tokens` strictly greater than `tokensPerHour`), `unknown` (at or under the threshold with calls that could not be measured or classified), `ok` |

The same data is available with [`routerly report quota-consumption`](../cli/commands.md#routerly-report-quota-consumption) and the MCP tool [`get_quota_consumption`](../concepts/mcp.md#read-tools).

### Usage storage {#usage-storage}

```
GET /api/usage/storage
```

What the history files weigh, the retention in force and how the periodic retention sweep went. Needs `settings:read` (admin, operator and viewer have it); a role without it gets `403`. It is not part of `GET /api/settings` because counting records costs and the settings are read often.

**Response `200`:**
```json
{
  "usage": { "bytes": 13002342, "records": 18203, "oldestAt": "2026-11-07T10:00:00.000Z" },
  "activity": { "bytes": 225382, "records": 1040, "oldestAt": "2026-11-07T10:02:00.000Z" },
  "retention": {
    "usageRetention": { "maxAgeDays": 30, "maxSizeMb": 500 },
    "traceContentRetentionHours": 24
  },
  "sweep": {
    "running": false,
    "lastStartedAt": "2026-12-07T11:42:00.000Z",
    "lastFinishedAt": "2026-12-07T11:42:05.000Z",
    "lastSuccessAt": "2026-12-07T11:42:05.000Z",
    "lastError": null,
    "removed": { "usage": 120, "activity": 4, "traceContent": 30 }
  }
}
```

| Field | Meaning |
|-------|---------|
| `usage`, `activity` | `usage.ndjson` and `activity.ndjson`. `bytes` is the size on disk, `records` the complete records, `oldestAt` the oldest timestamp (the minimum: concurrent writes arrive slightly out of order). A missing file is `0`, `0`, `null`. An unreadable line of `activity.ndjson` is counted and has no date |
| `retention.usageRetention` | The limits in force, `null` when none is set. `retention.traceContentRetentionHours` is the effective value: `24` when the setting is absent |
| `sweep` | `null` until a round started since the service started (the state is in memory: it is `null` again after a restart). A round runs at start and every 60 seconds, and never starts while the previous one is still running |
| `sweep.removed` | Records removed by the last finished round, not a total since the start: `usage`, `activity` and `traceContent` (records whose captured text was deleted) |
| `sweep.lastSuccessAt` | End of the last round that succeeded for every file; `null` if none did since the start |
| `sweep.lastError` | Error of the last finished round, `{ at, message }`, `null` after a clean round. The message names the file (`activity.ndjson: EACCES: permission denied, ...`) and never contains an absolute path. A round where one file fails and the other succeeds counts as failed: `removed` holds what the successful file removed and `lastSuccessAt` does not move |

**Errors**: `403` without `settings:read`; `500` `usage_read_failed` when a file cannot be read (never a file of zeros).

The same data is in `routerly service status [--json]`.

### Models leaderboard

```
GET /api/leaderboard?period=monthly&routerId=&from=&to=
```

Requires `report:read` (admin, operator, viewer, and a token with it); `403` without it. Ranks the models of the window by cost per 1k tokens over success rate. Each entry has `modelId`, `provider`, `totalRequests`, `successRate`, `errorRate`, `avgLatencyMs`, `p95LatencyMs`, `avgCostPer1kTokens`, `totalCost`, `totalTokens`, `tokensPerSec`, `subscriptionCalls` and `subscriptionOnly` (the successful calls of the model included in a subscription, see [Query usage records](#usage); the ranking does not read them) and a 7-day cost `trend`. `tokensPerSec` is the average generation speed of the successful calls whose speed is measurable (the rule of [Latency and speed of a call](#call-latency-speed), recomputed from the raw fields), one decimal; `null` when the model has no such call in the window (only non-streamed calls, or only records written before 0.6.2), never `0` and never `totalTokens / latency`. Guardrail blocks are not counted.

`avgCostPer1kTokens` is computed only on the successful calls with a known cost and a measured token count, and is `null` when those calls have no tokens; models with `null` are ranked last. `totalCost` and `trend[].cost` are `null` when no successful call of the model (of that day, for the trend) has a known cost; a day without calls is `0`. Each entry also has `unpricedCalls`, `unknownTokenCalls` and `unknownCostCalls`, counted as in [Query usage records](#usage).

### Get a single usage record

```
GET /api/usage/:id
```

Requires `report:read`. Returns the full usage record, with `uncachedInputTokens` when the cache was measured (see [Query usage records](#usage)).

`billing: "subscription"` on a record (here and in `GET /api/usage`) is read by one rule, and `usage.ndjson` is never rewritten. A subscription model is one of a subscription provider (`anthropic-oauth`, `openai-oauth`, `github-copilot`) with no price above 0. A record written with `billing` but a price above 0 is returned without it. A record without the field is returned with it when its instance still exists, the connection of that instance is a subscription provider today, and the call was priced at 0 (or, with no stored price, the model was resolved). A deleted model, a passthrough call and an instance moved to another provider stay as stored.

`:id` is matched against the record id first, then against its `traceId`. That second lookup is what makes a notification carrying only a trace id link straight to the request that produced it.

The response adds `summary` (ROUT-1103), computed by the service on every read from the record, its trace and the records with the same `traceId`; it is never stored, and it carries codes and numbers, not sentences. An unknown value is absent or `null`, never `0`. It has no prompt or response text, whoever reads it (`trace:read` changes only the `trace` entries). Records written before 0.6.2 return a summary with the unknown values empty.

| Section | Content |
|---|---|
| `request` (client calls) | `model` asked and `auto` (the router chose), `messages`, `tools`, `stream`; `inputTokens`, `cachedInputTokens`, `cacheCreationInputTokens` counted by the provider; `estimate` (`before`, `afterOptimizers`, `afterCompactor`: Routerly's own estimate, about 4 characters a token, text and thinking counted, a different measure from `inputTokens`, never to be subtracted from it; `partial`: `true` when the request carries content the estimate cannot count, images, documents, files or redacted thinking, `null` on traces written before 0.6.2); `effort`, `verbosity`, `maxOutputTokens`, `thinking` as the client sent them |
| `decision` (client calls) | `servedModel`, `changed` (`true`, `false`, `"unknown"`; `true` also when the client named a model this router does not serve, the virtual `routerly/ada` excepted), `reason` (`exception`, `client_model_required`, `tool_loop_model_kept`, `cache_affinity`, `single_candidate`, `orchestrator`, `ranking_decision_model`, `policy`, `tie`, `selector`, `fallback_after_error`, `not_recorded`, `not_served`: Routerly refused the call before calling any model, e.g. `provider_limit_paused`, and `servedModel` is only the router model the row is filed under), `decisivePolicy` (the routing policy with the largest weight x score difference of the served model over the second, from `router:recap`; no threshold), `tie`, `attempts`, `tier`, `applied`, `skipped`, `effortReason` (with [fixed effort per task](../concepts/call-configuration.md#fixed-effort-per-task) on: `first_round`, `remembered`, `changed`, `not_remembered`; absent when the option is off), `abstained` (`{ policy, reason }` when the `decision` policy ran and gave no verdict, reason `uncertain`, `unavailable`, `skipped`, `no_intent` or `no_candidate`; absent otherwise). In the `trace`, `router:recap` carries `noScore: true` when no policy scored the candidates |
| `experiment` (client calls routed by an experiment) | `id`, `variantId` (absent on a call the 0.6.x attribution migration left with only the experiment's token: such a call is recognised by its token), `routerId` (the router of the variant, the orchestrator when the call went through one), `pick`: why the rotation drew the variant, `only_variant` (one usable variant), `round_robin` (the cursor's turn), `weighted_draw` (drawn by weight), `sticky_kept` (the caller keeps the variant it had), `sticky_first_draw` (the caller's first call, drawn by weight and remembered), `sticky_no_key` (sticky rotation, but the request carried nothing to recognise the caller: drawn by weight, not remembered); absent on calls recorded before the reason was stored. `name` and `variantName` (the variant's name, else its router's) only when the caller holds `experiments:read` (admin, operator, viewer); `deleted` and `variantDeleted` when the experiment or the variant no longer exists. On these calls `decision.reason` is the router's own reason: the experiment picks the router, the router picks the model |
| `response` | `outcome`, `error`, `outputTokens`, `stopReason`, `toolCalls`, `providerMs` (the provider call), `totalMs`, `totalUnavailable`, `ttftMs`, `ttftUnavailable`, `answerTtftMs`, `answerTtftUnavailable`, `reasoningMs`, `reasoningMsUnavailable`, `reasoningTokens`, `reasoningTokensSource`, `tokensPerSec`, `tokensPerSecUnavailable`, `routingMs` (the sum of the routing calls, which may overlap), `provider`, `modelId`, `reasoningPassback` (`{ source, turns }`: earlier turns sent to the model that answered with their reasoning) and `reasoningRemoved` (`{ reason }`), both absent when nothing happened, as in the `compat:reasoning-*` trace events. See [Latency and speed of a call](#call-latency-speed) |
| `cost` | `billing` (`subscription` or `pay_per_use`), `costUsd` (`null` when unknown, and always for a subscription, which is paid by quota: never `0`), `quota`, `optimizers` and `compactor` (`savedTokens` and `percent`, both against the same estimate), `cache`, `comparison` (the same call repriced on the requested model, as in the savings report, or `{ gap }`: `not_answered` (checked first: a call that got no answer is never compared), `auto`, `same_model`, `subscription`, `cost_unknown`, `tokens_unknown`, `requested_model_unknown`, `requested_model_unpriced`), `routing` (`calls` with `purpose`, model, tokens, cost, latency, `policyWeight`, `cachedInputTokens` (`null`: not measured) and `routingMemory` when the call had the [routing memory](../concepts/routing.md#llm) on; `costUsd`), `requestTotalUsd`, `requestTotalExcludes`, `requestTotalCalls` (see [Total cost of the request](#call-request-total)) |

The record itself carries the prices the call was billed at: `priceInput` and `priceOutput` (USD per 1M tokens, after tiers and windows) and, when a [price window](../concepts/models.md#price-windows) applied, `priceWindow` (its label, or `from-to timezone`). Absent `priceWindow` = base price; records written before 0.6.2 never have it.

A record that is not a client call (`callType` routing, guardrail, judge, compaction, rewrite) has `purpose` and `parent` (`traceId`, `recordId`) instead of `request` and `decision`, and describes only that call. The same summary is returned by the MCP tool `get_call` and printed by `routerly report call`.

#### Latency and speed of a call {#call-latency-speed}

All values are recomputed on every read from the raw fields of the record, so records written before 0.6.2 follow the same rules.

- `providerMs`: the provider call, from just before the request leaves Routerly (after routing, optimizers and compactor) to the end of the answer.
- `totalMs`: the whole request, from its arrival to the end of the answer (routing, optimizers, compactor and provider): the `durationMs` of the `trace:recap` stored with the record. `null` with `totalUnavailable`: `no_trace` (no stored recap: no trace, expired, or incomplete) or `own_call` (a call Routerly made for a client request: the total is on that request).
- `ttftMs`: from the start of the provider call to the first **output chunk**. An output chunk carries part of the answer: text, thinking, or a tool call (its name or arguments). A role-only, usage-only or stop chunk is not output. On the chat lanes: a chunk whose `delta` has non-empty `content` or `thinking`, or `tool_calls`; on the native Anthropic lane: a `content_block_delta` of type `text_delta`, `thinking_delta` or `input_json_delta`, or a `content_block_start` of a `tool_use` block. Absent with `ttftUnavailable`: `not_streamed`, `not_measured` (the lane does not measure the first token) or `no_output` (the call failed before any output, or was not served).
- `tokensPerSec`: generation speed, `(outputTokens - hiddenReasoningTokens) / ((latencyMs - ttftMs) / 1000)`, one decimal. Output tokens only, never input plus output. `hiddenReasoningTokens` are the reasoning tokens the provider counted in `outputTokens` but did not stream (OpenAI `reasoning_tokens` with no thinking chunk, e.g. gpt-5 models): they were generated before the first output chunk, so they are left out of the time after it. `null` with `tokensPerSecUnavailable`:

| Code | Meaning |
|---|---|
| `tokens_unknown` | The provider reported no token counts (web providers) |
| `no_output` | The call did not succeed, or produced no output token |
| `not_streamed` | The answer came in one response: no generation time after the first token |
| `not_measured` | Streamed (or unknown) but the lane does not measure the first token |
| `single_chunk` | Streamed, but the output came in a single chunk (or the first chunk at the end): no measurable generation time |
| `not_recorded` | A streamed record written before 0.6.2, which did not count its output chunks: its speed cannot be told apart from a single late chunk, so it is not recomputed |

- `answerTtftMs`: from the start of the provider call to the first chunk of the **answer**: non-empty `content` or a tool call, not reasoning. A chunk that carries both reasoning and answer is an answer chunk. `ttftMs` stays the first chunk of any kind, so on a model that reasons `ttftMs` is the first reasoning chunk and `answerTtftMs` comes later; on a model that does not reason they are equal. Absent with `answerTtftUnavailable`, the first that holds: `no_output` (the call failed or produced no output token), `not_streamed` (not streamed, or an old record with `ttftMs` and no `outputChunks`), `no_answer` (streamed, only reasoning arrived), `not_measured` (a record written before the answer time existed).
- `reasoningMs`: `answerTtftMs - ttftMs`, computed on read: the time the model spent reasoning before it answered. Absent with `reasoningMsUnavailable`: the reason of `answerTtftUnavailable`, or `hidden` when the provider did not stream its reasoning (`hiddenReasoningTokens`), so the answer time is not a reasoning time.
- `reasoningTokens`: a **subset** of `outputTokens` (never added to it), with `reasoningTokensSource`: `provider` when the provider reported `completion_tokens_details.reasoning_tokens` (capped at the output total), `estimate` otherwise: the output total, as the provider counted it, split by the share of reasoning in what was received. A stream counts chunks (Ollama sends one token per chunk), a non-streamed answer counts the characters of the returned reasoning and answer text; no token is invented and the total does not change. The estimate is exact only when chunks carry the same number of tokens: providers that send several tokens per chunk make it approximate, and it is always shown as an estimate. A call that failed, a provider with no token counts (web) and a provider that sent neither reasoning text nor a count carry no `reasoningTokens` (not measured, never 0); `ollama` and `ollama-cloud` with no reasoning text carry `0`, because their reasoning is always visible. Records written before 0.6.2 carry none of these fields.

The usage record itself carries `ttftMs`, `outputChunks` (number of output chunks, same definition), `answerTtftMs`, `answerChunks` (chunks of the answer, 0 when only reasoning arrived) and `hiddenReasoningTokens` only for streamed calls, `reasoningTokens` and `reasoningTokensSource` when measured (streamed or not), and `tokensPerSec` only when it is measurable. Before 0.6.2 `tokensPerSec` was `(input + output) / latency` and non-streamed records stored `ttftMs` equal to `latencyMs`: those stored values are never read by any calculation.

#### Total cost of the request {#call-request-total}

`requestTotalUsd` sums the cost of every usage record with the same `traceId`: the served call, failed fallback attempts, routing, compaction, rewrite and guardrail calls, one record one addend (the compactor summary is the `compaction` record, not added again). Experiment judges are not included: they run after the answer on a sample and are a cost of the experiment. A record on subscription adds 0 and puts `subscription` in `requestTotalExcludes` (plus the quota); a record whose cost is unknown is left out and puts `cost_unknown` there (never counted as 0). `requestTotalUsd` is `null` when no record has a known cost and none is on subscription. `requestTotalCalls` is the number of records summed. A record without `traceId`, or a Routerly call opened on its own, totals itself.

Guardrail judge calls carry the `traceId` of the request they checked (from 0.6.2), with the same `auxiliary` as before: they join the request's group in the usage list and in `GET /api/usage/:id` for that trace.

The captured prompt and answer text of the trace leaves only for a holder of `trace:read`, and each view is audited (`trace:content-view`). `?includeContent=false` asks for the trace without the text even for such a caller: nothing is read from disk and nothing is audited. Absent or `true`, the behaviour is unchanged. The MCP tool [`get_request`](../concepts/mcp.md#read-tools) always sends it explicitly.

**Errors**: `404` record not found · `403` missing `report:read`

On a router with [`keepModelInToolLoop`](../concepts/routing.md#same-model-during-tool-use-keepmodelintoolloop) on, the `trace` of a tool step carries `router:result` with `note: tool_loop_model_kept`, or `router:tool-loop`, with `details.task`: the 12-hex-digit fingerprint of the task.

On an [accessory request](../concepts/routing.md#accessory-requests) of a router with the rule `auxiliaryRequests` on, the `trace` has `router:auxiliary` (`kind`, `mode`, `preferred`, `first` (the model tried first) or `reason`: `no_match` or `not_valid`, and `notValid`: `{model, reason}` per model left out) and `router:result` carries `note: auxiliary_request`, `auxiliary`, `mode` and `served` (`dedicated`, `client` or `router`). The call summary (`decision.reason`) is `auxiliary_request`.

Individual usage records for blocked requests carry `guardrailTriggered` (the rule identifier, e.g. `regex:pattern` or `injection:dan-mode`) and `blockedBy` (same value; present only when the outcome is `blocked`). Records where PII was redacted carry `piiRedacted` with an array of redacted entity types. Records where a guardrail triggered on the `flag` or `log` path carry `guardrailTriggered` but not `blockedBy`.

:::note Wire format unchanged
The block response sent to the API client is standard and unchanged: HTTP 200, empty content, `finish_reason: "content_filter"` (OpenAI) or `stop_reason: "refusal"` (Anthropic). Only observability around the block changed - the usage record is now written and the summary counts it separately.
:::

### Get routing trace

```
GET /api/traces/:id
```

Returns the routing trace (`{ trace: [...], open }`) of a request still in the in-memory buffer (5 minutes). `open` is `true` while the request is still being served (entries can still arrive) and `false` once the trace is closed. All trace entries are stored out-of-band; the wire response sent to your API client is never modified. The durable copy is on the request's usage record.

The trace says what the client asked before anything rewrote the request: the `request:received` entry (emitted at ingress, before the optimizers, the compactor and routing) carries `shape` (`chat`, `responses`, `anthropic`), `model` as requested, `messageCount`, `toolCount`, `stream`, `estimatedInputTokens`, `estimatePartial` (from 0.6.2: the estimate left out images, documents, files or redacted thinking), and the settings the client sent when it sent them: `effort`, `maxOutputTokens`, `verbosity`, `thinking`. An absent field means the client did not send it. It never holds message text, so it is readable without `trace:read`. `model:success` carries `ttftMs`, `outputChunks` and `tokensPerSec` only for a streamed answer whose speed is measurable (see [Latency and speed of a call](#call-latency-speed)), and `stopReason` and `toolCalls` when the lane has them (raw on the verbatim lanes, the chat `finish_reason` on the SDK lanes), and every routing call's `model:request` and `model:success` carry `purpose`. `model:success`, `model:error`, `decision:ok` and `decision:error` carry `billing: 'subscription'` when the model is a subscription model (absent otherwise); reading the trace needs `report:read` (others get 403); `trace:read` only adds the captured text.

Every entry carries where it came from, so a consumer can group a request by phase or by module without knowing who produced it:

| Field | Description |
|-------|-------------|
| `phase` | Pipeline phase that was running: `ingress`, `protocol.decode`, `request.preprocess`, `routing.prepare`, `routing.execute`, `upstream.prepare`, `upstream.execute`, `response.postprocess`, `protocol.encode`, `egress`, `finalize` |
| `module` | Module that reported it: `router`, `policy`, `model`, `pii`, `guardrail`, `budget`, `resilience`, … (read from the `module:event` message) |
| `message` | The event, e.g. `router:result`, `policy:result:cheapest`, `pii:scrubbed` |
| `panel` | Which side of the call the entry belongs to: `request`/`response` for the client's own call, `router-request`/`router-response` for the calls Routerly made on its behalf. This is what keeps router overhead out of the request's own cost |
| `details` | Event-specific metadata (see below) |
| `at` | Epoch milliseconds |
| `router` | `{ id, name }` of the candidate router that published the entry (orchestrator candidates, ROUT-943/945). Absent on entries of the router that was called. The name is the one stored with the trace, so it stays after a rename or deletion. |
| `content` | Prompts and answers. Present **only** where capture is on (`traceContent: true` on the router, orchestrator or passthrough; on a routing profile it covers the routing/judge calls only) **and** the caller holds `trace:read`; otherwise the field is absent from the buffer, from disk and from every response. Viewing it is audited (`trace:content-view`) |

### Captured text (debug capture)

Capture is **off by default** on every system. Changing `traceContent` (routers via `PUT /api/routers/:id`, routing profiles via `PATCH /api/profiles/:id`) needs `trace:capture` on top of the usual write permission, only when the value actually changes; without it the call answers `403`. Reading the text needs `trace:read`: `GET /api/traces/:id`, `GET /api/usage/:id` and `GET /api/traces/stream` return the same entries without `content` to everyone else.

With capture on, snapshots of the text are added phase by phase: `content:received` (as received), `content:preprocessed` (after PII / guardrails / optimizers), `content:to-provider`, `content:from-provider` (the answer as received from the provider, before post-processing), `content:postprocessed` and `content:returned`. Every response snapshot carries `content.body`. For a non-streaming response it is the body; for a streamed one (`details.streamed: true`) it is the same kind of object, one `chat.completion` recomposed from the chunks as they pass through: text, `tool_calls` (arguments joined, still a string), `finish_reason`, and `usage` only when the stream reported it. It is emitted when the stream ends or is cut (`details.interrupted: true`, with what had arrived; no `content` when nothing had). Nothing is buffered: the client receives the chunks as before. The snapshot also keeps the chunks as they passed, `content.chunks: [{ at, data }]` (`at`: ms since the request started; `data`: the chunk as JSON text), up to 1000; a longer stream adds `content.chunksTotal`, the number received, while `content.body` stays whole. Before 0.6.2 a streamed snapshot carried `content.responseText` instead; stored traces keep that shape until they expire. `model:success` also keeps the raw `content.responseText` of a stream; on a verbatim Anthropic forward it adds `content.responseJSON`, the answer as one Anthropic `message` object (text, `tool_use` blocks with their input, `stop_reason`, `usage`), and for a stream `content.chunks` (the `data:` payloads as received, `at` from the start of the provider call, same cap and `chunksTotal`). Extra model calls (routing, guardrail, judge) carry their prompt as `content.messages` on `model:request` and their answer as `content.responseText` on `model:success`; a routing profile with `traceContent` lets only its routing calls' text through. Comparing two consecutive snapshots shows what a step changed. Captured text is kept `traceContentRetentionHours` (`PUT /api/settings`, default 24, needs `settings:write` and `trace:capture`) and then deleted automatically; with `0` the text is never written to the usage record (it only reaches live viewers on the trace stream), and lowering the value deletes older text at the next sweep, within a minute. The memory of model reasoning ([`data/reasoning-replay.json`](../reference/config-files.md#datareasoning-replayjson)) is not trace content and keeps its own 24 hours, except with `0`: then that file is removed and never written. On demand: `DELETE /api/traces/content[?routerId=&traceId=]` (needs `trace:capture`) answers `{ "removed": n }`. Enabling, disabling, viewing, deleting and the retention change are audited (`trace:capture-enable`, `trace:capture-disable`, `trace:content-view`, `trace:content-delete`, `trace:retention-update`).

The Playground sends `x-routerly-capture: live`: the text reaches the viewer's live stream only and is never written to the usage record. Capture only observes: requests and responses on the wire are never changed.

| Entry | When emitted | `details` shape |
|-------|-------------|-----------------|
| `guardrail:evaluated` | After every guardrail check on each target, whether or not any rule fires | `{ target: "request"\|"response", rules: RuleEval[] }`. One object per configured rule, inject-only and skipped rules included. `RuleEval` is `{ rule, outcome, index?, type?, target?, score?, threshold?, ms?, injects?, reason?, judgeMessage?, judgeRaw?, usage? }`. `outcome` is `passed`, `triggered`, or `skipped`; `score`/`threshold` are reported whatever the outcome, so a rule that passed at 0.49 against 0.50 is visible; `reason` carries the hit string on a trigger and the cause on a skip (`model-not-found`, `embedding-failed`, `judge-failed`); `usage` is the judge call's tokens. The built-in prompt-injection check appears as `rule: "injection"`. |
| `guardrail:injected` | A rule added steering text to the request | `{ target: "request", rules: string[], chars }`. The injected text itself is on `content.injection`, and only for routers with `traceContent: true`. |
| `guardrail:triggered` | Emitted whenever a rule triggers (block or log) on the request side | `{ rule, target, block, log, blockMessage }`. On chat completions, Responses and Messages a judge over its spending limit is traced here with `rule: "budget"` and the client gets a `429`; `block: false` is an orchestrator candidate skipped for that reason, while the next candidate answers. |
| `guardrail:response-triggered` | Emitted whenever a rule triggers (block or log) on the response side | `{ rule, target, block, log, blockMessage }`. `rule: "budget"` is a judge over its spending limit on a non-streamed answer of chat completions or Responses: `429`, the answer is withheld. |
| `pii:evaluated` | After every PII scrubbing pass, on the request and on the response, whether or not anything was redacted | `{ target, mode?, policies: { configured, active }, entities: string[], customPatterns, scanned, redacted: string[], counts: Record<string, number>, ms }`. `entities` is what was looked for, `redacted` what was found, `counts` how many of each. `scanned` is how many message contents were scanned: multimodal parts are skipped, so a clean pass still says what it looked at. |
| `pii:scrubbed` | When at least one PII entity was detected and replaced | `{ entities: string[], counts }`. Entity types that were replaced. Also emitted alongside `pii:evaluated` on a hit. |
| `compactor:check` | Once per attempt of a router | `{ outcome, modelId, contextWindow?, estimatedTokens, target?, reason?, tokensBefore?, tokensAfter?, thinkingStripped?, promptCache?, triggerTokens?, reusedMessages?, cacheRewrite? }`. `outcome` is `fits`, `compacted`, `target-missed`, `skipped`, `unchecked` or `disabled`. The last four concern [prompt cache](../concepts/compactor.md#prompt-cache). |
| `compactor:step` | Once per compactor policy visited, when compaction triggered | `{ id, outcome, tokensBefore, tokensAfter, reason? }`. `outcome` is `applied`, `noop`, `failed` or `skipped` (`skipped-class` only on records stored before ROUT-866). |
| `optimizer:step` | Once per configured optimizer step, whatever it did | `{ id, outcome, klass?, tokensBefore?, tokensAfter?, saved?, ms?, reason? }`. `outcome` is `applied`, `unchanged`, `skipped` or `rolled-back`; `reason` says why (`disabled`, `not-registered`, `unsupported-request`, `prompt-cache`, `no-new-messages`, `safety-gate`, `invalid-result`, `threw: …`). `cacheMayBeLost: true` marks a step that changed the prompt while the router does not inhibit cache rewrites. |
| `optimizer:cache` | Once per router level, before the steps, when a provider with [prompt cache](../concepts/optimizers.md#prompt-cache) can serve the request and a step is enabled | `{ mode, reusedMessages?, newMessages? }`. `mode` is `protected` or `rewrite`; the counts (messages sent as before, messages the steps work on) come with `protected`. |
| `budget:checked` | Before every upstream attempt, per candidate model | `{ model, allowed, ms, violated?: [{ metric, window, limit, current, level?, user?, model?, group?, resetsAt? }] }`. A candidate refused here is dropped and the router moves to the next one. |
| `egress:sent` | Last entry of the request: what was written back to the client | `{ protocol, kind, status?, encoding?, frames?, bytes?, error? }`. `kind` is `json`, `stream`, `block` or `passthrough`. |
| `router:profile` | Once per routed request, when the routing profile is resolved | `{ profileId, selector, fallbackStrategy, rankingAlgorithm }` |
| `router:fallback` | Each time a candidate fails and the profile's fallback strategy decides what to do | `{ strategy, action, model, reason, skipped?, pause?, quotaModel?, retry?, waitMs? }`. `action` is `retry`, `next`, `abort` or `exhausted`; `reason` is an HTTP status or an error name, never a message. `skipped: true` means the model was not called because a cooldown or lockout started during the request (`reason` is then `cooldown`). `pause` is present when the model's connection is paused at that moment, for example by an account-level 429: `{ connectionId?, connection, until, reason?, window?, origin? }`, where `connection` is the connection name when the decision was taken and `until` the epoch ms the pause ends. It is written on the failed call that started the pause and on every model of that connection skipped after it. With `action: "next"`, `quotaModel` says whether the candidate next in line is a [quota model](../concepts/routing.md#quota-models-last-quotalastresort), by the same definition as quota models last. Under an Orchestrator the candidate Router writes the entry for its own models (it carries `router`); the move from one candidate Router to the next writes none. |
| `compat:thinking-disabled` | A call had to turn off the reasoning mode of a [provider that needs the reasoning of earlier turns](../reference/provider-compatibility.md#3-reasoning--thinking) | `{ modelId, reason }`. `reason` is `missing_reasoning` (a tool-call turn had no reasoning to send back) or `upstream_400_retry` (the provider refused the request for it and the call was retried once). |
| `compat:effort-adjusted` | A call with tools went to a model that takes no reasoning effort with tools ([OpenAI rules](../reference/provider-compatibility.md#openai)), or the provider refused the effort and the call was retried | `{ modelId, reason, requested?, sent? }`. `reason` is `tools_unsupported` (the effort was changed before sending) or `upstream_400_retry` (the provider answered 400 "Function tools with reasoning_effort" and the call was retried once with `none`). `requested` is the effort the client or router asked (absent when none was), `sent` the one sent (absent when the field was removed). |
| `compat:reasoning-passback` | The request sent to a [provider that takes the reasoning of earlier turns](../reference/provider-compatibility.md#ollama) carries it (Ollama, DeepSeek, MiniMax) | `{ modelId, source, turns }`. `source` is `client` (the client sent it back), `gateway` (restored from Routerly's memory) or `both`; `turns` is how many assistant turns carry it. |
| `compat:reasoning-removed` | The reasoning of earlier turns was taken out of the history | `{ modelId, reason }`. `reason` is `model_not_thinking` (an Ollama model without the `thinking` capability) or `upstream_refused` (the provider answered 400 or 422 and the call was retried once without it). |
| `router:recap` | Once per routed request, after ranking | Includes `rankingAlgorithm`, `decision` (only with `decision-model`: model, confidence, latencyMs, attempts, `defaultApplied`, `reason`: `unavailable` | `uncertain` | `skipped`, `message`), `rankingSource` (`router` when the Router's own settings are used, `profile` when a routing profile is bound) and the `final` ranking. Traces recorded before this field existed omit both. |
| `orchestrator:recap` | Once per request to an Orchestrator, after its candidates are scored | `{ rankingAlgorithm, decision?, final: [{ rank, model, routerId, score }] }`, where `model` is the candidate Router's name. |
| `trace:recap` | Once, when the request finishes | The aggregate of everything above: `{ outcome, durationMs, model?, provider?, attempts, tokens, costUsd, latencyMs, ttftMs?, tokensPerSec?, overhead?, guardrails?, pii?, optimizers?, compactor?, errors? }`. `outcome` is `ok`, `blocked`, `error` or `incomplete`; `guardrails` is `{ rules?, triggered?, skipped?, injected?, blockedBy? }`, without the four counters when no rule was evaluated or injected (a judge over budget); `overhead` is `{ calls, costUsd, billing? }` for Routerly's own model calls (llm and decision models, `decision:ok` / `decision:error` included), kept out of the request's numbers; `costUsd` is `null` when one of those calls has no known cost (price not tracked, tokens not measured), and a failed decision call counts at 0. `costUsd` of the request is `null` as soon as one served call has no known price, never a partial sum (ROUT-986); without any completion call, `tokens` and `latencyMs` are absent for a passthrough or incomplete request, and `costUsd` is `null` there. A `decision:*` entry carries `totalCostUsd`, the cost of its `routing` usage record. `billing: 'subscription'` (ROUT-1339) is on the request and on `overhead` only when every call of that group, served or failed, ran on a subscription model (a subscription provider with no price above 0; Copilot without a price included): `costUsd` is then 0, not `null`. A paid or free-priced call, even a failed one, leaves it out and `costUsd` stays the sum of the known costs. Purely derived, so it never disagrees with the entries it summarises. |

```bash
curl -s http://localhost:3000/api/traces/$TRACE_ID \
  -H "Authorization: Bearer <jwt>"
```

### Stream traces

```
GET /api/traces/stream
```

Server-sent events, one `trace` event per entry, as the entries happen. Requires `report:read`.

| Query parameter | Description |
|-----------------|-------------|
| `correlationId` | Only requests that carried this `x-routerly-trace` value |
| `routerId` | Only requests of this router |
| `traceId` | Only this one request |

Without filters the stream carries every request the service handles. Filters combine (AND).

```bash
curl -N "http://localhost:3000/api/traces/stream?correlationId=my-id" \
  -H "Authorization: Bearer <jwt>"
```

```
: open

event: trace
data: {"traceId":"018f3c2a-...","entry":{"phase":"routing.prepare","module":"router","message":"router:result","panel":"router-response","details":{...},"at":1785700142000},"routerId":"...","correlationId":"my-id","topic":"trace/routing.prepare/router/result"}

: ping
```

This is how the Playground follows a request live: it picks a correlation id, sends it on the proxy request as `x-routerly-trace`, and reads it back here. The proxied request and its response are untouched — the id never reaches the provider and no header is added to the answer.

A comment line (`: ping`) is written every 15 seconds so idle streams survive proxies.

---

## Timeline {#timeline}

One entry per client request: its usage records (routing, guardrail and judge calls, each upstream attempt) and the activity that never produces a usage record (MCP tool calls, proxied routes that are not model calls) are grouped and ordered by time. Records without a `traceId` appear as single-event entries with `correlated: false`.

### List timeline entries

```
GET /api/timeline
```

Requires `report:read`. Newest request first. An unknown `kind` or `outcome` answers `400` `{ error: "validation_failed", message, fields: [{ path, message }] }`.

| Query | Meaning |
|-------|---------|
| `period` | `daily`, `weekly`, `monthly` (default) or `all`; `from` / `to` (ISO dates) override it, as on [`/api/usage`](#usage) |
| `routerId` / `routerIds`, `sessionId`, `endUserId` | Exact match; `routerIds` is a comma-separated list, as on `/api/usage`. Activity events carry no session or end user, so those two filters leave them out |
| `tokenId` / `tokenIds` | One router token id, or a comma-separated list |
| `experimentIds` | Comma-separated experiment ids: only requests made with the token of these experiments, with the same matching rule as `GET /api/usage`. Activity events and requests in flight carry no experiment, so they are left out |
| `kind` | Keep entries holding at least one event of this kind: `attempt`, `routing`, `guardrail`, `judge`, `compaction`, `mcp`, `proxy` |
| `outcome` | `success`, `error`, `blocked`, `timeout` or `budget_exceeded`, matched on the entry |
| `modelIds` | Comma-separated model ids: keep entries where one record used one of them |
| `requestType` | `chat`, `completion`, `embedding`, ...: keep entries holding a record of this request type |
| `tag[key]` | `?tag[customer]=acme`: keep entries holding a record with that tag |
| `auxiliary` | Same values and the same `400` as on [`/api/usage`](#usage). An accessory entry and its records carry `auxiliary`, and so does an in-progress request |
| `page`, `pageSize` | Default `1` and `50`; `pageSize` is capped at `200` |

Response: `{ groups, inFlight, totals: { groups, requests, events, cost, unpricedCalls, eventsByKind }, pagination: { page, pageSize, totalRecords, totalPages } }`. `totals` covers every matching entry, not only the page. Each entry of `groups` (and of `GET /api/timeline/:id`) has `cost`, the sum of the known costs of its successful model calls: `null` when it has model calls and none of them has a known cost, or when it is only MCP or proxy activity; `0` when no call succeeded (a failed call is never a cost). So a failed call at cost 0 and a successful one with no price make the entry's cost unknown, not $0. The entry also carries `unpricedCalls`, `unknownTokenCalls` and `unknownCostCalls` (successful calls with no known cost, whatever the cause; a subscription call is never one). The `outcome` of an entry is what the client got: `blocked` when any of its calls was refused, even after a model had answered (a response rule, or a judge over its budget); such a refusal is a `guardrail` event, not one more `attempt`, and sets neither `fallback` nor `quotaFallback`. `totals`, every group, the `summary` of an entry carry `subscriptionCalls` and `subscriptionOnly` (see [Query usage records](#usage)), and an event of a call included in a subscription carries `billing: "subscription"`; an event with `billing` and no cost counts as a known cost of 0. `inFlight` lists the requests still being served (`traceId`, `timestamp`, `elapsedMs`, `routerId`, `modelId`, `attempts`, `stage`, `routing`, caller ids; no cost or outcome yet), newest first, scoped like the entries. It is empty past page 1 and when `outcome`, `kind`, `requestType`, `auxiliary` (other than `all`) or a tag is set. Watch the steps live on `GET /api/traces/stream`. Each group carries `id`, `correlated`, `startedAt`, `endedAt`, `durationMs`, `outcome`, `attempts`, `fallback`, `cost` and the ordered `events`. A request made with an experiment token also carries `experimentId` and `experimentVariantId` (ROUT-1304). An older call that carries only the experiment's token (left so by the 0.6.x attribution migration) is recognised by that token, as the `experimentIds` filter and the call summary do: `experimentId` is set, `experimentVariantId` absent (ROUT-1022). A `routing` event carries `purpose`, what the call decided for (`llm`, `semantic-intent`, `decision`, `call-config`, `ranking`; absent on records written before 0.6.2), and `routingReserve` when a reserve model made it, and `routingMemory` (`{ turn, loggedTurns, state }`, see [Routing memory](#routing-memory)) when the `llm` policy had `memory` on: one request can hold two routing calls to the same model, for example the AI routing policy and the call configuration, run in parallel. `clientAborted: true` (on the group and on the event) means the client dropped the connection before a stream ended: the provider call still completed and is billed, so `outcome` and the cost stay what the provider did, and the client did not receive all of it. Only streamed completions can carry it. A usage event carries `ttftMs` and `answerTtftMs` as recorded (see [Latency and speed of a call](#call-latency-speed)); each is absent when not measured. `quotaFallback: true` (on the group) means the request succeeded and was answered by a [quota model](../concepts/routing.md#quota-models-last-quotalastresort) the fallback moved to. It is read from the trace of the answering call: the last `router:fallback` decision other than `retry` is `next` with `quotaModel: true`, and nothing after it passed that model over (a budget refusal, or another candidate Router of an Orchestrator). In every other case the field is absent, never `false`: absent also covers calls without a trace and calls recorded before the flag existed. An event cost of `null` means unknown. Entry `cost` and `totals.cost` count successful events only, so `totals.cost` equals `summary.totalCost` of `/api/usage` for the same filters when no `kind` filter is set. `totals.requests`, `totals.cost` and `totals.unpricedCalls` cover model traffic only: MCP tool calls and proxy routes are counted in `totals.groups`, `totals.events` and `eventsByKind`, never as requests or unpriced calls, because they have no tokens and no price.

### Get a timeline entry

```
GET /api/timeline/:id
```

Requires `report:read`. `:id` is the group id (the trace id, or the record id for an uncorrelated record). The entry has the same fields as in the list, `quotaFallback` included. Event `trace` entries are returned without their `content`; the [`router:fallback`, `compat:thinking-disabled` and `compat:effort-adjusted` entries](#get-routing-trace) are among them.

The entry also carries `summary`, a recap of the whole request (only here, not in the list): `calls` (every event), `succeeded`, `failed` (neither success nor blocked, as the error count of `/api/usage`), `blocked`, `models` (distinct models in the order they were first called), `tokens` (`calls`, `inputTokens`, `cachedInputTokens`, `cacheCreationInputTokens`, `outputTokens`, `unknownTokenCalls`, summed over every model call of the request, failed attempts and routing calls included) and `unpricedCalls` (successful calls left out of `cost` because their price is unknown). The request's cost and duration are the entry's `cost` and `durationMs`.

**Errors**: `404` `timeline_entry_not_found` · `403` missing `report:read`

A `proxy` event stopped by the [security checks of the forwarded paths](../concepts/security.md#forwarded-paths) carries `blockedBy`; on this route a checked `proxy` event also carries its `trace`.

An event of which something went out unread because the router [authorises it](../concepts/security.md#forwarding-what-cannot-be-read) carries `forwardedUnread`: `path_not_supported`, `token_input`, `previous_response_id` or `response_content_type`. It is absent otherwise, never `false`. `GET /api/usage` and `GET /api/usage/:id` return the same field on the record, and the call `summary` returns it as `response.forwardedUnread`. These routes require `report:read` (admin, operator and viewer have it); without it they answer `403`.

Activity events are stored in `data/activity.ndjson`, kept under the same retention as usage records. They never enter `usage.ndjson`, so Usage totals are unchanged. CLI: [`routerly report timeline`](../cli/commands.md#routerly-report-timeline).

---

## Settings

### Get settings

```
GET /api/settings
```

**Response `200`:**
```json
{
  "port": 3000,
  "host": "0.0.0.0",
  "logLevel": "info",
  "publicUrl": "https://routerly.example.com",
  "requireMfa": false,
  "listeningAddresses": ["http://127.0.0.1:3000", "http://192.168.1.116:3000"],
  "localAddresses": ["192.168.1.116"],
  "detectedUrl": "http://192.168.1.116:3000",
  "providerRepos": [
    {
      "url": "https://raw.githubusercontent.com/Inebrio/Routerly-Providers/main/",
      "enabled": true,
      "channel": null
    }
  ]
}
```

`listeningAddresses` and `localAddresses` are derived at runtime from the bind host and are not stored in `settings.json`: a wildcard bind expands to every IPv4 interface, any other host resolves to that single address. They are read-only and ignored on `PUT`.

`detectedUrl` is the address this request reached Routerly on: `X-Forwarded-Proto`/`X-Forwarded-Host` from a reverse proxy when well formed (first value; protocol `http`/`https`, host without path), else the request protocol and `Host`. It is returned also when `publicUrl` is set (the value to suggest for it), on `GET` and `PUT`, is not stored and is ignored on `PUT`. Requires `settings:read` like the rest of the response.

`GET /api/clients` (any signed-in user, no permission; `404` when the client configurator is off) returns `{ enabled, clients, advertisedAddresses, baseUrlSource, baseUrlLoopback }`: every client carries `baseUrl`, the configured `publicUrl` (`baseUrlSource: "publicUrl"`) or, when it is not set, the address of the request computed as `detectedUrl` (`baseUrlSource: "request"`). `baseUrlLoopback` is `true` when that address only works on the Routerly machine (`localhost`, `127.x`, `::1`). The response is sent with `Cache-Control: no-store`.

### Update settings

```
PUT /api/settings
```

**A stricter retention needs confirmation.** A smaller retention deletes records within a minute and undoing the setting does not bring them back, so a request that makes `usageRetention` or `traceContentRetentionHours` stricter without `"confirmDataLoss": true` is refused with `422` `data_loss_unconfirmed`, `fields` lists each field that got stricter (`usageRetention.maxAgeDays`, `usageRetention.maxSizeMb`, `traceContentRetentionHours`) and nothing is written or audited. Stricter is decided on the effective values: no limit counts as infinite and an absent `traceContentRetentionHours` as `24`. So `no limit -> 30 days`, `30 -> 10 days`, adding `maxSizeMb`, `48 h -> absent` and `absent -> 12 h` are stricter; widening, removing a limit (`{}` or `null`) and sending the same values again (the dashboard always sends `usageRetention`) are not. `confirmDataLoss` must be a boolean (`400` otherwise) and is never stored. The permission checks come first: a caller without `settings:write` gets `403`, never `422`. Breaking change of this route: a client that makes the retention stricter must now send `confirmDataLoss: true`.

**Concurrent saves.** This route and the writes of notification channels and integrations read, check and write the settings file under one lock: saves made at the same moment are all kept, and checks on stored values (the undo conflict, the stricter retention, the single Prometheus integration) are made on the value being replaced.

`defaultLanguage` sets the instance default dashboard language and must be one of the supported language codes (otherwise `400` with `fields[]`); send `null` or `""` to clear it. `channel` sets the update channel the service checks against (`PUT` takes effect immediately, no restart — the running update checker is updated in place); an unrecognized value returns `400`.

```json
{
  "port": 3000,
  "logLevel": "info",
  "publicUrl": "https://routerly.example.com",
  "channel": "develop",
  "providerRepos": [
    {
      "url": "https://raw.githubusercontent.com/Inebrio/Routerly-Providers/main/",
      "enabled": true
    },
    {
      "url": "https://your-org.com/catalog/",
      "enabled": true
    }
  ]
}
```

**Fields:**
- `logLevel` must be one of `fatal`, `error`, `warn`, `info`, `debug`, `trace`; anything else answers `400`.
- `port`, `logLevel`, `publicUrl`, `requireMfa` - service configuration (optional). `publicUrl` must be an `http://`/`https://` URL (trailing slash removed) or `""` to clear it; `usageRetention.maxAgeDays`/`maxSizeMb` must be positive integers; otherwise `400`. Every invalid field of this route (`logLevel`, `port`, `host`, `publicUrl`, `usageRetention.*`, `traceContentRetentionHours`, `defaultLanguage`, `providerRepos[i].url`, `notifications.*`) answers `400 {"error":"validation_failed","message":"...","fields":[{"path":"publicUrl","message":"..."}]}`; the dashboard shows each message under its field. When `requireMfa` is `true`, every management route except `/api/me`, `/api/me/language`, `POST /api/auth/2fa/setup` and `POST /api/auth/2fa/confirm` answers `403 {"error":"mfa_required"}` to a user who has not enabled 2FA
- `channel` - update channel: `latest`, `current`, `next`, `stable`, `develop`, or a version tag such as `v0.4.0` (optional)
- `providerRepos` - array of provider repository objects (optional); each `url` must be an `http://` or `https://` URL. An empty array means the built-in default repository.

**ProviderRepo object:**
- `url` - repository endpoint (required)
- `enabled` - whether the repo is active (optional, default `true`)
- `channel` - named channel to prefer (optional, e.g. `stable`, `latest`) — this is the provider catalog's own channel concept, unrelated to the update channel above

**Errors**: `400 { "error": "Invalid channel. Accepted values: latest, current, next, stable, develop, or a version tag such as v0.4.0." }` when `channel` is not one of the five names above or a version tag.

:::warning Breaking change
`develop` is not an alias for `next`: it is its own channel, the bleeding-edge line. An instance that had `develop` persisted under the old meaning now tracks the bleeding-edge line instead of `next`. No migration runs on disk. A persisted `"channel": "stable"` stays valid and is never rewritten.
:::

### Get available releases

```
GET /api/system/releases
```

Requires a valid dashboard session (any role). Used by the dashboard's channel selector.

**Response `200`:**
```json
{ "channels": ["latest", "current", "next", "stable", "develop"], "versions": [] }
```

`channels` always includes the four channel names above, plus any non-semver GitHub tag found among the repository's releases. `versions` is currently always empty.

---

## Modules

Every module is core and always active; there is no endpoint to enable or disable one. A stored configuration that marks a module disabled is cleared at service start.

### List modules

```
GET /api/modules
```

**Auth**: `Authorization: Bearer <jwt>` (requires `modules:read`)

**Response `200`:**
```json
[
  {
    "id": "guardrails",
    "version": "0.4.0",
    "enabled": true,
    "alwaysOn": false,
    "dependsOn": []
  },
  {
    "id": "reverse-proxy",
    "version": "0.4.0",
    "enabled": true,
    "alwaysOn": true,
    "dependsOn": ["provider", "routing"]
  }
]
```

**Response fields:**

| Field | Type | Description |
|-------|------|-------------|
| `id` | string | Module identifier |
| `version` | string | Module version. Always equal to the running product's version, not versioned independently per module |
| `enabled` | boolean | Always `true` |
| `alwaysOn` | boolean | Always `true` |
| `dependsOn` | array | List of module IDs this module depends on; empty array if no dependencies |

**Errors**: `403` insufficient permissions

---

## Catalog

Manage provider and model catalog repositories and cache.

### Get provider catalog

```
GET /api/providers
```

**Auth**: `Authorization: Bearer <jwt>` (requires `model:read`)

Returns the full provider catalog fetched from configured repositories.

**Response `200`:**
```json
{
  "providers": [
    {
      "id": "openai",
      "name": "OpenAI",
      "models": [
        {
          "id": "gpt-5.2",
          "name": "GPT-5.2",
          "contextWindow": 128000,
          "inputPrice": 1.75,
          "outputPrice": 14.0,
          "capabilities": ["functionCalling", "json", "vision"]
        }
      ]
    },
    {
      "id": "anthropic",
      "name": "Anthropic",
      "models": [
        {
          "id": "claude-opus-4-6",
          "name": "Claude Opus 4.6",
          "contextWindow": 200000,
          "inputPrice": 5.0,
          "outputPrice": 25.0,
          "capabilities": ["functionCalling", "json"]
        }
      ]
    }
  ]
}
```

**Errors**: `403` insufficient permissions

### Get catalog status

```
GET /api/catalog/status
```

**Auth**: `Authorization: Bearer <jwt>` (requires `settings:read`)

Returns per-repository status information: URL, enabled, resolved file, update time, last check, error (with `errorCauses`) and `totalModels`: the number of proposed models of the last read, absent when the repository is disabled or was never read.

**Response `200`:**
```json
{
  "repos": [
    {
      "url": "https://raw.githubusercontent.com/Inebrio/Routerly-Providers/main/",
      "enabled": true,
      "resolvedFile": "providers/providers.20260630120000.json",
      "updatedAt": "2026-06-30T12:00:00.000Z",
      "lastChecked": "2026-06-30T14:30:00.000Z",
      "error": null,
      "totalModels": 12
    },
    {
      "url": "https://your-org.com/catalog/",
      "enabled": true,
      "resolvedFile": null,
      "updatedAt": null,
      "lastChecked": "2026-06-30T14:30:00.000Z",
      "error": "HTTP 404: Not found"
    }
  ],
  "cachedAt": "2026-06-30T14:30:00.000Z",
  "expiresAt": "2026-06-30T14:35:00.000Z"
}
```

**Fields:**
- `url` - repository endpoint
- `enabled` - whether this repo is active
- `resolvedFile` - filename of the last successfully fetched catalog (null if never fetched)
- `updatedAt` - timestamp from the catalog registry (null if never fetched)
- `lastChecked` - when Routerly last attempted to fetch from this repo
- `error` - error message if the last fetch failed (null on success)
- `cachedAt` - when the current catalog was loaded into memory
- `expiresAt` - when the 5-minute cache expires

**Errors**: `403` insufficient permissions

### Refresh catalog cache

```
POST /api/catalog/refresh
```

**Auth**: `Authorization: Bearer <jwt>` (requires `settings:write`)

Invalidate the in-memory cache and fetch all enabled repositories immediately.

**Response `200`:**
```json
{ "ok": true, "message": "Catalog refreshed successfully" }
```

**Response `200` (partial failure - some repos errored):**
```json
{
  "ok": false,
  "message": "Catalog refresh completed with errors",
  "errors": [
    {
      "url": "https://your-org.com/catalog/",
      "error": "HTTP 404: Not found"
    }
  ]
}
```

**Errors**: `403` insufficient permissions

---

## Notifications {#notification-channels}

### List channels

```
GET /api/notifications/channels
```

**Auth**: `Authorization: Bearer <jwt>` (requires `user:write`)

Returns the configured notification channels array.

### Create channel

```
POST /api/notifications/channels
```

**Auth**: `Authorization: Bearer <jwt>` (requires `user:write`)

**Request body**
```json
{
  "provider": "dashboard",
  "name": "Budget Alerts",
  "events": ["budget.*"],
  "targets": {
    "roles": ["admin"],
    "permissions": [],
    "users": ["user-uuid"]
  }
}
```

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `provider` | string | yes | Channel type: `smtp`, `ses`, `sendgrid`, `azure`, `google`, `webhook`, `slack`, `teams`, `pagerduty`, `discord`, `dashboard` |
| `name` | string | no | Friendly label shown in the UI |
| `events` | string[] | no | Event patterns routed to this channel (empty = all). Supports exact names, `*`, and prefix globs like `budget.*` |
| `targets` | object | no | `{ roles, permissions, users }` - who receives (empty = everyone). Controls inbox visibility for `dashboard` and recipient resolution for email channels; ignored for webhook/native channels |

Provider-specific fields (e.g. `host`, `apiKey`, `botToken`) pass through alongside these base fields.

**Response `201`**
```json
{
  "id": "abc-uuid",
  "provider": "dashboard",
  "name": "Budget Alerts",
  "events": ["budget.*"],
  "targets": { "roles": ["admin"] }
}
```

**Errors**: `400` invalid body (unknown provider, bad targets shape) · `403` insufficient permissions

### Delete channel

```
DELETE /api/notifications/channels/:id
```

**Auth**: `Authorization: Bearer <jwt>` (requires `user:write`)

**Response**: `204 No Content`

**Errors**: `404` channel not found · `403` insufficient permissions

### Get channel

```
GET /api/notifications/channels/:id
```

**Auth**: `Authorization: Bearer <jwt>` (requires `user:write`)

**Response `200`**
```json
{
  "id": "abc-uuid",
  "provider": "smtp",
  "name": "Admin Alerts",
  "host": "smtp.example.com",
  "port": 587,
  "fromAddress": "alerts@example.com",
  "fromName": "Routerly",
  "events": ["provider.error", "budget.exhausted"],
  "targets": { "roles": ["admin"] }
}
```

Secrets (API keys, passwords, tokens) are masked and shown as `null` when present in the channel config.

**Errors**: `404` channel not found · `403` insufficient permissions

### Update channel

```
PATCH /api/notifications/channels/:id
```

**Auth**: `Authorization: Bearer <jwt>` (requires `user:write`)

**Request body** (all fields optional):
```json
{
  "name": "Updated Name",
  "events": ["budget.*"],
  "targets": { "roles": ["admin"], "permissions": [], "users": [] },
  "host": "new-smtp.example.com",
  "port": 587,
  "password": "new_secret_password",
  "apiKey": "new_api_key"
}
```

- To **clear event filters**, send an empty array: `"events": []`
- To **clear targets**, send an empty object: `"targets": {}`
- Sending `null` for any non-secret optional field (e.g. `"targets": null`, `"username": null`) removes the field from the stored channel.
- **Secret fields** (passwords, API keys, tokens) are only updated when explicitly provided and non-empty. Omitting a secret field leaves it unchanged.

**Response `200`**
```json
{
  "id": "abc-uuid",
  "provider": "smtp",
  "name": "Updated Name",
  "host": "new-smtp.example.com",
  "port": 587,
  "fromAddress": "alerts@example.com",
  "events": ["budget.*"],
  "targets": { "roles": ["admin"] }
}
```

**Errors**: `404` channel not found · `400` invalid body · `403` insufficient permissions

### Test channel

```
POST /api/notifications/channels/:id/test
```

**Auth**: `Authorization: Bearer <jwt>` (requires `user:write`)

**Request body** (optional)
```json
{ "to": "override-recipient@example.com" }
```

**Response `200`**
```json
{ "ok": true, "message": "Test notification sent" }
```

**Errors**: `404` channel not found · `400` send failed (details in `message`)

### Notifications inbox {#notifications-inbox}

The in-app notification inbox is per-user, available to any authenticated dashboard user (no special permission required). Three gates decide whether an item reaches the caller:

1. **Audience** - the `targets` of the `dashboard` channel that created the item; no targeting means everyone.
2. **Permissions** - `auth.*` events need `audit:read`, `config.model_*` needs `model:read`, `config.router_*` needs `router:read`, `system.*` needs `settings:read`. Routing, provider and budget events are not gated.
3. **Routers** - an item whose `details.routerId` points at a router the caller cannot reach (by `routerIds` scope or membership) is hidden. Callers without a router scope see every router.

Users can also dismiss items individually (soft delete), which removes them from their personal inbox only.

#### List inbox items

```
GET /api/notifications/inbox?limit=50&page=1&pageSize=20&severity=all&category=&event=&unreadOnly=false&from=&to=
```

**Query params:**
- `limit` - max items in legacy flat-list response (1–200, default 50). When `page` is omitted, activates flat-list mode; presence of `page` switches to paginated mode.
- `page` - page number for paginated response (1-indexed, default 1)
- `pageSize` - items per page (1–100, default 20)
- `severity` - filter by severity: `info`, `warning`, `critical`, or `all` (default `all`)
- `category` - filter by event category: `routing`, `provider`, `budget`, `config`, `security`, `system`. Omit for all categories
- `event` - filter by event name substring (case-insensitive)
- `unreadOnly` - when `true`, returns only items the current user has not read
- `from` - start date (YYYY-MM-DD or ISO 8601 timestamp); when date-only, spans from 00:00
- `to` - end date (YYYY-MM-DD or ISO 8601 timestamp); when date-only, spans to 23:59:59

**Response `200` (flat-list mode when `page` omitted):**
```json
{
  "items": [
    {
      "id": "8f3c…",
      "event": "provider.error",
      "severity": "critical",
      "timestamp": "2026-06-24T12:00:00.000Z",
      "details": { "modelId": "openai/gpt-4o", "traceId": "e7b1…" },
      "read": false,
      "traceId": "e7b1…",
      "eventCount": 3
    }
  ],
  "unreadCount": 5,
  "enabled": true
}
```

Events emitted while serving the same request share a trace id and are folded into a single item: `traceId` carries that id and `eventCount` how many events it represents. `eventCount` is omitted when the item stands alone. The list never carries the folded sequence - fetch the item to get it.

**Response `200` (paginated mode when `page` is provided):**
```json
{
  "items": [ /* … */ ],
  "pagination": {
    "page": 1,
    "pageSize": 20,
    "totalRecords": 127,
    "totalPages": 7
  },
  "unreadCount": 5,
  "enabled": true
}
```

- `items` - notifications newest-first
- `unreadCount` - total unread count for the current user (independent of filters)
- `enabled` - `true` when at least one `dashboard`-provider channel is configured; `false` when the inbox is not yet initialized
- `pagination` - only in paginated mode (when `page` query param is present)

#### Get single notification

```
GET /api/notifications/inbox/:id
```

**Response `200`:**
```json
{
  "id": "8f3c…",
  "event": "provider.error",
  "severity": "critical",
  "timestamp": "2026-06-24T12:00:00.000Z",
  "details": { "modelId": "openai/gpt-4o", "latencyMs": 5000, "traceId": "e7b1…" },
  "read": false,
  "traceId": "e7b1…",
  "eventCount": 2,
  "events": [
    {
      "event": "routing.fallback_used",
      "severity": "info",
      "timestamp": "2026-06-24T11:59:58.000Z",
      "details": { "primaryModelId": "openai/gpt-4o", "fallbackModelId": "ollama/qwen2.5:3b" }
    },
    {
      "event": "provider.error",
      "severity": "critical",
      "timestamp": "2026-06-24T12:00:00.000Z",
      "details": { "modelId": "openai/gpt-4o", "latencyMs": 5000 }
    }
  ]
}
```

- `eventCount` - number of events folded into this item; `1` for a lone event
- `events` - the incident's sequence, oldest first. Present only when a second event correlated on the same `traceId`. The top-level `event`, `severity` and `details` mirror the most severe entry
- Only this endpoint returns `events`; the list endpoint stops at `traceId` and `eventCount`

**Errors**: `404` notification not found (does not exist, is not in the current user's inbox, or the caller lacks the permission or router scope the item requires)

#### Mark inbox items as read

```
POST /api/notifications/inbox/read
```

Marks inbox items as read for the current user. Provide either `ids` or `all`:

```json
{ "ids": ["8f3c…", "1a2b…"] }
```
```json
{ "all": true }
```

Returns `400` if neither is provided.

**Response `200`:**
```json
{ "updated": 2 }
```

All read operations are logged to the audit log as `notification:read` actions.

#### Mark inbox items as unread

```
POST /api/notifications/inbox/unread
```

Clears the current user's read mark on one or more notifications. Inverse of `/read`. Provide either `ids` or `all`:

```json
{ "ids": ["8f3c…"] }
```
```json
{ "all": true }
```

Returns `400` if neither is provided.

**Response `200`:**
```json
{ "updated": 1 }
```

All unread operations are logged to the audit log as `notification:unread` actions.

#### Delete (Dismiss) Inbox items

```
POST /api/notifications/inbox/delete
```

Dismisses (soft-deletes) one or more items from the current user's inbox only. Other users' copies of the same notification remain unaffected. Provide either `ids` or `all`:

```json
{ "ids": ["8f3c…", "1a2b…"] }
```
```json
{ "all": true }
```

Returns `400` if neither is provided.

**Response `200`:**
```json
{ "deleted": 2 }
```

**Important:** Deletion is **per-user only**. Global deletion is never performed. All delete operations are logged to the audit log as `notification:delete` actions.

### Test (legacy endpoint)

```
POST /api/notifications/test
```

```json
{ "channelId": "abc-uuid" }
```

Returns `200 OK` on success or an error with details. Prefer `POST /api/notifications/channels/:id/test`.

---

## MCP gateway

Connected MCP servers, gateways (endpoints offered to MCP clients), their secrets and the server catalog. See [MCP gateway](../concepts/mcp-gateway.md). Header, environment and secret values are never returned after creation: responses carry `headerNames`, `stdio.envNames` and, for secrets, a `snippet` only. Errors follow `{ error, message, fields? }`.

### MCP servers

| Method | Path | Permission | Notes |
|---|---|---|---|
| `GET` | `/api/mcp-servers` | `mcpgw:read` | List |
| `GET` | `/api/mcp-servers/:id` | `mcpgw:read` | `404 mcp_server_not_found` |
| `POST` | `/api/mcp-servers` | `mcpgw:manage` | Body `{ id, label, transport?: "http"\|"stdio" (default http), url (http), headers? (http), stdio: { command, args?, env? } (stdio), tools?, timeoutMs?, maxResponseBytes?, catalogId?, enabled? }`. `id` is `[a-z0-9-]{1,40}`, fixed. `409 mcp_server_exists`, `400 validation_failed` (also for a URL that is not `http`/`https`; every address is allowed: LAN, localhost, link-local; `url`/`headers` on a stdio server or `stdio` on an HTTP one), `422 mcp_stdio_unsupported_platform` (Windows). A server has no limits and no security profile |
| `PUT` | `/api/mcp-servers/:id` | `mcpgw:manage` | Partial body. `headers`: a `null` value keeps the stored value, names not listed are removed. `stdio`: `{ command?, args?, env? }`, what is not sent is kept, `env` works like `headers`. `transport` is fixed (`422`). `tools`: `{ "<tool>": { enabled, scope: "read"\|"write" } }`; a tool not listed is off |
| `DELETE` | `/api/mcp-servers/:id` | `mcpgw:manage` | `204`; the server also leaves every gateway that exposed it |
| `POST` | `/api/mcp-servers/:id/discover` | `mcpgw:manage` | Asks the upstream for its tools and stores them; `502 mcp_server_unreachable` (for a local server the message ends with the last stderr lines, variable values masked) |
| `POST` | `/api/mcp-servers/:id/test` | `mcpgw:manage` | Same connection, lists the tool names, stores nothing |
| `GET` | `/api/mcp-servers/oauth/redirect-uri` | `mcpgw:read` | `{ redirectUri, publicUrlWarning }`, built on the public URL |
| `POST` | `/api/mcp-servers/:id/oauth/start` | `mcpgw:manage` | `{ authorizationUrl, redirectUri, publicUrlWarning }`. `422 mcp_server_oauth_not_configured` (OAuth off), `502 mcp_server_oauth_discovery_failed` (server unreachable, no OAuth metadata, or the registration fails with no answer or a 429/5xx), `422 mcp_server_oauth_client_required` on `auth.clientId` (the authorization server was reached and has no dynamic registration, or refuses it) |
| `GET` | `/api/mcp-servers/oauth/callback` | public | Where the authorization server sends the browser back; the single-use `state` (10 minutes) names server and user. Redirects to the dashboard only: `/dashboard/mcp/servers/:id?oauth=connected` or `?oauth_error=state_invalid\|access_denied\|forbidden\|server_not_found\|exchange_failed` |
| `DELETE` | `/api/mcp-servers/:id/oauth` | `mcpgw:manage` | Forgets the authorization and revokes it: `{ removed, remoteRevoked }`; `removed: false` = there was no authorization |

**OAuth** ([how it works](../concepts/mcp-gateway.md#oauth)). `POST` and `PUT` accept `auth: { type: "oauth", clientId?, clientSecret?, scope? }`; `auth: null` turns it off. `clientSecret`: `null` keeps the stored one, omitted removes it. With `auth` set, an `Authorization` header is refused (`400 validation_failed`). Responses carry `auth` with `hasClientSecret` instead of the secret, and `oauth: { status: "not_connected"\|"connected"\|"reauth_required", issuer?, scopes?, connectedAt?, connectedBy?, expiresAt?, client? }`; never a token. `discover` and `test` answer `422 mcp_server_oauth_required` when the server is not authorized.

The view of a local server has `transport: "stdio"` and `stdio: { command, args, envNames }`: arguments are returned as written, variable values never. See [Transports](../concepts/mcp-gateway.md#transports).

### MCP gateways and secrets

| Method | Path | Permission | Notes |
|---|---|---|---|
| `GET` | `/api/mcp-gateways`, `/api/mcp-gateways/:id` | `mcpgw:read` | Secrets without hashes, each with `usage`: one `{ metric, window, value, current, remaining, resetsAt? }` per entry of `limits`, same order and shape as a [spend group](#spend-groups)'s. `404 mcp_gateway_not_found` |
| `POST` | `/api/mcp-gateways` | `mcpgw:manage` | `{ id, label, enabled?, access?: "secrets"\|"open", confirmOpen?, servers?: ["<server>"], exposes?: { "<server>": ["<tool>"] } }`. `servers` are the members of the gateway (each must be registered, else `422 mcp_server_not_found`); `exposes` may only name members (`422 mcp_gateway_server_not_member`). `access: "open"` needs `confirmOpen: true`, else `422 mcp_gateway_open_unconfirmed`. Exposed tools must be switched on at their server (`422 mcp_gateway_tool_not_on_server`, `422 mcp_server_not_found`). `409 mcp_gateway_exists` |
| `PUT` | `/api/mcp-gateways/:id` | `mcpgw:manage` | Partial body; switching to `open` needs `confirmOpen: true`. `servers` replaces the member list; a server that leaves it also leaves `exposes` |
| `PUT` | `/api/mcp-gateways/:id/servers/:serverId` | `mcpgw:manage` | Adds a registered server as a member with every tool off (`exposes[serverId] = []`); already a member: `200`, nothing changes. Returns the gateway. `404 mcp_server_not_found`, `404 mcp_gateway_not_found` |
| `DELETE` | `/api/mcp-gateways/:id/servers/:serverId` | `mcpgw:manage` | `204`; the server and its tool choices leave this gateway only (other gateways and the server itself stay; secret scopes are not touched). `404 mcp_gateway_server_not_member` |
| `DELETE` | `/api/mcp-gateways/:id` | `mcpgw:manage` | `204`; its secrets stop working |
| `POST` | `/api/mcp-gateways/:id/secrets` | `mcpgw:manage` | `{ name, expiresAt?, scope?: { "<server>": ["<tool>"] }, limits? }` → `201 { secret, value }`. `value` (`sk-rt-mcpgw-…`) is returned **once**; only its hash is stored. An `expiresAt` in the past is `400` |
| `PUT` | `/api/mcp-gateways/:id/secrets/:secretId` | `mcpgw:manage` | Name, expiry (`null` removes), scope (`null` removes), limits (`calls` only, `windowType` `period` or `rolling`; `[]` removes; another metric or window type, a value ≤ 0 or a `rollingAmount` that is not a positive integer is `400` with `fields`). Returns the secret with `usage` |
| `DELETE` | `/api/mcp-gateways/:id/secrets/:secretId` | `mcpgw:manage` | Revokes: the next request with it is refused (`404 mcp_gateway_secret_not_found`) |

### Catalog

| Method | Path | Permission | Notes |
|---|---|---|---|
| `GET` | `/api/mcp-catalog` | `mcpgw:read` | Known servers: URL, headers to fill (with instructions), suggested tools, `verified { at, how, toolsSeen }` |
| `POST` | `/api/mcp-catalog/verify` | `mcpgw:manage` | Body `{ id? }`. Reaches the entries with the gateway's own `discoverTools` and returns `[{ id, ok, toolsSeen?, error? }]`. Entries that need a header value are not probed; for OAuth entries only the sign-in discovery is checked |

### The gateway endpoint

`POST /mcp/gateways/:id` (Streamable HTTP, stateless, protocol format; not under `/api`). The `endpoint` field of a gateway is absolute: the configured `publicUrl`, or when it is not set the address the API request reached Routerly on (same rule as `detectedUrl`). `Authorization: Bearer <secret>` or a personal MCP token with `mcpgw:use`; no credential only on an open gateway. `401` for any wrong credential (same body), `404` for an unknown or disabled gateway.

Audit actions: `mcp-server:create|update|delete|discover|test|tool|oauth-start|oauth-connect|oauth-disconnect|oauth-reauth-required`, `mcp-gateway:create|update|delete|access|server-add|server-remove|secret-create|secret-update|secret-revoke|auth`, `mcp-catalog:verify`. Calls are activity events with `gatewayId`, `serverId`, `secretId`/`secretName` or `anonymous`, outcome and duration, visible in the [Usage timeline](#timeline) (`kind: mcp`).

## Integrations

Export Routerly metrics to external monitoring systems (Prometheus, OpenTelemetry, Datadog, Grafana Cloud, InfluxDB, Webhooks).

### List integrations

```
GET /api/integrations
```

**Auth**: `Authorization: Bearer <jwt>` (requires `settings:write`)

**Response `200`**
```json
{
  "integrations": [
    {
      "id": "int-uuid",
      "type": "prometheus",
      "enabled": true,
      "name": "Prometheus",
      "authToken": null
    },
    {
      "id": "int-uuid2",
      "type": "otel",
      "enabled": true,
      "name": "OpenTelemetry",
      "endpoint": "http://localhost:4318",
      "protocol": "http",
      "headers": {}
    }
  ]
}
```

The response is an array. Stored secrets (`authToken`, `apiKey`, `token`, `secret`) and header values are returned as `********`.

**Errors**: `403` insufficient permissions

### Get integration

```
GET /api/integrations/:id
```

**Auth**: `Authorization: Bearer <jwt>` (requires `settings:write`)

**Response `200`** (example: Datadog integration)
```json
{
  "id": "int-uuid",
  "type": "datadog",
  "enabled": true,
  "name": "Datadog Production",
  "apiKey": null,
  "site": "datadoghq.com"
}
```

Stored secrets are returned as `********`.

**Errors**: `404 integration_not_found` · `403` insufficient permissions

### Create integration

```
POST /api/integrations
```

**Auth**: `Authorization: Bearer <jwt>` (requires `settings:write`)

**Request body** - per-type examples:

**Prometheus** (pull, optional auth)
```json
{
  "type": "prometheus",
  "name": "Prometheus",
  "authToken": "secret-token-123"
}
```

**OpenTelemetry** (push)
```json
{
  "type": "otel",
  "name": "OpenTelemetry Collector",
  "endpoint": "http://localhost:4318",
  "protocol": "http",
  "headers": {
    "Authorization": "Bearer otel-token"
  }
}
```

**Datadog** (push)
```json
{
  "type": "datadog",
  "name": "Datadog",
  "apiKey": "dd_api_key_123",
  "site": "datadoghq.com"
}
```

Site options: `datadoghq.com` (US East), `datadoghq.eu` (EU), `us3.datadoghq.com`, `us5.datadoghq.com`, `ddog-gov.com` (GovCloud).

**Grafana Cloud** (push, Prometheus remote_write)
```json
{
  "type": "grafana",
  "name": "Grafana Cloud",
  "url": "https://prometheus-blocks-prod-us-central1.grafana.net/api/prom/push",
  "username": "123456",
  "apiKey": "glc_api_key_123"
}
```

**InfluxDB** (push, v2)
```json
{
  "type": "influxdb",
  "name": "InfluxDB",
  "url": "http://localhost:8086",
  "token": "my-token",
  "org": "routerly",
  "bucket": "metrics"
}
```

**Webhook** (push)
```json
{
  "type": "webhook",
  "name": "Webhook",
  "url": "https://example.com/metrics",
  "secret": "signing-secret",
  "headers": {
    "X-Custom-Header": "value"
  }
}
```

Webhook requests are signed with HMAC-SHA256 using the `secret` field; the signature is sent in the `X-Routerly-Signature` header (format: `sha256=<hex>`).

**Response `201`**
```json
{
  "id": "int-uuid",
  "type": "otel",
  "enabled": true,
  "name": "OpenTelemetry Collector",
  "endpoint": "http://localhost:4318",
  "protocol": "http",
  "headers": {}
}
```

**Errors**: `400 validation_failed` with `fields[]` · `409 integration_exists` (a second Prometheus integration) · `403` insufficient permissions

### Update integration

```
PATCH /api/integrations/:id
```

**Auth**: `Authorization: Bearer <jwt>` (requires `settings:write`)

**Request body** (all fields optional):
```json
{
  "name": "Updated Name",
  "enabled": false,
  "apiKey": "new-api-key"
}
```

- To enable/disable: set `"enabled": true` or `"enabled": false`
- A secret is replaced only by a non-empty value; omitted, empty or `********` keeps the stored one.
- `null` removes an optional secret (Prometheus `authToken`, Webhook `secret`). A required one cannot be removed (`400 validation_failed`).
- A body with only `enabled` and/or `traces` checks only those, so an integration saved with an invalid value can still be switched. Any other change validates the whole resulting integration.
- `headers` replaces the whole set; a value of `********` keeps the stored value of that header.
- `/metrics` follows the first Prometheus integration, and `metricsEnabled` / `prometheusAuthToken` in `/api/settings` are kept equal to it.
- With an API or MCP token, a change that gives new access to `/metrics` (a new bearer, or no bearer) answers `403 token_forbidden_for_api_token`: use a signed-in session.
- Per-type config fields (endpoint, protocol, url, etc.) can be updated individually

**Response `200`**
```json
{
  "id": "int-uuid",
  "type": "otel",
  "enabled": false,
  "name": "Updated Name",
  "endpoint": "http://localhost:4318",
  "protocol": "http"
}
```

**Errors**: `404 integration_not_found` · `400 validation_failed` with `fields[]` · `403` insufficient permissions

### Delete integration

```
DELETE /api/integrations/:id
```

**Auth**: `Authorization: Bearer <jwt>` (requires `settings:write`)

**Response**: `204 No Content`

**Errors**: `404 integration_not_found` · `403` insufficient permissions

### Test integration

```
POST /api/integrations/:id/test
```

**Auth**: `Authorization: Bearer <jwt>` (requires `settings:write`)

Tests the saved configuration. For Prometheus (pull-based) it only reports whether the endpoint is on. For the push types it sends a real request and waits at most 10 seconds.

**Response `200`** (success or failure of the destination)
```json
{ "ok": false, "code": "http_error", "status": 502, "message": "Webhook returned HTTP 502" }
```

`code` is one of `metrics_enabled`, `disabled`, `reachable`, `accepted`, `key_valid`, `key_invalid`, `unauthorized`, `forbidden`, `not_found`, `http_error`, `timeout`, `unreachable`. `status` is the HTTP status of the destination when it answered. `message` is the English text printed by the CLI.

**Errors**: `404 integration_not_found` · `403` insufficient permissions

### Metrics pushed

All push-type integrations (OpenTelemetry, Datadog, Grafana, InfluxDB, Webhook) send the following metrics every 60 seconds:

| Metric | Type | Labels/Dimensions | Description |
|--------|------|-------------------|-------------|
| `routerly_requests_total` | Counter | `router`, `model` | Total request count |
| `routerly_tokens_total` | Counter | `type` (`input`, `output`, `cached` = cache reads, `cache_write`), `router`, `model` | Total tokens. `cached` and `cache_write` are parts of `input` and appear only where the provider reported them |
| `routerly_cost_usd_total` | Gauge | `router`, `model` | Estimated USD cost |
| `routerly_request_duration_p50_ms` | Gauge | `router` | Median request latency |
| `routerly_request_duration_p95_ms` | Gauge | `router` | 95th percentile latency |
| `routerly_budget_used_ratio` | Gauge | `router` | Budget consumption (0–1) |

Each integration type sends these metrics in its native format (OTLP, Datadog Series API, Prometheus remote_write, InfluxDB line protocol, JSON webhook).

The Prometheus endpoint `/metrics` also serves `routerly_fallbacks_total` (Counter, `router`, `model`, `quota`): the requests answered by a fallback model after the primary failed, since the service started; a fallback that fails too is not counted. `quota` is `true` when the fallback model is a [quota model](../concepts/routing.md#quota-models-last-quotalastresort). The count restarts at zero with the service; the push integrations do not send it yet. `get_metrics_snapshot` returns the same counts as `fallbacks` (`model`, `quota`, `value`).

### Trace export

Metrics answer "how much"; traces answer "why this model". An `otel` or `webhook`
integration can also receive one export per proxied request:

```json
{
  "traces": { "enabled": true, "sampleRate": 0.1 }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `enabled` | boolean | Off by default. Unlike the 60s metric push, trace export costs one outbound request per proxied request. |
| `sampleRate` | number | `0`–`1`, share of traces exported. Omit for every trace. |

Accepted by `POST /api/integrations` and `PATCH /api/integrations/:id`, on `otel`
and `webhook` only: Datadog, Grafana and InfluxDB are metric-only write paths and
reject the field. A settings write takes effect immediately (the export path
caches the integration list for 30 seconds otherwise).

**OpenTelemetry** — OTLP/HTTP JSON to `<endpoint>/v1/traces`, native spans:

- one `routerly.request` server span per request, carrying `routerly.trace_id` and `routerly.router_id`
- one `routerly.<phase>` internal child span per pipeline phase (`routerly.routing.prepare`, `routerly.routing.execute`, …)
- every trace entry as a span event on its phase, named after the entry (`router:result`), with `routerly.panel`, `routerly.module` and the entry details as attributes (values over 4096 chars are truncated)

Span ids are derived from the trace id, so a retried export overwrites instead of duplicating.

**Webhook** — the signed envelope used by the metric push, with the trace as body:

```json
{
  "source": "routerly",
  "type": "trace",
  "timestamp": "2026-08-02T19:37:33.485Z",
  "trace": {
    "id": "018f3c2a-4b5d-7e8f-9012-34567890abcd",
    "routerId": "7a1f9a3b-...",
    "entries": [
      { "phase": "routing.prepare", "module": "router", "panel": "router-response", "message": "router:result", "details": { }, "at": 1785700142000 }
    ]
  }
}
```

Prompts and answers are included only for routers with `traceContent: true`.
An export failure is never surfaced on the proxy path: the request that produced
the trace is unaffected.

---

## Audit log

### List audit entries

```
GET /api/audit
```

**Auth**: `Authorization: Bearer <jwt>` (requires `audit:read`)

Returns paginated audit log entries. Requires `audit:read` permission.

**Query parameters:**

| Parameter | Type | Description |
|-----------|------|-------------|
| `userId` | string | Filter by user ID or email (substring match on email) |
| `action` | string | Filter by action substring (e.g. `model:create`) |
| `result` | string | Filter by result: `success`, `forbidden`, or `error` |
| `from` | string | Start timestamp (ISO 8601) |
| `to` | string | End timestamp (ISO 8601) |
| `page` | number | Page number (default: 1) |
| `pageSize` | number | Entries per page (default: 50, max: 200) |
| `withChanges` | `true` | Only entries that carry `details.changes` |
| `routerId` | string | Only router entries (`router:*`) about this router |

**Response** `200`

```json
{
  "entries": [
    {
      "id": "uuid",
      "timestamp": "2026-06-25T13:03:26.767Z",
      "userId": "uuid",
      "email": "admin@example.com",
      "endpoint": "POST /api/models",
      "action": "model:create",
      "result": "success",
      "details": { "id": "my-model" }
    }
  ],
  "pagination": {
    "page": 1,
    "pageSize": 50,
    "totalRecords": 142,
    "totalPages": 3
  }
}
```

**Errors**: `403` insufficient permissions

A user assigned to some routers sees `details.changes` only on entries of those routers; the other router entries stay listed without `changes`.

### Get one audit entry

```
GET /api/audit/:id
```

**Auth**: requires `audit:read` (admin and read-only roles; operator gets `403`; an API token needs the scope). A user assigned to some routers gets `404` for entries of other routers.

The configuration writes `PUT /api/routers/:id`, `PATCH /api/routers/:id/guardrails`, `PUT /api/routers/:id/profiles`, `PATCH /api/profiles/:id` and `PUT /api/settings` record what changed and answer with `changeId` (the entry id) when something did; a save with no differences has neither.

```json
{
  "id": "uuid",
  "timestamp": "2026-12-06T10:00:00.000Z",
  "email": "admin@example.com",
  "endpoint": "PUT /api/routers/r1",
  "action": "router:update",
  "result": "success",
  "details": {
    "id": "r1",
    "via": "api_token",
    "tokenId": "token-id",
    "changes": [{ "field": "timeoutMs", "before": 30000, "after": 60000 }]
  },
  "revert": { "fields": ["timeoutMs"], "skipped": [], "requires": ["router:write"] },
  "revertedBy": []
}
```

`revert` tells, without trying, what [undoing the entry](#undo-a-configuration-change) does: `fields` are put back, `skipped` (`{ field, reason: "redacted" | "not_revertible" }`) are not, `requires` lists every permission the write route asks for those fields (`router:write`, `profiles:manage` or `settings:write`; plus `optimizers:manage` for `optimizers`, `optimizersEnabled`, `compactor`, `rewrite`, `inhibitCacheRewrites`; `notification:write` for a router's `notifications`; `trace:capture` for `traceContent` and `traceContentRetentionHours`). An entry that cannot be undone has empty lists, `reason: "config_change_not_revertible"` and `message`. `revertedBy` lists the ids of the entries the caller can see that undid this one (`details.revertOf`); it does not say the undo is still possible (that is the `409` of the revert).

`via` is `session`, `api_token` or `mcp`; `tokenId` is the token's id, never its value. Secret settings (`notifications`, `integrations`, `prometheusAuthToken`, `sso`) appear as `{ "field": "notifications", "redacted": true }` with no values; router tokens and members are never recorded.

**Errors**: `403` insufficient permissions, `404` unknown entry or not in the caller's router scope

### Undo a configuration change

```
POST /api/audit/:id/revert
```

Puts back the `before` values of an entry that carries `changes`. The request is rebuilt and sent to the route that made the change (`PUT /api/routers/:id`, `PUT /api/routers/:id/profiles`, `PATCH /api/profiles/:id`, `PUT /api/settings`) as the caller, so validation, router scope and the extra permissions of that route (`optimizers:manage`, `trace:capture`, `notification:write`) are those of the original write. The undo is a new entry with `details.revertOf` set to the undone entry, and can itself be undone. An optional body `{ "confirmDisableSecurity": true }` is needed when the undo switches a router's security off, and `{ "confirmDataLoss": true }` when the undo of a settings change makes the usage retention stricter (the undo restores the setting, not the records the sweep deleted since).

**Auth**: `router:write`, or `settings:write`, or `profiles:manage` to enter; the route then needs what the write needs (an operator undoes a router change but gets `403` on a settings entry, a read-only role gets `403`). A user assigned to some routers gets `403 router_not_assigned` for an entry of another router. An API token needs the scope and acts with the owner's role; MCP, session and token callers all go through the same check.

```json
{ "revertOf": "entry-id", "changeId": "new-entry-id", "reverted": ["name", "timeoutMs"], "skipped": [{ "field": "notifications", "reason": "redacted" }] }
```

Fields recorded without values (`redacted`) and fields the write route cannot set are listed in `skipped`; the others are undone. A field that was absent goes back to absent: the write routes accept `null` to clear a field that was never set (`routingModelId`, `fallbackRoutingModelIds`, `policies`, `rankingAlgorithm`, `rankingDecision`, the switches, and on `PUT /api/settings` the optional ones: `metricsEnabled`, `publicUrl`, `requireMfa`, `providerRepos`, `usageRetention`, `traceContentRetentionHours`; `port`, `host`, `dashboardEnabled`, `logLevel` and `channel` still answer 400 to `null`, so a first-time `channel` is listed in `skipped`); leaving the field out still keeps it.

**Errors**: `403` insufficient permissions or router not assigned; `404` unknown entry; `409 config_change_conflict` when a changed field no longer holds the value the entry left (`fields` lists `field`, `expected`, `current`), or the router or profile was removed since; `422 config_change_not_revertible` for an entry without `changes`, of another action, failed, or with only redacted fields; any other refusal of the write route (`400` unknown model, provider or channel that was removed since, `404 profile_not_found`, `422 security_disable_unconfirmed`, `422 data_loss_unconfirmed`) is returned as it is with `revertOf` added, and nothing is written. Of two simultaneous undos of one entry, one answers `200` and the other `409`.

---

## System

### Resilience state

```
GET /api/resilience
```

Requires `resilience:read` (admin only among the built-in roles; operator and viewer get `403`; a custom role needs the permission explicitly). The live breaker and cooldown state, one entry per connection or model:

```json
{
  "entries": [
    {
      "key": { "level": "connection", "id": "anthropic" },
      "state": "open",
      "lastFault": "rate-limit",
      "failureCount": 1,
      "openedAt": 1700000000000,
      "cooldownUntil": 1700000600000,
      "reason": "provider-limit",
      "window": "unified-5h",
      "origin": "provider"
    }
  ],
  "generatedAt": 1700000100000
}
```

`reason`, `window` and `origin` are present only on a pause started by a provider limit (ROUT-1200): `reason` is `provider-limit`, `window` names the rejected quota window (`unified-5h`, a family window such as `unified-7d_opus`, ...), and `origin` says what set the end — `provider` (the provider's own reset), `retry-after` (the `Retry-After` header won) or `backoff` (no provider data: 30 s doubled on every consecutive fault up to 15 min). The MCP tool `get_model_health` returns the same list under `resilience` when its token holds `resilience:read`.

#### Reset resilience state

```
POST /api/resilience/reset
```

Requires `resilience:manage` (admin only among the built-in roles; operator, viewer and a token without the permission get `403`). Body `{}` resets every entry; `{ "level": "connection" | "model", "id": "<id>" }` resets one key (both or neither, else `400`). Answer `{ "ok": true }`.

`includeModels: true` (only with `level: "connection"`, else `400`; every `400` is `{ "error": "validation_failed", "message", "fields": [{ "path", "message" }] }`, with `path` `includeModels` for this case) also ends the provider-limit pauses of the models of that connection: only the pause of each model is removed, a lockout or breaker of another cause on the same model stays, and models of other connections are untouched. The answer is then `{ "ok": true, "modelIds": ["..."] }` with the models whose pause ended (sorted, `[]` when none), and the audit entry `resilience:reset` carries `modelIds`. Without `includeModels` the answer and the behaviour are unchanged (the model pauses stay). The MCP tool `resume_connection` sends `includeModels: true`.

### Get provider health

```
GET /api/health/providers
```

Requires `report:read` (admin, operator and read-only roles; a role without it gets `403`). One entry per model, computed from the usage the caller can see over the last five minutes (errors) and the last hour (requests, p95 latency). Each entry carries `status` (`healthy`, `degraded`, `unavailable`, `nodata`), `errorRate`, `p95LatencyMs`, `requestsLastHour`, `lastSuccessAt`, the live breaker fields (`circuitState`, `cooldownUntil`, `lockoutUntil`) and `toolRequests`:

```json
{
  "modelId": "gpt-4o",
  "status": "healthy",
  "errorRate": 0.02,
  "toolRequests": { "total": 8, "errors": 1, "errorRate": 0.125, "status": "degraded" }
}
```

`toolRequests` covers requests that carried tools in the same window. `null` means there was no such request (no data, not a 0% error rate). The MCP tool `get_model_health` returns the same numbers.

### Get system info

```
GET /api/system/info
```

No authentication required, but the response has two levels. Without a valid `Authorization: Bearer` (or with an invalid/expired one) only `{ "version", "channel" }` is returned — enough for the login page. With a valid session or API token the full payload below is returned.

**Response (authenticated):**
```json
{
  "version": "0.2.0",
  "nodeVersion": "v22.0.0",
  "platform": "darwin",
  "configDir": "/Users/you/.routerly/config",
  "dataDir": "/Users/you/.routerly/data",
  "uptimeSeconds": 3600,
  "channel": "current",
  "rawChannel": "current",
  "host": "0.0.0.0",
  "port": 3000,
  "isDocker": false,
  "updateInfo": {
    "available": true,
    "currentVersion": "0.2.0",
    "latestVersion": "0.3.0",
    "channel": "current",
    "releaseUrl": "https://github.com/Inebrio/Routerly/releases/tag/v0.3.0",
    "checkedAt": "2026-06-09T10:00:00.000Z"
  }
}
```

`host` and `port` are the address the service listens on: `port` follows `ROUTERLY_PORT` when set, so it can differ from `port` in `GET /api/settings` (the persisted value). `updateInfo` is `null` if no check has completed yet (first 24 hours after boot). `isDocker` is `true` when the service is running inside a Docker container. `channel` is the stored value as-is; `rawChannel` is kept for compatibility and always equals `channel` — neither is ever silently substituted, so a persisted value is reported back verbatim rather than corrected (see [Update Settings](#update-settings)).

---

### Force update check

```
GET /api/system/update-check
```

Requires authentication. Forces an immediate check against the GitHub Releases API and returns the result. This also updates the cached value returned by `GET /api/system/info`.

**Response:** same shape as `updateInfo` above (`UpdateInfo` object). `status` is `ok`, `disabled`, `no_channel` (the configured channel is not a release channel, e.g. `custom`: no request is made) or `error`; on `error`, `errorCode` is `channel_not_found`, `rate_limited` or `network` and `error` holds an English message.

```json
{
  "available": false,
  "currentVersion": "0.2.0",
  "latestVersion": "0.2.0",
  "channel": "current",
  "checkedAt": "2026-06-09T12:34:56.000Z",
  "status": "ok"
}
```

`status` is `ok` when the channel was compared, `disabled` when update checking is off on this instance (non-production run or `ROUTERLY_DISABLE_UPDATE_CHECK=true`; no request is made and `checkedAt` is empty), or `error` when the request failed (the reason is in `error`, `latestVersion` is empty and `available` is `false`). `currentVersion` is always the installed version.

---

### Trigger in-app update

```
POST /api/system/update
```

**Admin only.** Downloads and installs the latest version on the active channel and restarts the service. The response is returned immediately (202); the update runs in the background.

**Constraints:**
- Returns `403` if the caller is not an admin, or calls with an access token whose scope lacks `settings:write`.
- Returns `403` if the service is running inside Docker (`ROUTERLY_DOCKER=1`). Pull the new image instead.
- Returns `400` if the service is running on Windows. Run the installer manually.

**Response `202`:**
```json
{ "message": "Update started. The service will restart shortly." }
```

Poll `GET /health` to detect when the service has restarted. The CLI command `routerly update run` does this automatically.

---

## Personal MCP surface

Every user manages their own [MCP](../concepts/mcp.md) tokens and sees the
tools those tokens expose. These routes live under `/api/me`: they act on the
caller and require no permission beyond a valid dashboard session. This is
distinct from the `/mcp` protocol surface itself (see
[Service: MCP server](../service/endpoints.md#mcp-server)), which is
authenticated by an MCP token rather than a JWT.

### List my tools

```
GET /api/me/mcp-tools
```

**Auth**: `Authorization: Bearer <jwt>` (no permission needed; `api` tokens get `403`, like every `/api/me*` route but `GET /api/me`)

Without parameters, returns the tools the caller's permissions open; `access`
says which of their MCP tokens can use each one: `every-token`, or
`scoped-token` for tools that change configuration
([write scope](../concepts/mcp.md#write-scope)). `alsoAllowed` is present when
other permissions open the tool too.

With `?tokenId=<id>` of one of the caller's MCP tokens, returns exactly what
`tools/list` answers to that token.

**Errors** (with `tokenId`): `404 token_not_found` (unknown, not yours, or not an MCP token) · `422 token_expired`

**Response `200`:**
```json
[
  {
    "name": "list_models",
    "scope": "read",
    "description": "List the models configured on this Routerly gateway (id, provider, context window). No secrets are returned.",
    "sourceModule": "catalog.registry",
    "permission": "model:read",
    "access": "every-token"
  },
  {
    "name": "update_router_config",
    "scope": "write",
    "description": "Change the configuration of one router: models, routingModelId, fallbackRoutingModelIds, policies, keepModelInToolLoop, quotaPriority, optimizersEnabled, optimizers, compactor, callConfig. ...",
    "sourceModule": "config.store",
    "permission": "router:write",
    "access": "scoped-token"
  }
]
```

`sourceModule` is the internal DI token key of the module backing the tool
(e.g. `catalog.registry`, `config.store`). A tool is only present when its
backing module is bootstrapped on this instance; a module that is not running
removes its tools from the list entirely.

### Personal access tokens

One kind of token for both uses: `audience: "api"` (`sk-rt-api-…`, accepted by the
management API and the CLI) and `audience: "mcp"` (`sk-rt-mcp-…`, accepted only by
[`/mcp`](#personal-mcp-surface)). A token acts as its owner; the effective
permissions are the token's scope (when it has one) intersected with the
owner's **current** role, so a demotion narrows the token at once. Only the
SHA-256 hash is stored; the raw value is returned once, at creation, and never
appears in logs or in the audit.

Errors use the management contract `{ "error": "<code>", "message": "…", "fields"?: [{ "path", "message" }] }`.
Codes: `validation_error`, `token_expiry_required`, `token_expiry_past`,
`token_expiry_too_far`, `token_scope_exceeds_owner`, `token_name_taken`,
`token_not_found`, `user_not_found`, `token_forbidden_for_api_token`. Their
answers also carry `params` (`days`, `permissions`, `name`), see
[Management API errors](./errors.md).

#### List my tokens

```
GET /api/me/access-tokens
```

**Auth**: `Authorization: Bearer <jwt>`

**Response `200`:**
```json
[
  {
    "id": "2f1c0b8a-6d4e-4a2f-9f10-0b3f1c8e77aa",
    "name": "ci",
    "audience": "api",
    "tokenSnippet": "sk-rt-api-8f3c",
    "createdAt": "2026-07-01T09:12:00.000Z",
    "lastUsedAt": "2026-07-31T18:40:12.000Z",
    "expiresAt": "2026-10-01T00:00:00.000Z",
    "permissions": ["model:read", "router:read"]
  }
]
```

The hash never leaves the service: `tokenSnippet` is the display identity.
`lastUsedAt`, `expiresAt` and `permissions` are absent when unset (no scope
means every permission the owner holds; an `mcp` token without a scope cannot
use [write tools](../concepts/mcp.md#write-scope)). `legacyWriteTools` lists the
write tools an unscoped `mcp` token created before that rule keeps; it is set
only by the upgrade and cannot be sent on create. `lastUsedAt` is refreshed at most
once a minute per token, so a busy token shows the time of its last use within
that minute. The same holds for router and experiment tokens and for MCP
gateway secrets.

#### Create my token

```
POST /api/me/access-tokens
```

**Auth**: `Authorization: Bearer <jwt>`

```json
{
  "name": "ci",
  "audience": "api",
  "expiresAt": "2026-10-01T00:00:00.000Z",
  "permissions": ["model:read", "router:read"]
}
```

**Fields:**
- `name` - 1 to 60 characters, unique among the caller's tokens (required)
- `audience` - `"api"` or `"mcp"` (required)
- `expiresAt` - ISO 8601 instant. **Required for `api`**: in the future and at most 365 days away. Optional for `mcp` (omitted = never expires)
- `permissions` - non-empty subset of the permissions the caller holds. **Required for `api`**, optional for `mcp` (without it an `mcp` token only reads)

**Response `201`:** the token record plus `token`, the raw value. **This is
the only time it is returned.**

**Errors**: `400 validation_error` (bad body, empty or unknown permission, `api` without scope) · `403 token_scope_exceeds_owner` (`fields` lists the permissions not held) · `409 token_name_taken` · `422 token_expiry_required | token_expiry_past | token_expiry_too_far`

An `api` token may not reach `/api/auth/*` or any `/api/me*` route except
`GET /api/me` (which also returns `tokenExpiresAt`): it cannot mint tokens,
change credentials or touch two-factor authentication (`403 token_forbidden_for_api_token`).
The same holds in user management: see [Users](#users).
A credential issued with a token (router or experiment key, MCP gateway secret,
also through a copy or a configuration import) ends no later than the token: an
earlier `expiresAt` is kept, a later or missing one is set to the token's. Editing
a gateway secret with a token can shorten its expiry, or extend it up to the
token's own. A token without an expiry sets no limit.
A token also grants no more than it holds, and what needs no credential is opened
from a session:

- creating or editing an MCP gateway secret needs `mcpgw:use` as well as
  `mcpgw:manage` (`403 forbidden`);
- with a token, a gateway cannot be switched to `open`, and an open gateway cannot
  be turned back on or offer more tools (`403 token_forbidden_for_api_token`);
  renaming, narrowing, disabling and closing it are allowed;
- with a token, a new `/metrics` bearer cannot be set, and `/metrics` cannot be
  turned on or left without a bearer, through `/api/settings` or
  `/api/integrations` (`403 token_forbidden_for_api_token`); turning it off is
  allowed.

Every request made with a token writes an audit entry (`access_token:use`)
with the token's name; creation and revocation are audited as
`access_token:create` and `access_token:revoke`. The service logs a warning
at startup and every 24 hours for tokens expiring within 7 days.

#### Revoke my token

```
DELETE /api/me/access-tokens/:id
```

**Auth**: `Authorization: Bearer <jwt>`

**Response `204`**, no body. Revocation is immediate: anything using that
token gets `401` on its next call. Only the caller's own tokens are visible
here, so another user's id is reported as not found.

**Errors**: `404 token_not_found`

#### Deprecated: `/api/me/mcp-tokens`

`GET`, `POST` and `DELETE /api/me/mcp-tokens[/:id]` still work, as aliases of the
routes above fixed to `audience: "mcp"` (a `POST` ignores any `audience` or
`permissions` it does not need). They are deprecated and will be removed in a
later release; use `/api/me/access-tokens`.

