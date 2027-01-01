---
title: Call configuration
sidebar_position: 6
---

# Call configuration

A router normally decides only **which model** answers. A call configuration lets it also decide **how the model is called**: reasoning effort, output token cap and verbosity, chosen by how complex the request looks.

It is off by default, and so is every policy: the operator turns them on. With no call configuration, with `enabled: false`, or enabled with **no policy turned on**, Routerly does not read or write any of these parameters: the payload sent to the provider is byte-identical to what it was before the feature existed.

## What you can set

Three settings, each optional, per complexity tier:

| Setting | Values | Meaning |
|---------|--------|---------|
| `effort` | `low`, `medium`, `high` | Reasoning effort |
| `maxOutputTokens` | integer, 16 to 1000000 | Cap on tokens the model may generate |
| `verbosity` | `low`, `medium`, `high` | How long the answer is |

Only `low`, `medium` and `high` are accepted for effort and verbosity: it is the subset every supporting model takes. Provider-specific values such as `minimal`, `xhigh` or `max` are not available.

:::warning
`maxOutputTokens` is a **hard cap**. A longer answer is cut, and the response says so in the provider's own field (`finish_reason: "length"` on OpenAI, `stop_reason: "max_tokens"` on Anthropic). The response is returned unaltered. On models with reasoning or thinking, the cap also covers the reasoning tokens.
:::

## Where it is configured

A call configuration lives on a **router** and on a **routing profile**:

- A router with a bound routing profile uses the **profile's** call configuration. The router's own is ignored until the profile is unbound. There is no field-level merge.
- Otherwise the router's own call configuration applies.

The usage record and the trace tell you which one was in force (`source: "router"` or `"profile"`).

An orchestrator has no call configuration of its own: the configuration of the candidate router that serves the request applies.

## The shape

```json
{
  "enabled": true,
  "clientValues": { "effort": "keep", "maxOutputTokens": "override" },
  "tiers": {
    "low":    { "effort": "low",  "maxOutputTokens": 512,  "verbosity": "low" },
    "medium": { "effort": "medium", "maxOutputTokens": 2048 },
    "high":   { "effort": "high", "maxOutputTokens": 8192, "verbosity": "high" }
  },
  "thresholds": { "mediumFromTokens": 2000, "highFromTokens": 16000, "highFromOutputTokens": 16000 },
  "policies": [
    { "type": "llm", "enabled": true, "config": { "model": "openai/gpt-5-nano", "fallbackModelIds": ["openai/gpt-5-mini"], "timeoutMs": 8000, "mode": "values" } },
    { "type": "tokens", "enabled": true }
  ]
}
```

| Field | Description |
|-------|-------------|
| `enabled` | Required. `false` keeps the data but changes nothing on the wire |
| `policies` | Required when `enabled` is `true` (send `[]` for none): there is no default policy any more. See [How the tier is chosen](#how-the-tier-is-chosen) |
| `tiers` | Required, may be empty. Settings for `low`, `medium`, `high`. A tier with no settings changes nothing |
| `clientValues` | Per setting, `keep` (default) or `override`. See [Client values](#client-values) |
| `thresholds` | Estimated input tokens where `medium` and `high` start. Defaults `2000` and `16000`. `mediumFromTokens` must be lower than `highFromTokens`. Optional `mediumFromOutputTokens` / `highFromOutputTokens`: see [Output thresholds](#output-thresholds) |
| `fixedEffortPerTask` | Optional boolean, off when absent. `true` keeps the effort of a task's first round for its tool steps. See [Fixed effort per task](#fixed-effort-per-task) |

Unknown fields are rejected.

## How the tier is chosen

The tier is decided by an ordered list of **policies**, built like the routing policies: first in the list weighs most (the first of N enabled policies weighs N, the last 1), every enabled policy runs **in parallel** with the others, and the answers are combined with the same weighted scoring and abstention the routing uses (ROUT-298). There are three policy types, at most one of each:

| Type | What it does |
|------|--------------|
| `tokens` | Mechanical, instant, free. 1. Estimated input tokens (about 4 characters per token) at or above `highFromTokens`: **high**. 2. Otherwise at or above `mediumFromTokens`, or the request carries tools: **medium**. 3. Otherwise: **low**. This is the default and the safe base |
| `llm` (dashboard: **AI assessment**) | A fast chat model (`config.model`) reads the request and recommends the tier. It sees what token counts cannot: a short question can need deep reasoning. One extra call, cost and latency visible in Usage and in the trace |
| `decision` | A decision model (`capabilities.decision`, `config.model`) classifies the request through the decision module: TypeSafe, or any model declared decision, a local Ollama model included ([decision providers](decision-providers.md#any-provider-as-a-decision-model)). Each call, also a failed one, is a `routing` call in Usage and reports, with the cost of the decision model: it is not part of the client's spend |

For an [accessory request](./routing.md#accessory-requests) the policies that call a model do not run (status `skipped`): its text is not sent to them.

Each policy gives points per tier (1 for the tier it recommends, 0.4 for the next, 0 for the farthest; a decision model gives its probabilities). A policy that does not tell the tiers apart abstains. The tier with the best weighted score wins; a tie goes to the most relevant policy, then to the `tokens` tier.

**It never fails the request.** A model policy has its own deadline (`config.timeoutMs`, default 8000, 500..60000): when it fails, is late or answers nonsense, it is left out and recorded as `failed` or `timeout` in the trace. With no usable answer the `tokens` tier is used (`fallback`). A local model (Ollama) answers in a second or two once loaded, but the first call after Ollama loads it into memory (by default it unloads a model left idle for 5 minutes) can take longer than the deadline: that one request goes without the policy, the next one decides. Keep the model loaded with Ollama's `OLLAMA_KEEP_ALIVE`, or raise `timeoutMs` under Advanced settings. A configuration without `policies` behaves exactly as before (`tokens` alone). The simulator preview (dashboard and `router call-config preview`) shows the mechanical tier only: the model policies read the real request.

**Reserve models.** A model policy (`llm`, `decision`) may list `config.fallbackModelIds`: reserves tried in order when the main model is missing, fails, is not eligible for the router's privacy requirements or is too slow. `timeoutMs` stays the whole wait of the policy: each attempt gets an equal share of the time left (at least 500 ms) and is aborted when it runs out, then the next model is tried; with no reserve the behaviour is the same as before. Reserves must be non-empty, different from each other and from the main model (`422`/`400` `invalid_policy_fallback`); a `decision` model cannot back an `llm` policy and the reverse. The trace entry lists `attempts` (`model`, `status` `ok`/`failed`/`timeout`/`skipped`, `reason`, `latencyMs`) and `model` is the one that answered. Every model of an enabled policy, reserves included, appears in the router's privacy diagnostics with role `call-config`.

Set them in the dashboard (Call settings tab: switch, drag or buttons to reorder, models with reserves, wait time under Advanced settings) or with `routerly router call-config set <router> --policies llm=openai/gpt-5-nano>openai/gpt-5-mini@5000,tokens` (`>` separates the main model from the reserves) (`-name` switches one off, `none` = no policy; `default` is no longer accepted).

**No policy is on by default.** A configuration that is enabled but has no enabled policy changes nothing: the request goes to the provider unchanged, the trace shows `router:call-config` with `inactive: "no_policy"`, the dashboard warns and `router call-config preview` says "No policy is enabled". Saving an enabled configuration without the `policies` key answers `400 invalid_call_config` on `policies`; the dashboard and `router call-config set` always send the list. On update, a one-time migration (`call-config-explicit-policies-rout-306`, backup of `routers.json` / `profiles.json`) gives `tokens` on to every configuration that was **enabled** without `policies` (what ran until now); disabled configurations are left as they are and open with no policy on. A `routers.json` edited by hand that is enabled without `policies` runs no policy; the first save from the dashboard or CLI writes the list explicitly.

### Output thresholds

`thresholds.mediumFromOutputTokens` and `thresholds.highFromOutputTokens` are optional. They count the output tokens the client asks for: `max_tokens` or `max_completion_tokens` (Chat Completions), `max_output_tokens` (Responses), `max_tokens` (Anthropic Messages). When at least one is set and the client asked for a cap, the `tokens` policy uses the higher of the input tier and the output tier. A client that asks for no cap is placed by its input tokens alone. Absent = not used (the behaviour of configurations saved before). When both are set, `mediumFromOutputTokens` must be lower than `highFromOutputTokens` (`400 invalid_call_config`, field `thresholds.highFromOutputTokens`).

Remember that Anthropic Messages always carries `max_tokens`: with output thresholds, every Anthropic-lane request is placed by it too.

### Advanced mode: the model proposes the values

A model policy (`llm`, `decision`) has a `config.mode`:

| Mode | What the policy does |
|------|----------------------|
| `tier` (default, absent) | Chooses the tier. The values sent are those of the tier columns |
| `values` | Chooses the tier **and** proposes `effort`, `maxOutputTokens` and `verbosity` |

`mode` is accepted only on `llm` and `decision` (`invalid_policy_mode` otherwise). Configurations saved without it behave as before.

**What can be proposed.** Only the settings you filled in at least one tier column. A setting no column sets is not managed: a proposal for it is ignored (`not_managed` in the trace). The range of each setting is from the lowest to the highest value in the columns (for effort and verbosity, `low` = 1, `medium` = 2, `high` = 3). A proposal outside the range is brought inside it (`clamped`); a value that is not usable (not an integer, a decimal, a unit such as `4k`, a level such as `extreme`) is dropped (`rejected`), and that policy contributes the column of the tier it chose for that setting. With a single max-output-tokens value in the columns the model cannot change it (the screen warns).

**How the values are combined.** The tier is decided as above, with every policy that answered. When at least one policy in `values` mode answered, each setting is the weighted mean, with the same positional weights, of: the values proposed by the `values` policies, and the tier column of the policies in `tier` mode and of `tokens`. Levels are averaged as numbers and rounded half up (`1.5` gives `medium`, `2.5` gives `high`: on a tie quality wins); max output tokens is rounded to an integer. Both stay inside the range. Example: `tokens` (weight 2) says low with effort `low` and cap 512; `llm` in `values` mode (weight 1) proposes effort `high` and cap 4000. Effort = round((2×1 + 1×3) / 3) = 2 = `medium`; cap = round((2×512 + 4000) / 3) = 1675. A policy that fails, is late, is cut at the output limit (`finish_reason: length`, in either mode: nothing is read from it) or answers invalid JSON (or JSON without a tier) is left out of tier and values. With no `values` answer the values of the chosen tier are used, as in `tier` mode; with no answer at all, the mechanical tier.

The `llm` policy is asked for a JSON object `{"tier", "effort", "maxOutputTokens", "verbosity"}` with only the managed keys and their range written in the prompt. The `decision` policy gets one Choice question per managed level and a Score question on the answer length with five criteria, from "a line or two" to "a very long, structured answer". The score is the index of the chosen criterion (0 to 4, as in the [TypeSafe spec](decision-providers.md)) and becomes the cap linearly: 0 = the lowest value of the range, 4 = the highest, 2 = their midpoint. A score outside 0 to 4 is brought inside it.

A final result with tier `low` and effort `high` is applied, not blocked, and the trace carries the warning `low_tier_high_effort`. After the combination, client values (`keep` / `override`) and per-model support apply exactly as below.

**Dashboard.** The tab does not show a block per level: each setting has an **Apply** switch and the level the policies decide picks the value (effort and verbosity: low, medium, high; output cap: low = start of the range, high = end, medium = their rounded mean). That is stored as the same `tiers` as always, so the API and the CLI are unchanged; per-level flags on the CLI (`--tier`, `--effort`...) remain valid and are deprecated in favour of the dashboard form.

The settings of that tier are then applied to whichever candidate model serves the request. On a fallback, the settings are worked out again for the new model, so a setting written for one candidate never reaches another.

## Client values

When the client already sent the setting, the policy for that setting decides:

| Policy | Behaviour |
|--------|-----------|
| `keep` (default) | The client's value goes through unchanged. The router's value is skipped with reason `client_kept` |
| `override` | The router's value replaces the client's, if the model supports it |

"Client sent it" is read per API shape: `reasoning_effort`, `verbosity`, `max_tokens` or `max_completion_tokens` on Chat Completions; `reasoning.effort`, `text.verbosity`, `max_output_tokens` on Responses; `output_config.effort` and `max_tokens` on Anthropic Messages.

Anthropic Messages requires `max_tokens`, so every Anthropic-lane request has one. Under `keep`, `maxOutputTokens` therefore never applies on that lane; set `clientValues.maxOutputTokens` to `override` to have it take effect.

## Fixed effort per task

A coding agent works in rounds: it asks the model, runs a tool, sends the result back and asks again. Every tool result makes the request longer, so the tier, and with it the effort, can climb in the middle of one task. With `fixedEffortPerTask: true` the effort decided on the **first round** of a task is kept for every following tool step of that task, on Chat Completions, Anthropic Messages and the Responses API alike.

- **Only the effort is fixed.** The output cap and verbosity still follow the tier of each round.
- **A task** is recognised the same way as for [keeping the same model during tool use](routing.md#same-model-during-tool-use-keepmodelintoolloop): the conversation up to the user message that started it. The memory is shared with that option (`data/tool-loop.json`, one hour after its last use, survives a restart) but works without it: with `keepModelInToolLoop` off the model is chosen again on each round and only the effort is kept. With it on, a pinned round reuses the whole decision of the first round, as before.
- **What is remembered** is the effort the call settings decided (none, when the tier has no effort), not what a single model accepted: a fallback model that does not take effort skips it (`unsupported`) and the task keeps its value. A round that no model served remembers nothing.
- **Client values.** With `clientValues.effort: keep` an effort sent by the client passes through and nothing is imposed (the task still remembers the router's decision for the rounds where the client sends none); with `override` the remembered effort wins even when the client sends another one.
- **The configuration changes during the task.** When the remembered value is no longer one the tiers can produce (no column holds it any more, or it is outside the range of the columns when a policy runs in `values` mode), the round decides again and its value becomes the task's. A round pinned by `keepModelInToolLoop` keeps its tier, cap and verbosity and takes the effort of that tier's column as configured now.
- **Parallel rounds.** When a task has no remembered effort (expired), the first round that finishes writes it; a parallel one does not overwrite it.
- **Turning it on.** In the dashboard the **Fixed effort per task** switch sits under **Effort** in **What to apply** (router Call settings tab and routing profile form). Enabling a configuration that did not exist starts with it on, saved with the rest; a configuration saved before without the field stays off (absent = off, nothing is migrated). From the CLI: `routerly router call-config set <router> --fixed-effort on|off` and `routerly profiles create|update ... --fixed-effort on|off`; `router call-config set --enable` on a router without a configuration (and a profile created with an enabled `--call-config` that does not name the field) follows the same first-enable rule and prints the saved value. From MCP: `set_router_fixed_effort` on a router, `update_profile` with `callConfig` on a profile. Changing it needs `router:write` on a router and `profiles:manage` on a profile (admin and operator; a viewer gets `403`); without it the dashboard switch is shown disabled.
- **`route_preview`** (MCP) applies no fixed effort and never extends or writes this memory; it still shows a model pinned by `keepModelInToolLoop`.

Each round says why it ran with its effort: `effortReason` in the `router:call-config` trace entry and in the usage record's `callConfig`:

| `effortReason` | Meaning |
|----------------|---------|
| `first_round` | The round opened the task: its effort is remembered |
| `remembered` | The task's remembered effort was used |
| `changed` | The remembered effort is no longer admitted by the configuration: decided again and remembered |
| `not_remembered` | Nothing remembered for the task (expired after an hour, lost, never written, or no user message to recognise the task by): decided normally and remembered when the task can be recognised, unless a parallel round wrote first |

The reason is also in the call summary (`decision.effortReason` of `GET /api/usage/:id` and MCP `get_call`), shown in words in the dashboard call detail (**Effort** in the Decision row, and **Fixed effort** in the call configuration block of the trace) and by the CLI (`routerly report call`, `report call-config` and the Call config column of `report calls`). A call made with the option off has no reason on any surface. A reason the reader does not know is shown as *reason not recognized*, never as a raw code. Whether the option is on is read with MCP `get_router` and `list_routers` (`fixedEffortPerTask`, the router's own setting) and `route_preview` (`callConfig.fixedEffortPerTask`, the configuration in force, the linked profile's when there is one).

## Which models get which setting

A setting is sent only when the target model supports it. **A model that neither declares the capability nor is known to the built-in list does not get the setting**, and the call is recorded with the skip reason `unsupported`.

For `effort` and `verbosity` the model's own capability wins: `capabilities.reasoningEffort` and `capabilities.verbosity` on the model (`true` = accepts, `false` = never send), set in the model form (Capabilities), with `routerly model add|edit --capabilities reasoningEffort,verbosity=false`, or through the API. When the capability is **not declared**, the built-in list below applies, matched on the upstream model id, so a model id Routerly does not recognise is never sent a setting speculatively. The same declaration also governs the `reasoning_effort` a client sends itself on the OpenAI adapter: `true` forwards it (for example to a DeepSeek-style reasoning model behind a custom `endpoint`), `false` strips it, and undeclared keeps the id-based default (o-series and `gpt-5` forwarded, other ids stripped). Declare the capability to use effort or verbosity on a new, custom or local (for example Ollama) reasoning model. `maxOutputTokens` depends on the provider adapter, not on the model, so it is not declared per model.

| Setting | Providers | Applied when |
|---------|-----------|--------------|
| `effort` | `anthropic`, `anthropic-oauth` | The model is on the Anthropic [effort](https://platform.claude.com/docs/en/build-with-claude/effort) list (Opus, Sonnet, Haiku, Fable and Mythos generations 4.5 and later; checked 2026-11-04) |
| `effort` | `openai`, `azure-openai`, `openai-oauth` | The model id starts with `o1` to `o9` or `gpt-5`. `o1-mini`, `o1-preview` and `-chat` variants are excluded |
| `verbosity` | `openai`, `azure-openai`, `openai-oauth` | The model id starts with `gpt-5` (not `-chat` variants) |
| `maxOutputTokens` | `openai`, `azure-openai`, `anthropic`, `anthropic-oauth`, `gemini`, `vertex`, `bedrock`, `ollama`, `custom`, `mistral`, `cohere`, `xai`, `deepseek`, `groq`, `together`, `perplexity` | Always |

Web providers, and `openai-oauth` for `maxOutputTokens`, never receive a setting. The ChatGPT Codex backend behind `openai-oauth` has no documented token-cap parameter, so `maxOutputTokens` is skipped there as `unsupported`.

## What reaches the provider

Each provider gets the setting in its own documented form. Nothing else in the payload, and no header, is changed.

| Provider path | `effort` | `verbosity` | `maxOutputTokens` |
|---------------|----------|-------------|-------------------|
| OpenAI, Azure (API key), any lane | `reasoning_effort` | `verbosity` | `max_tokens`, mapped to `max_completion_tokens` for `o` and `gpt-5` models |
| `openai-oauth` (Responses, Codex backend) | `reasoning.effort` | `text.verbosity` | not sent |
| Anthropic (SDK path) | `output_config.effort` | not supported | `max_tokens` |
| Anthropic and Anthropic OAuth (verbatim forward) | `output_config.effort` added to the client body | not supported | `max_tokens` replaced (only under `override`, see above) |
| Other providers | not supported | not supported | the provider's own token-cap field |

Things to know:

- **OpenAI with an API key gets the Chat Completions forms** (`reasoning_effort`, `verbosity`), even when the client called the Responses API: Routerly converts the request before it reaches the provider. Only `openai-oauth` receives the Responses forms (`reasoning.effort`, `text.verbosity`).
- **Translation works across lanes.** An OpenAI-lane request routed to a Claude model gets `output_config.effort`; an Anthropic-lane request routed to a `gpt-5` model gets `reasoning_effort`. The same holds for a value the client sent itself: `reasoning_effort` (low / medium / high, `minimal` = low) from an OpenAI client reaches a supporting Claude model as `output_config.effort`, and `output_config.effort` from an Anthropic client reaches a reasoning OpenAI model as `reasoning_effort`. A model that does not support the setting never receives it.
- **Anthropic thinking and the cap.** For a model with thinking enabled, Routerly normally raises `max_tokens` to at least 16000. When the router applies `maxOutputTokens`, the router's value wins instead, and the thinking `budget_tokens` is kept below it. If the cap is 1024 or less, thinking is **omitted** for that call, because Anthropic needs a budget of at least 1024.
- **Settings are checked per model.** A fallback model that does not support `effort` gets no `effort`; the one before it keeps its own.

## Seeing what was applied

- **Trace.** The `router:call-config` entry shows the tier, the signals (input tokens, tools, message count, output tokens requested), the thresholds, for each policy in `values` mode its proposal with what was clamped, rejected or ignored, the values combined (`valuesCombined: true`) and any `warnings`, what each policy answered (tier, weight, model, latency, cost, or `failed` / `timeout`), the combined scores, the configured values and, per candidate, what would be applied or skipped. The `model:request` entry shows what the attempt actually sent.
- **Usage record.** A call that had a configuration applied carries `callConfig` with `tier`, `source`, `applied`, `valuesCombined: true` when a `values` policy contributed, `effortReason` with [fixed effort per task](#fixed-effort-per-task) on and, when something was not sent, `skipped` (`setting` and `reason`: `client_kept`, `unsupported`, `invalid` or `tools_unsupported`). Calls without a configuration have no `callConfig` field.
- **Effort and tools.** A model that takes no reasoning effort in a request with tools (OpenAI `gpt-5.5` and later, see [provider compatibility](../reference/provider-compatibility.md#openai)) never gets the configured effort on such a call: the effort is skipped with reason `tools_unsupported` (in the usage record, in the per-model preview of the trace and in the Playground simulator) and the call carries `reasoning_effort: none` (or none at all for `gpt-5.5`), whatever the client sent. The other settings are applied. Without tools the effort is applied as usual. The adjustment is also traced as `compat:effort-adjusted`.
- **Routing calls of the call configuration.** The `llm` policy's call (`max_tokens` 2040, 2120 in `values` mode: the answer plus 2000 for hidden reasoning, on every model) and the `decision` policy's call are routing calls with `purpose: "call-config"`, on their trace entries (`model:request`, `model:success`, `model:error`, `decision:ok`, `decision:error`), their usage record and their timeline event. They start together with the routing policies, so a request whose AI routing policy uses the same model shows two calls to that model in the same instant: one with `purpose: "llm"`, one with `purpose: "call-config"`. That is one call per purpose, not a duplicate (ROUT-1000). On an account with a tight rate limit, give the two policies different models, or keep only one of them on.
- **Simulator and MCP.** The Playground and the MCP `route_preview` tool show the decision without calling a provider.

## Configure it

- Dashboard: [Router Call settings tab](../dashboard/routers.md#call-settings-tab) and [Profiles](../dashboard/profiles.md#routing-configuration).
- CLI: [`routerly router call-config`](../cli/commands.md#call-configuration---routerly-router-call-config) and [`routerly profiles`](../cli/commands.md#routerly-profiles-update).
- API: [Call configuration](../api/management.md#call-configuration-router-and-profile-field).

See also [Routing](./routing.md) for how the model is chosen, and [Routers](./routers.md).
