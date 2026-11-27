---
title: Providers
sidebar_position: 2
---

# Providers

A **provider** is an LLM platform that Routerly knows how to communicate with. Each provider has its own wire protocol, authentication scheme, and model catalogue.

---

## Provider Catalog

Routerly fetches its provider and model catalog dynamically at runtime from one or more remote repositories instead of relying on hardcoded definitions. This enables rapid updates to supported models and providers without service restarts.

### Default Catalog Source

By default, Routerly fetches the catalog from the official Inebrio repository:

```
https://raw.githubusercontent.com/Inebrio/Routerly-Providers/main/
```

### How Resolution Works

When fetching the catalog, Routerly applies the following resolution order:

1. **Channel** — the channel configured for the repository (e.g. `stable`, `latest`, `next`), or the `default` of its `index.json` when none is configured
2. **Semver range match** — only when that gives no file: the range of `versions` matching your Routerly version (e.g. `>=0.3.0`)
3. **Default channel fallback** — if no range matches, the `default` channel
4. **Direct fallback** — only when `index.json` is missing (HTTP 404, 403 or 410) or names no file for this version, load `providers.json` from the repo root. Any other failure of `index.json` (server error, timeout, network, not JSON) is reported as an error on `index.json` and `providers.json` is not requested. When both fail, the error names both causes (e.g. `index.json: HTTP 404; providers.json: HTTP 404`). The dashboard shows the cause in the repository row and when a repository is added; the same rule applies to the probe.

Catalog files (`providers/providers.YYYYMMDDHHMMSS.json`) are updated in place: a price or model refresh overwrites the file and changes its SHA-256 checksum and `updatedAt` in `index.json`. A second file exists only when a different version range needs a different catalog. Routerly verifies the checksum after download. The default catalog carries no per-model `notes`, so a model is listed by its id. While a Routerly version is not released yet, its own file (more capabilities and context windows, providers that released versions do not read) is on the `next` channel of the default catalog.

### Verified models only

The catalog proposes and imports only **verified** models (ROUT-870), in every repository, the default one and custom ones. A model is verified when a real call answered on the endpoint of its type (chat, embeddings or decision), the type is confirmed, and its input/output prices match the provider's official price list. The record is `verified: { at: "<date>", how: ["call", "type", "price"] }`.

- **Where the record comes from.** The catalog file carries it on each model (see *Custom catalog* below). The default catalog (Routerly-Providers) is verified once a day before it is published; an entry added in any other way has no record, and is not proposed until the daily check confirms it. The product ships no registry of its own.
- **Built-in entries.** Providers the shared catalog cannot list yet (TypeSafe AI) are built into the service; their models carry the record themselves (`typesafe/jev-latest`: verified on 2026-11-25 with a real decision call and the price of https://docs.typesafe.ai/models).
- **Removed models.** The daily check takes the models the provider no longer serves out of the default catalog before it is published (the real call answered "model not found" **and** the provider's own model list does not contain it). Models already imported from them are flagged unavailable by the sync.
- **What is not proposed.** Unverified models are not proposed as new by catalog sync (the sync summary counts them: `notVerified`), are not listed by `GET /api/models/catalog`, `GET /api/connections/:id/catalog`, `routerly model discover` or `routerly connections catalog`, and `models/import` answers `not_verified` for them. The catalog gives them no price or context either: an unverified model added by hand needs its price entered. Models already imported keep being tracked, but an unverified entry never overwrites them.
- **Models the check cannot test** (Responses-only `-pro`/`codex`, realtime, audio, image) are never verified and never removed (`not_testable:<kind>`). Providers without a key for the check have no verified model yet.
- **Which providers are checked.** The daily check calls a provider only when it has a key for it.
  - With a key today: `openai`, `anthropic` and `deepseek`. Only the models whose type and price are confirmed are proposed.
  - Only a key is missing: `gemini`, `groq`, `cerebras`, `mistral`, `cohere`, `together`, `fireworks`, `xai` and `perplexity`. They stay unverified until the check runs with one (add the provider and its key file to `--credentials`, see *Repeat the check*).
  - Built into the service, with their own record: `typesafe` and `omniroute`. The OmniRoute aliases are virtual routing models: they have no price and no context window.
  - Not checked: `azure-openai`, `bedrock` and `vertex` need a cloud account, a region or project and, on Azure, a deployment name chosen by the operator. `anthropic-oauth` and `openai-oauth` sign in with OAuth, not with an API key. `ollama` serves the models installed on your machine. `custom` is your own endpoint. The default catalog never marks their models verified: add them by hand.
- **Where it shows.** The pages that list catalog models (import, connection page) and the CLI listings (`model discover`, `connections catalog`) show no notice about the catalog: they show the verified models and their verification date. Settings › Catalog shows how many models of each repository are verified, and `catalog status` in the CLI shows the same counts.
- **Add models anyway.** A model the catalog does not propose can still be added by hand: connection page, **Add model**, or `routerly model add --connection <connection>`, with the id the provider uses.

#### Custom catalog

A repository you add in Settings › Catalog follows the same rule: its models are proposed only if their entry carries a `verified` record with `how` containing `call`, `type` and `price`:

```json
{ "id": "my-model", "input": 1, "output": 2, "verified": { "at": "2026-11-24", "how": ["call", "type", "price"] } }
```

A custom repository without records proposes nothing; Settings › Catalog shows "0 of N models verified". This is a change from earlier releases (see the changelog).

#### Repeat the check

The check makes one real call per model (the same test as **Test** on a model), compares the prices with the official list and prints the models that no longer answer. It never writes the Routerly configuration and never renews an OAuth token. Build the service first:

```bash
npm run build --workspace=packages/service
npm run verify:catalog --workspace=packages/service -- --catalog <providers.json> --credentials <provider-to-key-file.json> \
  [--provider openai,anthropic] [--prices official-prices.json] [--registry verify-registry.json] \
  [--write catalog-to-publish.json] [--report report-prefix]
```

`--credentials` maps a provider to a file holding its key (never printed). `--prices` takes facts read on the official lists, `{ provider: { model: { input, output, source: "<URL>", read: "<date>" } } }`. `--registry` is the file of past results; a missing file is empty.

Rules (a stamp in the `--write` catalog comes only from the resulting registry; any `verified` in the input is dropped):

| Result for a model | Stamp | Report |
|---|---|---|
| Call works, type matches, price read in the last 7 days | new, dated today | Verified |
| Price missing or older than 7 days | none | Prezzo non più confermato (never verified: `price_unchecked`) |
| Type differs, not a chat model, needs audio, unsupported parameter | none | Non risponde più if it was verified |
| Model not offered (404) | model removed from the catalog | Non risponde più if it was verified |
| Cannot be tested (realtime, audio, responses-only) | none | Non provabile col test |
| Rate limit, unreachable, upstream error | previous stamp kept up to 7 days | Da riprovare, then Timbro scaduto |
| Key rejected for one model, accepted for others | none | Accesso negato dall'account |
| Key rejected and nothing answers, or key missing for a provider that had one | previous stamps kept up to 7 days | Chiave non valida o assente |
| No key ever | none | Provider non verificabili oggi |

Exit code: `0` ok, `1` a verified model stopped answering, `3` a key problem or an expired stamp (wins over `1`), `2` the script failed. `--report <prefix>` writes `<prefix>.md` and `<prefix>.json` in every case. Two runs on the same day with the same results write the same files.

The daily run that publishes the default catalog applies this check before it publishes: it publishes with exit code 0, 1 or 3 and stops with 2.

### Caching and Refresh

The catalog is cached in memory for 6 hours after the first fetch. If any enabled repository fails to load, the cache lasts only 1 minute, so the next request retries; data already loaded for that repository keeps being served meanwhile. Each fetch times out after 10 seconds. All repositories are fetched together in a single batch. To force an immediate refresh, use the command below; if GitHub is unreachable at that moment, the previously loaded data keeps being served and the error shows in the repository status.

```bash
routerly catalog refresh
```

Or via the dashboard: **Settings > Provider Catalog > Refresh Cache** button.

### Multiple Repositories

You can add multiple custom repositories alongside the default one. When two repositories define the same provider, the one higher in the list (row 1) wins; the default repository is only used when no repository is configured.

Add a custom repo:

```bash
routerly catalog repos add https://your-org.com/catalog/
```

See [CLI: routerly catalog](../cli/commands.md#routerly-catalog) for full repository management commands, or use the dashboard **Settings > Provider Catalog** tab.

### Per-Repository Status

Each configured repository tracks:
- **Resolved File** — the filename of the catalog last successfully fetched (e.g. `providers.20260630120000.json`)
- **Updated At** — timestamp from the catalog registry (when the snapshot was created)
- **Last Checked** — when Routerly last attempted to fetch from this repo
- **Status** — Active (green), Disabled (muted), or Error (red with details)

### Catalog-Tracked Model Fields

When you add a model from the catalog, Routerly tracks which fields (input price, output price, context window, capabilities, etc.) came from the catalog. Catalog-tracked fields automatically sync with the provider's catalog every 6 hours — or immediately when you manually refresh the catalog via **Settings > Provider Catalog > Refresh Cache** or `routerly catalog refresh`.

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

## Privacy Metadata

A connection can declare whether its plan retains prompts, trains on them and where it processes them, so routers can require it. Routerly assumes nothing from the provider name, aggregators included. See [Concepts: Privacy](./privacy.md).

## Supported Providers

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
| TypeSafe AI | `typesafe` | API key | Decision model (see [Decision providers](./decision-providers.md)); not a chat provider |
| Custom | `custom` | Optional | Any OpenAI-compatible endpoint |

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

## Adding a Provider Model

All models must be registered in Routerly before they can be used. See [Concepts: Models](./models.md) for registration details.
