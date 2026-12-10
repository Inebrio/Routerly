# Real-quota sources

Routerly can read how much quota a provider account has left and use it instead of its own estimate (limits with a `providerWindow`, see [budgets and limits](../concepts/budgets-and-limits.md)). The data belongs to the **connection** (the account), not to a model.

## Order and expiry

For a window key such as `unified-5h`, the first valid source answers:

1. `provider`: a value read from the provider's own endpoint, on a timer ([provider read](#provider-read)). Off unless `quota.provider.enabled`; valid for `quota.provider.maxAgeSec` after it was read and never past the reset. Providers with a reader are listed under [provider read](#provider-read); for the others the window comes from the sources below.
2. `header`: the provider's limit headers on every response, streaming or not. Valid until the provider's reset, or `quota.headerMaxAgeSec` after it was read.
3. `declared`: a reading the operator typed in (`quota.declared[]`). Valid until its `resetsAt` or `declaredAt + ttlSec` (default 24 h).
4. `measured`: Routerly's own usage records (the estimate used before this feature). Always available.

Between `provider` and `header`, when both are still valid for a window, the **most recent reading** wins (a tie goes to `provider`): a read of a minute ago must not reopen a model that the last response has just filled up. With continuous traffic the headers therefore answer for the windows they carry, and the provider read serves a connection that is idle (the same account may be used elsewhere), a restart and the windows the headers do not carry. `origin` and `quotaSource` always name the source that answered.

A source that has a value that is no longer valid is skipped and the answer is marked `stale`. Absent sources are skipped silently (`stale` false). Every limit snapshot of a limit with a `providerWindow` carries `quotaSource` (`provider | header | declared | measured`) and `stale`; the `budget-remaining` routing trace reports them as `quota_source` and `stale` in the `detail` of each candidate's entry (the tightest limit), and so does [`window-pacing`](../concepts/routing.md#window-pacing) for its tightest window; the dashboard shows them in the call's detail in Usage.

## `ProviderQuotaSource` (reading the windows)

A source is an optional, replaceable object (`modules/budget/quota-source.ts`): `{ origin, readings(ctx, now) }`. For a connection it returns, per window (session, day, week, month, rolling), a reading with: `window`, `kind`, `unit` (`percent | requests | tokens | usd | units`), `limit`, `used`, `remaining`, `resetsAt`, `readAt`, `validUntil` and `origin`. The `kind` is `session`, `daily`, `weekly`, `monthly`, `rolling` or `balance` (money left on a prepaid account, no reset; `limitDerived: true` when its `limit` is derived, see [prepaid balance](#prepaid-balance)). `resolveQuotaWindow` walks the sources in the order above and returns the first reading that is still valid (a newer `header` reading replaces a `provider` one), with `stale`; `listQuotaWindows` does it for every window any source knows. A window with no valid reading in any source is left out (no data is not guessed). The provider, header and declared sources are built in.

Read it:
- API `GET /api/connections/{id}/quota` (`connections:read`) returns `{ windows: [...], weights: [...] }`: one `windows` entry per window with the fields above plus `stale`, and the [effective quota weights](#quota-weights) of each model of the connection. The `measured` entries come from the limits with a `providerWindow` of the connection's models (first limit per window).
- CLI `routerly connections quota <connection> [--router <id|name>] [--json]`.
- For one router (`routerId` on the API and on the MCP tools, `--router` on the CLI): only its connections, with the cap, sustainable pace and share of requests its [`quota-throttle`](../concepts/routing.md#quota-throttle) policy applies to each window, see [quota of a router](../api/management.md#quota-of-a-router). Needs `router:read` too.
- Dashboard: [connection page](../dashboard/connections.md#connection-page), one card per window with the state of the provider read, and the **Quota** column of the [connections list](../dashboard/connections.md#connections-list); both update by themselves.
- Policies in code: `getConnectionQuotaWindows(connectionId)` in `modules/budget`. Consumer: the [`quota-reserve`](../concepts/routing.md#quota-reserve) policy, which counts only windows of kind session, daily, weekly and monthly as quota (not the `rolling` rate-limit ones, not a `balance`).

## Configuration (per connection)

`quota` on the connection (API `POST`/`PATCH /api/connections`, CLI `connections add|edit --quota <json|@file>` / `--clear-quota`, dashboard connection form, section "Real quota"). No `quota` means headers on and nothing declared: nothing changes for existing connections, no migration is needed.

```json
{
  "header": true,
  "headerMaxAgeSec": 600,
  "declared": [
    { "window": "unified-7d", "unit": "percent", "used": 40, "declaredAt": "2026-01-15T10:00:00Z", "resetsAt": "2026-01-20T00:00:00Z" },
    { "window": "requests", "unit": "units", "used": 30, "limit": 120, "declaredAt": "2026-01-15T10:00:00Z", "ttlSec": 3600 }
  ]
}
```

`freeWindow` (optional) names the window that is this connection's free allowance, read by the `quota-first` routing policy (see [Routing](../concepts/routing.md#quota-first)). Example: `"freeWindow": "requests"`. Without it the policy treats the connection as having no free quota.

`--clear-quota` (or `"quota": null`) removes the whole object, quota weights included.

Only the [provider read](#provider-read) performs an extra call to the provider; `headerMaxAgeSec` and `ttlSec` bound how old a header or declared value may be. Credentials are never read from anywhere but the connection, and no header that carries a credential is kept.

## Provider read

```json
{ "provider": { "enabled": true, "intervalSec": 60, "maxAgeSec": 180, "historyHours": 168 } }
```

| Field | Default | Range | Meaning |
|---|---|---|---|
| `enabled` | off | | Read the account's quota from the provider's endpoint. Absent or `false` = never called, and the connection behaves as without this block. |
| `intervalSec` | 60 | 30-3600 | Seconds between two reads. |
| `maxAgeSec` | 3 x `intervalSec`, at least 180 | 1 s - 31 days | How long a read answers. A value below the interval makes the window stale between two reads. |
| `historyHours` | 168 | 1-744 | How long the samples of each window are kept. |

A value out of range or an unknown key is a `400 validation_failed` with `fields` (`quota.provider.intervalSec`, ...). Set it with the whole `quota` object (`connections:manage`: admin, operator): API `PATCH /api/connections/{id}`, CLI `connections edit --quota` (or `connections add|edit --quota-provider on|off` and `--quota-provider-interval <s>`, which keep the rest of the quota), MCP `set_quota_provider`. On the dashboard the connection form has the switch **Read the quota from the provider** and, under Advanced settings, the interval and the validity (`historyHours` is kept as it is, set it from the CLI, API or MCP).

How it runs (`modules/budget/provider-read.ts`):

- A reader per provider answers the windows (`window`, `unit`, `limit` and `used`, or `remaining` for a balance, `resetsAt`); Routerly stamps `origin`, `readAt` and `validUntil`. A read can answer with no window (a key without a cap): its state is `ok`.
- One read per connection, shared by every router, never one per request. A check every 5 s starts the reads that are due; a read already running is not repeated. Only enabled connections with `enabled: true` are read; `routerly mcp serve` reads nothing.
- A read has 10 s. A failure keeps the last value until it expires, then the chain falls back to header, declared and measured; no request fails. The wait doubles from the interval to 15 minutes (or the interval, when longer) and goes back to the interval after a success.
- Each connection has a read state: `disabled`, `unsupported` (no reader), `ok`, `stale` (the last value expired), `unavailable` (never read), with the last and next read time and the error category: `auth`, `scope` (the credential works for calls but may not read the quota), `timeout`, `network`, `invalid_response`, `rate_limited`. Only the category is kept and logged, never the provider's text. The state is read with `GET /api/connections/{id}/quota` ([`providerRead`](../api/management.md#provider-read-state)), `routerly connections quota` and MCP `get_connection_quota`; on the dashboard it is on the connection page and the connections list.
- A read can be asked now (`connections:manage`): `POST /api/connections/{id}/quota/refresh`, `routerly connections quota refresh`, MCP `refresh_connection_quota`. It skips the interval and the wait of an error, except `rate_limited`, and never comes within 30 s of the last attempt.
- Turning the block off, disabling or deleting the connection, or changing its provider, endpoint or credentials drops the last read and its samples.
- The last read and one sample per window every 5 minutes (at most 2100, no older than `historyHours`) are saved in [`data/provider-limits.json`](./config-files.md#data-provider-limits) and read back at start with their original times: a value still valid answers at once, and the interval is respected across the restart (a running backoff starts again).

### Readers

A reader of an API-key account is chosen by the **host of the connection's endpoint** (its own, or the default of its provider), in `https` only: the connection's key is never sent to any other host, redirects included, so a connection through a proxy or a custom URL has no reader (`unsupported`). `openai-oauth` and `anthropic-oauth` are chosen by provider. Code: `modules/budget/balance-readers.ts`, `modules/budget/anthropic-quota-reader.ts`.

| Account | Endpoint read | Windows | Status (10/12/2026) |
|---|---|---|---|
| DeepSeek (`api.deepseek.com`) | `GET /user/balance`, `balance_infos[].total_balance` | `balance` (USD); another currency as `balance_<code>` (units, information only). With USD at 0 and money in another currency, `balance` is left out | documented, not verified with a real call |
| OpenRouter (`openrouter.ai`, as a `custom` connection) | `GET /api/v1/key`: `data.effective_budget`, else `limit`, `limit_remaining`, `limit_reset` | The cap of **this key**, not the account's credit. Reset `daily`, `weekly` or `monthly`: a window of that name in USD, set limits on it. No reset: `balance` with the real cap. No cap, or a cap of 0: no window. `/api/v1/credits` needs a management key and is not called | documented, not verified with a real call |
| Moonshot (`api.moonshot.ai`) | `GET /v1/users/me/balance`, `data.available_balance` | `balance` (USD) | documented, not verified with a real call |
| SiliconFlow (`api.siliconflow.com`) | `GET /v1/user/info`, `data.totalBalance` | `balance` (USD) | documented, not verified with a real call |
| ChatGPT account (`openai-oauth`) | `GET https://chatgpt.com/backend-api/wham/usage`, `rate_limit.primary_window` / `secondary_window`, with the connection's own login | `unified-5h` (a window up to 6 hours) and `unified-7d` (6 days or more), in percent: the same labels, limits and alerts as a Claude subscription. Other durations are ignored | observed in the official client's code, not documented by OpenAI, not verified with a real account; may change without notice |
| Claude subscription (`anthropic-oauth`) | `GET <endpoint>/api/oauth/usage`, with the connection's own login: see [Anthropic subscription usage](#anthropic-subscription-usage) | `unified-5h`, `unified-7d` and `unified-7d_<family>`, in percent | observed, not documented by Anthropic, not verified with a real account |

The `.cn` hosts of Moonshot and SiliconFlow (CNY) have no reader. An HTTP 401 or 403 is the `auth` category, 429 `rate_limited`, anything else (an unexpected body, a missing or non-numeric amount) `invalid_response`.

### Prepaid balance

A `balance` window is the money left on the account. When the provider reports only what is left, `limit` is **derived**: the highest balance seen since the last top-up (a rise of the balance moves it up), `used = limit - remaining`, and the reading carries `limitDerived: true`. The derived value feeds bars and scores only.

A [limit](../concepts/budgets-and-limits.md#prepaid-balance-floor) with `providerWindow: "balance"` is a **floor**: its `value` is the USD to keep. Only an amount in USD counts: a provider reading in `usd`, or a declared `balance` window with unit `units`, which for this key is in USD (`limit` = USD topped up, `used` = USD spent). A `percent` declaration or a `balance_<currency>` window never stops a model.

### Anthropic subscription usage

`anthropic-oauth` connections read `GET <endpoint>/api/oauth/usage` (default `https://api.anthropic.com`, the connection's `endpoint` when set: the same place the token already goes for inference; redirects are refused). **Status: observed.** The endpoint is not in Anthropic's public API reference; what follows about its shape and requirements comes from public sources and has **not been verified** against a real account.

| Answer field | Window |
|---|---|
| `five_hour` | `unified-5h` |
| `seven_day` | `unified-7d` |
| `seven_day_opus` / `_sonnet` / `_haiku` / `_fable` | `unified-7d_<family>` |

Each window is read in percent: `utilization` (0-100) and `resets_at` (a date, or `null` for none). A window that is `null` or absent is skipped and any other field is ignored. A known window out of shape, or no window at all, refuses the whole answer.

A model limit that follows one of these windows (family windows included, such as `unified-7d_opus`) stops at 100% of it. To stop earlier, set [`providerMaxPercent`](../concepts/budgets-and-limits.md#stop-below-100-of-a-provider-window) on the limit (for example 90 on `unified-7d`).

**Credential.** The endpoint is reported to require the `user:profile` scope. A `claude setup-token` token (what the dashboard form asks you to paste) has inference only and is reported to get `403` there: the read fails with `scope`, calls keep working and the windows keep coming from the response headers (`unified-5h`, `unified-7d`). The read needs the credentials of a full login, with the access token, the refresh token and the expiry in epoch milliseconds:

```bash
routerly connections add --provider-id anthropic-oauth --label "Claude subscription" \
  --credentials-json '{"oauthPlain":"<access token>","refreshPlain":"<refresh token>","expiresAt":1780000000000}' \
  --quota '{"provider":{"enabled":true}}'
```

The refresh token **rotates**: every refresh replaces it, so give Routerly a login of its own. A login shared with Claude Code on your machine would be signed out by whichever refreshes second. Using subscription credentials outside the provider's app may breach its terms.

Routerly refreshes the token when it is within 5 minutes of expiry, and once more when the endpoint answers `401`; concurrent refreshes of a connection in the service are one.

| Answer of the endpoint | Category |
|---|---|
| `401` (after one refresh and one retry, when there is a refresh token), unreadable credential, failed refresh | `auth` |
| `403` whose body names `oauth_scope_insufficient` or `user:profile` | `scope` |
| any other `403` | `auth` |
| `429` | `rate_limited` |
| `5xx`, connection error, redirect | `network` |
| any other status, not JSON, unexpected shape | `invalid_response` |

Public sources also report that this endpoint can answer `429` persistently to clients other than Claude Code (not verified). Routerly does not pretend to be one: the read would show `rate_limited`, be retried every 15 minutes at most, and the windows would keep coming from the headers.

**Verification with a real account: not verified** (10/12/2026): the only test token answered `401` `OAuth access token has been revoked`. Tracked in ROUT-1268.

## Quota weights

`quota.weights` says how much one token of each kind weighs on the quota of the connection, relative to one input token: `{ "input": 1, "output": 5, "cacheRead": 0.1, "cacheWrite": 1.25 }`. Each component is optional, a number >= 0 (0 is valid: the token kind does not count). A negative or non-numeric value, or an unknown key, is a `400 validation_failed` with `fields` (`quota.weights.input`, ...). Weights never make a connection quota-based: that stays the [`isQuotaModel`](../concepts/routing.md#quota-models-last-quotalastresort) rule (subscription provider, explicit flag, declared non-rolling window). On a pay-per-use connection they are saved and shown as not used.

Effective weight of each model, per component, with its origin:

1. `set`: the value in `quota.weights`.
2. `price`: the ratio of the model base price to its input price (`input` = 1, `output` = output / input, `cacheRead` = cache read / input, `cacheWrite` = cache write / input; price tiers are not used). The price is the model's own when its input price is above 0, otherwise the list price of the pay-per-use twin of the same upstream id (`anthropic-oauth` → `anthropic`, `openai-oauth` → `openai`, from the catalog in memory or the bundled provider list), the same chain as the equivalent price of the `cheapest` policy; then `priceProvider` names the twin.
3. `unknown` (`value: null`, shown as `n/a`): no input price anywhere, or no price for that component. A missing cache price is never replaced by the input price (1:1 is not assumed).

Each component is resolved on its own: a `price` weight is always the ratio to the input price, even when `input` is set. Setting `input: 2` doubles the weight of input tokens only; set the other components too when they should scale with it.

Set them:
- API `PATCH /api/connections/{id}` with the whole `quota` object (`connections:manage`): `quota` is replaced as a whole, so send the declared windows and `freeWindow` with the weights.
- CLI `routerly connections edit <connection> --quota-weights '{"output":5,"cacheRead":0.1}'` replaces only the weights and keeps the rest of the saved quota; `--clear-quota-weights` removes only the weights (a quota left empty is removed). `--quota` on `add|edit` accepts `weights` too.
- MCP `set_quota_weights` (`connections:manage`): same as the CLI, for a connection that serves a model of the resolved router.
- The dashboard connection form keeps the saved weights when it saves; it does not edit them yet.

Read them: `GET /api/connections/{id}/quota` (`weights`, one entry per model: `{ modelId, input, output, cacheRead, cacheWrite }`, each `{ value, origin, priceProvider? }`), `routerly connections show <connection>` (`input 1 (price, anthropic)  output 5 (set)  cache write n/a`), `routerly connections quota <connection> --json`, MCP `list_connections` (`quotaWeights`, the saved values).

### Quota tokens

`GET /api/usage?cacheQuota=1` ([cache and quota block](../api/management.md#cache-and-quota-block)) turns the tokens of every call served by a quota model into quota tokens with the effective weights above: `uncached input × input + cache reads × cacheRead + cache writes × cacheWrite + output × output`, or `input × input + output × output` on a call whose provider reported no cache data. A component without tokens needs no weight. Left out, and counted:
- `unweightedCalls`: a component with tokens has an `unknown` weight (no weight set and no price), never counted as 1:1 or 0;
- `unknownTokenCalls`: a failed call with no token counts;
- `unclassifiedCalls`: the model or its connection was deleted.

Pay-per-use models never enter quota tokens. The figure is computed when read with the weights in force: changing or removing a weight changes past periods too, and nothing is migrated. Web connections without token counts have no quota tokens.

Weights describe the provider's quota rules as the operator understands them; Routerly counts only the traffic that goes through it. Usage of the same account outside Routerly (the provider's own app, another client) is not counted.

Without a `revision` on connections, two writes of the same connection's quota at the same moment keep the last one (see QUALITY-DEBT.md).

## Quota alerts

`quota.alertAt` is the list of percentages at which the connection's subscription windows raise a notification: `{ "alertAt": [50, 80, 95] }`. Whole numbers from 1 to 100, at most 10, no repeats; anything else is a `400 validation_failed` with `fields` (`quota.alertAt[0]`, ..., the index in the list as sent). They are stored in ascending order, whatever order they come in. Absent or `[]` means no alert from the connection at all, not even exhaustion or reset: nothing is on until the operator sets thresholds, and existing connections need no migration. With `quota.header: false` and no [provider read](#provider-read) the connection raises none of the three events either, even with thresholds saved: nothing reads the windows' percentages (ROUT-1091). The limit headers and the provider read feed the same window and each threshold, and each reset, is announced once: the previous reading is the latest of the two, and a reading of an older period than that is ignored.

Only the subscription windows read in percent count: `unified-5h` (5-hour session), `unified-7d` (7 days), and the family windows `unified-7d_<family>` (7 days of one model family). The per-minute API limits (`requests`, `tokens`, ...) refill all the time and never alert.

With thresholds set, the connection raises the same three events as the [model limits](../concepts/budgets-and-limits.md#notifications):

- `budget.quota_threshold_reached` (warning) when a reading crosses a threshold: the previous reading of the same period was below it and the new one is at or above it. The previous reading is the one of the same period (reset within 60 s), else 0, so the first reading of a period at 55% crosses 50. Each threshold fires once per period; a reading that crosses several sends one alert with the highest. The previous reading survives a restart (`data/provider-limits.json`), so a restart repeats nothing. A threshold added while the window is already past it fires from the next period.
- `budget.quota_exhausted` (critical) when a pause starts because the provider declared the window rejected (see [Pause after a 429](#pause-after-a-429-rate-limit)): once per window and period, however many 429s arrive together. A 429 without provider data (30 s doubling) is not an exhausted quota.
- `budget.quota_reset` (info) once, after a period that had an alert (a threshold, or exhaustion): at the reset time the provider gave, or at the first reading of the next period if that comes first. A period without an alert sent gets no reset, also when thresholds were added while the window was already past them. After a restart, the saved reading of the period in progress counts as announced for the thresholds it had reached: when it was at or above the lowest threshold, the period's reset is still announced, at the reset time once a reading of that period arrived, or at the first reading of the next period, also with readings of the same period in between; which resets were already announced is kept in memory, so a restart between the reset time and the next reading can announce it a second time.

Details: `connectionId`, `connectionLabel`, `providerId`, `window`, `pct`, `threshold` (threshold only), `resetsAt`, `source: "provider"`, and `modelId` only for a family window. Numbers, ids and the label: no content, no credential. Delivery goes through the [notification channels](../concepts/notifications.md) subscribed to these events.

Set them with the whole `quota` object on `POST`/`PATCH /api/connections` (`connections:manage`: admin, operator); read them in `GET /api/connections/{id}/quota` (`alertAt`, `[]` when none; `connections:read`, viewer included). MCP reads them with `get_connection_quota` (same body, `connections:read`).

## Pause after a 429 (rate limit)

The quota headers of an **error** answer are read like those of a success, on every path that uses a connection's credential (adapter and verbatim OAuth/API-key lanes). `/passthrough` (the client's own credential) and `count_tokens` (local estimate) are excluded.

After a 429 the connection, or the called model, is not called again until the provider restores the limit. The end of the pause is the longest of: the window the provider declared rejected (`anthropic-ratelimit-unified-<w>-status: rejected` with its `-reset`, or the overall `unified-status`/`unified-reset`; `representative-claim` only names the window), `Retry-After`, and the last reading of the connection at 100% with a reset still ahead. A reset in the past or unreadable is ignored; a reset beyond 8 days is cut to 8 days. Without any of these data, the pause is 30 s, doubled on every consecutive 429 up to 15 minutes; a success resets the step, and a 429 without data during a running pause neither extends nor shortens it. A successful answer never starts a pause.

The level follows the window name: `unified-5h`, `unified-7d` and the overall status stop the connection; a family window such as `unified-7d_opus` stops only the model that was called (the other models of the connection keep answering). With several rejected windows at one level, the farthest reset wins. `GET /api/resilience` reports `reason` (`provider-limit`), `window` and `origin` (`provider | retry-after | backoff`) with `cooldownUntil`. Per connection, `GET /api/connections` and `GET /api/connections/{id}/quota` report the derived [connection pause](../api/management.md#connection-pause) (`routerly connections list/quota`, MCP `list_connections`, `get_connection_quota`); `routerly resilience reset --level connection --id <id> --include-models` or MCP `resume_connection` end it at once. With `quota.header: false` the unified headers and the saved readings do not count for the pause (the readings are still recorded); `Retry-After` and the doubling stay. A limit can follow a family window (`providerWindow: "unified-7d_opus"`): it stops the model that has the limit.

A pause whose end the provider declared (`origin` `provider` or `retry-after`) is never used as the last resort: when every candidate of a request is excluded, Routerly may still call the one closest to recovery, but only among pauses it chose itself (`backoff`), lockouts and open breakers. If every candidate is paused by a declared limit, nothing is called and the client gets `429` with `retry-after` until the first reset, naming each connection and its reset (see [Provider limit](../service/endpoints.md#provider-limit-every-model-paused-rout-1089)). An orchestrator whose child routers are all paused answers the same `429`; when a child also failed with a real transient error, the client waits the shorter of the two.

The header names above are the ones the parser reads (`modules/budget/provider-quota.ts`). Verification against real Anthropic responses on the test box: **not verified** (08/12/2026): the test OAuth token is revoked (401 `OAuth access token has been revoked`), so a valid Anthropic subscription is needed. Human verification is tracked in ROUT-1268 (RETRO-004): a minimal `/v1/messages` call, with date and version recorded here.

## Catalog of sources by provider

Verification status: **documented** = the provider's public API reference describes it; **observed** = seen on real responses but not in an official reference; **none** = no channel found.

| Provider | Header limits | Account/credit endpoint | Session/week values of a subscription | Decision |
|---|---|---|---|---|
| OpenAI (API key) | `x-ratelimit-limit/remaining/reset-requests\|tokens`: documented | No endpoint usable with a normal API key (usage and costs need an admin key, a different credential) | none | header source on; no endpoint |
| Anthropic (API key) | `anthropic-ratelimit-<requests\|tokens\|input-tokens\|output-tokens>-limit/remaining/reset`: documented | Usage and cost API needs an admin key, a different credential | none | header source on; no endpoint |
| Anthropic (OAuth, subscription) | `anthropic-ratelimit-unified-5h\|7d-utilization/reset`: observed, not documented | `GET /api/oauth/usage`: observed, not documented, needs a full login | Through those headers and that endpoint, both undocumented; using subscription credentials outside the provider's app may breach its terms | Headers read when the provider sends them (off with `quota.header: false`); [endpoint read](#anthropic-subscription-usage) off unless `quota.provider.enabled`; declared values as the supported alternative |
| OpenAI-compatible / custom | `x-ratelimit-*` where the upstream sends them: depends on the upstream | none | none | header source on, degrades to declared/measured |
| Azure OpenAI | `x-ratelimit-*-requests\|tokens`: documented | none | none | header source on |
| OpenAI (ChatGPT account) | none | `wham/usage`: observed, not documented (10/12/2026) | The same endpoint | [Reader](#readers), off until enabled |
| DeepSeek | `x-ratelimit-*` where sent | Balance with the same API key: documented (10/12/2026) | none | [Reader](#readers) |
| OpenRouter | `x-ratelimit-*` where sent | Cap of the API key: documented; account credits need a management key (10/12/2026) | none | [Reader](#readers) |
| Moonshot, SiliconFlow | not verified | Balance with the same API key: documented (10/12/2026) | none | [Reader](#readers) |
| xAI | not verified | Balance needs a management key, a different credential (10/12/2026) | none | no reader (`unsupported`) |
| Mistral | not verified | none found with the API key (10/12/2026) | none | no reader (`unsupported`) |
| Others (Google, Bedrock, Ollama, web providers) | not verified in this item | not verified | none | no header source; use declared or measured. Web-session scraping is not done |

Undocumented channels are optional, switchable and degrade safely: the result is always the next valid source.
