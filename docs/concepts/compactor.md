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
- The window cannot hold it and a later candidate exists: the attempt is skipped without calling the provider.
- The window cannot hold it and this is the last candidate: the provider is called anyway, so the client gets the provider's own error.
- The model has no known context window: it is never skipped.

Turn it off per router with `contextCheck: false` (CLI: `--context-check off`).

## Compaction

A router with a compactor shrinks the request before sending it. The configuration is:

| Field | Default | Meaning |
|-------|---------|---------|
| `mode` | `never` | When to compact (below). |
| `targetPercent` | `80` | Percent of the model's context window to aim for, 10 to 100. |
| `allowedClasses` | `lossless`, `recoverable` | Policy classes allowed to run. `lossy` is opt-in. |
| `policies` | none | Ordered list of `{ id, enabled, keep? }`. List order is execution order. |
| `summaryModelId` | none | Model for the `llm-summary` policy. |
| `contextCheck` | `true` | The context check above. |

The target is `floor(window * targetPercent / 100)` for the model of the current attempt.

### Modes

| Mode | Compaction runs when |
|------|----------------------|
| `never` | Never. This is also the behaviour of a router without a compactor. |
| `if-needed` | The estimate is above the model's window. |
| `over-threshold` | The estimate is above the target. |
| `always` | On every attempt. Every enabled, allowed policy runs, with no early stop. |

In every mode except `always`, policies run in list order and stop as soon as the estimate is at or under the target. Disabled policies are skipped.

### Policies

| Policy | Class | What it does |
|--------|-------|--------------|
| `clear-tool-results` | recoverable | Replaces the content of old tool results with `[Old tool result content cleared]`. Tool call and result pairs keep their ids. `keep` (default 3) is how many of the newest results stay intact. |
| `condense` | recoverable | Condenses old turns into one compact block. `keep` (default 3) is how many of the newest turns stay verbatim. |
| `truncate-oldest` | lossy | Drops the oldest whole turns until the request fits. The newest turn always survives. `keep` is not used. |
| `llm-summary` | lossy | Listed in the catalog and accepted in the configuration. It currently reports `noop` (`not-implemented`) and changes nothing. |

A policy whose class is not in `allowedClasses` is skipped and reported as `skipped-class`. A policy that does not shrink the request, or that throws, is dropped and the request is left as it was.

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

## Trace and usage

The Playground trace and the request log show, in the request panel:

- `compactor:check`: the outcome, model, context window, `estimatedTokens`, `target`, and for a compaction `tokensBefore` and `tokensAfter`.
- `compactor:step`: one entry per policy visited, with `outcome` (`applied`, `noop`, `skipped-class`, `failed`, `skipped`), the token estimate before and after, and a `reason` when there is one.

When the compactor produced a decision for the final attempt, the usage record carries it as `compactor` (model, window, target, tokens before and after, outcome, steps).

## Usage report and recap

- `GET /api/usage?savings=1` and [`routerly report savings`](../cli/commands.md#routerly-report-savings) return a `compactor` block (`calls`, `tokensSaved`, `summaryCostUsd`), separate from the optimizer figures. The calls of the summary model, once `llm-summary` does something, are usage records with `callType: "compaction"` (filter with `--caller compaction`).
- The `trace:recap` entry carries `details.compactor` (`checks`, `skipped`, `outcome`, `modelId`, `tokensBefore`, `tokensAfter`, `steps`, `applied`, `savedTokens`), taken from the last check of the request.

## Preview

The MCP tool `route_preview` adds a `compactor` object to every candidate model of a router of kind `router`. It is a dry decision from the estimated input size and the candidate's context window, in the same order as the real check: `fits`, `would-compact` (the policies would be tried; a dry run cannot promise the result ends under the window), `would-skip` (over the window, nothing to compact, a later candidate exists), `unchecked` (no known window, or the last candidate) or `disabled` (context check off). Nothing is compacted, no model is called.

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
