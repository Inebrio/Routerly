---
title: Usage
sidebar_position: 6
---

# Dashboard: Usage

The Usage page provides aggregate analytics, per-model performance breakdown, and per-request logs across all routers. Use it to understand spending patterns, investigate errors, and drill into individual request traces.

---

## Summary statistics

The top row shows aggregated totals for the selected filter set:

![Usage page showing the filter bar, the summary cards, and the per-model breakdown](../assets/screenshot-usage.png)

| Card | Description |
|------|-------------|
| **Total cost** | USD cost of all successful calls in the period. It reads **n/a** when none of those calls has a known price (for example a model with no price set, or passthrough traffic): an unknown cost is never shown as `$0`. When only some calls are priced the card shows their sum and says how many calls without a price it leaves out. A partial amount under Completion, Router and Guardrail calls, in the per-model Cost column and in the Calls list is followed by **(+N n/a)**, the calls whose cost is unknown. Calls included in a subscription are never priced as `$0`: a total where every call is included reads **Included in the subscription**, and a mixed total reads **the amount + subscription** (hover to see how many calls the plan covers). The card then says how many calls are included and draws no saving, because the comparison prices every call while the real cost leaves the included ones out. When routing came out ahead, a bar draws the counterfactual bill to scale: the coloured part is what was paid, the gap is what routing saved, and the caption names the model it is compared against. A saving of zero or less gets no bar. |
| **Tokens** | Tokens in and out for the period, in compact form (`1.2k`, `4.3M`), split to scale by a bar. The caption breaks it into in and out; a second line gives the prompt cache: tokens read, written and not cached, `n/a` for a value no call reported, and how many calls carry no cache data (the line is absent when the period has no answered call). When optimizers cut tokens, their measured total is the next line (followed by `N cut by the compactor` when the compactor removed tokens too, counted separately); otherwise it is the estimated difference against always using the comparison model. |
| **Total calls** | All usage records (completion + routing + guardrail + blocked) |
| **Completion calls** | Main model inference calls, with their total cost |
| **Router calls** | Model calls Routerly makes to decide routing (routing policies, ranking and call configuration), with their cost. It does **not** count client requests that went through a router: those are Completion calls. A router whose policies make no model call (for example `cheapest` or `fastest`) leaves this card at 0. The card says so under the number |
| **Guardrail calls** | Model calls made by security rules (semantic, topic, moderation), with cost |
| **Blocked calls** | Requests blocked by a guardrail rule, on the request (no model is called) or on the answer of a model, and requests refused because a guardrail judge is over its budget. Shown only when at least one blocked call exists in the period. |
| **Errors** | Failed model calls -- blocked calls are counted separately and excluded from this number |

The **Completion calls** and **Router calls** cards double as filters: clicking
one sets the Caller filter to that kind and outlines the card, clicking it again
clears the filter.

Guardrail judge calls are charged to the router like any other model call and are subject to the router's budget limits. The record of a block has zero cost and zero tokens; when a model had already answered, its call is recorded too, with its cost.

What routing saved is read on the two cards that carry the numbers it changed:
money on **Total cost**, tokens on **Tokens**. There is no separate saving card,
and no time-saved figure.

---

## What routing saved

Below the summary cards, the same chart the [Overview](overview.md#what-routing-saved)
carries, over the filtered records rather than the whole instance: what the
traffic cost, moved and took, against what the same calls would have cost, moved
and taken on each single model that could have served them. The metric selector
switches between **Cost**, **Tokens** and **Speed**, and the legend toggles each
model line.

It follows every filter on the page but does not follow the live refresh: the
comparison is expensive, so it is recomputed when the window or the filters
change, not every two seconds.

---

## Filters

| Filter | Description |
|--------|-------------|
| **Period** | Preset time window (today, this month, etc.) or custom range |
| **Router** | Filter to a specific router |
| **Model** | Filter to specific model IDs |
| **Token** | Filter to the traffic that came in on specific router tokens |
| **Experiment** | Filter to the calls made with the token of one or more [experiments](../concepts/experiments.md): the cards, the rankings, quota consumption and the calls list then show only those. Calls recorded before experiment attribution that carry only the experiment's token are included. A deleted experiment that still has calls in the window is listed as **Experiment deleted** followed by the first eight characters of its id, so several can be told apart. Shown when there is at least one experiment (or a deleted one with calls) and the user holds `experiments:read` |
| **Caller** | Who made the call: the client (`Completion`), the router, the guardrail pipeline, an experiment judge, the compactor (`Compaction`), or the response rewrite (`Rewrite`) |
| **Type** | What the call asked for, taken from the endpoint the client hit: `Chat`, `Text completion`, `Embedding`, `Rerank`, `Image`, `Audio` |
| **Accessory requests** | `All`, `Work only`, `Accessory only`, or one kind: see [Accessory requests](../concepts/routing.md#accessory-requests) |
| **Status** | `All`, `Success`, `Blocked`, or `Error` -- `Blocked` shows only requests blocked by a guardrail, on the request or on the answer, or refused because a guardrail judge is over its budget |
| **Session ID** | Filter to requests from a specific session (from the `x-routerly-conversation-id` header). Lists the requests of one session; `routerly report sessions` lists the sessions themselves |
| **End user** | Filter to requests of one end-user ID |
| **Tag** | Filter by one tag as `key=value` (e.g., `environment=production`); same syntax as `routerly report usage --tag` |
| **Model change** | `All`, or `Model changes only`: the calls that moved their conversation to another model while its context was cached (see [Model changes and the prompt cache](../concepts/routing.md#model-changes-and-the-prompt-cache-rout-1108)). The card **Model changes** counts them and their rewritten tokens (`n/a` when no change has a token count), says how many have none, and a click on it applies the filter |

**Token** lists every token of the selected routers, or of all routers when no
router is picked, and appears only when there is more than one to choose from.
A token is named by its first label, and by the visible head of the secret when
it has none. Records written before 0.4.0 carry no token and drop out of the
result as soon as the filter is set.

**Caller** and **Type** only offer the values the selected window actually
contains, each with its call count next to it, and disappear entirely when there
is nothing to choose: an instance serving only chat completions gets neither
group. The counts are taken before those two filters are applied, so picking a
value never changes the list you picked it from.

**Accessory requests** appears when the window holds at least one accessory request, or while it is filtering.
**Accessory only** and each kind carry their call count, taken before this filter is applied. In the list, a request
of this sort carries a badge (for example **Accessory: Classifier**), its call page has an **Accessory request**
field, and its trace opens with the kind and how it was recognised (request class header, or opening of the system
prompt). Requests in progress are not listed while the filter is active.

Filters are applied immediately and affect the summary cards, the savings block, the per-model breakdown table, and the request log simultaneously.

Every filter, including the period, is kept in the browser: a refresh, or coming
back to the page later, restores the view you were looking at rather than the
defaults. Use **Reset** to go back to the defaults.

The date range picker offers no future date: days after today are dimmed and not
clickable, and the calendar stops at the current month.

:::tip Session tracking and custom metadata
Use the **Session ID** filter to view all requests from a specific conversation or user session. Use the **Tags** filter to analyze traffic by team, environment, application, or any custom dimension you tag your tokens with.
:::

---

## Per-model breakdown

Below the summary cards, a table ranks all models that received traffic in the selected period.

| Column | Description |
|--------|-------------|
| **Rank** | Position in the cost-performance ranking; a model with no ranking data shows a dash and always sorts last |
| **Model** | Provider model identifier. A model deleted from the configuration keeps its cost and routing history and shows a **deleted** badge; the Model filter still lists it. The Overview page marks it the same way. Recreating a model with the same id continues the same row |
| **Provider** | Provider name |
| **Calls** | Total requests in the period |
| **Errors** | Failed calls |
| **Success rate** | Percentage of successful completions |
| **Avg latency** | Mean response time |
| **P95 latency** | 95th-percentile response time |
| **Input tokens** | Total input tokens consumed |
| **Output tokens** | Total output tokens produced |
| **Cost / 1K** | Average cost per 1,000 tokens. **n/a** when the cost of some or all of the model's calls is unknown. **—** for a model with calls included in a subscription: a cost that leaves calls out cannot be divided by all the tokens, so such a model never takes the star |
| **Cost (USD)** | Total spend for this model in the period. Sorting by cost counts a subscription-only model as 0, beside the free ones; a cost not known always comes last, in both directions |

A star marks the model with the best cost-performance ratio based on your own
traffic. Every column header sorts. The table respects all active filters.

Past ten models the table is paged: ten rows per page, with **Previous** and
**Next**, **Page X of Y** and the number of models below it. Sorting orders all
the rows, not only the visible ones, and returns to page 1. Nothing is hidden
behind a "show more" control.

:::note Redirected from /dashboard/leaderboard
The standalone Leaderboard page has been merged into this page. `/dashboard/leaderboard` redirects to `/dashboard/usage`.
:::

:::note Timeline lives here too
The standalone Timeline page was merged into the [Calls list](#calls). `/dashboard/timeline` redirects to it. The Usage page has no Calls/Timeline tabs any more; an old `?tab=timeline` link opens the same page.
:::

---

### Ranking by model, token or router {#ranking-by}

Above the table a switch chooses what is ranked: **Model** (the table above, with rank and performance columns), **Token** or **Router**. Token and Router show calls, errors, input and output tokens and cost per group, ten rows per page, with the page's window and filters, read from [`GET /api/usage/aggregate`](../api/management.md) (the same figures as the CLI and the MCP usage tools). A token is shown by its label, calls without a router token as **No token** and a token that no longer exists as **Removed token**. The **Compare with the previous period** switch (off by default) adds, under each figure, the change in percent against the window just before; it needs a window with a start date, so it is disabled for all time. Where there is nothing to divide by (no calls before) or a figure is unknown, the change reads **n/a**, never 0%. If the figures cannot be read the section shows the error and no number. It needs `report:read`, like the whole page; a viewer can use it. With Model selected and no comparison the page makes no extra request.

## Quota model consumption {#quota-consumption}

Tokens served by [quota models](../concepts/routing.md#quota-consumption) (subscriptions and quota-based connections), below the model ranking. It follows the page's window, router, token and experiment filters; the model and call filters do not apply. It needs `report:read`, and a user limited to some routers sees only those. All figures come from [`GET /api/usage/quota-consumption`](../api/management.md#quota-consumption), the same as `routerly report quota-consumption` and the MCP tool `get_quota_consumption`. All times are UTC.

- **Totals of the window**: **Calls**, **Tokens** (input, output and the part read from the prompt cache) and **Cache write**.
- **Alerts**: one card per router with a [quota token alert](routers.md#general-tab): tokens of the current UTC hour, state (**Under threshold**, **Over threshold**, **Unknown**, **Off**) and threshold. The card opens the router's General tab.
- **Chart**: input and output tokens per hour when the range drawn is two days or less, per day otherwise; at most the last 60 hours or days. It starts with the window, or with the first call you can see if that is later. An hour or day without quota calls is zero; where nothing could be measured the line has a gap.
- **Table**: one row per hour, router and router token, newest first, ten rows per page. A router or token that has since been removed carries a **deleted** badge.

What is not known is never shown as zero: a value with no measured call reads **n/a**, a partial one says how many calls it leaves out, and a window with only calls of deleted models or connections says that the consumption is unknown. A window with no quota call says so, without totals or chart. If the figures cannot be read, the section shows the error and no number.

---

## Calls {#calls}

**Calls** is the one list of what went through your routers, newest first. Each row is a client request: the routing call, guardrail and judge calls, every upstream attempt (fallbacks included), plus MCP tool calls and proxied routes that are not model calls. It needs `report:read`.

Each row shows the start time, router, outcome, number of attempts, a **Fallback** marker when more than one attempt was needed (**Quota fallback** instead when a [quota model](../concepts/routing.md#quota-models-last-quotalastresort) the fallback moved to answered the request), duration and cost. A request whose answer was refused after a model had given it, by a response rule or because a guardrail judge is over its budget, reads **Blocked**: the refusal is a guardrail event and not one more attempt, and the row never carries **Quota fallback**. The events of every request are always visible under its header: kind, model or tool name, outcome, duration and time to first token (followed by the time to the first answer token when it differs), tokens and cost, with a **Details** link on each event (opens that call in the side panel). A request with a trace also has its own **Details** in its header: it opens the recap of the whole request in the same side panel (`?request=<trace id>`): calls with how many succeeded, failed and were blocked, tokens (input, output, cache reads), cost (successful calls only, with the count of calls whose price is unknown), duration from the first call to the last, the models used in the order they were called, and below them every call with its outcome and cost. **Details** on a call there switches the panel to that call; closing the panel closes both. A row without a trace is a single call and has only the call's own **Details**. Every figure comes from the service (`summary` of `GET /api/timeline/:id`); without `report:read` the page is closed and nothing is read. Nothing needs to be opened to read the list; the page of the list is in the address (`?page=N`).

A call that Routerly forwarded without the security checks reading all of it, because the router [authorises it](../concepts/security.md#forwarding-what-cannot-be-read), carries the badge **Not checked by Security** and a line saying which part was not read. The same badge and reason are under **Request** in the call detail. A call that is not a model call (for example `POST /v1/files`) has no usage record: **Details** in its header opens the request panel, with its trace, and without token and cost cards since nothing was measured. In its trace every step of a forwarded call reads in words: the path called, the provider response, the outcome and, for a refused call, why it could not be read. **Key and address of** names the model whose provider received the call, also on paths that use no model. A call that was checked, or made with Security off, has no badge.

### Live

While **Live** is on (the switch in the page header) the list follows the traffic as it happens:

- A request being served appears at once at the top, marked **In progress**, with the step it is at: routing, attempt *n* sent, attempt *n* answering, trying the next model, completing. Its cost and outcome are not known yet and show **—**; the elapsed time counts up.
- Every step updates the row without reloading the page. When the request ends the row becomes a normal one with its outcome and cost.
- Updates are grouped: a burst of steps produces one refresh per second at most, so a router handling many calls per second stays readable. The scroll position does not jump.
- Only the first page is live. On later pages, and with Live off, use **Refresh now**. The list does not show in-progress requests when an Outcome or Event kind filter is set (a request in progress has neither yet), nor with a Type, Accessory requests or Tag filter.

### Detail of one call

The **Provider call** section of a call lists input tokens (counted by the provider), **Cache read tokens**, **Cache write tokens**, **Input tokens not cached** and output tokens. A cache value the provider did not report reads `not reported by the provider`; a reported zero reads `0`. Cache reads are the part of the input the provider read from its prompt cache (OpenAI `cached_tokens`, also when OpenAI served the call through `/v1/responses`, Anthropic cache reads), billed at the model's cache read price (`cachePerMillion`, the input price when none is set), so a call with a cache hit costs less than its input tokens alone suggest; cache writes are billed at the cache write price.

**Details** on an event opens that call in a panel on the right, over the list (`/dashboard/usage?call=<record id>`, an address you can share): the **Call summary** card, the sections (Request, Router decision, Provider call, Reasoning, Optimizations, Cost, Technical data) and the trace log, one after the other, all visible. Nothing in the panel folds: every phase of the trace shows its entries, and prompts, model thinking, judge answers and injected text are shown in full in a block that scrolls when it is long. The **Reasoning** section, always open and apart from the answer, shows the text of the model's reasoning when the call reasoned (one block per model when a fallback made several). The text is kept only for routers with **Trace content** on (Router → General → Advanced settings): without it, a call that reasoned says so with the number of reasoning tokens and why the text is not stored. A call that did not reason has no Reasoning section. The reasoning is in the trace whatever the router's [Reasoning shown to the client](routers.md#general-tab) is set to, including **Hide from the client**. Reasoning that a model writes inside its answer as a `<think>` tag stays in the answer here. The values an event reported (provider, stream, token counts, prices per million, and so on) are listed with their labels, not as raw JSON. A captured answer is shown as its text, followed by one **Recomposed response** object (text, tool calls, finish reason, usage when reported) indented and coloured, with a **Copy** button; a streamed answer is recomposed from its chunks, and a second view, **Chunks (N)**, lists them as received, numbered, with the time each arrived after the request started, 50 per page, as in the Playground [raw view](playground.md#raw-view). The trace keeps up to 1000 chunks per answer and says how many there were when a stream had more; calls recorded before 0.6.2 say their chunks were not kept. A stream that was cut is flagged. An entry published by an orchestrator's candidate shows a **Router** line with the candidate's name above it (ROUT-945); entries of the router that was called show none. Close the panel with **×**, **Esc** or a click outside it: the list is where you left it, with the same scroll position, filters, time range and page. The browser's **Back** closes it too. Under 768 px wide the panel takes the whole width; from 768 px it leaves a strip of the list visible. The same detail is also a page of its own (`/dashboard/usage/<record id>`), used by links from outside the list such as a notification. Without `report:read` neither the panel nor the page reads the call: they say so instead.

A call is read from the top down, in levels, and a figure is shown in one place only. The **Call summary** card at the top has four labelled facts: **Model** (the model the client asked for, then the one served; a warning with an icon when they differ, also when the client named a model this router does not serve; when the client named none, "chosen by the router"), **Outcome**, **Total latency** (from the arrival of the request to the end of the answer, routing, optimizers, compactor and provider included) and **Request total** (the cost of every call of the request: the served call, failed attempts, routing, compaction and guardrail; a call on a subscription reads **Subscription**, or the dollars of the other calls "plus subscription quota", never `$0`). Each label links to the section that breaks the figure down, and a small info icon, reachable with the keyboard, says how a figure is measured. A figure that cannot be told says why in words ("not available: response not streamed", "not available: the provider reported no tokens", "not recorded, the call predates this version"), never a dash and never `0`.

Below the summary, each card is titled with the question it answers:

- **Request: what the client asked**: messages, tools, effort, verbosity, output limit, thinking and whether it asked for streaming. Whatever the client did not send is not listed.
- **Experiment: which variant served the request** (only for a call an [experiment](../concepts/experiments.md) routed, before the router decision): the experiment (a link to it), the variant, the router that variant points to, why the rotation picked that variant (single variant, next in the rotation, drawn by weight, the same caller kept on its variant, first draw or no caller identity for a sticky rotation; "not recorded" on calls recorded before the reason was stored) and the model that finally answered, which links to the router decision. Without `experiments:read` the names are replaced by "not available: you cannot read experiments"; a deleted experiment reads **Experiment deleted** and a removed variant **variant deleted**, with the id in the tooltip. The Calls list marks such requests with an **Experiment · name · variant** badge (only **Experiment** without `experiments:read`; **Experiment · name** for an older call that carries only the experiment's token, whose variant was not recorded; a deleted experiment reads **Experiment deleted** and a removed variant **variant deleted**, as in the detail, with the ids in the tooltip), and the token of the call in the technical data is named from the experiment's tokens.
- **Router decision: which model and why**: the reason (the deciding policy, an exception rule, a single candidate, a fallback), the attempts and the models that failed with their error (when the call itself failed, its last error is said once, in the provider call), the tier as a phrase ("Tier: low (chosen by the router)"), the call settings applied or skipped in words ("No parameter changed", "Effort: left as the client set it", "Verbosity: not supported by the model"), with [fixed effort per task](../concepts/call-configuration.md#fixed-effort-per-task) on the **Effort sent** and where it came from, and the routing calls the router made, in a table that is always visible (function, model, tokens in and out, latency, cost, outcome; a row opens that call), or a sentence saying there were none. With two or more routing calls the decision also gives their total time (a sum: they may run in parallel); a single call's time and cost are only in its row. A call refused before any model was called says so with the cause.
- **Provider call: how it answered**: when no provider was called, one sentence with the cause and nothing else; otherwise provider, HTTP status and error of a failed call, input tokens counted by the provider with cache read, cache write and not cached, output tokens, stop reason, tool calls, reasoning tokens (a part of the output tokens; the hint says when the figure is an estimate), provider latency, first token (reasoning included), first answer token (first text or tool call), reasoning time and generation speed. A model that does not reason shows 0 reasoning tokens and two equal times; a figure that was not measured says why, never 0.
- **Optimizations: what Routerly changed in the request**: guardrails, PII, optimizers and compactor (outcome, model only when it differs from the model that answered, window, target, steps in a table, prompt cache, cache rewrite), and Routerly's own token estimates before and after, always marked as an estimate of about 4 characters a token, with "partial" when images or documents are not counted. A count is said once: a compactor that changed nothing shows one token count, and an estimate step that changed nothing, or that the compactor block already says, is not repeated. A block shows only when it has data; a request with none says so in one line.
- **Cost: what it cost**: the model call (the price, or for a subscription the quota level read after the call, for the whole account, never `$0`), the routing calls when there are two or more (one call's cost is in its row of the decision table), the compactor summary, what the optimizers and the prompt cache saved (estimates), the cache rewrite after a model change, the same tokens at the price of the requested model (an estimate, or the reason it cannot be computed; a call that got no answer says so) and, when the total leaves something out (a subscription quota, a cost not known), a sentence saying so.
- **Technical data**: record and trace ids, router, token, call type and routing function, request type, accessory kind, session, end user and tags, small and always visible at the bottom.

Then the trace log. Every figure comes from the service (`summary` of `GET /api/usage/:id`): the page computes nothing. A call written before 0.6.2 shows **not recorded** where the data does not exist. A call made by Routerly itself (routing, guardrail, judge) shows a link to the request it belongs to instead of Request and Decision, and **Cost of this call** instead of the request total. The page needs the `report:read` permission (role without it: a message and no request is made); router names are read only with `router:read`.

When the router's AI routing policy asked a model, the trace log has an **AI routing policy** box: the model that decided (**main** or **reserve N**) and the models tried in order, each with its outcome (answered, failed, too slow, skipped) and the cause in words. If every routing model failed, the box says so and lists each attempt. The same list is not repeated as raw rows. In **Recent calls**, a routing call made by a reserve carries a **reserve N** label, and every routing call carries what it decided for (**AI routing policy**, **Call configuration**, **Decision policy**, **Semantic intent policy**, **Decision-model ranking**): the routing policy and the call configuration run in parallel, so one request can show two calls to the same model, each with its own label. The same label is on the call's trace entries (**Routing call**) and in the routing calls of the call summary. Reading needs `report:read`.

Each time a model failed, the trace log has a **Fallback** box: the model that failed, what happened next, the [fallback strategy](../concepts/routing.md#fallback-strategies), the reason (an HTTP status or an error name) and, for a retry, its number and wait. A **Fallback onto a quota model** badge marks a move to a model that draws on a quota. When the reasoning mode of a model had to be turned off, a **Reasoning turned off** box names the model and says why ([reasoning compatibility](../reference/provider-compatibility.md#3-reasoning--thinking)). When the effort of a call with tools was changed or retried, an **Effort adjusted** box shows the model, the effort asked, the effort sent (or that the field was removed) and why (the model takes no effort with tools, or the provider refused it and the call was retried once with effort `none`). Both show on the page of a call, on a request in progress and in the Playground. CLI: `routerly report timeline <id>`. Reading them needs `report:read`.

When a router left models out because they cost more than the model the client asked for, the trace log has a **No promotion** box: the requested model, the price ceiling, each model left out with its price and the models kept because their price is unknown ([No promotion beyond the requested model](../concepts/routing.md#no-promotion-beyond-the-requested-model)). CLI: `routerly report promotion-guard <usage-id>`. Reading it needs `report:read`.

A request still in progress has **Details** too: it opens the request in the side panel (`?call=<trace id>`), marked **In progress**, with the steps so far, which grow while you look. When the request ends the panel moves by itself to the call that answered it (the final one, otherwise the last one with a record), so you follow the request to the end. An address with a trace id that already ended goes to the same call.

A cost of **n/a** means the cost is unknown; it is never shown as zero (**—** marks activity that is not a model call, such as MCP). Events without a trace id are shown alone and marked **Not correlated**, they are never merged into another request.

| Outcome | Badge colour |
|---------|-------------|
| `success` | Green |
| `blocked` | Amber |
| `error` / other | Red |
| In progress | Amber, with the current step |

A call that moved its conversation to another model shows a **Model change** mark on its row and, in the **Cost** section of the call, a **Cache rewrite after a model change** block with the previous model, the cached context before, the tokens rewritten, the cost of the change and the reason; when the [cache affinity](../concepts/routing.md) hold had been released before the call, the block also shows **Hold released** with why (limit reached, privacy, provider cooling down or failing, excluded by policy, model no longer available, client asked for another model, demoted by policies or the held model failed). An unknown value reads `n/a`.

A call diverted by a [passthrough exception](../concepts/architecture.md#passthrough-exceptions) shows a **Routed by** field with the value **Passthrough exception** in the record detail.

The filters (Period, Router, Model, Token, Experiment, Caller, Type, Accessory requests, Status, Session ID, End user, Tag) drive the list and the cards above it together. **Caller** filters requests holding a call of that kind; **Status** is the final outcome of the request: a request that failed on one attempt and was answered by a fallback is a success, and a request whose answer was refused is blocked, even though a model answered. Totals above the list count successful calls only, **n/a** included when no call has a known price. API: [Timeline](../api/management.md#timeline).

The **Period** filter (date range picker) works independently of Live mode. You can change the displayed time window at any time, even while Live polling is active, without turning it off first.

---

---

## Cache and quota {#cache-quota}

Under the savings chart, **Cache and quota** (ROUT-1137) shows the measures of the filtered window: cache hit rate, cache writes per message, model changes per task, routing calls per request and, when a model draws on a quota, the quota tokens of the last hour with the peak hour and, for one router, its share of the connection quota. One row per model follows. It uses the router, model and period filters of the page, and the same definitions as the router Dashboard tab and the API (`cacheQuota=1`). A filter on passthrough routers only shows that the answers are not read, so nothing is measured.

## Exporting usage data

Usage data is stored in `~/.routerly/data/usage.json` as newline-delimited JSON. You can process it with any standard tool:

```bash
# Total cost this month
cat ~/.routerly/data/usage.json | \
  jq -r 'select(.timestamp | startswith("2025-07")) | .cost' | \
  awk '{sum+=$1} END {printf "Total: $%.4f\n", sum}'
```

For programmatic access, use the [Usage API](../api/management.md#usage).
