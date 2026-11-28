---
title: PII protection
description: What Routerly's PII scrubbing does today, with examples, what it does not cover, and and how redaction differs from the reversible mode.
---

# Protecting personal data with PII scrubbing

Routerly can mask personal data in the text that goes to a model and in the answer that comes back. This guide says exactly what is protected (released in 0.6.0, plus what is on the `release/0.6.1` branch), shows real before/after output, and lists what is **not** covered. Read it before you rely on the feature for a compliance requirement.

## What it is, and what it is not

- **Redaction.** A detected value is replaced by a fixed placeholder (`[EMAIL]`, `[PHONE_NUMBER]`, `[CREDIT_CARD]`, `[SSN]`, `[IBAN]`, or `[REDACTED]` for your own patterns).
- **One-way (`mode: "redact"`, the default).** Routerly keeps no mapping between a placeholder and the original value, so nothing can be restored in the answer. If the model replies "I wrote to [EMAIL]", the client sees `[EMAIL]`.
- **Reversible (`mode: "reversible"`).** The model sees numbered placeholders (`[EMAIL_1]`) and the answer you receive has the originals back. The map lives in memory for one request only. It is on the `release/0.6.1` branch and not in a published release yet.

| Capability | State |
|------------|-------|
| 5 built-in entities + custom regex, request / response / both | Released (0.6.0) |
| Streaming scrub with a suffix buffer, OpenAI and Anthropic | Released (0.6.0) |
| Reversible masking (restore the original in the answer, streaming included) | On `release/0.6.1`, not published yet |

## Turn it on

A router has a list of PII policies. Each one picks entities, custom patterns, a direction (`request`, `response` or `both`) and, for responses, a streaming buffer. Configure them in the dashboard (router security rules, **PII policies**) or with the CLI (`routerly router pii`, see the [CLI reference](../cli/commands.md)). Several enabled policies are merged per direction. Details: [Security policies](../concepts/security.md#pii-scrubbing).

## Before and after

All inputs below are synthetic. Outputs come from the scrubber itself (`packages/service/src/modules/pii/piiScrubber.ts`) and are pinned by `piiCoverage.test.ts`, so the examples cannot drift from the code.

### Request

Input sent by the client (`messages[].content` is a string):

```text
Write to jane.doe@example.com or call +39 333 1234567.
Card 4111 1111 1111 1111, SSN 123-45-6789. Order ORD-4411.
```

What the provider receives, with all entities and the custom pattern `ORD-\d+`:

```text
Write to [EMAIL] or call [PHONE_NUMBER].
Card [CREDIT_CARD], SSN [SSN]. Order [REDACTED].
```

The usage record gets `piiRedacted` with the entity types, and the trace shows `pii:evaluated` (what was looked for and how much text was scanned) and `pii:scrubbed` (counts per entity).

### Response, not streaming

The same replacement is applied to the completed answer: the first choice's `message.content` (OpenAI-compatible) or every `text` block (Anthropic Messages).

### Response, streaming

Chunks arrive split anywhere, even inside an address. The scrubber holds back a tail (30 characters by default, 10-500 with `outputBufferSize`) and releases text up to the last whitespace. Fed in 3-character pieces:

```text
{"email":"bob@example.com","ssn":"123-45-6789"}
```

the client receives:

```text
{"email":"[EMAIL]","ssn":"[SSN]"}
```

and `Contact jane.doe@example.com or +39 333 1234567 today`, fed in 4-character pieces, becomes `Contact [EMAIL] or [PHONE_NUMBER] today`. The price is latency: text is released late by up to the buffer size.

## Reversible mode

Same policy, `mode: "reversible"` (CLI `routerly router pii add --mode reversible`, dashboard Router > Security > Mode). Input `Mail a@x.com and b@x.com, again a@x.com` reaches the provider as `Mail [EMAIL_1] and [EMAIL_2], again [EMAIL_1]`; if the model answers `Reply to [EMAIL_1]`, the client receives `Reply to a@x.com`. In a stream, a placeholder split across chunks is restored when complete. It also masks array `text` parts and tool-call arguments. Limits (images and files not scanned, pass-through routes answer 422, no response-side redaction) are in [Security policies](../concepts/security.md#reversible-mode). The example is pinned by `piiCoverage.test.ts`.

## Coverage matrix (redact mode)

| Where | OpenAI-compatible | Anthropic Messages |
|-------|-------------------|--------------------|
| Request `messages[].content`, string | Covered | Covered |
| Request `messages[].content`, array of parts or blocks | Not scanned | Not scanned |
| Request top-level `system` | n/a | Not scanned |
| Request tool call arguments / tool results | Not scanned | Not scanned |
| Response, not streaming: first choice / `text` blocks | Covered | Covered |
| Response, other choices, `tool_calls`, thinking blocks | Not scanned | Not scanned |
| Response, streaming: text deltas | Covered | Covered |
| Response, streaming: tool call and thinking deltas | Not scanned | Not scanned |

Example of a gap, run on the real function: a conversation with a system message, a multimodal user message and a tool call. Only the system message (string content) is masked.

```text
system     "Admin is root@example.com"            -> "Admin is [EMAIL]"
user       [{type:"text", text:"mail bob@example.com"}]  -> unchanged
assistant  tool_calls arguments {"to":"bob@example.com"} -> unchanged
```

## Detection limits

The detectors are heuristics. On the same synthetic runs:

- `bob@mail.example.co.uk` becomes `[EMAIL].co.uk`: the address is masked, the tail of a multi-label domain stays.
- `DE89 3704 0044 0532 0130 00` (IBAN with spaces) becomes `DE89 [CREDIT_CARD] 00` when `CREDIT_CARD` is active too; with only `IBAN` active, or when written without spaces, it is `[IBAN]`.
- `123456789` is not recognised as an SSN, and there is no checksum for cards or IBANs.
- An entity written with spaces that is longer than the streaming buffer can escape. Raise `outputBufferSize` if you need it.

Treat the feature as a strong first filter, not as proof that no personal data leaves your network. Add your own patterns for identifiers specific to your data, and keep the coverage gaps above in your risk assessment.

## Verify it yourself

```bash
npm test -w packages/service -- piiCoverage
```

Then send a request through a router with a PII policy and open the trace: the `pii:evaluated` event states the entities searched, the number of messages scanned and the counts, so "nothing redacted" can be told apart from "nothing scanned".
