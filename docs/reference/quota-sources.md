# Real-quota sources

Routerly can read how much quota a provider account has left and use it instead of its own estimate (limits with a `providerWindow`, see [budgets and limits](../concepts/budgets-and-limits.md)). The data belongs to the **connection** (the account), not to a model.

## Order and expiry

For a window key such as `unified-5h`, the first valid source answers:

1. `provider`: a value read from a provider endpoint. Not implemented: no documented endpoint usable with the credentials already on a connection (see the catalog below).
2. `header`: the provider's limit headers on every response, streaming or not. Valid until the provider's reset, or `quota.headerMaxAgeSec` after it was read.
3. `declared`: a reading the operator typed in (`quota.declared[]`). Valid until its `resetsAt` or `declaredAt + ttlSec` (default 24 h).
4. `measured`: Routerly's own usage records (the estimate used before this feature). Always available.

A source that has a value that is no longer valid is skipped and the answer is marked `stale`. Absent sources are skipped silently (`stale` false). Every limit snapshot of a limit with a `providerWindow` carries `quotaSource` (`header | declared | measured`) and `stale`; the `budget-remaining` routing trace reports them as `quota_source` and `stale` in the `detail` of each candidate's entry (the tightest limit), and so does [`window-pacing`](../concepts/routing.md#window-pacing) for its tightest window; the dashboard shows them in the call's detail in Usage.

## `ProviderQuotaSource` (reading the windows)

A source is an optional, replaceable object (`modules/budget/quota-source.ts`): `{ origin, readings(ctx, now) }`. For a connection it returns, per window (session, day, week, month, rolling), a reading with: `window`, `kind`, `unit` (`percent | requests | tokens | usd | units`), `limit`, `used`, `remaining`, `resetsAt`, `readAt`, `validUntil` and `origin`. `resolveQuotaWindow` walks the sources in the order above and returns the first reading that is still valid, with `stale`; `listQuotaWindows` does it for every window any source knows. A window with no valid reading in any source is left out (no data is not guessed). The header and declared sources are built in; a provider source, once a channel is verified, goes in front of them without touching the rest.

Read it:
- API `GET /api/connections/{id}/quota` (`connections:read`) returns `{ windows: [...] }`, one entry per window with the fields above plus `stale`. The `measured` entries come from the limits with a `providerWindow` of the connection's models (first limit per window).
- CLI `routerly connections quota <connection> [--json]`.
- Dashboard: connection form, "Current readings" under the quota sources (saved connections only).
- Policies in code: `getConnectionQuotaWindows(connectionId)` in `modules/budget`. Consumer: the [`quota-reserve`](../concepts/routing.md#quota-reserve) policy, which counts only windows of kind session, daily, weekly and monthly as quota (not the `rolling` rate-limit ones).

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

No source performs an extra call to the provider, so there is no read cache or read frequency to configure; `headerMaxAgeSec` and `ttlSec` bound how old a value may be. Credentials are never read from anywhere but the connection, and no header that carries a credential is kept.

## Pause after a 429 (rate limit)

The quota headers of an **error** answer are read like those of a success, on every path that uses a connection's credential (adapter and verbatim OAuth/API-key lanes). `/passthrough` (the client's own credential) and `count_tokens` (local estimate) are excluded.

After a 429 the connection, or the called model, is not called again until the provider restores the limit. The end of the pause is the longest of: the window the provider declared rejected (`anthropic-ratelimit-unified-<w>-status: rejected` with its `-reset`, or the overall `unified-status`/`unified-reset`; `representative-claim` only names the window), `Retry-After`, and the last reading of the connection at 100% with a reset still ahead. A reset in the past or unreadable is ignored; a reset beyond 8 days is cut to 8 days. Without any of these data, the pause is 30 s, doubled on every consecutive 429 up to 15 minutes; a success resets the step, and a 429 without data during a running pause neither extends nor shortens it. A successful answer never starts a pause.

The level follows the window name: `unified-5h`, `unified-7d` and the overall status stop the connection; a family window such as `unified-7d_opus` stops only the model that was called (the other models of the connection keep answering). With several rejected windows at one level, the farthest reset wins. `GET /api/resilience` reports `reason` (`provider-limit`), `window` and `origin` (`provider | retry-after | backoff`) with `cooldownUntil`. With `quota.header: false` the unified headers and the saved readings do not count for the pause (the readings are still recorded); `Retry-After` and the doubling stay. Family windows are read from the headers only: they are not accepted as `providerWindow` of a limit.

## Catalog of sources by provider

Verification status: **documented** = the provider's public API reference describes it; **observed** = seen on real responses but not in an official reference; **none** = no channel found.

| Provider | Header limits | Account/credit endpoint | Session/week values of a subscription | Decision |
|---|---|---|---|---|
| OpenAI (API key) | `x-ratelimit-limit/remaining/reset-requests\|tokens`: documented | No endpoint usable with a normal API key (usage and costs need an admin key, a different credential) | none | header source on; no endpoint |
| Anthropic (API key) | `anthropic-ratelimit-<requests\|tokens\|input-tokens\|output-tokens>-limit/remaining/reset`: documented | Usage and cost API needs an admin key, a different credential | none | header source on; no endpoint |
| Anthropic (OAuth, subscription) | `anthropic-ratelimit-unified-5h\|7d-utilization/reset`: observed, not documented | none official | Only through those undocumented headers; using subscription credentials outside the provider's app may breach its terms | Read only when the provider sends them; disable per connection with `quota.header: false`; declared values as the supported alternative |
| OpenAI-compatible / custom | `x-ratelimit-*` where the upstream sends them: depends on the upstream | none | none | header source on, degrades to declared/measured |
| Azure OpenAI | `x-ratelimit-*-requests\|tokens`: documented | none | none | header source on |
| Others (Google, Mistral, Bedrock, Ollama, web providers) | not verified in this item | not verified | none | no header source; use declared or measured. Web-session scraping is not done |

Undocumented channels are optional, switchable and degrade safely: the result is always the next valid source.
