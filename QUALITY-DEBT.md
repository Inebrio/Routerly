# QUALITY-DEBT

Living register of known defects and missing building blocks. Planning and Development read it before choosing a reference implementation; Test and everyone else add what they find (with evidence) and remove what is fixed, in the same change. An entry here means: do not copy this aspect, and when you touch this area, fix it or say why not.

Format: **area — defect — what good looks like — where (file or screen) — status (open / in progress / fixed with item)**. Entries without evidence are marked "to verify".

## Missing building blocks (build generally, then adopt)
- Shared sortable list: `SortableList` now exists (ROUT-237, drag plus keyboard buttons). Adopters still to migrate: routing policies editor, policy models inside it, security rules fallback models, Compactor policies, Settings › Catalog, router target models. Status: in progress.
- Toggle: built (`components/Toggle.tsx`, ROUT-306), adopted by the call configuration editor, the Model form and the router General tab (trace content, moderation fallback; ROUT-630); other raw checkboxes should adopt it. Three-state control (yes / no / not declared): built (`TriStateToggle`, ROUT-306), adopted by Model form › Capabilities.
- Shared model-option builder: `modelOptions()` exists (ROUT-237, readable name + id as description) and `modelsOfKind` (chat or decision, ROUT-244) filters by kind; both are used by routing, security rules, optimizer, Compactor, experiments and profiles. Still open: connection shown separately (needs the connection label), and the selectors of Usage, token restrictions and the policies editor still build their own options.
- Shared checkbox and label styling; shared date and cost formatters; one detail-row component.
- A backup step before migrations: `backupConfigFile()` exists (ROUT-237) but is called only by the exception-id migration and by the access-token migration (ROUT-654); the other migrations (profiles, models, connections) still do not use it; a key-parity test for translations; a parity record of capabilities across API, CLI, dashboard and docs; a way to take a credential-free copy of the test instance data; a single error shape: the list of codes now exists in `shared` (`API_ERROR_CODES`) with only the passthrough-exception codes; every other route is still mixed (see API errors).

## Dashboard
- Router Compactor tab — policies reordered with arrows; fake "no summary model" option; policy names and descriptions untranslated (defined in `shared`); technical class shown with fixed colors; raw checkboxes; hidden instead of disabled on a new router; no fallback for the summary model on any surface (shared, service, CLI) — one ordered, shared list; translated text; disabled tab.
- Security rules — fallback models in an unordered multi-select; rules cannot be reordered — ordered shared list.
- Model form › Capabilities — native unstyled selects; raw key as label; seven dropdowns for a three-state value; raw JSON default; no write-permission handling — three-state control, translated labels, effective value and source, read-only for read-only users.
- Usage, Timeline and router Logs — three views of the same calls with different permissions — one source of truth.
- Profiles — built-in "none" entries although absence is possible; other fake "none" options in optimizer, call config, checkpoints, test page — clearable controls.
- Settings › Catalog — reorder with arrows — shared sortable list.
- Tabs — three mechanisms (nested routes, an `initialTab` prop in Profile, a query string in Models) — nested routes.
- Permissions — Model and Connection forms lack write checks; several router tabs and menu entries not filtered.
- Silent errors — swallowed errors on data loads and actions in many files — visible, actionable messages.
- Unsaved-changes guard missing on several forms.
- Style — many inline styles, unclassed buttons, labels and checkboxes, literal colors, a non-existent `--error` token, duplicated local helpers and formatters.
- Modules that can be disabled are handled only for Experiments.

## Service, API, CLI, data
- Model ids — dedicated connections named after a model plus catalog sync produce ids like `provider/model/model` and duplicates; free-text labels are not slugified; some ids carry an unrelated prefix, and one connection has a UUID as provider — design the migration with alias resolution (routers, profiles, experiments, token restrictions, usage history) and an explicit rule for dedicated connections before code.
- Usage and timeline — unknown costs reported as 0 in totals — unknown stays unknown, with excluded count when partial; routed-call count to verify.
- API errors — mixed shapes — the contract in `ARCHITECTURE.md`. `PUT /api/routers/:id/tokens/:tokenId` now uses it (`validationFailedBody` in `modules/api/schemas.ts`, ROUT-624); `POST /api/routers/:id/tokens` still returns zod `flatten()`.
- Migrations — no backup before modifying (done for the profile/router migration, ROUT-681: `<file>.pre-migrate.bak`; other migrations still open).
- Profiles list summary — policy/step counts are plain English (no i18n plurals); only the selector is translated. Status: open.
- i18n — some languages miss keys; constants in `shared` untranslated.

## Added after review (13/11/2026)
- Accessibility — the multi-select has no accessible name; meaning carried only by fixed colors (Compactor class colors, auto/override badge in the model form); the best current drag implementation has no keyboard alternative — shared sortable list with keyboard support; text or shape in addition to color. Status: open.
- Duplicate connections — several per-model connections that look like the same account as an existing one (for example local Ollama), and OpenAI connections that may be the same account — merge only after verifying that provider, endpoint AND credentials coincide (compare credential fingerprints, never the values; the same endpoint alone proves nothing, many accounts share one); otherwise they are distinct accounts. Migrate ids with aliases. Status: to verify, then open.
- Connection schema — no immutable slug distinct from the label; no explicit "dedicated" marker. Status: open (part of the identifier work).
- Model cloning — clones of one upstream are a legitimate variant but the id and the "duplicate" rule do not account for them — decide the variant discriminator before the identifier migration. Status: open.
- Tool schema keywords on other providers — real evidence (box 31, 2026-11-16, `/v1/chat/completions`): `pattern` rejected by openai-oauth (Responses) and deepseek (fixed: `schemaDropKeywords`, deepseek also via a `custom` connection on its host); `pattern` nested, `format`, `$ref`/`$defs`, `oneOf`, `const`, `additionalProperties:false`, `minLength`/`maxLength`, `patternProperties` answered 200 on openai-oauth, openai, anthropic, gemini and deepseek. Not tried (no credentials): azure-openai, bedrock, vertex, xai, groq, mistral, together, fireworks, cerebras, perplexity, cohere, ollama (host off); Anthropic lane `/v1/messages` to non-oauth models with the `pattern` schema. Add a keyword to a descriptor's `compat.schemaDropKeywords` only with a real 400 as evidence. Status: partly verified, open for the listed providers.
- Compat profile by connection host — `custom` connections get a known provider's profile only for hosts listed in a descriptor (`hosts`, today deepseek). Other OpenAI-compatible servers registered as `custom` (groq, together, xai, ...) get no profile until their descriptor lists the host. Status: open.
- Disabled modules — handled in the dashboard only for Experiments; CLI not handled. Status: open.
- Router isolation — a revert of an earlier fix ("a user assigned to one router sees and manages others") is in the release history — to verify by a work item using a restricted user on the test installation. Status: to verify.
- Statuses and location — entries written before the review have no "where" and no status: they are open, and whoever touches the area adds the file or screen.
- Effective routing (ROUT-685) — `EffectivePolicies` shows policy settings as free-form `key: value`, not as translated labelled fields like the policies editor; new `routers.effective.*` keys exist only in en and it (other languages fall back to English) — reuse the editor's field labels; translate the keys. Where: `components/EffectivePolicies.tsx`, `locales/`. Status: open.
- Router call-config `show` still looks the bound profile up with `GET /api/profiles?kind=routing` (needs `profiles:read`, fails for other roles) — derive it from the service like `effectiveRouting`. Where: `packages/cli/src/commands/router.ts` (call-config show). Status: open.
- UAT catalog is not in the repository: cases UAT-05-59/60 cannot be linted from here. Status: to verify.

## Added by ROUT-654 (personal access tokens)
- Deprecated aliases — `/api/me/mcp-tokens` and `routerly mcp token …` kept for one release as thin aliases of the unified access tokens; remove them (routes in `modules/tokens/routes.ts`, CLI in `commands/mcp.ts`, docs). Status: open.
- Migrations — only `migrateAccessTokens` calls `backupConfigFile`; the other migrations in `modules/config/migrate*.ts` still do not back up. Status: open.
- Permission picker — built as a shared component (`components/PermissionPicker.tsx`) and adopted by the token page and the Roles page; the routing and user forms that choose permissions, if any, are not checked. Status: to verify.
- Profile tabs — `ProfileTokensTab` keeps inline-styled sections (tools and connect guide, inherited from the old MCP tab); the token list itself uses shared table classes. Status: open (Style).
- i18n — new keys `profile.tokens.*` and `permissionPicker.*` are translated only in `en` and `it`; the other 39 locales fall back to English until `npm run i18n:translate` is run with a provider. Status: open.
- UAT catalog — `docs/uat` and `npm run uat:lint` are not in this branch (ROUT-632 not merged here), so the token cases (create/use/revoke 401, hash not in logs, audit with name, expiry warning, 403 out of scope, scope beyond creator, token cannot create tokens, migrated MCP token still valid, deprecated alias) could not be added. Status: open; whoever merges ROUT-632 adds them.
- Catalog capabilities — the dashboard shows the effective capability but not the official source or check date of a value imported from the catalog; the catalog keeps the source in a side file that Routerly does not read (a field inside the model is removed from the per-version files). Parity between catalog schema and product list is checked daily by the `product:caps` signal of the catalog run, not by a test in this repository. Status: open (a sub-item proposes shipping the source to the dashboard).
- Call configuration — the `400` for an invalid `callConfig` on profile routes still uses the generic body, not the error contract (`fields[]`); routers were converted (ROUT-306). where: `service/src/modules/api/profiles.ts`. Status: open.
- Model form › Capabilities — `reasoningEffort` and `verbosity` use the same raw-key selects as the other capabilities and do not show the effective value (built-in default vs declared) that call configuration would apply. where: `ModelFormPage.tsx`. Status: open (needs the three-state control above).
- Recent calls / report — no filter by call configuration tier. where: `UsagePage.tsx`, `report calls`. Status: open (follow-up of ROUT-306).
- Reasoning round-trip (ROUT-704) — only `reasoning_content` providers (DeepSeek) are covered by the shared replay store. Still lost between turns, to verify per provider with the matrix in `docs/reference/provider-compatibility.md` section 3: Responses reasoning items dropped in `responses-compat.ts` (openai-oauth, xai; need `encrypted_content`), Anthropic `thinking` blocks with signature are never returned to Messages clients when the target is an OpenAI-protocol model (by design, no fake signature), Ollama `message.thinking`, Gemini/Vertex thought signatures, Bedrock `reasoningContent`, Mistral `ThinkChunk`, Cerebras `reasoning`. Fireworks and Cerebras have no provider descriptor, so `reasoningPassback` (Fireworks: `reasoning_content` in multi-turn tool calling) cannot be declared yet. Store is in memory: lost on restart and not shared across instances. Where: `provider/compat/reasoning-replay.ts`, `provider/descriptor.ts`. Status: open.

- Decision models — storage holds price 0 for a provider with no published price (the UI/CLI no longer require it, and the form says no cost is attributed); lists show 0 as `-` for decision models (`listedPrice` in shared); a real "unknown" needs optional cost in the schema plus a migration. Trace renderer shows `decision:*` entries generically (no dedicated layout). Locales other than English fall back to English for the new `decision.*` and `models.form.pricing.*` keys. Where: `packages/service/src/modules/decision`, `ModelFormPage`. Status: open (ROUT-244).

## Added by ROUT-237 (Passthrough exceptions rework, 15/11/2026)
- Router PUT read-modify-write — the CLI (`exception add|remove|move`) reads the router, edits the list and PUTs the whole router; two concurrent writers: the last one wins. Needs a version check (etag / `updatedAt`) on `PUT /api/routers/:id`. Where: `packages/cli/src/commands/router.ts`, `service/src/modules/api/api.ts`. Status: open (to verify under concurrency).
- Usage list — no filter on `routedBy` (the badge shows under the model id; the filter would need a query parameter on `/api/usage` and the four call sites in `UsagePage.tsx`). Status: open.
- ROUT-665 — calls on the native Anthropic lane (also those diverted by an exception) have an empty trace and no traceId. Status: open (Todo on Plane).
- i18n — the new passthrough-exception and `common.sortable` keys exist in every locale but are English text outside `en` and `it`; the pre-existing exception keys are translated. Status: open.
- Disabled modules / PUT body — `exceptions` on `PUT /api/routers/:id` is the only write path (decision: no dedicated endpoints); every other field of this route still returns the old `{ error: '<sentence>' }` shape. Status: open.

## Added by ROUT-547 (OmniRoute as upstream, 16/11/2026)
- Model form, custom provider in «Custom» mode (inline endpoint and key) — no model list: the upstream models are listed only for a saved connection (`GET /api/connections/:id/models`) — list from the typed endpoint and key without saving first, or steer the user to a saved connection. Status: open.
- Virtual upstream models (OmniRoute aliases `auto`, `auto/best-coding`) — registered with price 0, indistinguishable from a free model; same root as «unknown costs reported as 0» — unknown price as its own state (ROUT-510). Status: open.

## Added by ROUT-630 (Moderation fallback, 16/11/2026)
- Router creation parity — `POST /api/routers` and `routerly router create` do not accept `moderationFallback` nor its twin `traceContent`: both can only be set after creation (`PUT /api/routers/:id`, `router edit`, General tab). Where: `service/src/modules/api/api.ts` (POST /api/routers), `cli/src/commands/router.ts` (create). Status: open.
- CLI paired boolean flags — `--moderation-fallback --no-moderation-fallback` (and the twin `--trace-content --no-trace-content`) are accepted together; the last one wins silently. Should be rejected as conflicting (commander `.conflicts()`), in every command with `--x/--no-x` pairs. Where: `cli/src/commands/router.ts` (router edit). Status: open.
