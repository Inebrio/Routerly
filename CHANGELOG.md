# Changelog

All notable changes to Routerly are documented in this file. Format:
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

Every feature or bug fix lands an entry under **[Unreleased]** as part of
the change itself — never reconstructed after the fact. See
`CLAUDE.md`'s Changelog section.

---

## [Unreleased]

### Added
- Reversible PII masking (ROUT-565): PII policies get `mode: redact | reversible` (API, `routerly router pii add --mode`, dashboard Mode selector, profiles). Reversible masks the request with numbered placeholders (`[EMAIL_1]`), the upstream never sees the value, and the answer (text, tool arguments, streaming incl. placeholders split across chunks) gets the originals back. Per-request in-memory map, nothing stored or traced; verbatim pass-through routes answer 422. See docs/concepts/security.md.

### Changed
### Fixed
- Debug capture (ROUT-439): new `content:from-provider` snapshot with the answer as received from the provider (non-streaming), taken before PII/guardrail post-processing, so the diff shows what each step changed.
- Debug capture (ROUT-439): streamed answers now get `content:from-provider`, `content:postprocessed` and `content:returned` too (`content.responseText`, collected by pass-through taps, nothing buffered), so the PII/guardrail change on a stream is visible phase by phase.
- Debug capture (ROUT-439): the Router > General hint and the router docs now say captured text is visible only to users with `trace:read` (it said anyone who can read reports); retention help and docs list the `settings:write` permission it also needs.
- Debug capture (ROUT-439): with `traceContentRetentionHours: 0` captured text is no longer written to the usage record (it only reaches `trace:read` viewers on the live trace stream), so "0 = never stored" is true; the Settings hint, CLI help and docs also say that lowering the retention deletes older text within a minute.

- **Call configuration: supported settings are declared per model.** Models have two new optional capabilities, `reasoningEffort` and `verbosity` (`true` / `false`; absent = not declared, the built-in list applies as before). Declared values win over the model-name list in both directions, so a custom or local reasoning model can receive `effort` and a model can be excluded. They use the existing capability mechanism: Models > Capabilities, `routerly model add|edit --capabilities` and the API. Existing models and configurations behave exactly as before.
- **Call configuration editor.** Rewritten on shared controls: a switch instead of a raw checkbox, selects with a clear button instead of a fake «Unset» option, one switch per setting for «Replace the client's value», one card per complexity that adapts to narrow widths, theme tokens for the hard-cap warning, a link to the profile when the configuration is inherited. Validation is a single shared rule set (`validateCallConfig`) used by the API, CLI and dashboard.
- **Call configuration errors.** An invalid `callConfig` on a router now answers `400` with `{ "error": "invalid_call_config", "message", "fields": [{ "path", "message" }] }`; the CLI prints the failing fields.
- **Call configuration in reports.** Usage > Recent calls has a **Call config** column and `routerly report calls` a *Call config* column plus `--json` (with `callConfig`), so cost differences on the same model can be explained from the list.
- **Translations.** The call configuration texts are now translated in every dashboard language (35 languages had the English text).
### Fixed
- **Reasoning effort sent by the client survives the OpenAI↔Anthropic conversion.** An OpenAI client's `reasoning_effort` routed to a Claude model that supports it now reaches the provider as `output_config.effort` (it was dropped), and an Anthropic client's `output_config.effort` routed to an OpenAI reasoning model reaches it as `reasoning_effort`. Models that do not support the setting still never receive it (ROUT-306).
- Verbatim pass-through lanes (anthropic-oauth, anthropic API key, openai-oauth) now feed the provider circuit breaker and `provider.*` events like the adapter lane (a 429/5xx/401 opens it, a success closes it); the openai-oauth trace also carries the prompt when `traceContent` is on (ROUT-710).

### Added

- **Models of a custom endpoint.** A `custom` connection can list the models its upstream offers (OmniRoute, LiteLLM, vLLM, any OpenAI-compatible endpoint): `GET /api/connections/:id/models` (needs `connections:read`; the key is never returned; upstream failures are `502` `upstream_unreachable` | `upstream_unauthorized` | `upstream_invalid_response`), `routerly connections models <connection> [--json]`, and in the model form the **Model** field becomes a searchable list with a retry on error and typing as fallback. New guide «OmniRoute» (ROUT-547).

- **Debug capture of prompt and response text per routing system.** Off by default; switched on per router, orchestrator, passthrough (`traceContent`) and per routing profile (routing/judge calls only). The trace now shows the text phase by phase (`content:received`, `content:preprocessed`, `content:to-provider`, `content:postprocessed`, `content:returned`) with the change each step made. New permissions `trace:capture` (enable, retention, delete) and `trace:read` (see the text) apply to API, dashboard and CLI; text is kept `traceContentRetentionHours` (default 24) and can be deleted on demand (`DELETE /api/traces/content`, `routerly report trace-content-delete`); enable/disable/view/delete are audited. The Playground captures live only (header `x-routerly-capture: live`), never stored (ROUT-439).
- **Release gate on promotion.** `release.yml` now runs `scripts/release-proof.mjs check` before promoting an existing tag (`action == addChannel`: `gh release edit --latest` and the image re-tag), like `stable-pointer.yml` and `docker-rebuild.yml`; without a recorded proof for that version and commit the run fails (ROUT-602).
- **Compactor.** A router (kind `router`) can fit the request into the context window of the model of each attempt, after routing. Modes `never`, `if-needed`, `over-threshold` and `always`, a target percent of the window (default 80), and an ordered list of policies (`clear-tool-results`, `condense`, `truncate-oldest`) limited to the allowed loss classes (`lossless` and `recoverable` by default, `lossy` opt-in). Each attempt starts from the original request, and Anthropic thinking blocks are removed when the messages change. The request trace gains `compactor:check` and `compactor:step`, and the usage record a `compactor` object. The `llm-summary` policy (lossy, opt-in) replaces the oldest turns with a summary written by the router's `summaryModelId`: the call is its own usage record (`callType: "compaction"`, with cost), never compacted itself, subject to the budgets, cached per conversation (a cache hit costs 0 and writes no record) and fails open to the next policy (ROUT-756). Configure it with the new `compactor` field on `POST /api/routers` and `PUT /api/routers/:id` (needs `router:write` and `optimizers:manage`, `null` clears it, an absent field keeps the stored one), with `routerly router compactor show|set|clear`, or in the new Router > Compactor tab (ROUT-729).
- **Compactor visibility.** `GET /api/usage?savings=1` returns a `compactor` block (`calls`, `tokensSaved`, `summaryCostUsd`) next to `optimizers`, always present and zero when nothing was compacted; `routerly report savings` prints it as «What the compactor did» and `--json` carries it. The `trace:recap` entry gains `details.compactor`. The MCP `route_preview` tool adds a dry `compactor` decision (`fits`, `would-compact`, `would-skip`, `unchecked`, `disabled`) to each candidate of a router of kind `router`, without calling a model. `--caller compaction` filters `routerly report usage` and `report calls` (ROUT-729).
- **Context policy soft mode.** The `context` routing policy takes `allowCompaction`, `feasibilityRatio` (> 1, default 2) and `compactScore` (0 to 1, default 0.8). With `allowCompaction` on and the router's compactor active, a model whose window is too small stays a candidate instead of being excluded, up to `feasibilityRatio` times its window. Set in the routing policies editor (router and profile form) or with `routerly router routing policy enable <router> context --config '{"allowCompaction":true}'`; invalid values are rejected with 400 (ROUT-729).
- **Behaviour change: context check on by default.** Before each attempt of a router, the request size is estimated against the context window of the model about to be called. A candidate whose window cannot hold the request is skipped without calling the provider when a later candidate exists; the last candidate is always called, so the client still gets the provider's own error. Models without a known window are never skipped. The request payload is never modified. Opt out per router with `compactor.contextCheck: false` (ROUT-729).
- **Routing profiles: fallback strategy now drives retries.** The proxy retry loop reads the profile's `fallbackStrategy` on both lanes: `next-best` (default) moves to the next candidate, `retry-after-cooldown` waits 2 s and retries the same model (max 2 retries per request, skipped for models on health cooldown and for deterministic 4xx), `abort` returns the provider error at the first failure. Built-in Fast now behaves as declared. The field is editable again in the dashboard (with an abort warning) and with `routerly profiles create|update --fallback-strategy`; `profiles show|list` print it. Each decision is a `router:fallback` trace entry; no wire-format change (ROUT-682).
- **Security preview.** `POST /api/security/preview` (`router:read`, router scope) returns the guardrail rules and PII policies a request on the router would run, resolved like a real request, for the saved choice or an unsaved `security` value (profile id, `null`, `{ "mode": "custom" }`). The dashboard Security tab shows it as **Applies on this router** in Profile mode, and `routerly router show` prints it in a Security section. Switching the Security tab to Profile no longer preselects the first user profile: with no built-in it starts with no profile. `routerly optimizers preview` names profile mode with no profile `none (no profile)` instead of `custom` (ROUT-697).
- **Optimizer and Security: Profile with no profile.** In Routers > Optimizer and Security, **Profile** mode accepts zero profiles: clear the dropdown and save. The router stores `optimizerProfileId` / `securityProfileId` as `null` (profile mode, no profile), distinct from absent (Custom): no optimizer step, guardrail or PII policy applies, the saved Custom settings are kept but ignored, and the preview runs zero steps (`pipeline.kind: "none"`). `PUT /api/routers/:id/profiles` now uses `null` for no profile and `{ "mode": "custom" }` for Custom (`routing: null` is rejected); `routerly profiles set --none` now means no profile and the new `--custom` goes back to Custom (**behaviour change**: before, `--none` meant Custom). The pre-release built-in `optimizer-none` and `security-none` presets are removed; routers bound to them are migrated to `null` at startup, after a backup of `routers.json`. `routerly router show` prints the optimizer profile and a Security section with what the router runs (ROUT-696, ROUT-697).
- **Models API: `verifiedCapabilities` and `verifiedAt`.** `GET /api/models` entries of checked models now also carry `verifiedCapabilities` and `verifiedAt`, flat aliases of `conformance.verified` and `conformance.verifiedAt`; `conformance` is unchanged (ROUT-723).

### Changed

- **Catalog capabilities match the product.** The Routerly-Providers catalog declares `tools` (was `functionCalling`), `thinking`, `vision`, `json`, `embedding`, `streaming` and `audio`, each value with an official source in `capabilities-sources.json`; an absent flag is unknown. A check (`scripts/check-capabilities.mjs`, also in CI) fails on unknown or legacy flags, wrong types and values without a source. Catalog files for Routerly 0.6.0 and earlier keep the old name `functionCalling`. The daily catalog run writes the source of every capability it applies into the same register.
- **README as landing page.** New positioning, a first proof with a decision-trace image, three routing recipes, a benchmark with its limits, a dated comparison with sources and a list of known limits. Install commands, comparison and tagline in `docs/intro.md` and the quick-start pins aligned to 0.6.1 (ROUT-731).

- **Quick proof check script.** `scripts/first-result.mjs` runs the README «Quick proof» commands: `--check-help` (every CLI command exists), `--check-ui` (the dashboard path named in the README exists), `--time <file>` (per-step timings of the whole path, including the call and the router token). It fails when the section or its commands are missing. README now names the dashboard section «Trace Log» (ROUT-733).

### Fixed
- Anthropic lane (`/v1/messages`): the `context`, `capability`, `semantic-intent` and `llm` routing policies now read the raw Anthropic body through one shared reader (`routing/request-content.ts`): the context estimate counts `system`, `tools`, `tool_use` and `tool_result`, `image` blocks exclude models without vision, intent and llm routing use the real user text and the `system` field (ROUT-672).

- **Catalog: unpinning a field the catalog no longer carries removes it.** Resetting a pinned price, cache price, pricing tiers, context window or capabilities to the catalog now removes the value when the catalog entry has none (context window back to 0 = unknown), the same rule as the catalog sync, instead of keeping the old value (ROUT-645).

- **A refused prompt no longer locks the model out.** A `content-safety` fault used to remove the model from every router for 5 minutes; it is now recorded as last fault only (ROUT-630).
- **A refused prompt no longer counts as a model error.** The usage record of a moderation refusal now carries `moderationRefusal: true`; the `health` policy, the Orchestrator's router health and the health report skip it, so the refusing model is no longer excluded from every router for about 20 minutes and, with `moderationFallback` off, the next request again receives the original refusal (ROUT-630).
- **Anthropic JSON mode.** `response_format: {type: "json_object"}` on `anthropic` and `anthropic-oauth` models is no longer ignored: the request gets a system instruction asking for a bare JSON object, and when the model still wraps its whole reply in a single markdown code fence (chat and streaming) Routerly removes that fence. This is the only reply change and applies only when the client asked for `json_object` (ROUT-728).
- **llmlingua-2 availability.** The optimizer no longer reports `@huggingface/transformers is not installed` when the package is present but `onnxruntime-node` cannot load (musl/Alpine, the official Docker image): the real cause (e.g. `ERR_DLOPEN_FAILED`) is kept in the trace, and the management API (`runtimeError`), CLI and dashboard show llmlingua-2 as unavailable on that host instead of offering a download (ROUT-715).
- **Service crash under concurrent requests.** Usage writes are now serialized in-process and a failed usage write is logged instead of propagating, so an `ELOCKED` on `usage.ndjson` can no longer terminate the service or fail a request (ROUT-737).
- **CLI: interactive prompts without a terminal fail cleanly.** With stdin closed (`</dev/null`, a pipe at EOF, a script) every Inquirer prompt (`auth login`, `router pii add`, `clients configure`, `permissions fix`, model and guardrail wizards) now prints `Error: input closed before the prompt was answered (no interactive terminal)…` on stderr and exits 1 instead of a stack trace with exit 0; `routerly update run` without `--yes` does the same instead of exiting 0 without updating.
- **Provider catalog.** Removed `openai/gpt-4.1-nano` and `openai/o1`, shut down by OpenAI on 2026-10-23 (requests answered 404 `model_not_found`); the providers docs table and the demo guide follow. The service now marks both models `deprecated` in the catalog it serves even when the remote provider catalog still lists them, so `/api/models/catalog` (CLI `routerly model discover`) and the dashboard model preset dropdown no longer offer them (ROUT-743).
- **Routing overhead no longer grows with the usage history.** The `health`, `performance`, `fairness` and `rate-limit` policies, the orchestrator scoring and the MCP usage summary re-read and re-parsed the whole `usage.ndjson` on every request (≈ +490 ms p50 at ~11k records). Usage is now served from an in-memory mirror refreshed incrementally (only appended bytes are parsed; a retention rewrite triggers a full reload) and these readers ask only for their own time window. No wire-format change.

- **Provider catalog.** A failed catalog fetch (network down, 5xx, checksum mismatch) is no longer cached for 6 hours: it is retried after 1 minute, previous data keeps being served, and each fetch times out after 10 seconds (ROUT-644).
- **Management API docs.** `docs/api/management.md` no longer documents a `GET /api/models/:id` route, which does not exist; a single model, including its `conformance` result, is read from `GET /api/models` (ROUT-713).
- **Provider catalog.** A failed catalog fetch (network down, 5xx, checksum mismatch) is no longer cached for 6 hours: it is retried after 1 minute, previous data keeps being served, and each fetch times out after 10 seconds. A manual refresh (`routerly catalog refresh`, `POST /api/catalog/refresh`) with GitHub unreachable no longer drops the data already loaded (ROUT-644).

### Added

- **Moderation fallback (per router).** New router setting `moderationFallback` (dashboard General tab, `routerly router edit --moderation-fallback`, `PUT /api/routers/:id`), off by default. When a provider refuses a request for content-policy reasons and returns it as an error, the router tries a model on a different provider (at most two, never one that refused recently) and returns the first refusal if none answers. The same switch also covers refusals the model gives in a normal answer: Anthropic `stop_reason: refusal` (now mapped to `finish_reason: content_filter` by the adapter), OpenAI `content_filter` / `message.refusal`, Bedrock guardrail stops; in streaming only before the first content reaches the client. The switch is traced (`router:moderation_fallback`) and audited (`proxy:moderation_fallback`) (ROUT-630).
- **Moderation fallback documented, provider mocks can refuse.** New concept section in `docs/concepts/routing.md`; an invalid `moderationFallback` now answers `400 validation_failed` with `fields` (error contract); the router General tab uses the shared switch; the official provider mocks (Azure, Vertex) gain `mock-refuse`, `mock-refusal` and `mock-refusal-late` to exercise refusals end to end (ROUT-630).
- **Connections load their models from the catalog and track availability.** A connection with catalog sync on (default for new connections except `ollama`, `custom`, `azure-openai`) adds the provider's catalog models, configured with catalog values but disabled and marked new. Models the catalog drops or deprecates are disabled and flagged unavailable (re-enabled when they return, unless you disabled them yourself): they stay in their routers, routing skips them, a failing catalog repo changes nothing, a `config.model_unavailable` notification names the affected routers, and `config.model_restored` fires when they return. Fields edited by hand are never overwritten, limits are never set automatically, and models you delete are not re-added. Sync runs on connection create/edit, `catalog refresh`, the new `POST /api/connections/:id/sync` and every 6 hours; `POST /api/models/state` enables or disables models in bulk (all-or-nothing). CLI: `model show` lists the routers using a model, `router show`/`router model list` show unavailable models, `connections sync`, `--catalog-sync/--no-catalog-sync`, `model enable|disable [--connection] [--new]`, `model edit --reset`, status column. Dashboard: status column and filter, bulk bar, Sync button, catalog-sync switch, origin of each value with reset. MCP `list_models` returns `enabled` and `status`. `PUT /api/models/:id` now keeps the new flags. Requests and responses are unchanged (ROUT-437).
- **Selector restricted to `argmax` and `weighted-random`.** A selector now only receives the scores computed by the policies and picks among the remaining candidates; it never reads cost, latency, history or counters (that is what policies are for). `cheapest`, `lowest-latency` and `round-robin` are removed, together with their dead code. The selector is editable again in the dashboard profile form and shown in the profile list (ROUT-681).
- **Profile migration keeps a backup; selector shown translated in the list.** Before the startup migration rewrites `profiles.json` or `routers.json` it copies each to `<file>.pre-migrate.bak` (first copy kept). The Profiles list shows the selector with the same translated label as the form, and the form's selector block follows the fallback-strategy block (ROUT-681).
- **CLI: `routerly profiles create|update --selector <argmax|weighted-random>`.** Routing profiles only; an invalid value is rejected on stderr with exit code 1 and the list of valid values. `profiles show` prints the selector and `profiles list` includes it in the summary (ROUT-681).
- **Management API: removed selector values are rejected.** `POST /api/profiles` and `PATCH /api/profiles/:id` answer 400 for `cheapest`, `lowest-latency` and `round-robin` with `selector "<value>" was removed: use "argmax" with the "<cheapest|performance|fairness>" policy`; any other unknown value lists the valid ones. Payload shape and permissions unchanged (ROUT-681).
- **Automatic migration of profiles with a removed selector.** At startup, user profiles using `cheapest`, `lowest-latency` or `round-robin` become `argmax`, and the equivalent policy (`cheapest`, `performance`, `fairness`) is appended or, if present but disabled, enabled, so the profile keeps its criterion. The built-in presets follow: `cheap` and `fast` use `argmax` (policies unchanged); legacy `offline` is `argmax` with `health`, `cheapest`, `fairness`. `fairness` weighs the recent share of successful calls, so it spreads traffic by usage and is not a strict rotation. A profile not yet migrated at runtime is ranked with `argmax` instead of failing (ROUT-681).
- **Full model capabilities.** A model can declare `tools`, `thinking`, `vision`, `json`, `embedding`, `streaming` and `audio` (true, false or not declared; `decision` stays derived from the provider). Declared from the dashboard model form, `routerly model add|edit --capabilities tools,vision=false` and the management API (`/api/models`, `/api/instances`), which validates the keys, accepts `null`/`{}` to clear them (ROUT-413) and keeps `functionCalling` as an alias of `tools`. Catalog sync imports them and keeps manual changes; the `capability` routing policy now also excludes models declaring `streaming: false` for stream requests and `audio: false` for audio input. Older Routerly versions do not read a `tools` value written by this version.
- **Provider compatibility layer and conformance suite.** Per-provider request restrictions are now declarative compat profiles applied in one place (`normalizeRequest`) for every lane, replacing the DeepSeek and Codex local patches (ROUT-703, ROUT-704). `routerly model conformance <id>` / `POST /api/models/:id/conformance` / the Models page action run a fixed corpus (chat, streaming, tools, JSON mode, vision, thinking) and store verified capabilities with the date; `model list|show` and the Models page show `unverified`, `conformant` or `limited`. New reference `docs/reference/provider-compatibility.md`. No wire-format change (ROUT-713).
- **Router "Logs" tab renamed Usage.** The router detail tab is now called Usage in every language, and each row links to its usage record (middle click and Ctrl/Cmd+click open a new tab). Live refresh and filters were already there and are unchanged (ROUT-712).
- **One kind of personal access token, for the management API and MCP.** A token (`sk-rt-api-…` for the management API and CLI, `sk-rt-mcp-…` for `/mcp`) has a use, an optional scope (permissions ⊆ the owner's; mandatory for the API) and an expiry (mandatory, max 365 days, for the API). Effective rights are the scope intersected with the owner's current role; only the SHA-256 hash is stored and the value is shown once. Every use is audited as `access_token:use` with the token name, and the service warns in the log (startup, then daily) and the dashboard flags tokens expiring within 7 days. An API token cannot reach `/api/auth/*` or `/api/me*` (except `GET /api/me`, which also returns `tokenExpiresAt`), so it cannot mint tokens or change credentials. Management API: `GET/POST /api/me/access-tokens`, `DELETE /api/me/access-tokens/:id`, errors in the `{ error, message, fields }` contract (`token_*` codes). CLI: `routerly token list|create|revoke` (`--for api|mcp`, `--scope <list|read-only|full>`, `--days`/`--expires`) and `auth login --token`. Dashboard: one Profile › Access tokens tab and one creation page, with permissions grouped by area and named in words (shared `PermissionPicker`, also used by the Roles page). **Migration:** at startup `user.mcpTokens` is folded into `user.accessTokens` (hashes unchanged, so existing MCP tokens keep working; `users.json` is backed up first, the step is idempotent). **Deprecated:** `/api/me/mcp-tokens` and `routerly mcp token …` stay as aliases for one release; `/dashboard/profile/mcp` and `/profile/api-tokens` redirect to `/dashboard/profile/tokens`. No wire-format change (ROUT-654).
- **Decision models (TypeSafe AI).** New `typesafe` provider: configure a connection and a model (`jev-latest`) from the API, `routerly connections add` / `routerly model add` and the dashboard, and test it. The model carries `capabilities.decision: true` (derived from the provider, additive field in `GET /api/models`, `/api/models/catalog` and provider descriptors, new `decision` descriptor protocol). Decision models are excluded from chat routing and chat model pickers and trigger a router warning; a decision-model failure never fails a client request. No wire-format change (ROUT-244).
- **Decision models: CLI parity, one selector builder, honest price and data notice.** `routerly model test <id>` probes any model (decision models with one yes/no question) and `model show` states that a decision model is not a chat model. Dashboard: one shared `modelsOfKind` / `modelOptions` (chat or decision) replaces the per-selector filters in routing, security rules, optimizer, Compactor, experiments and profiles; the decision badge and notices use shared classes and tokens; prices are optional for providers that do not publish one, and the connection and model forms say that request and response text is sent to the provider. Service: `isDecisionModel` is the single reading of the flag, and `decisionTraceEntry` gives every feature the same `decision:ok` / `decision:error` trace entry (ROUT-244).
- **Decision models: list fixes.** Connections and Models show the same provider name; every provider without its own colour gets the neutral pill; a decision model with no published price shows `-` instead of `$0` in the dashboard and `routerly model list/show`; docs say to enable the catalog model after `connections add` instead of adding it twice (ROUT-244).
- **UAT catalog lint.** `npm run uat:lint` (`docs/uat/lint.mjs`) checks every case against the real code: heading and fields, duplicate ids, `routerly` commands and flags, `METHOD /path` routes, status codes of `/api/*` routes and quoted texts. It is part of the Definition of Done and runs at release close with `--strict`. About 150 cases were realigned to current behaviour, one was removed (ROUT-632).
- **Passthrough exceptions.** A passthrough router can list ordered rules (`match` pattern with `*` wildcard, `targetModelId`) that send requests for specific model names to one of its own models; the first match wins. They apply only on the token-authenticated lanes, never on `/passthrough/<slug>/*`, and the client's credential never reaches the target. No wire-format change: the usage record gains `routedBy: "exception"` and the trace a `router:exception` entry. Each rule has a stable `id` (rules saved earlier get one at startup, with a backup of `routers.json` first). Management API: `PUT /api/routers/:id` accepts `exceptions` (omitted keeps, `[]` clears, array replaces and defines the matching order); errors use the `{ error, message, fields }` contract (`400 validation_failed`, `422 exceptions_not_supported | exception_target_not_in_router | exception_duplicate_match`). CLI: `router passthrough exception list|add|remove|move [--json]` (rules are addressed by id, not by index), and `report calls` marks the model `(exception)`. Dashboard: Exceptions card on the router's Routing tab with a shared reorderable list (drag or keyboard), readable target selector, per-field errors and read-only state; a **Routed by** field in the usage trace and a label in the Usage list (ROUT-237).
- **One-provider routing guide.** New `docs/guides/single-provider-routing.md` (README entry, links from the routing concept page): automatic routing, `model-preference`, fallback and no-candidate behaviour inside a pool made of one provider's models, with the limits of the static pool (ROUT-569).
- **Unified call timeline.** Each client request is now one ordered sequence of events: routing, guardrail and judge calls, every upstream attempt (with fallback), MCP tool calls and proxied routes that are not model calls. New `GET /api/timeline` and `GET /api/timeline/:id` (both `report:read`) and `routerly report timeline [id]` (filters, `--json`). Non-model events are stored in a separate `data/activity.ndjson` with the same retention as usage, so Usage totals are unchanged and no wire format is touched (ROUT-563).
- **Secret scanning on commit, push and CI.** gitleaks runs in the `pre-commit` and `pre-push` hooks and as the CI job `Secret scan` on every PR and push to `main`, `next`, `develop`; findings are redacted so a secret never reaches a log. Config in `.gitleaks.toml`, runner `scripts/secret-scan.sh`, guide `docs/contributing/secret-scanning.md` (ROUT-591).
- **Deleted models stay visible in usage reports.** Usage records of a deleted model were never removed, but the dashboard model filter could no longer select it and nothing marked it. `GET /api/usage` now returns `deletedModelIds` (additive field), the Usage page lists those models in the model filter and tags them "deleted" in the per-model table, and `routerly report` appends `(deleted)` to their name. A model recreated with the same id continues in the same row (ROUT-292).
- **Call configuration by request complexity.** A router or routing profile can opt in to choosing reasoning effort, output token cap and verbosity per request from its size, tools and message count (low / medium / high tiers, configurable thresholds). Settings are applied per candidate model on every attempt, only where the model's provider documents them (Anthropic `output_config.effort`, OpenAI `reasoning_effort` / `verbosity`, Responses `reasoning.effort` / `text.verbosity`, `max_tokens`); unknown models and providers get nothing. A value the client already sent is kept unless the policy is `override`. With no config, or `enabled: false`, the request is forwarded byte-identical (ROUT-306).
- **Management API: `callConfig` on routers and routing profiles.** `POST/PUT /api/routers` and profile create/patch accept `callConfig` (`{ enabled, tiers, clientValues?, thresholds? }`); `null` clears it, an invalid shape returns 400, permissions are unchanged. `UsageRecord.callConfig` (`{ tier, source, applied, skipped? }`) records what was sent per call, the `model:request` trace entry carries `callSettings`, the `router:call-config` trace entry shows the decision, and the MCP `route_preview` tool returns `callConfig` (ROUT-306).
- **Guide: compare prices of the same model across providers.** New `docs/guides/compare-model-prices.md` and a README entry: find offers with **Models › Discover**, `routerly model discover` or `GET /api/models/catalog`, tell published catalog price, custom price and effective cost apart, rules for deciding two offers are the same model, a worked workload calculation and cache. The models and CLI docs now state that Discovery shows per-1M prices while the CLI and API use per-1K, and that the catalog has no cache price and no automatic grouping (ROUT-568).
- **OmniRoute as an upstream.** New guide `docs/guides/omniroute.md`: register an OmniRoute instance as a `custom` connection (`--provider-name omniroute`) and route to its models from any Routerly router (ROUT-547).
- **Configurable ranking algorithm.** Routers and routing profiles carry an optional `rankingAlgorithm` (only `default` today, which is the current weighted-mean ranking plus selector, so behaviour is unchanged when unset). A routing profile bound to a router wins over the router's own value. Management API: `POST/PUT /api/routers` and `POST/PATCH /api/profiles` accept `rankingAlgorithm` (400 for an unknown id). CLI: `router routing update --ranking-algorithm`, `router routing show [--json]`, `profiles create|update --ranking-algorithm`, `profiles update`. Trace (management only, no wire-format change): `router:profile` carries `rankingAlgorithm`, `router:recap` carries `rankingAlgorithm` and `rankingSource`, and orchestrators emit an `orchestrator:recap` event. Dashboard: one shared `RankingAlgorithmField` above "Routing Policies" on router, orchestrator and profile pages; a router bound to a profile shows it disabled with a "from profile" badge (ROUT-298).
- **Installer sandbox.** `install.mjs --sandbox <dir>` (or `ROUTERLY_INSTALL_SANDBOX`) runs install and uninstall entirely under `<dir>`: no daemon, no sudo, no real folders. Under `ROUTERLY_INSTALL_TEST=1`, `VITEST` or `NODE_ENV=test` the installer refuses to run without a sandbox, uninstall asks separately before removing the service data folder, and it never installs into a non-empty folder that is not a Routerly install. `scripts/backup-code.sh` and `scripts/restore-code.sh` back up and restore the working-code folders (`code`, `repo2`, `components/*`, and the worktrees of `worktrees/` and `work/`; the restore relinks every worktree to the restored repos and rewrites its tracked files; 7 days kept, archive verified, `--check` alarm after 24 h; cron file versioned in `scripts/routerly-code-backup.cron`; documented in `docs/contributing/installer-testing.md`).

### Changed

- **A moderation refusal no longer falls through silently.** With `moderationFallback` off (default) a refusal returned as an error (400 `content_filter`/`safety`, 403 policy block) now ends the request with the original error instead of trying the next candidate. The classifier also recognises the documented Azure, Gemini, Mistral and OpenRouter policy errors (ROUT-630). Errors thrown by the OpenAI/Azure SDK (which exposes only the inner `{message,type,code}` object) and Bedrock JSON errors are now put back in the `{error: {...}}` envelope before classification, so a real `400 content_filter` is recognised as a refusal instead of a generic invalid request (ROUT-630).
- **Budget docs match the code.** `docs/concepts/budgets-and-limits.md` no longer describes organisation/team spend groups (`spendGroupId`, `parentGroupId`, `/api/spend-groups`): that code was removed in an earlier release. The guide now has a level matrix (model, router, token), the real exhaustion response (HTTP 429, per lane), where `limitsMode` can be set, a two-team example and the status of SSO group mapping (not available). README states the same (ROUT-567).
- **Release gate: no overwrite without a real-test proof.** `stable-pointer` and `docker-rebuild` (on an already-tagged version) now refuse unless `scripts/release-proof.mjs` finds a proof tag recorded for that exact version and commit, at most 7 days old (ROUT-602).
- **Release versions are chosen by hand.** `release.yml` takes a required `version` input (`gh workflow run release.yml --ref <branch> -f version=X.Y.Z`) instead of computing it from commits; semantic-release and `release.config.mjs` are removed. Tag, GitHub Release (tarball, install scripts, git-cliff notes), Docker, docs and channel pointers behave as before; a version not above the latest reachable tag is refused, an existing tag is promoted to the dispatched channel (ROUT-548).
- **`/v1/messages` message id in Anthropic shape.** Non-stream responses converted from a chat completion (e.g. via anthropic-web) return `msg_…` instead of `chatcmpl-…` (ROUT-488).
- **CLI test suite stable under load.** `packages/cli` sets `testTimeout` to 120s (ROUT-426, was 30s in ROUT-556) so cold dynamic imports no longer fail `auth login` / `router pii add` tests on a busy machine (ROUT-556).
- **Dashboard test suite stable under load.** `packages/dashboard` test setup raises the Testing Library `waitFor` timeout from 1s to 10s so `App.test` no longer times out on a busy machine (ROUT-559).
- **Dashboard permission-blocked modal tests no longer flake.** The `App.test` cases for the `lr-permission-blocked` event re-dispatch it until the listener observes it, so a cold, loaded run cannot lose the event (ROUT-561).
- **Version 0.6.0.** The next release is numbered 0.6.0: while the major is 0, `release.config.mjs` maps a BREAKING CHANGE to a minor bump instead of 1.0.0. The breaking change in this release is that `develop` is now its own channel instead of an alias for `next` (ROUT-539).

### Fixed
- **Catalog sync removes dropped fields.** When the catalog no longer carries `cache`, `cacheWrite`, `pricingTiers`, `contextWindow` (reset to 0 = unknown) or `capabilities` for a model, the sync now removes them from the model unless the field is overridden, so cost and `catalogDefaults` no longer diverge (ROUT-645).

- **Router assignment now restricts the management API.** A user assigned to specific routers (`routerIds`) no longer lists other routers, cannot call `/api/routers/:id/*` on them (403, including token create) and sees only their usage records in reports, sessions and leaderboard, timeline, traces (stream included) and optimizer preview; the 403 body is `{error:"router_not_assigned"}`. Unassigned users are unchanged (ROUT-596).
- **Docs 0.6.0 channel wording.** The 0.6.0 breaking-changes entry no longer says `stable` is rejected (it is valid since ROUT-551); the Docker examples in the installation guide use `v0.6.0`; `configuration.md` and the `GET /api/system/releases` example list `stable` among the update channels (ROUT-580). A test in `test/version-consistency.test.ts` now fails when README or docs pin a version other than the package version. The README, intro and self-hosting guide no longer pin the stale `v0.5.3`, and the README channel list includes `stable`.
- **Router assignment now restricts the management API.** A user assigned to specific routers (`routerIds`) no longer lists other routers, cannot call `/api/routers/:id/*` on them (403, including token create) and sees only their usage records in reports, sessions and leaderboard. Unassigned users are unchanged (ROUT-596).
- **DeepSeek fallback mid-conversation.** A request with `tools` whose history has assistant turns without `reasoning_content` (coming from another model) no longer fails with HTTP 400; the adapter sends `thinking: {"type":"disabled"}` in that case only (unless the client set `thinking`). DeepSeek is recognised by provider `deepseek` or by a `*.deepseek.com` endpoint on a `custom` model.
- **anthropic-oauth as routing model.** The API (routers and profiles, so CLI and dashboard) now refuses an `anthropic-oauth` model as routing, routing-fallback or guardrail judge/embedding model, in routers and in routing and security profiles (Anthropic rejects subscription tokens outside Claude Code with 429), and a failed routing (scoring) call no longer counts against the model's health.
- **Pass-through traces were empty.** Requests forwarded verbatim to `anthropic-oauth` / `anthropic` models ended with `trace:recap` `incomplete`, 0 attempts and 0 tokens, and the usage record carried no trace. The trace now reports the attempt, the outcome, tokens, cost and latency once the response is relayed, plus prompt and answer text when the router has `traceContent` on. No wire-format change (ROUT-710).
- **`router show` and `router routing show` display the bound profile.** A router using a routing profile showed "none enabled" / "No routing policies configured" although the profile's policies were in force. The service now returns a read-only `effectiveRouting` on every router of `GET /api/routers` and `PUT /api/routers/:id` (routing and optimizer profile as `{ id, label, version, builtin }`, the policies in force, their source, the ranking algorithm, and the id of a profile that no longer exists), computed with the routing's own resolvers and needing only `router:read`. The CLI prints it (profile label/id/version, policies with `key=value` settings, `profile` vs `router` source; `routing show --json` gains `routingProfile` and `effectiveRouting`; `profiles show` prints policy settings in the same form). The dashboard shows it in one shared component: Routers list (Policies column, no extra profile request), router header and Routing tab (also without `profiles:read`), with each policy's settings under the policies editor's translated labels; the editor's remaining hard-coded labels (Memory, Thinking, Include reason, Window, Bonus) are translated too (ROUT-685).

- **Policies read the Anthropic body correctly.** On `/v1/messages` the `context` policy now counts `system`, `tools`, `tool_use` input and `tool_result` content (it used to see only text blocks), `capability` detects `image` blocks (vision:false models are excluded), and `semantic-intent` classifies the last user text block of an array content instead of ignoring it.

- **Anthropic adapter: thinking works on current Claude models.** With `capabilities.thinking`, the adapter sent `thinking: {type: "enabled", budget_tokens}`, which Claude 4.7+ and 5.x reject with HTTP 400. It now sends `{type: "adaptive"}` for every model except Claude 3.x and 4.0-4.5, which keep the budgeted form (ROUT-671).
- **gpt-6 token limit.** `max_tokens` is now sent as `max_completion_tokens` to every `gpt-5`-and-later OpenAI model (`gpt-6-luna`, `gpt-6.1-sol`, ...) instead of failing with HTTP 400; the check is generation-agnostic and lives, with the reasoning-effort and verbosity rules, in one shared module (`openai-models`), so `gpt-6` models also get `reasoning_effort` and the effort/verbosity call settings in dashboard, CLI and router. `gpt-4*` models are unchanged (ROUT-670).
- **Catalog sync runs on its own.** The service now applies the provider catalog to registered models at startup and every ~6 hours, without opening the dashboard or pressing Refresh; `fieldOverrides` are respected and a failed fetch changes nothing (the error shows in `catalog status`).
- **Reasoning survives tool continuations.** The reasoning a model returns (`reasoning_content`) is remembered by the gateway (in memory, one hour, keyed by tool-call id or reply text) and sent back with the next tool-result turn for providers whose compat profile declares `reasoningPassback`, on chat, streaming and the Anthropic Messages lane, so DeepSeek keeps thinking enabled in agentic sessions. Only when the reasoning is no longer available (restart, expiry) does the request go out with thinking disabled, as before. The per-name DeepSeek check in the custom adapter is gone; a custom endpoint on `deepseek.com` follows the DeepSeek profile (ROUT-704).
- **`/v1/messages` falls back on network errors.** With `anthropic` or `anthropic-oauth` candidates, a failed connection to the provider (DNS, refused connection, TLS) now moves on to the next candidate like an HTTP error does; the 502 `api_error` is returned only when no candidate remains. No wire-format change (ROUT-668).
- **gpt-5.6 / gpt-6 with tools.** Requests with function tools to `gpt-5.6-*` and `gpt-6-*` no longer fail with HTTP 400 on chat completions: when neither the client nor the router sets a reasoning effort, the OpenAI adapter sends `reasoning_effort: "none"` (an effort set by the client or the router is forwarded untouched; other models are unchanged) (ROUT-669).
- **`/v1/messages` falls back on network errors.** With `anthropic` or `anthropic-oauth` candidates, a failed connection to the provider (DNS, refused connection, TLS) now moves on to the next candidate like an HTTP error does; the 502 `api_error` is returned only when no candidate remains. No wire-format change (ROUT-668).
- **gpt-5.6 / gpt-6 with tools.** Requests with function tools to `gpt-5.6-*` and `gpt-6-*` no longer fail with HTTP 400 on chat completions: when neither the client nor the router sets a reasoning effort, the OpenAI compat profile (`toolsDefaults`, only provider `openai`) sends `reasoning_effort: "none"` (an effort set by the client or the router is forwarded untouched; other models are unchanged) ; `gpt-6` is now treated as a reasoning model so its client effort is no longer dropped (ROUT-669).
- **Tool schemas through openai-oauth.** The `pattern` keyword is removed from tool `parameters` before the request goes to the Responses API, which rejected valid patterns such as `^[^\\0]*$` (Claude Code's `Artifact` tool) with 400 "is not a regex". Only the validation hint is dropped; payload otherwise unchanged (ROUT-703).
- **Routerly token no longer forwarded upstream on the passthrough fallback.** On the authenticated lanes (`/v1/chat/completions`, `/v1/responses`, `/v1/messages`) the raw-forward of a passthrough router sent the client's Routerly token to api.openai.com / api.anthropic.com. Every header carrying it (`Authorization` and/or `x-api-key`, also when both hold the same token) is now dropped; every other header, including a client's own upstream key, is unchanged. `/passthrough/<slug>/*` is untouched (ROUT-636).
- **Token `limitsMode` was ignored.** `PUT /api/routers/:id/tokens/:tokenId` silently dropped `limitsMode` from `models[]`, so `extend` and `disable` could not be set. It is now accepted (400 in the error contract `{ error, message, fields[] }` for a value other than `replace|extend|disable` or a malformed limit), saved and returned; `router token edit --limits-mode <model>:<mode>` and a mode selector in the dashboard token editor set it; the token editor is read-only with a reason for users without `router:write`/`token:write`, and the Tokens tab lists each model's mode (ROUT-624).
- **Upstream 429 reaches the client as 429.** When every candidate fails and the last upstream answer is a 429 (e.g. `anthropic-web` rate limit), the OpenAI and Anthropic lanes return 429 with a provider-shaped `rate_limit_error` body instead of a generic 503, so SDK clients can apply their own backoff. The upstream `Retry-After` / `retry-after-ms` header is relayed too (including for `anthropic-web`, whose errors now carry status, headers and body). Fallback to other candidates is unchanged (ROUT-511).
- **Vertex AI: the Google error message is no longer lost.** Google wraps Vertex errors in a JSON array, so the Test button showed `401 status code (no body)` and the router returned a generic error. Vertex now unwraps the array like Gemini does, so the real Google message reaches Test and the router response (ROUT-489).
- **`/v1/embeddings` accepts the registered model id.** A pass-through request whose `model` is the full registered id (e.g. `vendor/name`) now reaches the provider with the upstream model name instead of failing with `model not found` (ROUT-491).
- **RA-09 docs-version tests no longer time out under load.** The two happy-path tests in `test/docs-version.test.ts` now allow 300 s instead of 120 s. Tests only (ROUT-522).
- **Service test suite no longer flaky under load.** `packages/service/vitest.config.ts` now sets `testTimeout`/`hookTimeout` to 60 s (was the 5 s default), so `api.test` and `profiles.test` stop timing out on a loaded machine (ROUT-615).
- **Router Orchestrator tab is read-only without `router:write`.** Controls are disabled and the Save button is hidden, as on the Routing tab.
- **OpenAI adapter forwards `reasoning_effort` to gpt-5 models.** `reasoning_effort`/`reasoning_summary` were dropped for everything except the o-series; gpt-5 reasoning models now receive the client's value, while `gpt-5*-chat*` and older GPT models still have it stripped.
- **Upstream errors are clearer.** When a provider rejects a call with no error body (Vertex 401), the client error now says `Upstream provider returned HTTP <status> with no error body` instead of «Upstream provider error»; native OpenAI-compatible providers (deepseek, groq, …) name themselves in the error instead of «Custom provider»; the provider mock's `/__mock/requests` log records the response status (ROUT-476).
- **Pass-through docs: `model` is forwarded unchanged.** `docs/api/llm-proxy.md` states that catch-all endpoints (embeddings, audio, …) need the provider's own model name in the body, not the Routerly model id; the body is not rewritten, preserving wire-format transparency (ROUT-374).
- **`clients configure` no longer prints the router token.** The plan shown (and the `--json` `plan`) masks the token as `sk-rt-***`; the file written still holds the real token (ROUT-598).
- **Installer no longer deletes files it did not install.** `scripts/install.mjs` records the copied files in `.routerly-manifest`; updates and uninstall remove only manifest files (plus `node_modules`, `dist` and `tsconfig.tsbuildinfo`), not other content of `/opt/routerly`. An existing `/opt/routerly` without a Routerly install no longer selects the `system` scope with `--yes`, `--scope user` (with a space) is honoured like `--scope=user`, and an invalid scope fails with an error (ROUT-579, ROUT-581).
- **`clients configure` no longer prints the router token.** The plan shown (and the `--json` `plan`) masks every Routerly token as `sk-rt-***` (including a previous token already in the client file) and a custom `--token` as `***`, through the shared `redactSecrets` helper; the file written still holds the real token (ROUT-598).
- **Installer no longer deletes files it did not install.** `scripts/install.mjs` records the copied files in `.routerly-manifest`; updates and uninstall remove only manifest files (plus `node_modules`, `dist` and `tsconfig.tsbuildinfo`), not other content of `/opt/routerly`. An existing `/opt/routerly` without a Routerly install no longer selects the `system` scope with `--yes`, `--scope user` (with a space) is honoured like `--scope=user`, and an invalid scope fails with an error (ROUT-579).
- **Docs version cut publishes on release.** The `Publish documentation cut to docs-versions` step uses `mktemp -u` for the temporary git index (git rejects an empty index file) and commits with the non-releasable `ci(docs):` type (ROUT-577).

- **Release on `next` no longer fails.** The `addChannel` step runs `gh release edit --latest` only on `main`; GitHub rejects `--latest` on a prerelease with HTTP 422 (ROUT-576).
- **Router General tab read-only without `router:write`.** Name, advanced settings and Save are disabled/hidden for users lacking the permission, like the other router tabs (ROUT-574).
- **Usage history no longer pruned at startup.** The service (and `routerly mcp serve`) no longer deletes usage records whose router was removed each time it starts; the history is only reduced by the retention setting (ROUT-552).

### Added

- **`stable` update channel.** `stable` is a permanent, valid channel accepted by the service, management API, CLI (`routerly update channel stable`), dashboard selector and the `install.sh`/`install.ps1`/`install.mjs` installers (`--channel stable`). It has its own release pointer (`channel-stable`, moved by the manual `stable-pointer` workflow), independent from `current`, so the two can differ. A persisted `stable` keeps working and is never rewritten. `GET /api/system/releases` returns `channelVersions` (the version each channel points to); the dashboard selector and `routerly update channel` show it, with a note on `stable` vs `current`. The selector no longer lists `channel-*` pointer tags as extra channels (ROUT-551).
- **Coding-agents router setup.** `scripts/setup-coding-agents-router.sh` creates a ready router for Codex and OpenCode from the CLI: four models with distinct roles, a policy stack (model-preference, semantic-intent, performance, cheapest, context, health, rate-limit) that routes quick and hard tasks differently with a deterministic fallback, cost limits and one token per client; documented in `docs/integrations/coding-agents-router.md` (ROUT-517).
- **OpenCode doc: model selection.** `docs/integrations/clients/opencode.md` now shows `opencode run -m routerly/routerly/ada` and where to pick the model in the TUI (ROUT-528).

### Fixed



- **Documentation build.** `--router <name|id>` in CLI report tables no longer breaks the MDX compilation of `docs/cli/commands.md` (ROUT-539).
- **semantic-intent embedding cost uses the registered price.** The routing usage row for the embedding call looked the price up in the catalog by registry id (`openai/text-embedding-3-small`) and recorded 0; it now uses the registered model's price, falling back to the catalog by upstream name (ROUT-534).
- **Coding-agents router setup works without `DEEPSEEK_API_KEY`.** `scripts/setup-coding-agents-router.sh` no longer exits silently after adding the last model when the optional DeepSeek key is unset; it completes with the 7 policies and the Codex/OpenCode tokens (ROUT-524).
- **CLI `report` `--router` accepts a router name or ID.** `report usage|calls|leaderboard|sessions|savings --router <name>` used to match nothing and print zero rows; the name is now resolved to the router ID and an unknown router exits 1 with an error on stderr. (ROUT-526)
- **Anthropic `/v1/messages` falls back when a verbatim-forwarded candidate fails (ROUT-525).** A non-2xx answer from an `anthropic`/`anthropic-oauth` candidate (e.g. `max_tokens: 128000 > 64000` from haiku) no longer ends the request while other candidates remain, and the usage row now carries the upstream error in `errorMessage`. The last or only candidate still returns the upstream error verbatim; request payloads are unchanged.
- **Custom providers accept `developer` messages from Responses clients.** The custom (OpenAI-compatible) adapter sends the `developer` role as `system`, so DeepSeek no longer answers 422 `unknown variant 'developer'` to Codex and no failed first attempt is recorded (ROUT-523).
- **Usage / Call Detail readability.** Failed calls with no resolved model are recorded with cost 0 instead of `Unknown`/`-`; empty arrays in the `router:policies` trace (e.g. `fallbackModelIds`) are kept as `[]` instead of `{}`; the model filter placeholder is readable in the dark theme; Call Detail explains a failed policy instead of showing "No policy data". (ROUT-509)
- **Router dashboard tab polish** — negative savings render as `-$0.0000269` instead of `$-0.0000269`, section titles are uppercase in the dark theme as in the light one, "1 error" is singular, and a `{ error: { message } }` API failure shows its message instead of `[object Object]` (ROUT-508).
- **i18n.** `routers.dashboard.stats.errorsAndBlocked_one`/`_other` added to all 40 non-English locales (ROUT-513).
- **Web-session connections require their token.** The dashboard form no longer submits `openai-web`/`anthropic-web` connections without a token, and `POST /api/connections` answers 400 `cookie_required` (also for the CLI). (ROUT-507)
- **Re-adding a removed model no longer leaves a stale connection.** `POST /api/models` with inline credentials now replaces a leftover `conn-for-<id>` connection instead of appending a duplicate id. (ROUT-504)
- **Router with no models returns a provider-shaped 503.** `/v1/chat/completions` and `/v1/messages` on a router without resolvable models now answer 503 in the OpenAI/Anthropic error shape instead of a bare 500 `no_models_available`.
- **anthropic-web accepts a system prompt.** `/v1/messages` (and `/v1/chat/completions`) with a `system` field no longer fails with claude.ai's 400 `system_prompt: Extra inputs are not permitted`; the system text now leads the prompt sent to claude.ai. (ROUT-497)
- **Removing a connection that is in use now shows the error.** The dashboard banner ("Connection is used by model(s): …") was rendered above the fold and went unnoticed on long lists; it is now scrolled into view. (ROUT-494)


- **CLI `model discover`**: no longer crashes with a TypeError in table mode when a catalog entry has no `modalities`.
- **Catalog refresh no longer overwrites explicit model prices.** `POST`/`PUT /api/models` (and so `routerly model add`/`edit`) now pin `fieldOverrides` for the price, cache, tier and context-window fields the caller sets explicitly when the body carries no `fieldOverrides`; the dashboard always sends its own. (ROUT-485)

- **Router Dashboard tab no longer crashes on models without prices (ROUT-481).** Null costs (e.g. Ollama models with cached tokens) caused `Cannot read properties of null (reading 'toFixed')`; they now render as `—`.
- **anthropic: streamed `/v1/chat/completions` chunks now carry the provider-returned `model` (ROUT-479).** Stream chunks reported the requested model name while non-stream responses reported the provider string (e.g. `claude-haiku-4-5-20251001`); both now use the provider value.

- **anthropic-web: `/v1/messages` now works with a valid session key (ROUT-478).** The Anthropic lane forwarded anthropic-web models verbatim to `claude.ai/v1/messages`, a route claude.ai does not expose (always 404). They now go through the anthropic-web adapter and answer in Anthropic format, stream and non-stream.
- **Proxy:** a stream cut by the upstream no longer ends as a clean `[DONE]` with HTTP 200; the connection is closed abnormally (OpenAI and Anthropic lanes) so the client sees the interruption (ROUT-474).

- **anthropic-web: invalid session key returns an Anthropic error and no claude.ai headers (ROUT-473).** `/v1/messages` answered an empty 404 and forwarded claude.ai's Cloudflare headers, including `set-cookie` for `claude.ai`. Non-JSON upstream errors are now rebuilt as an Anthropic `type: error` body and only content-type, cache-control, retry-after and request-id are forwarded.
- **Edit model shows the provider of openai-web / openai-oauth models (ROUT-469).** The Provider field was empty when the model's provider is not in the catalog; the current provider is now always among the options.
- **`routerly model add` without price flags leaves the price unset (ROUT-468).** Previously it saved 0 and `model list`/`show` displayed `$0`; now the fields stay absent and are shown as `-`, like the dashboard. `model edit` no longer writes 0 for unset prices either.
- **Streaming with openai-web / anthropic-web no longer fails with 503 on default routers (ROUT-466).** The time-to-first-token timeout is raised to at least 30 s for web providers, whose handshake takes ~4 s before the first chunk. A timeout of 0 still disables it.
- **Models Health table fits a 1280px viewport (ROUT-464).** The table uses tighter cell padding and wrapping headers/model ids, so the "Last success" and "Cooldown / lockout" columns are no longer cut off at the right edge.
- **Playground: long unbroken error text stays inside the card (ROUT-462).** The error banner in the conversation (and the compare-mode column error) now wraps text such as a masked API key instead of overflowing the card.

- **Dashboard: no unhandled page error with mandatory 2FA (ROUT-460).** A user without 2FA while `requireMfa` is on no longer triggers an unhandled promise rejection from in-flight page calls refused with 403 `mfa_required`; the redirect to the Profile and the banner are unchanged.

- **Settings minor fixes (ROUT-459).** `PATCH /api/integrations/:id` without a body answers 400 instead of 500; the Connect page (`GET /api/clients`) uses the configured `publicUrl`; Settings General no longer stores the pre-filled `http://localhost:<port>` as `publicUrl`; the Catalog tab no longer shows «No repositories configured» when settings cannot be read; disabled inputs are visibly dimmed.

- **PII response scrub in streaming** no longer leaks parts of space-separated entities (e.g. phone `+39 333 1234567`) when a chunk boundary falls between their words: trailing digit-bearing tokens stay buffered until the entity ends (ROUT-452).
- **Headroom optimizer trims the first request after a model is created or edited (ROUT-456).** The context-window cache was filled lazily and only every 30s, so a request right after creating a model went untrimmed. It is now warmed at boot and refreshed on every models/connections write.
- **Router Routing, Optimizer and Security tabs are read-only without `router:write` (ROUT-450).** A viewer saw active Profile/Custom switches, Add buttons and Save, and only got a 403 on save. The controls are now disabled and Save is hidden; the Optimizer tab also requires `router:write` besides `optimizers:manage`. Dashboard only.
- **Flaky MCP audit test fixed (ROUT-449).** The `create_router_token` audit test failed about 1 run in 16 when the random token snippet started with `0`; it now checks that no 64-hex raw token is in the audit entry. Test only.
- **Output PII policy now applies to `/v1/messages` served by Anthropic-native models (ROUT-445).** API-key, OAuth and web Anthropic models are forwarded verbatim and bypassed the response scrub, so phone numbers, emails etc. reached the client in clear (stream and non-stream). The pass-through now masks only `text` blocks / `text_delta` events when the router has an output PII policy; every other byte is unchanged. Without a policy the pass-through is untouched.
- **Root vitest suite passes on the dev-box (ROUT-443).** `release-notes.sh` now skips git-cliff `INFO` notices and colour codes when reporting the cause of a failure; the RA-08 tests no longer depend on `npx` being absent from `/usr/bin`; `link-worktree-modules.mjs` links the main checkout's `website/node_modules` so the RA-09 docs-version tests do not run `npm ci`. Tooling and tests only.
- Settings › Security: Save is disabled when loading the settings failed, so the default cannot overwrite `requireMfa`. `GET /api/usage` no longer produces `null` token totals for records lacking `inputTokens`/`outputTokens` (the `/usage` page crashed). `routerly catalog repos add` rejects non-http(s) URLs with exit 1.
- **Choosing a profile on a router no longer overwrites its custom settings (ROUT-441).** On the Routing, Optimizer and Security tabs, picking a profile or switching Profile/Custom used to persist immediately and switching to Custom replaced the stored custom config with a profile copy. Now both are pending changes (notice with Discard) applied only on Save; Custom always shows the stored settings, and the new «Copy into custom» action asks for confirmation before replacing existing custom content. Dashboard only; `PUT /api/routers/:id/profiles` and `routerly profiles set` already left custom fields untouched.

### Changed

- **All modules are core and always active.** A module can no longer be disabled: `provider-web` is no longer off by default, so web provider connections (`anthropic-web`, `openai-web`) can be created from the dashboard, CLI and API without extra steps. At startup, any stored `enabled: false` module record is cleared and the service logs `[startup] re-enabled N module(s): …`. Removed `POST /api/modules/:id/enable|disable`, `routerly modules enable|disable` and every `module_disabled` (403) error; `GET /api/modules` and `routerly modules list` remain (always enabled). The `modules:manage` permission no longer guards anything.

### Added

- **Resizable and collapsible Playground Debug panel (ROUT-438).** The Debug sidebar can be widened or narrowed by dragging the handle (or with the keyboard) between 280 and 720 px, always leaving the conversation 360 px; it collapses to a rail and expands back to its previous width without losing the collected turns. Width and collapsed state are remembered per browser and re-limited on smaller windows; long trace lines wrap instead of being cut. Dashboard only.
- **Official provider mocks for UAT and tests (ROUT-401).** `npm run provider-mocks` starts mocks of claude.ai, chatgpt.com, Azure OpenAI, AWS Bedrock (Converse and ConverseStream) and Vertex AI on one port; connections point at them with `--endpoint` and a `mock-*` credential (`mock-429`, `mock-403`, `mock-401`, `mock-500`, `mock-cut`). Automated tests cover 429, 403, 401 and interrupted streams. Test tooling only; real-provider UAT cases stay BLOCKED and mock runs are recorded as «PASS (mock)».
- **`azure-openai`, `bedrock` and `vertex` connections now honour `endpoint`** when set (empty keeps the cloud host, no change to default requests).

### Fixed



- **Web-session connections require their token.** The dashboard form no longer submits `openai-web`/`anthropic-web` connections without a token, and `POST /api/connections` answers 400 `cookie_required` (also for the CLI). (ROUT-507)
- **Re-adding a removed model no longer leaves a stale connection.** `POST /api/models` with inline credentials now replaces a leftover `conn-for-<id>` connection instead of appending a duplicate id. (ROUT-504)
- **Optimizer preview runs the assigned profile.** The router Optimizer tab, `routerly optimizers preview` and `POST /api/optimizers/preview` ran the router's custom steps even when an optimizer profile was assigned. With a profile assigned the preview now runs that profile's steps, exactly as live traffic does; in Custom mode it runs the current (unsaved) steps. `steps` is optional in the preview request when `routerId` is given, and the response and both surfaces name the pipeline that ran (`pipeline`).
- **Routing models that cannot work are no longer silently ignored (ROUT-434).** Creating or editing a router or routing profile with a routing model (router-level, llm policy or their fallbacks) that is not in the model registry now fails with HTTP 400 naming the id (only ids added by the edit are checked, so existing configs stay editable). At request time, when every policy fails the trace now records `router:policies-failed`, the recap lists `failedPolicies`, the service logs a warning and the dashboard shows a warning block; when a fallback routing model serves, the trace records `llm-policy:fallback` with the primary, the model used and the skip reasons.
- **Moderation policy with custom instructions now blocks what it says (ROUT-435).** The judge rated custom text on a "harmless/harmful" scale, so a topic policy such as "do not talk about English cinema" scored 0 on harmless answers and never triggered. With custom instructions the judge now rates how strongly the content violates that policy; the built-in prompt keeps the harm scale. The streamed response check now appears in the trace (rule, score, reason), and the streaming-disabled warning and the Playground stream toggle ignore disabled rules, like the service. The Playground now shows the answer (or the block) of a non-streaming JSON reply, which it requests when a response-blocking rule is active; before, the bubble stayed empty.

- **Debug log level now emits debug lines (ROUT-432).** At `logLevel=debug` each proxy attempt logs the selected candidate (model, provider, router, stream flag; no prompt or credentials). Levels from info up are unchanged.

- **Dashboard: Settings › General and Integrations no longer fire 403 requests without permission (ROUT-427).** General skips `GET /api/settings` without `settings:read`, Integrations skips `GET /api/integrations` without `settings:write`; both show a permission message instead of a console error.
- **`GET /api/models/catalog` permission documented and tested (ROUT-423).** The route requires `model:read` only (it feeds the model picker); no `settings:read` needed. No behaviour change.
- **Dashboard on phones (ROUT-429).** At 390px the telemetry consent banner wraps (full-width text, buttons below) and the collapsed sidebar rail shows the whole logo instead of a clipped one.
- **Worktree typecheck/build resolve `@routerly/shared` from the worktree (ROUT-417).** `npm run build` and `npm run typecheck` in `service`, `cli` and `dashboard` now run `scripts/link-worktree-modules.mjs` first (no-op outside a worktree), so `tsc` no longer picks up the main checkout's `@routerly/shared`. Dev tooling only.
- **Ollama embeddings with a `/v1` endpoint (ROUT-416).** The embedding adapter now strips a trailing `/v1` before calling `/api/embed`, so the endpoint used for chat also works for the model Test, semantic-intent and semantic cache (was 404 on `/v1/api/embed`).

- **Test tooling: service and CLI vitest resolve `@routerly/shared` from the sibling package source,** so worktree runs no longer depend on a stale or missing `shared/dist` (ROUT-410).
- **Dashboard: no more 403 requests or console errors from Roles, Audit and Models for roles without the read permission.** The Roles and Audit pages show a permission message instead of calling `GET /api/roles` (`user:read`) and `GET /api/audit` (`audit:read`); the Models page skips `GET /api/health/providers` without `report:read` and `GET /api/connections` without `connections:read` (ROUT-409).
- **CLI: `router` commands no longer fail in silence on an API error.** `router show`, `router member list` and every other `router` subcommand now print the API error (e.g. `Required permission: user:read`) on stderr instead of exiting 1 with no output (ROUT-407).
- **Dashboard: a role change now applies to an open session after a reload.** `GET /api/me` also returns `permissions`, and the dashboard refreshes role and permissions once when it restores a session, instead of keeping the ones from login, with a single `/api/me` request per load (ROUT-406).
- **Dashboard: telemetry opt-in banner and warning banners follow the dark theme.** The `--info-*` and `--warning-*` colour tokens were used but never defined, so the banners always rendered with the light fallback; both sets are now defined for light and dark (ROUT-404).
- **Dashboard: Overview no longer breaks at phone width.** «Cost by model» and «Calls by model» stack in a single full-width column under 768px instead of one being squeezed and the other clipped (ROUT-403).
- **Notification channels: an existing channel's optional secret (webhook signing secret, SMTP password, SES secret access key) can now be removed.** `PATCH /api/notifications/channels/:id` with `null` on the field removes it (400 for required secrets such as tokens); CLI `notification channel edit --clear-secret|--clear-password|--clear-secret-access-key`; the dashboard edit form has a «Remove secret» action (ROUT-398).
- **Settings › General: «Server information» no longer collapses after Save.** `PUT /api/settings` now returns `listeningAddresses` and `localAddresses` like `GET` (ROUT-393).
- **Router page no longer fires `/api/usage` and `/api/settings` without permission.** The Dashboard, General and Logs tabs skip those requests unless the role has `report:read` / `settings:read`, so a `router:read`+`router:write` role gets no 403 in the console (ROUT-397).
- **Dashboard: `/settings/notifications/new` hides the provider picker without `notification:write`.** The page now shows the same permission message as the list (ROUT-396).
- **Log level `fatal` (and `silent`) now silences the successful `trace …` console lines**, like `warn` and `error` already did (ROUT-394).
- **Notifications: clearing every recipient of a channel in the dashboard now saves.** The edit page sends `targets: null` so the channel goes back to «Everyone» (ROUT-395).
- **`PATCH /api/notifications/channels/:id` with `null` no longer breaks `GET → PUT /api/settings`.** `null` on a non-secret field (e.g. `targets`, `username`) now removes the field instead of storing `null`, which made the settings round-trip fail with 400 (ROUT-392).
- **Unsafe secrets-file permissions no longer show a «Fix now» that answers 403.** Users without `settings:write` see no modal, only a neutral notice; the service raises one `system.permissions_unsafe` notification per unsafe state, visible only to users with `settings:write` (inbox needs a dashboard channel). Admins keep the modal with «Fix now». The notification inbox endpoints (`/api/notifications/inbox*`) stay reachable during the 423 block so the alert can be read (ROUT-391).
- **Console trace lines follow the log level changed at runtime.** `PUT /api/settings` (and `routerly service configure --log-level`) now also updates the `trace …` console lines, which were stuck on the level read at boot until a restart.

### Changed

- **README and docs introduction refreshed for 0.5.x.** Positioning as the decision and control layer, all 11 routing policies, current quick start (`router create`, `auth login`), update channels, providers and capabilities, and a dated comparison with LiteLLM, Bifrost, Portkey and OpenRouter (cells sourced from each project's public documentation). A consistency test now keeps the README, the docs introduction and the routing page aligned on policy names and count. Install commands pin `--version v0.5.3` until the default channel resolves to a 0.5.x release. Docker examples use the `v0.5.3` image tag (`latest` still points at 0.2.0).

### Fixed



- **Web-session connections require their token.** The dashboard form no longer submits `openai-web`/`anthropic-web` connections without a token, and `POST /api/connections` answers 400 `cookie_required` (also for the CLI). (ROUT-507)
- **Re-adding a removed model no longer leaves a stale connection.** `POST /api/models` with inline credentials now replaces a leftover `conn-for-<id>` connection instead of appending a duplicate id. (ROUT-504)
- **Dashboard › Settings › Security:** the red «Unsafe permissions on secrets file(s)» error no longer stays next to «All configuration files have safe permissions» after a successful «Fix now», or after the files are fixed from the CLI while the page is open (ROUT-375).
- The `llm` routing policy now honours the router-level fallback routing models (`router routing update --fallback-models`) when the policy defines no `fallbackModelIds` of its own.

- Router Dashboard stat cards (e.g. Savings with `$0.00008800`) no longer clip long values: the figure now scales with the card width.
- The router Users tab no longer calls `GET /api/users` (403 in the console) for roles without `user:read`; members are shown by user id instead.
- Startup no longer logs `models.json -> connections/instances migration failed` (`toLowerCase` of undefined) when `connections.json` holds entries with neither `label` nor `providerId`; the migration now generates a label for them.

- **Dashboard:** the «Select a user» menu in Routers › Users › Add Member is no longer covered by the Router Members card below it, so members can be added from the UI.
- **Dashboard:** roles without `settings:read` or `connections:read` no longer trigger 403 responses on every page: the layout skips `GET /api/system/permissions` and `GET /api/settings`, the language fallback skips `GET /api/settings`, and provider labels skip `GET /api/providers/descriptors` (raw provider ids are shown instead).
- Playground Debug trace no longer reads INCOMPLETE with 0/0 tokens for `openai-oauth` models: the provider now emits the same `model:request` / `model:success` / `model:error` trace entries as every other provider, so the trace recap reports outcome, tokens, cost and latency (ROUT-379).
- **Optimizers:** a `relevance` threshold of `0` (no turn dropped) is now accepted by the service, CLI and dashboard, matching the catalog minimum; other optimizers are checked against their own catalog minimum, and the CLI now prints the failing field (`ccr: threshold must be at least 1`) instead of a bare "Invalid optimizers config" (ROUT-373).
- **Dashboard:** opening a protected URL without a session no longer logs two `401` errors in the console; the layout now checks the session before it fires `GET /api/system/permissions` and `GET /api/settings`, then redirects to the login as before (ROUT-372).
- **Dashboard tests:** the Overview and experiment-metrics period tests no longer fail between 00:00 and 02:00 CEST; expected windows are now computed in local calendar days like the date picker (ROUT-365).
- **MCP:** concurrent `toggle_model` and `create_router_token` calls no longer lose updates (two toggles ended on the same value, concurrent token creations dropped tokens); both now run read-modify-write under the config file lock (ROUT-364).
- Creating a connection no longer fails with HTTP 500 `Cannot read properties of undefined (reading 'trim')` when `connections.json` holds entries without a label (ROUT-359).
- **CLI:** `routerly model add --connection` now accepts the connection label as well as its id, and an unknown value fails with «Connection 'x' not found, see `routerly connections list`» instead of a bare «Not found». (ROUT-325)
- **CLI:** `routerly router list --json` now prints the routers as a JSON array instead of failing with «unknown option '--json'». (ROUT-324)
- **CLI:** `routerly auth login` no longer fails with «Unauthorized» for accounts with 2FA enabled; `/api/auth/2fa/verify` is now exempt from the unauthenticated permission pre-check like `/api/auth/login`. (ROUT-380)
- **Dashboard › edit model** no longer blocks saving when the Routerly ID does not start with the provider prefix (e.g. `custom-prefix/gpt-4.1-nano` on openai): the upstream model name is now prefilled instead of left empty and required (ROUT-376).
- **Installer channels** — `install.sh`/`install.ps1` now install the newest `vX.Y.Z` release for `latest`/`current` (GitHub's `/releases/latest` hid every pre-release and installed v0.2.0), resolve `--channel next|develop` through the `channel-*` pointer release with a fallback to the legacy `next`/`develop` release, and `install.sh` downloads the release's `routerly-X.Y.Z.tar.gz` asset so `/health` reports the installed version instead of the un-stamped tag source. The service update checker (`routerly update check`, dashboard update banner) uses the same resolution, so `current`/`latest` no longer report v0.2.0 and `next` no longer fails with a 404. (ROUT-382)
- **Overview and Usage pages without `report:read`** (and Usage without `model:read`) show a «no permission» message and no longer fire `/api/usage` and `/api/models` requests that answered 403. (ROUT-384)
- **Models page without `model:read`** shows a «no permission» message instead of an unhandled `Required permission: model:read` error. (ROUT-378)
- **Router › Users without `router:write`** no longer shows «Add Member» and the change-role/remove actions; the tab is read-only instead of failing with 403. (ROUT-377)
- **Settings › General without `settings:write`** now disables Log level, Public URL, usage retention and the telemetry Enable/Disable buttons instead of leaving them active and failing with 403. (ROUT-371)
- **Native deepseek, groq, together, perplexity, xai, mistral and cohere providers** now work: model Test and proxy calls (stream and non-stream) no longer fail with «Unknown provider»; they use the OpenAI-compatible adapter with each provider's default endpoint. (ROUT-367)
- **Startup migration of models.json** no longer fails with «TypeError: Cannot read properties of undefined (reading 'endsWith')» when a stored connection has no label; a label is generated instead. (ROUT-357)
- **Settings › Notifications without `notification:write`** now shows only «You don't have permission to view notification channels.» instead of «0 channels», the empty state and an active «Add Channel». (ROUT-338)
- **CLI `notification channel edit`** now applies `--username` and clears recipient lists with `--target-roles/--target-users/--target-permissions ""` (other lists are preserved). (ROUT-334)

- **Notification channel UI/CLI now match the emitter for empty events (ROUT-337)** — an external channel (email, webhook, Slack, …) with no events never receives anything; the dashboard form hint/placeholder and channel list now say «No events (silent)» instead of «All events», and `routerly notification channel list/show` print `none: silent`. `dashboard` channels still default to all events.
- **Per-router notification channel override is now configurable (ROUT-335)** — `PUT /api/routers/:id` accepts `notifications: { channels } | null` (requires `router:write` + `notification:write`), `routerly router edit --notification-channel / --no-notification-channels`, and Router › General › Advanced › Notification channels. Override delivery and per-channel router scope (`--routers`) also cover events that carry the router only in their details (`provider.*`, `budget.*`, `auth.token_invalid`). A router update that omits the field no longer drops a stored override.
- **SSRF guard on Teams and Discord notification channels (ROUT-336)** — `webhookUrl` of Teams/Discord channels is now rejected like the webhook channel when it targets a private, loopback or link-local address: `POST`/`PATCH /api/notifications/channels` return HTTP 400 and sending/testing fails with the same message.

- **CLI `notification channel add --type webhook`** now supported with `--url`, `--method` and `--secret`; `add` also accepts `--json`. (ROUT-333)

- **Startup refused on unsafe secrets permissions** now prints the exact `chmod 600 <files>` recovery command (the service is down, so `routerly permissions fix` cannot be used). (ROUT-370)

- **Permission banner clears after a CLI fix (ROUT-369)** — the top warning banner and Settings › Security › File Permissions now refresh every 10 s, so the warning disappears (or reappears) after `routerly permissions fix` or any out-of-dashboard permission change without reloading the page.
- **Log level applies without restart (ROUT-356)** — changing `logLevel` from Settings › General or `routerly service configure --log-level` now takes effect on the running service immediately instead of only after a restart.
- **Settings `publicUrl` and `usageRetention` validation (ROUT-355)** — `PUT /api/settings` now rejects a `publicUrl` that is not an http(s) URL with a host (400; empty clears it, trailing slashes are stripped) and non-integer `usageRetention.maxAgeDays`/`maxSizeMb`, matching `routerly service configure`.
- **Settings `logLevel` validation (ROUT-354)** — `PUT /api/settings` and `routerly service configure --log-level` now reject values outside `fatal|error|warn|info|debug|trace` (400 / exit 1) instead of saving them and leaving the service unable to start at the next restart; `fatal` is now selectable in Settings › General.
- **OpenClaw config snippet (ROUT-353)** — the `openclaw.json` snippet (`routerly clients configure openclaw`, Connect page) now includes `name` on the model entry; OpenClaw 2026.10.5 rejected the config without it. The OpenClaw MCP command now passes the header as `Authorization=Bearer …` (KEY=VALUE), the only form OpenClaw 2026.10.5 accepts.
- **Messages stream with OpenAI upstream (ROUT-352)** — `message_delta` now carries the real `input_tokens` (and `cache_read_input_tokens`) because OpenAI reports usage only in the last chunk, after `message_start`; previously clients saw 0 input tokens.
- **Dashboard permission gating (ROUT-349)** — Roles hides New Role, Edit and Delete without `user:write`; General Save Settings is disabled without `settings:write`; Overview no longer requests models without `model:read` (no unhandled console error).
- **Model creation validation** — `POST /api/models` with a missing `id` or `provider` now returns 400 with the offending field instead of 500 (ROUT-346).
- **Service build** — `sender.test.ts` no longer fails `tsc` with TS2532 under `noUncheckedIndexedAccess` (ROUT-366).
- **Notification test timestamp** — the Slack, Teams, PagerDuty and Discord test message now carries the time it is sent, not the time the service started (ROUT-332).
- **Router `model` field documented as a hint** — on a router token the body `model` is ignored by design (any lane); this is now documented in `docs/service/routing-engine.md` and UAT-08-15 step 2 expects a normal 200 for an unknown model instead of a 404 (ROUT-363).
- **Wire format: provider headers on the `/v1/responses` lane** — a `/v1/responses` response (stream and non-stream) now returns the provider's headers and `content-type` as received, and SSE no longer gets `Cache-Control: no-cache` / `Connection: keep-alive` added (ROUT-362).
- **Wire format: provider headers on the `/v1/messages` lane** — a `/v1/messages` response served by an Anthropic model (stream and non-stream) now returns the provider's headers and `content-type` as received, with no `Cache-Control` / `Connection` added to SSE (ROUT-362).
- **Wire format: provider headers on OpenAI-lane router responses** — a `/v1/chat/completions` response (stream and non-stream) now returns the provider's headers as received: no `Cache-Control: no-cache` / `Connection: keep-alive` added to SSE, and the provider's `content-type` (e.g. `text/event-stream; charset=utf-8`, `application/json`) is no longer normalised (ROUT-361).
- **Proxy catch-all** — unregistered endpoints (`/v1/embeddings`, `/v1/files`, …) on a router token are forwarded to the provider again instead of answering a Fastify 404; `passthroughHandler` was never installed as the not-found handler (ROUT-360).
- **Service tests and build**: the ROUT-348 anti-escalation tests in `api.test.ts` no longer break `tsc` (`payload` passed only when defined), and the `config/loader` and `config/migrate` mocks in `api.test.ts`, `server.test.ts` and `server.telemetry.test.ts` export the functions the service now uses, so the whole service suite passes again (ROUT-358).
- **Responses stream usage** — `POST /v1/responses` with `stream:true` now asks the provider for stream usage, so `response.completed` reports real `input_tokens`/`output_tokens` instead of zeros (Codex CLI token counts).
- **`/v1/responses` now forwards tools declared as `additional_tools` input items (Codex 0.163)**: tools of an `additional_tools` item and of `namespace` entries reach the model, `custom` (free-form) tools are bridged to a single-`input` function, and their calls come back as `custom_tool_call` items (`response.custom_tool_call_input.*` when streaming), so Codex runs shell and `apply_patch` again (ROUT-350). The `developer` role that Codex sends is now read as `system` by the Anthropic, Anthropic web and Bedrock providers, which reject it with a 400 (ROUT-350).

- **`user:write` can no longer escalate to admin**: creating or editing a user, creating or editing a role, and deleting, resetting the password or 2FA of a user now require the caller to hold every permission of the role involved (admin unchanged); otherwise `403` with the missing permissions listed (ROUT-348).

- **`role:write`, `token:write` and `token:read` are now enforced**: `role:write` also allows creating, editing and deleting custom roles, `token:write` also allows creating, updating and revoking router tokens (`user:write` / `router:write` keep working, no role loses access), and the token list in `GET /api/routers` is returned only to callers holding `token:read`, `token:write` or `router:write` (ROUT-345).
- **Dashboard Roles page honours `role:write`**: users holding `role:write` (without `user:write`) now see New Role, Edit and Delete (ROUT-345).
- **Dashboard router Token tab honours `token:write` / `router:write`**: New Token, edit and revoke are hidden for users who cannot use them, instead of ending in a raw 403 (ROUT-345).
- **CLI works for roles without `settings:read`**: the permission-status pre-check no longer aborts every command with `Required permission: settings:read` when the role cannot read it (ROUT-345).

- **Settings › Provider Catalog table scrolls horizontally on narrow screens**: at phone width the URL column is readable and Edit/Remove stay reachable instead of being clipped (ROUT-343).

- **Settings › Security and Provider Catalog are read-only without `settings:write`**: Save, the 2FA checkbox, Refresh, Add, Edit, Remove and the priority arrows are disabled (tooltip: `Required permission: settings:write`) instead of failing silently (ROUT-342).
- **Require 2FA is now enforced by the service** (ROUT-341). With `requireMfa` on, management API calls from a user without 2FA are refused with `403 {"error":"mfa_required"}`; only `/api/me`, `/api/me/language` and the 2FA setup/confirm routes stay available. Previously only the dashboard applied it.
- **Provider Catalog merge priority**: when several repositories define the same provider, the first row now wins on conflict, as the dashboard hint and docs state; previously the last row won (ROUT-340).
- **`PUT /api/settings` validates `requireMfa` and `dashboardEnabled`**: non-boolean values (`"yes"`, `1`) now return 400 instead of being stored; `routerly service configure --require-mfa|--dashboard|--metrics` rejects anything but `true`/`false` with exit 1 (ROUT-339).
- **`ROUTERLY_PORT` is honoured**: the service now listens on `ROUTERLY_PORT` when set (valid port 1-65535), overriding `port` in `settings.json` as documented; previously the variable was ignored (ROUT-323).
- **Real notification events reach Slack, Teams, PagerDuty and Discord channels**: the dispatcher threw `Unknown provider` for these four native channel types, so only the «Test» button worked and real events (login failures, budget, config) were silently dropped (ROUT-331).
- **Dashboard Integrations tab for users without `settings:write`**: the tab no longer shows the false «No integrations configured yet.» empty state after a failed load, and hides «Add Integration» when the user lacks `settings:write` (ROUT-330).


### Added

- **Usage page session, end-user and tag filters**: the dashboard Usage page filters by Session ID, End user and Tag (`key=value`), like `routerly report usage`, and the record detail shows session, end user and tags (ROUT-280).
- **Model timeout on every surface**: `timeout` (ms, default 60000) is now accepted and returned by `POST/PUT /api/models` (400 on non-integer or non-positive values; `null` on PUT resets it), settable with `routerly model add|edit --timeout <ms>` (`0` on edit resets), shown by `model show`, and editable in the dashboard model form. Previously config-file only.
- **Demo instance guide**: `docs/guides/demo-instance.md` describes how to prepare an instance for a demo (priced models, demo routers, viewer user, sample traffic) (ROUT-271).
- Dashboard sidebar shows the running Routerly version (small, low contrast) under the sign-out link, so it is visible without opening Settings → About.

### Fixed



- **Web-session connections require their token.** The dashboard form no longer submits `openai-web`/`anthropic-web` connections without a token, and `POST /api/connections` answers 400 `cookie_required` (also for the CLI). (ROUT-507)
- **Re-adding a removed model no longer leaves a stale connection.** `POST /api/models` with inline credentials now replaces a leftover `conn-for-<id>` connection instead of appending a duplicate id. (ROUT-504)
- The `llm` routing policy now honours the router-level fallback routing models (`router routing update --fallback-models`) when the policy defines no `fallbackModelIds` of its own.
- **Service build** — `sender.test.ts` no longer fails `tsc` with TS2532 under `noUncheckedIndexedAccess` (ROUT-366).

- **InfluxDB integration test verifies credentials**: `POST /api/integrations/:id/test` (CLI `integrations test`, dashboard Test) now performs an authenticated test write instead of the unauthenticated `/health` check, so a wrong token (401), missing write permission (403) or unknown org/bucket (404) is reported as a failure (ROUT-329).
- **Integration URL validation**: `POST/PATCH /api/integrations` now reject a `url`/`endpoint` that is not a valid http(s) URL (webhook, grafana, influxdb, otel) with 400; previously `not-a-url` was stored and the push failed silently (ROUT-328).

- **MCP write tools are audited**: `create_router_token` and `toggle_model` called through `/mcp` now write an audit entry (`mcp:create_router_token`, `mcp:toggle_model`, with user, routerId, tokenId/modelId, never the raw token) and a permission refusal is recorded as `forbidden` (ROUT-327).
- **Grafana integration speaks Prometheus remote_write**: the push now sends a snappy-compressed protobuf `WriteRequest` (`Content-Type: application/x-protobuf`, `Content-Encoding: snappy`, `X-Prometheus-Remote-Write-Version: 0.1.0`) instead of text exposition, and the connection test sends a real test write and reports failure on any non-2xx (including 400/415) (ROUT-326).
- **Settings › About › Software update**: *Current version* always shows the installed version (it was empty, rendered as `v`, outside production). `GET /api/system/update-check` and `updateInfo` gain a `status` field (`ok` | `disabled` | `error`, plus `error`); a disabled check or a failed request (network, rate limit) is reported as such instead of "Up to date". `routerly update check` exits 1 with the reason on stderr in those cases; `--json` exposes `status` (ROUT-308).
- **openai-oauth: rejected token now returns the provider's 401** — `/v1/chat/completions` and `/v1/messages` (stream and non-stream) answer with the upstream status and message in the client's protocol shape instead of a generic 503 (ROUT-307). The ChatGPT backend `{detail}` error body keeps its text.
- **OpenAI Web (chatgpt.com) calls failed with 405/403**: the sentinel `chat-requirements` request is now a POST, a device id (`oai-device-id` header and `oai-did` cookie) is sent on both requests, and the streamed echo of the user's own message is no longer returned as completion text (ROUT-305).
- **Usage: optimizer savings on streamed requests** — the usage record of a streaming request now carries `optimizers` (tokensBefore/After), so `report savings` and the dashboard count the tokens saved on streams (ROUT-303).
- **Model Test on embedding models**: the Test button / `POST /api/models/:id/test` now probes `/embeddings` for models flagged as embedding instead of `/chat/completions`, which a llama-server style backend answers with HTTP 400; a failed test is logged at warn level. The dashboard no longer shows the "Caching" section of the `llm` policy: the semantic response cache was removed in 0.3.0 and the setting had no effect (ROUT-295, GitHub #147).

- `routerly report savings` crashed (`Cannot read properties of null (reading 'toFixed')`) and the savings API returned `cache.cost: null` when a cached model had no input price configured; the cache saving is now `0` (ROUT-293).
- **Cache-read pricing without `cachePerMillion`**: when a model has no `cachePerMillion`, cache reads are still billed at the input rate (never under-billed) but the service now logs a one-time warning per model, and the fallback is documented (ROUT-293).
- **Per-model routing prompts erased on save**: saving the router General tab (name, timeout, trace) rebuilt the model list without the per-model decision prompts and wiped them; the prompts are now kept (GitHub #146, ROUT-294).
- **Dashboard: correct instructions for the claude.ai `sessionKey` (ROUT-289).** The Anthropic (Web) hint now covers Chrome/Edge (Application) and Firefox (Storage), says the cookie starts with `sk-ant-sid` (it is `sk-ant-sid02-…` today, not `sid01`), and is translated in every locale; the OpenAI (Web) hint no longer claims the token expires every ~24 hours (it lasts about 10 days) and the Japanese one no longer quotes the wrong token prefix. `docs/guides/claude-web.md` updated.
- **`anthropic-web`: every call after the first no longer fails with 503/429 (ROUT-288).** The adapter reused one claude.ai conversation (and one organization id, shared across all connections) forever, so claude.ai rate-limited the second request. It now opens a fresh conversation per request (stream and non-stream), deletes it afterwards, and caches the organization id per session key.
- `/v1/messages` on an `anthropic-web` model whose connection has no endpoint (CLI/API-created) no longer answers 500 `Invalid URL`: the endpoint defaults to `https://claude.ai` like `anthropic` / `anthropic-oauth` (ROUT-302).
- **Optimizer headroom trims over-long agent sessions (ROUT-291, GitHub #149).** A single user prompt followed by many tool rounds is one turn, so `headroom` could not trim it and the provider received the whole chat. When the newest turn alone exceeds the context budget, its oldest tool rounds are now dropped (opening message and latest round kept). Token estimates for optimizers now include tool payloads (`tool_use` input, `tool_result` content, OpenAI `tool_calls` arguments), so the same trim also fires on the Anthropic `/v1/messages` lane, where those blocks used to count as zero.
- **Proxy: upstream rejection now reaches the client provider-shaped (ROUT-287).** Also covers AWS SDK and Bedrock/Vertex errors and web-provider (`anthropic-web`, `openai-web`) HTTP errors. When every candidate fails with a deterministic 4xx (invalid key 401, forbidden 403, bad request), `/v1/chat/completions` and `/v1/messages` return that status and the provider message in the client protocol's error shape (stream and non-stream) instead of a generic 503. When the health policy then excludes every model the same error is returned for 5 minutes (or a provider-shaped 503 if none is known) instead of a bare HTTP 500. AWS SDK error statuses are now read too. 429/5xx still fall back as before.

- **Passthrough responses no longer carry `Vary: Origin`**: the CORS plugin header is dropped on `/passthrough/*` calls without an `Origin` header, so provider headers come back unaltered (ROUT-297).

- **openai-oauth streaming errors**: a `stream:true` request to an `openai-oauth` model that fails before the first chunk now falls through to the next candidate and, when none answers, returns the same HTTP 503 as the non-stream call, instead of `200` with only `data: [DONE]` (ROUT-286).

- **OpenAI OAuth: Test and chat use the same credential** (ROUT-285): the connection's Auth file path is now stored as `authFilePath` (it used to be saved as an encrypted token) and honoured by chat and by the model Test. The model Test calls the same Codex backend as the router, so it no longer fails on working connections (`oauth connection missing encrypted credentials`, `Missing scopes: model.request`) and reports the real upstream error for bad tokens. Connections saved by the old form keep working.
- A connection created without an endpoint (CLI/API) for `anthropic` or `anthropic-oauth` now uses `https://api.anthropic.com`; `/v1/messages` no longer fails with 500 `Invalid URL` (ROUT-284).
- **Connections / Models**: creating an `anthropic-oauth` connection with an empty token is now refused (`400 oauth_token_required`; the dashboard field is required), and the model Test button sends the upstream model name instead of the prefixed registry id (false "model not found" on custom providers).

- **Models page crash on filter**: typing in the Models filter (or sorting by endpoint) no longer crashes the page for models created via CLI/API without `endpoint` (ROUT-281).
- **Models created with the default `upstreamModelId` (or stored with the full registry id) work again** (regression of the upstreamModelId honouring): the default is now the id without provider prefix (`openai/gpt-4.1-nano` → `gpt-4.1-nano`) in `POST /api/models` and in the connections migration, and an already-stored `upstreamModelId` equal to the full id is normalised when the model is resolved, so existing configs need no manual edit. Explicit aliases are unchanged.
- **`PUT /api/settings` no longer overwrites the Prometheus token with the mask**: sending back `prometheusAuthToken: "********"` (as returned by `GET`) now leaves the stored token unchanged (ROUT-279).
- **Unknown router models are flagged**: `POST/PUT /api/routers` still accept `models[].modelId` not in the registry (unmapped models are legitimate) but now return a `warnings` array naming them; `routerly router model add` prints each as a warning on stderr (ROUT-276).
- **Guardrail `detectInjection`** now blocks "Ignore all previous instructions" and "ignore all the above instructions" (optional `all` / `the` between `ignore` and the keyword) (ROUT-278).
- **Router policy `semantic-intent`** now sends the upstream embedding model name (not the namespaced registry id `openai/text-embedding-3-small`) to the embedding provider; previously the provider answered 400 and the policy silently abstained (ROUT-277).
- **Provider `upstreamModelId` honoured** — openai, anthropic, gemini, ollama and bedrock models now send `upstreamModelId` (when set) to the provider instead of the id suffix, as `custom` already did. Aliased models no longer 404 upstream (ROUT-275).

- Dashboard: the Copy button of the `claude setup-token` command (and every other copy button: router token, 2FA backup codes) now works on instances served over plain HTTP; all copies go through `writeToClipboard`, which falls back to `execCommand` when the Clipboard API is unavailable or denied (ROUT-272).
- **Anthropic subscription (OAuth) connections created from `claude setup-token` never worked**: the token has no refresh token or expiry, and the credential resolver rejected it with "oauth connection missing encrypted credentials", so every call through those models failed. It is now used as a static bearer.
- **Model Test never ends on subscription (OAuth) models**: `POST /api/models/:id/test` now returns `ok:false` with the error when the OAuth credential cannot be resolved (it used to answer HTTP 500), the dashboard Test button always resolves instead of spinning on "Testing…" forever and shows the full provider error, and the Anthropic OAuth token refresh has a 15 s timeout.
- **Lint**: `npm run lint` runs again under ESLint 9 via the flat `eslint.config.mjs` (type-aware rules off), so the lint gate passes on release branches (ROUT-268).

- **Builds in git worktrees use the worktree's own `@routerly/*` packages**: `npm run build` / `npm test` now run `scripts/link-worktree-modules.mjs`, which replaces a `node_modules` symlink to another checkout with a directory whose `@routerly/*` entries point at the current worktree (previously `tsc` resolved `@routerly/shared` from the main checkout and failed on release branches).
- Added a regression test that usage appends leave the existing `usage.ndjson` bytes untouched (verification of the #124 fix, ROUT-4).
- `routerly service configure --usage-retention-max-mb` / `--usage-retention-days` now reject non-integer or non-positive values (exit 1, error on stderr) instead of silently truncating (e.g. `1.5` saved as `1`).
- **usage.ndjson permissions**: the usage history file is now created, rewritten and migrated with mode 600 (an existing 644 file is tightened on next access), so the CLI no longer warns about loose permissions after a data migration.
- **Build on release branches**: `RoutingPolicy.config` is typed `any` again (it had become `unknown`, which broke `orchestrate.ts`); a shared test now fails to compile if it regresses.
- **ESLint 9 flat config**: added `eslint.config.mjs` (port of the removed `.eslintrc.json`) so `npm run lint` runs again and exits 0. Pre-existing violations are reported as warnings, not errors.
- **ESLint rules are blocking**: the pre-existing warnings (unused vars/imports, type imports, `prefer-const`, `no-empty`, `no-explicit-any` in non-test code) are cleaned up and every rule is now an error; `npm run lint` exits 0 with zero warnings. `any` is still allowed in `*.test.*` files, and remaining untyped provider/SDK payloads in `src` carry a targeted `eslint-disable-next-line` with a reason.
- **PII response scrub on `/v1/messages`**: a router PII policy targeting `response` now also scrubs Anthropic-protocol replies, non-stream (text blocks) and stream (including entities split across chunks). Previously the phone/email reached the client in clear; `/v1/chat/completions` is unchanged.
- `PUT /api/models/:id` and `PUT /api/routers/:id` now merge a partial body: omitted model provider, endpoint, pricing and limits (router name and models) keep their stored values instead of wiping them / corrupting the bound connection / returning HTTP 500. An explicit `limits: []` still clears limits; a non-array `models` returns 400.
- **Settings → About shows the real version** — package and module manifest versions were still stamped `0.4.0` in git, so branch builds reported `v0.4.0`. They are now stamped to the working release version; `docs/contributing/releasing.md` documents the stamp step for new release branches.
- Non-stream requests to an unresponsive upstream no longer wait ~181 s: SDK clients for all chat adapters now run with `maxRetries: 0`, so the model `timeout` (default 60 s) is no longer tripled; the `custom` and `bedrock` adapters, which call `fetch` directly, now honour it too (they had no timeout at all) and failover happens right after it. Streaming requests whose candidates all fail before the first chunk now get HTTP 503 `server_error` (same as non-stream) instead of an empty 200 stream.
- `DELETE /api/connections/:id` (and so `routerly connections remove`) now rejects with 409 `{error, usedBy}` a connection still used by a model, instead of leaving hidden orphan instances.
- `DELETE /api/models/:id` (and so `routerly model remove` and the dashboard Models page) now rejects with 409 a model still referenced by a router or router token, naming the routers, instead of leaving dangling references. CLI exits 1 with the message on stderr; the dashboard shows it as an error.
- **Experiments**: variant weights are documented as relative (not percentages), `routerly experiments show` prints each variant's effective share, and a 400 from `POST`/`PATCH /api/experiments` now carries a string `error` naming the failing field path (e.g. `judge.sampleRate`) instead of a nested object.

### New features

**Router, Orchestrator, and Passthrough kinds**
Projects are now Routers throughout the management API, CLI, dashboard, configuration, and usage records. A Router can be a standard model router, an Orchestrator that selects among candidate Routers, ordered by priority, with optional per-candidate limits, or a Passthrough Router that forwards requests unchanged with the client's upstream credential.

**Dashboard localization (41 languages)**
The dashboard now ships with 41 language catalogs (English plus 40 more, including Arabic, Hebrew, and Urdu with RTL layout), selectable per-account from a quick-access selector in the sidebar or from Profile → Preferences, and persisted server-side. Administrators can set an instance-wide default language (Settings → General → Internationalization, `defaultLanguage` in the management API, `routerly service configure --default-language`) used for any user who hasn't picked their own yet — the resolution order is personal choice, then browser locale, then the instance default, then English. Every visible label, button, and message across pages and shared components routes through the i18n catalog; CLI and service output remain English-only. A missing or empty translation shows English. `npm run i18n:translate -- --check` reports catalog drift against `en.json` (missing, obsolete, empty, English-copy, placeholder mismatch); without `--check` it fills gaps with an LLM using credentials from the environment. Catalogs for several languages still contain English text until the script is run with credentials, and those strings display in English.

- `routerly user list --json` and `routerly auth whoami --json` print the user's `language`; `user list --json` outputs a whitelisted field set.
- `PUT /api/settings` now rejects a `defaultLanguage` that is not a 1-10 character string (400).
- Browser locale detection maps `pt-BR` to Brazilian Portuguese and any `zh-*` to Simplified Chinese.
- The Passthrough router's "How to connect" section is now translatable.
- The instance default language now applies right after login instead of only after a reload.
- RTL languages (Arabic, Hebrew, Urdu): the sidebar sits on the right, theme toggle labels wrap instead of being clipped, and letter-spacing no longer disconnects joined glyphs.

**Routers list grouped by kind**
The Routers list now has tabs (Router / Orchestrator / Passthrough) filtering by `RouterKind`. There is no "All" tab — an aggregate view added no filtering value once every router already belongs to exactly one kind.

**Dedicated creation form per router kind**
Creating a Router, Orchestrator, or Passthrough no longer goes through one shared form with a kind dropdown. Each non-"All" tab on the Routers list has its own "New <Kind>" button that opens a form dedicated to that kind — the kind is fixed by which button was clicked, never chosen from a selector. Editing an existing router's General tab shows its kind as a fixed, read-only label; `kind` is never sent on save. Orchestrator creation stays two steps: create with name and timeout, then add candidate routers on the Orchestrator tab.

**`performance` and `budget-remaining` as Orchestrator routing policies**
Orchestrators can now use the `performance` and `budget-remaining` policies alongside `health`/`rate-limit`/`fairness`, scored against candidate Routers instead of models. The shared decay/ratio scoring math these five policies and their Router-side equivalents both need was extracted into one internal module reused by both scoring paths — an internal refactor with no behavior change for existing policies.

**Drag-to-reorder Orchestrator candidates**
Orchestrator candidate Routers are now reordered by drag-and-drop instead of a numeric weight input; the candidate picker no longer shows the router's raw ID.

**Real target models alongside a Passthrough router's pass-through entry**
A Passthrough router's model list can now hold real target models alongside its fixed, non-deletable pass-through entry, in one ordered array — the pass-through entry is inserted automatically on creation and cannot be removed or duplicated, but real models can be added, removed, and reordered around it from the dashboard (`RouterRoutingTab`), the CLI (`router model add`/`remove`/`set-prompt`/new `router model reorder`), and the management API. Existing Passthrough routers are migrated automatically on first start to gain the pass-through entry. Execution wiring — actually routing to those real models — ships in a follow-up; this change is the config/CLI/dashboard surface only.

**Execution wiring for a Passthrough router's real target models** (follow-up to the above)
A Passthrough router's real target models now route, authenticate, and meter exactly like a normal router: same policy scoring, same budget/limit enforcement, same usage tracking. A Routerly bearer token is issued the moment the router has its first real model configured and revoked the moment the last one is removed; the pass-through entry itself keeps its existing unauthenticated, budget-exempt raw-forward behavior. The pass-through entry's position in the model list decides the router's default outcome: at index 0 (ahead of every real model), raw-forward always wins and real models are never scored; anywhere else, real models are scored and routed normally and the pass-through entry is used only as a last-resort fallback when none of them are eligible. On that fallback, Routerly forwards the client's own request headers unchanged rather than substituting a provider credential, so a client authenticating only with its Routerly token should expect the upstream provider to reject the fallback request with its own `401` unless it also sends a valid upstream credential.

**Manually triggered releases with a three-tier channel pipeline**
`release.yml` now runs only on manual dispatch (Actions tab or `gh workflow run release.yml --ref <branch>`) — no release fires on a plain push anymore. Three branches each carry their own update channel: `develop` (bleeding-edge), `next` (validated pre-release, promoted from `develop`), and `main` (stable, `current`). Every release on `next` or `develop` force-moves a rolling pointer tag (`channel-next`/`channel-develop`) and recreates a same-named GitHub prerelease with the install scripts attached, so both channels always have something installable even though neither cuts its own `vX.Y.Z` tag.

### Bug fixes

- **Dashboard is usable at phone width.** At 768px and below the sidebar stays a 60px rail (expanding it overlays the page) and page padding shrinks, so no page scrolls horizontally at 390px; wide content (tables, tab bars, toolbars) scrolls inside the page body.
- **Installer** writes `settings.json` with mode 600 (no more `permission-guard` warning on first start) and records `channel` as the requested channel (`current`/`latest`/`next`); `custom` only when `--version` is passed explicitly. New `--pinned` flag forwarded by `install.sh`/`install.ps1` to `install.mjs`.
- **Installer update/reinstall no longer leaves stale files.** Files of the previous version missing from the new source are removed from the app directory before copying (`node_modules` and `dist` are kept; config and data live outside it), so a downgrade no longer breaks the build.
- Dashboard RTL layout: the sidebar now sits on the right in Arabic, Hebrew and Urdu (logical CSS properties), theme toggle labels wrap instead of being ellipsized, and letter-spacing is disabled in RTL so Arabic/Urdu glyphs stay connected.
- **Dashboard is usable at phone width.** At 768px and below the sidebar stays a 60px rail (expanding it overlays the page) and page padding shrinks, so no page scrolls horizontally at 390px; wide tables scroll inside their container.
- **Installer:** `node scripts/install.mjs --yes` over an existing install now behaves as "Update": it stops the running service, rebuilds and restarts it (new PID, new version), keeping `settings.json` and data. Previously it ran as a fresh install and left the old process running.

- Fixed `/v1/responses` requests with `parallel_tool_calls` but no `tools` (sent by Codex) failing with an OpenAI 400; the field is now forwarded only when tools are present
- **`routerly mcp serve` with the service on the same host** — the stdio MCP server no longer binds the HTTP port (it failed with `EADDRINUSE` and exited 1), and its logs go to stderr so stdout carries only JSON-RPC.
- Dashboard: saving the Routing tab or the Orchestrator candidates no longer re-enables disabled routing policies; disabled policies show a "Disabled" badge and the Orchestrator hint lists all five accepted policy types.
- **OpenAI streaming wire format**: `/v1/chat/completions` with `stream:true` no longer injects `stream_options.include_usage` into the upstream body and no longer returns a usage chunk the client did not request. When the client does not ask for usage, the recorded token counts are estimated (characters / 4); with `include_usage:true` they stay exact.
- Installer (Linux, user scope) now enables systemd linger (`loginctl enable-linger`), so the service survives logout and starts at boot. If linger cannot be enabled, the installer prints the manual command instead of claiming boot start. New `--no-linger` flag to opt out.
- **Security:** `GET /api/settings` and the `PUT /api/settings` response no longer return notification channel secrets (SMTP password, API keys, tokens, webhook URLs) or `prometheusAuthToken`; they are masked as `********`, like the `/api/notifications/channels` routes. `PUT /api/settings` treats a masked channel secret as unchanged, so saving Settings > General keeps stored credentials.

- `routerly audit list --limit` now honours the limit (was ignored, always 50), `--json` prints the entries array, and `GET /api/audit` treats a date-only `to` as the end of that day (UTC) so `--to 2026-10-12` includes the 12th.


- `PUT /api/models/:id` without `provider` or `endpoint` no longer erases the bound connection's `providerId`/`endpoint`: omitted fields keep their current values (partial update), and a request that cannot resolve a provider gets 400.
- **`GET /v1/models/{id}` with a literal slash** — `models.retrieve('openai/gpt-4.1-nano')` from the OpenAI SDK no longer gets a bare 404 (both the raw and `%2F` forms resolve). An unknown id now returns the OpenAI error shape (`type: invalid_request_error`, `param: null`, `code: model_not_found`), and the `routerly/ada` sentinel listed by `/v1/models` is retrievable too.
- **Provider-shaped errors on `/v1/*`.** Malformed JSON, missing/invalid/revoked/expired router token and experiment misconfiguration now return the OpenAI (`{error:{message,type,param,code}}`) or Anthropic (`{type:'error',error:{type,message}}`) error shape with the right status instead of Fastify/string bodies; the 401 uses code `invalid_api_key`. On the OpenAI lane, when every candidate fails with a provider 400/404/413/422, that status and body are returned instead of a generic 503 (503 `server_error` remains when no candidate answers). Wire format of error bodies changes.
- **CLI `model add` / `model edit` prices and limits** — the CLI sent a nested `cost` object that `POST/PUT /api/models` ignores, so prices were dropped (`$undefined`) and `edit` wiped prices and limits. The CLI now sends flat price fields, keeps `0` as a valid price, and resends existing limits on edit.
- `GET /api/users` (and the `POST /api/users` response) no longer expose `refreshTokenHash`, `totpSecret`, `backupCodes` or `mcpTokens`; `passwordHash` was already stripped. `totpEnabled` is still returned.
- `DELETE /api/roles/:id` (and `routerly role remove`) now returns 409 listing the users when the role is still assigned, instead of deleting it and leaving those users with no permissions. Roles already orphaned are not migrated.
- **CLI interactive wizards** — `router pii add`, `router guardrails --add-rule`, `model edit` limits/pricing tiers, `auth` account selection and `clients` selection no longer fail with `Invalid pii config` / `Invalid guardrails config`: they used the `list` prompt type, which inquirer 13 no longer renders; they now use `select`.
- **Integration secrets masked everywhere** — `GET /api/settings` no longer returns integration secrets in clear, and webhook/OTEL `headers` values are masked (`********`, header names stay visible) on every integration read. `PATCH /api/integrations/:id` treats a `********` value (secret or header) as "unchanged", so saving from the dashboard no longer overwrites stored secrets with the marker.
- `routerly report sessions` no longer crashes with "data is not iterable": it reads the `{ sessions, nextCursor }` API response and shows `firstSeen` as the start date. `--json` now prints the sessions array (was the wrapper object); a hint is printed when more sessions exist.
- `routerly auth refresh` now saves the rotated refresh token, so repeated refreshes and the later silent refresh no longer fail with "Refresh token revoked."
- **OpenAI lane wire transparency** — `/v1/chat/completions` now forwards the client's body unchanged to OpenAI-compatible providers (`max_tokens` is renamed to `max_completion_tokens` only for o-series and gpt-5 models, which reject it; `stream` is no longer forced), forwards the client's request headers (User-Agent, `openai-organization`, custom headers; never `authorization`, `cookie`, `host`, `x-api-key`, `x-routerly-*`) and returns the provider's response headers (`x-request-id`, `openai-*`, `x-ratelimit-*`). `Vary: Origin` is no longer added to non-browser `POST /v1/*` responses.
- **Dashboard Vertex AI connection form** — the project field was labelled "GCP Router ID" and sent under a bogus key, so the Vertex project ID was never saved. It is now labelled "GCP Project ID" and stored as `vertexProjectId`. Vertex connections created from the dashboard on 0.5.x must have the project ID re-entered.
- **Usage for `/v1/messages`** — verbatim Anthropic forwards (API-key and OAuth) now record the real input/output/cache tokens read from the provider's `usage` (JSON body or SSE `message_start`/`message_delta`) instead of 0. Bytes sent to the client are unchanged.
- **Exhausted token/model limits return 429, not 500.** When every model of a non-passthrough router is over its limit or budget, the request now answers HTTP 429 in the provider error shape (`insufficient_quota` on OpenAI, `rate_limit_error` on Anthropic) instead of `500 all_models_limits_exceeded` (ROUT-196).
- **Passthrough responses no longer empty** — `POST /passthrough/<slug>/...` returned the provider status and headers with an empty body (valid key, invalid key, `stream: true`). The route handlers (`/passthrough/...`, and `/v1/chat/completions`, `/v1/responses`, `/v1/messages` when a Passthrough router falls back to raw-forward) now return the reply after the upstream body is sent, so the provider body reaches the client unchanged.
- Installer: `--scope=system` no longer calls `sudo` when running as root, so it works on minimal images without the `sudo` package; a non-root user without `sudo` now gets an immediate error naming it as a prerequisite.
- **Dashboard over plain HTTP** — The Playground, Router Test, security rules editor and security profile form no longer fail with `crypto.randomUUID is not a function` on LAN installs served over `http://<IP>:3000` (non-secure context); ids now fall back to `crypto.getRandomValues`. The Router Test tab is mounted again in the router layout.
- **Models page per-model Reset** — Reset now clears the connection cooldown too: it targets the model's connection id instead of the provider name.
- `routerly service status` no longer prints `Uptime: NaNm NaNs`: it now reads `uptimeSeconds` from `/api/system/info`.
- `scripts/install.sh` now checks up front for `curl` or `wget` (and `tar`) and exits with a message naming the package instead of dying with `curl: command not found` (exit 127). The Node.js install paths (nvm, Homebrew, NodeSource) fall back to `wget` when `curl` is missing.
- **Router visibility documented** — `GET /api/routers` (and the CLI/dashboard router lists) return every router to any caller with `router:read`; router membership does not filter them. Documented as intended; no behavior change.
- **Docs deploy for the `next` channel** — pushes to `develop` now deploy the documentation site, so `/next/` tracks the branch (GitHub #131). The `docs-deploy` job was gated on the `current` channel only.
- CI now enforces the dashboard coverage floor (lines 96.2, branches 93.6, functions 94.0, statements 95.7, from the 2026-10-13 measurement); the `--coverage.thresholds.*=0` overrides are removed from `ci.yml`.
- **Playground temperature** — The dashboard Playground (single and compare mode) no longer sends `temperature: 0.7` on every request. Temperature is now unset by default and omitted from the request body, so models that accept only their default value (e.g. `gpt-5-nano`) work; tick the checkbox next to the Temp slider to send a value.
- **Dev-box push guard** — `.husky/pre-push` now refuses any push to `develop` or `main` when `IS_SANDBOX=1` (dispatcher sessions), since those pushes trigger the release pipeline. Local guard only; `--no-verify` bypasses it.
- **Dashboard translations** — Refreshed all 41 non-English catalogs against `en.json`: added missing keys and translated stale English-copy and placeholder-mismatch strings. Machine-translated; spot-check by a native speaker pending.
- The update checker no longer runs outside a production build — a local dev checkout's `package.json` version is never bumped by semantic-release on `develop`/`main`, so it always lagged the tag a release had just cut, telling the instance actively building that release to update to it. Set `ROUTERLY_FORCE_UPDATE_CHECK=true` to opt back in for testing the checker itself.
- General-tier config files (`settings.json`, `roles.json`, `updateAnnouncement.json`, etc.) are no longer seeded at the OS umask default (typically `0644`) on their very first write — they now start at `0600` like every other config file, closing the gap that let the startup permission guard's warning reappear on a fresh install. The startup warning and the dashboard banner for files still found unsafe now name the exact fix (`chmod 600 <path>`, or Settings → Security in the dashboard) instead of only saying to fix it "when convenient".
- Secret config files (`models.json`, `connections.json`, `routers.json`, `users.json`) no longer revert to unsafe file permissions on every write — `writeConfig()` now preserves the `0600` mode instead of recreating the file at the umask default, which previously re-tripped the startup permission guard on the very next write after a fix.
- The same permission reversion could still happen through `updateConfig()` (the read-modify-write path most router/model CRUD routes use, including every add/remove/reorder on a router's model list) — `writeConfig()` was fixed but `updateConfig()` never got the matching fix, so a secret-tier file could regress to `0644` on the very next router edit. `updateConfig()` now applies the same `0600`-for-secrets / preserve-existing-mode logic `writeConfig()` uses.
- Usage records no longer cause unbounded `usage.json` growth or an OOM kill under sustained traffic (#124) — usage is now appended to `usage.ndjson`, an append-only log with a retention sweep, instead of being rewritten in full on every request.
- Dashboard: fixing unsafe config file permissions (from the blocking modal or from Settings → Security) now refreshes every permission-related UI on the page immediately — the top banner, the blocking modal, and the Settings section previously each polled independently and stayed stale until a manual reload.
- Orchestrators now honor their own `health`/`rate-limit`/`fairness` routing policies (including `enabled: false` and custom windows) when scoring candidate routers, instead of always applying hardcoded defaults regardless of what was saved.
- Creating or updating an Orchestrator now rejects (HTTP 400) any policy type outside the Orchestrator-compatible set (`health`, `rate-limit`, `fairness`, `performance`, `budget-remaining` — the ones that score a candidate Router as a whole). The other types (`cheapest`, `capability`, `context`, `llm`, `semantic-intent`, `model-preference`) pick among a pool of models, which an Orchestrator has none of; previously they were silently accepted and had no effect.
- Dashboard: the Orchestrator's Routing tab now has a Routing Policies section (same layout as a plain Router's Routing tab, with the candidate-router list in place of target models), offering the Orchestrator-compatible policy types — the ones an Orchestrator could never configure before.
- Passthrough routers no longer take a manual slug/path field. The `/passthrough/<slug>/...` path segment is now derived automatically from the router's name (disambiguated with a numeric suffix on collision), removing a step that duplicated the name and could conflict silently. `router create`/`router edit` drop `--slug`; the management API drops `slug` from the request body (still present, read-only, in the response).
- Passthrough router names are now unique only among other Passthroughs, not across every router kind — a Passthrough can share its name with an existing Router or Orchestrator (it is reached by slug, never by name), while Router and Orchestrator names stay unique among themselves as before.
- Dashboard: creating a Passthrough router now redirects straight to its General tab, instead of surfacing a spurious "Unsaved Changes" confirmation on the create form's own success redirect.
- Dashboard: an Orchestrator's Routing tab no longer shows the "Target Models" section — that model picker had no `kind`-based guard and let a model be added to an Orchestrator, which only ever routes to candidate Routers (configured on its own Orchestrator tab), never to models directly.
- `POST /mcp` no longer 500s ("Cannot read properties of undefined (reading 'includes')") for any user account created before `routerIds` was added to `UserConfig` — a startup migration now backfills `routerIds: []` on stored users missing it, and `accessibleRouters()` no longer assumes the field is present on every user record on disk.
- Anthropic OAuth (and Anthropic web) models on the `/v1/messages` passthrough lane no longer fail every request with an immediate auth error. The lane built its forwarding model from the routing candidate list, which never fetches a live token; the decrypted/refreshed OAuth credential was only ever wired into the non-passthrough SDK path. Every OAuth-connected Anthropic request now reloads the live credential right before forwarding, same as the SDK path already did.
- `PUT /api/settings` now persists `port`, `host`, `metricsEnabled` and `prometheusAuthToken` (previously dropped silently while reporting success), validating port 1-65535, non-empty host, boolean and string types; an empty string or `null` token removes it, and an existing `prometheus` integration is kept in sync. `routerly service configure --port/--host` now warns that a restart is needed, and `routerly service metrics` accepts `--token` / `$ROUTERLY_METRICS_TOKEN` for a protected `/metrics` instead of always sending the account token.
- Dashboard: the Models page shows `—` instead of a bare `$` for models without input/output pricing and instead of `0k` for models without a context window. A price of `0` still shows `$0`.
- CLI: `router model add --prompt` and `router model set-prompt` help (and the CLI docs) no longer call the per-model prompt a "system prompt hint". It is routing guidance read by the LLM routing policy only and is never sent upstream; behaviour is unchanged.
- Custom provider: upstream errors now keep their HTTP status and headers, so a 429 honours `retry-after` and a 404 `model_not_found` locks out only that model instead of counting as a `server` fault that could open the breaker for every custom model. The error message returned to the client is unchanged.
- Streamed response PII scrub: the held-back tail is now merged into the `finish_reason` chunk, so an OpenAI stream ends on that chunk with constant `id`/`model`. A blocked `/v1/messages` request with `stream: true` now answers with an SSE event sequence (empty message, `stop_reason: refusal`) instead of JSON.

### Breaking changes

- The management surface uses `router` and `routers` instead of `project` and `projects`. API paths, CLI commands, dashboard routes, configuration fields, and usage fields have no backward aliases. Existing `projects.json` data migrates to `routers.json` automatically and idempotently on first start.
- `router create --candidate`/`router edit --candidate` no longer accepts `<routerId>:<weight>` — use `--candidate <routerId>` (repeatable); order of repetition is now the priority order. The old syntax is rejected with an error naming the replacement, not silently reinterpreted.
- `develop` is no longer an alias of `next`: it is now a real, distinct update channel — the bleeding-edge line. `stable` stays a valid channel with its own pointer, distinct from `current` (ROUT-551). An instance with `"develop"` already persisted under the old meaning now tracks the bleeding-edge line the next time it checks for updates, not `next`.

---

## [0.4.0] — 2026-08-06

### New features

**Content guardrails and PII scrubbing**
A guardrail layer intercepts every request and response. Rules can block or log based on keyword, regex, or semantic judge scoring, and can inject a soft steering instruction into the system prompt. PII scrubbing runs before guardrails on the request side, so the judge never sees raw PII. Judge rules score on a 0–10 anchored rubric with a reason-first response, evaluated against the full conversation history so a rephrased or softened follow-up is still caught. Guardrail and PII events appear as dedicated trace entries; blocked requests are counted separately in usage reports.

**Notification system**
Notification channels (Slack, Teams, PagerDuty, Discord, email, in-app) can be scoped to specific projects and events, with per-channel routing rules and cooldowns. An in-app inbox in the dashboard groups events from the same trace into one incident and shows a user only the items their role can reach. Budget events and update-available events both trigger notifications. Full CLI support via `routerly notifications channels` and `routerly notifications inbox`.

**2FA / TOTP**
Users enroll a TOTP authenticator from the dashboard, with a scannable QR code during setup. Login enforces 2FA when enabled. Admins can require 2FA for all users from Settings and reset any user's enrollment from the Users list.

**Prompt playground**
A dashboard playground supports single and compare modes, with compare mode running the same prompt against two models in parallel with per-panel parameters and debug traces. A preset library is included; each turn renders as its own card, newest first.

**Dynamic model catalog**
The model and provider catalog loads at runtime from configurable git repositories (default: the official Inebrio catalog), resolved by channel, semver range, or fallback, and cached 6 hours with checksum verification. The dashboard's Model Discovery page lists available models with provider and capability filters; `routerly models discover` and `routerly catalog refresh` cover the CLI side.

**Enterprise and native providers**
Native adapters for AWS Bedrock (Converse Stream binary parser), Azure OpenAI, and Google Vertex AI, alongside `openai-web`/`anthropic-web` browser-session adapters and `anthropic-oauth`/`openai-oauth` subscription adapters for users with an active Claude/ChatGPT subscription. All follow the same wire-format transparency rules as the built-in providers, and connection credentials are handled with provider-aware parity across the service, CLI, and dashboard.

**Connections and model instances**
Provider configuration is split into two concerns: a **connection** (credentials and endpoint, created once) and a **model instance** (a model bound to a connection, with its own pricing and capability overrides). Existing `models.json` entries migrate to this shape automatically and idempotently on first start. The dashboard gets dedicated connection create/edit pages and a filtered model list per connection; the CLI adds `routerly connections list|add|remove`, with credentials always stripped from `--json` output.

**Client integrations and the Connect page**
A client registry with guided setup for Claude Code, Codex, OpenCode, Cline, Continue, Cursor, and any other OpenAI/Anthropic-SDK client. The dashboard's Connect section groups clients by brand with connect-mode badges and MCP snippets where relevant. `routerly clients list|inspect|configure|doctor|undo|launch` writes and repairs a client's local config file directly from the CLI, backed by an atomic backup-and-checksum file-transaction helper; `configure` mints a project token unless `--token` is passed.

**Routing profiles (routing, optimizer, security)**
Profiles generalize routing configuration into three kinds — routing, optimizer, and security — each assignable to a project independently, with built-in presets, cloning, a from-scratch creation flow, and a simulate/preview endpoint. Selector strategies (`argmax`, `weighted-random`, `round-robin`, `cheapest`, `lowest-latency`) and fallback strategies (`next-best`, `retry-after-cooldown`, `abort`) are pluggable per profile. `routerly profiles list|show|clone|set` and a project-level profile-vs-custom switch cover the CLI and dashboard.

**Resilience (circuit breaker)**
A 3-level in-memory resilience store (model, connection, provider) classifies upstream faults, including TTFT timeouts, and acts as a hard pre-filter on routing so a degraded upstream is skipped automatically. `routerly resilience status|reset` and `GET/POST /api/resilience` expose the state; the dashboard surfaces it inline on the project's routing tab rather than as a separate page.

**Optimizers**
Eight built-in, per-project, opt-in optimizers reduce a request's token footprint before it reaches the provider: `session-dedup` (exact-match dedup, lossless), `ccr` (conversation context reduction, recoverable), `rtk` (redundant token killer, recoverable), `headroom` (context-window trimming, lossless), `relevance` (semantic near-duplicate removal, lossy, opt-in), `llmlingua-2` (ONNX-backed compression with an installable checkpoint, lossy, off by default), and `caveman` (English-only lexical compression, lossy). Every `lossy` result passes a shared safety gate before being accepted; `recoverable` steps roll back on a failed validation. The dashboard's per-project optimizer tab previews each step against real traffic samples and explains why a step did or didn't fire; `routerly optimizers list|config|preview` covers the CLI.

**MCP server**
Routerly's own management API is exposed as MCP tools over two transports: streamable HTTP at `POST /mcp` and a local `routerly mcp serve` stdio wrapper. Authentication moved from project-token scopes to a personal MCP token (`sk-rt-mcp-…`, prefix distinct from project tokens) that carries every permission of its owner's role; six read tools and two gated write tools (`create_project_token`, `toggle_model`) are scope-filtered per token. The dashboard adds a tool-browser page and a dedicated token page on the user's profile; `routerly mcp tools|test|serve` and `routerly mcp token` cover the CLI.

**Experiments**
An experiment sits above projects as an A/B test: a client points at the experiment's own token, and each request is routed to one of the experiment's variants, each variant an existing project taken whole. Rotation is `sticky` (default, session-stable), `weighted`, or `round-robin`; a judge model scores each variant. Nothing about variant selection reaches the wire. The dashboard adds an experiments section with metrics and a shared date-range picker; the CLI adds a `routerly experiments` command group.

**Trace, usage, and savings**
The request trace is now an event-driven module with a live SSE channel and export, tracing every stage of a request on two levels (summary and full log) and storing the whole trace on the usage record. The usage table adds a readable call log with caller and request-type filters, and usage/overview pages add a savings and counterfactual layer: what routing actually saved against running the same traffic on a single fixed model, broken down per optimizer and shown over time on the overview page.

**Update notifications**
The service checks for newer releases and emits a deduplicated `system.update_available` notification event; the dashboard shows an update-available label and the CLI surfaces it too. Update channels are named `current` and `next` (deprecated aliases for the old names are still accepted).

**Provider-native prompt caching, TTFT timeout, and pass-through proxy**
Anthropic prompt caching headers are forwarded as-is, with cache read/write costs recorded per request. A configurable time-to-first-token timeout (default 2s, 0 disables it) is enforced per model attempt with fallback to the next provider on expiry. Unhandled provider endpoints, including `/v1/responses` and Anthropic tool calling, are forwarded transparently with no payload or header modification; clients can suppress SSE trace events with `x-routerly-no-trace: 1`.

**Dashboard-wide UX pass**
Every native `<select>` in the dashboard (provider, model, connection, and other dropdowns) is now a searchable select. The overview page was rebuilt around a single chart system, remembers the period picked, and adds a connect shortcut card; the sidebar nav was flattened and renamed after what each section holds; primary actions open by clicking a table row.

**Modular kernel architecture** (internal)
The service core has been reorganized from inline route handlers into a dependency-injection container with a modular, phase-based pipeline: a frozen `ServiceContainer` housing DI tokens, a `ProcessorRegistry` chaining `Processor<ProxyContext>` objects across a frozen, ordered phase list, and bootstrap assembly in `modules/` where each subsystem registers its own processors behind a module token. Preserves wire-format transparency absolutely. No new user-facing behavior from the restructuring itself, but every feature above is built on it.

### Bug fixes

- Fixed `updatedAt` in the model catalog always equalling `lastChecked` on first fetch, and the last repo in the list silently overriding earlier ones on a key conflict
- Fixed "Unrecognized keys: notificationRules, cooldowns" error when saving notification settings, and email provider parity with the dashboard
- Fixed Gemini adapter stripping the provider prefix from the model ID before the upstream call
- Fixed login redirect loop and double-encoded `to` parameter in the dashboard
- Fixed playground SSE buffering across chunk boundaries
- Fixed usage provider column resolution, null-cost guard in the usage page and CLI report, and blocked records leaking into the model leaderboard and routing health
- Fixed config writes to be atomic, widened the write-lock retry budget, and defaulted new config files to `0600` instead of `0644`
- Fixed p95 latency window (1h instead of 5m) and semantic-intent routing's embedding credentials lookup
- Fixed telemetry ping to be async with retry, and deduplicated install events
- Fixed notification channel SSRF hardening and permission enforcement, and dashboard 2FA QR UX / notification dropdown z-index
- Fixed custom providers to use raw fetch instead of the OpenAI SDK for wire-format transparency
- Fixed the model form not prefilling from discovery provider/model-ID params, and connection credentials leaking into model API responses
- Fixed OAuth: static bearer resolution for legacy migrated connections, refresh guarded against unknown expiry/malformed credentials, credentials encrypted on connection create/update, and a body-parse crash on token exchange
- Fixed resilience: connection breaker keyed on the real connection ID, partial level/id reset payloads rejected, an incorrect half-open recovery heuristic removed
- Fixed optimizers: `ccr` keeping Anthropic tool-use/tool-result pairs atomic, `caveman` no longer eating file paths and dotted identifiers, `headroom` actually firing, `llmlingua-2` scored in encoder windows instead of one throwing pass, threshold ranges made per-optimizer instead of a uniform 0–1, and a single shared token estimator used across all steps
- Fixed the MCP tool registry to drop a fabricated `enabled` field and gate tools on the owning module being enabled, so a disabled module removes its tool from the list
- Fixed npm audit high-severity advisories, including an authorization-bypass fix in the dashboard's static-file plugin (`@fastify/static` 9 → 10.1.2; verified no traversal shape escapes the dist root)
- Fixed searchable-select dropdowns to restore accessible naming and keyboard operation
- Fixed docs-versioning to track live `docs/` content instead of freezing an unstable snapshot ahead of its real release
- Fixed the guardrail steering-injection regression from the modular pipeline cutover: `inject: true` rules without a block/log target silently dropped their steering instruction; restored via dedicated `openai:inject`/`anthropic:inject` upstream.prepare processors

### Breaking changes

None on the wire. The OpenAI and Anthropic proxy formats (`/v1/*`, `/anthropic/*`) are unchanged: no header or payload added, removed, or renamed on request or response.

One breaking change on the management surface: **MCP authentication moved from project tokens to personal user tokens.** The `mcp` and `mcp:write` project-token scopes and the `mcp:read`/`mcp:manage` permissions no longer exist and are dropped from roles and tokens automatically on first start after the upgrade. A client still authenticating `/mcp` with a project token now gets `401` and must be re-pointed at a personal MCP token, created from the dashboard's Profile > MCP tab or `routerly mcp token`.

---

## [0.3.0] — 2026-07-13

### New features

**Content guardrails and PII scrubbing**
Per-project content guardrails inspect every request/response against configurable rules (keyword, regex, semantic judge). PII scrubbing strips sensitive entities before forwarding to the provider. Each rule carries an independent block or log action. Blocked requests are recorded in usage logs and visible in the dashboard with a guardrail trace.

**Hierarchical spend limits**
Budget limits can be set at org, team, and API-key level and cascade in priority order. Requests blocked by a budget gate are recorded in usage logs.

**Per-agent routing policies via request header**
Clients can override the project routing policy per-request using the `X-Routerly-Policy` header, enabling different routing strategies for different agents in the same project.

**Provider health dashboard**
A new Health tab inside the Models page shows real-time latency, error rates, and p95 metrics for every configured provider. The table is sortable, filterable, and paginated.

**Prometheus metrics endpoint**
`GET /metrics` exposes a Prometheus-compatible metrics stream. An optional bearer token can be required. Includes a Docker Compose integration example.

**Per-end-user and session tracking**
Usage records include end-user ID, session ID, and token-level key-value tags set at the project token level. A new End Users tab in the project detail page shows per-user consumption.

**Enterprise cloud providers**
New built-in adapters: AWS Bedrock (Converse/ConverseStream), Azure OpenAI, and Google Vertex AI.

**Web session providers**
`anthropic-web` and `openai-web` adapters relay requests through authenticated browser sessions. CLI supports `--cf-clearance` for Cloudflare-protected endpoints.

**Provider-native prompt caching**
Anthropic prompt caching headers are forwarded transparently. Cache read/write token counts appear in the per-request cost breakdown.

**2FA / TOTP enrollment**
Users can enroll a TOTP authenticator from their Profile page. Admins can require 2FA for all users. A reset-2FA action is available in the Users list.

**Model discovery**
A new Discovery page lets admins query any configured provider for its available models and add them directly to Routerly. The CLI command `routerly models discover` covers the same surface.

**Dynamic provider catalog**
Provider metadata (models, pricing, context windows) is loaded from one or more configurable git repositories. Multiple repos are merged in order; later repos override earlier entries on key conflict.

**Notification system**
Full notification stack: channels (in-app inbox, SMTP, Slack, Teams, PagerDuty, Discord), event routing rules with cooldowns, per-channel event and target scopes, and per-user dismiss for the in-app inbox.

**Prompt playground with compare mode**
An interactive playground lets users send prompts to any project model and inspect the full response, cost, and trace. Compare mode runs the same prompt against two models side by side.

**Metrics export integrations**
Push usage data to InfluxDB, Datadog, or any custom HTTP endpoint. Configured from Settings → Integrations.

**Transparent pass-through proxy**
Any request path not handled by the gateway is forwarded to the matched provider verbatim, preserving all headers and the response body. This enables full Claude Code compatibility without any client-side changes.

**Claude Code integration**
Routerly can be used as a drop-in proxy for Claude Code by setting `ANTHROPIC_BASE_URL` to the Routerly service URL. All Anthropic SDK methods, streaming, and tool-use calls work transparently.

### Bug fixes and maintenance

- Fixed config write lock retry budget for high-concurrency scenarios
- Fixed guardrail/blocked breakdown in CLI `report usage`
- Fixed dashboard: prevent login redirect loop and double-encoded `to` param
- Fixed notification dropdown z-index and 2FA UX improvements
- Fixed Gemini: strip provider prefix from model ID before upstream call
- Fixed routing fairness policy and added OAuth usage tracking
- Hardened SSRF protection on notification channel target resolution
- Improved catalog: use upstream content-change timestamp; last repo in list no longer silently overrides earlier ones on key conflict
- Fixed update checker: extract semver from release name for rolling channels

### Breaking changes

None. The OpenAI and Anthropic wire formats are unchanged.

---

## [0.2.0] — 2026-06-10

### New features

**Semantic response cache**
Responses are now cached by semantic similarity of the prompt. Repeated or semantically equivalent requests are served from cache, reducing cost and latency. Cache hits are tracked in usage logs and visible in the dashboard.

**Semantic intent routing**
A new routing policy matches incoming requests to models based on declared semantic intent. Projects can save routing feedback from the dashboard to improve intent matching over time.

**Anthropic Messages API**
Full support for the Anthropic `/v1/messages` endpoint with multi-provider fallback. Claude Desktop and other Anthropic-native clients can now use Routerly as a drop-in proxy.

**Conversation-aware routing memory**
The routing engine now maintains a short-term conversation memory store. Subsequent turns in the same conversation are routed to the same model, improving coherence in multi-turn sessions.

**Per-request cost breakdown**
Every request now records a detailed cost breakdown (input tokens, output tokens, cache read/write tokens) in usage logs. The dashboard displays this breakdown in the usage detail view.

**New model providers**
Added built-in support for: DeepSeek, Groq, Together AI, and Perplexity. Pricing and context-window data are included in the model catalog.

**New model catalog entries**
Added `claude-fable-5`, `claude-opus-4-8`, `claude-opus-4-7` with correct pricing and context-window data.

**Decoupled model IDs**
The Routerly model ID is now independent of the upstream provider API model name. This enables cleaner aliases and model renaming without breaking existing configurations.

**Built-in update checker**
Routerly now polls GitHub Releases every 24 hours and compares the running version against the configured channel (`latest`, `current`, `develop`, or a pinned tag). The result is cached in memory and surfaced via the dashboard and CLI.

**Dynamic update channels**
Available update channels and release tags are loaded directly from GitHub Releases at runtime. The channel selector in the dashboard always shows the base channels plus any published release tags.

**CLI update commands**
Three new subcommands under `routerly update`:
- `routerly update check` — show whether a newer version is available on the active channel
- `routerly update channel [name]` — get or set the update channel
- `routerly update run` — download and install the latest version (non-Docker only)

**Software Update section in the dashboard**
The Settings → About tab now shows the current channel, the latest available version, the last-checked timestamp, and a one-click update button. The channel selector is populated dynamically from GitHub Releases and always includes the base channels.

**Opt-in anonymous telemetry**
Install metrics (event type, version, platform, anonymous install ID) can be enabled or disabled from the dashboard Settings or via `routerly telemetry enable/disable`. Disabled by default.

**Help & Support page**
New Help page in the dashboard with links to documentation, GitHub Issues, and email support, plus an FAQ section for common questions.

**New management API endpoints**
- `GET /api/system/info` — system info (version, channel, Docker flag, update status) — public, no auth required
- `GET /api/system/update-check` — trigger an immediate update check (admin auth required)
- `POST /api/system/update` — run the in-app updater (admin JWT required; disabled in Docker)
- `GET /api/system/releases` — list available channels and version tags from GitHub Releases

**Improved dashboard UX**
- Policy editor: add/remove policies with a searchable select
- Usage page: time-based filtering and pagination
- Models are sorted alphabetically in all selectors

### Bug fixes and maintenance

- Fixed `GET /api/system/info` being incorrectly protected by JWT middleware — it is now public
- Fixed Qwen3 thinking-only response handling in the Ollama adapter
- Fixed `reasoning_effort` being forwarded to non-o-series OpenAI models
- Fixed Fastify v5 `decorateRequest` compatibility
- Fixed missing `draft` field in GitHub Release interface
- Fixed update channel selector always showing base channels, removed version downgrade option
- Upgraded Fastify v5, Vite v6, Vitest v4, Commander v14, Zod v4, lucide-react
- Fixed Vitest 4.x compatibility (`loadEnv` import moved from `vitest/config` to `vite`)
- Hardened supply-chain security (pinned action hashes, `npm audit --audit-level=high`)
- Added unit tests for cost calculator (`calculateCost`)

### Breaking changes

None. The OpenAI and Anthropic wire formats are unchanged.

---

## [0.1.5] — 2026-03-27

See [GitHub Release](https://github.com/Inebrio/Routerly/releases/tag/v0.1.5).

---

## [0.1.4] and earlier

See the [GitHub Releases page](https://github.com/Inebrio/Routerly/releases).
