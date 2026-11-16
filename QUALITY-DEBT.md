# QUALITY-DEBT

Living register of known defects and missing building blocks. Planning and Development read it before choosing a reference implementation; Test and everyone else add what they find (with evidence) and remove what is fixed, in the same change. An entry here means: do not copy this aspect, and when you touch this area, fix it or say why not.

Format: **area — defect — what good looks like — where (file or screen) — status (open / in progress / fixed with item)**. Entries without evidence are marked "to verify".

## Missing building blocks (build generally, then adopt)
- Shared sortable list with drag and a keyboard alternative (the best current implementation lives in the routing policies editor).
- Toggle and three-state control (yes / no / not declared) showing effective value and source.
- Shared model-option builder (readable label, connection shown separately) used by every model selector.
- Shared checkbox and label styling; shared date and cost formatters; one detail-row component.
- A backup step before migrations (a general `backupConfigFile` now exists in `modules/config/backup.ts`, built by ROUT-654; the other migrations do not call it yet); a key-parity test for translations; a parity record of capabilities across API, CLI, dashboard and docs; a way to take a credential-free copy of the test instance data; a single error shape with a list of codes in `shared`.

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
- API errors — mixed shapes — the contract in `ARCHITECTURE.md`.
- Migrations — no backup before modifying.
- i18n — some languages miss keys; constants in `shared` untranslated.

## Added after review (13/11/2026)
- Accessibility — the multi-select has no accessible name; meaning carried only by fixed colors (Compactor class colors, auto/override badge in the model form); the best current drag implementation has no keyboard alternative — shared sortable list with keyboard support; text or shape in addition to color. Status: open.
- Duplicate connections — several per-model connections that look like the same account as an existing one (for example local Ollama), and OpenAI connections that may be the same account — merge only after verifying that provider, endpoint AND credentials coincide (compare credential fingerprints, never the values; the same endpoint alone proves nothing, many accounts share one); otherwise they are distinct accounts. Migrate ids with aliases. Status: to verify, then open.
- Connection schema — no immutable slug distinct from the label; no explicit "dedicated" marker. Status: open (part of the identifier work).
- Model cloning — clones of one upstream are a legitimate variant but the id and the "duplicate" rule do not account for them — decide the variant discriminator before the identifier migration. Status: open.
- Disabled modules — handled in the dashboard only for Experiments; CLI not handled. Status: open.
- Router isolation — a revert of an earlier fix ("a user assigned to one router sees and manages others") is in the release history — to verify by a work item using a restricted user on the test installation. Status: to verify.
- Statuses and location — entries written before the review have no "where" and no status: they are open, and whoever touches the area adds the file or screen.

## Added by ROUT-654 (personal access tokens)
- Deprecated aliases — `/api/me/mcp-tokens` and `routerly mcp token …` kept for one release as thin aliases of the unified access tokens; remove them (routes in `modules/tokens/routes.ts`, CLI in `commands/mcp.ts`, docs). Status: open.
- Migrations — only `migrateAccessTokens` calls `backupConfigFile`; the other migrations in `modules/config/migrate*.ts` still do not back up. Status: open.
- Permission picker — built as a shared component (`components/PermissionPicker.tsx`) and adopted by the token page and the Roles page; the routing and user forms that choose permissions, if any, are not checked. Status: to verify.
- Profile tabs — `ProfileTokensTab` keeps inline-styled sections (tools and connect guide, inherited from the old MCP tab); the token list itself uses shared table classes. Status: open (Style).
- i18n — new keys `profile.tokens.*` and `permissionPicker.*` are translated only in `en` and `it`; the other 39 locales fall back to English until `npm run i18n:translate` is run with a provider. Status: open.
- UAT catalog — `docs/uat` and `npm run uat:lint` are not in this branch (ROUT-632 not merged here), so the token cases (create/use/revoke 401, hash not in logs, audit with name, expiry warning, 403 out of scope, scope beyond creator, token cannot create tokens, migrated MCP token still valid, deprecated alias) could not be added. Status: open; whoever merges ROUT-632 adds them.
