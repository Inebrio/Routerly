---
title: Budgets & Limits
sidebar_position: 6
---

# Budgets & limits

Routerly has a three-level budget hierarchy that lets you control spending per model, per router and per individual token. Budgets can be configured for any metric — cost, call count, or token usage — over a rolling or calendar window.

---

## Budget hierarchy

```
Model budget (global)
└── Router budget (per model of the router)
    └── Per-token budget (per model of the token)
```

On top of these, a router can belong to a [spend group](#spend-groups-organisation-and-team-budgets): a ceiling shared by several routers. [Spend limits](#spend-limits-per-user-and-per-model) add a ceiling on a user, on a model for a user, or inside a group.

A request must pass **all** applicable budget checks before Routerly forwards it to a provider. If every candidate model of the router is over a limit, Routerly returns `429` with the error format of the lane the client used (see [What Happens When a Budget Is Exhausted](#what-happens-when-a-budget-is-exhausted)).

:::caution Passthrough routers are not covered
None of the budget or limit checks on this page apply to **Passthrough** routers. A Passthrough router forwards the request with the client's own upstream credential and no model resolution, so Routerly has no price to attribute — usage records for that traffic always show `cost: null`. Set budgets on the model or token as usual for regular routers; a Passthrough router bypasses them entirely, by design, regardless of any budget configured elsewhere in the account.
:::

### Level matrix

| Level | Set on | Surfaces | Inherits from | Override |
|-------|--------|----------|---------------|----------|
| Model | the model (`limits`) | Dashboard (Models), CLI (`model add\|edit`), API | none: it is the base | none |
| Router | the router's entry for that model (`limits`, `limitsMode`) | `routers.json` only | model | `replace` (default), `extend`, `disable` |
| Token | the token's entry for that model (`limits`, `limitsMode`) | Dashboard (router → Tokens), CLI (`router token edit --add-limit`), API (`limitsMode` too: `--limits-mode`, selector, field) | router, then model | `replace` (default), `extend`, `disable` |

A level with no limits and no mode is transparent: the limits of the level above apply unchanged. Each level counts its own usage: a token limit counts that token's calls, a router limit counts the calls of the whole router.

---

## Budget levels

### Global budget

Applies to every request that uses the model, across all routers. It is the base every other level inherits.

Set on the model: **Models** → edit the model → **Limits**, or `routerly model add|edit --limits-json`.

### Router budget

Applies to requests a router sends to one of its models (`limits` on the model entry of the router). It has no dashboard or CLI editor: write it in `routers.json` (see the note under Configuring Budgets).

### Per-token budget

Applies to requests made with a specific router token. Configured in the router's **Tokens** tab. A token limit decides *which cap applies* to that token (it replaces the router or model limit), but the usage that fills it is counted over the router for that model, not over the calls of that single token. To keep two teams apart, give each team its own router.

### Spend groups (organisation and team budgets)

A **spend group** is one ceiling shared by several routers. It has its own limits, a list of routers and an optional parent group, so you can model **organisation > team** (any depth, no cycles).

- **What it counts.** The successful calls of its routers and of every child group's routers, on **all models**: a group limit is not per model. Metrics: `cost`, `calls`, `input_tokens`, `output_tokens`, `total_tokens` (not `provider_units`, which is per model). Windows and periods work as in [Window Types](#window-types).
- **What it blocks.** When a limit of a group is reached, every router of that group and of its child groups is refused, with the same `429` as an exhausted model budget, streaming or not. A parent's limit therefore blocks the child routers; a child's limit never blocks its parent or its siblings.
- **Membership.** A router is in at most one group. Orchestrators and Passthrough routers cannot join (Passthrough has no price to count, see above). Deleting a router removes it from its group; deleting a group lifts its ceiling and moves its child groups up to its parent.
- **Margin rule.** Same as every other limit: the check is `spent >= cap` before the call, so one call can overshoot.
- **Where.** Dashboard **Spend groups**, CLI `routerly spend-groups`, API `/api/spend-groups`. Permissions `spend-groups:read` and `spend-groups:manage`.

A team is still, in the simplest case, a router with one token per application; a spend group is for when one team or organisation owns several routers and needs a single cap.

With [single sign-on](../guides/single-sign-on.md) an identity provider group can be mapped to a role and to the routers its members may use; that gives access, not a budget. To cap the spend of those routers together, put them in a spend group.

| Capability | Status |
|------------|--------|
| Limits on model, router (per model), token (per model) | Available, enforced on every request |
| Parent/child inheritance between those levels (`replace`, `extend`, `disable`) | Available, see [Limit Modes](#limit-modes-per-router-and-per-token-budgets) |
| Organisation / team spend groups with their own limits | Available, see above |
| Team membership | Assigned by an admin (`--routers`, `router member add`), or from an IdP group with single sign-on |
| Login with an identity provider and mapping of IdP groups to teams | Available with [single sign-on](../guides/single-sign-on.md): an IdP group maps to a role and routers, not to a budget |

No limit depends on the IdP group a user belongs to. A limit on a user exists only as a [spend limit](#spend-limits-per-user-and-per-model), and follows the user assigned to the token.

### Spend limits (per user and per model)

A **spend limit** is a ceiling on the calls of one user, of one user on one model, or of either inside a spend group. The user of a call is the user assigned to its token (`userId`). None exists until it is created.

Limits are stored in `config/spend-limits.json`, one record each: `id`, the targets `userId`, `modelId`, `spendGroupId`, a `limits` list and `createdAt`. They are managed with the [spend limits API](../api/management.md#spend-limits), which also reports how much of each one is used; there is no CLI command or dashboard page for them yet.

| Targets | Counts | Stops |
|---------|--------|-------|
| user | every call of the user, on every router | the user, on every model |
| user + model | the user's calls to the model | that model for that user |
| user + group | the user's calls through the group's routers | the user on those routers |
| user + group + model | the user's calls to the model through the group's routers | that model for that user on those routers |
| group + model | every call to the model through the group's routers | that model for everybody on those routers |

A model alone and a group alone are not spend limits: use the model limit with the "all routers" scope, or the group's own limits. The (user, model, group) triple identifies a limit.

- **Combination.** Every limit that applies must have budget left, together with model, router, token and group limits; the strictest wins. One successful call counts on every limit that matches it. Router and token limit modes (`replace`, `disable`) do not affect spend limits.
- **Group.** The routers of the group and of its child groups, as for the group's own limits: a limit on a parent group also holds on the child groups' routers.
- **Metrics and windows.** `cost`, `calls`, `input_tokens`, `output_tokens`, `total_tokens`, on calendar `period` or `rolling` windows (UTC). `provider_units`, `session` and `days` windows, `providerWindow` and `scope` do not apply.
- **No user.** A token without a user is under no user limit. Calls recorded without a user, including all calls made before the token was assigned, count for no user limit.
- **Deleted targets.** A limit naming a deleted user, model or group stays in the file, matches nothing and blocks nothing. The API lists it with `orphan: true`.
- **Experiments.** A call through an experiment token counts on the router of the variant that served it.
- **Concurrency.** Like every limit, it is checked before the call and the call is counted when it ends, so calls running together can pass the ceiling by their own cost.
- **Passthrough** calls are outside budgets, spend limits included.

---

## Metrics

Each budget limit tracks one metric:

| Metric | Description |
|--------|-------------|
| `cost` | USD cost calculated from token prices |
| `calls` | Total number of API requests |
| `input_tokens` | Total input tokens consumed |
| `output_tokens` | Total output tokens generated |
| `total_tokens` | Sum of input and output tokens |
| `provider_units` | Provider-defined units (e.g. GitHub Copilot premium requests): each successful call counts `unitsPerCall` units (default 1, e.g. the model's premium-request multiplier) |

---

## Window types

Budgets reset based on the configured window type.

### Period windows

Reset at the start of each calendar period:

| Window | Resets |
|--------|--------|
| `hourly` | Top of each hour |
| `daily` | Midnight (UTC) |
| `weekly` | Monday midnight (UTC) |
| `monthly` | 1st of each month |
| `yearly` | January 1st |

### Rolling windows

Track usage over a sliding time window:

| Window | Period |
|--------|--------|
| `rolling_second` | Last 1 second |
| `rolling_minute` | Last 60 seconds |
| `rolling_hour` | Last 3,600 seconds |
| `rolling_day` | Last 86,400 seconds |
| `rolling_week` | Last 7 days |
| `rolling_month` | Last 30 days |

### Session and N-day windows (model limits)

For subscription-style quotas a model limit can also use `windowType: "session"` (`sessionHours`: the window opens at the first use after the previous one ended and resets after that many hours, e.g. 5) or `windowType: "days"` (`periodDays` + `anchorDate`: fixed N-day periods counted from the start date). A model whose session/period quota is exhausted is excluded from routing until the reset. `routerly model limits <id>` and the model page show remaining quota and reset time.

### Provider quotas on a model

A model limit that mirrors a provider quota (subscription window, monthly allowance) takes three optional fields:

| Field | Meaning |
|-------|---------|
| `scope: "global"` | Usage is counted across every router (a provider quota is shared). Without it a model limit counts the current router only, as before. |
| `providerWindow` | Provider window to read real data from, e.g. `requests`, `tokens`, `input-tokens` (Anthropic API `anthropic-ratelimit-*` headers, OpenAI `x-ratelimit-*` headers) or `unified-5h` / `unified-7d` (Anthropic subscription headers, **not verified** against official documentation: used only if the provider sends them). |
| `unitsPerCall` | With `metric: "provider_units"`, units one call consumes. |

**Source of the data.** Routerly reads quota headers on every provider response (numbers and reset time only, never request content or credentials). When fresh provider data exists for the limit's `providerWindow`, used = provider utilisation x `value`, reset = provider reset, and the status shows `source: "provider"`; otherwise the value is Routerly's own estimate from its usage records (`source: "estimated"`). The last provider readings are kept across restarts in [`data/provider-limits.json`](../reference/config-files.md#data-provider-limits), with their original read time. Provider data counts only while its reset is in the future: the rate-limit buckets of an API key (Anthropic `requests`, OpenAI `x-ratelimit-*`) refill within seconds, so after that the status goes back to `estimated`. The `provider` source stays visible for the whole window with long windows (subscription `unified-*`, buckets that reset in hours). The estimate only sees traffic through the gateway (see the internal analysis `docs/analysis/provider-limits.md` in the repository).

**Limits from the provider catalog.** A catalog entry can declare known limits of a model, each with a mandatory `source` (URL or document). A limit without `source` is ignored: the catalog never invents values and a model without a sourced limit stays without limits. Catalog limits apply when the model has no limits of its own and are shown with their reference.

```json
{ "id": "example-model", "input": 0, "output": 0,
  "limits": [{ "metric": "provider_units", "windowType": "period", "period": "monthly", "value": 300, "source": "https://docs.github.com/en/copilot/concepts/billing/copilot-requests" }] }
```

**Routing.** A model whose quota is used up is excluded until `resetsAt` and readmitted automatically at the reset. Near the limit, the `budget-remaining` policy can penalise the model with `nearLimit` and `penalty` (scores only, see [Routing](./routing.md#budget-remaining)).

---

### Prepaid balance floor

A model limit with `metric: "cost"` and `providerWindow: "balance"` keeps money on a prepaid account: `value` is the **minimum balance in USD**, and the model stops when the balance read is at or under it. The window type of the limit does not matter (a balance has no reset).

```json
{ "metric": "cost", "windowType": "period", "period": "monthly", "value": 5, "providerWindow": "balance" }
```

- The balance comes from the [provider read](../reference/quota-sources.md#readers), or from a declared `balance` window in USD.
- The limit status reads `monthly (balance, minimum $5)`: `value` is what can be spent above the floor, counted from the [derived or real ceiling](../reference/quota-sources.md#prepaid-balance), `current` what was spent of it, `remaining` the balance minus the floor.
- **An unknown balance never stops a model**: nothing read yet, the reading expired with the endpoint down, or a value not in USD (`monthly (balance unknown)`). Routerly's own spend is not used as a substitute. Add a period budget when you also need a cap that holds without the provider.
- Any other metric with `providerWindow: "balance"` is refused with `400`.
- An OpenRouter key whose cap resets daily, weekly or monthly has no `balance`: set the limit on `daily`, `weekly` or `monthly`.

## Limit modes (per-router and per-token budgets)

The `limitsMode` of a router entry or a token entry controls how its limits interact with the level above (model, then router). A level with no limits and no mode is transparent:

| Mode | Behaviour |
|------|-----------|
| `replace` (default) | This level's limits override the inherited ones entirely |
| `extend` | This level's limits stack on top of the inherited ones (all must pass) |
| `disable` | No budget limit at all for this level and below, regardless of inherited limits |

---

## Configuring budgets

### Dashboard

**Global budget (per model):** Open **Models**, edit the model, then the **Limits** section.
**Per-token budget:** Open the router → **Tokens** tab → click the edit icon next to a token. The editor shows the limit inherited from the model so you can see what you are overriding.

### CLI

Global limits are set on the model. `model add` has two cost shorthands; `model edit` takes the full limits array:

```bash
routerly model add --id gpt-5-mini --provider openai --connection my-openai --daily-budget 5.00 --monthly-budget 50.00

routerly model edit gpt-5-mini --limits-json \
  '[{"metric":"cost","windowType":"period","period":"monthly","value":100},
    {"metric":"calls","windowType":"rolling","rollingAmount":1,"rollingUnit":"minute","value":60}]'
```

Per-token limits are set on the token, one spec per model:

```bash
routerly router token edit "My App" <token-id> \
  --add-limit "gpt-5-mini:cost:period:daily:5"
```

The mode (`replace` by default, `extend` or `disable`, see Limit Modes) is set per model, with the CLI `--limits-mode "gpt-5-mini:extend"` (repeatable), with the **Limits mode** selector on the dashboard token editor, or with `limitsMode` on the model entry of `PUT /api/routers/:id/tokens/:tokenId` (400 for any other value).

:::note
The router level (`limits` on a router's model entry) is honoured at request time but has no dashboard or CLI editor yet: it can only be written directly in `routers.json`. Set budgets on the model or on the token instead.
:::

---

## What happens when a budget is exhausted

Routerly skips a model that is over any applicable limit and tries the next one. When none is left it answers **HTTP 429** without calling a provider, in the error format of the lane:

- OpenAI lane (`/v1/chat/completions`, streaming or not): `{"error":{"message":"Usage limit exceeded for user ann@example.com: daily limit of $5.00 reached. Resets at 2026-12-11T00:00:00.000Z.","type":"insufficient_quota"}}`
- Anthropic lane (`/v1/messages`): `{"type":"error","error":{"type":"rate_limit_error","message":"Usage limit exceeded for user ann@example.com: daily limit of $5.00 reached. Resets at 2026-12-11T00:00:00.000Z."}}`

The message names one exhausted limit as `Usage limit exceeded for <subject>: <window> limit of <value> reached. Resets at <ISO time>.`

- `<value>` is an amount in dollars for cost limits, else a count with its unit (`50 requests`, `1000 input tokens`).
- `<subject>` is `user <email>`, `model <name>` or `group <name>`; a user or model limit scoped to a group adds `in group <name>`. Router, token and global limits are reported on the model.
- When several limits are exhausted, the one that resets last is named, because retrying earlier cannot succeed (on a tie: user, then model, then group). A limit with nothing to reset has no `Resets at` sentence.
- Only the configured value is written, never the amount consumed: a group or model limit also holds other users' spend.
- The trace of the call lists every violated limit with its level and reset time (`router:intake` and `budget:checked`).

**Margin rule.** Same as every other limit: the check is `spent >= cap` before the call, so one call can overshoot.
- **Where.** Dashboard **Spend groups**, CLI `routerly spend-groups`, API `/api/spend-groups`. Permissions `spend-groups:read` and `spend-groups:manage`.

A team is still, in the simplest case, a router with one token per application; a spend group is for when one team or organisation owns several routers and needs a single cap.

With [single sign-on](../guides/single-sign-on.md) an identity provider group can be mapped to a role and to the routers its members may use; that gives access, not a budget. To cap the spend of those routers together, put them in a spend group.

| Capability | Status |
|------------|--------|
| Limits on model, router (per model), token (per model) | Available, enforced on every request |
| Parent/child inheritance between those levels (`replace`, `extend`, `disable`) | Available, see [Limit Modes](#limit-modes-per-router-and-per-token-budgets) |
| Organisation / team spend groups with their own limits | Available, see above |
| Team membership | Assigned by an admin (`--routers`, `router member add`), or from an IdP group with single sign-on |
| Login with an identity provider and mapping of IdP groups to teams | Available with [single sign-on](../guides/single-sign-on.md): an IdP group maps to a role and routers, not to a budget |

No limit depends on the IdP group a user belongs to. A limit on a user exists only as a [spend limit](#spend-limits-per-user-and-per-model), and follows the user assigned to the token.

### Spend limits (per user and per model)

A **spend limit** is a ceiling on the calls of one user, of one user on one model, or of either inside a spend group. The user of a call is the user assigned to its token (`userId`). None exists until it is created.

Limits are stored in `config/spend-limits.json`, one record each: `id`, the targets `userId`, `modelId`, `spendGroupId`, a `limits` list and `createdAt`. There is no management API, CLI command or dashboard page for them yet.

| Targets | Counts | Stops |
|---------|--------|-------|
| user | every call of the user, on every router | the user, on every model |
| user + model | the user's calls to the model | that model for that user |
| user + group | the user's calls through the group's routers | the user on those routers |
| user + group + model | the user's calls to the model through the group's routers | that model for that user on those routers |
| group + model | every call to the model through the group's routers | that model for everybody on those routers |

A model alone and a group alone are not spend limits: use the model limit with the "all routers" scope, or the group's own limits. The (user, model, group) triple identifies a limit.

- **Combination.** Every limit that applies must have budget left, together with model, router, token and group limits; the strictest wins. One successful call counts on every limit that matches it. Router and token limit modes (`replace`, `disable`) do not affect spend limits.
- **Group.** The routers of the group and of its child groups, as for the group's own limits: a limit on a parent group also holds on the child groups' routers.
- **Metrics and windows.** `cost`, `calls`, `input_tokens`, `output_tokens`, `total_tokens`, on calendar `period` or `rolling` windows (UTC). `provider_units`, `session` and `days` windows, `providerWindow` and `scope` do not apply.
- **No user.** A token without a user is under no user limit. Calls recorded without a user, including all calls made before the token was assigned, count for no user limit.
- **Deleted targets.** A limit naming a deleted user, model or group stays in the file, matches nothing and blocks nothing.
- **Experiments.** A call through an experiment token counts on the router of the variant that served it.
- **Concurrency.** Like every limit, it is checked before the call and the call is counted when it ends, so calls running together can pass the ceiling by their own cost.
- **Passthrough** calls are outside budgets, spend limits included.

---

## Metrics

Each budget limit tracks one metric:

| Metric | Description |
|--------|-------------|
| `cost` | USD cost calculated from token prices |
| `calls` | Total number of API requests |
| `input_tokens` | Total input tokens consumed |
| `output_tokens` | Total output tokens generated |
| `total_tokens` | Sum of input and output tokens |
| `provider_units` | Provider-defined units (e.g. GitHub Copilot premium requests): each successful call counts `unitsPerCall` units (default 1, e.g. the model's premium-request multiplier) |

---

## Window types

Budgets reset based on the configured window type.

### Period windows

Reset at the start of each calendar period:

| Window | Resets |
|--------|--------|
| `hourly` | Top of each hour |
| `daily` | Midnight (UTC) |
| `weekly` | Monday midnight (UTC) |
| `monthly` | 1st of each month |
| `yearly` | January 1st |

### Rolling windows

Track usage over a sliding time window:

| Window | Period |
|--------|--------|
| `rolling_second` | Last 1 second |
| `rolling_minute` | Last 60 seconds |
| `rolling_hour` | Last 3,600 seconds |
| `rolling_day` | Last 86,400 seconds |
| `rolling_week` | Last 7 days |
| `rolling_month` | Last 30 days |

### Session and N-day windows (model limits)

For subscription-style quotas a model limit can also use `windowType: "session"` (`sessionHours`: the window opens at the first use after the previous one ended and resets after that many hours, e.g. 5) or `windowType: "days"` (`periodDays` + `anchorDate`: fixed N-day periods counted from the start date). A model whose session/period quota is exhausted is excluded from routing until the reset. `routerly model limits <id>` and the model page show remaining quota and reset time.

### Provider quotas on a model

A model limit that mirrors a provider quota (subscription window, monthly allowance) takes three optional fields:

| Field | Meaning |
|-------|---------|
| `scope: "global"` | Usage is counted across every router (a provider quota is shared). Without it a model limit counts the current router only, as before. |
| `providerWindow` | Provider window to read real data from, e.g. `requests`, `tokens`, `input-tokens` (Anthropic API `anthropic-ratelimit-*` headers, OpenAI `x-ratelimit-*` headers) or `unified-5h` / `unified-7d` (Anthropic subscription headers, **not verified** against official documentation: used only if the provider sends them). |
| `unitsPerCall` | With `metric: "provider_units"`, units one call consumes. |

**Source of the data.** Routerly reads quota headers on every provider response (numbers and reset time only, never request content or credentials). When fresh provider data exists for the limit's `providerWindow`, used = provider utilisation x `value`, reset = provider reset, and the status shows `source: "provider"`; otherwise the value is Routerly's own estimate from its usage records (`source: "estimated"`). The last provider readings are kept across restarts in [`data/provider-limits.json`](../reference/config-files.md#data-provider-limits), with their original read time. Provider data counts only while its reset is in the future: the rate-limit buckets of an API key (Anthropic `requests`, OpenAI `x-ratelimit-*`) refill within seconds, so after that the status goes back to `estimated`. The `provider` source stays visible for the whole window with long windows (subscription `unified-*`, buckets that reset in hours). The estimate only sees traffic through the gateway (see the internal analysis `docs/analysis/provider-limits.md` in the repository).

**Limits from the provider catalog.** A catalog entry can declare known limits of a model, each with a mandatory `source` (URL or document). A limit without `source` is ignored: the catalog never invents values and a model without a sourced limit stays without limits. Catalog limits apply when the model has no limits of its own and are shown with their reference.

```json
{ "id": "example-model", "input": 0, "output": 0,
  "limits": [{ "metric": "provider_units", "windowType": "period", "period": "monthly", "value": 300, "source": "https://docs.github.com/en/copilot/concepts/billing/copilot-requests" }] }
```

**Routing.** A model whose quota is used up is excluded until `resetsAt` and readmitted automatically at the reset. Near the limit, the `budget-remaining` policy can penalise the model with `nearLimit` and `penalty` (scores only, see [Routing](./routing.md#budget-remaining)).

---

### Prepaid balance floor

A model limit with `metric: "cost"` and `providerWindow: "balance"` keeps money on a prepaid account: `value` is the **minimum balance in USD**, and the model stops when the balance read is at or under it. The window type of the limit does not matter (a balance has no reset).

```json
{ "metric": "cost", "windowType": "period", "period": "monthly", "value": 5, "providerWindow": "balance" }
```

- The balance comes from the [provider read](../reference/quota-sources.md#readers), or from a declared `balance` window in USD.
- The limit status reads `monthly (balance, minimum $5)`: `value` is what can be spent above the floor, counted from the [derived or real ceiling](../reference/quota-sources.md#prepaid-balance), `current` what was spent of it, `remaining` the balance minus the floor.
- **An unknown balance never stops a model**: nothing read yet, the reading expired with the endpoint down, or a value not in USD (`monthly (balance unknown)`). Routerly's own spend is not used as a substitute. Add a period budget when you also need a cap that holds without the provider.
- Any other metric with `providerWindow: "balance"` is refused with `400`.
- An OpenRouter key whose cap resets daily, weekly or monthly has no `balance`: set the limit on `daily`, `weekly` or `monthly`.

## Limit modes (per-router and per-token budgets)

The `limitsMode` of a router entry or a token entry controls how its limits interact with the level above (model, then router). A level with no limits and no mode is transparent:

| Mode | Behaviour |
|------|-----------|
| `replace` (default) | This level's limits override the inherited ones entirely |
| `extend` | This level's limits stack on top of the inherited ones (all must pass) |
| `disable` | No budget limit at all for this level and below, regardless of inherited limits |

---

## Configuring budgets

### Dashboard

**Global budget (per model):** Open **Models**, edit the model, then the **Limits** section.
**Per-token budget:** Open the router → **Tokens** tab → click the edit icon next to a token. The editor shows the limit inherited from the model so you can see what you are overriding.

### CLI

Global limits are set on the model. `model add` has two cost shorthands; `model edit` takes the full limits array:

```bash
routerly model add --id gpt-5-mini --provider openai --connection my-openai --daily-budget 5.00 --monthly-budget 50.00

routerly model edit gpt-5-mini --limits-json \
  '[{"metric":"cost","windowType":"period","period":"monthly","value":100},
    {"metric":"calls","windowType":"rolling","rollingAmount":1,"rollingUnit":"minute","value":60}]'
```

Per-token limits are set on the token, one spec per model:

```bash
routerly router token edit "My App" <token-id> \
  --add-limit "gpt-5-mini:cost:period:daily:5"
```

The mode (`replace` by default, `extend` or `disable`, see Limit Modes) is set per model, with the CLI `--limits-mode "gpt-5-mini:extend"` (repeatable), with the **Limits mode** selector on the dashboard token editor, or with `limitsMode` on the model entry of `PUT /api/routers/:id/tokens/:tokenId` (400 for any other value).

:::note
The router level (`limits` on a router's model entry) is honoured at request time but has no dashboard or CLI editor yet: it can only be written directly in `routers.json`. Set budgets on the model or on the token instead.
:::

---

## What happens when a budget is exhausted

Routerly skips a model that is over any applicable limit and tries the next one. When none is left it answers **HTTP 429** without calling a provider, in the error format of the lane:

- OpenAI lane (`/v1/chat/completions`, streaming or not): `{"error":{"message":"Usage limit exceeded for every model of this router.","type":"insufficient_quota"}}`
- Anthropic lane (`/v1/messages`): `{"type":"error","error":{"type":"rate_limit_error","message":"Usage limit exceeded for every model of this router."}}`

**Margin rule.** Routerly compares the spend already recorded in the window with the cap: a model is skipped when `spent >= cap`. It does not estimate the cost of the incoming request (no `max_tokens` projection). A small cap on a token (for example $0.05) is therefore consumed by the usage already recorded in the window: once recorded spend reaches the cap the traffic moves to the next model, even if one more call would cost less than the cap. A single call can still overshoot the cap, because the check happens before the call.

Once the window resets (for example at the start of next month), requests are accepted again. Blocked requests appear in usage reports with outcome `blocked`, zero tokens and zero cost (`routerly report usage` adds `N blocked` to its summary).

---

## Worked example: two teams

Two teams share one OpenAI account. Each gets a router and a token; the support team is capped at 1,000 calls a month, research at 200.

```bash
routerly model add --id gpt-5-mini --provider openai --connection my-openai --input-price 0.25 --output-price 2

routerly router create --name support
routerly router model add support gpt-5-mini
routerly router token create support              # prints the token once; note its id
routerly router token edit support <support-token-id> \
  --add-limit "gpt-5-mini:calls:period:monthly:1000"

routerly router create --name research
routerly router model add research gpt-5-mini
routerly router token create research
routerly router token edit research <research-token-id> \
  --add-limit "gpt-5-mini:calls:period:monthly:200"
```

Each team calls Routerly with its own token. The 201st research call in a month gets `429` while support keeps working. The token limit replaces any router or model limit for that model (mode `replace`); it does not add the two teams together. To see usage per team: `routerly report usage --router research`.

### How exact limits are

Sequential requests stop exactly at the limit, even when sent back to back. Two margins remain: requests that run at the same time are checked before any of them has been recorded, so they can exceed a limit by up to the number of concurrent requests; and token and cost limits are checked before a call, when its own usage is not yet known, so the call that crosses the limit completes.

---

## Notifications

You can configure Routerly to send an alert when a budget reaches a configured threshold (e.g. 80% used) or when it is exhausted. Model quotas (a model's own limits, counted across routers or read from the provider) raise `budget.quota_threshold_reached` at 80%, `budget.quota_exhausted` and `budget.quota_reset`, once per window. A connection's subscription windows (`unified-5h`, `unified-7d`, family windows) raise the same three events at the thresholds set in its `quota.alertAt`, off when the list is absent or empty: see [Quota alerts](../reference/quota-sources.md#quota-alerts). See [Concepts: Notifications](./notifications.md) for setup.
