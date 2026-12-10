---
title: Providers
sidebar_position: 2
---

# Providers

A **provider** is an LLM platform that Routerly knows how to communicate with. Each provider has its own wire protocol, authentication scheme, and model catalogue.

---

## Provider catalog

Routerly fetches its provider and model catalog dynamically at runtime from one or more remote repositories instead of relying on hardcoded definitions. This enables rapid updates to supported models and providers without service restarts.

### Default catalog source

By default, Routerly fetches the catalog from the official Inebrio repository:

```
https://raw.githubusercontent.com/Inebrio/Routerly-Providers/main/
```

### How resolution works

When fetching the catalog, Routerly applies the following resolution order:

1. **Channel** — the channel configured for the repository (e.g. `stable`, `latest`, `next`), or the `default` of its `index.json` when none is configured
2. **Semver range match** — only when that gives no file: the range of `versions` matching your Routerly version (e.g. `>=0.3.0`)
3. **Default channel fallback** — if no range matches, the `default` channel
4. **Direct fallback** — only when `index.json` is missing (HTTP 404, 403 or 410) or names no file for this version, load `providers.json` from the repo root. Any other failure of `index.json` (server error, timeout, network, not JSON) is reported as an error on `index.json` and `providers.json` is not requested. When both fail, the error names both causes (e.g. `index.json: HTTP 404; providers.json: HTTP 404`). The dashboard shows the cause in the repository row and when a repository is added; the same rule applies to the probe.

Catalog files (`providers/providers.YYYYMMDDHHMMSS.json`) are updated in place: a price or model refresh overwrites the file and changes its SHA-256 checksum and `updatedAt` in `index.json`. A second file exists only when a different version range needs a different catalog. Routerly verifies the checksum after download. The default catalog carries no per-model `notes`, so a model is listed by its id. While a Routerly version is not released yet, its own file (more capabilities and context windows, providers that released versions do not read) is on the `next` channel of the default catalog.

### Which models are proposed

The catalog proposes every model of a provider that is not deprecated, has an official input and output price (0 is a price: subscriptions and free models) and is of a kind a router can serve (chat, embedding, decision, or unknown kind), in every repository, the default one and custom ones. Catalog sync creates them on a connection disabled and marked new, the connection page's **Import from the catalog** and `routerly connections catalog` list them, and `GET /api/models/catalog` returns them. Enabling a model is always a choice of the operator (no model is active by default).

- **Deprecated models** are not proposed and cannot be imported (`not_in_catalog`). Their prices do not overwrite the models already imported.
- **Models without a published price** are not proposed: the catalog has no input and output price for them, and the product never shows a price of 0 instead. A model proposed later, once its price is published, is proposed by the next sync. Models already imported keep their values.
- **Kinds no router serves** (realtime, audio, speech, transcription, image, video, moderation, responses-only) are not proposed.
- **Kind of each proposed model.** Every entry carries `kind` (`chat`, `embedding` or `decision`, see [Model kind](./models.md#model-kind)). An entry the catalog does not flag but whose id reads as embedding (`text-embedding-*`, `*-embed-*`) is imported and synced as `embedding`. Import accepts one `kind` for all the selected models (`routerly connections import <connection> <models...> --kind embedding`, `kind` on `POST /api/connections/:id/models/import`); the chosen kind is pinned and the sync keeps it.
- **Removed models.** A model a repository no longer lists is flagged unavailable by the sync on the connections that imported it.
- **Models the catalog does not list** can still be added by hand: connection page, **Add model**, or `routerly model add --connection <connection>`, with the id the provider uses.
- **Providers without catalog models** (`custom`, `azure-openai`, or a provider the catalog does not list) answer `connection_without_catalog`: add their models by hand.
- **Built-in entries.** Providers the shared catalog cannot list yet (TypeSafe AI) and the OmniRoute routing aliases are built into the service. The OmniRoute aliases are virtual routing models: they have no price and no context window; they are the only proposed models without a price.


### Where catalog values come from

Prices, context windows and capabilities come from the official pages of each provider. The catalog repository records the page behind each capability value (`capabilities-sources.json`). Routerly does not call a provider or use a provider key to check a catalog value: the catalog is read, never tested.

### Caching and refresh

The catalog is cached in memory for 6 hours after the first fetch. If any enabled repository fails to load, the cache lasts only 1 minute, so the next request retries; data already loaded for that repository keeps being served meanwhile. Each fetch times out after 10 seconds. All repositories are fetched together in a single batch. To force an immediate refresh, use the command below; if GitHub is unreachable at that moment, the previously loaded data keeps being served and the error shows in the repository status.

```bash
routerly catalog refresh
```

Or via the dashboard: **Settings > Provider catalog > Refresh cache** button.

### Multiple repositories

You can add multiple custom repositories alongside the default one. When two repositories define the same provider, the one higher in the list (row 1) wins; the default repository is only used when no repository is configured.

Add a custom repo:

```bash
routerly catalog repos add https://your-org.com/catalog/
```

See [CLI: routerly catalog](../cli/commands.md#routerly-catalog) for full repository management commands, or use the dashboard **Settings > Provider catalog** tab.

### Per-repository status

Each configured repository tracks:
- **Resolved file** — the filename of the catalog last successfully fetched (e.g. `providers.20260630120000.json`)
- **Updated at** — timestamp from the catalog registry (when the snapshot was created)
- **Models** — the number of proposed models of the last read (`N models`, deprecated models excluded); none when the repository is disabled or was never read
- **Last checked** — when Routerly last attempted to fetch from this repo
- **Status** — Active (green), Disabled (muted), or Error (red with details)

### Catalog-tracked model fields

When you add a model from the catalog, Routerly tracks which fields (input price, output price, context window, capabilities, etc.) came from the catalog. Catalog-tracked fields automatically sync with the provider's catalog every 6 hours — or immediately when you manually refresh the catalog via **Settings > Provider catalog > Refresh cache** or `routerly catalog refresh`.

**Auto-sync fields:**
- Input price per 1M tokens
- Output price per 1M tokens
- Cache read price per 1M tokens (if applicable)
- Cache write price per 1M tokens (if applicable)
- Pricing tiers (e.g., Anthropic's >200k token tier)
- Context window
- Capabilities (vision, function calling, JSON, etc.)

If you manually edit any of these fields, Routerly stops auto-syncing that specific field — it becomes **locked** at your custom value. You can unlock a field by resetting it back to the catalog default. See the dashboard and CLI docs for field-reset instructions.

Models not found in any catalog (local Ollama instances, custom endpoints) do not have catalog tracking — they remain fully manual.

---

## Prompt-cache accounting {#cache-accounting}

Every usage record counts the whole prompt in `inputTokens`. Of those, `cachedInputTokens` were read from the provider's prompt cache and `cacheCreationInputTokens` were written to it; the rest is the input not cached. A field is present, `0` included, only when the provider reported it. An absent field means *not measured*: it is shown as `n/a` and is never counted as `0`.

| Provider | Cache reads | Cache writes | Source of the values |
|----------|-------------|--------------|----------------------|
| `anthropic` (API key), `anthropic-oauth` | yes | yes | `cache_read_input_tokens`, `cache_creation_input_tokens`; streaming and non-streaming, on `/v1/messages` and `/v1/chat/completions` |
| `bedrock` | yes | yes | Converse `cacheReadInputTokens`, `cacheWriteInputTokens`, added to the input count; streaming reads them from the `metadata` event |
| `openai-oauth` | yes | no | `input_tokens_details.cached_tokens` of the Codex backend |
| `openai`, `azure-openai` and the other OpenAI-compatible providers (`custom`, `github-copilot`, `mistral`, `xai`, ...) | when reported | no | `prompt_tokens_details.cached_tokens` |
| `deepseek` | yes | no | `prompt_cache_hit_tokens` (or `prompt_tokens_details.cached_tokens`) |
| `gemini`, `vertex` | when reported | no | Called through their OpenAI-compatible endpoint: only `prompt_tokens_details.cached_tokens` is read. The native `cachedContentTokenCount` does not reach Routerly |
| `anthropic-web`, `openai-web` | no | no | No token counts at all |
| Passthrough routers and the pass-through proxy | no | no | The usage block of the answer is not read |

These shapes are covered by tests against the provider mocks (`tools/provider-mocks`); they have not been checked with a real call to every provider. With streaming on `/v1/chat/completions`, an OpenAI-compatible provider reports usage only when the client asks for it (`stream_options.include_usage`); without it the token counts are estimated and the cache fields are absent.

## Privacy metadata

A connection can declare whether its plan retains prompts, trains on them and where it processes them, so routers can require it. Routerly assumes nothing from the provider name, aggregators included. See [Concepts: Privacy](./privacy.md).

## Supported providers

| Provider | ID | Authentication | Notes |
|----------|----|----------------|-------|
| OpenAI | `openai` | API key | Chat completions + Responses API + token counting |
| Anthropic | `anthropic` | API key | Messages API + token counting |
| Google Gemini | `gemini` | API key | OpenAI-compatible endpoint |
| Mistral | `mistral` | API key | OpenAI-compatible endpoint |
| Cohere | `cohere` | API key | OpenAI-compatible endpoint |
| xAI (Grok) | `xai` | API key | OpenAI-compatible endpoint |
| Ollama | `ollama` | None | Local inference; set `baseUrl` to your Ollama host |
| OmniRoute | `omniroute` | API key (optional) | Gateway to many providers; endpoint defaults to `http://localhost:20128/v1`, see the OmniRoute guide |
| Ollama Cloud | `ollama-cloud` | API key (required) | Models hosted on ollama.com; default endpoint `https://ollama.com/v1`; create the key at [ollama.com/settings/keys](https://ollama.com/settings/keys) |
| MiniMax | `minimax` | API key (required) | OpenAI-compatible endpoint `https://api.minimax.io/v1`; create the key at [platform.minimax.io](https://platform.minimax.io) |
| TypeSafe AI | `typesafe` | API key | Decision model (see [Decision providers](./decision-providers.md)); not a chat provider |
| Custom | `custom` | Optional | Any OpenAI-compatible endpoint |

**Ollama Cloud** (`ollama-cloud`) uses the same adapter as local Ollama with the connection key sent as `Authorization: Bearer`; local `ollama` connections keep their behavior. Ollama's documented limits on the cloud endpoint: `tool_choice`, `logprobs` and images by URL are not supported. Its models come from the catalog; the endpoint is not queried for a model list. The key is required: a connection without one is refused with `api_key_required`.

---

## OpenAI

| Model ID | Context | Input price | Output price | Capabilities |
|----------|---------|-------------|--------------|--------------|
| `gpt-5.2` | 128k | $1.75 / 1M | $14 / 1M | Vision, function calling, JSON |
| `gpt-5.1` | 128k | $1.25 / 1M | $10 / 1M | Vision, function calling, JSON |
| `gpt-5` | 128k | $1.25 / 1M | $10 / 1M | Vision, function calling, JSON |
| `gpt-5-mini` | 128k | $0.25 / 1M | $2 / 1M | Vision, function calling, JSON |
| `gpt-5-nano` | 128k | $0.05 / 1M | $0.4 / 1M | Function calling, JSON |
| `gpt-4.1` | 1M | $2 / 1M | $8 / 1M | Vision, function calling, JSON |
| `gpt-4.1-mini` | 1M | $0.40 / 1M | $1.6 / 1M | Vision, function calling, JSON |
| `gpt-4o` | 128k | $2.50 / 1M | $10 / 1M | Vision, function calling, JSON |
| `gpt-4o-mini` | 128k | $0.15 / 1M | $0.6 / 1M | Vision, function calling, JSON |
| `o3` | 200k | $2 / 1M | $8 / 1M | Thinking, function calling, JSON |
| `o4-mini` | 200k | $1.10 / 1M | $4.4 / 1M | Thinking, function calling, JSON |

Prices are per 1 million tokens unless otherwise noted.

---

## Anthropic

| Model ID | Context | Input price | Output price | Notes |
|----------|---------|-------------|--------------|-------|
| `claude-opus-4-6` | 200k | $5 / 1M | $25 / 1M | Tier >200k tokens: $10 / $37.5 |
| `claude-sonnet-4-6` | 200k | $3 / 1M | $15 / 1M | |
| `claude-sonnet-4-5` | 200k | $3 / 1M | $15 / 1M | Tier >200k tokens: $6 / $22.5 |
| `claude-haiku-4-5` | 200k | $1 / 1M | $5 / 1M | |
| `claude-opus-4-1` | 200k | $15 / 1M | $75 / 1M | Vision, function calling, JSON |
| `claude-sonnet-4-1` | 200k | $3 / 1M | $15 / 1M | Vision, function calling, JSON |

---

## Google Gemini

| Model ID | Context | Input price | Output price | Notes |
|----------|---------|-------------|--------------|-------|
| `gemini-2.5-pro` | 2M | $1.25 / 1M | $10 / 1M | Tier >200k: $2.5 / $15 |
| `gemini-2.5-flash` | 1M | $0.30 / 1M | $2.5 / 1M | |
| `gemini-2.5-flash-lite` | 1M | $0.10 / 1M | $0.4 / 1M | |
| `gemini-3.1-pro-preview` | 2M | $2 / 1M | $12 / 1M | Tier >200k: higher |
| `gemini-3-pro-preview` | 2M | — | — | Experimental |
| `gemini-3-flash-preview` | 1M | — | — | Experimental |
| `gemini-2.0-flash` | 1M | $0.10 / 1M | $0.4 / 1M | |
| `gemini-2.0-flash-lite` | 1M | $0.075 / 1M | $0.3 / 1M | |

---

## Mistral

| Model ID | Notes |
|----------|-------|
| `mistral-large-latest` | Flagship model |
| `mistral-small-latest` | Efficient, low cost |
| `mistral-nemo` | Open-weight, 12B |
| `codestral-latest` | Code specialised |
| `ministral-8b-latest` | Ultra-small |

---

## Cohere

| Model ID | Notes |
|----------|-------|
| `command-r-plus` | Best quality |
| `command-r` | Balanced |
| `command-a-03-2025` | Latest generation |
| `command-nightly` | Bleeding edge |
| `c4ai-aya-expanse-8b` | Multilingual, 8B |
| `c4ai-aya-expanse-32b` | Multilingual, 32B |
| `embed-english-v3.0` | Embeddings |

---

## xAI (Grok)

| Model ID | Notes |
|----------|-------|
| `grok-3` | Latest flagship |
| `grok-3-fast` | Optimised for speed |
| `grok-3-mini` | Efficient |
| `grok-3-mini-fast` | Smallest / fastest |

---

## Ollama (Local)

| Model ID | Notes |
|----------|-------|
| `ollama/llama3.2` | Meta Llama 3.2, 3B |
| `ollama/llama3.1:8b` | Meta Llama 3.1, 8B |
| `ollama/qwen3:4b` | Qwen3, 4B |
| `ollama/qwen3:8b` | Qwen3, 8B |
| `ollama/mistral` | Mistral 7B |
| `ollama/phi4-mini` | Microsoft Phi-4 Mini |
| `ollama/gemma3:4b` | Google Gemma 3, 4B |
| `ollama/deepseek-r1:7b` | DeepSeek R1, 7B |

Ollama models require a running Ollama server. The default base URL is `http://localhost:11434`. Override it per-model in the dashboard with the **Base URL** field.

Reasoning models (Qwen 3, DeepSeek R1, gpt-oss) send their reasoning in `message.thinking` or `message.reasoning`, apart from the answer. Routerly never puts it in place of the answer: a call that spends all its tokens on reasoning returns an empty answer and a `response:reasoning-only` trace entry. With `reasoningOutput: "standard"` on the router the reasoning reaches the client in each endpoint's standard field (`reasoning_content`, Anthropic `thinking` blocks, Responses `reasoning` items); see [Reasoning returned to the client](../reference/provider-compatibility.md#reasoning-returned-to-the-client).

### MiniMax

The `minimax` provider speaks the OpenAI-compatible Chat Completions API at `https://api.minimax.io/v1` through the shared `CustomAdapter` (ROUT-975). The key is mandatory and is sent as `Authorization: Bearer`. Models and prices come from the catalog (MiniMax-M3 and MiniMax-M3.1-Flash; M3 costs more above 512k input tokens), with the context window of 1M tokens. Requests ask for `reasoning_split: true` unless the client sends that field itself, so the reasoning comes back in `reasoning_content`; the gateway hands it back on the next tool turn. Some failures come as HTTP 200 with a `base_resp` error: the gateway turns them into an error with the matching status (for example `1002` → `429`), so fallback works as for any HTTP failure. Temperature and top_p have no effect upstream. Chinese-platform endpoints need the URL changed on the connection.

### Ollama Cloud

The `ollama-cloud` provider reuses the Ollama adapter against `https://ollama.com/v1` and sends the connection's API key as `Authorization: Bearer`. The key is mandatory (a connection without one is rejected) and is stored like any other API key. Use the model names listed by Ollama Cloud (for example `gpt-oss:120b`), without the `:cloud` suffix used by the local Ollama CLI. Chat, streaming, Anthropic-style messages and embeddings are supported; `tool_choice` and image URLs are not supported upstream. A `401` in the connection test means the key is missing or invalid.

---

## Custom / Self-hosted

Use provider ID `custom` for any OpenAI-compatible endpoint (vLLM, LM Studio, LocalAI, etc.). OmniRoute has its own provider, `omniroute`: see [Use OmniRoute as an upstream](../guides/omniroute.md).

```bash
routerly model add \
  --id my-custom-model \
  --provider custom \
  --base-url http://192.168.1.50:8000/v1 \
  --input-price 0 \
  --output-price 0
```

---

## Adding a provider model

All models must be registered in Routerly before they can be used. See [Concepts: Models](./models.md) for registration details.
