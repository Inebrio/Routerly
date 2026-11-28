---
title: Provider Adapters
sidebar_position: 4
---

# Provider adapters

Each LLM provider has a different HTTP API, authentication scheme, and wire format. Routerly bridges those differences through **provider adapters** — thin classes that translate a normalised internal request into the provider's specific format and translate the response back.

Adapters are selected automatically based on the `provider` field in a model's configuration.

---

## Adapter overview

| Provider ID | Class | Protocol | Notes |
|-------------|-------|----------|-------|
| `openai` | `OpenAIAdapter` | OpenAI Chat Completions | Native SDK; also handles `/v1/responses` |
| `anthropic` | `AnthropicAdapter` | Anthropic Messages API | Full message conversion, prompt caching |
| `gemini` | `GeminiAdapter` | OpenAI-compatible endpoint | Uses OpenAI SDK pointed at Google's OpenAI-compatible base URL |
| `ollama` | `OllamaAdapter` | OpenAI-compatible endpoint | Uses OpenAI SDK pointed at local Ollama host |
| `custom` | `CustomAdapter` | OpenAI-compatible endpoint | Any endpoint that speaks `/v1/chat/completions` |
| `anthropic-web` | `AnthropicWebAdapter` | Unofficial, session cookie | Use at your own risk — see [below](#web-session-adapters-anthropic-web-openai-web) |
| `openai-web` | `OpenAIWebAdapter` | Unofficial, session cookie | Use at your own risk — see [below](#web-session-adapters-anthropic-web-openai-web) |

---

## OpenAI adapter

Uses the official `openai` Node.js SDK.

**Model ID resolution** — If the registered model ID contains a slash (e.g. `openai/gpt-4o`), the adapter strips the prefix and sends only the part after the slash (`gpt-4o`) to the provider. This lets you namespace model IDs within Routerly without confusing OpenAI.

**Endpoint override** — If `endpoint` is set in the model config, the adapter uses it instead of `https://api.openai.com/v1`. This lets you point to Azure OpenAI, local OpenAI proxies, or compatible services.

**Streaming** — Uses the SDK's native async iterator. Chunks are forwarded to the client as Server-Sent Events (SSE) as they arrive.

```json
// Example model config
{
  "id": "gpt-5-mini",
  "provider": "openai",
  "apiKey": "<encrypted>",
  "endpoint": null
}
```

---

## Anthropic adapter

Uses the official `@anthropic-ai/sdk` Node.js SDK.

**Message format conversion** — The Anthropic Messages API differs from OpenAI's Chat Completions format in several ways. The adapter handles all conversions automatically:

| OpenAI format | Anthropic format |
|---------------|-----------------|
| `messages[].role = "tool"` | Converted to `role: "user"` with a `tool_result` content block |
| `messages[].role = "assistant"` with `tool_calls` | Content blocks of type `tool_use` |
| Consecutive tool result messages | Merged into a single `user` message (Anthropic requirement) |
| `content` as an array of content parts | Mapped block-by-block, preserving `cache_control` fields |
| `system` message in `messages[]` | Extracted and passed as Anthropic's top-level `system` field |
| `image_url` content parts (data URI) | Converted to Anthropic base64 image blocks |
| `image_url` content parts (URL) | Converted to Anthropic URL image source |

**Prompt caching** — The adapter preserves any `cache_control` fields present in message content parts, enabling Anthropic's prompt caching feature to work end-to-end.

**Streaming** — Uses the SDK's streaming API. SSE chunks are translated back to OpenAI-compatible format for `/v1/chat/completions` requests, or forwarded as-is for `/v1/messages` requests.

```json
// Example model config
{
  "id": "claude-haiku-4-5",
  "provider": "anthropic",
  "apiKey": "<encrypted>",
  "endpoint": null
}
```

---

## Gemini adapter

Uses the `openai` SDK pointed at Google's OpenAI-compatible base URL (`https://generativelanguage.googleapis.com/v1beta/openai`). No format conversion is needed — Gemini's compatibility layer handles it.

```json
// Example model config
{
  "id": "gemini-2.5-flash",
  "provider": "gemini",
  "apiKey": "<encrypted>"
}
```

---

## Ollama adapter

Uses the `openai` SDK pointed at the Ollama host. No API key is required (Ollama has no auth by default).

Set the `baseUrl` field in the model config to your Ollama host:

```json
// Example model config
{
  "id": "llama3",
  "provider": "ollama",
  "endpoint": "http://localhost:11434/v1",
  "apiKey": null
}
```

If you run Ollama on a different machine, change the `endpoint` to match. Routerly treats Ollama models as zero-cost (`inputPerMillion: 0, outputPerMillion: 0`) by default unless you configure explicit pricing.

---

## Custom adapter

For any provider that exposes an OpenAI-compatible `/v1/chat/completions` endpoint.

**Wire-format transparency:** `chatCompletion()` and `streamCompletion()` use raw `fetch` (not the OpenAI SDK) to guarantee 100% wire-format transparency. Some SDKs (like OpenAI) normalize or strip non-standard response fields (e.g. DeepSeek's `reasoning_content`) before returning; using raw fetch ensures such fields reach the client unmodified. The `messages()` method uses the SDK because it converts Anthropic→OpenAI format anyway, so SDK normalization is harmless there.

**Required field:** `endpoint` must be set to the provider's base URL.

```json
// Example model config
{
  "id": "my-local-llm",
  "provider": "custom",
  "endpoint": "http://192.168.1.50:8080/v1",
  "apiKey": "optional-key-if-required"
}
```

This adapter works with LM Studio, llama.cpp server, vLLM, LocalAI, DeepSeek, and any other service that implements the OpenAI `/v1/chat/completions` interface.

---

## Mistral, cohere, xAI

These providers use the OpenAI-compatible protocol. Register them using the `custom` adapter with the appropriate `endpoint` and `apiKey`:

| Provider | Endpoint |
|----------|----------|
| Mistral | `https://api.mistral.ai/v1` |
| Cohere | `https://api.cohere.com/compatibility/v1` |
| xAI (Grok) | `https://api.x.ai/v1` |

```json
// Example: Mistral
{
  "id": "mistral-large",
  "provider": "custom",
  "endpoint": "https://api.mistral.ai/v1",
  "apiKey": "<encrypted>"
}
```

---

## Web session adapters (`anthropic-web`, `openai-web`)

> **⚠️ Unofficial, use at your own risk.** These adapters authenticate with a **browser session cookie** instead of an official API key, replaying the same internal endpoints the provider's own web/chat interface uses. This is not an officially supported integration path. It relies on undocumented behaviour that can change or break at any time, and using it **may violate the provider's Terms of Service**. Evaluate that risk yourself before using this feature.

Both adapters are always available: creating a connection with `providerId: "anthropic-web"` or `providerId: "openai-web"` needs no extra step. The dashboard form keeps the unofficial-provider warning.

**Credentials** — instead of an API key, the connection's encrypted credentials hold the session cookie value copied from a logged-in browser session:

| Provider ID | Field | Where to find it |
|-------------|-------|-------------------|
| `anthropic-web` | `cookieEnc` | The `sessionKey` cookie (DevTools → Application → Cookies) |
| `openai-web` | `cookieEnc` | The session's bearer access token |
| `openai-web` | `cfClearanceEnc` (optional) | The `cf_clearance` cookie, if Cloudflare challenges the session |

Credentials are encrypted at rest (`encryptCredential`/`decryptCredential`, AES-256-GCM) and decrypted only in memory, immediately before a request is built.

**No refresh flow** — unlike the OAuth adapters (`anthropic-oauth`, `openai-oauth`), there is no token endpoint to refresh against. A browser session cookie simply expires; when it does, the provider's own authentication error is returned to the caller unmodified.

**Wire-format transparency** — once the session cookie is resolved, request and response bodies are built and parsed exactly as before; only the credential lookup is affected.

---

## Timeout handling

Two separate timeouts apply. The model `timeout` field (ms, default `60000`) is the total-duration cap of one upstream call, for streaming and non-streaming requests alike; the SDK clients never retry on their own (`maxRetries: 0`), so the cap is not multiplied — retry and failover are Routerly's job. The router `timeoutMs` (default `30000` ms for a new router, `0` disables it) is a per-attempt budget: with streaming it bounds the wait for the first chunk, without streaming it bounds the wait for the whole response, since there the first byte is the full answer. The shorter of the two timeouts wins. A timed-out attempt fails over to the next candidate and is recorded as `outcome: "timeout"` in usage records; the `health` policy penalises the model accordingly. A cold local model (`ollama`, `custom`) can take longer than 2 s to produce its first token and fails with "Upstream provider error": for routers that include one, set `timeoutMs` to `30000` or more. The dashboard (Advanced settings, also in the new-router form) and `routerly router show/edit/create/model add` warn when the timeout is below 10 s with a local model; the default for a new router is `30000`. When every candidate fails before any byte is sent, streaming and non-streaming requests both get HTTP 503 (`server_error`).

---

## Related

- [Concepts — Providers](../concepts/providers) — provider catalogue with model lists and pricing
- [Service — Routing Engine](./routing-engine) — how adapters are invoked after model selection
- [Dashboard — Models](../dashboard/models) — how to register a model with a provider

## Endpoint override for cloud providers

`azure-openai`, `bedrock` and `vertex` call their cloud host by default. When the connection has an `endpoint`, it replaces the host (Azure: `{endpoint}/openai/deployments/{deployment}`, Bedrock: `{endpoint}/model/{id}/converse[-stream]`, Vertex: `{endpoint}/v1beta1/projects/…`). Leave it empty for production. It exists for gateways and for the [official provider mocks](../contributing/provider-mocks.md).
