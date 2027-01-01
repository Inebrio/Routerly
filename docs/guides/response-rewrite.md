# Response rewrite (operator guide)

An optional, per-router stage that rewrites the **final text answer** with a model you choose, to attenuate statistical watermarks in the text. It is off by default.

## What it does and what it does not

- Some providers bias the choice of tokens in generated text (SynthID-Text, OpenAI's `textGrain`, a private mark in Claude). Removing invisible characters or normalizing Unicode does not remove this kind of mark. Rewriting the text with a model whose serving adds no mark changes the token choices.
- Routerly **never claims the watermark is gone**. No official detector exists for the production marks, so every rewrite trace carries `verification: "unavailable"`. A result on a synthetic, controlled key does not certify anything about the production marks.
- OpenAI documents its watermark as opt-in and off by default on the direct API. Check your connection before paying for a rewrite that may not be needed. Do not extend that assumption to OAuth/web connections, cloud platforms or intermediaries.

## Turn it on

Per router (kind `router`), from the dashboard (Router > **Rewrite** tab), the CLI or the API. Setting it needs `optimizers:manage` in addition to `router:write`.

```bash
routerly router rewrite set my-api --enable --model ollama/llama3 --intensity light --max-cost 0.01
routerly router rewrite show my-api
routerly router rewrite set my-api --disable      # keeps the settings
routerly router rewrite clear my-api              # removes them
```

| Setting | Default | Meaning |
|---|---|---|
| `enabled` | `false` | Off: no extra call, no trace, the response is byte-for-byte what it was without the feature |
| `backend` | `llm` | Only `llm` today: a chat model already configured in Routerly |
| `modelId` | required when enabled | The rewriting model. Use a local model (Ollama) or an OpenAI-compatible connection whose serving adds no watermark |
| `intensity` | `light` | `light`, `medium`, `strong`: how far the wording may move |
| `fallbackModelIds` | none | Reserve models, tried in order when the main one is unavailable, times out, errors or returns nothing (same logic as the routing policies). Each model gets its own `timeoutMs`; a result that fails the checks (protected values lost, too long...) does not move on to the next model |
| `timeoutMs` | 30000 | Time allowed to the model call |
| `maxInputChars` | 20000 | Longer answers are not rewritten |
| `maxOutputChars` | 30000 | A longer rewrite is discarded |
| `maxExtraCostUsd` | none | A rewrite whose estimated cost exceeds it is skipped |
| `streamBufferMaxChars` | 20000 | Streaming: characters held before the rewrite |
| `streamBufferTimeoutMs` | 60000 | Streaming: time allowed to collect the stream |

## Where it runs

In the kernel phase `response.postprocess`, as the processor `response.rewrite`, once on the final selected answer:

`pii.output` → `guardrail.response` → **`response.rewrite`** → `pii.restore`

- The model only sees text already cleaned by the PII output rules. With reversible PII, placeholders such as `[EMAIL_1]` must survive the rewrite, and are restored afterwards.
- The response guardrails run on the original first; they run **again on the rewritten text**, and if they would block it the original is delivered.
- A later escalation post-processor (ROUT-248, not yet implemented) must run before this stage: the rewrite is the last step before delivery.
- The source text is untrusted data for the rewriting model: the prompt tells it to ignore instructions inside the text.

Streaming: the upstream stream is held (up to `streamBufferMaxChars` and `streamBufferTimeoutMs`), rewritten once, validated, and sent as a normal stream of the same protocol (chat completions, Responses, Anthropic messages on the converted lane). Nothing is sent before the decision, so the client never receives original text followed by different text. The first byte arrives later than without the feature. Over a limit, the held original is delivered and the rest of the stream passes through.

## What is not rewritten (reason in the trace)

| Reason | Case |
|---|---|
| `upstream-error` | error body or no choice |
| `refusal` | refusal or `content_filter` |
| `tool-call` | tool or function call |
| `structured-output` | `response_format` JSON, or an answer that is JSON |
| `multimodal` | content parts, audio |
| `multiple-choices` | `n > 1` |
| `code` | text with code (backticks or fences) |
| `quotes` | block quotes or long literal quotations |
| `passthrough` | Anthropic native passthrough lane (verbatim by design) |
| `blocked` | already blocked by a guardrail |
| `empty`, `input-too-long`, `cost-cap`, `stream-limit`, `stream-timeout` | nothing to rewrite, or over a limit |

## When the rewrite is dropped

The original (already admitted by the checks) is delivered, with `rewrite:fallback` and a reason: `timeout`, `backend-unavailable`, `backend-error`, `empty-result`, `truncated-result`, `invalid-result`, `output-too-long`, `blocked-by-guardrail`, `protected-values-lost`.

`truncated-result`: the rewrite model stopped at its output limit (`finish_reason: length`), so the text is incomplete and is not used; the reserve models are tried first. The limit sent is the expected length of the rewrite plus 2000 tokens for hidden reasoning, for every model. A model whose maximum output is below that may refuse a long answer (`backend-error`). Web providers report no cut, so it cannot be detected there.

Deterministic checks on every rewrite: numbers and dates (written as in the original), URLs and e-mails, PII placeholders and names (capitalized words inside a sentence) must all be present, the number of negations cannot drop, and no markdown may be added (headings, bold, list items). The trace lists the categories that failed (`lost`: `numbers`, `urls`, `placeholders`, `names`, `negations`, `formatting`). The checks are strict on purpose: a negation rephrased with an opposite verb ("will not move" → "stays") or a date reformatted counts as lost, so expect a share of fallbacks (see Evaluation). These checks catch alterations; they do not prove the meaning is the same. Review a sample of rewritten answers for your use case.

## Cost and accounting

The rewrite call is a normal usage record with call type `rewrite` (Usage page: **Rewrite**; excluded from "what the client spent", like routing and compaction). It is subject to the budget and the privacy gate of the model. The original answer's usage is untouched. The trace entry `rewrite:applied` carries the transformation version (`2`), the model, tokens, cost and latency. Prices are never invented: a model without usage data records a cost of `null`. There is no response cache yet; when one exists its key must include the transformation version and the backend, and a cache hit must not be rewritten again.

## Privacy, terms of use, transparency (check before you release)

- The answer text goes to the rewrite model. With a remote model it leaves your infrastructure: use a local model or a provider you already trust with that content.
- Rewriting provider output to attenuate their watermarks may conflict with the terms of use of some providers, and with transparency duties for whoever publishes the text (EU AI Act, art. 50, marking of AI-generated text). There is no objective proof of a violation; the decision to use the feature is the operator's. Read the terms of each provider you use and keep your own disclosure obligations.

## Backends

The `RewriteBackend` contract (`service/src/modules/rewrite/backend.ts`) is replaceable: `rewrite({ text, intensity, timeoutMs, signal })` returns text, usage, cost and duration, or throws `RewriteBackendError` with a fallback reason.

**`llm` (native).** Any chat model configured in Routerly. Every model gets extra output budget for hidden reasoning. OpenAI reasoning models (o-series, gpt-5 and later) are called without `temperature` (they reject it) and with the lowest reasoning effort (`minimal`, `low` for o-series): at the default effort gpt-5-nano spent the whole budget on reasoning and returned nothing. Other models get `temperature` 0.7.

**watermarks-remover (MIT, HTTP service) evaluated, no adapter.** Its statistical layer (layer B) is itself an agent rewrite with an optional `rewrite_text.py` hook: it adds an HTTP service to run and secure, and no capability beyond the native `llm` backend, which already reaches local and OpenAI-compatible models through Routerly's budget, privacy and usage rules. Its deterministic layer (invisible characters) does not touch statistical marks. If a service backend is needed, implement `RewriteBackend` against it. `reflip` is only a baseline for evaluating quality.

## Evaluation status

Deterministic corpus checks (Italian and English, technical and generic, sensitive synthetic data, refusals, excluded cases) run in CI (`rewrite-corpus.test.ts`).

A reproducible benchmark lives in `scripts/rewrite-eval/`: `run.mjs` sends a JSONL corpus through a real installation (echo upstream, real rewrite pipeline, trace and usage) and reports fallback rate, latency p50/p95, cost and how much the wording changed; `synthid.py` generates samples with a SynthID-Text watermark under a key we control and scores them before and after the rewrite (detector, key and false positive rate are declared in its output). Results of 21/11/2026 (light intensity unless stated):

| Rewriter | fallback on corpus | rewrite latency p50 / p95 | cost per rewrite | controlled-key SynthID detected after an applied rewrite (90% before) |
|---|---|---|---|---|
| `openai/gpt-5-nano` | 8.8% | 1.0 s / 1.4 s | ~$0.00004-0.00007 | 88% (light), 56% (strong) |
| `anthropic/claude-haiku-4-5` | 20.6% | 1.2 s / 2.1 s | ~$0.0007-0.0012 | 0% (light and strong) |

What this means for operators: attenuation depends on how much the rewriter changes the wording. A model that makes minimal edits (gpt-5-nano at light changed 7% of the words) leaves the watermark detectable; choose a rewriter that rephrases, or `strong`. Answers that are skipped or fall back are delivered as they are, watermark included. False positives on unwatermarked text: 0/47 before and 0/49 after the rewrite. These results are on a key we control: Google's production SynthID, OpenAI `textGrain` and Claude's watermark stay **not verified**.

## Orchestrator candidates (ROUT-944)

When an answer comes from a candidate router of an orchestrator, the candidate's rewrite runs on it exactly as on a direct call to that candidate, with the candidate's own rewrite settings and its own usage record (attributed to the candidate, under the orchestrator). The orchestrator's own rewrite, if it has one, runs after on the rewritten text. Nothing is rewritten twice: the rewrite runs once per request for each router that has one configured.
