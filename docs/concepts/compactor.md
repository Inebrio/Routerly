---
title: Compactor
sidebar_position: 9
---

# Compactor

The compactor fits a request into the context window of the model each attempt is about to call. It runs per router, after routing, once for every attempt. Optimizers are different: they run once, before routing, and do not know which model will be called. See [Optimizers](./optimizers.md).

The compactor never changes headers and adds no fields. When it compacts, only the conversation content (`messages`, and the `system` and `input` content of the Anthropic and Responses payloads) is rewritten. When it does nothing, the request is forwarded byte for byte. It applies to routers of kind `router`; passthrough requests and orchestrators are untouched.

## Context check (on by default)

Every router has a context check, with or without a compactor. Before each attempt, Routerly estimates the request size (about 4 characters per token) and compares it to the context window of the model about to be called.

- The window can hold the request: the attempt goes ahead.
- The window cannot hold it and a later candidate exists: the attempt is skipped without calling the provider. Under an [orchestrator](routing.md#orchestrator) a later candidate router counts too, if the orchestrator can still try it (a live router within its candidate limits); the request does not come back to a skipped model if that router then fails.
- The window cannot hold it and this is the last candidate: the provider is called anyway, so the client gets the provider's own error (unless an earlier candidate failed transiently or is in cooldown: then the answer is [retriable](../service/endpoints.md)).
- The model has no known context window: it is never skipped.

Turn it off per router with `contextCheck: false` (CLI: `--context-check off`).

## Compaction

A router with a compactor shrinks the request before sending it. The configuration is:

| Field | Default | Meaning |
|-------|---------|---------|
| `enabled` | required | `true` runs the compactor. `false` keeps the block but the router behaves as if it had none: no policy runs, the context check is on, and a `context` policy gets no soft compaction. |
| `mode` | `never` | When to compact (below). |
| `targetPercent` | `80` | Percent of the model's context window to aim for, 10 to 100. |
| `policies` | none | Ordered list of `{ id, enabled, keep? }`. List order is execution order. |
| `summaryModelId` | none | Model for the `llm-summary` policy. |
| `summaryFallbackModelIds` | none | Ordered reserve models for `llm-summary`, tried in order when the summary model fails, times out or answers nothing (see [LLM summary](#llm-summary)). |
| `contextCheck` | `true` | The context check above. |

The target is `floor(window * targetPercent / 100)` for the model of the current attempt.

### Modes

| Mode | Compaction runs when |
|------|----------------------|
| `never` | Never. This is also the behaviour of a router without a compactor. |
| `if-needed` | The estimate is above the model's window. |
| `over-threshold` | The estimate is above the target. |
| `always` | On every attempt. Every enabled, allowed policy runs, with no early stop. |

On a router that inhibits cache rewrites, `over-threshold` and `always` behave differently on models with prompt cache: see [Prompt cache](#prompt-cache).

In every mode except `always`, policies run in list order and stop as soon as the estimate is at or under the target. Disabled policies are skipped.

### Policies

| Policy | Class | What it does |
|--------|-------|--------------|
| `clear-tool-results` | recoverable | Replaces the content of old tool results with `[Old tool result content cleared]`. Tool call and result pairs keep their ids. `keep` (default 3) is how many of the newest results stay intact. |
| `condense` | recoverable | Condenses old turns into one compact block. `keep` (default 3) is how many of the newest turns stay verbatim. |
| `truncate-oldest` | lossy | Drops the oldest whole turns until the request fits. The newest turn always survives. `keep` is not used. |
| `llm-summary` | lossy | Asks the router's `summaryModelId` for a summary of the oldest turns and replaces them with it. `keep` (default 3) is how many of the newest turns stay verbatim. See [LLM summary](#llm-summary). |

Only each policy's `enabled` switch decides whether it runs: the class (lossless, recoverable, lossy) is a label that says what the policy loses, not a second gate. (`allowedClasses` existed before ROUT-866; on update, policies it blocked are switched off and the field is removed.) A policy that does not shrink the request, or that throws, is dropped and the request is left as it was.

### LLM summary

`llm-summary` is the only policy that calls a model, so it is lossy, off by default, and needs a `summaryModelId` that names a model of the instance.

- **What is summarized.** Every turn older than the newest `keep`. A tool call and its result always go together. When the conversation is a single long agent turn, the oldest tool rounds of that turn are folded instead and the opening prompt stays. The system messages and the newest turns are never touched.
- **What the model receives instead.** One summary, merged into a user message so the shape stays valid on every API (OpenAI chat, Responses, Anthropic): `[Summary of earlier conversation]` followed by the text. The prompt that asks for the summary is fixed in the service.
- **Reserve models.** With `summaryFallbackModelIds` set, a summary model that errors, times out or answers nothing hands the step to the reserves, tried in list order. Every attempt has its own timeout inside one overall budget (two per-attempt timeouts), so a failing model never blocks the request for minutes. Each abandoned attempt emits a `compactor:summary-fallback` trace entry with its reason, and the trace names the model that produced the summary. The summary is cached per model, so a reserve's summary is reused on its own.
- **The summary call is a normal Routerly model call, not a client request.** It does not go through the pipeline, so it is never compacted itself and has no `compactor:check`. It appears in the router panels of the trace and as its own usage record with `callType: "compaction"` and its cost. It is subject to the same budgets as other internal calls (routing, judge).
- **Cost on the completion.** The completion's `compactor` stat carries `summary` (`modelId`, `costUsd`, `cached`, `inputTokens`, `outputTokens`), and the `compactor:check` entry shows it too.
- **Session cache.** The summary is kept in memory per conversation (the `x-routerly-conversation-id` header when the client sends one, otherwise router, token and first message; either way also the summary model, so after a change of `summaryModelId` the next compaction asks the new one), together with a hash of the messages it covers. When the same conversation comes back with new turns, the cached summary is reused: the step is `applied` with `cached: true`, costs 0 and writes no `compaction` usage record. If the cached summary is no longer enough, only the messages after it are summarized, on top of it. Because the cached prefix stays identical between turns, provider prompt caches keep working on it. The cache holds up to 1000 conversations for 6 hours and is lost on restart, which costs one extra summary.
- **A cut summary is not used.** The call asks for at most 3024 output tokens: 1024 for the summary and 2000 for a model that reasons before answering. A summary stopped at that limit (`finish_reason: length`) is incomplete: the messages stay as they were, nothing is cached, the reason is `truncated-summary`, and the reserves are tried. The tokens of the cut call are still counted. Web providers report no cut, so it cannot be detected there.
- **Fails open.** A refused budget, an error, an empty or cut answer or no answer within 60 seconds fails that attempt and moves on to the reserves; when every model fails, the step is `failed` (with the aggregated reasons) and the next policy runs. The client never sees an error because of the summary.
- **Latency.** A summary adds one model round trip before the request is sent. A cached summary does not.

### Outcome of an attempt

| Outcome | Meaning |
|---------|---------|
| `fits` | The request already fit. |
| `compacted` | Policies ran and the request is at or under the target. |
| `target-missed` | The request is over the target but within the window (or, with the context check off, over the window). It is sent. |
| `skipped` | Still over the window with the context check on and a later candidate exists. The attempt is skipped. |
| `unchecked` | No known context window, or the last candidate: the provider is called. |
| `disabled` | The context check is off and compaction did not trigger. |

### Fallbacks

Each attempt starts from the original request. If attempt one compacts the request and fails, attempt two is evaluated against the untouched original for its own model.

### Anthropic thinking blocks

When compaction changed the messages and the attempt goes to an `anthropic` or `anthropic-oauth` model, every `thinking` and `redacted_thinking` block is removed from the assistant messages. The signed blocks cannot survive an edit of the turns around them.

## Prompt cache

Anthropic, and other providers with a prompt cache, bill the start of a conversation at a fraction of the price as long as it is sent byte for byte as before. A compaction rewrites exactly that part. The next request then writes the cache again (on Anthropic at about 1.25 times the input price, against about 0.1 times for a read), and a compactor that runs at every turn does it at every turn: on a long conversation this usually costs far more than the tokens it removed.

Such a compaction is a **cache rewrite**, and it is always recorded as one: `cacheRewrite: true` on the `compactor` object of the usage record, on `compactor:check` and in the trace recap, and counted in the savings report. A model has a prompt cache when its provider is `anthropic` or `anthropic-oauth`, or when it prices a cache read below its input price. On other models nothing in this section applies.

By default nothing is held back: the modes behave as in the table above, and `promptCache: "rewrite"` tells that a compaction drops the cached prefix.

A router that [inhibits cache rewrites](./routers.md) (`inhibitCacheRewrites: true`, off by default) protects the cache. For each attempt on a model with prompt cache (`promptCache: "protected"`):

- **The prefix already sent is put back first.** The messages the client repeats are replaced by what Routerly forwarded on the earlier turns, so a compaction done once stays in place and is not computed, or paid for, again. Only the new messages are added. This uses the same memory as the [optimizers](./optimizers.md#what-is-remembered-between-turns), and works with or without optimizer steps.
- **`over-threshold` and `always` wait for the limit.** They run only when the estimate is above 90% of the model's window, or above the target when `targetPercent` is higher than 90 (`triggerTokens` on `compactor:check`). `if-needed` still waits for the window itself, and `never` never runs.
- **A model without a declared window is never compacted**, since nothing says how close the limit is (`unchecked`, `no-context-window`).
- **Once it runs, it runs as configured**: policies, order and target are unchanged. A lower `targetPercent` frees more room and puts the next rewrite further away. `llm-summary` is one of those policies, so it follows the same trigger.

Things that cost one more rewrite: a restart of the service, more than an hour without a turn, or a client that edits the earlier part of the conversation. The part that is no longer recognized is sent as the client wrote it, and is compacted again only if it is over the trigger. A fallback attempt on a model without prompt cache works on the client's own messages, and what it compacted does not replace what is remembered for the cached provider.

## Trace and usage

The Playground trace and the request log show, in the request panel:

- `compactor:check`: the outcome, model, context window, `estimatedTokens`, `target`, and for a compaction `tokensBefore` and `tokensAfter`. On a model with [prompt cache](#prompt-cache) also `promptCache`, `triggerTokens` (protected attempts), `reusedMessages` (client messages the compactor replaced with what was sent before) and `cacheRewrite`.
- `compactor:step`: one entry per policy visited, with `outcome` (`applied`, `noop`, `failed`, `skipped`), the token estimate before and after, and a `reason` when there is one.

When the compactor produced a decision for the final attempt, the usage record carries it as `compactor` (model, window, target, tokens before and after, outcome, steps, and `promptCache` / `cacheRewrite` on a model with prompt cache).

## Usage report and recap

- `GET /api/usage?savings=1` and [`routerly report savings`](../cli/commands.md#routerly-report-savings) return a `compactor` block (`calls`, `tokensSaved`, `summaryCostUsd`, `cacheRewrites`), separate from the optimizer figures. The calls of the summary model are usage records with `callType: "compaction"` (filter with `--caller compaction`).
- The `trace:recap` entry carries `details.compactor` (`checks`, `skipped`, `outcome`, `modelId`, `tokensBefore`, `tokensAfter`, `steps`, `applied`, `savedTokens`, and `cacheRewrite` when it applies), taken from the last check of the request.

## Preview

The MCP tool `route_preview` adds a `compactor` object to every candidate model of a router of kind `router`. It is a dry decision from the estimated input size and the candidate's context window, in the same order as the real check: `fits`, `would-compact` (the policies would be tried; a dry run cannot promise the result ends under the window), `would-skip` (over the window, nothing to compact, a later candidate exists), `unchecked` (no known window, or the last candidate) or `disabled` (context check off). Nothing is compacted, no model is called. On a candidate with prompt cache of a router that inhibits cache rewrites the object also carries `cacheProtected: true` and `triggerTokens` (see [Prompt cache](#prompt-cache)). The preview sizes the messages it is given: it does not replay a prefix compacted on an earlier turn.

## Context routing policy: soft mode

The `context` [routing policy](./routing.md#context) normally excludes a model whose window is smaller than the request. With the compactor active, it can keep such a model as a candidate instead.

Config of the `context` policy:

| Option | Type | Default | Meaning |
|--------|------|---------|---------|
| `allowCompaction` | `boolean` | `false` | Keep a model as a candidate when its window is too small but compaction can shrink the request. |
| `feasibilityRatio` | `number` (> 1) | `2` | Estimate divided by window above which the model is excluded even with compaction. |
| `compactScore` | `number` (0 to 1) | `0.8` | Score given to a model that needs compaction. |

Soft mode applies only when `allowCompaction` is `true` and the router's compactor is active: mode other than `never` and at least one enabled policy. Between 80% of the window and `feasibilityRatio` times the window, the model stays a candidate with a score of at most `compactScore`. Above `feasibilityRatio`, it is excluded as before. Otherwise the policy is unchanged.

## Configure it

- CLI: [`routerly router compactor`](../cli/commands.md#compactor---routerly-router-compactor)
- Dashboard: [Router > Compactor tab](../dashboard/routers.md#compactor-tab)
- API: [`compactor` router field](../api/management.md#compactor-router-field)

```bash
routerly router compactor set my-api --mode if-needed --enable clear-tool-results --enable condense
routerly router routing policy enable my-api context --config '{"allowCompaction":true,"feasibilityRatio":2}'
```
