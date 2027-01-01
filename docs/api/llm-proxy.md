---
title: LLM Proxy
sidebar_position: 2
---

# LLM proxy API

The LLM proxy exposes standard-compatible endpoints. Any client that speaks the OpenAI or Anthropic protocol can connect without modification.

**Base URL:** `http://localhost:3000/v1`

**Authentication:** `Authorization: Bearer sk-rt-YOUR_ROUTER_TOKEN`

The proxy also accepts the Anthropic SDK's native `x-api-key: sk-rt-YOUR_ROUTER_TOKEN` header, so an Anthropic SDK client works drop-in by pointing its base URL at Routerly. `Authorization: Bearer` takes precedence when both are present.

---

## Content guardrails and PII scrubbing

When the router enables them, security stages run on `/v1/chat/completions`,
`/v1/responses` and `/v1/messages` before and after routing to the provider:

- **Guardrails:** message content is checked against the router's configured
  security rules (regex, semantic similarity, topic judge, moderation judge, injection
  detection). Each rule can have block and/or log actions enabled independently.
  When a rule with `block: true` triggers, the request/response is rejected and
  Routerly returns a wire-faithful response (see below). When a rule triggers with
  `log: true`, the rule name is recorded on the usage record and the request proceeds.
- **PII scrubbing:** detected entities (`EMAIL`, `PHONE`, `CREDIT_CARD`, `SSN`, `IBAN`)
  in message string content are replaced with typed placeholders before forwarding
  and/or before returning responses. Redacted entity types are recorded on the usage
  record. Each PII policy specifies whether to scrub requests, responses, or both.

Guardrails read the text of the request, system prompts, tool results and text blocks included; which part each rule
reads is set by its [scope](../concepts/security.md#which-text-is-checked). PII redaction of the request forwarded to
the provider reads only string message content. Images are not inspected by either stage. See the
[management API](./management.md) for the `guardrails` and `pii` router configuration.

Guardrails and PII also run on the forwarded paths (embeddings, completions, audio, images and the others of the
[pass-through proxy](#pass-through-proxy)), with their own refusals.

### Guardrail block — wire format

When a guardrail rule with `block: true` triggers, Routerly returns **HTTP 200**
and mimics the provider's native content-filter format. No HTTP error is returned.
The block is recorded on the trace like any other decision; the response itself
carries no Routerly headers (see [Response headers](#response-headers)).

**OpenAI `/v1/chat/completions` (non-streaming):**

```json
{
  "id": "chatcmpl-<trace-id>",
  "object": "chat.completion",
  "choices": [
    {
      "index": 0,
      "message": { "role": "assistant", "content": "" },
      "finish_reason": "content_filter"
    }
  ],
  "usage": { "prompt_tokens": 0, "completion_tokens": 0, "total_tokens": 0 }
}
```

**OpenAI `/v1/chat/completions` (streaming):**

```
data: {"id":"chatcmpl-<trace-id>","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"content_filter"}]}

data: [DONE]
```

**Anthropic `/v1/messages`:**

```json
{
  "id": "msg_<trace-id>",
  "type": "message",
  "role": "assistant",
  "content": [],
  "model": "<requested-model>",
  "stop_reason": "refusal",
  "stop_details": { "type": "refusal" },
  "usage": { "input_tokens": 0, "output_tokens": 0 }
}
```

:::note
The block message for the triggering rule (the judge's explanation, or a built-in
default) is **not** included in the wire response. It is stored on the trace record
only and is retrievable via
`GET /api/traces/:id`. This preserves wire-format compatibility with existing
OpenAI and Anthropic SDKs that do not expect a text body on content-filter events.
:::

A caller that wants to read its own trace sends its own correlation id on the
request (`x-routerly-trace: <id>`) and watches the management side channel:

```bash
curl -N "http://localhost:3000/api/traces/stream?correlationId=$MY_ID" \
  -H "Authorization: Bearer <jwt>"
```

The trace of a finished request is also on its usage record
(`GET /api/usage`, field `trace`).

---

## Chat completions

```
POST /v1/chat/completions
```

OpenAI-compatible chat completions endpoint. Accepts the same request body as the OpenAI API.

### Request

```json
{
  "model": "gpt-5-mini",
  "messages": [
    { "role": "system", "content": "You are a helpful assistant." },
    { "role": "user", "content": "Hello!" }
  ],
  "stream": false,
  "temperature": 0.7,
  "max_tokens": 1024
}
```

The `model` field can be:
- A specific model ID registered in Routerly (e.g. `gpt-5-mini`)
- Any value — Routerly will use its routing policies to pick the best model regardless

### Response (non-streaming)

Standard OpenAI `ChatCompletion` object. Normal API clients (using the OpenAI or
Anthropic SDKs) receive a fully standard response with no Routerly-specific headers.

### Response headers

Routerly adds none. The response is the provider's response, headers included, so
any OpenAI or Anthropic SDK works by changing the base URL and nothing else.

### Request headers

Both headers below are optional and are consumed by Routerly: neither is forwarded
to the provider, and neither changes the request or the response payload.

| Header | Value | Description |
|--------|-------|-------------|
| `x-routerly-trace` | any id you choose | Correlation id for this request. Pass the same value to `GET /api/traces/stream?correlationId=<id>` to watch the trace live on the management API. The value never leaves Routerly. |
| `x-routerly-conversation-id` | string | Session identifier for grouping related requests. Appears in usage records as `sessionId` for analysis and filtering. Useful for tracking multi-turn conversations, thread IDs, or user sessions. |

### Response (streaming)

When `"stream": true`, the response is the provider's own Server-Sent Events
stream, forwarded chunk by chunk:

| SSE data prefix | Description |
|----------------|-------------|
| `data: {"id":"...","object":"chat.completion.chunk","choices":[{"delta":{...}}]}` | Token chunk from the model |
| `data: [DONE]` | End of stream |

Routerly injects no frames of its own. Routing decisions are read on the
management API (`GET /api/traces/stream`), never from the LLM wire.

---

## Responses API

```
POST /v1/responses
```

OpenAI Responses API compatible endpoint. Works with the official OpenAI SDK's
`client.responses.create()` against any provider Routerly can route to, including
Anthropic and Gemini models: the request is translated to Routerly's canonical
chat view, routed like any other request, and re-encoded as a `Response` object on
the way out.

Supported input: a plain string, or an `input` list of `message` (string content or
`input_text` / `output_text` / `input_image` parts), `function_call` and
`function_call_output`, `custom_tool_call` and `custom_tool_call_output` items; tools are read from `tools` and from `additional_tools` input items (namespaces flattened, `custom` tools bridged to a one-string-`input` function). `instructions`, `tools`, `tool_choice`,
`max_output_tokens` and `text.format` are honoured; the request settings are echoed
back on the response object.

`previous_response_id` is **not** supported: Routerly stores no conversation state,
so a request that sends it is rejected with HTTP 400 rather than silently answering
without the earlier turns. Send the full `input` list instead.

### Request headers

Same headers as [Chat Completions](#request-headers):
- `x-routerly-trace: <id>` — correlation id for the live trace side channel
- `x-routerly-conversation-id: <string>` — session identifier for usage tracking

No stream carries trace frames: an unnamed SSE frame is not part of either
protocol. The trace is read on the management API, live on
`GET /api/traces/stream` or afterwards on the usage record.

### Request

```json
{
  "model": "gpt-5-mini",
  "input": "Tell me a joke.",
  "stream": false
}
```

### Response

Standard OpenAI `Response` object: `output` holds one `message` item per assistant
answer and one `function_call` item per tool call.

### Response (streaming)

With `"stream": true` the response is the typed Responses event sequence, each frame
`event:`-named and numbered with `sequence_number`, ending on `response.completed`
with **no** `[DONE]` sentinel:

```
response.created → response.in_progress → response.output_item.added
→ response.content_part.added → response.output_text.delta*
→ response.output_text.done → response.content_part.done
→ response.output_item.done → response.completed
```

Tool calls stream as `response.output_item.added` (a `function_call` item) →
`response.function_call_arguments.delta`* → `response.function_call_arguments.done`
→ `response.output_item.done`.

A guardrail block is reported in the same shape: an empty response that ends
`incomplete` with `incomplete_details.reason = "content_filter"`.

---

## Anthropic messages

```
POST /v1/messages
```

Anthropic Messages API compatible endpoint. Use this with the Anthropic SDK by setting `base_url` to `http://localhost:3000`.

### Request

```json
{
  "model": "claude-haiku-4-5",
  "max_tokens": 1024,
  "messages": [
    { "role": "user", "content": "Hello!" }
  ]
}
```

### Request headers

Same headers as [Chat Completions](#request-headers):
- `x-routerly-trace: <id>` — correlation id for the live trace side channel
- `x-routerly-conversation-id: <string>` — session identifier for usage tracking

### Response

Standard Anthropic `Message` object.

---

## Count tokens

```
POST /v1/messages/count_tokens
```

Anthropic-compatible token counting endpoint. Returns the number of input tokens for a given message set without making an inference call.

### Request

```json
{
  "model": "claude-haiku-4-5",
  "messages": [
    { "role": "user", "content": "Hello!" }
  ]
}
```

### Response

```json
{ "input_tokens": 10 }
```

---

## Router resolution

There is no router prefix in the proxy URL. The router is resolved from the Bearer token: a router token belongs to exactly one router, and that router's routing configuration, budgets and guardrails apply to the request.

To send traffic to a different router, use that router's token.

---

## Passthrough by slug

```
ANY /passthrough/<slug>/<provider-path>
```

A passthrough router forwards the client's own credential. When its rules block a request, the answer has the shape
of the called endpoint and follows `stream`; a compressed body, an unreadable rerank body and reversible PII are
refused with `422`. See [Security: passthrough by slug](../concepts/security.md#passthrough-by-slug).

---

## Pass-through proxy

Any path not listed above is transparently proxied to the router's upstream provider. This covers embeddings, audio, file uploads, fine-tuning, and any endpoint the provider adds in the future.

```
ANY /<provider-path>
```

**Request:** forwarded verbatim (method, body, query string, headers) — only the `Authorization` / `x-api-key` header is replaced with the upstream API key.

**Response:** streamed back as-is, with hop-by-hop headers (`content-encoding`, `transfer-encoding`, etc.) stripped.

**Model selection:** if the request body contains a `model` field, Routerly matches it against the router's configured models. If no match, the first router model is used.

**`model` in the body.** Routerly matches `model` against the router's models to pick the provider endpoint and key. If `model` is exactly a Routerly model id (e.g. `openai/text-embedding-3-small`), the body goes upstream with the provider's model name instead (the model's `upstreamModelId`, or the id without its provider prefix), as in chat completions. Any other value (the provider's own name such as `text-embedding-3-small`, an unknown model, a non-JSON body) is forwarded unchanged; no other field is touched.

**Reserved paths** (`/`, `/health`, `/api/*`, `/dashboard*`) are never proxied.

**With security checks on** the forward above changes: the text of the listed formats is checked and the body is rebuilt
from it, and everything else is refused unless the router
[authorises part of it to go out unread](../concepts/security.md#forwarding-what-cannot-be-read)
(`forwardUnreadableRequests`, off by default). See [Security: forwarded paths](../concepts/security.md#forwarded-paths).

| Status | Code | When |
|--------|------|------|
| `200` | `finish_reason: content_filter` | a guardrail blocked a `/v1/completions` call |
| `400` | `content_filter` | a guardrail blocked any other forwarded call |
| `422` | `security_unreadable_format` | the path, method, body or answer cannot be read |
| `422` | `pii_reversible_unsupported` | the router uses reversible PII redaction |
| `429` | `insufficient_quota` | the guardrail judge is over its budget |

A streamed answer already on its way has no status left to change: if it cannot be read, or the provider interrupts it, it
ends with an error event (`security_unreadable_format` or `upstream_error`) and no `[DONE]`.

See [Service — Pass-Through Proxy](../service/endpoints#pass-through-proxy) for the full reference.

---

## Streaming protocol details

The stream is the provider's stream. Routerly adds no event of its own, so an SDK
that validates SSE frames sees exactly what it would see talking to the provider
directly:

```
data: {"id":"chatcmpl-...","object":"chat.completion.chunk","model":"gpt-5-mini","choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":null}]}

data: {"id":"chatcmpl-...","object":"chat.completion.chunk","model":"gpt-5-mini","choices":[{"index":0,"delta":{"content":" there"},"finish_reason":null}]}

data: [DONE]
```

Which model was picked, and why, is on the trace: live on
`GET /api/traces/stream`, or afterwards on the request's usage record.

Clients that only look for `data:` lines starting after the `trace` event will receive standard OpenAI delta chunks and will not need modification.
