---
title: Routers
sidebar_position: 5
---

# Dashboard: Routers

The Routers page gives you an overview of all routers and provides access to each router's configuration.

## When the router changed after you opened the page

Every save in a router tab (General, Orchestrator, Routing with its passthrough exceptions and privacy, Call settings, Optimizer, Compactor, Rewrite, Security including the confirmation to switch it off, editing a token, changing a member's role) sends the revision of the router the page read. If someone else (another tab, the CLI, MCP or the API) changed the router in the meantime, nothing is overwritten: in place of the save the tab shows *The router changed after this page was opened: nothing was saved*, a line saying that reloading discards the unsaved changes, and **Reload current data**.

- Until you reload, the form keeps what you typed, so you can copy values before reloading. There is no "overwrite anyway": it would silently discard the other change.
- **Reload current data** reads the router again and reopens the tab with the current values; the next save goes through.
- Saves made of several steps (Routing, Optimizer and Security save the router and then its linked profiles) say so when a first step went through and a later one did not: *part of the changes was saved, the rest was not*. Reload to see what is stored.
- Saving twice from the same page, or moving to another tab after a save, does not report a conflict: the page keeps the revision returned by each save. Traffic through the router's tokens does not change the revision either.
- A read-only user sees no save button, so no conflict can arise. Permissions are unchanged: saving needs `router:write`.

---

## Routers list

The Routers section has three tabs, each with its own address: **Routers** (`/dashboard/routers`), **Profiles** (`/dashboard/routers/profiles`, shown with `profiles:read`) and **Experiments** (`/dashboard/routers/experiments`, shown with `experiments:read`; see [Experiments](experiments.md)). Old `/dashboard/profiles` and `/dashboard/experiments` links open the matching tab.

![Routers list showing router names, token count, routing policies and assigned models](../assets/screenshot-routers.png)

The list has four columns: name, number of tokens, routing policies, and assigned target models. The Policies column shows the policies actually in force with their translated names (disabled ones are marked «Disabled»), and, when the router uses a routing profile, the profile's name underneath. It needs no access to Profiles.

On every router page the header shows the routing profile and the optimizer profile the router uses (name and version); a bound profile that no longer exists is flagged. On the Routing tab in Profile mode the policies listed are those of the profile (read-only); a user without `profiles:read` still sees them for the saved profile. Each policy shows its settings with the same labels as the policies editor (for example «Circuit breaker: 0.5», «Thinking: yes»); a setting the product does not recognise is shown with its stored name, so nothing saved is hidden.

### Cloning a router

The **Clone router** icon (next to Edit) on the list and the **Clone** button in a router's header open `/dashboard/routers/new/clone?base=<router id>`. Both show only with `router:write` (admin and operator; a read-only user and a token without it do not see them, and opening the address anyway gives a disabled Clone that names `router:write`).

The page proposes the name «Copia di X» (translated: «X copy» in English, «X Kopie» in German…), counting up (« 2», « 3») while the name is taken by a router of the same kind of name scope; you can edit it. A line says what is copied (the whole configuration: models, policies, optimizers, security, notifications and profiles) and what is not (existing tokens, users, usage and history, spend groups and token limits). Clone is disabled, with the missing permission named, when the source carries optimizers (`optimizers:manage`) or content tracing (`trace:capture`) and you do not have it: the copy never gives you something you could not set yourself. A name already used, even by a router you cannot see, is shown under the field; if the original is deleted meanwhile the page says so and offers **Back to routers**.

The copy gets a new token, shown once with Copy and **Go to router**; leaving the page with the token on screen asks for no confirmation (a new token comes from the copy's Token tab). A passthrough router with no real model needs no token: the copy opens directly. The API, CLI and MCP name copies «<name> copy»; only the dashboard translates the name, and it always sends it explicitly. The page calls only `POST /api/routers/:id/clone`.

Click any router to open its detail view, which has eight tabs.

Tab rows (here, in Settings, Profile and the other sections) have no scrollbar: when the tabs do not fit, the side with more tabs fades, the mouse wheel over the row scrolls it sideways, and the active tab is always kept in view.

---

## Dashboard tab

At the top, above the period selector (which does not govern it), a **Quota** block shows the connections of the router's models and auxiliary requests (for an orchestrator, of its candidates' models), as on the [overview](overview.md#quota). It needs `connections:read` and `router:read`. With the [Quota throttle](#adding-policies) policy on and at least two models in the router (with one the policies are skipped, so no mark is shown), each bar of a throttled window has a solid mark at the cap and a dotted mark where the sustainable pace leads in one hour, with the line **Ceiling N%** · **Sustainable pace: N% per hour** and, while requests are being held back, **Reduced: N% of requests let through**. Without the policy there are no marks. On a router that puts quota models last, the warning that the policy changes nothing there is shown with the block. CLI equivalent: `routerly connections list --router <router>`.

**Passthrough router without a token**: a passthrough router with at least one real model and no token of its own shows, at the top of the tab, *This router has no token of its own: to call it directly on /v1, create one.* It is shown to who can read the tokens, with the **Create a token** link for who can create them (`token:write` or `router:write`), and a sentence about the missing permission otherwise. It does not need `report:read`. On a router that has never been called the empty state says it instead. Traffic that reaches the router through an experiment or a slug keeps working without one.

The landing page of a saved router: what the routing achieved over a period you pick with the date range selector at the top. A router that has not been created yet has no Dashboard tab at all.

**Empty states** (shared `EmptyState` component, same on the Overview): a router that has never been called shows what the page will show and the first step that is missing, as a button: **Configure routing** (no target models; **Configure the orchestrator** for an orchestrator without candidates, both need `router:write`), **Create a token** (no token, needs `token:write` or `router:write`), otherwise **Connect a client** (the Connect tab). The token step is not offered to a passthrough router with only the pass-through entry, which needs no Routerly token, nor to a user who cannot read the tokens (`token:read`, `token:write` or `router:write`). A step the user has no permission for has no button, only a sentence. When the chosen period is empty but the router was used before, the page says so with the date of the last request and offers **Show all time** and **Open usage**. Partial data never shows blank blocks: the Savings card shows a neutral dash when there is no target to compare, the compactor section appears only when the compactor is on or has data (never on orchestrators and passthrough), and a router with no call that reached a model shows one sentence instead of an empty table. A **passthrough** router shows cost as *Not measured* (the lane forwards the response unread), with no savings, one-model or compactor sections.

| Card | Reading |
|------|---------|
| **Savings** | Money the routing avoided compared with sending every call to the router's most expensive target model |
| **Cost** | What the traffic actually cost, and how many calls it took. Calls included in a subscription read **Included in the subscription** (all of them) or **the amount + subscription** with the number of included calls underneath; **Where the traffic went** uses the same words per model |
| **Latency** | Median response time, with p95 underneath. Router and guardrail calls are excluded: they are gateway overhead, not client-visible time |
| **Time to first token** | Median TTFT with p95. Reads `not measured on these calls` when no record in the window carried a TTFT |
| **Time to first answer token** | The same median and p95 for the first text or tool call, reasoning excluded |
| **Reliability** | Share of successful calls, with error and blocked counts underneath |

Below the cards: input, output and prompt-cached token totals with the money the cache saved.

Below the token totals, **Cache and quota** (ROUT-1137) shows the measures of the same period, with the same figures as Usage: the **cache hit rate** (the card also names the input tokens read from the cache, the `cachedInputTokens` of `GET /api/usage` and `routerly report usage`, and the money the cache saved on the calls that have a price), **cache writes per message** (cache write tokens averaged over the requests whose provider reported cache writes, those with 0 included), **model changes per task**, **routing calls per request** and, when a model draws on a quota, the **quota tokens of the last hour** with the peak hour and the router's share of the connection quota. A table gives the same measures per model. A value with no data shows n/a and its reason, never 0%; a router that forwards answers without reading them shows one note instead of values. Reading needs `report:read`.

**If everything had gone to one model** is the counterfactual table, one row per enabled target model of the router. Costs are the observed tokens repriced at that model's rates, so they are exact arithmetic on what actually happened. Times are estimated from that model's own throughput in the same period, so a target with no traffic in the window shows `no sample` instead of a fabricated number.

**What the optimizers removed** appears once at least one optimizer changed a call in the period: one row per optimizer, with the calls it changed, the prompt tokens it removed, what those tokens would have cost, and how many of its results the safety gate rolled back. Unlike the counterfactual above it, these are measured on the calls as they were served, not repriced estimates. The section stays hidden when no optimizer ran, and on records written before 0.4.0, which never carry per-optimizer numbers. A high rollback count means that optimizer's threshold is set too aggressively for this router's traffic: tune it in the [Optimizer tab](#optimizer-tab).

**Where the traffic went** breaks the period down per model: calls, share of traffic, cost, p95 latency and errors.

The same figures are available headless with [`routerly report savings --router <id>`](../cli/commands.md#routerly-report-savings).

:::note Repricing is not a replay
A different model tokenizes the same text slightly differently and may answer at a different length. Read a row as "the same conversation, priced elsewhere", not as a guarantee.
:::

---

## General tab

Shows and lets you edit:

- **Name** — display name for the router
- **Slug** — URL-safe identifier (read-only after creation)
- **Timeout (TTFT)** — how long a model attempt may take to produce its first token, in milliseconds. Without streaming the first token arrives with the whole response, so the limit covers the full answer. Defaults to `30000`; `0` waits as long as the provider takes
- **Reasoning shown to the client** (routers) — how a model's reasoning reaches the client, in view, with three choices: **As the provider sends it** (the default: nothing is changed), **Standard field** (each endpoint's own field: `reasoning_content` on chat completions, `thinking` blocks on Messages, reasoning items on Responses) and **Hide from the client** (kept out of chat answers). It takes no parameters, so it is not under Advanced settings. Changing it needs `router:write` (admin and operator); a read-only user sees the choice disabled and no Save button. The Usage page of a call always shows the reasoning the trace kept, whichever choice is on, and the [Playground](playground.md#reasoning) shows it apart from the answer. CLI: `routerly router edit <router> --reasoning-output <mode>`; MCP: `update_router_config`; see [Reasoning returned to the client](../reference/provider-compatibility.md#reasoning-returned-to-the-client).
- **Trace content** — off by default. Traces always record metadata (models, scores, guardrail outcomes, tokens, cost, latency); turn **Capture prompts and answers** on to also record the message contents. They are stored with the usage record, shown in the [Usage](usage.md) trace view and the [Playground](playground.md#debug), included in [exported traces](settings.md#exporting-traces), and visible only to users with the `trace:read` permission (changing the switch needs `trace:capture`). CLI equivalent: `routerly router edit <router> --trace-content`
- **Same model during tool use** — off by default (router kind only), always in view. Switch **Keep the same model for every tool step of a task**: keep the same model for every tool step of a task, on all protocols (Chat Completions, Messages, Responses), keeping its prompt cache; off, every step is routed again. **Open documentation** leads to [how it works](../concepts/routing.md#same-model-during-tool-use-keepmodelintoolloop). Without `router:write` the switch is locked. The call detail says in a sentence what happened on each tool step, with the task fingerprint. CLI equivalent: `routerly router edit <router> --keep-model-in-tool-loop`.
- **Accessory requests without AI routing** — off by default (router kind only), always in view, right after **Same model during tool use**. Switch **Serve them without AI routing**: titles, summaries, command checks and the other [accessory requests](../concepts/routing.md#accessory-requests-rule) of a coding client skip AI routing. On, **Who serves them** has no preselected choice (Save stays disabled with the reason until one is picked): **Model asked by the client**, or **Dedicated model**, which shows the **Model** selector (chat models only; Save stays disabled until one is chosen) and puts the **Reserve models**, tried in order, under the section's own **Advanced settings** (closed; it opens by itself when a reserve can no longer be selected or the service refused one). One line warns that this model also judges the safety of Claude Code commands in auto mode, so a Claude model is recommended. While the model list loads nothing is judged; an unreadable or empty list says so, with a link to Models; a saved model that can no longer be selected shows why. Turning the switch off keeps the choice. A refusal of the service is shown under the section. Without `router:write` it is shown locked and the model list is not read without `model:read`. The call detail explains it in the **Accessory requests without AI routing** box: which model was tried first, or why none could serve, the models left out with their reason, and who served (dedicated model, model asked by the client, or the router's own policies). CLI equivalent: `routerly router edit <router> --auxiliary-requests off|client|models --auxiliary-model <id>`; MCP `set_auxiliary_requests`.
- **Send quota-based models last** — router kind only; new routers have it on. Quota models (subscriptions, connections marked as quota-based) are tried after the others: [Quota models last](../concepts/routing.md#quota-models-last-quotalastresort). Without `router:write` the switch is locked. CLI equivalent: `routerly router edit <router> --quota-last-resort`
- **Cached part of the conversation** — under **Advanced settings** (router kind only), switch **Inhibit rewriting the cached part**, off by default: the optimizers and the compactor may rewrite what a provider with prompt cache has already received, and the lost cache is paid again on the whole context. On, the optimizers keep that part as sent ([Prompt cache](../concepts/optimizers.md#prompt-cache)) and the compactor waits for the context limit. Changing it needs `router:write` and `optimizers:manage`: without the second the switch is locked and the line under it names the missing permission, and saving the tab leaves the stored value as it is. Advanced settings opens by itself when a limit is on, and when the page is reached through a **Router cache settings** link. CLI equivalent: `routerly router edit <router> --inhibit-cache-rewrites` (`--no-inhibit-cache-rewrites` turns it off)
- **Costlier models** — under **Advanced settings** (router kind only), switch **Inhibit serving a costlier model**, off by default. On, the requested model is a [price ceiling](../concepts/routing.md#no-promotion-beyond-the-requested-model): costlier models are left out, fallbacks included. Needs `router:write`. Both limits are also offered under **Advanced settings** when a router is created. CLI equivalent: `routerly router edit <router> --inhibit-costlier-models` (`--no-inhibit-costlier-models` turns it off)
- **Moderation fallback** — off by default (router kind only). When a provider refuses a request for content-policy reasons, the router tries a model on a different provider instead of returning the refusal. The refused prompt **is sent to the substitute model**. How it works, what is detected and its limits: [Moderation fallback](../concepts/routing.md#moderation-fallback). CLI equivalent: `routerly router edit <router> --moderation-fallback`
- **Consumption alerts** — router kind only, all off by default, in their own section of the General tab. Three switches stay in view: **Quota token alert** (tokens of each UTC hour, the [hourly alert](../concepts/routing.md#quota-consumption)), **Quota tokens in the last 60 minutes** and **Cache writes per message** (the two [consumption alerts](../concepts/routing.md#consumption-alerts) `usageAlerts`, checked every minute over the last 60 minutes). The thresholds (**Tokens per hour**, **Quota tokens per 60 minutes**, **Cache write tokens per message**: whole numbers, at least 1) sit in the tab's **Advanced settings**, which opens by itself when a switched-on alert has no threshold or a value is refused; the refusal is shown under its field and nothing is saved. Switching an alert off keeps its threshold; emptying the field with the alert off removes it. The saved shape is the one of the API, CLI and MCP (`quotaConsumptionAlert`, `usageAlerts`); a save that leaves the alerts untouched does not send them. Without `router:write` the section is shown locked. Read their state in [Usage](usage.md#quota-consumption) and with `routerly report usage`. Notifications: `budget.quota_consumption_high`, `budget.quota_rate_exceeded`, `budget.cache_writes_exceeded`, selectable in the events of a [notification channel](settings.md). CLI equivalent: `routerly router edit <router> --quota-alert --quota-alert-tokens <n> --alert-quota-tokens-per-hour <n> --alert-cache-writes-per-message <n>`
- **Notification channels** — optional per-router override: tick external notification channels (webhook, email, native…) that also receive this router's events, in addition to the channels matching globally. Shown only to users with the `notification:write` permission. CLI equivalent: `routerly router edit <router> --notification-channel <channel>`
- **Budget** — router-level cost limit (daily / monthly)

---

## Connect tab (first tab)

Connect is the first tab of a router, ahead of Dashboard: it is the first step of the flow (point a client at the router, then watch the traffic).

**How to connect**: the base URL of this router and ready-to-copy snippets for the OpenAI SDK, the Anthropic SDK and curl (a passthrough router shows its own `/passthrough/<slug>` base URL). The token in the snippets is a placeholder: create a real one in the Token tab. The address is the gateway address of the whole dashboard (see [Connect](./connect.md)): the Public URL when set, otherwise the address in the browser, with a warning when it only works on this machine. It is also one click from the plug button on each row of the Routers list and from the router links on the Connect app page. CLI equivalent: `routerly clients endpoints`.

---

## Routing tab

**Warnings about the saved configuration.** At the top of the tab, a warning box appears for each piece of advice the service derives from the saved router: the model that chooses the route runs on the same subscription as some of the router's models, it has no reserve on another connection, or all the router's models are on one subscription. Each box names the provider, lists the model ids and, when there is one, the reserve you could add on another provider. Nothing is changed for you. With a profile assigned, the policy is changed in the profile. The boxes follow the saved router and update after saving or assigning a profile; users who can only read the router see them too. The same advice is in `routerly router show` and in the API field `routingWarnings`.

Configure which models this router can use and how to select between them.

![Router Routing tab with the Profile / Custom switch set to Custom, showing the inline policy editor and the target model list below it](../assets/screenshot-router-routing-profile.png)

### Routing profile

At the top of the tab, a **Profile** / **Custom** switch decides where this
router's routing comes from. Target models stay configurable in both modes.

**Profile** assigns a shared [routing profile](./profiles.md). A dropdown
lists the built-in profiles first (labelled `(built-in)`), then any custom
ones; selecting one is a pending change, saved with the **Save Routing
Configuration** button below. The inline policy editor is hidden:
policies, selector and fallback strategy all come from the profile and follow
its later edits, which are made on the [Profiles](./profiles.md) page.

**Auto** is the default routing: the health, performance, cheapest and
capability policies, with the default selector and fallback. To return a router
to the default, choose **Auto** here or run
`routerly profiles set <router> routing auto`. Its custom policies stay saved
and come back with **Custom**. The Routing tab has no on/off switch: a router
always routes, and **Auto** is how it routes by default.

The privacy requirements of the router still apply with a profile assigned:
they add up with those of the profile, and neither one relaxes the other.

The call configuration follows the same rule: with a profile assigned, the
router's own call configuration does not apply, only the profile's does. **Auto**
has none, so a router on **Auto** runs no call configuration. Its saved settings
come back with **Custom**.

An **Orchestrator** has no **Profile** / **Custom** choice and no **Copy into
custom**: a routing profile cannot be assigned to it. Its Routing tab shows the
**Ranking algorithm**, the policies that rank its candidate routers (only
**Health**, **Rate limit**, **Fairness**, **Performance** and **Budget
remaining**) and the privacy requirements, saved with **Save routing
configuration**. This is the only place to edit them; the **Orchestrator** tab
holds the candidate list. Without `router:write` the tab is read-only.

Choosing a profile or switching between **Profile** and **Custom** never
changes what is stored: a notice shows the pending change and nothing is
persisted until **Save routing configuration** is clicked (**Discard** drops
it). **Custom** always shows this router's own stored policies, unchanged. To
start them from a profile, use **Copy into custom**; when custom policies
already exist it asks for confirmation before replacing them, and the copy is
still unsaved until you save.

### Which models the selectors offer

Every model selector of this tab (target and embedding models, the `llm` and `semantic-intent`
policy models with their reserves, the ranking decision model) offers only models that receive
traffic. Disabled, new, unavailable and orphaned models, and models on a disabled connection, are
not listed.

A value already saved that no longer receives traffic stays where it is, with a warning badge
(**Disabled**, **New**, **Unavailable**, **Connection disabled**, **Orphaned**, **Not found** or
**Wrong type**), one line that says why and, for a disabled model or connection, a link to Models or
Connections (shown to users who can open that page). Saving does not remove it. A new `llm` policy
starts without the router's default routing models that receive no traffic.

With nothing to choose the tab says «No model can be selected: enable one in Models». If the model
list cannot be read it says so, and the saved values stay as they are.

The same rule holds for every other model selector: call settings (policy model and reserves),
security rules (judge, embedding model and reserves), Compactor summary model, Rewrite models,
experiment judge, Optimizer preview, Playground, passthrough exceptions and per-token limits.
Chat selectors offer no embedding model, and embedding selectors offer embedding models only.
Selectors of one router's models (Playground, preview, exceptions, per-token limits) offer its
targets that receive traffic. A user without `model:read` sees the saved values, or the router's
target ids, without any state: the model list is not requested. The filters of Usage, Audit and
Models keep every model, because they cover past data.

### Ranking algorithm

Above the policy editor, a **Ranking algorithm** select chooses how policy
results become the order in which models are tried. `Default` (weighted mean
of the policy scores) is the only option today, and it applies when nothing
was ever set. Changing it marks the tab as unsaved; **Save Routing
Configuration** persists it.

In **Profile** mode the same field is shown disabled, with a `from profile`
badge (like the call configuration), because the profile's value wins.
Change it on the [Profiles](./profiles.md) page.

On an Orchestrator, the same select sits above its policies on this tab, with a
description about ordering candidate routers. Without `router:write` the select
is read-only.

### Adding models

Use the **+ Add model** button to pick from registered models. Models appear in a numbered list. The order does not change the scores: it does not give a model priority or a higher score (the weight belongs to the policies, see [Policy Ordering and Weights](../service/routing-engine.md#policy-ordering-and-weights)). Among models with equal scores, the ones after the chosen one are tried in this order.

Reorder a row with its handle (drag) or with the **Move up** and **Move down** buttons; the first row has no **Move up** and the last no **Move down**. A row moves whole: the model, its prompt and its intents go together. Models already in the list do not appear in the selector of another row, so a model cannot be added twice.

**Passthrough routers** always show one additional, fixed row labelled
**Pass-through (raw forward)** — it forwards the client's own credential to
the provider unmodified, is created automatically with the router and cannot
be removed (its delete button is disabled). It can be dragged to any position
alongside the router's real target models, same as any other row. Where it
sits decides the router's default behaviour: dragging it to the top (position
0) makes raw-forward the default outcome for every request, and real models
are never scored regardless of how many are configured; anywhere else, real
models are scored and routed normally and the pass-through entry is used
only as a last-resort fallback when none of them are eligible. See
[Concepts: Architecture](../concepts/architecture.md#passthrough-which-path-a-request-takes)
for the full rule, including the fallback's forwarded-credential caveat.

#### Exceptions

Passthrough routers show an **Exceptions** card below the model list on the
Routing tab. Each row has a position ("Rule 2 of 4", plus whether the pattern
is an exact name or a pattern), a **Model name pattern** (exact and
case-sensitive, `*` matches any sequence, for example `gpt-4*`) and a
**Target model** picked from the router's own chat models that receive traffic
(model id, provider as description). Rows are evaluated top to bottom and the first match wins, so
the order matters: drag a row by its handle, or use the up and down buttons of
each row (keyboard and screen readers). **Add exception** appends a row, the
trash button removes one, and the rows are saved together with the models by
the tab's normal save.

Empty states: with no rows the card reads "No exceptions: every request is
forwarded unchanged."; with no real model on the router it asks you to add a
model first. Saving is refused, with the message under the offending field,
when a pattern is empty, two rows share the same pattern, or a target is no
longer a model of the router (the row is flagged and a new target must be
chosen); errors returned by the service are shown on the same fields. Without
the `router:write` permission the card is read-only and says why. Exceptions
apply to token-authenticated requests only, never to `/passthrough/<slug>/*`.
See [Concepts: Architecture](../concepts/architecture.md#passthrough-exceptions).

### Adding policies

Add a policy from the policy list; each one is a row of the active-policies list. Reorder rows with the drag handle or the up/down buttons (the first row cannot go up, the last cannot go down; viewers see them disabled). Policies run from top to bottom. Each policy can be expanded to configure its parameters.

Available policies: `cheapest`, `health`, `performance`, `capability`, `context`, `llm`, `rate-limit`, `fairness`, `budget-remaining`, `window-pacing`, `quota-first`, `quota-reserve`, `inertia` (shown as **Inertia policy**), `decision` (shown as **Decision policy**), `quota-throttle` (shown as **Quota throttle**). Orchestrators cannot add `inertia`.

Each policy keeps its switches and models in view. Numbers and secondary options (windows, thresholds, penalties,
bonus, memory, thinking) are under that policy's **Advanced settings**, which opens by itself on a saved custom value
or an error. Yes/no options are switches.

See [Concepts: Routing](../concepts/routing.md) for each policy's behaviour and parameters.

`window-pacing` shows only its switch and a one-line description; **Advanced settings** (closed, opens by itself with a custom value or an error) holds **Windows considered**, **Steepness**, **Reset near below**, **Boost when reset is near** and **Ignore the start of a window**. Empty fields keep the defaults (shown as placeholders). A value out of range or an unknown key shows an inline error and blocks Save. In Usage, the call's routing trace shows, per candidate, the window, expected and used share, the quota source and whether it was stale, and the candidates the policy could not score with the reason.

`quota-throttle` (**Quota throttle**) is off until you add it, and adding it saves no settings. In view are the four caps (**Session windows, day / night / weekend (%)** and **Weekly and longer windows (%)**; empty = 100, no cap) and one line in words that says where the slowdown starts and stops, for example "Slows down from 80% of the cap, or when the pace goes beyond the sustainable one, and stops at 95%". **Advanced settings** (closed; opens by itself with a saved custom value or an error) holds where the slowdown starts and stops, the pace switches and their numbers, the measuring periods, the wait before rising again, the night hours, the time zone and the windows considered. A value out of range, a start not below the stop, or an unknown time zone shows an inline error and blocks Save. A viewer sees the values and cannot change them. On a router that puts quota models last and has all its quota models on one connection, a notice says the policy changes nothing there and names the **Quota models last** switch. In Usage, the routing trace has a **Quota throttle** box with, per model, whether the request was kept or moved last, the window, the share used, the cap, the share of requests allowed, the pace and the hours to the reset; a model with no usable quota data says why in words.

`inertia` shows **Mode** in front as a segmented control with no preselection: **Never change the model in the conversation** (always: the model that served the conversation keeps it while its cache is valid) or **Change only if the saving beats the cost** (savings: switch only when the expected saving pays for rewriting the context; models that do not repay it go to the bottom of the list, never excluded). One line of help follows the chosen mode. Nothing is on until you pick a mode: a policy enabled without one shows the choice empty and an error under it, and the save stays blocked until you choose. Its weight is its position in the list, like every policy. **Advanced settings** (closed, opens by itself with a custom value or an error) holds, in both modes, **Cache duration (minutes)** (1-60, default 5); in savings also **Context at full strength (tokens)** (1,000-1,000,000, default 100,000), **Expected calls** (1-100, default 1) and the **Advantage curve**: the strength of the advantage (0-100%) against the cached context, from 0 to twice the full-strength context, drawn with the formula the router uses and redrawn when the field changes. Entries saved before the mode existed open with nothing selected and the same error; picking a mode is all it takes to fix them. Errors come from the same validator as the API and the CLI, show under the field and block Save. Without `router:write` (router) or `profiles:manage` (profile) the card is shown read-only. In Usage, the call's routing trace shows, per candidate, the cached model, the cache age and duration, the cached context, the strength and, for a model to switch to, the cost of rewriting the context, the expected saving and whether the switch is worth it; when the call moved to another model, its detail shows the change and, when the hold had ended, why (**Hold released**: limit reached, privacy, provider cooling down, excluded by policy, model no longer available, client asked for another model, demoted by policies or the held model failed).

The **AI routing policy** (`llm`) lists its models as one ordered list: the first is the main model, the others are reserves, tried in order if the main one fails, answers something unusable or is too slow. When the policy has no model or list of its own, the list shows the router's routing model and reserves with a note that they are inherited; the router's values are not copied into the policy unless you edit the list, so nothing is lost on save. **Advanced settings** (closed by default, open when set) also holds **Wait at most (ms)**: the time shared by the main model and the reserves together; empty means each model keeps its own timeout. The Details page of a call shows an **AI routing policy** box with the model that decided (main or reserve N) and every model tried with its outcome and cause in words (see the [usage page](usage.md)).

The **Decision policy** (`decision`) has no default mode: pick **Models** or **Intents** in its segmented control before it can run. In view are the decision model (a select of the decision models only; with none configured, an empty state links to Models to add one), the mode and, in mode Models, a note on the per-model guidance (**Prompt definition** under each target model, shown when this policy or the AI router reads it). **Models** scores every candidate of the router; **Intents** recognises the category of the request and keeps only the candidates of that category. Intents use the same editor as **Semantic intent**; the candidate models of each intent are set with the chips on the router's Routing tab, on each target model. **Advanced settings** (closed by default) holds the reserves (decision models tried in order if the main one fails or is too slow), **Minimum confidence** (a percentage: below it the policy does not act) and **Wait at most (ms)**. A missing mode, model, intent, example or candidate model is named next to its field, and a rejected save repeats it. The decision text is sent to the decision model's provider: the policy shows that notice in place, following the chosen models (the third-party notice for TypeSafe, the via-chat notice for a chat model declared decision, such as a local Ollama; both for a mixed list). The ranking field's decision models and the call configuration's **Decision model** policy show the same notice. The trace of a request shows the decision model, confidence against threshold, the intent recognised and, when the policy abstained, the reason in words.

The `context` policy, when enabled, shows an **Allow compaction** toggle. With it on, **Feasibility ratio** (a number above 1, placeholder 2) and **Compaction score** (0 to 1, placeholder 0.8) appear. Empty fields keep the service defaults. A ratio of 1 or less, or a score outside 0 to 1, blocks the save. The toggle only has an effect when the router's [Compactor](#compactor-tab) is active. The same fields appear in the routing profile form. They are hidden for orchestrators.

### Call settings tab

Call configuration has its own tab, **Call settings** (router kind `router` only). It is a different function from the routing policies: policies choose which model answers, call settings choose how that model is called. It is not automatic and it is off by default, and no policy is on by default; see [Concepts: Call configuration](../concepts/call-configuration.md).

- One sentence at the top says what it does. The **Enable call configuration** switch is off at first; while off, the tab shows "Call configuration is off. Requests are forwarded with the parameters the client sent." and nothing is changed upstream.
- **Policies that decide the level**: the ordered list of the three policies (**Input tokens**, **AI assessment**, **Decision model**), each with its switch and a one-line note; **no policy is on by default**, you turn them on. Drag a row or use the up/down buttons to reorder, the first weighs most. **AI assessment** and **Decision model**, when on, show only the main model (clearable select). With none on, a warning says "No policy is enabled: the request is not modified" and the Preview says the same.
- **What to apply**: one switch per setting (**Effort**, **Max output tokens**, **Verbosity**) with a one-line note. On, the value follows the level the policies decide; off, the setting is not touched. With **Max output tokens** on, a short warning says longer answers are cut off. **Fixed effort per task** (after **Effort**, with a link to the docs) keeps the effort of a task's first round for its tool steps; see [Fixed effort per task](../concepts/call-configuration.md#fixed-effort-per-task). It is on when you enable a configuration the router did not have (saved only with **Save call settings**); a configuration saved before without it stays off. It is always visible with the configuration on: when no column sets an effort (and the client's effort is not replaced) a line says the option applies once you set one; with **Same model during tool use** on (General tab) a line says pinned rounds already keep their effort and this option keeps it also when the model changes. A configuration saved before with per-level values the screen cannot express shows a notice listing them and a **Make automatic** button; until then those switches are read-only.
- **Preview**: enter the input tokens of an example request (whether it has tools and, with output thresholds, the output tokens it asks for) to see its level and the settings it would be called with. The model policies are not simulated here.
- A non-blocking warning for a policy in advanced mode with no setting applied, or an output cap with the same start and end.
- A link to the router's calls in Usage: the call detail shows tier, source and applied or skipped settings.
- **Advanced settings** (closed by default; it opens by itself when something inside has an error), in groups: **Token thresholds** (**Medium from** / **High from** input tokens, empty = 2000 and 16000, and the optional output-token thresholds), for each model policy that is on the wait time, the **Reserve models** list (tried in order when the main one fails or is too slow) and the **Advanced mode** switch, **Output token limit** (**From** / **To**) and **Values already sent by the client** (one **Replace** switch per setting; off = keep what the client sends).

**Save call settings** saves the tab. A max output tokens value outside 16 to 1000000, or a medium threshold not lower than the high one, blocks the save with a message. With a routing profile assigned, the tab is read-only, labelled **From profile** with a link to the profile. Without `router:write` it is read-only too. The configuration is no longer on the Routing tab.

The Test tab, the Playground trace and the call detail page in Usage show a **CALL CONFIGURATION** entry (tier, input tokens estimate, tools, messages, output tokens requested, thresholds, what each policy answered with its weight and, in advanced mode, its **Proposal** with what was brought into range, rejected or ignored, then **Configured** or **Combined from the policies** values and what each candidate would apply or skip). A final Low tier with effort High is shown as a warning. The call detail says "values combined from the policies" next to the tier when advanced mode contributed.

### Privacy

The **Privacy requirements** editor sets which destinations may serve this router: **Zero retention**, **No training use**, **Allowed regions** (type a code and press Enter; exact match, `eu-west-1` is not `eu`) and **Verified claims only**. It exists on every router kind and is saved with **Save routing configuration**. With a routing profile assigned, the profile's requirements are shown read-only under **From profile** and are merged with the router's own: the strictest applies. See [Concepts: Privacy](../concepts/privacy.md).

Under it, **Destination eligibility** lists every model the router can send content to: **Destination**, **Role** (Candidate, Routing LLM, Guardrail, Semantic intent, Call configuration), **Status** (**Eligible** or **Excluded**), **Reasons** and **Declared claims** (value, source, `until <date>` or `expired`). Without active requirements it says so and every destination is eligible; while it loads, **Loading eligibility...** shows, and a failure shows **Could not load the privacy diagnostics.** On a passthrough router with active requirements a warning says the raw forward is never eligible. The table is a selection on declared metadata, not a legal certification. Without `router:write` the editor is read-only.

The Playground trace show **Privacy filter**, **Privacy check** and **Privacy blocked** entries.

---

**What the compactor did** is shown below the optimizer table when the router's compactor is on or has data in the period: calls compacted, tokens saved, the cost of the compactor's own summary calls (a cached summary costs nothing) and the **cache rewrites**, the compactions that rewrote the conversation sent to a provider with [prompt cache](../concepts/compactor.md#prompt-cache). With the compactor on and no compacted call in the period it shows one line instead of a table. The Usage page type filter has a **Compaction** button for the summary calls the compactor makes on its own behalf. See [compactor](../concepts/compactor.md).

## Optimizer tab

Configure this router's prompt/context optimizer pipeline: a per-router,
ordered list of optimizers that reduce a request's token footprint before it
is forwarded to a provider.

![Router Optimizer tab showing the eight built-in optimizer rows, four enabled (Session dedup, Caveman, Redundant token killer, Relevance filter) with a Preview panel below](../assets/screenshot-router-optimizer-tab.png)

**Required permission:** `optimizers:read` to view the tab; `optimizers:manage` to toggle, reorder, edit thresholds, or save.

### Optimizer profile

A **Profile** / **Custom** switch at the top of the tab decides where the
pipeline comes from, exactly like the [Routing tab](#routing-profile). In
**Profile** mode a dropdown assigns a shared
[optimizer profile](./profiles.md); the pipeline editor is replaced by a
read-only list of the profile's enabled steps. The choice is a pending change
(shown in a notice, with **Discard**) and is applied only on **Save optimizers**.
**Custom** always shows the router's own stored steps; **Copy into custom**
fills the editor from a profile after a confirmation when steps already exist.

In **Profile** mode the dropdown can be cleared (the × button): **Profile with no
profile selected** is a valid, saveable state. No optimizer runs on the router;
the steps saved under **Custom** are kept but not used, and the Preview shows zero
steps (“Pipeline run: No profile”). It stays empty after a reload, and it is
different from **Custom**, which does use the stored steps. Without
`optimizers:manage` the dropdown is disabled and cannot be cleared.

The switch is only shown with `optimizers:manage`.

### Optimizers switch

The block at the top of the tab, **Enable optimizers**, switches the pipeline on or
off, like the Call settings, Compactor and Rewrite tabs. While it is off the tab shows
only the switch and a note: no optimizer runs and the request is sent unchanged, and
the saved pipeline and profile are kept. Turning it back on brings them back as they
were. It is saved with **Save optimizers**; saving while off sends only the switch and
drops a pending profile change. Without `optimizers:manage` the switch is visible and
disabled. See the [API field](../api/management.md#optimizers-switch) and
`routerly router edit --optimizers`.

### Optimizer rows

All 8 installed optimizers are listed, one per row, in pipeline execution
order:

- **Switch**: enable/disable this optimizer for the router. Its threshold, when the optimizer has one, is under the
  row's **Advanced settings** (open by itself when a value is set)
- **Name and description**: the optimizer's display name, its class
  (`Lossless.` / `Recoverable.` / `Lossy.`), and a one-line summary of its
  behavior
- **Threshold**: shown only on the optimizers that take one, labelled with
  what it actually controls (`Recent turns to keep` for `ccr`,
  `Reserved completion budget` for `headroom`, `Minimum rows to compact` for
  `json-table`, `Minimum overlap with the newest turn` for `relevance`,
  `Fraction of tokens to keep` for `llmlingua-2`). The field carries the
  accepted range, its unit next to the input, and a line saying which way to
  move it. Left empty it uses the built-in default, shown as the input's
  placeholder. `session-dedup`, `rtk` and `caveman` have no threshold field
  at all
- **Prompt cache badge**: **New messages only** or **Moves the prefix**. A line
  above the list explains it: on models with prompt cache, steps that move the
  prefix are skipped when the router inhibits cache rewrites, off by default (see
  [Concepts: Prompt cache](../concepts/optimizers.md#prompt-cache))
- **Skipped steps notice**: on a router that inhibits cache rewrites, a notice
  above the list counts the saved steps skipped on models with prompt cache, with
  a **Router cache settings** link to the switch on the General tab. It reflects
  what is saved, is not shown when nothing is skipped, and says that the status
  is unavailable if it cannot be read
- **Drag handle**: drag rows to reorder; the pipeline runs top to bottom

Rows for optimizers not yet configured on the router appear disabled at the
end of the list; enabling one and saving adds it to `optimizers.steps`.

See [Concepts: Optimizers](../concepts/optimizers.md) for what each
optimizer does, its class, and which steps are language-bound, including the
[Threshold Range](../concepts/optimizers.md#threshold-range) each
optimizer's threshold accepts.

### The LLMLingua-2 row

`llmlingua-2` runs on a downloaded model, so its row carries the download
rather than a separate box elsewhere on the page. It appears only on that
row, and only once the row is in the pipeline.

Its switch stays **disabled until at least one checkpoint is downloaded**:
the step is skipped on every request without one, so enabling it would do
nothing. An already-enabled step stays toggleable, so a pipeline can always
be turned off.

Under the description, one line per checkpoint: its name, size, licence note
and a **Download** button. What each line can show:

| State | What it looks like |
|-------|--------------------|
| Not downloaded | A **Download** button |
| Downloading | A progress bar with the percentage and, when the host reports sizes, `42% (76 of 182 MB)`. It polls every 3 seconds, so a page opened or refreshed mid-download picks the progress straight up |
| Downloaded | `Downloaded`, and the checkpoint becomes selectable |
| Failed | The host's error message and a **Retry** button |

The checkpoints live on the service host and are shared: every router that
picks one uses the same download. Which one *this* router's step runs on is
the **LLMLingua-2 checkpoint** dropdown below the list, offered once at least
one is downloaded; leaving it on **Default checkpoint** uses the one the host
marks `default`. Picking a checkpoint that is not downloaded warns that the
step will be skipped on every request until it is.

When the runtime cannot be used on the host, the row says why instead of
offering a download, and the step cannot be turned on: either the optional
`@huggingface/transformers` dependency is not installed, or it is installed but
its native library does not load (the glibc-only `onnxruntime-node` on a
musl host; the official Docker image is glibc-based). The raw error is shown below the sentence, as detail. See [Concepts: Optimizers,
llmlingua-2](../concepts/optimizers.md#llmlingua-2) for the install.

Downloading needs `optimizers:manage`; with `optimizers:read` alone the
buttons are disabled and the states are still visible.

### Saving

Click **Save optimizers** to persist the enabled/disabled state, order, and
thresholds. A row that is disabled and has no threshold set is not
persisted to `optimizers.steps`. Only enabled rows, or disabled rows with a
threshold, are written.

### Preview panel

Below the pipeline editor, **Preview token savings** dry-runs the pipeline
the router uses against one prompt: in **Profile** mode the assigned profile's
steps, in **Custom** mode the current (unsaved) steps of the editor. The preview
follows the mode and profile shown on screen, including a choice you have not saved yet. The result
names the pipeline it ran, and is cleared when you switch mode or profile. No upstream call is
made and nothing is saved. It matches `POST /api/optimizers/preview` (see
[API: Optimizers](../api/management.md#optimizers)).

The **Prompt** dropdown chooses what to run it against:

- **Type a prompt below** (the default) keeps the free-text box, where you
  paste a sample user message
- Any other entry is one of the sample conversations shipped with Routerly.
  Picking one replaces the text box with that conversation, read-only, above
  a line saying which steps it exercises

**Model** (optional) is the model the sample is addressed to: the router's chat
targets that receive traffic, or every such chat model when the router has no
target.

Running a fixture is the point of the picker: a hand-typed sentence rarely
resembles the long, repetitive conversations optimizers work on, so it
under-reports what a pipeline would do in production. Each fixture is built
to trigger a different group of steps, and `long-context-en` is the one for
`headroom`, previewed against a model whose window is 32k or smaller.
Routerly does not record real prompts, so these conversations are the only
preview material (see [Concepts: Optimizers,
Privacy](../concepts/optimizers.md#privacy)).

The **Model** dropdown addresses the sample to a model, listing this
router's models (or every configured model when the router allows all of
them) with each one's context window on the label. Steps that trim to fit a
window need to know which window: on **No model** they are skipped, exactly
as they would be on a request naming a model Routerly has no window for.

When a model with prompt cache can serve the sample and the router inhibits cache
rewrites, steps that move the prefix read **skipped:** with that reason; otherwise
(the default) they run, and a warning above the totals says the cached prefix may
be lost.

Click **Run preview** for tokens before, tokens after, tokens saved, and a
per-step breakdown. Clicking anywhere on a step row expands it to a word-level
diff of what that step changed: removed words struck through in red, added words in green,
compared against the previous step's output so the diff reads as a chain. A
step whose result the safety gate rejected is labelled **rolled back: the
change was rejected as unsafe** rather than shown as a no-op, and a step that
declined to run reads **skipped:** followed by its own reason (no context
window for the model, no repeated message, text that is not English, no JSON
array long enough, the checkpoint not downloaded). Both tell a zero saving
apart from a threshold set too aggressively.

---

## Compactor tab

Fit requests into the context window of the model chosen for each attempt. Shown for routers of kind `router` only. See [Concepts: Compactor](../concepts/compactor.md).

**Required permission:** `optimizers:read` to view the tab; `router:write` and `optimizers:manage` to edit. Without both write permissions the form is disabled and there is no Save button.

The tab has the same layout as Call configuration: title, a note, and an **Enable compactor** switch. With the switch off the router runs as if it had no compactor: requests are sent as they are and only the context check runs. The saved configuration is kept, so switching on again restores it. There is no separate Enable or Turn off button.

When enabled, the tab shows two blocks and a collapsed **Advanced settings** section:

| Block | Field | Meaning |
|-------|-------|---------|
| **When to compact** | selector | `Never`, `Only if needed`, `Over the target` or `Always`, with a hint for the chosen value. Default: Only if needed |
| **Policies** | one row per policy | Each row has a switch, a class badge (Lossless, Recoverable, Lossy), the state and a description. Drag a row to reorder: policies run top to bottom and stop once the request is under the target. **LLM summary** also has its **Summary model**, enabled only when the policy is on |
| **Advanced settings** | **Context check** | Skip a candidate whose window cannot hold the request, without calling the provider. On by default |
| | **Target (% of the chosen model's window)** | Whole number from 10 to 100. Default 80 |
| | **Keep last** | One field per policy: recent items left untouched. Empty means automatic |

There is no per-class switch: the policy list is the only control, and a policy that is on is allowed to run. The Advanced settings section opens by itself when a value in it differs from the default or is not valid.

**Save** stores the compactor. Switching off and saving keeps the saved settings with the switch off; removing the compactor entirely is done from the CLI (`routerly router compactor clear`) or the API (`compactor: null`). A target outside 10 to 100, or an enabled LLM summary policy without a summary model, blocks the save with an inline message.

On a router that inhibits cache rewrites, choosing **Over the target** or **Always** shows a notice under the selector, with a **Router cache settings** link: on models with prompt cache the compactor runs only over 90% of the context window (or over the target, when higher). It is not shown when no target model of the router has a prompt cache. See [Prompt cache](../concepts/compactor.md#prompt-cache).

The Playground trace and the request log show the outcome under `compactor:check` and one `compactor:step` per policy. On a model with prompt cache the check also shows whether the prefix is kept or rewrites are allowed, the threshold, the messages sent as before and **cache rewrite**; the call detail shows **Prompt cache** and **Cache rewrite** in its Compactor block. In the call detail, outcomes, message classes, policy names and the reason codes of optimizer and compactor steps are written in the dashboard language; free error messages stay as the service wrote them.

---

## Rewrite tab

Rewrite the final text answer with a model that adds no watermark. Shown for routers of kind `router` to users with `optimizers:read`; editing needs `optimizers:manage` and `router:write`, otherwise the fields are read-only. Twin of the Compactor tab. See [Guide: Response rewrite](../guides/response-rewrite.md).

The tab is a list of policies like the other router tabs, with no general switch. The **Rewrite the answer** row has a checkbox (on/off, answers are delivered as they are when off), a line on what it does and its own settings: the rewrite model and the intensity. When on, a privacy notice says the answer text goes to the rewrite model (provider terms and AI Act duties). Other settings are grouped by purpose, each with a line on what it does and its default:

| Group | Setting | Notes |
|---|---|---|
| Policies | **Rewrite model** | Chat model that rewrites. Required when the policy is on |
| Policies | **Intensity** | `light` (default), `medium`, `strong` |
| Limits | **Timeout (ms)**, **Longest answer to rewrite**, **Longest rewrite accepted** | Empty uses the default shown as placeholder and in the hint |
| Streaming | **Characters held**, **Time allowed (ms)** | Empty uses the default |
| Cost | **Extra cost cap per rewrite (USD)** | Empty: no cap |

**Save** stores everything; unchecking the policy keeps the settings with the rewrite off. A missing model (policy on) or a non positive number blocks the save with an inline message. The trace shows a **Rewrite** box (applied, skipped or fallback, with reason, model, transformation version, tokens, cost and "Watermark verification: unavailable"); the Usage page has a **Rewrite** caller and timeline kind for the rewrite calls.

---

## Tokens tab

Manage Bearer tokens for this router. Saving the router never creates one. Each token shows when it was last used; **Never used** means no call with it has been recorded on this installation, not that it is lost or should be revoked.

### Creating a token

1. Click **+ New token**: the form opens on its own page
2. Choose the **Token value**: **Generate automatically** (the default, Routerly picks a random value) or **Enter a value** (see below)
3. Optionally choose the **User** the token belongs to (see [User of a token](#user-of-a-token))
4. Optionally add **Labels** (e.g. `production`, `staging`, `ci`)
5. Optionally add **Scopes**: free-form scopes (e.g. `batch`, `internal`)
   stored with the token for your own bookkeeping. Routerly does not
   interpret them. The [MCP server](../concepts/mcp.md) uses personal MCP
   tokens, not these scopes.
6. Optionally add **Tags** — key-value metadata (e.g., `environment: production`, `team: backend`). Tags are included in every usage record created with this token, enabling filtering and analysis by custom dimensions.
7. Click **Create token**

The token value (`sk-rt-…`) is shown **once**. Copy it immediately. Per-token limits are set afterwards, from the token's own page.

**Enter a value** shows a hidden field with a show/hide button. The value is checked as you type with the same rule the service applies (`routerTokenIssue` in `shared`): it must start with `sk-rt-`, may not start with the prefix of another credential (`sk-rt-mcp-`, `sk-rt-api-`, `sk-rt-mcpgw-`, `sk-rt-int-`), may contain only letters, digits, `_` and `-`, needs at least 32 characters after the prefix and at most 128 in all, and must not be predictable (at least 10 different characters, no run of 6 equal or consecutive characters, enough randomness). Spaces around the value are removed. The first rule the value breaks is shown under the field in your language and **Create token** stays disabled until the value is valid; an empty field shows no error. A value already held by another router or experiment token is refused when you click **Create token**: the message appears under the field and everything you typed stays in place. Do not reuse a value that was revoked because it was exposed. Switching back to **Generate automatically** keeps the typed value on screen but does not send it.

Creating a token needs `token:write` or `router:write` (admin, operator). Without them the **+ New token** button is not shown; opening the page directly shows it read-only with a note naming the permission and no **Create token** button, and a refusal from the service (permissions changed since login) is shown with the same note. The API equivalent is the optional `token` field of `POST /api/routers/:id/tokens` (and `POST /api/experiments/:id/tokens`).

### User of a token

The **User** field of the token form (creation and edit page) assigns the token to an account of this installation: the user's [spend limits](spend-groups.md) count every call made with it, on all routers. It is a searchable list of the users (clearable: clearing it removes the user), a one-line hint says what it is for, and on a **Passthrough** router a second line says that user limits do not apply there. The token list shows the user's email next to the token; a token with no user shows nothing.

- Choosing needs `token:write` or `router:write` (the permission of the save) and `user:read` (to list the users). Without `user:read` the field is disabled, names the missing permission and shows the saved user by its id, and the users list is never requested. Without the save permission the whole form is read-only.
- A user deleted meanwhile is reported as *That user no longer exists.*
- API equivalent: `userId` on `POST`/`PUT /api/routers/:id/tokens` (`null` removes it). CLI: `--user` / `--clear-user`.

### Per-token limits

Per-token limits let you cap spending for individual applications sharing the same router. The
list shows the router's targets that receive traffic; a target that receives none appears only
when the token already has a limit on it, with the warning, so you can read or remove it. The `mode` field controls how the per-token limit interacts with the router-level limit:

| Mode | Behaviour |
|------|-----------|
| `replace` | Per-token limit overrides the router limit for this token |
| `extend` | Both per-token and router limits must pass |
| `disable` | No budget check for this token |

### Rolling or regenerating a token

Click the **Re-generate** icon to invalidate the current token and issue a new one. The previous token stops working immediately.

### Editing a token

Click a token's **Name** to open the edit view. Here you can:

- **Update scopes**: add or remove access scopes without touching the token value itself.
- **Update tags** — add, remove, or modify key-value metadata. Changes apply immediately to all future usage records created with this token.
- **Modify limits** — add or remove spending limits without touching the token value itself.

Any changes to scopes, tags, or limits take effect immediately and do not invalidate the token.

---

## Users tab

Assign dashboard users to this router. A user assigned here can see and manage the router based on their role's permissions.

Available roles: `viewer`, `editor`, `admin` (or any custom role defined in [Users & Roles](./users-and-roles.md)).

Clicking a member row puts it in edit mode, the same the **Edit** icon does; a row already being edited keeps the click for its inputs. Removing a member stays on its own button.

---

## Notification routing

A router has no notifications tab. The scope lives on the channel: open **Settings → Notifications**, edit a channel, and pick the routers it covers in its **Routers** field. An empty field means every router.

Events are recorded in the in-app inbox regardless of channel scope, so narrowing a channel never hides an event from the [Inbox](./profile.md).

---

## Usage

The router page header has a **Usage** button instead of tabs. It opens the [Usage page](./usage.md) already filtered on this router (`/dashboard/usage?router=<id>`). The router's calls live in one place, with every filter, column and action of that page. The button appears only to users with the `report:read` permission, and not while a router is being created. The router page does not link to the Playground: open it from the sidebar and paste one of the router's tokens to send. Its name, models and presets load from that token.

The router filter is applied once and then kept with the other Usage filters in the browser; clear it from the **Router** filter to see every router again. Old links to `/dashboard/routers/<id>/logs` redirect to the same filtered page.

On the Usage page:

- The [Usage Table](./usage.md) lists each call: time, router and token, model, type, caller, tokens, cost, latency and status. A `blocked` status means a guardrail rule rejected the request before it reached any model: zero tokens and zero cost are recorded.
- Each row is a link to the call's [Trace view](./usage.md), which shows the full routing decision: which policies ran, which models were considered, and why the final model was chosen. Middle-click or Ctrl/Cmd+click opens it in a new browser tab.
- The list refreshes on its own, see [Live Polling](./usage.md); a refresh keeps the filters, including the router filter.

---

## Security tab

Configure request filtering and data protection for this router.

**Required permission:** `router:update`

### Security switch

The block at the top of the tab, **Enable security**, switches guardrails and PII on or off,
like the Optimizer tab. Off, the tab shows only the switch and a note: no guardrail and no PII
policy runs on the router, and the saved rules, PII policies and profile are kept. Turning it
on again brings them back as they were. Turning it off from on opens a confirmation first, which
says how many rules and PII policies stop (or the profile that stops applying). Cancel changes
nothing. Saving while off sends only the switch and the confirmation, and drops a pending profile
change or local edit. Without `router:write` the switch is visible and disabled. See the
[API field](../api/management.md#security-switch) and `routerly router edit --security`.

With an active check, the forwarded paths (embeddings, completions, audio, images) are checked too, and a request in a
format that cannot be read is refused: see [Security: forwarded paths](../concepts/security.md#forwarded-paths). The call
page and the Calls list name the refusal in words.

**Advanced settings › Forward unreadable requests** (routers of kind `router` and `passthrough`, shown while the switch is
on, off by default) lets the router forward part of what Security cannot read, unchecked:
[what it authorises](../concepts/security.md#forwarding-what-cannot-be-read). The advanced settings open by themselves
when it is saved on. Without `router:write` it is visible and disabled.

### Security profile

A **Profile** / **Custom** switch at the top of the tab decides where the
guardrails and PII policies come from, exactly like the
[Routing tab](#routing-profile). In **Profile** mode a dropdown assigns a
shared [security profile](./profiles.md); the editors below are replaced by
**Applies on this router**, the read-only list of guardrail rules and PII
policies a request would run. The service resolves it for the choice on screen,
saved or not (`POST /api/security/preview`); with no profile it reads
*Nothing: no guardrail and no PII redaction.* Switching to **Profile** selects
a built-in profile when one exists; security ships none, so the dropdown starts
empty and nothing is chosen for you. The choice is a pending
change (shown in a notice, with **Discard**) applied only on save. **Custom**
always shows the router's own stored rules; **Copy into custom** fills the
editors from a profile after a confirmation when custom rules already exist.

As in the Optimizer tab, the **Profile** dropdown can be cleared: **Profile with no
profile selected** is saveable and applies no guardrail and no PII policy (the rules
saved under **Custom** are kept but not used). It is different from **Custom**.

### Content guardrails

Enable guardrails to evaluate requests and/or responses against an ordered list of independent rules. Each enabled rule is evaluated in sequence.

#### Injection warning

When one or more rules have the **Inject** flag enabled, an amber warning banner appears above the rule list:

> "One or more rules inject their instruction into the outgoing request's system prompt. The request payload is modified. No extra judge call is made, and nothing is blocked."

This is a soft steering feature (no block, no judge call) and is fully transparent.

#### Rule cards

Each rule card displays:
- **Type**: rule category (regex, semantic, topic, moderation)
- **Enabled** toggle: when off, this rule is skipped during evaluation
- **Scope flags** (topic/moderation only): a group of three independent checkboxes:
  - **Request**: judge the user messages before they reach the model (hard block + log on trigger)
  - **Inject**: append this rule's instruction to the request system prompt so the model self-enforces (soft steer, no block). For topic rules, injects the allowed-topics description; for moderation, injects the custom instructions (or a built-in default).
  - **Response**: judge the model's response before it reaches the client (hard block + log on trigger)
  - At least one flag must be enabled. Inject-only rules (no Request or Response) skip the judge entirely.
- Scope options (regex/semantic only): Request, Response, or Both (no Inject option)
- Judge configuration fields (topic/moderation only; visible when Request and/or Response is checked):
  - **Judge model**: dropdown of available judge models (filtered to exclude embedding-only models)
  - **Fallback models** (optional): multi-select of fallback judge models tried in order if the primary is unavailable or errors
  - **Harm/Topic threshold** (under **Advanced settings**): slider (0-1, default 0.5). For moderation, triggers when score > threshold. For topic, triggers when score < threshold (off-topic).
- Type-specific configuration fields:

| Type | Config |
|------|--------|
| **Regex** | Regex patterns (one per line, case-insensitive) |
| **Semantic** | Embedding model ID, optional fallback embedding models (multi-select, tried in order), example phrases to block, similarity threshold (0-1, default 0.82) |
| **Topic** | Allowed-topics description, score threshold (0-1, default 0.5) |
| **Moderation** | Custom instructions (required): the policy, written in plain words (for example "Do not talk about English cinema"). The judge rates how strongly the text violates it (0 = complies, 1 = clear violation) and the rule triggers above the threshold (0-1, default 0.5). When `inject` is on, the same text is added to the system prompt. Without custom instructions the built-in harm categories apply. |

A rule that judges requests also has **Text checked** under **Advanced settings**: **The user's text only**, **All new text** (default: system prompts and new tool results included) or **The whole conversation** (see [which text is checked](../concepts/security.md#which-text-is-checked); forwarded formats that are not conversations are read whole whatever the choice). The call detail names the choice of each rule that ran. Injection detection has no control in the dashboard, so its scope (`injectionScope`) is set with the API or CLI; saving the tab keeps it.

Thresholds (similarity, topic, harm) and the streaming buffer of a PII policy are under **Advanced settings**, which opens by itself when a value differs from the default. The PII **Mode** is a select (Redact / Reversible).

##### Judge response (reason-first scoring)

For topic and moderation rules with a judge (Request and/or Response enabled), the judge is asked to respond with a reason first, then a fine-grained score from 0.00 to 10.00. The reason (in the user's language) becomes the block message when the rule triggers. The score is normalized to 0-1 before the threshold check. This anchored rubric prevents bimodal score collapse on small models.

##### Model selection

The model dropdowns are filtered by type:

- **Topic and moderation** judges: show only non-embedding models (chat/completion models). Embedding-only models cannot act as LLM judges and are excluded.
- **Semantic** embedding field: shows only models with `capabilities.embedding = true`.

##### Fallback models

For topic, moderation, and semantic rules, the "Fallback models (optional, tried in order)" multi-select field allows selecting zero or more fallback models that will be tried in order if the primary model is unavailable or returns an error. If the primary model returns a budget-exceeded error, fallbacks are not tried (fail-closed on budget).

#### Streaming interaction notice

When a rule has the **Response** flag enabled (and thus requires buffering the response before the judge verdict), streaming is automatically disabled for the request, and the client receives the full response as a single chunk.

A clear notice box appears on the form when this condition is detected:

> "Responses will be buffered (no streaming) because one or more rules judge the response."

#### Consumer impact

When a judged rule has its Request or Response flag enabled and triggers, the request or response is rejected before reaching the model (or before being sent to the client). Routerly returns HTTP 200 with a wire-faithful content-filter response: `finish_reason: "content_filter"` (OpenAI) or `stop_reason: "refusal"` (Anthropic), with empty content. The block message (from the judge's reason field) is stored on the trace but does not appear in the wire response. API consumers that check `finish_reason`/`stop_reason` will detect the block; those that only read message content will receive an empty reply.

When a rule has only the Inject flag enabled (soft steering), the rule steers the model without calling the judge and does not block or log. The request is forwarded with no consumer-visible impact.

When a rule is skipped (disabled, unavailable model, judge error), the request is forwarded with no consumer-visible impact. The skipped rule is recorded on the usage record for audit purposes.

### PII scrubbing

Enable PII scrubbing to automatically detect and replace sensitive data in requests before they reach the model, and optionally in responses before they are returned to the caller.

PII configuration uses a list of policies. Click **+ Add policy** to create a new policy. Each policy is displayed as "Policy 1", "Policy 2", etc. (1-based numbering). Each policy has:

- **Enabled** toggle: when off, this policy is skipped
- **Mode**: *Redact* (default, fixed labels as below) or *Reversible*: numbered placeholders (`[EMAIL_1]`) go upstream and the original values are put back in the answer returned to the caller, streaming included. In Reversible mode the *Apply to* and streaming buffer fields are hidden: the request is always masked and the answer always restored (for response-side redaction add a separate Redact policy). See [Reversible mode](../concepts/security.md#reversible-mode).
- **Target**: request, response, or both (which side(s) to scrub)
- **Entity types**: checkboxes for EMAIL, PHONE, CREDIT_CARD, SSN, IBAN. All types are selected by default. Uncheck any type to exclude it from scrubbing.
- **Custom patterns**: optional regex patterns in addition to entity detection
- **Streaming buffer size**: (response scrubbing only) suffix buffer size in characters (10-500, default 30). Used to catch patterns spanning chunk boundaries when streaming. Only appears when Target includes response.

All enabled policies with the same direction (request/response) are merged at scrub time. When multiple response policies are active, the largest buffer size is used.

Matched values are replaced with typed placeholders:

| Entity Type | Placeholder | Notes |
|-------------|-------------|-------|
| `EMAIL` | `[EMAIL]` | Email addresses |
| `PHONE` | `[PHONE_NUMBER]` | Phone numbers (US and international formats) |
| `CREDIT_CARD` | `[CREDIT_CARD]` | Card numbers (PAN) |
| `SSN` | `[SSN]` | US Social Security Numbers |
| `IBAN` | `[IBAN]` | International Bank Account Numbers |

#### Consumer impact

PII scrubbing modifies message content before it reaches the model and/or before responses are returned to the caller. Original sensitive values are replaced with typed placeholders. The model receives and responds based on the modified version and cannot reference the original values. With **Reversible** mode the caller gets the original values back where the model repeats a placeholder; the model itself still never sees them.

API consumers calling this router's endpoint should be aware that their messages will be modified in-flight. If your application logic requires the model to see exact credit card numbers, email addresses, or phone numbers, disable scrubbing for those entity types. The usage record will include a `piiRedacted` field listing which entity types were detected and scrubbed.

### Saving security settings

Click **Save security settings** at the bottom of the tab. The button displays a green checkmark on successful save.
