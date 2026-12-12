---
title: Models
sidebar_position: 3
---

# Models

A **model** in Routerly is a registered entry that maps a model identifier to a provider, its API credentials, pricing, and capabilities. You register each model once, and it becomes available to all routers.

---

## Registering a model

### CLI

```bash
routerly model add \
  --id gpt-5-mini \
  --provider openai \
  --api-key sk-YOUR_KEY
```

For well-known model IDs, pricing and capabilities are pre-filled from built-in presets. You can override them with additional flags.

```bash
routerly model add \
  --id my-fine-tune \
  --provider openai \
  --api-key sk-YOUR_KEY \
  --input-price 0.5 \
  --output-price 2.0 \
  --context-window 128000
```

Use `routerly model list` to see all registered models and `routerly model remove --id <id>` to delete one.

### Dashboard

1. Open **Models** in the sidebar
2. Click **+ New model**
3. Fill in: **Model ID**, **Provider**, **API key**
4. Pricing fields are pre-filled for known models — adjust if needed
5. Set **Capabilities** (tools, thinking, vision, JSON mode, embedding, streaming, audio) for use by the capability routing policy
6. Click **Save**

You can also **Clone** an existing model entry to register a fine-tune or variant quickly.

---

## Model configuration fields

| Field | Description |
|-------|-------------|
| **Model ID** | The identifier sent to the provider API (e.g. `gpt-5-mini`) |
| **Provider** | One of `openai`, `anthropic`, `gemini`, `mistral`, `cohere`, `xai`, `ollama`, `custom` |
| **API key** | Provider API key (AES-256 encrypted at rest) |
| **Base URL** | Override the provider endpoint (useful for proxies and custom providers) |
| **Input price** | Price per 1 million input tokens in USD |
| **Output price** | Price per 1 million output tokens in USD |
| **Cache price** | Price per 1 million cached input tokens (if the provider supports it) |
| **Context window** | Maximum number of tokens the model accepts |
| **Pricing tiers** | Optional: higher prices above a token-count threshold (see below) |
| **Capabilities** | `tools`, `thinking`, `vision`, `json`, `embedding`, `streaming`, `audio` (each optional) |
| **Enabled** | Toggle to temporarily disable a model without deleting it |

---

## Pricing tiers

Some models have different prices for long-context requests. A pricing tier sets the prices that apply when the input of a call is larger than its `above` threshold.

**Example — Google gemini-2.5-pro (catalog):**

| Input tokens | Input | Output | Cache read |
|--------------|-------|--------|------------|
| up to 200k | $1.25 / 1M | $10 / 1M | $0.125 / 1M |
| above 200k | $2.5 / 1M | $15 / 1M | $0.25 / 1M |

How the tier is chosen:

- The input token count of the call is the total, cached tokens included. A call of exactly `above` tokens stays on the base price.
- When several tiers apply, the one with the highest `above` wins, whatever the order in which they are stored.
- Input, output and cache read use the rates of the chosen tier. A tier without a cache read price bills cache reads at its input price, and cache writes at its input price too: the base cache write price does not apply above the threshold.
- Only tiers with `metric: "context_tokens"` are used. Other metrics are ignored.
- Usage, budgets and spend limits all count the tier price. Records written before a tier was changed keep their recorded cost.

## Price windows

Some providers charge less at certain hours (off-peak). A price window (`cost.pricingSchedule`) sets the prices that apply to calls started inside it; outside every window the base price and the model tiers apply. No window exists unless you add one.

**Example — `deepseek-flash` (catalog values, UTC):** the base price is the peak price (0.30 input, 0.006 cache, 1.20 output); every hour outside the peak (01:00-04:00 and 06:00-10:00 Monday to Friday) is off-peak at half price.

```json
"pricingSchedule": [
  { "label": "off-peak", "days": ["mon", "tue", "wed", "thu", "fri"], "from": "00:00", "to": "01:00", "timezone": "UTC", "inputPerMillion": 0.15, "outputPerMillion": 0.6, "cachePerMillion": 0.003 },
  { "label": "off-peak", "days": ["mon", "tue", "wed", "thu", "fri"], "from": "04:00", "to": "06:00", "timezone": "UTC", "inputPerMillion": 0.15, "outputPerMillion": 0.6, "cachePerMillion": 0.003 },
  { "label": "off-peak", "days": ["mon", "tue", "wed", "thu", "fri"], "from": "10:00", "to": "24:00", "timezone": "UTC", "inputPerMillion": 0.15, "outputPerMillion": 0.6, "cachePerMillion": 0.003 },
  { "label": "off-peak", "days": ["sat", "sun"], "from": "00:00", "to": "24:00", "timezone": "UTC", "inputPerMillion": 0.15, "outputPerMillion": 0.6, "cachePerMillion": 0.003 }
]
```

DeepSeek also bills Chinese public holidays at the off-peak price; windows cannot name dates, so on those days the cost is overstated (never understated).

How the window is chosen:

- The instant is the start of the call to the model (each fallback attempt has its own start). A call that runs across the end of a window keeps the window price.
- Times are the local clock of `timezone`. `from` is included, `to` excluded; `to: "24:00"` ends at midnight, and `00:00`-`24:00` is the whole day. A window with `from` later than `to` crosses midnight and `days` names the day it starts on.
- Daylight saving: a window that starts in a skipped hour starts at the first real instant after it; an hour that repeats counts twice (a 30-minute window inside it lasts 60 real minutes that day).
- A window has its own input, output and optional cache prices (absent cache prices bill at the window input price). When the model has pricing tiers, every window needs its own `pricingTiers`, used above their threshold as on the base price.
- Windows of a model cannot overlap, must share one timezone, and `from` must differ from `to`. The API refuses an invalid schedule (`400`); one written by hand in the configuration file is ignored as a whole, with a warning in the service log.
- The usage record names the window applied (`priceWindow`) next to `priceInput` and `priceOutput`; budgets and spend limits count the recorded cost. `GET /api/models` shows the price a call would pay now in `currentPrice` (`inputPerMillion`, `outputPerMillion`, `cachePerMillion` when the price in force has one, `window`) and, when a change is ahead, `nextChangeAt` and `next` (`at`, `inputPerMillion`, `outputPerMillion`, `cachePerMillion`, `window`: the price applied from that instant). The MCP model tools return the same object and `routerly model schedule <id>` prints a `Next price` line. The dashboard model list shows the current price (Input, Output and Cache) with the next change in small text under the input price (for example `Then 0.07 / 0.14 · today 16:30`, in the operator's local time) and the call page shows the applied price and window in the cost section.
- Dashboard: on the model page, **Price windows** (next to the pricing tiers) has one row per window: name, from, to (`HH:MM`, `24:00` allowed), days, input, output, cache and cache-write prices and, for a model with tiers, the window's own thresholds (with **Copy the thresholds of the base price**). The timezone is one field for all windows. The form sends the windows only when you changed them, so saving something else never touches them. Needs the permission `model:write`; without it the section is read only. API errors appear under the field of the window.
- From the catalog: when the provider catalog publishes windows for a model (`pricingSchedule` in Routerly-Providers, same shape), they are imported and kept in step by the catalog sync like the other prices; `catalogDefaults.pricingSchedule` always shows the catalog value. Windows you edit are pinned (`fieldOverrides.pricingSchedule`) and the sync never touches them. While the base input or output price is pinned the sync does not import catalog windows (their prices would not match your base). Catalog windows that are not valid with the model's prices (for example without tiers on a model with pinned tiers) leave the model's windows unchanged and log a warning; a catalog file with a malformed schedule has that field dropped on download (warning in the log), the rest of the model is kept.

---

## Capabilities

Capabilities control which models the **capability** routing policy will select. Set them accurately to get correct routing behaviour.

| Capability | Description |
|-----------|-------------|
| `tools` | Model supports tool/function call format (legacy name: `functionCalling`, still accepted and mapped to `tools`) |
| `thinking` | Model exposes chain-of-thought (e.g. o1, o3, Claude with extended thinking) |
| `vision` | Model can process image inputs |
| `json` | Model reliably generates valid JSON with `response_format: {type: "json_object"}` |
| `embedding` | Model is an embedding model: it serves embedding requests, not chat; **Test** (dashboard, `routerly model test`, `POST /api/models/:id/test`) probes it with one embedding request (`/api/embed` on Ollama, `/embeddings` elsewhere), never with a chat ping |
| `streaming` | Model supports streamed responses |
| `audio` | Model accepts audio input |
| `decision` | Decision model: answers the decision questions over chat and is never a chat candidate. Always on for TypeSafe AI (derived from the provider); on any other model only when declared (`decision=true`), off by default |

Each capability has three states: **declared true**, **declared false** and **not declared**. Not declared means unknown and compatible: the model stays eligible. Only an explicit `false` excludes the model for requests that need that capability.

Manage them from any surface:

- Dashboard: model form, *Capabilities* section, one *Not declared / Yes / No* selector per capability.
- CLI: `routerly model add|edit --capabilities tools,vision=false,streaming` (a bare key means true, `key=false` declares false, `--capabilities ""` clears all). `routerly model list` and `model show` display them.
- API: `capabilities` on `POST /api/models`, `PUT /api/models/:id` and `/api/instances`; `null` or `{}` clears. Unknown keys are rejected with `400`.

When the provider catalog lists capabilities for a model they are imported on sync; a capability you change by hand is pinned as an override and survives later syncs.

The catalog declares the same list (`tools`, `thinking`, `vision`, `json`, `embedding`, `streaming`, `audio`) with an official source for every value; `decision` is never in the catalog because Routerly derives it from the provider. A flag the catalog does not declare stays unknown. Definitions: `SCHEMA.md` in the Routerly-Providers repository. Catalog files for Routerly 0.6.0 and earlier carry `tools` under its old name `functionCalling`. On download Routerly drops any capability flag it does not know or whose value is not a boolean (a warning is logged). The catalog field `stripParams` (a list of request parameters the model rejects, e.g. `temperature` on `gpt-5-mini`) is read and removed from OpenAI-provider requests before forwarding.

### Reasoning detected by Ollama

For models on an `ollama` or `ollama-cloud` connection, Routerly asks the server itself whether the model reasons: `POST <endpoint without /v1>/api/show` with the upstream model name (5 s timeout; on `ollama-cloud` the connection key is sent as Bearer and never logged). The answer is stored on the model as `detectedDefaults`, read-only and written only by this probe:

| Field | Meaning |
|-------|---------|
| `thinking` | `true` when Ollama lists `thinking` among the model's capabilities, else `false` |
| `levels` | Reasoning levels (`low`, `medium`, `high`). Ollama never declares them: Routerly reads them from a table per architecture (`model_info["general.architecture"]`, else `details.family`). Today only `gptoss` is listed (`low`, `medium`, `high`); any other reasoning model has no `levels`, meaning *levels not known*. The table is not proven on every model of an architecture. |
| `source`, `at` | Always `ollama`; time of the probe |

The probe runs when an Ollama model is created (`POST /api/models`, `POST /api/instances`) or imported from the connection catalog, when a model is moved to another connection or upstream id, with an explicit sync of the connection (`POST /api/connections/:id/sync`, whose answer adds `reasoning: { detected, unchanged, failed }`), and with the periodic catalog sync for Ollama connections that have the catalog sync on. On creation and import it runs in the background: the answer does not wait for Ollama. Models of other providers are never probed.

If Ollama cannot be reached, times out, refuses the key or does not know the model, nothing fails: the previous `detectedDefaults` stays, and the explicit sync reports the reason (`offline`, `timeout`, `unauthorized`, `not_found`, `bad_response`). When the first model of a connection finds the server down (`offline`, `timeout`, `unauthorized`), the other models of that connection are not called, so a stopped Ollama costs one timeout.

`GET /api/models` and `GET /api/models/:id` show the answer as `detected` and, always, `effective` (`supported`, `levels`, `default`, `defaultLevel`, `origin`, `defaultOrigin`, `storedIgnored`). **Detect again** is `POST /api/models/:id/detect` (MCP `detect_model_reasoning`, permission `model:write`): it answers with the new value, or with the reason when Ollama does not answer. A manual default is set with `PUT /api/models/:id` (MCP `set_model_thinking`); a model Ollama declares as not reasoning refuses `thinking: true` and any level, and a level outside the detected `levels` is refused (`400 validation_failed`). A value saved before the detection and now excluded is kept, not applied (`storedIgnored`), and does not block other edits.

The probe never turns reasoning on and never changes `capabilities` or `fieldOverrides`: detecting that a model *can* reason is not the choice to make it reason. The default stays manual:

- `capabilities.thinking` — reasoning on or off by default (as before).
- `capabilities.thinkingLevel` — default level (`low`, `medium` or `high`) when the request sets none. Accepted by `capabilities` on `POST /api/models`, `PUT /api/models/:id` and `/api/instances`; any other value is rejected with `400`. The catalog sync keeps it when it replaces the capabilities.

A write that **sets** `thinking: true` or a `thinkingLevel` on a model Ollama declares not reasoning, or a level outside the detected `levels`, is rejected with `400 validation_failed` and `fields[{ path: "capabilities.thinking" | "capabilities.thinkingLevel" }]`. A value already stored never blocks other edits. At runtime a stored value the detection excludes is ignored (thinking off, level dropped) without changing the stored file. A model never probed, or of another provider, accepts any value, as an undeclared capability does.

---

## Model kind

Every model has one **kind**, which says what it is for:

| Kind | Serves | Stored as |
|------|--------|-----------|
| `chat` | chat requests; the only kind a router picks as chat candidate | neither flag (or `embedding: false` on an id that looks like an embedding model) |
| `embedding` | `/v1/embeddings`; never a chat candidate | `capabilities.embedding: true` |
| `decision` | the routing decision questions; never a chat candidate | `capabilities.decision: true` |

The kind is not a field of its own: it is read from the `embedding` and `decision` capability flags, so routing, the dashboard, the CLI and MCP always agree. Every model response carries it as `kind` (`GET /api/models`, `POST`/`PUT /api/models`, `/api/instances`, the catalog lists).

**When you do not set it**, the catalog decides; when the catalog says nothing, the id does: an id such as `text-embedding-3-small` or `nomic-embed-text` is saved as `embedding` when you add, import or sync it. A model that declares `embedding: false` stays chat whatever its id.

**Set it** on any surface:

- CLI: `routerly model add|edit --kind chat|embedding|decision`, `routerly connections import <connection> <models...> --kind embedding`. `routerly model list --kind embedding` filters; the *Type* column and the *Kind* line of `model show` display it.
- API: `kind` on `POST /api/models`, `PUT /api/models/:id`, `POST`/`PATCH /api/instances` and `POST /api/connections/:id/models/import` (one kind for every selected model). Details: [Management API](../api/management.md#model-kind).
- MCP: `set_model_kind`, `set_model_thinking`, `detect_model_reasoning` and `set_model_price_schedule` (permission `model:write`); `list_models` and `get_model` answer `kind`, `detected`, `effective`, `pricingSchedule` and `currentPrice`; `test_model` (permission `model:read`) runs the same probe as **Test**, reports it and stores nothing.

Rules:

- A kind you set pins the capabilities (`fieldOverrides.capabilities`): the catalog sync keeps it. A `text-embedding-*` model you set to `chat` stays chat after every sync.
- `kind` and `capabilities` in the same request must agree (`kind: chat` with `embedding: true` is refused with `400 validation_failed`, `fields[0].path = "kind"`).
- A decision provider (TypeSafe AI) only accepts `decision`.
- Changing the kind of a model used by routers, profiles or experiments is saved; the answer carries `warnings` (`code: kind_changed_in_use`) naming them. A model that becomes `embedding` or `decision` stops being a chat candidate of those routers.
- Routerly does not know which providers offer `/v1/embeddings`: `kind: embedding` is accepted on any provider. *Test* (`routerly model test <id>`, dashboard *Test*) calls the embeddings endpoint and reports the provider's answer.

**Upgrade.** At the first start after the upgrade, saved models whose id reads as embedding and that declare no `embedding` flag are marked `embedding` once (`instances.json` is backed up first, the audit records a `config:migrate` entry with the models and the routers, profiles and experiments that use them; the log lists them). Before, such a model was offered as chat candidate and the provider refused the chat requests. A model you want to keep as chat: `routerly model edit <id> --kind chat`.

## Assigning models to routers

A model is not usable in a router until it is assigned. From the CLI, add one model at a time:

```bash
routerly router model add "My App" gpt-5-mini
routerly router model add "My App" claude-haiku-4-5 --prompt "Use for short, cheap answers"
```

From the dashboard, open the router → **Routing** tab, then drag and drop models into the routing configuration.

---

## Cloning a model

Cloning is useful when you have a fine-tuned variant of a base model and want to reuse its pricing configuration:

1. Click the **Clone** icon next to a model in the list
2. Change the Model ID and API key
3. Adjust pricing if your fine-tune has different rates
4. Save

---

## Removing a model

:::warning
Removing a model that is assigned to active routers will cause routing failures for those routers. Remove the model from all router configurations first.
:::

```bash
routerly model remove --id gpt-5-mini
```
