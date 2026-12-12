---
title: Routing
sidebar_position: 5
---

# Routing

This page covers routing for a `router`-kind [Router](./routers.md): Routerly
selects which model to use for each request by running a configurable stack
of **routing policies**. Policies run in parallel and the position of a policy
in the list only sets its weight; each policy can score, filter, or directly
pick a model from the candidate set.

A `passthrough`-kind Router does not use this policy layer at all. An
`orchestrator`-kind Router uses a restricted subset of it, scored against its
candidate routers instead of models — see [Orchestrators and Passthrough
Routers](#orchestrators-and-passthrough-routers) below.

:::tip Benchmarks
Reproducible routing benchmarks — latency overhead, cost savings, and failover behaviour — are published at **[github.com/Inebrio/routerly-benchmark](https://github.com/Inebrio/routerly-benchmark)**.
:::

---

## How routing works

1. The Router's configured models are loaded as the candidate set. When the client named one of them, the models that cost more than it leave the set (see [No promotion beyond the requested model](#no-promotion-beyond-the-requested-model)).
2. Policies run in parallel. The position of a policy in the list sets only its weight (see [Policy weights, abstention and ties](#policy-weights-abstention-and-ties)).
3. Each policy either **filters** some models out or **scores** them. At the end, the model with the highest weighted mean score is selected; ties are broken at random.
4. If no model passes all filters, Routerly returns a `503` error with a descriptive message.

### Policy weights, abstention and ties

The order of the **policies** matters; the order of the **models** does not.

Policies run in parallel, not one after another. Each enabled policy gives every candidate model a score. The position of the policy in the list only sets its weight:

```
weight = total_policies - index
```

With three policies the weights are 3, 2, 1. The final score of a model is the weighted mean of the policy scores.

- **Abstention:** a policy that gives every model the same score (difference below 0.0001) has no signal. It abstains and does not enter the mean.
- **Ties:** models whose final scores differ by less than 0.0001 are tied, and the winner is picked at random (weighted by score). If every policy abstains, the pick is uniformly random.
- **No "first in the list" preference:** the position of a model in the Router's model list gives no advantage. A primary model "at the top" gets a random share of traffic unless a policy prefers it.

To get a deterministic primary model, add a policy that discriminates: [`model-preference`](#model-preference) (explicit primary), [`cheapest`](#cheapest) or [`performance`](#performance).

### Ranking algorithm

The ranking algorithm decides how the policy results become the order in
which models are tried. It is a setting on the Router and on routing
profiles, stored as `rankingAlgorithm`. Two values exist:

| Id | Behaviour |
|----|-----------|
| `default` | Weighted mean of the policy scores (a policy that gives every model the same score abstains), then the profile's selector picks the order. |
| `decision-model` | A [decision model](decision-providers.md) is the arbiter: it receives the request, the policies in order of weight and the result of every policy for every candidate, and says for every pair of candidates which one should serve the request. A candidate's score is its mean probability of winning its pairs; the profile's selector turns those scores into the full order. |

`decision-model` reads its settings from `rankingDecision`
(`{ model, fallbackModelIds?, timeoutMs?, minConfidence? }`): the decision model,
the reserves tried in order when it fails or is too slow, the time budget of the
whole decision (default 8000 ms) and the minimum mean confidence over the pair
questions (0..1, default 0.5) below which the answer counts as too uncertain and
the default algorithm ranks. The default is calibrated on `jev-latest`: 0.69-0.97
when the policies tell the candidates apart, 0.10-0.26 when the candidates look
the same. Raise it to accept only confident rankings, set 0 to always use the
model's ranking. Policies that give every candidate the same result abstain, as
in `default`, and are not sent; each result is sent in words and number
("cheapest excellent (1.00)"), because `jev-latest` does not compare bare
numbers. The decision model is not asked, and the default algorithm ranks with
the reason in the trace, when no policy tells the candidates apart (nothing to
arbitrate), or with fewer than two or more than ten candidates (10 candidates
are 45 pair questions in one call). It is available wherever the algorithm is: Routers,
passthrough Routers, routing profiles and Orchestrators (there it arbitrates
between the signals of each candidate Router: health, rate, fairness,
performance and budget). It is different from the `decision` policy of the call
configuration, which is one policy among the others and gives its own opinion on
the models.

**It never fails the request.** If the decision model does not answer on any
attempt, answers nonsense, is not allowed by the privacy requirements, or its
mean confidence is below `minConfidence`, the ranking is made with the `default` algorithm
and the trace says why (`decision.defaultApplied`, `decision.reason`: `unavailable`
when no decision model answered, `uncertain` when the confidence is below
`minConfidence`, `skipped` when the model was not asked). `decision.code` names
the cause: `no_model`, `not_found`, `not_decision_model`, `privacy_ineligible`,
`timeout`, `unreachable`, `upstream_error` (the provider answered with an error),
`unusable_answer`, or, when skipped, `few_candidates`, `too_many_candidates`
(with `decision.max`) and `no_signal`; each entry of `decision.attempts` has the
`code` of its model too. The dashboard shows the code in the operator's language;
`decision.message` and `attempts[].reason` keep the raw service or provider text
for logs and scripts.

**Latency, cost and data.** One extra call to the decision model for every
routed request while the algorithm is selected (measured on `jev-latest`: about
0.2 s and 1.3k input tokens with five candidates, 0.4 s and 3.5k with ten). The call is recorded as a
`routing` call, so its cost appears in the reports as routing cost, separate
from the client's spend. The request text and the policy results are sent to
the decision model's provider: an outside service for TypeSafe or a hosted chat
model, your own endpoint for a local model such as Ollama (see
[Decision providers](./decision-providers.md#fully-local-decisions-ollama)).

When the field is unset, `default` applies, so existing Routers behave
exactly as before. A Router bound to a routing profile uses the profile's
value; the Router's own value is ignored while a profile is bound. The
algorithm only changes the order Routerly tries models in. Requests and
responses are forwarded unchanged.

The routing trace records the algorithm used: `router:profile` carries
`rankingAlgorithm`, and `router:recap` carries `rankingAlgorithm` and
`rankingSource` (`router` or `profile`); with `decision-model` it also carries
`decision: { model, confidence, latencyMs, attempts, defaultApplied, reason?, message? }`
(the dashboard Usage trace and the simulator show it). See [API: Get Routing Trace](../api/management.md#get-routing-trace).

---

## Available policies

### `cheapest`

Selects the model with the lowest estimated cost for the current request. Estimation is based on registered pricing and the input token count. Output tokens are estimated at a configurable multiplier.

**Price at the time of the request.** The price compared is the average of the input and output price that would bill the call: the [time-of-day price window](models.md#price-windows) active when the request starts (one instant for the whole ranking), then the pricing tier reached by the estimated input size (about 4 characters per token), else the base price. Outside every window the base price applies. Every row of the trace shows the price compared and, when a window is active, its name (`detail.pricePerMillion`, `detail.priceWindow`; in the call detail: *Price compared* and *Time-of-day price*). `quota-reserve`, `inertia`, the promotion ceiling and the price the [`decision`](#decision) policy describes use the same instant.

**A price of 0 is free; a price that is not configured is unknown.** A model whose price is explicitly 0 (for example a local Ollama model) costs nothing: it scores 1.0 and is never excluded, and paid models score at most 0.5 next to it. A model whose price is missing or not a number (input or output price absent, `NaN`, negative) is *not* treated as free: it is left out of the cost comparison, gets the neutral score 0.5 and its entry in the routing trace carries `priceUnknown: true`. It is never excluded either, so an unpriced model cannot win on cost alone. Give it a price (0 if it really is free) to take part in the comparison. A model whose provider publishes no price (for example the virtual OmniRoute aliases such as `auto`) is saved as *price not tracked* (no `cost`), so it gets the neutral score as well; it is never stored as 0.

#### Quota models: the equivalent price {#quota-cost}

A [quota model](#quota-models-last-quotalastresort) (a subscription such as `anthropic-oauth`) is included in a plan, so the catalog lists it at price 0. `cheapest` does not read that 0 as free: calling it spends a quota. For a quota model the price compared is, in order:

| Order | Price | `costFrom` in the trace |
|---|---|---|
| 1 | The connection's `quotaCost` (`inputPerMillion`, `outputPerMillion`), when set. `0` and `0` means free, because you said so | `quotaCost` |
| 2 | The price of the model, when above 0 (for example a quota-based connection of a pay-per-use provider) | `model` |
| 3 | The public pay-per-use price of the same upstream model: `anthropic-oauth` reads `anthropic`, `openai-oauth` reads `openai`, from the catalog the service holds, then from the provider list shipped with it | `model`, with `priceProvider` |
| 4 | None found (`github-copilot` has no pay-per-use twin): neutral score 0.5 and `priceUnknown: true` | absent |

Every model of one connection gets the same `quotaCost`. Pay-per-use models, and connections with `quotaBased: false`, are compared on their own price as described above. The trace row of a quota model carries `detail.costFrom`, `detail.pricePerMillion` (the average compared) and `detail.priceProvider`.

`quotaCost` is read **only** by `cheapest` and by the price the [`decision`](#decision) policy tells its decision model. Recorded costs, budgets, usage, savings and the other policies still use the price of the model.

Set it with the dashboard (connection form, **Advanced settings** under *Quota-based models*), `routerly connections add|edit --quota-cost-input 15 --quota-cost-output 75` (`--clear-quota-cost` removes it), `PATCH /api/connections/:id` or the MCP tool `set_connection_quota_cost`. All writes need `connections:manage`.

:::note Upgrading
Until this release `cheapest` treated subscription models as free, so they won on cost. They are now compared at the public price without any setting. To get the old ranking back for a connection, set its equivalent price to `0` and `0`.
:::

**Use when:** cost control is the primary concern.

### `health`

Demotes models that have had a high error rate in the recent window, or a run of consecutive errors. A demoted model goes last and is used only when the others fail: it is never removed, so a request never runs out of candidates because of health. Keeps Routerly routing away from degraded providers automatically.

**Requests with tools are a class of their own (ROUT-1128).** Each usage record of a request that carries `tools` is marked `withTools`, and a provider's own 400 on such a request is marked `requestRejected`. For a request with tools, the policy scores the model on the complete history and on the records of requests with tools alone, and keeps the lower of the two points: a run of consecutive tool failures demotes the model for tool requests even when plain requests succeed in between. A request without tools does not count `requestRejected` records. The `policy:result` trace shows `requestClass`, `classCalls` and `classErrorRate` for each candidate. The same thresholds and windows apply: no configuration option was added. A model with no requests with tools has no class signal and is scored as before.

The connection circuit breaker works the same way (ROUT-985): after repeated hard faults (auth, server, timeout) on a connection, its models go last, and a success on that connection closes the breaker. A rate-limit or quota cooldown still excludes the connection until it expires.

The calls Routerly makes to choose a model (the routing model, the call configuration, the decision models and the embeddings) follow the same rules (ROUT-1086): a model in cooldown is skipped at once for the next reserve, and it is traced as `resilience:blocked`. See [routing engine](../service/routing-engine.md#resilience-of-the-routing-calls).

**Use when:** you want automatic failover.

### `performance`

Scores models by their recent average latency of successful calls (exponential decay: recent calls weigh more; defaults: 20-minute window, 5-minute half-life). The fastest candidate scores 1.0, the others `fastest / their latency` (a model twice as slow scores 0.5). If fewer than two candidates have data, all score 1.0.

**Use when:** response time matters more than cost.

### `capability`

Filters models by the capabilities the request needs (`vision`, `tools`, `json`, `streaming`, `audio`), detected from the request body. A model that explicitly declares a needed capability as `false` is excluded; a model that does not declare it is assumed compatible. The policy does not check `thinking`.

**Use when:** the request requires a specific capability (e.g. image input).

### `context`

Filters out models whose context window is smaller than the current request's estimated token count.

**Config options:**

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `allowCompaction` | `boolean` | `false` | Soft mode. When the router's [compactor](./compactor.md) is active, a model whose window is too small stays a candidate (score at most `compactScore`) instead of being excluded. |
| `feasibilityRatio` | `number` (> 1) | `2` | In soft mode, estimate divided by window above which the model is excluded anyway. |
| `compactScore` | `number` (0 to 1) | `0.8` | In soft mode, the score of a model that needs compaction. |

Soft mode has no effect on a router without an active compactor (mode other than `never` and at least one enabled policy). Independently of this policy, every router also runs a [context check](./compactor.md#context-check-on-by-default) before each attempt.

**Use when:** you send long documents or long conversations, and some of your models have smaller context windows.

### `llm`

Uses a separate LLM call to decide which model to route to, based on request content. This policy is experimental and introduces an extra API call per request.

**Config options:**

| Option | Type | Default | Description |
|--------|------|---------|-------------|
| `thinking` | `boolean` | `false` | If `true` and the routing model supports extended thinking (e.g. Claude with thinking capability), the routing call uses it for more accurate decisions. **Warning:** this increases routing latency significantly. |
| `routingModelId` | `string` | router `routingModelId` | The routing model of this policy. Absent = the router's `routingModelId` (see precedence below). |
| `fallbackModelIds` | `string[]` | router `fallbackRoutingModelIds` | Reserve routing models, tried in order. `[]` = no reserve, even if the router has some. |
| `timeoutMs` | `integer` | none | Whole time budget of the policy, 500 to 120000 ms. Absent = each model keeps its own provider timeout. |

**Which models ask, in order (ROUT-1118).** One precedence decides the models of this policy, the same one the privacy diagnostics and the effective routing use: the policy's `routingModelId` and `fallbackModelIds` when set, otherwise the router's `routingModelId` and `fallbackRoutingModelIds`. No migration: a router that has no routing model keeps routing as before, and no policy is switched on by it. The effective routing of a router reports the model, the reserves, the time budget and the source (`policy` or `router`) in `effectiveRouting.llmRouting`.

**Warnings about the set-up (ROUT-1112).** A routing model on a subscription (an OAuth or web connection, or a quota-based one) that also serves the router's targets spends the same quota twice: when the quota runs out, routing and answering fail together. The router response says so in `routingWarnings` (`routing_model_shares_subscription`, `routing_model_no_reserve`, `targets_single_subscription`; the call configuration's `llm` policy gets the same check, with `source: call-config`), with up to three suggested models of another provider. It is advice only: nothing is added or switched on. A connection in cooldown is not asked for routing at all (resilience, ROUT-999), so a reserve on another connection takes over at once.

**Conversation cache with `inertia` (ROUT-1202).** When the profile in force has the [`inertia`](#inertia) policy enabled and the conversation holds a valid prompt cache (same rules and duration as `inertia`), the routing model's system prompt gets a `conversation_cache` block: the model in use, the age of its cache, the context length in tokens, the cost of rewriting that context on each candidate (USD, the very figure `inertia` reports as `rewriteCost`: one shared function) and the rule *Stay on the current model; switch only when the gain is clear.* Only numbers and model ids are added, never any text of the conversation. The block is recorded in the trace as `llm-policy:conversation-cache`. Without `inertia` enabled, without a valid cache, or on an accessory request, the prompt is identical to before.

**An unusable answer moves on.** The main model is asked first. Its answer is unusable when it is not JSON, when it names none of the candidates, or when the call fails, times out or is refused by the budget or the privacy requirements. The next reserve is then asked. A model skipped before the call (budget exhausted, privacy requirements not met, not found in the config, time budget used up) is recorded in the trace as `llm-policy:skip` with `modelId` and `reason`. Only the last model of the chain tries a repair call, so a model that answers badly does not cost a second call before its reserve is tried. Entries of a usable answer that name no candidate are dropped; the valid ones are kept.

**Time budget.** With `timeoutMs`, the whole policy waits at most that long: the models left share the time left, each attempt gets an equal share (at least 500 ms) and is aborted when it runs out, then the next model is tried. A model that is skipped because the budget is already used is recorded as `timeout`.

**When every model fails.** The request is still served with neutral scores, as before. The trace records `router:policies-failed` with the error, which lists every attempt and its reason (`model (code: reason)`, no prompt and no secret), and `llm-policy:unavailable` with the same `attempts` (`model`, `status` `ok`/`failed`/`timeout`/`skipped`, `code`, `reason`, `latencyMs`). The `llm-policy:result` entry names the model that answered and its `reserve` position (0 = the main model). The usage record of a routing call answered by a reserve carries `routingReserve` (1 = the first reserve); it is absent for the main model.

**Two routing calls in one request are not a duplicate.** The AI routing policy chooses the model and the call configuration's `llm` policy chooses the effort and output limit (`maxTokens` 40, 120 in values mode); both start together and can use the same model, and a decision model can be asked in the same instant. Each routing call carries its `purpose` (`llm`, `semantic-intent`, `decision`, `call-config`, `ranking`) on its trace entries (`model:request`, `model:success`, `model:error`, `decision:ok`, `decision:error`), its usage record and its timeline event, and is logged against the model it really called (ROUT-1000).

**What the routing model sees and how stable it is.** The routing call's system holds only what stays the same between calls: the instructions, the candidates with their `routing_guidance`, `additionalPromptInfo` and the rules. The user message is split in blocks, in this order: the client's system prompt as text (its own blocks and `cache_control` are not copied), the current state (limits consumption and the `conversation_cache` block) and the last user message, without `<system-reminder>` blocks (Claude Code adds them before the real request). When the routing model (or the reserve serving the call) uses the `anthropic` adapter, the client system block carries one `cache_control` marker, so from the second call the provider reads the system and the client's system prompt from its cache (Anthropic only caches a prefix above the model's minimum size); the adapter then adds no automatic marker. With any other adapter, or with an empty client system prompt, no marker is sent, and an adapter other than Anthropic receives the user message as one plain string (the same blocks joined by a blank line), since several of them do not read block arrays. With `maxUserMessageChars` set, the request keeps its tail (the actual question) and the system prompt gets what is left of the budget. The call uses temperature 0 so the same request gets the same scores; reasoning models (`o*`, `gpt-5*`) reject temperature, so with them the scores can still vary slightly between identical requests. Choose a non-reasoning routing model (e.g. `gpt-4.1-nano`, `gpt-4o-mini`) when repeatable choices matter.

**Routing memory (`memory: true`).** Off by default. With it on, the routing call repeats the turns of the conversation the routing model already judged, so the messages stay the same from one turn to the next and a provider can read them from its cache. The messages are: the client's system prompt as a user message, then for each remembered turn the user message exactly as it was sent (`<request_to_route turn="N">` with the last 1000 characters of the turn's input, without `<system-reminder>` blocks; a tool-loop round shows the request of its turn, never the tool result) followed by an assistant message `{"chosen":"<model>"}`, the model the routing engine chose after combining all the policies, and finally the current turn. The current state (limits, `conversation_cache`) and the closing instruction are only in that last message, so they never enter the remembered text. No message is empty: without a client system prompt the first one is simply missing. The conversation is identified as for the [conversation cache](#inertia) (the `x-routerly-conversation-id` header, else the chain of user inputs), on the OpenAI and the Anthropic lane alike; a request that cannot be tied to a conversation is routed without a register (trace `llm-policy:memory` with `state: "no_identity"`).

The register lives in the service process only: it holds request text, so it is never written to disk, to a trace or to a log, and a restart forgets it (the next turn is `new`). A conversation is forgotten one hour after its last turn and at most 1000 slots are kept (the least recently written goes first; without a header every turn has its own slot until it expires). `memoryCount` (default 5) is the longest the register gets: when it is full the next turn keeps the last `floor(memoryCount / 2)` turns (`compacted`). A history the client compacted is a new conversation. Accessory requests under the router's rule neither read nor write it, and `route_preview` and the simulation read it without writing. A turn enters the register when the engine has decided (also when a reserve routing model gave the answer); if every routing call fails there is no entry. Two turns decided at the same time both enter, numbered when their message is built, since the number is in the message (a turn whose call failed leaves its number unused). The trace `llm-policy:memory` carries `state` (`new`, `continued`, `compacted`, `no_identity`), the number of turns sent and the turn number, never text. The register grows the call with `memoryCount` turns of up to 1000 characters; `maxUserMessageChars` limits the client system prompt and the final message, not the register.

With an Anthropic routing model, `memoryCacheTtl` (`5m` or `1h`) puts one more `cache_control` marker on the last remembered assistant message, so the provider reads the whole register from its cache; absent or `off` there is none. With `1h` the marker of the client system prompt asks for one hour too (Anthropic requires the one-hour breakpoints to come before the five-minute ones), so writing that prompt costs more. Any other adapter gets plain strings and no marker (OpenAI, Ollama, Bedrock and Vertex: no `cache_control`). Anthropic OAuth connections count as Anthropic. A call carries at most two markers (the client system prompt and the last remembered assistant message); the provider adds none. Writing a cache entry costs 1.25x the input price for `5m` and 2x for `1h`, and reading it is much cheaper. The register is in memory, so a restart is a new conversation and the next call writes the cache again; with the `inertia` policy the conversation stays on the model it chose, so the register keeps being read. Set it with `PUT /api/routers/:id` or `PUT /api/profiles/:id` (`router:write` and `profiles:manage`; admin and operator; a read-only role or a token without the scope gets 403), the MCP tools `update_router_config` and `set_profile_policy`, or `routerly router routing policy enable <router> llm --config '{"memory":true,"memoryCacheTtl":"1h"}'`. Any other value is a 400 on `policies[i].config.memoryCacheTtl`; a stored invalid value is removed at start (absent = off). **Upgrade:** nothing is switched on; routers and profiles without `memoryCacheTtl` behave as before.

**The memory is a session, and losing it costs nothing but a cache write.** The register, the routing model's cache and the turn counter are the state of one session of the conversation. If the session is lost (a restart, an hour without a turn, a history the client compacted, a different conversation id) the next call is `new`: it starts again from the turn it receives, with an empty register and no cached prefix, so the first call pays the cache write again (1.25x for `5m`, 2x for `1h`) and nothing else changes, because no routing decision depends on the register being there. To keep a conversation on the same model from turn to turn, which the memory alone does not do, use [`inertia`](#inertia) (ROUT-1201, ROUT-1214): sticky routing is that policy's job, not the register's.

**Seeing the session.** Every routing call of an `llm` policy with `memory` on records `routingMemory` on its usage record and on its timeline event: `{ "turn": 3, "loggedTurns": 2, "state": "continued" }`. `turn` is the number of the turn; `loggedTurns` is the number of register entries sent with that call (after a compaction, the entries left, not the history); `state` is `new`, `continued`, `compacted` or `no_identity` (no conversation to remember by: `turn` and `loggedTurns` are `0` and the register was neither read nor written). The field is absent with `memory` off, on accessory requests and on records written before it existed; it is never `0` for a missing value. The tokens the provider read from the cache stay in the record's own `cachedInputTokens` (and written ones in `cacheCreationInputTokens`): nothing is recalculated. It is returned by `GET /api/usage`, `GET /api/usage/:id` and `GET /api/timeline` (`report:read`), by the MCP tools `list_requests` and `get_request`, by `routerly report timeline <id>` (Detail column: `memory turn 3 (2 logged, continued)`, `memory no identity`) and shown in the call page of the dashboard as *Routing memory: turn 3, session continued, 2 logged turns, 1,200 tokens read from cache* (the cache part only when the provider reported tokens read).

**Routing model validation and visibility.** Every routing model id (router-level `routingModelId`, `fallbackRoutingModelIds`, and the `llm` policy `routingModelId` / `fallbackModelIds`) must exist in the model registry: creating a router or routing profile, or adding such an id on edit, returns HTTP 400 naming the unknown id (ids already stored stay editable). At request time an unusable routing model is never silent: when a fallback routing model serves, the trace records `llm-policy:fallback` (primary, model used, skip reasons); when every policy fails, the trace records `router:policies-failed`, the recap lists `failedPolicies` and the service logs a warning. Candidates are then ranked with neutral scores, as before.

**Use when:** you want dynamic model selection based on request semantics.

### `rate-limit`

Filters out models that are currently rate-limited (i.e. received a 429 response recently). The cooldown period is configurable per model. When the provider declares the rejected limit (Anthropic's unified headers) the pause follows the provider's own reset, and the cooldown carries the reason, the window and the term source (`GET /api/resilience`, `routerly resilience status`, the trace; ROUT-1200).

**Use when:** your usage volume can hit provider rate limits.

### `fairness`

Distributes requests across models to balance load, or ensures that cheaper models are only used up to a configured share of traffic.

`fairness` counts the traffic of the current router only. The other usage-based policies (`budget-remaining`, `rate-limit`, `performance`, `health`) read the model's usage across all routers.

**Use when:** you have multiple capable models and want to spread load.

### `budget-remaining`

Scores models by how much of their associated budget is still available. Models with more remaining budget get higher scores.

**Config (optional):** `{"nearLimit": 0.8, "penalty": 0.5}` takes half of the score off a model that has used 80% or more of any limit (provider quotas included). Scores only: exclusion of an exhausted model is done by the limit check, not by the policy.

**Use when:** you have per-model spending limits and want Routerly to naturally prefer models with headroom.

### `inertia`

Keeps a conversation on the model that still holds its context in the provider's prompt cache. Between two tasks of the same conversation, a model that has the context cached is favoured, more strongly the longer the context is; a model that would have to rewrite it is held back, until the saving it promises is larger than the cost of the rewrite. Off by default: it acts only when you enable it on a router or profile, and its weight is its position in the list, like every policy.

**What it reads.** The conversation cache that also flags a [model change in Usage](../dashboard/usage.md): per conversation (the `x-routerly-conversation-id` header, else the sequence of the user inputs), which models hold the context, with the tokens each one cached (the real counters of the answered calls: cache read plus cache write; 0 means not in cache) and when. Every model with a valid cache counts, not only the last one used, so alternating between two models keeps both. A cache lasts 5 minutes (`ttlMinutes`), or 60 when the request asks for a one-hour `cache_control` (`ttl: "1h"`). The state is updated only by answered calls, and a history rewritten by the compactor clears it. For routers that use `inertia` it is kept in `data/conversation-cache.json` (written atomically, expired entries dropped when read, a damaged file means no cache known), so a restart does not forget it.

**Formula.** With `context` the tokens in cache and `s = min(1, context / fullStrengthTokens)`:

| Candidate | Point |
|---|---|
| Does not hold the context | `0.5 - 0.5 x s x d`, with `d = clamp((R - S) / R, 0, 1)` |
| Holds the context in cache (and has a prompt cache) | `0.5 + 0.5 x s x k x d*`, with `k = min(1, own cached tokens / context)` and `d*` the smallest `d` among the candidates that do not hold it (1 when there is none) |
| No valid cache for the conversation | `0.5` for everyone (the policy abstains) |

`R` = `context` x the candidate's cache-write price (its input price when none is set). `S` = (steady cost of the cheapest model that holds the cache - steady cost of the candidate) x `expectedCalls`, where steady cost = `context` x cache-read price + the estimated output x output price; the estimated output is `min(max_tokens, 4096)`, or 1024 when the request sets none. `d` is the share of the rewrite that the saving leaves unpaid: 1 when switching saves nothing, 0 when the saving covers the rewrite. The point is continuous: as `S` approaches `R` both sides approach 0.5, and once a switch pays for itself (`d* = 0`) staying has no advantage left, so the other policies decide. A model without prompt cache never gets the advantage. A model whose price is needed and unknown is not scored (`unscored` with `price_unknown`) and does not count for `d*`.

The trace (`policy:result:inertia`) carries, per candidate, `detail`: `cachedModel`, `cacheAgeSeconds`, `ttlSeconds`, `contextTokens`, `strength` (`s`, or `s x k` for a model that holds the cache), `unpaidRewrite` (`d`, or `d*` for a model that holds the cache), and for the others `rewriteCost`, `expectedSaving` (USD) and `switchWorthwhile` (`S > R`); without a valid cache every candidate has `reason: "no_cache"`.

**Config (optional, every field has a default; unknown keys are rejected):**

| Field | Range | Default | Meaning |
|---|---|---|---|
| `mode` | `always`, `savings` | none | Required while the policy is enabled (API, MCP, CLI and dashboard refuse an enabled `inertia` without it: `400` on `policies[i].config.mode`); a disabled policy may have none. `always`: the conversation keeps the model that served it (see [Mode `always`](#inertia-mode-always)). `savings`: a candidate whose switch does not pay goes last (see [Mode `savings`](#inertia-mode-savings)). Absent (only on policies saved before the rule): the policy only scores, as described above; an absent mode is never read as `savings`. Saved policies enabled without `mode` are not migrated (writing `savings` would turn on a demote nobody chose): at startup the service logs one line per router or profile, `[startup] inertia: enabled without mode on router <name> (<id>), scores only` (or `on profile <label> (<id>)`), and nothing is written. |
| `ttlMinutes` | 1 to 60 (whole) | 5 | How long a cache counts as valid. A request with a one-hour `cache_control` always uses 60. |
| `fullStrengthTokens` | 1000 to 1000000 | 100000 | Context length at which the advantage reaches its maximum. |
| `expectedCalls` | 1 to 100 | 1 | Calls expected on the new model: the saving of one call is multiplied by this before it is compared with the rewrite cost. |

The same rule validates the API (`400 validation_failed` with `fields[].path`, for example `policies[0].config.ttlMinutes`), the CLI and the MCP tools `set_inertia_policy` (routers: one field at a time, the others kept) and `set_profile_policy` (profiles). Writing it needs `router:write` (routers) or `profiles:manage` (profiles).

#### Mode `always` {#inertia-mode-always}

With `mode: "always"` the model that answered the previous turn of the conversation is held as a constraint, not as a score: it goes first, and the other candidates stay behind it as reserves. The memory is the conversation cache above, with one difference: the held model is remembered for **1 hour** after its last answer, whatever the cache duration (`ttlMinutes`), and it survives a restart because the router that uses `inertia` keeps its state in `data/conversation-cache.json`. After an hour, a compacted history, or for a first turn or a request that cannot be tied to a conversation, there is nothing to hold and the turn is scored as usual (trace `router:cache-affinity` with `note: "not_applied"` and `reason` `no_state` or `no_identity`).

While a model is held, the policies that ask a model to decide (`llm`, `decision`, `semantic-intent`) are **not called**, and neither is the decision model of the ranking: no cost, no delay and no part of the conversation is sent anywhere to choose again. The policies that answer from local data run as usual, and they decide the order of the reserves: the ranking of their results first, then the models they demote, then the connections whose breaker is open. The position of each policy in the list keeps its weight, called or not. `inertia` itself also runs, so the trace has its detail per candidate. The trace says `router:cache-affinity` with `note: "kept"` (and the policies not asked), and `router:result` carries `note: "cache_affinity_kept"`. The call configuration (effort, output tokens) is decided as for any other turn.

The hold is **released**, and the turn is scored normally with every policy, when the held model:

| `reason` | When |
|---|---|
| `limit` | has reached a limit of the router, token or model |
| `privacy` | no longer meets the privacy requirements |
| `resilience` | is excluded by the resilience filter (cooldown, lockout) or its connection's breaker is open |
| `excluded_by_policy` | is excluded by a local policy (for example `capability`) |
| `demoted` | is demoted by a local policy (for example `health`); the trace lists them in `policies` |
| `model_unavailable` | was removed from the router, switched off, or left out by the price ceiling |
| `client_model` | is not the model the client named, when `model-preference` is enabled |

`keepModelInToolLoop` and a `model-preference` with `required` decide before it: a pinned tool-loop step or a required model is served as they say, with no `router:cache-affinity` entry. A router with a single usable candidate serves it without scoring: when that candidate is the held model the trace still says it is kept (`router:cache-affinity` with `note: "kept"` and `router:result` with `note: "cache_affinity_kept"`, so the call detail says the conversation stayed on its model), and when the held model was the one left out (for example by a limit) the release is traced all the same.

When the held model fails upstream, the router tries the reserves in order; the one that answers becomes the model of the conversation, so the next turns stay on it. A call that failed leaves the memory as it was. If another model answers instead of the held one, the call's `cacheSwitch` carries `pinReleased`: the reason above when the router released the hold, or `upstream_failed` when the held model was tried and failed (`GET /api/usage`, the call's detail and the timeline). It is set only when the previous model's cache was still valid, because it belongs to `cacheSwitch`. Two parallel requests of one conversation do not lock each other: the last one to finish decides what the next turn holds.

`route_preview` and the simulation read the memory and never write it. Without a router token they find only the conversations of a request without a token, so for a real conversation they show the `not_applied` entry; `route_preview` with `tokenId` (the id of a token of this router, plus the optional `conversationId`) reads the memory that token's calls wrote and shows the held model as `kept` (see [MCP](./mcp.md)). The simulation has no token. Writing the policy needs `router:write` (routers) or `profiles:manage` (profiles); `inertia` is not allowed on an orchestrator.

#### Mode `savings` {#inertia-mode-savings}

With `mode: "savings"` and a warm cache, the candidates that do not hold the context and whose switch does not pay (`S <= R`, or a price that is unknown) are **demoted**: they go after the others, never excluded, so they stay a last resort. The models that hold the context are never demoted, and the ones that pay stay in the race with the points above. The reason shown for a demoted model is the policy, `inertia`. With a cold cache the policy abstains (every point `0.5`, `detail.reason: "no_cache"`) and demotes nobody. Without `mode` nothing is demoted.

**Use when:** long conversations run on providers with a prompt cache and a change of model would pay the whole context again.

### `window-pacing`

Paces the consumption of the provider's quota windows of each model's connection. For every window it compares the consumed share with the expected pace (`expected = 1 - time left / window length`, from the window's reset time). Under pace the score rises above `0.5`, more when the reset is near (quota that would be lost); over pace it falls below `0.5`, so the window is not exhausted before its reset. A candidate's score is the minimum over its windows. Off by default.

**Missing data is not a penalty.** A candidate with no usable window (no connection, no reading, read error, no reset time, no limit, window just opened, rolling window of unknown length) is not scored: it is absent from the policy's `routing` and listed in `unscored` with the reason (`no_connection`, `no_data`, `read_error`, `no_usable_window`). Its ranking is the mean of the other policies, as if `window-pacing` were not there. Consequences, by design:

- Like every policy, `window-pacing` occupies a position and shifts the weights of the others (the order gives the weight); that is the operator's choice, not an effect of missing data.
- A policy gives no preference when all the candidates it scored got the same score, so with data on a single candidate (or none) it abstains (`abstained` in the ranking trace) and the final scores are those of the other policies.
- It weighs only when at least two candidates have valid windows with different scores.
- If every other policy abstains, a candidate without data gets `0.5`, the score of a model that is on pace: it ranks below a model with quota that would be lost and above one about to exhaust its window. With the decision model (`ROUT-299`) a candidate without data gets no signal for this policy (not "fair").

Values come from the connection's quota sources (provider read, provider headers, declared, measured, see [quota sources](../reference/quota-sources.md)). The routing trace (`policy:result:window-pacing`, shown in Usage) carries, per scored candidate, `detail` with `window`, `kind`, `expected`, `used`, `quota_source`, `stale` (and `config_invalid`), plus `unscored`.

**Config (optional, every field has a default; unknown keys are rejected):**

| Field | Range | Default | Meaning |
|---|---|---|---|
| `kinds` | `session`, `daily`, `weekly`, `monthly`, `rolling` (no duplicates, not empty) | session, daily, weekly, monthly | Window kinds considered. A `rolling` window counts only when listed and its length is in the key (`...-5h`, `...-7d`). |
| `gain` | 0.1 to 10 | 1 | Steepness: `score = 0.5 + gain x (expected - used)`, clamped to 0..1. |
| `nearReset` | 0 to 1 | 0.2 | Share of the window length under which the reset counts as near. |
| `nearResetBoost` | 1 to 5 | 1.5 | Multiplier of the under-pace gap when the reset is near. |
| `minElapsed` | 0 to 0.5 | 0.05 | Elapsed share under which the pace says nothing yet (window skipped). |

Window length: a `5h` / `7d` suffix in the window key wins, else session 5 h, daily 24 h, weekly 7 d, monthly 30 d (the real reset time anchors a month of 28-31 days). A saved config that is not valid (file edited by hand) uses the default for each invalid field, logs a warning and marks `config_invalid` in the trace; the request never fails for it. The same rule validates the API (`400 validation_failed` with `fields[].path` such as `policies[0].config.gain`), the CLI (same text, exit 1) and the dashboard (inline error, Save blocked).

**Use when:** you have a subscription with a session window and a weekly cap and want to use what you pay for without hitting the cap early.

### `quota-throttle`

Slows down the use of a provider quota before it runs out. For every window of a model's connection it grants a share of the requests: all of them while consumption and pace are safe, fewer and fewer as they approach the cap, none at the cap. The tightest window wins. A request that is not admitted sees the model **demoted**: it goes after the other candidates and is still tried when they are not available. The policy never excludes a model and never blocks a request; the hard stop stays a limit with `providerWindow`. It gives no score (every candidate is `unscored`), so it does not change the order among the admitted models. Off by default.

For each window, `ratio` is the larger of two measures:

- **Consumption against the cap:** `used / cap`. The cap is a percentage of the window: `dayCap`, `nightCap` or `weekendCap` for session windows (night wins over the weekend, hours and days in `timezone`), `weeklyCap` for the daily, weekly and monthly ones.
- **Pace** (`rateControl`): the growth over the last `lookbackSession` / `lookbackLong` hours, compared with the growth that would reach the cap exactly at the reset. At the sustainable pace the ratio equals `soft`; at `rmax` times that pace it equals `hard`. With `rateFloor`, while more than `floorMargin` points are left below the cap the pace alone still admits one request in ten. The pace needs the series of readings of the [provider source](../reference/quota-sources.md), spanning at least `minSpan` hours; with other sources only consumption counts.

Up to `soft` the whole quota is granted, from `hard` none, and in between the share goes down in ten steps. A reduction applies at once; a rise only `holdUp` seconds after the last change, so the share does not oscillate. This memory is per connection, shared by the routers with the same settings, saved in `data/provider-limits.json` (a restart keeps it), and cleared when the window resets or the connection is deleted.

Which requests are admitted is decided by the request's own trace id, not at random. A route preview has none and demotes only a closed window.

**Missing data is not a penalty.** No connection, no reading, a failed read, a stale value, no reset time, no limit, a window just opened or of unknown length: no judgement, with the reason in the trace (`no_connection`, `no_data`, `read_error`, `stale`, `no_reset`, `no_limit`, `inconsistent`, `too_early`, `unknown_length`, `no_usable_window`). The trace entry `policy:result:quota-throttle` carries `window`, `kind`, `used`, `cap`, `base`, `rate_ratio`, `ratio`, `grant`, `admitted`, `throttled`, `held`, `hours_left`, `quota_source`, `stale` (and `config_invalid`).

**See what it applies without sending a request:** `routerly connections list --router <router>`, `connections quota <connection> --router <router>`, the same `routerId` on the [API](../api/management.md#quota-of-a-router) and on the MCP quota tools: cap, sustainable pace and share of requests per window.

**Config (optional, every field has a default):**

| Field | Range | Default | Meaning |
|---|---|---|---|
| `dayCap`, `nightCap`, `weekendCap` | 0 to 100 | 100 | Cap of session windows, percent. |
| `weeklyCap` | 0 to 100 | 100 | Cap of the daily, weekly and monthly windows, percent. |
| `nightStart`, `nightEnd` | whole hour 0 to 23 | 22, 8 | Night hours; equal values mean no night. |
| `timezone` | IANA name | `UTC` | Timezone of night and weekend. |
| `soft`, `hard` | 0 to 1, `soft` < `hard` | 0.8, 0.95 | Share of the cap where the reduction starts and where nothing is granted. |
| `rateControl` | boolean | `true` | Measure the pace; `false` = consumption against the cap only. |
| `rmax` | 1.1 to 10 | 2 | Pace, as a multiple of the sustainable one, that closes the window. |
| `rateFloor`, `floorMargin` | boolean, 0 to 50 | `true`, 3 | Pace alone cannot close a window with more than `floorMargin` points left. |
| `lookbackSession`, `lookbackLong` | 0.1 to 5 h, 0.5 to 72 h | 0.75, 3 | Period the pace is measured on, session and longer windows. |
| `minSpan` | 0.05 to 5 h | 0.33 | Shortest series that gives a pace. |
| `holdUp` | 0 to 7200 s | 600 | Wait before the granted share rises. |
| `kinds` | window kinds | session, daily, weekly, monthly | Window kinds considered. |

A saved value that is not valid uses its default, logs a warning and marks `config_invalid`; the request never fails for it.

**Where to set it.** The same config, checked by the same rule (`policyConfigIssues` in `@routerly/shared`), on every surface:

- **API:** `policies` of `POST`/`PUT /api/routers` and of `POST`/`PATCH /api/profiles` (`400 validation_failed` with `fields[].path`, for example `policies[0].config.dayCap`). Orchestrators do not take it.
- **CLI:** `routerly router routing policy enable <router> quota-throttle --config '{"dayCap":80,"weeklyCap":90}'` and the same on `routerly profiles policy enable`.
- **MCP:** `set_quota_throttle_policy` for a router, `set_profile_policy` for a routing profile.
- **Dashboard:** the policy form of the router Routing tab and of the profile form. The four caps are in view, with one line in words that says where the slowdown starts and stops; the other settings are under **Advanced settings**.
- **Permissions:** writing it takes `router:write` (router) or `profiles:manage` (profile): admin and operator have them, a viewer does not (`403`).

**On a router that puts quota models last** (`quotaLastResort`, the default for new routers) every quota model already goes after the pay-per-use ones. The throttle then works among the quota models: one it does not admit goes after the others, provided a quota model of **another connection** can take its place (a model demoted by `health` or by an open circuit breaker stays behind it). With the quota models all on one connection there is nothing to move to: the order stays the same and the router carries the routing warning `quota_throttle_no_effect` (API `routingWarnings`, dashboard notice, CLI `router show`). Turn `quotaLastResort` off (`router edit --no-quota-last-resort`) to slow down gradually there too.

**Use when:** you share a subscription between several routers or clients and want consumption to slow down, instead of stopping, as the quota gets close to your cap.

### `quota-first`

Consumes the free allowance of a connection before anything else. The free allowance is the window named by `quota.freeWindow` on the connection (API, `connections edit --quota '{"freeWindow":"daily"}'`, dashboard connection form › Real quota › *Free quota window*); its value comes from the [real-quota sources](../reference/quota-sources.md) (provider read or provider headers, whichever is newer, then declared, then measured), each with an expiry; an expired value falls to the next source and the trace carries `quota_source` and `stale`.

Score: a window with quota left scores `0.9 + 0.1 x remaining/limit` (1.0 when untouched), so on a tie the larger residual wins. At zero remaining the model gets `baseScore` (default `0.5`) or, with `onExhausted: "last-resort"`, is demoted: it goes after every other candidate and is tried only if none of them is available (never removed, so no policy mix can leave a request without candidates). A connection with no `freeWindow`, or a window with no valid reading, scores `baseScore`: missing data neither penalises nor excludes. After the provider's reset the window reads full again. Off unless added to the router; existing policies are unchanged.

**Config (optional):** `{"onExhausted": "base" | "last-resort", "baseScore": 0.5}`. **Order:** like every scorer its weight follows its position; put it above `cheapest` and `budget-remaining` to spend free quota first. **Use when:** you hold free plans or trial allowances you want used before paid capacity.

### `model-preference`

Gives the model the client named in the request the score set by `bonus` (default `1.0`) and `0.0` to every other candidate. When the client sends `auto` or the virtual model `routerly/ada`, no candidate matches and the policy does not change the ranking.

The client may name a model by its connection id (`anthropic-oauth/claude-sonnet-5-5`) or by its upstream name (`claude-sonnet-5-5`, which Claude Code sends). An exact id is matched first; otherwise the candidates whose upstream name is that name match. When several connections of the router serve the same model, all of them count as the named model: the other policies choose between them, and no connection is picked arbitrarily. The trace of the request (`router:intake`) shows the name sent and the connection model(s) it resolved to (`resolvedModels`).

**Use only the client's model** (`required: true`, off by default). With the policy enabled and `required: true`, a request that names a model of the router is served by that model only: no other policy runs, and no other model is a fallback. The connections that serve that same model are the exception: they are the fallbacks, in the router's declared order (a model served by two connections answers from the first one that is available). A connection whose circuit breaker is open goes after the healthy ones, as in automatic routing: it is tried only when they fail, and the trace shows `router:demotes` with reason `resilience`. When every connection of the model has its breaker open, they are tried in declared order. The name is matched as above (connection id or upstream name). The trace shows `client_model_required`. Privacy requirements and limits still apply to that model. A name that is not a model of the router is a `404` in the protocol's own format (`model_not_found` on OpenAI endpoints, `not_found_error` on `/v1/messages`). `routerly/ada` or an absent model keeps automatic routing. `bonus` and the position of the policy do not matter in this mode. It applies to routers and routing profiles, not to passthrough routers.

Dashboard: routing policies editor (router or routing profile) › model preference › *When the client picks a model*. CLI: `routerly router routing policy enable <router> model-preference --config '{"required":true}'`.

**Config:** `{"bonus": 0.8, "required": false}`. **Use when:** clients name a model on purpose and you want that choice respected unless other policies weigh against it, or, with `required`, always (model pickers).

### `decision`

Asks a [decision model](decision-providers.md) how well every candidate fits the request. One call, one score question per candidate (`unsuitable`, `poor fit`, `acceptable`, `good fit`, `best fit`). For each candidate the model reads its name, the routing guidance written for it on the Router (the same text the `llm` policy reads) and its declared capabilities (vision, tools, thinking, context window), its provider and its price. A [quota model](#quota-models-last-quotalastresort) is never described as free: the model reads that it is included in a subscription quota that every call consumes, with the [equivalent price](#quota-cost) `cheapest` compares, or `price unknown`. Points are the score divided by the best score: the best candidate gets 1. The policy then weighs in the ranking like every other, by its position.

```json
{ "mode": "models", "model": "typesafe/jev-latest", "fallbackModelIds": [], "minConfidence": 0.6, "timeoutMs": 8000 }
```

| Field | Default | Meaning |
|-------|---------|---------|
| `mode` | none, required | `models`: score every candidate of the Router. `intents`: pick the intent of the request and keep its models (below). |
| `model` | none, required | The decision model. |
| `fallbackModelIds` | none | Reserve decision models, tried in order when the main one fails or answers something unusable (max 10). |
| `minConfidence` | `0.6` | Below this confidence the policy abstains (0..1). In `models` the confidence of the best candidate's score; in `intents` the confidence of the chosen intent. |
| `timeoutMs` | `8000` | Total wait for all the models together (500..120000). |
| `intents` | none | Mode `intents` only: a map from intent name to `{ "examples": [...], "candidate_models": [...] }`, the same shape as the [`semantic-intent`](#semantic-intent) intents. |

**What the decision model reads (mode `models`).** For each candidate: its provider, its price (base and usable tiers, "free" at 0, "price not tracked" when missing), its capabilities, its context window and the operator guidance (cut at 400 characters), never credentials or endpoints. Routers that already run `decision` send these facts from this version on, so their scores can change; no policy is switched on by the upgrade.

**Mode `intents`.** The decision model answers one question: which intent the request belongs to, one option per intent (its name and examples, cut at 600 characters) or none. The intents are the operator's words, so the same intents can serve `semantic-intent` as well; that policy is not changed. Then:

- an intent recognised with a confidence at or above `minConfidence` **excludes** the candidates that are not in its `candidate_models`; the candidates left keep the same point, so the choice among them stays with the other policies (cheapest, performance, and so on);
- the policy abstains with the reason in the trace, and excludes nothing: `uncertain` (confidence below `minConfidence`), `no_intent` (the answer is none), `no_candidate` (no model of the intent is an active candidate of the Router: the policy never excludes every candidate), `unavailable` and `skipped` (no intent configured).
- An excluded model is not a reserve either: it is not used as a fallback for this request. If the exclusions of this policy, together with the others, would remove every candidate, the engine ignores this policy's exclusions, keeps serving, and the trace has `router:excludes-ignored` with `reason: "would_exclude_all"`.

```json
{ "mode": "intents", "model": "typesafe/jev-latest", "intents": {
    "customer support": { "examples": ["I want a refund", "my order is late"], "candidate_models": ["openai/gpt-4o", "openai/gpt-4o-mini"] },
    "development": { "examples": ["fix this function"], "candidate_models": ["openai/gpt-4o"] } } }
```

**Abstention.** When it cannot judge, the policy gives no point to any candidate: it returns no `routing` and lists every candidate in `unscored` with the reason code (no point, no penalty), the trace shows that reason instead of a score, and the other policies decide. It never excludes a model and never fails the request. The trace entry `decision-policy:result` says why:

- `uncertain`: confidence below `minConfidence`, or every candidate got the same score;
- `unavailable`: no model answered (error, timeout, wrong key, unusable answer, not allowed by the privacy requirements);
- `skipped`: fewer than two candidates, or no valid config (for example the decision model was deleted).

Mode `intents` abstains the same way, with the reasons listed above (`uncertain`, `no_intent`, `no_candidate`, `unavailable`, `skipped`). In both modes the trace entry `decision-policy:result` carries `mode`, the model that answered, the confidence and the threshold in force, and the tokens of the call.

**Cost and latency.** Each attempt is one call to the decision model before the request is forwarded. It is recorded as a `routing` usage record: reports show it apart from the client's spend. A model with no price has no tracked cost.

**Data sent to the provider of the decision model.** The text of the last user message (at most 3000 characters, system reminders removed), the number of messages, tools, images and attachments, and for each candidate its name, provider, price (base and tiers), capabilities, context window and routing guidance (at most 400 characters), never credentials or endpoints. Mode `intents` sends the same request text, and the names and examples of the intents instead of the candidates. Privacy requirements apply to the decision model and its reserves (role `decision-policy` in the privacy diagnostics).

This is not the `decision` policy of the [call configuration](#call-configuration), which chooses how a model is called, nor the [`decision-model` ranking algorithm](#ranking-algorithm), which arbitrates between the results of the policies. Orchestrators do not support it. **Use when:** the right model depends on what the request asks and you can describe each model in a sentence.

**What you see.** The call page shows the decision policy as `Not decided` followed
by the reason, `routerly report call <id>` prints
`Decision policy: not decided (<reason>)`, and the call summary carries
`decision.abstained`. When no policy at all scored the candidates, `router:recap`
has `noScore: true`: the ranking is shown as an order without numbers, because the
equal `0.5` values in `final` are placeholders and not an assessment.

### `quota-reserve`

Keeps the last part of a provider quota for the priority routers. Off by default; it does not change the other policies.

A model is **quota-based** when its connection has a quota window of kind session, daily, weekly or monthly (read through the [quota sources](../reference/quota-sources.md): provider read, provider header, declared, measured, with expiry). Rate-limit windows (`requests`, `tokens` per minute) are not quota and are ignored: a pay-per-use connection never counts as quota-based. When the tightest quota window of a quota-based model has less than `reservePercent` left, a router that is **not** a priority router *demotes* the model: it goes after all the others, still available as the last fallback. A router with `quotaPriority` keeps using it. The policy never excludes and never blocks a request: with no quota data, a failed read, or only demoted models, nothing changes.

**Config:** `{"reservePercent": 20}`, integer 0-100 (default 20); in the dashboard it is the **Reserve (% of the quota)** field under the policy's **Advanced settings** (closed by default, open when a value is set). The remaining share equal to the threshold is not below it. **Router setting:** `quotaPriority` (API field, `routerly router edit --quota-priority`, General tab of the router); routers of kind `router` only, since orchestrators and passthrough routers do not run this policy. The trace and the connection page name the window in the dashboard language (for example *Monthly*, *5-hour session*, *Requests per minute*); the API and CLI keep the key (`monthly`, `unified-5h`, `requests`).

**Trace:** per model `quota_source` (`provider | header | declared | measured`), `stale`, the window, `remainingPercent`, `demoted` and, for a demoted model, `extraCostPerMillion`: list price of the cheapest pay-per-use model minus that of the quota model (`null` with `priceUnknown` when a price is missing). The real cost of the call is in the call recap. The policy gives every model the same score (it abstains) and acts only through the demotion, shown in the trace entry `router:demotes`. Not available on orchestrators.

**Use when:** a subscription quota is shared by routers with different importance and the end of the window must stay available for the important work, at the price of a higher pay-per-use cost for the others.

### `semantic-intent`

Classifies each incoming request by semantic intent using embeddings, then restricts the candidate pool to the models you have mapped to that intent.

**How it works:**

1. You define **intents** — each intent has a name, a list of **example phrases** that represent it, and the **target models** that should handle requests of that type.
2. When a request arrives, Routerly embeds the user message and compares it against the centroid of each intent's examples using cosine similarity.
3. Based on the best match score and the gap between the top two intents, the policy produces one of three outcomes:

| Outcome | Condition | Effect |
|---|---|---|
| **Confident** | Top score ≥ threshold and margin ≥ ambiguity gap | Hard-filters candidates to the matched intent's model pool |
| **Ambiguous** | Top score ≥ threshold but gap is too small | Merges the top-2 intent pools |
| **Unknown** | Top score below threshold | No filtering — all candidates pass through |

**Configuration:**

| Option | Default | Description |
|---|---|---|
| `embedding_provider` | _(required)_ | `openai` or `ollama`; at call time the dialect follows the registered embedding model's provider (for example `ollama/nomic-embed-text` uses Ollama `/api/embed`) |
| `embedding_model` | _(required)_ | Model ID to use for embedding (must have the embedding capability) |
| `absolute_threshold` | `0.60` | Minimum cosine similarity score to consider a match |
| `ambiguity_threshold` | `0.08` | Minimum margin between top-2 scores to consider a match confident |
| `intents` | _(required)_ | Map of intent name to `{ examples, candidate_models }` |

Only the last user message is compared. The pool is a hard veto applied before scoring: `cheapest`, `performance` and similar policies choose only among the models the intent allows, and any failure (misconfiguration, embedding error, unknown intent) lets all candidates through. See [Routing engine: semantic-intent](../service/routing-engine.md#semantic-intent) for the full behaviour and a worked example.

**Use when:** you have distinct request categories that should always be routed to specific models (e.g. billing questions → a fine-tuned model, code requests → a coding model).

:::tip Intent centroids are cached
Embeddings for intent examples are computed once and cached in memory for 1 hour. Changing an intent's examples automatically invalidates the cache.
:::

---

## Accessory requests {#accessory-requests}

Coding clients send side requests next to the work: a safety classifier over the session transcript, the title of a
session, a label for a group of tool calls. Routerly recognises them on `/v1/messages`, `/v1/chat/completions` and
`/v1/responses`, passthrough routers included.

A request is accessory only if it carries no tools, and:

1. if it has the `x-claude-code-request-class` header, the header decides: `auxiliary` is accessory; `main`,
   `subagent`, `workflow`, `compaction` and any other value are work;
2. without the header, one of its system prompt blocks starts with a known opening. User text is never read for this.

| Kind | Opening of the system prompt |
|------|------------------------------|
| `classifier` | `You are a security monitor for autonomous AI coding agents.` |
| `title` | `You are naming a coding session so the user can pick it out of a long list of sessions.` |
| `summary` | `Write a short summary label describing what these tool calls accomplished.` |
| `other` | Declared `auxiliary` by the header, with an opening that is none of the above |

Neither `max_tokens` nor the number of messages is looked at. Claude Code sends the header when
`CLAUDE_CODE_GATEWAY_HINT_HEADERS=1`, which [Connect](../integrations/clients/claude-code.md) sets.

What changes for such a request:

- every usage record it produces carries `auxiliary`, so Usage, the API, the CLI and MCP can show it or leave it out;
- no deciding model receives its text. The `llm` policy, the `decision` policy and the `decision-model` ranking get a
  short description instead (kind, estimated input tokens, `max_tokens`), in orchestrators too;
- `semantic-intent` and the model policies of the [call configuration](./call-configuration.md) abstain, and the trace
  says why;
- deterministic policies (cost, context, capability and so on) read the real request, as before.

Nothing else about the choice of the model changes, and there is nothing to enable. With the rule below, though, the router itself can decide who serves them.

### Serving accessory requests with a model of your choice {#accessory-requests-rule}

A router of kind `router` can serve accessory requests without any model deciding which one: the router setting
`auxiliaryRequests` (off when absent; see the [routers API](../api/management.md)) says who serves, `client-model`
(the model the client asked for) or `models` (dedicated chat models, in order, which need not be targets of the router).
In the dashboard it is the switch **Accessory requests without AI routing** of the router's **General** tab.
A request of work (with tools, or declared `main`, `subagent`, ...) is never touched. An orchestrator applies the rule of
the candidate router that routes the request; a passthrough router does not offer it.

**Order.** The preferred models are, with `models`, the dedicated ones in order and then the model the client named
(found among the targets by its name, with or without the connection, as for [`model-preference`](#model-preference)); with
`client-model`, only that model. The preferred models go through the same filters as the targets: the price ceiling
of [`inhibitCostlierModels`](#no-promotion-beyond-the-requested-model), [privacy requirements](./privacy.md), resilience and
limits. The first valid one that does not have an open circuit is served, without scoring. The reserves, in order: the other
valid preferred models, the other targets in the order of the router, then the models with an open circuit. An upstream error
(5xx, 429, timeout, unreachable provider) goes to the next, as for any request. No model of routing is called, ever.

**No preferred model is valid** (the requested model is not on the router, or every dedicated model is out): only the policies
that answer from local data order the targets (cost, context, capability, health and so on; not `llm`, `decision` nor
`semantic-intent`), with the positional weights of that list, and the default ranking even when the profile ranks with a
decision model. With no such policy the targets stay in the order of the router. The rule wins over `model-preference`
with `required`: there is no `model_not_available` for an accessory request.

**Trace.** `router:auxiliary` (`kind`, `mode`, `preferred`, `first` (the model tried first) or `reason` `no_match` / `not_valid`, `notValid`: why each model was
left out: `unavailable`, `not_chat`, `costlier`, `privacy`, `resilience`, `limit`) and `router:result` with `note: auxiliary_request`, `auxiliary`, `mode`
and `served`: `dedicated`, `client`, or `router` when the policies of the router ordered the targets.

**What does not apply** to these requests: [call configuration](./call-configuration.md) (no decision, no call),
routing memory, the tool-loop pin and memory, the [conversation cache](#inertia) affinity, the compactor, the optimizers and the
response rewrite (they would change what the client expects back). They keep the guardrails, PII, privacy (the dedicated models
are destinations of the router, role `auxiliary-requests`, and each attempt is checked again), limits, budgets, timeouts and
the fallback of the router.

---
## No promotion beyond the requested model

A Router of kind `router` can inhibit costlier models (`inhibitCostlierModels: true`, off by default; `routerly router edit <router> --inhibit-costlier-models`, or **Inhibit serving a costlier model** under the router's Advanced settings in the dashboard). The model the client asks for is then a price ceiling: the router may answer with that model or with one that costs the same or less, never with a costlier one. Without the switch nothing is capped.

**Price compared.** The average of the input and output price per million tokens of the time-of-day window active when the request starts (else the base price). Pricing tiers are not applied. `0` is a free model.

**Which name sets the ceiling.** The requested name is looked up among the models of the Router, switched-off ones included, by the first of these that finds any:

1. the exact model id (`anthropic/claude-sonnet-4-5`);
2. a name the provider knows, without the prefix (`claude-sonnet-4-5`, as Claude Code sends it);
3. an alias and a dated snapshot of it (`claude-sonnet-4-5` and `claude-sonnet-4-5-20250929`).

If the name designates several models (several connections of one model), the ceiling is the highest of their prices. No ceiling applies when the client asks for `routerly/ada`, sends no model, or names something that is not a model of the Router.

**What happens to the others.** Candidates with a known, strictly higher price are removed before policies, ranking and fallback, so no policy, reserve or recovery step can bring them back. A candidate without a price cannot be compared: it stays, and the trace says so. A requested model without a price sets no ceiling.

**When the requested model cannot serve** (over a limit, in cooldown, refused by privacy requirements, switched off), only equal or cheaper models can answer. When none is left the request fails with the usual error of that cause (`429` for limits, `503` when no model is available, the privacy refusal); the message of the first two says that only models costing no more than the requested one were considered. It is never promoted silently. A model remembered by [`keepModelInToolLoop`](#same-model-during-tool-use-keepmodelintoolloop) that costs more than the requested one is not reused.

**Trace.** `router:promotion-guard` carries `requested`, `matched` (the models of the Router the name designates), `ceiling` (USD per 1M tokens, `null` when unknown), `excluded` (`model`, `price`) and `priceUnknown`. It is written when a model was left out, a candidate could not be compared or the ceiling is unknown. It shows in the call detail and the Playground as **No promotion**, in [`route_preview`](./mcp.md), and with `routerly report promotion-guard <usage-id>`.

**Orchestrators and passthrough routers.** Under an [Orchestrator](#orchestrator) each candidate Router applies its own setting to its own models; a candidate left with nothing within the ceiling fails like any candidate and the next one is tried; a candidate that does not have the requested model sets no ceiling. A [Passthrough](#passthrough) Router is not affected: it forwards the model the client names and chooses nothing.

**Upgrade.** No router is capped until the switch is set. Routers saved by a 0.6.2 development build with `allowCacheRewrites` / `allowCostlierModels` lose those fields at the next start (`routers.json` is backed up and the log names them) and inhibit nothing.

## Orchestrators and passthrough routers

Two other Router kinds sit alongside the policy-driven `router` kind covered
above. Both are created the same way (`routerly router create --kind ...` or
the dashboard's Routers page); see [Concepts: Architecture](./architecture.md#router-orchestrator-passthrough)
for the full request-lifecycle detail.

### Orchestrator

An `orchestrator`-kind Router targets **other Routers**, not models. Instead
of a model list and policies, it carries a priority-ordered list of candidate
Routers (`--candidate <routerId>`, repeatable — order of repetition sets
priority, first = highest), with optional per-candidate usage limits. A
request to an Orchestrator is scored across its candidates and ties break by
list position, then forwarded to the picked Router, which then applies its
own routing (or is itself a Passthrough or another Orchestrator).
The management API only ever returns a candidate's resolved name and its
position in the list, never its internal model list or policies — an
Orchestrator's candidates are opaque to the client the same way a
`router`-kind Router's provider configuration is.

An Orchestrator can also carry its own routing policies, scored against its
candidate routers rather than models. Only the policies whose scoring is
Router-attribute-based, not model-attribute-based, are supported:
[`health`](#health), [`rate-limit`](#rate-limit), [`fairness`](#fairness),
[`performance`](#performance), and [`budget-remaining`](#budget-remaining).
The others (`cheapest`, `context`, `capability`, `llm`, `semantic-intent`,
`model-preference`, `decision`) pick among a Router's own models, which an
Orchestrator has none of.

An Orchestrator has its own `rankingAlgorithm` (same values as above; with `decision-model` it also has
`rankingDecision`) that orders its candidate routers from the per-candidate scores. It is
always the Orchestrator's own value. A routing profile cannot be assigned to an
Orchestrator: the API answers `422 routing_profile_unsupported`, and a router
turned into an Orchestrator loses its binding. Its policies and ranking algorithm
are edited on its [Routing tab](../dashboard/routers.md#routing-tab) or with
`routerly router routing`. Each request emits an `orchestrator:recap` trace entry with
the final candidate order.

### Passthrough

A `passthrough`-kind Router does not select a model at all. It is reached at
`/passthrough/<slug>/*`, where `slug` is derived automatically from the
Router's name at creation (disambiguated with a numeric suffix if another
Passthrough router already slugs to the same value) — there is no `--slug`
flag or manual path field; the slug never changes afterward, even if the
Router is renamed. Because a Passthrough is reached by slug and never by
name, its name only needs to be unique among other Passthroughs — it can
share a name with an existing Router or Orchestrator. Router and Orchestrator
names remain unique among themselves. Its `models` list always carries a
fixed pass-through entry, and two things do not apply to a request that
resolves to it, unlike every other Router kind:

- **No Routerly authentication.** The path carries no router token; the
  client's own `Authorization`/`x-api-key` header is forwarded unchanged to
  the real `api.openai.com` or `api.anthropic.com`.
- **No budgets or usage limits.** Cost is unknown for traffic Routerly never
  priced, so budget and limit configuration do not apply to this entry.

Guardrails and PII policies configured on the Router still run regardless.

A Passthrough router's `models` list can also carry real target models
alongside the fixed pass-through entry. A request resolving to one of those
is scored, authenticated with a Routerly-issued token, and budgeted/metered
exactly like a `router`-kind Router's model — both exemptions above apply
only to the pass-through entry itself. Which of the two a request gets by
default depends on the pass-through entry's position in the list: see
[Concepts: Architecture](./architecture.md#passthrough-which-path-a-request-takes)
for the full ordering rule and the fallback's forwarded-credential caveat.

**Exceptions.** A Passthrough router can also list exception rules that send
requests for specific model names to one of its own real models, regardless of
the pass-through entry's position. They apply only to token-authenticated
requests, never to `/passthrough/<slug>/*`. See
[Concepts: Architecture](./architecture.md#passthrough-exceptions).

---

## Routing profiles

A **routing profile** bundles the policy layer described above with two
further settings into one reusable, named unit:

- a **selector**: how the final model is picked among the ranked candidates
- a **fallback strategy**: what happens when the picked model fails

A Router either keeps its own inline policies (configured on its
[Routing tab](../dashboard/routers.md#routing-tab)), or is assigned a shared
profile instead. Routing is one of three profile kinds, alongside optimizer
and security profiles; see [Dashboard: Profiles](../dashboard/profiles.md)
and [API: Profiles](../api/management.md#profiles) for how to manage and
assign them. A routing profile also carries the Router's
[ranking algorithm](#ranking-algorithm).

Routing profiles apply to routers and passthrough routers. An
[Orchestrator](#orchestrator) cannot take one: it orders candidate routers, not
models, so it only has its own policies and ranking algorithm.

### Built-in profiles

Routerly ships 4 built-in routing profiles, read-only and always available.
Each can be cloned into an editable, user-owned copy.

| Profile | Policies | Selector | Fallback | Optimizes for |
|---------|----------|----------|----------|----------------|
| **Auto** | health, performance, cheapest, capability | argmax | next-best | A general-purpose mix of speed, cost, and reliability |
| **Cheap** | cheapest, budget-remaining, health | argmax | next-best | Lowest cost per request |
| **Fast** | performance, health | argmax | retry-after-cooldown | Lowest response time |
| **Coding** | capability, model-preference, performance, health | argmax | next-best | Capable, developer-preferred models for code tasks |

Two earlier presets, `balanced` and `offline`, are no longer offered. Routers
still pointing at `balanced` are migrated to the byte-identical `auto`;
Routers on `offline` keep resolving it, but it cannot be picked or cloned any
more; it now uses `argmax` with the policies health, cheapest and fairness.

### Call configuration

A router or routing profile can also carry a [call configuration](./call-configuration.md): effort, max output tokens and verbosity chosen by request complexity. It does not change which model is picked, only how it is called. On a request with tools, a model that takes no effort with tools (OpenAI `gpt-5.5` and later) does not get the effort: the preview and the usage record show the skip reason `tools_unsupported`.

### Privacy requirements

A router or routing profile can restrict the candidates to destinations that declare zero retention, no training use and/or an allowed region. Ineligible models are removed before the policies score anything, and checked again on every attempt. See [Concepts: Privacy](./privacy.md).

### Selectors

A selector receives only the scores the policies computed and picks one model
among the candidates that remain. It never reads cost, latency, history or
counters. Whatever must influence the choice is expressed by a
[policy](#available-policies), not by the selector.

| Selector | Behaviour |
|----------|-----------|
| `argmax` | Picks the highest-scored candidate. Ties within a small tolerance are broken by weighted-random among the tied group. This is the default. |
| `weighted-random` | Picks one candidate at random, with probability proportional to its score. |

You set the selector on a routing profile: in the
[profile form](../dashboard/profiles.md#routing-configuration), with
`routerly profiles create|update --selector`
([CLI](../cli/commands.md#routerly-profiles-create)), or with the `selector`
field of the [API](../api/management.md#profiles).

#### Removed selectors

`cheapest`, `lowest-latency` and `round-robin` no longer exist. Each one
applied a criterion that a policy already expresses, so a profile that used one
is now `argmax` plus the matching policy:

| Removed selector | Replacement |
|------------------|-------------|
| `cheapest` | `argmax` with the `cheapest` policy |
| `lowest-latency` | `argmax` with the `performance` policy |
| `round-robin` | `argmax` with the `fairness` policy |

At startup Routerly migrates your profiles: the selector becomes `argmax` and the
equivalent policy is appended, or enabled if it was already in the profile but
disabled, so the profile keeps its criterion. Before rewriting, the original
`profiles.json` and `routers.json` are copied to `<file>.pre-migrate.bak` (the first
copy is kept, never overwritten). The API rejects the removed values
with a `400`.

`fairness` is not a rotation. It scores each model by the share of successful
calls it served in the last 60 minutes, so it spreads traffic by real usage and
does not cycle through the candidates in a fixed order. If other enabled
policies such as `cheapest` still favour one model, `argmax` keeps favouring it
at equal usage.

### Fallback strategies

A routing profile's fallback strategy decides what the proxy does when the
chosen model fails before answering (network error, timeout, 5xx, 429):

| Strategy | Behaviour |
|----------|-----------|
| `next-best` | Default. Try the next-highest-ranked remaining candidate. |
| `retry-after-cooldown` | Wait 2 seconds and retry the same model, at most 2 retries per request in total, then move on to the next candidate. A model demoted as unhealthy (by the health policy or by an open circuit breaker) or put on cooldown (for example after a 429) is not retried: the proxy moves on at once. |
| `abort` | Stop at the first failure and return the provider error. No other model is tried. |

Notes:

- A deterministic client error (400, 401, 403, 404, 422) is never retried, whatever the strategy: the request itself is wrong.
- Streaming requests fail over only before the first chunk is sent; once bytes reached the client nothing is retried.
- Each decision is recorded in the usage trace as a `router:fallback` entry (strategy, action, model, reason, `skipped` and `pause` when a model was passed over because its connection is paused, for example after an account-level 429, and `quotaModel` when the next candidate in line is looked up: true for a [quota model](#quota-models-last-quotalastresort)). It never contains request content or credentials, and no header or payload on the wire changes. The decisions are shown on the page of a call in [Usage](../dashboard/usage.md#calls) and by `routerly report timeline <id>`; a request answered by a quota model the fallback moved to is marked **Quota fallback** in the list (`quotaFallback` in the [timeline API](../api/management.md#timeline)).
- `abort` trades availability for predictability: use it only when answering from a different model is not acceptable.
- The built-in **Fast** profile uses `retry-after-cooldown` and the others use `next-best`; these now behave as declared. The strategy is editable from the dashboard and the CLI (`--fallback-strategy`) on user profiles.

### Model changes and the prompt cache (ROUT-1108)

Providers cache the prefix of a conversation for a while (Anthropic: 5 minutes, or 1 hour when the request declares `cache_control` with `ttl: "1h"`). A conversation that moves to another model pays for that prefix again on the new model. Routerly recognises the conversation and remembers, for each model it used, the cached context reported by the answer's own counters and when that model last served the conversation. When the next call of the same conversation goes to a different model within the lifetime of that cache, its usage record carries `cacheSwitch`: the previous model, the context it had cached, the tokens written again (the input the call did not read from cache, capped at that context) and their cost on the new model: its cache-write price when the provider reports a cache write (the input price when the model has none), otherwise its input price. The record alone changes nothing in the routing: it says what the change cost. To act on it, enable the [`inertia`](#inertia) policy, which reads the same memory.

A conversation is identified by the `x-routerly-conversation-id` header when the client sends it, and otherwise by the sequence of its user inputs (read as the client sent it, before optimizers, PII and guardrails rewrite it; reminders and cache markers are ignored, as for the tool loop). A tool round belongs to the turn it continues. A call is not flagged when the model is the same, the cache has expired, the conversation is another one, or the history was compacted (a compacted call also forgets the conversation). For routers and profiles without `inertia` the memory lives in the service process: a restart forgets it, so the first call after a restart is not flagged. Conversations routed through `inertia` are also kept in `data/conversation-cache.json` and survive a restart. Counts with no token count from the provider, or with no price, are shown as `n/a`, never as zero. Every lane feeds the memory, the verbatim Anthropic forwards (API key and OAuth) and the OpenAI OAuth lane included. The OpenAI OAuth lane reports no cached input tokens: a conversation that leaves it is not flagged, one that moves to it is.

The Usage page shows the calls of this kind with a **Model change** mark, a filter and a card with the tokens rewritten; `routerly report usage --cache-switch` and `GET /api/usage?cacheSwitch=true` give the same figures.

**Measuring the effect of `inertia`.** Compare the same kind of work over the same hours with the policy off and on. The figure to read is the input not served from the cache, per call: `inputTokens - cachedInputTokens` (the tokens written to the cache plus the uncached ones; the API's `uncachedInputTokens` leaves the writes out), with the number of model changes and their `rewrittenTokens`. Every record of `GET /api/usage` and `routerly report calls --json` carries these counters, and `summary.cacheSwitch` sums the changes. With `mode: "always"` a conversation shows no model change except where a limit, an error or an exclusion released the hold (`cacheSwitch.pinReleased`). The [cache bench](../contributing/cache-bench.md) runs the same task with and without the policy on a test instance (`--inertia-policy inertia`).

### Same model during tool use (`keepModelInToolLoop`)

Keep the same model for every tool step of a task, on all protocols (Chat Completions, Messages, Responses). Off by default: every step is routed again.

When a model uses a tool (for example a web search) the client runs the tool and sends the result back as a new request, so one task can take several tool steps. Routed one by one, a `llm` policy calls the routing model again and a different model may answer inside the same task, losing the prompt cache of the previous one. With `keepModelInToolLoop` on, a request that carries a tool result is served by the model that answered the previous step, with no scoring and no routing-model call; the other models stay as fallback. Router kind only (not orchestrator or passthrough). Known limitation: a router that is called as a candidate of an orchestrator does not keep the model yet, so each of its tool steps is routed again (`released`, `no_memory`).

**How a step is recognised.** Chat Completions sends the result as a `tool` message, Messages as a `tool_result` block, Responses as a `function_call_output` (converted to chat before routing). A task starts at the last user message that carries new input; tool results and `<system-reminder>` blocks do not start a task, and text that arrives next to a tool result (or after it, before the assistant answers) stays in the same task. Cache markers or reminders that change between steps do not change the task either, and a content sent once as a single text block and later as a plain string (Claude Code does this when its cache marker moves) is the same content, so no conversation id is needed.

**What is remembered.** The model that actually answered the step: a candidate that failed is never remembered, so when the kept model fails and a fallback answers, the following steps keep the fallback. A kept step reuses the call decision of the task's first step and asks no policy again. The memory is in `data/tool-loop.json`, so a restart does not lose it; each entry expires one hour after its last use. If the remembered model is gone, excluded by privacy, resilience, limits or the price ceiling, its connection breaker is open, or nothing was remembered, normal routing applies.

**Trace.** The call detail, the live call and the Playground say in a sentence what happened on the step, with the **Task fingerprint**: 12 hexadecimal digits that are the same on every step of one task. It holds no conversation text and no router or token id.

| Event | `details` | Meaning |
|---|---|---|
| `router:result` | `note: tool_loop_model_kept`, `task` | The step stayed on the first model of `final` |
| `router:tool-loop` | `note: released`, `reason: no_memory`, `task` | No model remembered for the task: routed again |
| `router:tool-loop` | `note: released`, `reason: not_eligible`, `model`, `task` | The remembered model cannot serve (removed, excluded by privacy, resilience, limits or the [price ceiling](#no-promotion-beyond-the-requested-model), or its connection breaker is open): routed again |
| `router:tool-loop` | `note: released`, `reason: no_anchor` | The user message that opens the task is missing, so nothing is remembered and there is no `task` |
| `router:tool-loop` | `note: fallback`, `pinned`, `served`, `task` | The kept model failed, `served` answered and keeps the task |
| `router:tool-loop` | `note: pinned_failed`, `pinned`, `reason: error` or `budget`, `task` | The kept model failed and no other model answered |

Traces recorded before the fingerprint existed have no `task`.

The MCP tool `route_preview` reads this memory to show a kept model but never extends it or writes the file. The same memory also holds the effort of a task when the call settings have [fixed effort per task](./call-configuration.md#fixed-effort-per-task) on.

**Where to set and read it.**

| Surface | Set | Read |
|---|---|---|
| Dashboard | Router **General** tab, **Same model during tool use** (`router:write`) | Same tab (`router:read`); call detail (`report:read`) |
| API | `PUT /api/routers/:id`, field `keepModelInToolLoop` (`router:write`) | `GET /api/routers`, always `true` or `false` (`router:read`); `GET /api/usage/:id` for the trace (`report:read`) |
| CLI | `routerly router edit <router> --keep-model-in-tool-loop` | `routerly router show <router>`; `routerly report tool-loop <usage-id>` |
| MCP | Not available: the tools below only read | `get_router` and `list_routers` (`router:read`) |

Of the built-in roles, admin and operator hold `router:write`; admin, operator and viewer hold `router:read` and `report:read`.

### Quota models last (`quotaLastResort`)

A **quota model** is a model that draws on a plan or subscription rather than on pay-per-use: a connection of a subscription provider (`anthropic-oauth`, `openai-oauth`, `github-copilot`), a connection marked as quota-based, or a connection with a declared quota window that is not rolling. Calling it can exhaust a quota the whole account shares, so a router can keep such models as the last resort: set `quotaLastResort` on the router, in the General tab, with `routerly router edit <router> --quota-last-resort` or the MCP tool `set_router_quota_last_resort`. New routers are created with it on; a router saved before the setting exists stays off until someone turns it on.

With it on, the quota models go after the other candidates, the same way as demoted models: they are never removed, so when only quota models are left they are served. A model the request names explicitly (its id as `model`) is not moved. Among the quota models, those that [`quota-throttle`](#quota-throttle) does not admit go after the others when another quota connection can take over. Every demotion is traced as `router:quota-model` (the model, its connection and the reason: `subscription`, `flag` or `declared-window`) and the demotion appears in `router:demotes` with reason `quota-last-resort`.

Whenever the **chosen** model is a quota model, with the setting on or off, the trace also has `router:quota-selected` (`model`, `connection`, `reason` as above, and `cause`):

| `cause` | The quota model is first because |
|---|---|
| `requested` | The request names it |
| `tool-loop` | It is [kept for the tool steps](#same-model-during-tool-use-keepmodelintoolloop) of the task |
| `only-candidate` | No other model can serve the request (limits, privacy, resilience or the router's list) |
| `no-alternative` | The setting is on, and no other available model ranks ahead of it |
| `ranked` | The setting is off, and the router ranked it first |

The call detail and the Playground draw it as **Quota model chosen**, `routerly report timeline <id>` prints it and the MCP tool `route_preview` returns it in its trace. Reading a call trace needs `report:read`; the preview needs `router:read`. A quota model reached later by a fallback is marked on the [fallback](#fallback-strategies) itself.

A connection can state the fact itself with `quotaBased` (`routerly connections edit <name> --quota-based | --no-quota-based | --clear-quota-based`, or the **Quota-based models** choice in the connection form): `true` makes its models quota models, `false` makes them pay-per-use even on a subscription provider. Absent means decided by the provider and the declared windows.

This setting and `quota-reserve` (`quotaPriority`) are different levers: `quota-reserve` and `quota-first` change the score of quota models when the quota is low, while `quotaLastResort` moves them after the others regardless of the score. Use `quotaLastResort` to keep a subscription out of the first choice; use `quota-reserve` to save its last share for the important routers. A third one, the connection's [equivalent price](#quota-cost), tells `cheapest` how expensive its quota models are compared with the others.

### Consumption on quota models {#quota-consumption}

Quota models have no price per call, so what they cost is tokens. Routerly adds up the input, cache and output tokens served by quota models **per router, router token and UTC hour**, from the same usage records and with the same sums as the usage report. Read it in the dashboard (**Usage**, section **Quota model consumption**, which follows the page's window, router and token filters), with [`GET /api/usage/quota-consumption`](../api/management.md#quota-consumption), [`routerly report quota-consumption`](../cli/commands.md#routerly-report-quota-consumption) or the MCP tool [`get_quota_consumption`](./mcp.md#read-tools). All of them need `report:read`.

Two things decide what is counted:

- A record does not keep its connection: it is classified **when it is read**, from its model to the model's connection. Changing **Quota-based models** on a connection therefore reclassifies its history. Calls whose model or connection has since been deleted cannot be classified: they are reported as `unclassifiedCalls`, never counted as zero.
- Traffic a passthrough router forwards with the client's own credentials uses no configured connection and is not part of the figures.
- A call that failed or timed out after reaching the provider, with no token counts in its record, may still have drawn on the quota: it is counted among the calls **without a token count** (`unknownTokenCalls`), never as zero tokens. A call refused before reaching the provider (`blocked`, `budget_exceeded`) is a true zero.

**Hourly alert.** A router of kind `router` can warn when it consumes too much in one hour: `quotaConsumptionAlert` (`tokensPerHour`, `enabled`). It is off until someone enables it, and it never blocks or reorders a request. Set it in the dashboard (router, **General**, **Advanced settings**, **Quota token alert**), with `routerly router edit <router> --quota-alert --quota-alert-tokens 200000`, `PUT /api/routers/:id` or the MCP tool `set_router_quota_consumption_alert`; all writes need `router:write`, and without it the dashboard shows the alert read-only.

The consumption compared with the threshold is **input plus output tokens** (cache reads and writes are part of the input). Every minute Routerly judges the current hour, and during the first five minutes of an hour also the one that just ended, so a notification arrives up to about a minute after the threshold is passed.

| State | Meaning |
|---|---|
| `off` | The alert is disabled |
| `high` | The hour is strictly over the threshold: [`budget.quota_consumption_high`](./notifications.md#notification-events) is raised, **once per router and hour**, a restart of the service included |
| `unknown` | The hour is not over the threshold on what was measured, but it has calls with no token counts or calls that cannot be classified, or the records cannot be read. Nothing is notified |
| `ok` | The hour is at or under the threshold and every call was measured |

The last hour notified for each router is kept in [`data/quota-alert-state.json`](../reference/config-files.md#data-quota-alert-state).

### Consumption alerts {#consumption-alerts}

A router of kind `router` can warn when its traffic of the **last 60 minutes** goes over a threshold: `usageAlerts`, with two alerts that work on their own. Both are off until someone saves them on, and they never block or reorder a request.

| Alert | What is compared with the threshold | Notification |
|---|---|---|
| `quotaRate` (`maxTokensPerHour`) | Weighted [quota tokens](../reference/quota-sources.md#quota-tokens) of the router's calls on quota models in the last 60 minutes | [`budget.quota_rate_exceeded`](./notifications.md) |
| `cacheWrites` (`maxTokensPerMessage`) | Cache write tokens per client request in the last 60 minutes, judged only once at least 5 requests reported cache writes (the first request of a session writes the whole context) | [`budget.cache_writes_exceeded`](./notifications.md) |

Every minute Routerly judges each alert that is on: one notification when the value goes over the threshold, the next only after it was measured under it again. A minute where the value cannot be measured changes nothing. Turning an alert off keeps its threshold. The alerts already raised and still over are kept in [`data/usage-alert-state.json`](../reference/config-files.md#data-usage-alert-state), so a restart does not raise them again.

Set them with `routerly router edit <router> --alert-quota-tokens-per-hour 200000 --alert-cache-writes-per-message 30000` (`off` turns one off), `PUT /api/routers/:id` with `usageAlerts`, or the MCP tool `set_usage_alerts`; all writes need `router:write` (admin, operator). Read the state, the same the minute check uses, in `cacheQuota.usageAlerts` of `GET /api/usage?cacheQuota=1`, in `routerly report usage` and in the MCP tool `get_usage_summary`, all with `report:read`.

**Difference with the hourly alert.** The [hourly alert](#quota-consumption) `quotaConsumptionAlert` counts raw input plus output tokens on quota models in the **current UTC hour**, and starts again at every hour. `quotaRate` counts **weighted** quota tokens (cache reads and writes at their weight) over a **sliding** 60 minutes, so a burst across two UTC hours is seen whole. Both can be on together; neither replaces the other.

### Moderation fallback

Some providers refuse a request for content-policy reasons, and different providers have different policies. A router can switch to another model when this happens, so the client gets an answer instead of a refusal. This is a **per-router setting, off by default**, separate from the technical fallback above: a refusal is a verdict on the request, not an outage of the provider.

**What counts as a refusal.** Only refusals the provider signals in a structured way:

- an error response from the policy filter: Azure OpenAI `content_filter`, Gemini `safety`/`blockReason`, Mistral «Content blocked by guardrail», OpenRouter moderation errors, and a `400`/`403` whose code says the content was blocked;
- a normal `200` answer carrying a refusal marker: Anthropic `stop_reason: refusal`, OpenAI `finish_reason: content_filter` or `message.refusal`, Gemini through its OpenAI-compatible endpoint (`content_filter`), Bedrock guardrail stops.

A refusal written only in words inside the answer text («I can't help with that») is **not** detected: there is no reliable marker and guessing would move legitimate answers to another model.

**What happens.**

| Setting | Behaviour |
|---|---|
| Off (default) | The client receives the provider's original refusal in the provider's format. No other model is tried. |
| On | The router tries the next candidate on a **different provider**, at most **two substitutes** per request, and never a model that refused in this router in the last 10 minutes. The client receives the substitute's answer with no visible difference. If no substitute answers, the client receives the **first** refusal. |

In both cases a refusal does not count against the model's health: it is not a fault of the provider, so the model is not put on cooldown, the [`health`](#health) policy does not exclude it, the health report does not count it as an error, and every router keeps using the model. The usage record of the refused attempt keeps `outcome: error` and carries `moderationRefusal: true`.

**Streaming.** The switch happens only while nothing has reached the client. Routerly reads the stream up to its first content (text, tool call or reasoning): a refusal that arrives before it triggers the switch; a refusal after content has been sent is returned as is, because the client has already received part of the answer.

**Limits and privacy.**

- The refused prompt **is sent to the substitute model**. Enable the setting only if that is acceptable for your data; the substitute is always one of the models already in the router, so it is already authorised for it.
- Guardrails, PII handling and budgets apply again on the substitute, exactly as for any other candidate.
- Orchestrators delegate to their candidate routers (each uses its own setting): with the setting off on the candidate that refused, its refusal is the answer and the orchestrator does not try its next candidate; with it on, the next candidate can answer once the refusing router has no substitute left. A passthrough router has a single upstream, so the setting does not apply.
- The memory of recent refusals lives in the service process and is lost on restart.

**Where it shows.** Each switch is recorded in the request trace as `router:moderation_fallback` (original model, substitute, reason) and in the [audit log](../dashboard/settings.md) as `proxy:moderation_fallback`. The cost of the request is attributed to the model that answered; the refused attempt of a stream is read to the end so its usage is still counted.

**Configure.** Dashboard: router › **General** › Advanced settings › *Switch model on moderation refusal*. CLI: `routerly router edit <router> --moderation-fallback` (`--no-moderation-fallback` to turn it off). API: `moderationFallback` on `PUT /api/routers/:id` ([reference](../api/management.md)).

---

## Configuring routing

To keep routing inside one provider, attach only that provider's models: see [Route automatically within one provider](../guides/single-provider-routing.md).

### Dashboard (recommended)

1. Open the Router → **Routing** tab
2. Drag a policy from the left panel into the active list
3. Configure the policy's parameters in the settings panel on the right
4. Reorder with the drag handle or the up/down buttons of each row — policies run from top to bottom, and those at the top have higher priority
5. Add target models below the policies

### CLI

```bash
# Add a target model to a Router, with a hint for the routing model
routerly router model add "My App" gpt-5-mini --prompt "Short factual answers"

# List the target models of a Router
routerly router model list "My App"

# Remove a model
routerly router model remove "My App" gpt-5-mini
```

Budgets are not set here: they live on the model (`routerly model edit <id> --limits-json`) or on a Router token. See [Budgets and Limits](./budgets-and-limits.md).

---

## Example: Cost-first with health failover

This configuration tries the cheapest available healthy model:

```
Policies (weight = position from the top, highest first):
  1. health     — remove unhealthy models
  2. cheapest   — prefer lowest cost

Models (order gives no preference):
  1. gpt-5-nano
  2. gpt-5-mini
  3. gpt-5
```

If `gpt-5-nano` is unhealthy, `health` removes it from candidates, and `cheapest` picks `gpt-5-mini`.

---

## Example: Capability routing

Route vision requests to a capable model while serving text-only requests with a cheaper model:

```
Policies:
  1. capability  — requires: vision (if the request includes an image)

Models:
  1. gpt-4.1          (has vision)
  2. gpt-5-nano       (no vision)
```

Text-only requests → both are candidates → both score the same, so the pick between them is random (add a `model-preference` policy to always get `gpt-4.1`). Vision requests → `gpt-5-nano` is filtered out → `gpt-4.1` is used. If no vision model is available, Routerly returns `503`.
