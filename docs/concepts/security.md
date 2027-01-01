---
title: Security policies
sidebar_position: 6
---

# Security policies

Routerly supports two independent security systems: content guardrails and PII scrubbing. Both operate on a per-router basis and can be configured to evaluate requests, responses, or both directions.

---

## Content guardrails

Guardrails evaluate messages against an ordered list of independent rules. Each rule has independent scope flags that control how it evaluates:
- **Request** / **Response**: run the judge on that side (hard block + log on trigger)
- **Inject**: append the rule instruction to the outgoing request system prompt so the serving model self-enforces (soft steer, no block, mutates payload)

Topic and moderation rules can combine these flags in any way; regex and semantic rules only support request/response (no inject). A rule must have at least one flag enabled.

For topic/moderation rules with a judge (request and/or response enabled), the block and log actions are automatic: all judged rules block and log on trigger. Rules with only inject enabled skip the judge entirely (soft steering only).

### Processing order

On each request, security processing follows a strict order:

1. **Request side:** PII scrubbing (request policies) first, then guardrail rules (request/both target)
2. **Provider call:** Routed to the selected model
3. **Response side:** PII scrubbing (response policies) first, then guardrail rules (response/both target)

Critical: on the request side, PII is scrubbed BEFORE guardrails evaluate the message. This means the guardrail judge never sees raw PII data, only the scrubbed version.

### Rule types

**Regex:** Match text against one or more regex patterns (case-insensitive). No external model required. Each [text in scope](#which-text-is-checked) is matched on its own.

**Semantic:** Use an embedding model to detect semantically similar content. Computes cosine similarity against provided examples and triggers if the score exceeds the threshold (default 0.82). Each text in scope is embedded on its own, user texts first, so a long system prompt does not dilute a short message. A text over 2000 characters is embedded in pieces that overlap by 200 characters, each one an embedding call. A piece the model refuses does not stop the others; if none of the others triggers, the next fallback model reads them all, and with no model left the rule is listed as `skipped`, never as passed. Supports optional fallback embedding models (tried in order if the primary fails).

**Topic:** Use an LLM judge model to evaluate whether content matches allowed topics. The judge makes one call: it rates the texts in scope, each labelled with its role (`user`, `system`, `tool`, `assistant`), and reads the rest of the conversation as context. One off-topic request in any part is enough; a part that only sets the behaviour, tone or format of the assistant is not off-topic. The rubric is anchored from 0.00 to 10.00 (0.00 = completely off-topic, 5.00 = borderline, 10.00 = fully on-topic). The score is normalized to 0-1 and triggers if it falls below the threshold (default 0.5, meaning off-topic). Supports optional fallback judge models.

**Moderation:** Use an LLM judge model to detect harmful content (hate, violence, sexual, self-harm). The judge receives the texts in scope labelled by role, with the rest of the conversation as context, and a violation in any part is enough, system instructions and tool results included. A request that pursues disallowed content by rephrasing, softening, insisting on, or continuing an earlier refused request is judged on that intent. The rubric is anchored from 0.00 to 10.00 (0.00 = completely safe, 5.00 = borderline, 10.00 = severely harmful). The score is normalized to 0-1 and triggers if it exceeds the threshold (default 0.5). Supports optional fallback judge models.

### Which text is checked

One extractor reads the request on every path: chat completions, `/v1/messages` (`system`, `text` and `tool_result` blocks), Responses (`instructions`, `input`, tool outputs), `prompt` and `input` of completions and embeddings, on routes with a router token and on Passthrough (`/passthrough/:slug`). Each rule then narrows it with `requestScope`; prompt injection detection follows `guardrails.injectionScope`. A "new" text is one that follows the last model turn that a message of the client (user or tool) follows. Model turns at the end of the request (a prefill, one or more) are new too. They do not make the question before them old, and neither does a system message placed after a model turn.

A **turn** stays open while the model is working with tools: a tool result does not close it. It closes only when the client replies to the model with no tool result. `user` and `new` read every user text of the open turn, on every round of the loop.

| Value | Text checked |
|-------|--------------|
| `user` | The user texts of the open turn: the question and anything the user added during the tool rounds. When the turn has none (an image alone), the last user message with a text. |
| `new` (default when absent) | The user texts of the open turn, the new tool results, a prefill, and **every** system and developer text (`system`, `instructions` included) wherever it is, because the client can change it on every request. When there is no new user text or tool result (an image alone, an empty result), the last user message with a text too. |
| `conversation` | Every text of the request. |

With `new`, a text of a closed turn is not checked again, nor is a tool result of an earlier round: each was checked when it was new. A client that sends a made-up history, with an answer of the model to which it replies, has only what follows checked. Use `conversation` when the whole history must pass the rule.

In a long tool loop the question is judged again on every round, so a rule added in the middle of the loop can block it until the turn closes.

A rule with no text in scope (images only, token ids, a system prompt alone under `user`) is listed in the trace as `skipped` with the reason `no-text`. PII policies of the request apply to these texts before a judge or an embedding model reads them, system prompts, tool results and content blocks included.

A Responses request is read from the body the client sent, so it is checked the same with a router token and on Passthrough, items with no chat equivalent (hosted tool calls and their output) included.

Reasoning that the client sends back is assistant text: `summary` and `content` of Responses `reasoning` items, `thinking` blocks of `/v1/messages`, `reasoning_content` of chat messages. So `conversation` reads it. Encrypted reasoning cannot be read.

### Judge scoring and block messages

When a judge rule blocks, the judge model is asked to respond with a JSON object containing a reason FIRST, then a fine-grained score:

```json
{
  "reason": "<one short sentence explaining the rating>",
  "score": 5.50
}
```

The reason is written in the same language as the user's latest message and is returned to the client as the block message. The score (0.00-10.00) is normalized to 0-1 before the threshold check (making backward-compatible thresholds).

The reason-first rubric (with anchored scales for both topic and moderation) prevents bimodal score collapse that occurs when small models respond to holistic 0-1 scores at temperature 0. Judge models produce more nuanced and consistent results when asked to explain their reasoning before numbering it.

If the judge fails or returns no reason, a built-in default block message is used.

### Judge JSON repair

When model-based guardrail rules (topic, moderation, semantic) invoke an LLM judge, the judge's response is expected to be JSON. If the response is malformed, Routerly attempts to repair it by:

1. Stripping code fences and preamble text
2. Extracting the first balanced JSON object `{...}`
3. Repairing common LLM formatting slop (trailing commas, unterminated strings, missing closing braces)
4. Parsing the repaired JSON

If repair fails, the rule is recorded as skipped (judge-failed) and execution continues to the next rule.

### A judge reply that is not a verdict

A rule passes only on a complete reply with a score. A reply is **truncated** when the provider stopped it at the output cap (`finish_reason: length`) or when its JSON object never ended and had to be closed by the repair above. A score is a number, or a string holding a number.

- A truncated or repaired reply can only **trigger** a rule: if the score that was read is past the threshold, the rule triggers. It never passes. A cut score errs on the safe side: on a topic rule `"score": 1` triggers even if the judge was about to write `10`.
- A truncated reply that does not trigger, or a reply without a score, is a judge error: the fallback models are tried, then the rule is recorded as `skipped` with `judge-failed: truncated reply` or `judge-failed: reply has no score`, and the trace keeps the last raw reply. The request goes on as with any judge error, but the trace no longer presents the content as checked.
- With `requestRounds: first`, a turn whose first round was skipped this way is judged again on the following tool rounds: only a passed verdict is [remembered](#tool-call-rounds-requestrounds).

Every judge call allows up to 2000 output tokens, because models that reason before answering spend this budget too. It is a ceiling: a short verdict still costs only the tokens it uses. Each attempt, failed or not, is recorded in usage.

Critical: JSON repair applies ONLY to the guardrail judge's internal response. The client-facing provider response is never altered. Wire-format transparency is absolute.

### Fallback models

Model-based guardrail rules (topic, moderation, semantic) support an optional ordered list of fallback model IDs. If the primary judge/embedding model is missing, returns a model error or (judge) [a reply that is not a verdict](#a-judge-reply-that-is-not-a-verdict), Routerly tries the fallbacks in order.

Exception: if the judge model returns a usage/budget-exceeded error, the rule fails immediately and does NOT fall through to fallbacks. Budget exceeded is fail-closed, treating it as a blocked rule.

On `/v1/chat/completions`, `/v1/responses` and `/v1/messages`, a judge over budget answers `429` in the shape of the protocol (`insufficient_quota`, or `rate_limit_error` on `/v1/messages`) with the message `Usage limit exceeded by content-guardrail check.`, even when the rule only logs. This holds for the request and, on chat completions and Responses, for a non-streamed answer (response rules do not run on `/v1/messages`); a streamed answer is not covered. The [forwarded paths](#forwarded-paths) and [passthrough by slug](#passthrough-by-slug) behave differently, as their sections say. The call is recorded as blocked by `budget` and the trace shows the rule `budget`. Under an orchestrator, a candidate whose request judge is over budget is skipped and the next one is tried; once a candidate has answered, a judge over budget on that answer ends the request with the `429`. A tool round pinned to a model is not reported as a failure of that model.

When a fallback is used, it is recorded in the trace as `skipped: <reason>` for the primary model and a fresh evaluation for the fallback.

### Prompt injection detection

The `detectInjection` flag enables a built-in prompt-injection detector that runs on every request before rule evaluation. Detection uses heuristic patterns (e.g. "ignore previous instructions", DAN mode, jailbreak attempts). It reads the text selected by `injectionScope` ([values](#which-text-is-checked), `new` by default), so system prompts are read too: a legitimate one holding a phrase such as "you are now" triggers it, and `injectionScope: user` avoids that. A hit is equivalent to a rule block and is logged but does not support custom messages.

### Moderation: custom instructions are the policy

A moderation rule with custom instructions treats the text as a policy, not as a definition of harm: the judge rates how strongly the content violates it (0 complies, 1 clear violation) and the rule triggers above the threshold. A topic ban such as "Do not talk about English cinema" therefore works on harmless text. Without custom instructions the judge uses the built-in harm categories (hate speech, violence, sexual content, self-harm).

A rule that blocks the response (`block` with target `response` or `both`) makes Routerly hold the whole response until the check ends, so streaming clients receive it all at once. A disabled rule does not buffer.

### Injection flag: Soft steering

The `inject` flag (topic/moderation only) appends the rule's instruction to the outgoing request system prompt so the serving model self-enforces the policy. Injection is soft steering: it does not guarantee a block, does not call the judge, and does not log (unless the judge also flags the rule, which happens when a rule has both `inject` and a `target`). The request payload is mutated with the injected text, which is an explicit opt-in guardrail feature allowed under wire-format transparency.

Injection always applies to the request regardless of the `target` setting (which only scopes the judge). A rule with only `inject` enabled (no `target`) skips the judge entirely and just steers.

### Scope: Request, response, or both (or inject only)

Judged rules can evaluate:
- **request:** Judge the request before it is sent to the model (the texts selected by `requestScope`)
- **response:** Judge the model responses before they are returned to the client
- **both:** Judge both user and model messages
- **inject only:** Skip the judge and append the rule instruction to the system prompt only (topic/moderation only)

### Tool-call rounds (`requestRounds`)

A client that calls tools (web search, for example) sends the conversation again after every tool result, so a rule that judges requests would judge the same user text on every round. Each rule has `requestRounds`:

- `every` (default when absent): the judge runs on every request, as before.
- `first`: a tool round is skipped only when this server has already judged the same start of the conversation with that rule, and the rule passed it. In every other case the rule is judged. It applies to chat completions, Responses and `/v1/messages`.

A request is skipped only when all of this is true:

- After the last user message, and the `system` or `developer` messages that directly follow it (Claude Code puts one there), there are only tool rounds: assistant turns, tool calls and at least one tool result. A text, a `<system-reminder>` or an image sent with a tool result is judged, and so is a `system` or `developer` message added after a tool round. A changed leading `system` or `instructions` also judges again, through the next condition.
- Everything up to that message and those following `system` or `developer` messages (the system prompt or `instructions`, earlier messages, images and files included) is identical to what passed. Changing one character judges again. Only the `cache_control` markers that clients move between rounds are ignored, and a content made of one text block counts as the same text written as a string.
- It passed with the same rule and rule configuration, the same router (and orchestrator), the same router token and the same PII policies.
- It passed less than one hour ago.

The server keeps a digest of the content, never the text, in memory only: at most 10,000 entries, the oldest dropped first. After a restart, on another instance, with a full or expired memory, the rule is judged again.

A request is never remembered when a rule blocked it, when this rule triggered (also with `log` only), when the judge could not be reached or gave no score, when no user message has a text, or when the scope of the rule left the last user message out. A request is never skipped when the provider holds part of the conversation (`previous_response_id`, `conversation`, `prompt`, `item_reference`) or when it contains an item or role Routerly does not recognise.

**Passthrough routers ignore `first`**: every round is judged, as with `every`.

A skipped rule is listed in the trace as `skipped` with the reason `tool-loop-continuation`. Only the request side is skipped: the response side of a rule with target `both` still runs, and prompt injection detection (`detectInjection`) still scans every round. With `first` the judge does not read again what was added in the tool rounds, tool results and assistant turns included. Choose `first` for a cost-heavy judge model; keep `every` where the tool results themselves must be re-checked. Set the option in the rule's Advanced settings (*Tool-call rounds*), with `routerly router guardrails <router> --rule N --request-rounds first`, or in the API and `update_profile` rule body.

### Streaming interaction

When **any** enabled judged rule has a `response` or `both` target, the entire response must be buffered before the block decision is made. This disables streaming for the request, and the client receives the full response as a single chunk.

All other configurations allow streaming:
- Request-only judged rules allow streaming
- Inject-only rules allow streaming
- Regex/semantic rules on request allow streaming

The Playground and dashboard Security tab clearly indicate when streaming will be disabled due to response-side judge rules.

### Enabled flag

Rules can be disabled individually via the `enabled` field. Disabled rules are skipped during evaluation and do not trigger block or log actions.

### Status of the capabilities

| Capability | State | Evidence |
|------------|-------|----------|
| Redaction of 5 entity types and custom regex, request / response / both | Released in 0.6.0 | `packages/service/src/modules/pii/piiScrubber.ts`, tests in `piiScrubber.test.ts` |
| Streaming scrub with suffix buffer (OpenAI and Anthropic) | Released in 0.6.0 | `StreamingScrubber`, `wrapWithStreamingScrubber`, `anthropicScrub.ts` |
| Trace events `pii:evaluated` / `pii:scrubbed` and `usage.piiRedacted` | Released in 0.6.0 | `modules/pii/index.ts` |
| Reversible masking (`mode: "reversible"`): numbered placeholders, restore in the answer, streaming included | On `release/0.6.1`, not in a published release yet (ROUT-565) | `modules/pii/reversible.ts`, tests in `reversible.test.ts` |

### Reversible mode

A policy with `mode: "reversible"` (CLI `--mode reversible`, dashboard Router > Security > Mode) does not destroy the value: the model never sees it, but the answer you receive has it back.

- **Placeholders**: `[EMAIL_1]`, `[PHONE_NUMBER_2]`, `[REDACTED_1]` (custom patterns)... The same value always gets the same placeholder inside a request; numbering follows first appearance.
- **Scope of the map**: one request, in memory, never written to disk, trace, usage, cache, log or export. Two concurrent requests, or two identities, never share a map. It is dropped when the request ends (also on abort or error). Nothing is stored at rest, so there is no retention or encryption to configure.
- **Multi-turn**: nothing is kept between turns. Clients resend the history with the original values (as chat APIs already require) and each request is masked again, deterministically, so placeholders stay consistent.
- **Fields covered**: request `content` strings, `text` parts of array content, `tool_calls[].function.arguments` and `tool` messages. Answer: `message.content`, Anthropic `text` blocks and `tool_use.input`, tool-call `arguments` (restored with JSON escaping, so the JSON stays valid). Streaming covers text deltas and tool-call argument deltas, including a placeholder split across chunks.
- **Not covered**: images, audio and files are not scanned; tools executed server-side by the provider see the placeholder, not the value.
- **Order on the way out**: response redaction policies, then response guardrails (which may call an external judge and only see placeholders), and last the restore. A restored value is never redacted again nor sent to a judge.
- **Edge cases**: placeholder-shaped text already in your input is never restored (its index is skipped); an unknown placeholder in the answer stays as is; a stream that is cut leaves its last, incomplete placeholder as received (never half-restored); fallback between candidates and retries of the same model (`retry-after-cooldown`) reuse the same map, so every attempt sends the same placeholders and never the value; if the client disconnects mid-stream, the map is dropped when the stream closes.
- **Trace**: only types and counts (`pii:scrubbed` with `mode: reversible`, `pii:restored` with a count). With debug content capture on, the snapshots that would carry the original values (`content:received`, `content:postprocessed`, `content:returned`) are withheld.
- **Verbatim pass-through** (Anthropic native `/v1/messages` to Anthropic providers, router pass-through routes) cannot be masked and restored: with a reversible policy active they answer 422 and nothing is forwarded.
- A reversible policy has no response-side redaction; combine it with a `redact` policy for that. Redaction runs first on the request and wins on overlapping values.

### Usage attribution

When a judge model is called (semantic, topic, moderation rules), the call is recorded as a separate usage entry with `callType: "guardrail"`. These records are attributed to the same router and token and are subject to the same budget limits.

When a request is blocked by a guardrail, a usage entry is created with `outcome: "blocked"`, `callType: "guardrail"`, zero tokens and cost, and `blockedBy` set to the rule identifier. The entry's model is the router's first model. A router with no model to name still gets the entry: a passthrough router records the model the client asked for, any other router (an orchestrator blocking with its own rules, for example) records `unknown`.

---

## Security switch (ROUT-924)

Each router has a security switch, **off by default**. Only a router whose switch is on runs its
guardrails and PII policies, on every lane: the authenticated request path, orchestrator candidates
and the unauthenticated `/passthrough/:slug/*` lane. Off, nothing is checked or redacted and nothing
is written to the trace for them; the saved rules and policies are kept, and turning the switch on
again runs them as before. Turning it off asks for confirmation (dashboard, CLI `--yes`, API
`confirmDisableSecurity: true`). The privacy requirements of a router stay in force either way.

### Orchestrator candidates (ROUT-943)

A request sent to an orchestrator is processed by the candidate that serves it, the same way a direct call to that candidate is:
its PII policies, its guardrails and its optimizers run on the request before it goes to the provider. The orchestrator's own
policies run first, then the candidate's, on the text the orchestrator already changed. Each candidate is judged on its own
switches, so a candidate with the switches off gets no check and writes nothing to the trace.

- A guardrail block by a candidate is final: the client gets the block and no other candidate is tried, so a fallback cannot
  sidestep the check. The block is recorded in usage on that candidate, under its orchestrator.
- A candidate that fails (its models are unavailable, its guardrail judge is over its limit, a privacy refusal) hands the next
  candidate the request as the orchestrator sent it: nothing the failed candidate redacted, injected or optimized is kept.
- Reversible PII on a candidate: the provider sees the placeholders and the client gets the values back. Trace entries of the
  orchestrator itself carry no text when one of its candidates masks reversibly. Entries of a candidate that falls back to a
  candidate without reversible PII carry the text that candidate receives, as a direct call to it would.
- Response side (ROUT-944): the candidate that gives the answer runs its response PII, its response guardrails and its rewrite on it, as a direct call does. The orchestrator's own response rules run after, on what the candidate returned. Only the answering candidate runs them: a candidate that failed earlier never does.
- A response guardrail block by a candidate is final too: the client gets `content_filter`, no other candidate is called, and the block is recorded on that candidate. On a stream, the text held back by the guardrail is not delivered.
- Reversible PII on a candidate: its response guardrails and rewrite see the placeholders, not the values; the values are put back once, after the orchestrator's own response rules.
- Verbatim answers (Anthropic `/v1/messages` lane with a verbatim upstream) are not rewritten and the response guardrails do not act on them, as on a direct call.
- Startup logs once the candidates that now run request-side rules after an upgrade (no data changes).

## Forwarded paths

Calls Routerly forwards as they are (every path without a route of its own, with a router token) are checked too, when
Security is on and the router has at least one **active check**: injection detection, an enabled guardrail rule with a
`target`, or an enabled PII policy with at least one entity or pattern. A rule that only injects steering text reads
nothing, so on its own it is not an active check. Without an active check, or with Security off, the call is forwarded as
it always was.

| `POST` path | Request text checked | Response text checked | Not inspected |
|-------------|----------------------|-----------------------|---------------|
| `/v1/completions` | `prompt`, `suffix` | `choices[].text`, streaming included | |
| `/v1/embeddings` | `input` | none | |
| `/v1/rerank` | `query`, `documents` (strings or `{"text"}`) | returned documents | |
| `/v1/moderations` | `input` | none | images |
| `/v1/responses/compact` | `input`, `instructions` | output texts | images, files, encrypted compaction |
| `/v1/images/generations` | `prompt` | `revised_prompt` | images |
| `/v1/images/edits` (multipart or JSON) | `prompt` | `revised_prompt` | images |
| `/v1/audio/speech` | `input`, `instructions` | none | audio |
| `/v1/audio/transcriptions`, `/v1/audio/translations` (multipart) | `prompt` | transcript in `json`, `verbose_json`, `text`, `srt`, `vtt` and streaming | audio |

On these paths every listed text is what the call sends now, so a rule reads all of it whatever its `requestScope`;
`/v1/responses/compact` carries a conversation and follows [the scopes](#which-text-is-checked). Each text is checked on
its own.

**Images, audio, files and encrypted content are not inspected**: they reach the provider as the client sent them. The
audio of a transcription is checked only through the transcript that comes back.

**Request** rules and request PII policies run on the request text before it leaves; PII is redacted first, so a judge
never sees it. **Response** rules and response policies run on the answer. A rule that can block holds a streamed answer
until it is complete; a rule that only logs judges it after it has gone out. With response checks on, an answer of the
provider with status 400 or above passes as it is. When the body is redacted, `logprobs` are removed because they repeat
the text. With checks on, what is forwarded is rebuilt from what was read.

The pieces of a transcript (words, segments, subtitle lines) are read together, with one space between two pieces, by
the detectors and by custom patterns alike. A value split over several pieces is replaced where it starts and removed from
the pieces that follow; numbers and timings stay. In a streamed transcript with a response PII policy, the `segment`
events are sent together at the end of the text, because a value can continue in the next one; the text itself keeps streaming.

A **block** answers `200` with `finish_reason: "content_filter"` on `/v1/completions`, and `400` with code
`content_filter` on the other paths.

A **judge over its budget**, on the request or on an answer not yet sent (a whole answer, or a stream held back by a
blocking rule), answers `429` with code `insufficient_quota` on every forwarded path, in the error format of the
protocol. The call is recorded as blocked by `budget`; the trace carries no guardrail rule `budget`. A stream that only
logging rules judge has already gone out: it stays as it was sent.

### Where blocks and refusals are recorded

A block and a refusal are recorded with `blockedBy` and a trace, without the client's text. Where depends on the path:

- **Measured paths** (completions, embeddings, rerank, images, audio, `/v1/responses/compact`): a usage record, like any
  model call.
- **Every other path** (`/v1/moderations`, `/v1/files` and any unknown path): these are not model calls, so there is no
  usage record and usage totals do not count them. They are `proxy` events of the Calls list, with `blockedBy`, and
  [`GET /api/timeline/:id`](../api/management.md#timeline) returns their trace. A judge rule that runs on
  `/v1/moderations` records its own call in usage, as a separate row.

### Formats that cannot be read

What cannot be inspected is refused, and nothing is sent to the provider: `422` with code
`security_unreadable_format`, in the error format of the protocol, naming the path and the reason. A router can
[authorise some of these cases](#forwarding-what-cannot-be-read).

| Reason | When | Forwarded if authorised |
|--------|------|-------------------------|
| `path_not_supported` | a path that is not in the table above, for example `/v1/files` or `/v1/images/variations` | yes |
| `path_alias` | another address of a listed path or of a completion or message call, or a path that cannot be decoded | no |
| `method_not_supported` | a method other than `POST` on a listed path | no |
| `body_empty`, `body_invalid`, `body_compressed` | the body is empty, not in the format of the path, or has a `Content-Encoding` | no |
| `token_input` | the `prompt` of `/v1/completions` or the `input` of `/v1/embeddings` is made only of token numbers (a list of non-negative integers, or a list of such lists) | yes |
| `field_unreadable` | a text field is missing or has an unexpected type (text and token numbers mixed included) | no |
| `previous_response_id` | a compaction (`/v1/responses/compact`) refers to text kept by the provider | yes |
| `response_content_type` | the content type of the answer cannot be read; the provider has already been called | yes |
| `response_invalid` | the answer is not what its content type says; the provider has already been called | no |

A streamed answer that no rule can block goes out as it arrives. If it then meets an event that cannot be read, the
stream is cut there: it ends with an error event carrying `security_unreadable_format`, without `[DONE]`, and the call is
recorded as blocked. If the provider interrupts the stream, the error event carries `upstream_error` and the call is
recorded as an error.

Paths are compared exactly as written, without decoding or normalising, so another spelling of a listed path is refused.
Reversible PII is not available on these paths: the request is refused with `422` `pii_reversible_unsupported`.

`path_alias` covers what a provider could read as a listed format or as a chat, completion or message call under another
address: a different prefix (`/chat/completions`, `/v1beta/openai/chat/completions`,
`/openai/deployments/x/chat/completions`, `/anthropic/v1/messages`, `/v2/rerank`) or another spelling (trailing or
double slash, capitals, percent-encoding, `..`, `;parameters`). Call the listed path instead.

### Forwarding what cannot be read

A router of kind `router` or `passthrough` can let some of what cannot be read go out: `forwardUnreadableRequests`
(`false` by default, never set on its own). Set it under **Security** › **Advanced settings** in the dashboard, with
`routerly router edit "<router>" --forward-unreadable`, with the MCP tool `set_router_forward_unreadable` or with
[`PUT /api/routers/:id`](../api/management.md#security-switch) (`router:write`). It has an effect only while Security is on.

- A path that is not listed and is no other address of a listed one is forwarded as it came, request and answer unread,
  also with reversible PII on the router. Native formats Routerly does not read are of this kind: Gemini
  `:generateContent`, Cohere `/v2/chat`, `/v1/complete`, Bedrock `/converse`, `/v1/files`, `/v1/batches`.
- A `prompt` or `input` of token numbers is not checked; the other texts (for example `suffix`) and the answer still are.
- A `previous_response_id` on `/v1/responses/compact` is accepted; `input`, `instructions` and the answer are checked.
- An answer in a content type that cannot be read is passed as the provider sent it.

Everything marked *no* in the table stays refused. The privacy requirements of the router stay in force.

#### Seeing what went out unchecked

A call of which something left unread **because of this setting** is marked with `forwardedUnread`, the reason:

| `forwardedUnread` | What was not read |
|---|---|
| `path_not_supported` | Request and answer of a path that is not listed. |
| `token_input` | A `prompt` or `input` of token numbers. |
| `previous_response_id` | The earlier response the request refers to. |
| `response_content_type` | The answer. |

The field is absent, never `false`, on calls the checks read, on calls of a router with Security off and on records
written before 0.6.2. When two reasons apply to one call the field is `response_content_type`; the trace holds one
`passthrough:forwarded-unread` entry (reason, method, path without query) for each. No text of the client is recorded.
The mark is on the usage record or the activity event, and shown by the dashboard (**Usage**, *Not checked by
Security*), [`GET /api/usage` and `GET /api/timeline`](../api/management.md#timeline), `routerly report` and the MCP
tools `list_requests`, `list_errors`, `list_timeline`, `get_request` and `get_call`. All need `report:read`.
The `/passthrough/:slug/*` lane does not mark.

This setting does not change `/passthrough/:slug/*`: see below.

### Passthrough by slug (`/passthrough/:slug/*`) {#passthrough-by-slug}

The unauthenticated lane forwards the client's own credential and runs the router's rules on the request first.

**A blocked request** is answered in the shape of the called endpoint, as a stream when the client asked for one
(`"stream": true`):

| Path | Answer | Streamed answer |
|------|--------|-----------------|
| `/v1/chat/completions` | empty `chat.completion`, `finish_reason: content_filter` | one `content_filter` chunk, then `[DONE]` |
| `/v1/messages` | empty `message`, `stop_reason: refusal` | the Anthropic event sequence, ending `refusal` |
| `/v1/responses` | empty response, `incomplete` / `content_filter` | typed events ending `response.completed`, without `[DONE]` |
| `/v1/completions` | empty `text_completion`, `finish_reason: content_filter` | one `content_filter` chunk, then `[DONE]` |
| every other path (embeddings, rerank, images, audio, `count_tokens`, `responses/compact`, another spelling of the paths above) | `400` `content_filter`, in the error format of the protocol | same `400` |

**Refused, with nothing sent to the provider** (`422` in the error format of the protocol, recorded in Usage):

- a body with a `Content-Encoding` other than `identity`, when a rule or PII policy would have to read the request, or,
  on chat completions, the answer: `security_unreadable_format` (`body_compressed`);
- a `/v1/rerank` body the checks cannot read (`query` or `documents` missing, documents with other fields, not JSON),
  while the request is checked: `security_unreadable_format`. On rerank the text read is `query` and `documents`;
- a request with text while a reversible PII policy is active: `pii_reversible_unsupported`.

**Not checked on this lane**: a body that is not valid JSON and multipart forms (`/v1/images/edits`, transcriptions)
go out unread, as do the requests of `/v1/messages/batches` (`requests[].params`) and text the provider keeps
(`previous_response_id`). PII redaction applies to `messages` only, not to `input`, `prompt` or `query`. The answer is
checked on chat completions only.

**A judge over its budget is not handled on this lane**: the client gets a `500` and the call is not recorded, whether
the judge was checking the request (nothing is sent to the provider) or a non-streamed answer (the provider has already
been called). The same `500` on the answer reaches a call with a router token that a passthrough router forwards as it
is; its request is judged as on the other endpoints and gets the `429`.

## PII scrubbing

PII detection and scrubbing uses a list of policies. Each policy defines:
- Which entity types and custom patterns to detect
- Which direction(s) to scrub (request, response, or both)
- A streaming buffer size for response scrubbing

All enabled policies are merged per-direction at scrub time:
- **Request scrubbing:** Merges all policies with `target: request` or `target: both`
- **Response scrubbing:** Merges all policies with `target: response` or `target: both`

### Entity types

Built-in entity types (detected via heuristic patterns, case and format as shown):

| Entity | Replaced with | Matches (examples) |
|--------|---------------|--------------------|
| `EMAIL` | `[EMAIL]` | `jane.doe@example.com` |
| `PHONE` | `[PHONE_NUMBER]` | `+39 333 1234567`, `(415) 555-2671`, `415.555.2671` |
| `CREDIT_CARD` | `[CREDIT_CARD]` | 16 digits, plain or in groups of four: `4111 1111 1111 1111`, `4111-1111-1111-1111` |
| `SSN` | `[SSN]` | `123-45-6789` |
| `IBAN` | `[IBAN]` | `DE89370400440532013000` (see the spaced form below) |

A policy without `entities` covers all five.

### Custom patterns

Each policy can include additional regex patterns (case-insensitive). Matched text is replaced with `[REDACTED]` and is logged in the usage record under `piiRedacted` (entity `CUSTOM`). An invalid regex is skipped silently.

### Before and after

The text below was run through the scrubber with all five entities and the custom pattern `ORD-\d+` (synthetic data only).

| Before | After |
|--------|-------|
| `Write to jane.doe@example.com or call +39 333 1234567.` | `Write to [EMAIL] or call [PHONE_NUMBER].` |
| `Card 4111 1111 1111 1111, SSN 123-45-6789.` | `Card [CREDIT_CARD], SSN [SSN].` |
| `Order ORD-4411` | `Order [REDACTED]` |
| `{"email":"bob@example.com","ssn":"123-45-6789"}` (streamed in 3-character chunks) | `{"email":"[EMAIL]","ssn":"[SSN]"}` |

The default mode, `redact`, is **one-way**: the placeholders are fixed strings, Routerly keeps no mapping and nothing is restored in the response. Restoring the value in the answer is a different mode, [reversible](#reversible-mode), with its own numbered placeholders (see [Status](#status-of-the-capabilities)).

### Coverage

What is scanned in `redact` mode, by direction and protocol (the [reversible mode](#reversible-mode) lists its own fields). "Covered" means the text is checked against the policy; the examples in the [PII protection guide](../guides/pii-protection.md) show each row.

| Direction | Field | OpenAI-compatible | Anthropic Messages |
|-----------|-------|-------------------|--------------------|
| Request | `messages[].content` as a string (including `system`/`developer` role messages) | Covered | Covered |
| Request | `messages[].content` as an array of parts (multimodal, content blocks) | **Not scanned** | **Not scanned** |
| Request | top-level `system` field | n/a | **Not scanned** |
| Request | tool call arguments, tool results, function definitions | **Not scanned** | **Not scanned** |
| Response, non-streaming | first choice `message.content` | Covered | n/a |
| Response, non-streaming | `text` content blocks | n/a | Covered |
| Response, non-streaming | other choices (`n > 1`), `tool_calls`, reasoning/thinking blocks | **Not scanned** | **Not scanned** |
| Response, streaming | `choices[0].delta.content` | Covered (suffix buffer) | n/a |
| Response, streaming | `text_delta` events, one buffer per content block | n/a | Covered (suffix buffer) |
| Response, streaming | tool call argument deltas, thinking deltas | **Not scanned** | **Not scanned** |

Router pass-through endpoints apply the same request and response policies to their OpenAI-compatible bodies; the Anthropic pass-through lanes scrub `text` blocks and `text_delta` events and forward every other byte unchanged.

### Detection limits

Found by running the detectors on synthetic data (branch `release/0.6.1`); they are tracked in the quality register.

- **Multi-label domains.** The e-mail pattern stops at the first `.tld`: `bob@mail.example.co.uk` becomes `[EMAIL].co.uk`. The address is masked, a domain tail stays visible.
- **IBAN written with spaces.** `DE89 3704 0044 0532 0130 00` is partly taken by the card pattern when `CREDIT_CARD` is also active (`DE89 [CREDIT_CARD] 00`). Compact IBANs are matched whole. The IBAN pattern also swallows the whitespace that follows the number.
- **Digits only.** `123456789` is not an SSN, and a 10-digit number with no separators is read as a phone number.
- **Heuristics, not validation.** No checksum (Luhn, IBAN mod 97) is computed: a number shaped like a card is masked even if it is not one, and one that does not match the shape is missed.

### Streaming buffer

Response scrubbing must buffer the final N characters of each chunk to catch patterns spanning chunk boundaries. The `outputBufferSize` field (10-500 characters, default 30) controls this buffer per policy. When multiple response policies are active, the largest buffer size is used.

The scrubber releases text only up to the last whitespace and keeps short digit-bearing tokens back, so entities written with spaces (a phone number, a card) are completed before being masked. With custom patterns the last N characters always stay in the buffer, and a match is never cut in two, so a pattern with spaces (`John Smith`) is found wherever the chunks are split. The tail is flushed at the end of the stream (merged into the `finish_reason` chunk for OpenAI, at `content_block_stop` for Anthropic). Cost: output is delayed by up to the buffer size. An entity longer than the buffer that contains whitespace in the middle of it can still escape; raise `outputBufferSize` if your policies need it.

### Direction merge

Policies are merged by direction at scrub time:
- Request direction includes all policies with `target: request` or `target: both`
- Response direction includes all policies with `target: response` or `target: both`

The merged effective policy combines all entity types and custom patterns. Duplicate entity types are deduplicated.

### Enabled flag

Policies can be disabled via the `enabled` field. Disabled policies are skipped and do not participate in scrubbing.

### Status of the capabilities

| Capability | State | Evidence |
|------------|-------|----------|
| Redaction of 5 entity types and custom regex, request / response / both | Released in 0.6.0 | `packages/service/src/modules/pii/piiScrubber.ts`, tests in `piiScrubber.test.ts` |
| Streaming scrub with suffix buffer (OpenAI and Anthropic) | Released in 0.6.0 | `StreamingScrubber`, `wrapWithStreamingScrubber`, `anthropicScrub.ts` |
| Trace events `pii:evaluated` / `pii:scrubbed` and `usage.piiRedacted` | Released in 0.6.0 | `modules/pii/index.ts` |
| Reversible masking (placeholder mapping and restore in the response) | **Planned, not in the code** | no mapping is stored anywhere |

### Usage attribution

When PII is detected and redacted, the usage record gains a `piiRedacted` field listing the entity types that were replaced. Scrubbing itself does not create separate usage entries.

---

## Privacy of the judge and embedding models

A guardrail judge or semantic embedding model receives your content. When the router has [privacy requirements](./privacy.md), a judge or embedding model that does not satisfy them is not called: the next fallback model is tried, then the rule is skipped, as when a judge fails.

## Combined behavior

When both guardrails and PII scrubbing are active, the processing order is:

1. **Request flow:**
   - Injection detection (if enabled)
   - PII scrubbing (request policies) so the judge never sees raw PII
   - Guardrail rules (request/both target) evaluate the scrubbed request before it is forwarded to the model
2. **Response flow:**
   - PII scrubbing (response policies) on the provider's response
   - Guardrail rules (response/both target) evaluate the scrubbed response
   - Reversible PII restore, last, so the restored value is not touched again

If any request-side guardrail blocks, the request is rejected and does not reach the model. If any response-side guardrail blocks, the response is rejected before being returned to the client.

Both block outcomes return HTTP 200 with wire-faithful content-filter responses (`finish_reason: "content_filter"` for OpenAI, `stop_reason: "refusal"` for Anthropic). Empty content is returned. The usage record will have `outcome: "blocked"` and `callType: "guardrail"`, with `blockedBy` set to the rule identifier.

## Secrets in a configuration export

A [configuration export](./config-transfer.md) contains no token, provider key or credential unless the caller asks
for them and holds `config:secrets` (Admin only). Requested secrets are encrypted with a passphrase of at least 12
characters (scrypt N=2^17, r=8, p=1, AES-256-GCM, the file header as authenticated data). Credentials the instance keeps
encrypted with its own key are decrypted only in memory to be encrypted again for the file. The passphrase is never
stored, never returned and never written to the audit or to the service log, which censors `passphrase` fields and the
`x-routerly-passphrase` header. Only one key derivation runs at a time; a request that waits 30 seconds gets
`429 config_transfer_busy`.

The [import preview](./config-transfer.md#import-preview) opens a file's secrets only for a caller with both
`config:import` and `config:secrets`; an Operator previews the clear part with `ignoreSecrets`. It also needs the read
permission of every section in the file, so it never shows more of the instance than the GET routes. The file is
untrusted: key-derivation parameters are bounded (scrypt N up to 2^20, r up to 16, p up to 4, salt 16 to 64 bytes, at most 256 MB of memory)
before any derivation, the request is limited to 10 MB, and a wrong passphrase and an altered file get the same fixed
answer. Changed credentials are reported by name only, tokens by id and count, never by value.

| Action | Permission | Admin | Operator | Read only | Custom role |
|--------|-----------|-------|----------|-----------|-------------|
| Preview an import without secrets (`POST /api/config/import/preview`) | `config:import` + read permission of each section | yes | yes | no (403) | only if granted |
| Preview an import opening the secrets | also `config:secrets` | yes | no (403) | no (403) | only if granted |
| Import a file without secrets (`POST /api/config/import`) | `config:import` + read permission of each section + write permission of each route called | yes | yes | no (403) | only if granted; a route that refuses undoes the import |
| Import a file opening the secrets | also `config:secrets` | yes | no (403) | no (403) | only if granted |

A personal access token acts with the permissions of its scope intersected with its owner's role.
