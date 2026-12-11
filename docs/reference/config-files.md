---
title: Config Files
sidebar_position: 1
---

# Config files

Routerly stores all configuration as JSON files. The exact location depends on the **installation scope** chosen at install time. Files are written atomically and are human-readable.

The service reads the root directory from the `ROUTERLY_HOME` environment variable (set automatically by the installer in the daemon unit). If the variable is not set, it falls back to `~/.routerly/`.

## Directory layout

### User scope (default)

Everything lives under the installing user's home directory.

```
~/.routerly/
├── app/               # Service binary (managed by installer)
├── config/
│   ├── settings.json     # Global settings
│   ├── models.json       # Registered LLM models
│   ├── routers.json     # Routers, routing, budgets, tokens
│   ├── users.json        # User accounts
│   ├── roles.json        # Custom roles and permissions
│   ├── modules.json      # Which modules are enabled
│   ├── profiles.json     # Routing profiles
│   ├── connections.json  # Provider connections
│   ├── instances.json    # Model instances
│   ├── experiments.json  # A/B tests, their variants and tokens
│   ├── spend-groups.json # Spend groups: shared limits over several routers
│   ├── spend-limits.json # Spend limits: per user and per model
│   └── secret            # JWT signing key (mode 0600, keep safe)
└── data/
    ├── usage.ndjson     # Usage records (append-only NDJSON)
    ├── notifications.json # Notification inbox
    ├── audit.json        # Audit log
    ├── tool-loop.json    # Models and efforts remembered per tool-call turn (keepModelInToolLoop, fixedEffortPerTask; one hour sliding)
    ├── reasoning-replay.json # Model reasoning handed back on later turns; contains conversation text (24 hours, mode 0600)
    ├── quota-alert-state.json # Last hour notified by the quota token alert, per router
    ├── usage-alert-state.json # Consumption alerts already notified and still over, per router
    ├── provider-limits.json # Provider quota readings and declared pauses per connection, kept across restarts (mode 0600)
    └── update-announcement.json # Last update alert announced (RA-15)
```

### System scope

Service config and data move to a system-wide directory; the CLI auth tokens remain per-user.

| Platform | Service config & data directory |
|----------|---------------------------------|
| Linux    | `/var/lib/routerly/`            |
| macOS    | `/Library/Application Support/Routerly/` |
| Windows  | `C:\ProgramData\Routerly\`      |

```
/var/lib/routerly/          # (Linux example; see table above for other platforms)
├── config/
│   ├── settings.json
│   ├── models.json
│   ├── routers.json
│   ├── users.json
│   ├── roles.json
│   ├── modules.json
│   ├── profiles.json
│   ├── connections.json
│   ├── instances.json
│   ├── experiments.json
│   ├── spend-groups.json
│   ├── spend-limits.json
│   └── secret              # JWT signing key (mode 0600)
└── data/
    ├── usage.ndjson
    ├── notifications.json
    ├── audit.json
    ├── tool-loop.json
    ├── reasoning-replay.json
    ├── quota-alert-state.json
    ├── usage-alert-state.json
    ├── provider-limits.json
    └── update-announcement.json
```

### CLI auth tokens (always per-user)

Regardless of install scope, each user's CLI credentials are stored in their own home directory, never in the system directory:

```
~/.routerly/
└── cli/
    └── config.json         # Saved accounts, JWT tokens, refresh tokens (mode 0600)
```

---

## settings.json

Global service configuration.

```json
{
  "port": 3000,
  "host": "0.0.0.0",
  "dashboardEnabled": true,
  "logLevel": "info",
  "publicUrl": "https://routerly.example.com",
  "channel": "current",
  "notifications": {
    "channels": [],
    "notificationRules": [],
    "cooldowns": {}
  }
}
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `port` | `number` | `3000` | TCP port the service listens on |
| `host` | `string` | `"0.0.0.0"` | Bind address. Use `127.0.0.1` behind a reverse proxy |
| `dashboardEnabled` | `boolean` | `true` | Enable or disable the web dashboard |
| `logLevel` | `string` | `"info"` | Log verbosity: `"fatal"`, `"error"`, `"warn"`, `"info"`, `"debug"`, `"trace"` |
| `publicUrl` | `string` | not set | Address clients use to reach the gateway (connection snippets, MCP gateway endpoints, SSO and OAuth redirects). When not set, the snippets and gateway endpoints use the address the request reached Routerly on (honouring a reverse proxy's `X-Forwarded-Proto`/`X-Forwarded-Host`); SSO and OAuth redirects fall back to `http://localhost:3000`. `GET /api/settings` returns that detected address as `detectedUrl`. Installs before 0.6.2 stored `"http://localhost:3000"` by default: the service removes that exact value once at upgrade (`settings.json` backed up), any other value is kept |
| `channel` | `string` | `"current"` | Update channel: `"latest"`, `"current"`, `"next"`, `"stable"`, `"develop"`, or a version tag such as `"v0.2.0"`. `"stable"` is a permanent channel with its own release pointer; a persisted value is never rewritten. Controls which GitHub Release the update checker compares against |
| `notifications.channels` | `array` | `[]` | Notification channel objects. Each has `provider`, optional `name`, `id`, `events` (event patterns), `targets` (`{ roles, permissions, users }`), plus provider-specific fields. See [Notifications](../concepts/notifications.md) |
| `notifications.notificationRules` | `array` | `[]` | Route event patterns to specific channel IDs: `{ events, channels }` |
| `notifications.cooldowns` | `object` | `{}` | Minimum interval between repeated dispatches per event type (e.g. `"provider.degraded": "15m"`) |

---

## models.json

Array of registered LLM model configurations.

```json
[
  {
    "id": "gpt-5-mini",
    "provider": "openai",
    "apiKey": "ENCRYPTED:...",
    "inputPrice": 0.00015,
    "outputPrice": 0.0006,
    "cachePrice": 0.000075,
    "contextWindow": 128000,
    "capabilities": ["chat", "vision"],
    "enabled": true
  }
]
```

| Field | Type | Description |
|-------|------|-------------|
| `id` | `string` | Unique model identifier within Routerly |
| `provider` | `string` | Provider name: `openai`, `anthropic`, `gemini`, `mistral`, `cohere`, `xai`, `ollama`, `custom` |
| `apiKey` | `string` | API key — stored AES-256 encrypted with the value from `secret` |
| `inputPrice` | `number` | Cost per 1,000 input tokens in USD |
| `outputPrice` | `number` | Cost per 1,000 output tokens in USD |
| `cachePrice` | `number` | Cost per 1,000 cached/read tokens in USD (optional). If omitted, cache reads are billed at `inputPrice` (the service logs a one-time warning) |
| `contextWindow` | `number` | Maximum context window in tokens |
| `capabilities` | `string[]` | Supported capabilities: `"chat"`, `"vision"`, `"tools"`, `"json_mode"` |
| `pricingTiers` | `array` | Pricing tiers by input size (optional): `metric: "context_tokens"`, `above`, `inputPerMillion`, `outputPerMillion`, `cachePerMillion` (optional). Above `above` input tokens the tier prices replace the base prices; see [Pricing tiers](../concepts/models.md#pricing-tiers) |
| `pricingSchedule` | `array` | Time-of-day price windows (optional): `label?`, `days?` (`mon`…`sun`, the day the window starts on; absent = every day), `from` (`HH:MM`, included), `to` (`HH:MM` or `24:00`, excluded; `from` > `to` crosses midnight), `timezone` (IANA, the same for every window of the model), `inputPerMillion`, `outputPerMillion`, `cachePerMillion?`, `cacheWritePerMillion?`, `pricingTiers?` (required when the model has `pricingTiers`). A call started inside a window is priced at the window prices; see [Price windows](../concepts/models.md#price-windows). An invalid schedule written by hand is ignored (base price, one warning in the service log) |
| `enabled` | `boolean` | Whether the model is available for routing |
| `baseUrl` | `string` | Custom base URL — required for `custom` provider, used for non-default Ollama hosts |

:::caution
Never edit `apiKey` values manually. Use the dashboard or CLI to manage API keys; they are encrypted using the `secret` file.
:::

---

## Privacy metadata

`connections.json` (a connection) and `instances.json` (a model instance) may carry an optional `privacy` object: `{ retention?, training?, region? }`, each a claim `{ value, source, verifiedAt, expiresAt?, reference? }`. A missing property is unknown. A model's own claim wins over its connection's, property by property. See [Concepts: Privacy](../concepts/privacy.md#claims).

## routers.json

Array of Router configurations: routers, Orchestrators, and Passthrough Routers alike (see [Concepts: Routers](../concepts/routers.md) and [Concepts: Architecture](../concepts/architecture.md#router-orchestrator-passthrough) for the three kinds). Migrated automatically and idempotently from the pre-rename `projects.json` on first start.

```json
[
  {
    "id": "a1b2c3d4-e5f6-4a1b-8c2d-9e0f1a2b3c4d",
    "name": "My app",
    "timeoutMs": 2000,
    "policies": [{ "type": "cheapest" }],
    "models": [{ "modelId": "gpt-5-mini" }, { "modelId": "claude-haiku-4-5" }],
    "tokens": [
      {
        "id": "b2c3d4e5-f6a1-4b2c-9d3e-0f1a2b3c4d5e",
        "token": "sk-rt-...",
        "createdAt": "2024-01-15T10:00:00Z"
      }
    ],
    "members": [
      { "userId": "usr_abc", "role": "admin" }
    ]
  }
]
```

### Router fields (kind `router`, the default)

| Field | Type | Description |
|-------|------|-------------|
| `id` | `string` | Internal Router ID (UUID) |
| `name` | `string` | Human-readable Router name |
| `kind` | `string` | `"router"` \| `"orchestrator"` \| `"passthrough"`. Absent means `"router"` (every Router stored before this field existed) |
| `timeoutMs` | `number` | Timeout per model attempt, in milliseconds: with streaming it bounds the wait for the first chunk, without streaming the wait for the whole response. With streaming the first chunk is a chunk of any kind: a model that sends reasoning chunks counts as answering from its first reasoning chunk, and is not interrupted if it then reasons for longer than the timeout; without streaming the timeout covers the whole response, reasoning included, so a model that reasons for long should be called with streaming or given a higher timeout. Default `30000` for a new router; `0` disables it. The model `timeout` (default `60000`) still caps every call |
| `policies` | `RoutingPolicy[]` | Routing policies; list position sets the policy weight (each `{ type, ...params }`); see [Concepts: Routing](../concepts/routing.md) |
| `rankingAlgorithm` | `string` | Optional. How policy results become the candidate order: `"default"` or `"decision-model"`. Absent means `"default"`. With `"decision-model"`, `rankingDecision` (`{ model, fallbackModelIds?, timeoutMs?, minConfidence? }`) names the decision model, its reserves and the confidence (0..1, default 0.5) below which the default algorithm ranks instead. Ignored while a routing profile is bound (an orchestrator never has one: `routingProfileId` is removed from orchestrators) |
| `models` | `array` | Target models: `{ modelId, prompt? }` |
| `candidates` | `array` | Only on `kind: "orchestrator"`: `{ routerId, limits? }` — other Routers this one forwards to, in priority order (index 0 = highest); no `weight` field |
| `callConfig` | `object` | Optional [call configuration](../concepts/call-configuration.md) |
| `privacyRequirements` | `object` | Optional [privacy requirements](../concepts/privacy.md): `{ zeroRetention?, noTraining?, regions?, verifiedOnly? }`. Merged with a bound routing profile's |
| `slug` | `string` | Only on `kind: "passthrough"`: the URL path segment at `/passthrough/<slug>/*` |

Budgets are not a top-level array on the Router: they live as `limits` on a model entry or on a token (see Token Fields below), not on the Router record itself.

### Token fields

| Field | Type | Description |
|-------|------|-------------|
| `id` | `string` | Token ID (UUID) |
| `token` | `string` | Router token, stored in plaintext (file permissions `0600` protect it — the proxy must compare it against an incoming `Authorization` header of unknown origin) |
| `expiresAt` | `string` | Optional ISO 8601 expiry; absent or null means never expires |
| `models` | `array` | Optional per-token, per-model budget overrides |
| `createdAt` | `string` | ISO 8601 creation timestamp |

---

## users.json

Array of user accounts.

```json
[
  {
    "id": "usr_abc123",
    "email": "admin@example.com",
    "passwordHash": "$2b$10$...",
    "role": "admin",
    "createdAt": "2024-01-01T00:00:00Z"
  }
]
```

| Field | Type | Description |
|-------|------|-------------|
| `id` | `string` | User ID (`usr_…`) |
| `email` | `string` | Login email |
| `passwordHash` | `string` | bcrypt hash of the password |
| `role` | `string` | Global role name: `"admin"`, `"member"`, `"viewer"`, or a custom role |
| `createdAt` | `string` | ISO 8601 creation timestamp |

---

## roles.json

Array of custom role definitions. The three built-in roles (`admin`, `member`, `viewer`) are not stored here and cannot be modified.

```json
[
  {
    "name": "billing-viewer",
    "permissions": ["report:read"]
  }
]
```

| Field | Type | Description |
|-------|------|-------------|
| `name` | `string` | Unique role name |
| `permissions` | `string[]` | List of permission strings |

Available permissions: `router:read`, `router:write`, `model:read`, `model:write`, `user:read`, `user:write`, `report:read`, `settings:read`, `settings:write`, `notification:write`, `token:read`, `token:write`, `role:write`, `audit:read`, `modules:read`, `connections:read`, `connections:manage`, `resilience:read`, `resilience:manage`, `profiles:read`, `profiles:manage`, `optimizers:read`, `optimizers:manage`, `experiments:read`, `experiments:manage`, `spend-groups:read`, `spend-groups:manage`, `trace:capture`, `trace:read`, `config:export`, `config:secrets`, `config:import`. A role cannot grant permissions its creator does not hold.

---

## data/usage.ndjson

Append-only NDJSON: one JSON object per line, one line per LLM request. The service appends to this file without reading or rewriting the rest of it, so a write's cost does not grow with the history size. Migrated automatically from a legacy `data/usage.json` array on first start after the upgrade.

```json
{"id":"a1b2c3d4-...","timestamp":"2024-01-15T10:30:00Z","routerId":"b2c3d4e5-...","modelId":"gpt-5-mini","inputTokens":150,"outputTokens":42,"cost":0.000048,"latencyMs":1234,"outcome":"success"}
```

Key fields (see `UsageRecord` in `@routerly/shared` for the full shape):

| Field | Type | Description |
|-------|------|-------------|
| `id` | `string` | Usage record ID |
| `timestamp` | `string` | ISO 8601 |
| `routerId` | `string` | The Router that served the request |
| `modelId` | `string` | The model the request was routed to |
| `inputTokens` / `outputTokens` | `number` | Token counts |
| `cost` | `number \| null` | USD cost; `null` when no model could be priced against (e.g. Passthrough traffic) |
| `latencyMs` | `number` | Forwarding start to last byte received |
| `outcome` | `string` | `"success"`, `"error"`, or `"blocked"` |
| `orchestratorId` | `string` | Set when the call was forwarded through an Orchestrator; `routerId`/`modelId` still identify the Router and model that actually executed it |
| `billing` | `"subscription"` | Set when the model is a subscription model: `isSubscriptionModel` in shared `quota-model.ts`, a provider of `SUBSCRIPTION_PROVIDERS` (`anthropic-oauth`, `openai-oauth`, `github-copilot`) and no price above 0. Absent on pay-per-use calls. Older records do not carry it in the file; it is derived when they are read (`withBilling`) and the file is never rewritten |
| `quota` | `array` | Subscription connections only: the quota windows the provider reported in the headers of this call (`window`, `unit`, `used`, `limit`, `resetsAt`, `readAt`). Absent when the call carried no quota header; records written before 0.6.2 have no field, which means not recorded |
| `purpose` | `string` | Routing calls only: the kind of policy that made the call: `llm`, `semantic-intent`, `decision`, `call-config`, `ranking` |
| `stopReason` | `string` | The stop value for the answer: the raw provider value on the verbatim Anthropic lane (`end_turn`, `tool_use`, `max_tokens`) and on the OpenAI OAuth lane (the Responses status `completed`, or the `incomplete_details.reason` such as `max_output_tokens` when the answer was cut), and on the SDK lanes the chat `finish_reason` the adapter produced from it (`stop`, `tool_calls`, `length`). Absent when the lane has none; never invented |
| `toolCalls` | `number` | Tool calls in the answer. Absent when the lane does not get the count from the provider |
| `tokenId` | `string` | Id of the token the call authenticated with (a router token or an experiment token); absent for calls with no token, such as the unauthenticated `/passthrough/:slug/*` lane |
| `experimentId` / `experimentVariantId` | `string` | Set when the call was made with an experiment's token: the experiment and the variant it drew. Every record of that call carries them, whatever the lane and the outcome (also errors, blocks and the internal guardrail, routing and judge calls). See [Experiments](../concepts/experiments.md) |

This file grows continuously. `routerly service configure --usage-retention-days <n>` and `--usage-retention-max-mb <n>` (or the equivalent Settings page fields) enable an age- and/or size-based retention sweep that drops the oldest records first. A fresh install writes `usageRetention: { "maxAgeDays": 366, "maxSizeMb": 500 }` into `settings.json` when it creates that file, so its history stays bounded; 366 days keeps a full year for yearly spend limits (a lower `maxAgeDays`, or a `maxSizeMb` smaller than a year of calls, makes those limits see less than a year). An existing install keeps what its `settings.json` says: when `usageRetention` is absent there is no limit, and the service logs a warning at startup. Routerly does not rotate or archive the file on its own.

Records written before 0.6.2 with an experiment token but no `experimentVariantId` are attributed once, at the first start after the upgrade (migration `experiment-attribution-rout-1038`), when the variant is certain; the others are left as they were. Before rewriting, the service copies the file to `data/usage.ndjson.bak-experiment-attribution-rout-1038-<timestamp>` (only when at least one record changes). The copy is not removed automatically: delete it once the upgrade is confirmed.

The service reads the file line by line and never loads it whole, so a large history does not stop it from starting or serving. The captured prompt/response text of a record (`trace` content, kept for `traceContentRetentionHours`) is not held in memory: `GET /api/usage/:id` reads it from this file for a caller with `trace:read`.

---

## data/tool-loop.json

The memory of `keepModelInToolLoop` (see [Routing: same model during tool use](../concepts/routing.md#same-model-during-tool-use-keepmodelintoolloop)) and of the call settings' `fixedEffortPerTask` (see [Fixed effort per task](../concepts/call-configuration.md#fixed-effort-per-task)): for each turn of a tool-call loop, the model that answered its last round and the call decision it ran with (`model`, `call`, only with `keepModelInToolLoop`), and the effort of the task (`effort`: `low`, `medium`, `high`, or `null` for no effort; only with `fixedEffortPerTask`). Written atomically (temporary file, then rename), read once at start, each entry expires one hour after its last use. A missing or damaged file means no turn is remembered: the requests are routed again. The keys are a hash of the turn, not the text of the conversation. Mode 0600.

```json
{
  "version": 1,
  "entries": {
    "my-router:-:4fcb95...": { "model": "openai/gpt-4o", "call": null, "ts": 1796331111406 },
    "my-router:-:9a01c2...": { "effort": "low", "ts": 1796331112480 }
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| `model` | `string` | The model id that answered the round |
| `call` | `object \| null` | Tier, source and settings of the call decision of the first round; `null` without a call configuration |
| `ts` | `number` | Epoch milliseconds of the last use; older than one hour = expired |

---

## data/quota-alert-state.json {#data-quota-alert-state}

For each router, the start of the last UTC hour for which [`budget.quota_consumption_high`](../concepts/notifications.md#notification-events) was raised, so a restart does not repeat it. It is written only when a [quota token alert](../concepts/routing.md#quota-consumption) fires; entries of deleted routers are dropped at the next write. A missing file means nothing has been notified.

```json
{ "7c0e2c1a-...": "2026-12-05T10:00:00.000Z" }
```

---

## data/usage-alert-state.json {#data-usage-alert-state}

The [consumption alerts](../concepts/notifications.md#notification-events) (`budget.quota_rate_exceeded`, `budget.cache_writes_exceeded`) that were raised and are still over their threshold, as `routerId:alert` keys, so a restart does not raise them again. A key is written before the event is raised, removed when the value is measured under the threshold again (the alert is re-armed) and dropped when the alert is turned off or the router deleted. A minute whose value cannot be measured changes nothing. A missing file means no alert is over.

```json
{ "7c0e2c1a-...:quotaRate": true }
```

---

## data/provider-limits.json {#data-provider-limits}

What the providers declared about each connection, so a restart neither calls an account that is stopped on a limit nor forgets the last quota readings:

- `readings`: per connection id and window key (`unified-5h`, `unified-7d`, `requests`, ...), the last [quota header reading](./quota-sources.md): `unit`, `limit`, `used`, `resetsAt` and `readAt` (epoch milliseconds), and `modelId` for a model-family window (`unified-7d_opus`).
- `provider` (only when a [provider read](./quota-sources.md#provider-read) happened): per connection id, `readAt`, `windows` (per window key `unit`, `limit`, `used`, `resetsAt`) and `history` (per window key, `[time, used, resetsAt or null]` samples, at most one every 5 minutes). Times in epoch milliseconds.
- `pauses`: the running pauses whose end the provider declared, with `origin` `provider` (the provider's reset) or `retry-after`: `level` (`connection` or `model`), `id`, `until` (epoch milliseconds), `window`, `fault` (`rate-limit` or `quota`). Circuit breakers, model lockouts and the doubling pauses without provider data (`backoff`) are held in memory only.

Only numbers, ids, window keys and times: no header, no credential, no content. Written with mode 0600.

- Read once at start; a pause whose end passed while the service was down is dropped. Written through a temporary file and a rename, at most every 5 seconds when something changed, right after a [resilience reset](../cli/commands.md#routerly-resilience-reset) or a deleted connection, and when the service receives `SIGTERM` or `SIGINT`.
- A reset removes the pause (not the readings): after a restart the account is called again. Deleting a connection removes its readings, its pause and the pauses of the models deleted with it. The `provider` entry also goes when the block is turned off or the connection's account (provider, endpoint, credentials) changes.
- A missing file is a normal start; an unreadable or damaged one is a start without saved limits, with a warning in the log.
- `routerly mcp serve` neither reads nor writes it.

```json
{
  "version": 1,
  "readings": {
    "acct-1": { "unified-7d": { "unit": "percent", "limit": 100, "used": 100, "resetsAt": 1796472000000, "readAt": 1796468400000 } }
  },
  "pauses": [
    { "level": "connection", "id": "acct-1", "until": 1796472000000, "origin": "provider", "window": "unified-7d", "fault": "rate-limit" }
  ]
}
```

---

## data/reasoning-replay.json

Some providers (DeepSeek, MiniMax, Ollama models with the `thinking` capability) want the reasoning of an earlier assistant turn back when the conversation continues, and most clients do not send it. Routerly remembers it and puts it back (see [Provider compatibility](./provider-compatibility.md)). This file keeps that memory across a restart.

**It contains conversation text**: the reasoning the model wrote, which usually quotes the prompt, the files and the tool results. It is not encrypted. It is written with mode 0600; treat backups of `data/` accordingly.

- Read once at start. Written about 5 seconds after a change, and when the service receives `SIGTERM` or `SIGINT`, through a temporary file and a rename. A process killed with `SIGKILL` (or a crash) loses at most the last seconds.
- An entry expires 24 hours after it was written, and at most 2000 entries are kept (the oldest go first). Expired entries leave the file within about a minute.
- With `traceContentRetentionHours: 0` (captured text is never stored) the file is not written: an existing one is removed at start, or within a minute of the change, and the reasoning is held in memory only. Text held while the setting was `0` is not written later. A `settings.json` that cannot be read counts as `0`.
- A missing or damaged file means an empty store, never an error: the provider rules for a missing reasoning apply.
- `routerly mcp serve` neither reads nor writes it.

To erase it, stop the service and delete the file (while the service runs, it writes its memory again).

```json
{
  "version": 1,
  "entries": {
    "c:call_00_a1b2c3": { "reasoning": "The user wants the failing test fixed, so ...", "at": 1796468400000 }
  }
}
```

| Field | Type | Description |
|-------|------|-------------|
| key | `string` | `c:<tool call id>` for a turn with tool calls; `t:<hash of the answer text>` otherwise |
| `reasoning` | `string` | The reasoning text of that assistant turn |
| `at` | `number` | Epoch milliseconds when it was written; older than 24 hours = expired |

---

## data/update-announcement.json

Records the last `system.update_available` alert the update checker raised, so the same release is not announced again after a restart. See [Concepts: Notifications](../concepts/notifications.md) for the event itself.

```json
{
  "announcedVersion": "0.5.0",
  "currentVersion": "0.4.0",
  "channel": "current",
  "announcedAt": "2026-08-04T10:00:00.000Z"
}
```

| Field | Type | Description |
|-------|------|-------------|
| `announcedVersion` | `string` | The `latestVersion` from the check that raised the alert |
| `currentVersion` | `string` | The version the instance was running when it announced |
| `channel` | `string` | The update channel the announcement came from |
| `announcedAt` | `string` | ISO 8601 timestamp, informational only |

The update checker is the file's only writer: it reads the record before each check and rewrites it whenever it raises a new alert. No API endpoint exposes this file; it is not readable or writable through the dashboard, the CLI, or the management API.

Deleting this file does not disable the alert. It is read the same way a missing or corrupt file is: as "no prior announcement". The next check announces the current channel's release once more and rewrites the file, after which deduplication resumes as normal.

---

## secret

A single-line file containing the 32-byte AES-256 encryption key used to encrypt API keys in `models.json`.

```
a1b2c3d4e5f6...
```

**Never share or commit this file.** If lost, all stored API keys must be re-entered.
