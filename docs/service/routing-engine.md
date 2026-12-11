---
title: Routing Engine
sidebar_position: 3
---

# Routing engine

The routing engine is the component responsible for selecting which model receives each request. It runs a configurable stack of **policies** that each score or filter the candidate model set. The highest-scoring model that passes all filters wins.

---

## Request selection lifecycle

For each incoming request the engine performs the following steps:

1. **Load candidates** — Read the router's model list. Each candidate carries its `ModelConfig` (id, provider, cost, context window, capabilities, limits) plus any per-model routing guidance (`prompt`) configured on the router.

2. **Pre-filter: budget limits** — Any model that has already exceeded one of its configured spending or token limits is excluded before the policies run. This is a hard pre-check so exhausted models never consume policy computation.

3. **Run policies in parallel** — All enabled policies run at the same time, not one after another. Each policy receives the full candidate set and returns:
   - A **score** for each model (`0.0` – `1.0`)
   - Optionally an **excludes** set (hard filters: excluded models are dropped from the candidate set entirely)
   - Optionally a **demotes** set (the models go after every other candidate in the final order, never removed; excludes win over demotes)

4. **Policy weights** — Each policy gets a weight from its position in the router's *policy* list (the position of a model in the model list has no effect):
   ```
   weight = totalPolicies - policyIndex
   ```
   With 3 enabled policies: position 0 → weight 3, position 1 → weight 2, position 2 → weight 1. The position sets only the weight; it does not set the execution order.

5. **Aggregate scores** — The final score of a model is the weighted mean of the policy scores. A policy that gives every model the same score (difference below `0.0001`) has no signal: it abstains and does not enter the mean.

6. **Select winner** — The model with the highest final score among non-excluded candidates is chosen. Models whose scores differ by less than `0.0001` are tied and the winner is picked at random, weighted by score. If every policy abstains the pick is uniformly random. To get a deterministic primary model, enable a policy that discriminates (`model-preference`, `cheapest`, `performance`). See [Concepts: Routing](../concepts/routing.md#policy-weights-abstention-and-ties).

7. **Fallback** — If the winning model returns a provider error or timeout, the engine applies the routing profile's [fallback strategy](#fallback-strategies): by default (`next-best`) it retries with the next-highest scoring candidate. This continues until a model succeeds or the candidate set is exhausted (→ `503`).

### The `model` field in the request body

On a router token the `model` field of the request body is **not** a selector: the engine ignores it and picks a candidate from the router's own model list, on every lane (`/v1/chat/completions`, `/v1/messages`, `/v1/responses`). A `model` that is unknown or not among the router's members therefore never produces a `404 model_not_found`; the request is served by the selected member. This keeps drop-in compatibility with clients that send a fixed model name (Cursor, Claude Code, SDK defaults). To force one model, use a `pinned` policy. Requests with an invalid or missing router token are still refused with `401`.

### Optimizers and context window fit

Prompt/context optimizers (see [Concepts: Optimizers](../concepts/optimizers.md))
run earlier in request handling, in the `request.preprocess` pipeline phase,
before this lifecycle resolves a candidate model. `ctx.attempt`, which
carries the resolved model's `contextWindow`, is only populated once step 1
above has selected a candidate, i.e. after the optimizer pipeline has
already run.

`headroom` therefore sizes its budget on the context window of the model the
client asked for, not of the candidate that ends up serving the request.

Because the candidate is not chosen yet, [prompt cache
protection](../concepts/optimizers.md#prompt-cache) also looks at the requested
model and, for a virtual or unknown name, at every candidate: one with prompt
cache is enough. What went out is remembered in `response.postprocess`, once the
provider accepted the request.

---

## Privacy filter

When the effective [privacy requirements](../concepts/privacy.md) are active, candidates that do not satisfy them are removed before resilience, limits and policies, and the trace records `router:privacy`. If none is left the request fails with `503` and the message `No destination of this router satisfies its privacy requirements.`; the passthrough raw-forward fallback is not used. Each attempt is checked again (`privacy:checked`), and internal calls (routing model, guardrail judge, embeddings) are checked before they are made (`privacy:blocked`).

## Resilience of the routing calls

Routerly's own calls that choose a model (the `llm` routing policy, the call configuration `llm` and `decision` policies, the `decision` routing policy and the ranking, and the embedding of `semantic-intent`) use the same resilience state as the completions (ROUT-1086):

- **Cooldown or lockout running** on the connection or the model: the model is not called. The next reserve is asked at once, and the trace records `resilience:blocked` with the model, the scope (`connection` or `model`) and the time it ends. When the pause was started by a provider limit, the entry also carries `details.limit` (`reason: provider-limit`, the rejected quota `window`, and the `origin` of its end: `provider`, `retry-after` or `backoff`), and so does the exclusion when the candidate filter removes the model (ROUT-1200). In the call configuration and the decision attempts, the attempt carries the code `cooldown`. If every model of the chain is blocked, the policy fails without any call, and the request is served by the other policies or by the defaults.
- **Breaker open** on the connection: the model goes last in its chain, and is called only when the models before it fail. One half-open probe may be granted, to the first model of the chain that is not blocked by time.
- Every model is checked again just before its attempt, so a 429 received by an earlier attempt of the same request counts.
- The budget of a call configuration policy is shared among the models that can be called.
- Outcomes are recorded like a completion's: a 429 or 529 cools the connection down (the `retry-after` of the provider is kept, and a longer running cooldown is never shortened), a 5xx or auth fault counts toward the breaker, a 400 is only a request problem. A timeout from our own deadline is not recorded: the provider did not fail. The end of a rate-limit pause follows the provider when it declares one (its quota reset, cut to 8 days at most); without provider data it starts at 30 s and doubles on every consecutive 429 up to 15 minutes.
- Routing calls are not the model's health: the `health` policy ignores them.

Nothing here is a new setting: the thresholds and durations are the resilience module's own (the same ones as for completions). The cooldowns in force are listed by `routerly resilience status`.

## Available policies

### `context`

**Type:** soft filter + scoring

Estimates the token count of the request and checks it against each model's `contextWindow`. Models that cannot fit the request are excluded (score `0.0`). Models in the "danger zone" (>80% of their window consumed) receive a linear penalty down to a minimum of `0.1`.

No configuration options.

**Use when:** your router mixes models with different context window sizes.

---

### `cheapest`

**Type:** scoring

Scores models by cost efficiency. The cheapest model gets `1.0`; others receive a proportional score (`minCost / theirCost`). Free models (e.g. Ollama) always get `1.0` and paid models are capped at `0.5` when free models coexist — ensuring a meaningful, visible gap between free and paid options.

No configuration options.

**Use when:** cost control is the primary goal.

---

### `health`

**Type:** scoring with circuit breaker

Evaluates the weighted error rate for each model in a recent time window using exponential decay (recent errors weigh more than old ones). A Bayesian prior (`pseudoCounts`) prevents over-penalising models with little data.

When the weighted error rate exceeds `circuitBreaker`, or the model is in the cooldown after `consecutiveErrors` errors, the model goes last (demoted, not excluded: it is used only if the other candidates fail). A model in cooldown scores `0.0`; a model only over the rate keeps its smoothed score, so among demoted models one that is recovering is tried before one still in cooldown.

| Config key | Default | Description |
|------------|---------|-------------|
| `windowMinutes` | `20` | Look-back window for usage records |
| `halfLifeMinutes` | `5` | Exponential decay half-life — smaller values weight recent errors more |
| `pseudoCounts` | `2` | Bayesian smoothing counts (prior successes) |
| `circuitBreaker` | `0.9` | Weighted error rate threshold that trips the circuit breaker |
| `consecutiveErrors` | `3` | After N consecutive `error`/`timeout` outcomes the model goes last (`0` disables) |
| `cooldownSeconds` | `120` | The model stays last for this long from the last error; then one probe request is let through, and a new failure restarts the cooldown |

Models with no recent records get score `1.0` (optimistic exploration).

Guardrail-blocked requests (`outcome: "blocked"`) are **excluded from the error rate calculation**. A block is a normal policy outcome — the model was not called and did not fail. Only actual model call outcomes (`error`, `timeout`) count against a model's health score.

**Use when:** you want automatic failover when a provider degrades.

---

### `performance`

**Type:** scoring

Scores models by their recent weighted average latency. The fastest model gets `1.0`; others get `minLatency / theirLatency`. Uses the same exponential decay window as `health`.

Only successful calls (`outcome !== 'error' && outcome !== 'timeout'`) contribute to the average. Models without enough samples (`minSamples`) get `1.0`.

| Config key | Default | Description |
|------------|---------|-------------|
| `windowMinutes` | `20` | Look-back window |
| `halfLifeMinutes` | `5` | Decay half-life (set to `0` for unweighted average) |
| `minSamples` | `1` | Minimum sample count to use the model's data |

**Use when:** response time matters more than cost.

---

### `llm`

**Type:** scoring (uses an LLM to score)

Sends the candidate list and the request to a small "routing LLM" and asks it to score each model's fit for the task. Scores are returned as JSON (`0.0`–`1.0`). The system prompt instructs the routing LLM to match task complexity to model capability (simple tasks → smaller models; complex tasks → stronger models).

Per-model `prompt` guidance (set on the router model entry) is included in the system prompt to give the routing LLM operator-defined hints (e.g. "prefer this model for code tasks").

| Config key | Default | Description |
|------------|---------|-------------|
| `modelId` | _(required)_ | ID of the model to use as the routing LLM |
| `additionalPrompt` | — | Extra instructions injected into the routing system prompt |

**Use when:** you want semantic, task-aware routing without hand-crafting rules.

:::caution Cost
The `llm` policy itself makes an LLM call, which incurs cost and adds latency to every proxied request. Use a small, fast model as the routing LLM.
:::

---

### `capability`

**Type:** hard filter

Inspects the request body and excludes models that explicitly declare they do not support a required capability. Capability mismatches result in score `0.0`.

Detected capabilities:

| Capability | Trigger |
|------------|---------|
| `vision` | Request contains a message with an `image_url` content part |
| `tools` | Request contains `tools` or `functions` (legacy declaration name: `functionCalling`) |
| `json` | `response_format.type === 'json_object'` |
| `streaming` | Request has `stream: true` |
| `audio` | Request contains a message with an `input_audio` content part |

Models that do not declare a capability (i.e. the field is absent) are assumed compatible — only an explicit `false` triggers exclusion.

No configuration options.

**Use when:** your router includes a mix of models with different capability sets.

---

### `rate-limit`

**Type:** scoring with optional hard threshold

Counts recent calls per model and penalises heavily-used ones to reduce the risk of hitting provider-side rate limits (HTTP 429). Uses proportional scoring: the least-used model gets `1.0`.

Only models that have a `calls` limit configured are scored by this policy; models without a `calls` limit always get `1.0`.

| Config key | Default | Description |
|------------|---------|-------------|
| `windowMinutes` | `1` | Look-back window |
| `maxCallsPerWindow` | — | Hard threshold — models over this are excluded |

An exclusion by `maxCallsPerWindow` ends on its own when enough calls leave the window: the policy returns that time (`excludedUntil`), so when it leaves no candidate the client gets `429` with `Retry-After` instead of a non-retriable `503` (ROUT-1001, see [Errors](../api/overview.md)).

**Use when:** you have multiple routers sharing a provider API key with a strict RPM limit.

---

### `fairness`

**Type:** scoring

Distributes traffic evenly across candidates by penalising models that have received a disproportionate share of recent successful calls. Score = `1 - (myShare / totalCalls)`. A model that monopolises all traffic scores `0.0`; a perfectly balanced distribution across N models gives each model `1 - 1/N`.

| Config key | Default | Description |
|------------|---------|-------------|
| `windowMinutes` | `60` | Look-back window for call counts |

**Use when:** you want round-robin-like load distribution across equivalent models.

---

### `budget-remaining`

**Type:** scoring

Scores models by how much budget headroom they have left across all configured limits (global thresholds, router budgets, token budgets). The score is the minimum headroom ratio across all active limits: `(limit - used) / limit`. A model with 80% budget remaining scores `0.8`; a fully exhausted model scores `0.0`.

Optional config `nearLimit` (used share 0-1) and `penalty` (0-1): a model whose used share is at or above `nearLimit` scores `headroom x (1 - penalty)`. Unset = plain headroom. The policy never excludes.

**Use when:** you want to spread spending across multiple models before any single one runs dry.

---

### `inertia`

**Type:** scoring, never excludes. Implementation: `routing/policies/inertia.ts` (`inertiaScores` is the pure formula, `inertiaPolicy` reads the state). Config contract in shared (`inertiaConfigIssues`, `INERTIA_DEFAULTS`, `INERTIA_RANGES`).

State: `routing/conversationCache.ts` (ROUT-1108), extended, no second store. `ConversationTurn.cached` lists every model that holds the conversation's context (tokens, timestamp); the turn read at ingress is attached to the request object (`attachConversationTurn`) and the policy gets it with `conversationTurnOf` (computed again when the request did not go through ingress, as in simulation). A conversation without an id moves to a new slot at every turn and carries its models with it. The policy marks the turn `persist` and sets its duration; the tracker settles it after the answered call and writes `data/conversation-cache.json` (`CONFIG_PATHS.conversationCache`, `writeFileAtomic`, writes coalesced: one at a time, a later change schedules one more). The file is read once on first use; entries past their duration are dropped, a damaged file is ignored. Only conversations seen by an `inertia` policy are written.

Scoring and the trace `detail` are described in [routing concepts](../concepts/routing.md#inertia).

### `quota-throttle`

**Type:** unscored (ROUT-1373, surfaces ROUT-1374). Implementation: `routing/policies/quota-throttle.ts` (policy), `quota-throttle-math.ts` (pure arithmetic) and `budget/quota-throttle-state.ts` (hysteresis). It never votes: every candidate is in `PolicyOutput.unscored` with a `reason` (`throttled`, `within_pace`, or why no judgement: `no_connection`, `no_data`, `read_error`, `stale`, `no_reset`, `no_limit`, `inconsistent`, `too_early`, `unknown_length`, `no_usable_window`) and, when judged, the numbers in `detail`; a model whose request is not admitted is in `demotes`. The trace entry is `policy:result:quota-throttle`, shown by the dashboard as its own box. Config contract: `quotaThrottleConfigIssues` in shared, reached through `policyConfigIssues(type, config)` by the API (routers and profiles), the CLI and the MCP tools. See [routing concepts](../concepts/routing.md#quota-throttle).

The router warning `quota_throttle_no_effect` (`routing/routing-warnings.ts`) is raised when the policy is on, `quotaLastResort` is on and the quota models among the targets are all on one connection: the throttle has no other quota model to move traffic to.

### `window-pacing`

**Type:** scoring. Implementation: `routing/policies/window-pacing.ts`, reads `getConnectionQuotaWindows` (ROUT-570, one read per connection per request). Config contract in shared (`windowPacingConfigIssues`, `WINDOW_PACING_DEFAULTS`).

Per window `w` of the candidate's connection, filtered by `kinds`: `D` = length (suffix of the key, else kind), `left = resetsAt - now`, `expected = 1 - left / D`, `used = min(1, used / limit)`. The window is skipped, with a reason, when `D` is unknown (`unknown_length`), `resetsAt` is missing (`no_reset`), `limit <= 0` (`no_limit`), `left <= 0` or `left > D` (`inconsistent`) or `expected < minElapsed` (`too_early`). `gap = expected - used`, multiplied by `nearResetBoost` when `gap > 0` and `left <= nearReset x D`. Window score `clamp(0.5 + gain x gap, 0, 1)`. Candidate score: minimum over valid windows (the first wins a tie).

A candidate without a valid window is not in `routing`: it goes in `PolicyOutput.unscored` with `no_connection`, `no_data`, `read_error` or `no_usable_window`, so it neither gains nor loses. `PolicyRoutingEntry.detail` (`window`, `kind`, `expected`, `used`, `quota_source`, `stale`, `config_invalid`) and `unscored` are copied by `router.ts` into the `policy:result:*` trace entry (live and final); `budget-remaining` reports `quota_source` and `stale` the same way. See [routing concepts](../concepts/routing.md#window-pacing).

### `quota-first`

**Type:** scoring (hard filter only when `onExhausted` is `exclude`)

Reads the connection's free window (`quota.freeWindow`) through the quota source chain. Remaining quota: `0.9 + 0.1 x remaining/limit`; exhausted: `baseScore` (default `0.5`) or, with `onExhausted: "last-resort"`, the engine `demotes` outcome (the model moves after all the others and stays servable; never `excludes`); no free window or no valid reading: `baseScore`. Trace fields: `quota_state` (`available | exhausted | unknown | none`), `quota_source`, `stale`, `remaining`, `limit`, `resetsAt`. See [Concepts: Routing](../concepts/routing.md#quota-first).

---

### `semantic-intent`

**Type:** hard filter (pool narrowing)

Classifies the incoming request by semantic intent using embedding-based similarity, then restricts the candidate pool to the models mapped to that intent. Policies that run after it (e.g. `cheapest`, `performance`) operate only within the narrowed pool.

#### How it works

1. The last user message is extracted from the request.
2. It is embedded using the configured embedding model/provider.
3. Each intent's **centroid** — the element-wise mean of its example phrase embeddings — is computed (and cached for 1 hour).
4. Cosine similarity is computed between the request vector and every intent centroid.
5. The result is classified as `confident`, `ambiguous`, or `unknown`:

| Status | Condition | Candidate pool |
|---|---|---|
| `confident` | `topScore ≥ absolute_threshold` and `margin ≥ ambiguity_threshold` | Intent's `candidate_models` only |
| `ambiguous` | `topScore ≥ absolute_threshold` but `margin < ambiguity_threshold` | Union of top-2 intents' `candidate_models` |
| `unknown` | `topScore < absolute_threshold` | All candidates (no filtering) |

**Credential resolution:** When `embedding_model` is set, the policy automatically looks up `apiKey` and `endpoint` from the service's `models.json` registry. This lets the dashboard save only the model ID without storing API keys in router config. If the embedding model is not found in the registry, the policy logs a warning and passes all candidates through.

If the embedding call itself fails (e.g. provider is unavailable), the policy degrades gracefully and passes all candidates through unchanged.

#### Configuration

| Config key | Default | Description |
|------------|---------|-------------|
| `embedding_provider` | _(required)_ | `openai` or `ollama`; at call time the dialect follows the registered embedding model's provider (for example `ollama/nomic-embed-text` uses Ollama `/api/embed`) |
| `embedding_model` | _(required)_ | Embedding model ID. The model must have `capabilities.embedding = true` in `models.json`. Credentials (`apiKey`, `endpoint`) are resolved from the model registry automatically. |
| `embedding_endpoint` | — | Custom base URL override (useful for self-hosted Ollama). If not provided, the endpoint is looked up from the model registry. |
| `embedding_api_key` | — | API key override. If not provided, the key is looked up from the model registry. |
| `absolute_threshold` | `0.60` | Minimum cosine similarity to recognise a match |
| `ambiguity_threshold` | `0.08` | Minimum margin between top-2 scores to resolve ambiguity |
| `intents` | _(required)_ | Map of intent name → `{ examples: string[], candidate_models: string[] }` |

#### Intent definition

```json
{
  "intents": {
    "billing": {
      "examples": [
        "I need an invoice",
        "Can I change my payment method?",
        "Refund request"
      ],
      "candidate_models": ["gpt-4.1-mini"]
    },
    "code_review": {
      "examples": [
        "Review this pull request",
        "Check my TypeScript code",
        "What's wrong with this function?"
      ],
      "candidate_models": ["claude-3-7-sonnet", "gpt-4.1"]
    }
  }
}
```

Intent names are normalised to `snake_case` (e.g. `"Customer Support"` → `customer_support`).

#### How it influences model selection

`semantic-intent` does not rank models. It only decides which models are allowed to compete.

- **What is compared:** only the **last user message** of the request (not the whole conversation, not the system prompt). An empty message means no classification and no filtering.
- **What it returns:** every model in the matched pool gets score `1.0`; every other candidate gets `0.0` and is added to the policy's `excludes` list.
- **Precedence:** the router applies `excludes` as a hard veto in the first phase, **before** the weighted score is computed. A model excluded by `semantic-intent` can never be chosen, whatever `cheapest`, `performance`, `llm` or `model-preference` would say. Those policies only pick a winner **inside** the allowed pool.
- **Demotes (ROUT-573):** a policy may also return `demotes`, and a router with `quotaLastResort` (ROUT-1059) demotes its quota models (reason `quota-last-resort`, see [Quota models last](../concepts/routing.md#quota-models-last-quotalastresort)), models that stay candidates but are ranked after all the others (the winner is chosen among the non-demoted ones, the demoted follow as fallbacks, in their own order). `excludes` win over `demotes`, and a policy that only demotes never reduces the pool, so it cannot cause `all_models_excluded_by_policies`; when every candidate is demoted the normal ranking applies, with one exception (ROUT-1349): the healthy models demoted by both `quota-last-resort` and `quota-throttle` are ranked after the other healthy demoted ones, and before the unhealthy ones (`health`, `resilience`), when a healthy quota model that the throttle admits exists on a connection with no throttled model. The others are then ranked by the router's algorithm and shown without `demoted`. Trace entry `router:demotes`, `demoted: true` in `router:result`. Used by `quota-reserve`.
- **No effect on ranking inside the pool:** all allowed models receive the same `1.0`, so the policy adds no preference between them (the router treats it as abstaining from the weighted average). The remaining policies decide.
- **When it steps aside (all candidates pass, no filtering):** the config is incomplete, the embedding model is not in the model registry or its connection is disabled, the embedding model is excluded by the router's privacy requirements, the embedding call fails, the request has no user text, the status is `unknown`, or none of the intent's `candidate_models` is a candidate of this router.
- **When the request fails:** if the pool removes every candidate you get `all_models_excluded_by_policies`. This can only happen when other policies exclude the remaining models, because a pool that matches nothing falls back to all candidates.

#### Worked example

Router with models `gpt-4.1-mini` and `claude-3-7-sonnet`, policies `semantic-intent` and `cheapest`:

```bash
routerly router routing policy enable my-api semantic-intent --config '{
  "embedding_provider": "openai",
  "embedding_model": "text-embedding-3-small",
  "intents": {
    "code_review": {
      "examples": ["Review this pull request", "What is wrong with this function?"],
      "candidate_models": ["claude-3-7-sonnet"]
    },
    "billing": {
      "examples": ["I need an invoice", "Refund request"],
      "candidate_models": ["gpt-4.1-mini"]
    }
  }
}'
routerly router routing policy enable my-api cheapest
```

The same setup can be made in the dashboard under **Router > Routing**: add the `semantic-intent` policy, pick an embedding model, and fill the intents.

Request with last user message `"Can you review this TypeScript function for bugs?"` (scores below are illustrative; real values depend on the embedding model):

1. The message is embedded and compared with the `code_review` and `billing` centroids. Say `code_review` scores `0.78` and `billing` `0.31`. The top score is above `0.60` and the margin is above `0.08`, so the status is `confident`.
2. Pool = `claude-3-7-sonnet`. `gpt-4.1-mini` gets `0.0` and is excluded, even though `cheapest` prefers it.
3. `cheapest` scores only the remaining model. The router selects `claude-3-7-sonnet`.

The trace in the **Router response** panel shows `policy:semantic-intent:classification` (`status: confident`, `topIntent: code_review`), `policy:semantic-intent:result` (`allowed: [claude-3-7-sonnet]`, `excluded: [gpt-4.1-mini]`) and `router:excludes`. A message like `"What is the weather?"` scores below the threshold, the status is `unknown`, and both models stay in play, so `cheapest` picks the cheaper one.

#### Trace entries

The policy emits three trace entries visible in the **Router response** panel of the dashboard:

| Message | When | Details |
|---|---|---|
| `policy:semantic-intent:classification` | Always (when text is classified) | `topIntent`, `topScore`, `secondIntent`, `secondScore`, `margin`, `status` |
| `policy:semantic-intent:result` | After pool narrowing | `allowed`, `excluded`, `status` |
| `policy:semantic-intent:error` | If the embedding call fails | `error` message |

#### Centroid cache

Intent centroids are computed once — embedding all example phrases and averaging them — then stored in memory with a 1-hour TTL. The cache key includes a hash of the example phrases, so changing an intent's examples automatically invalidates it without a service restart.

**Use when:** you have distinct request categories that must always reach specific models (support triage, multilingual routing, task-type segregation, etc.).

:::info Recommended pipeline position
Place `semantic-intent` **before** scoring policies (`cheapest`, `performance`, `llm`) so they score only within the already-narrowed pool. Place it **after** hard-filter policies (`health`, `context`, `capability`) so unhealthy or incapable models are excluded before intent matching.

Suggested order: `health` → `context` → `capability` → `budget-remaining` → `rate-limit` → **`semantic-intent`** → `llm` → `performance` → `fairness` → `cheapest`
:::

---

## Routing profiles

A **routing profile** (`RoutingProfile`, `kind: 'routing'`) packages a policy
list, a **selector**, and a **fallback strategy** into one reusable, versioned
unit, stored via [`GET/POST/PATCH/DELETE /api/profiles`](../api/management.md#profiles)
alongside the optimizer and security profile kinds. A router resolves its
effective routing profile at request time: if the router has a
`routingProfileId` set, that profile's policies/selector/fallback are used
instead of the router's own inline policy list; otherwise the router's own
inline policies run through the default selector/fallback behaviour described
above (argmax-equivalent selector, `next-best` fallback; see
[Fallback Strategies](#fallback-strategies)).

### Built-in profiles

4 routing built-ins ship as code constants (never persisted, never mutable):
`auto`, `cheap`, `fast`, `coding`. Two retired presets, `balanced` and
`offline`, still resolve for routers that reference them but are never listed;
`balanced` is rewritten to `auto` by the routing module's config migration.
Cloning a built-in (`POST /api/profiles/clone`) writes a new, editable copy to
`profiles.json` with `builtin: false` and `version: 1`; every subsequent
`PATCH` bumps `version` by 1. See
[Concepts: Routing: Routing Profiles](../concepts/routing.md#routing-profiles)
for what each built-in optimizes for.

### Selectors

After the policy layer scores and filters candidates (steps 3-5 above), the
profile's **selector** picks the final model from the ranked list:

| Selector | Behaviour |
|----------|-----------|
| `argmax` | Highest score wins; near-ties (within a small tolerance) resolve by weighted-random among the tied group. |
| `weighted-random` | One candidate is picked at random with probability proportional to its score. |

The selector receives only the scores the policies computed and picks among the
remaining candidates. It never reads cost, latency, history or counters: what
must influence the choice is expressed by a policy. `cheapest`, `lowest-latency`
and `round-robin` were removed; use `argmax` with the `cheapest`, `performance`
or `fairness` policy instead (`fairness` weighs the share of successful calls in
the last 60 minutes, so it spreads traffic by usage and is not a fixed rotation).
Profiles that used a removed selector are migrated at startup: the selector
becomes `argmax` and the equivalent policy is appended or, if disabled, enabled.
A profile that still carries a removed value at runtime is ranked with `argmax`.

Implemented in `packages/service/src/modules/routing/selectors/index.ts`
(`SELECTOR_MAP`).

### Fallback strategies

The routing profile's `fallbackStrategy` drives the retry loop of step 7
(`runCandidateLoop`), in both the OpenAI and the Anthropic lane, streaming and
non-streaming:

| Strategy | Behaviour |
|----------|-----------|
| `next-best` | Default. Try the next-highest-ranked remaining candidate. |
| `retry-after-cooldown` | Wait 2 seconds (`COOLDOWN_MS`) and retry the same model, at most 2 times per request across all candidates (`MAX_COOLDOWN_RETRIES`), then move on to the next candidate. A model demoted as unhealthy (health policy or open circuit breaker) or on cooldown is not retried, and neither is a deterministic client error (400, 401, 403, 404, 422): the loop moves on at once. |
| `abort` | Return the provider error at the first upstream failure; no other model is tried. A local skip (budget refusal, unknown model) is not a failure and does not abort. |

A candidate whose connection or model enters a cooldown or lockout while the request is running is skipped without a call once another attempt was made (traced as `router:fallback`, reason `cooldown`, `skipped: true`). The first candidate is always tried. An account-level 429 (rate limit or quota) pauses the whole connection, so the request makes one call on that connection and then moves to a model of another connection; the trace carries the paused connection, until when and why (`pause`).

- Streaming requests fail over only before the first chunk is sent.
- Every decision is traced as a `router:fallback` entry
  (`{ strategy, action, model, reason, skipped?, pause?, quotaModel?, retry?, waitMs? }`, `action` one of
  `retry`, `next`, `abort`, `exhausted`; `quotaModel` comes with `next` and says whether the
  candidate next in line is a
  [quota model](../concepts/routing.md#quota-models-last-quotalastresort)); see
  [Get Routing Trace](../api/management.md#get-routing-trace).

The strategies are declared in `packages/service/src/modules/routing/fallback/index.ts`
(`FALLBACK_MAP`); the loop lives in
`packages/service/src/modules/reverse-proxy/candidate-loop.ts`.

---

## Policy ordering and weights

Policies run in parallel. The position of a policy in the router's policy list sets only its weight (`total − index`), so policies near the top of the list weigh more in the final score (a weighted mean; abstaining policies are left out). Reorder policies via the dashboard (**Routers → your router → Routing**) or the CLI.

**Example** — policies health (weight 3), cheapest (weight 2), performance (weight 1), models A and B:

| Policy | Weight | Score A | Score B | Note |
|--------|--------|---------|---------|------|
| health | 3 | 1.0 | 1.0 | abstains (same score) |
| cheapest | 2 | 0.6 | 1.0 | |
| performance | 1 | 0.8 | 0.4 | |

- A = (0.6 × 2 + 0.8 × 1) / (2 + 1) = **0.6667**
- B = (1.0 × 2 + 0.4 × 1) / (2 + 1) = **0.8000**

B ranks first. The order of the models in the router does not change the scores. It only sets the order in which models with equal scores are tried after the winner (the fallback order). If `cheapest` and `performance` also abstained, A and B would be equivalent and the pick would be random: with equal top scores the winner is still chosen at random.

---

## Routing trace

Every request produces a routing trace that records each policy's scores and decisions, alongside what the other modules did (guardrails, PII, budget, resilience, the upstream call). Each entry is stamped with the pipeline phase and the module that reported it.

The trace is visible in the dashboard's Playground and Usage views, streamed live on `GET /api/traces/stream`, and can be exported to an OpenTelemetry collector or a webhook (see [Trace Export](../api/management#trace-export)). The proxied response is never modified to carry it.

---

## Related

- [Concepts — Routing](../concepts/routing) — conceptual overview for end users
- [Service — Provider Adapters](./providers) — what happens after a model is selected
- [Dashboard — Playground](../dashboard/playground) — interactive trace viewer
