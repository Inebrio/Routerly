---
title: Configuration export
sidebar_position: 13
---

# Configuration export

Routerly can write the configuration of an instance to one JSON file: provider connections, models, spend groups,
your own routing, optimizer and security profiles, routers and experiments. The file is meant to move a setup to
another instance or to keep a copy of it.

By default the file contains **no secret**: no router or experiment token, no provider key, no credential. Secrets go
in only when you ask for them, and then they are encrypted with a passphrase you choose.

---

## What the file contains

```json
{
  "format": "routerly-config",
  "version": 1,
  "exportedAt": "2026-12-08T10:00:00.000Z",
  "routerlyVersion": "0.6.2",
  "sections": ["connections", "models", "spendGroups", "profiles", "routers", "experiments"],
  "connections": [ … ],
  "models": [ … ],
  "spendGroups": [ … ],
  "profiles": [ … ],
  "routers": [ … ],
  "experiments": [ … ],
  "secrets": { … }
}
```

| Section | Contents | Left out |
|---------|----------|----------|
| `connections` | Provider, label, endpoint, quota and privacy settings; of the credentials only the non-secret cloud fields (region, Azure resource and deployment, Vertex project and location) | Every key, token or cookie, `awsAccessKeyId`, the catalog sync state |
| `models` | Connection, upstream model, cost, context window, limits, capabilities, privacy, enabled, catalog origin and defaults | Conformance results, the new/unavailable/auto-disabled flags of the catalog sync and of the tests |
| `spendGroups` | Name, parent, routers, limits | `createdAt` and consumption |
| `profiles` | Your own profiles | The built-in presets, which every instance has |
| `routers` | The whole router configuration, with its id and slug | Tokens, members, Playground presets, derived fields (`effectiveRouting`, `routingWarnings`, `revision`) |
| `experiments` | Variants, rotation, judge settings | Tokens, judge scores, `createdAt` |

Usage history, revisions and `lastUsedAt` never travel. Users, roles, settings, notification channels and MCP servers
are not part of the file.

Users do not travel, so neither do the [spend limits](./budgets-and-limits.md#spend-limits-per-user-and-per-model) of users and models
(`config/spend-limits.json`) nor the user assigned to a token. An imported token has no user, so no personal limit
applies to it until you assign one again; replacing a router that already exists keeps the user of the tokens it
already has.

You can ask for a subset of the sections. Each section needs the same read permission as the page that shows it, and a
user assigned to some routers only exports those routers.

---

## Secrets

Two separate choices put secrets in the file:

- **Tokens**: the router tokens (with the `routers` section) and the experiment tokens (with the `experiments` section).
  An experiment's tokens are exported only when all its variants' routers are in your scope.
- **Credentials**: the full credentials of every connection (with the `connections` section). Credentials the instance
  keeps encrypted with its own key (OAuth tokens, session cookies) are decrypted in memory and encrypted again for the
  file, so they can be read on another instance.

Both need the `config:secrets` permission, which only the Admin role has, and a passphrase of at least 12 characters
(Unicode characters, normalised to NFC, so the same phrase typed on another system opens the file). If a stored
credential cannot be decrypted with the instance key, the export stops with `config_credential_unreadable` instead of
writing a file without it.

The secrets are stored in one `secrets` block:

```json
"secrets": {
  "contains": { "tokens": true, "credentials": true },
  "kdf": { "name": "scrypt", "N": 131072, "r": 8, "p": 1, "salt": "…" },
  "cipher": { "name": "aes-256-gcm", "iv": "…", "tag": "…" },
  "data": "…"
}
```

- The passphrase becomes a key with **scrypt** (N = 2^17, r = 8, p = 1, a random salt per file).
- The secrets are encrypted with **AES-256-GCM**. The authenticated data is the file header (`format`, `version`,
  `exportedAt`, `routerlyVersion`, `sections`) and the block parameters: changing any of them, the ciphertext or the tag makes the
  decryption fail. A wrong passphrase fails the same way.
- The passphrase is never stored, never written in a log or in the audit log, and never returned.

Each derivation takes about 128 MB of memory for a fraction of a second, so the service runs one at a time. A request
that waits more than 30 seconds for its turn is answered `429 config_transfer_busy` with `Retry-After`.

Keep a file with secrets as you would keep the tokens themselves: whoever has the file and the passphrase can use them.

---

## Identities kept by the import

The import creates each entry through the same API route as the dashboard, with the permissions, validation and audit
of that route, and keeps what other entries and clients refer to:

- the `id` of connections, models, routers, profiles, spend groups and experiments, so references between sections
  still match (a connection id can be free text, as the dedicated `conn-for-<model>` connections are);
- the tokens of routers and experiments (when the file carries secrets): clients keep working with the same token. An
  expired token stays expired. Without secrets, routers and experiments are created with no token;
- the slug of a passthrough router, which is part of its client URL.

An id already in use is refused with `409 id_taken`, a token already used by another router or experiment with
`409 token_in_use`, a passthrough slug in use with `409 slug_taken`. Only the import can choose ids and tokens: an `id`,
`tokens` or `slug` sent to these routes by a session, an API token or an MCP tool is ignored.

## Import preview

Before importing, `POST /api/config/import/preview` reads the file and the instance and says what the import would do
with each element. It writes nothing: no configuration file changes and no audit entry is recorded.

**Actions.** An element whose `id` is not on the instance is `create`. The same `id` with the same exported fields is
`unchanged`; with different fields, or with tokens the instance does not have yet, it is `update`, and `changes` lists
the fields with their value before and after. A changed credential is only named (`credentials`, redacted). Fields
that move with traffic (`lastUsedAt`, judge scores, revisions) and runtime state are never compared. An `update` is
applied only when the import is told to replace: by default the instance keeps what it has.

**Conflicts.** An element the import cannot write is a `conflict` with one code, the first that applies:

| Code | When |
|------|------|
| `invalid` | The element has no usable `id` (letters, digits and `. _ : @ -`; a model id is `<connection label>/<upstream id>` as the product named it, so any printable text up to 512 characters without control characters or surrounding blanks), a base field of the wrong type, an unknown provider, an id repeated in the file, the id of a built-in profile, or a spend group listing an orchestrator or passthrough (only plain routers join a group) |
| `not_in_scope` | A router that exists on the instance but is not assigned to you: nothing of it is shown. A new router is created and you become its member |
| `reference_missing` | It refers to a model, connection, profile, router or parent group that is neither in the file nor on the instance (models are found in router and profile policies, fallbacks, compactor, auxiliary models, experiment judge and token limits; built-in presets always exist). An element of the file that is itself in conflict does not count: whatever refers to it is in conflict too, and the detail says it is in the file but cannot be imported. The detail names that element in `ref` (section and id) |
| `name_exists` | Another element already has its unique name: connection label, router name (passthroughs among themselves, routers and orchestrators among themselves), passthrough slug, spend group name, experiment name. Names are compared without case and outer spaces |
| `router_in_other_group` | A spend group lists a router that already belongs to another group |

**Notes.** An element that can be imported may still differ from the file:

- `credentials_required`: a new connection that cannot work without its secret credentials (OAuth token, required API
  key, web session) and does not have them, because the file has no secrets or they were ignored. It is created disabled.
- `not_importable`: fields no route writes, listed by name: a router's `description` and the deprecated `profileId`,
  a model's `fieldOverrides`, `catalogDefaults` and `source`, a profile's `baseId`.
- `token_in_use`: tokens whose value or id is already held by another router or experiment, or by an earlier element of
  the file. They are left out; the element is still imported.

**What a second export holds.** Exporting right after an import gives the same elements, with the same ids, values,
tokens and secrets, for every field the import can write. It can differ in what the instance itself fills in or no route
writes: a router's `description` and legacy `slug` on a router that is not a passthrough, `autoRouting` and
`quotaLastResort` (the route stores its defaults on a new router), a model's `catalogDefaults` and `source` (written by
the catalog sync), a connection's `catalogSync: false`. The `not_importable` note above lists the ones that carry a value.
A model whose price is not tracked (`cost: {}`, the form the catalog stores) is imported as it is.

**Secrets.** A file with a `secrets` block needs the export passphrase and `config:secrets`, or `ignoreSecrets: true`
to preview the clear part only. A wrong passphrase and a file changed after the export give the same answer. A file
whose key derivation asks for more than this version accepts (scrypt N above 2^20, r above 16, p above 4, a salt outside
16 to 64 bytes, or more than 256 MB of memory) is refused as unsupported without deriving anything.

**`baseRevision`.** A fingerprint of the part of the instance the import depends on: the exported form of every entry
of the file's sections and of the sections they refer to (models need connections, profiles need models, routers need
models, profiles and routers, spend groups need routers, experiments need routers and models), plus a hash of each
router and experiment token and of each connection's stored credentials. The import computes it again and refuses to apply a preview made on a different state.
Traffic does not change it.

## Import

`POST /api/config/import` applies a file. It runs the same checks as the preview, then, one import at a time, computes
the plan again on the current state: if the `baseRevision` of the preview no longer matches, the answer is
`409 config_import_stale` and nothing is written. Preview the file again and import with the new `baseRevision`.

**What is written.** The `create` elements and, only when you ask for it (`onConflict: "replace"` or a `replace`
resolution, see [Replacing existing elements](#replacing-existing-elements)), the `update` ones, through the same API routes as the dashboard and as the importing
user: each route checks its own permission, router assignment and validation, and records its own audit entry. The
order is connections, models, profiles, routers (an orchestrator after the routers it names), spend groups (a parent
before its children) and experiments. An element can take more than one route: a router is created, then its
update-only fields (`notifications`, `traceContent`, `moderationFallback`, `keepModelInToolLoop`, `exceptions`) are
saved, then its profiles are bound; a profile's `traceContent` is saved after its creation; a model's `enabled` is set
for all the models at once. A connection created from the import keeps its id and does not start its catalog sync (the
file brings its models); one marked `credentials_required` is created disabled. The import recreates references the
exporting instance already held, so a router may name a model that is disabled, as it did there.

**What is left out.** `unchanged` elements are only counted. `update` elements are skipped with
`update_needs_replace` unless you chose to replace them: nothing existing is overwritten without an explicit choice.
Elements in `conflict` are skipped with their code, whatever the choice. `resolutions: { "<section>:<id>": "skip" }`
leaves a new element out on request (`not_selected`); whatever refers to it becomes `reference_missing`. Tokens whose value or id is already held elsewhere are left out of the router
or experiment and listed in `tokensSkipped`.

**Copies.** Before the first write, the import copies every configuration file the creations or their undo can touch
(`<file>.json.bak-import-<time>` next to the file, one copy per file per import) and lists them in `backups`. If a copy
cannot be written, nothing is imported (`500 config_backup_failed`). An import that creates nothing makes no copy.

**Undo.** When a step fails (a route refuses it, for example because the importing user lacks the permission of a
section), the import stops and deletes what it created, in reverse order, through the DELETE routes. Before deleting an
element it reads it again: if someone changed it since the import wrote it, it is left in place and reported as
`changed_since_import` with the copy of its file. A DELETE the route refuses (a model still used by a router that was
kept) is reported as `delete_failed` and the undo goes on with the rest. Between the second read and the DELETE there is
a window of a few milliseconds in which a change by someone else is not seen. The comparison covers the element itself
(credentials and token values included): a DELETE route also tidies the elements that pointed at the deleted one (a
router leaves its spend group, a group's children move to its parent), as it does when a user deletes it. The copies are
the last resort; they are kept until you remove them.

## Replacing existing elements

`onConflict: "replace"` applies every `update` element of the preview; `resolutions: { "<section>:<id>": "replace" }`
or `"skip"` decides one element and wins over `onConflict` in both directions (`replace` globally with one `skip` leaves
that element as it is; `skip` globally with one `replace` updates only that one). Without either, nothing existing is
touched. A `skip` on an existing element is reported as `not_selected`. A conflict (`name_exists`, `reference_missing`,
`not_in_scope`, `invalid`, `router_in_other_group`) stays skipped with its code even when you ask to replace it.

**How an element is replaced.** The same management routes as an edit in the dashboard, as the importing user, so each
step needs the permission of its route and a router outside your assignment is `not_in_scope` (with the global choice
and with the choice of the element alike). Only the fields the preview lists in `changes` are sent:

| Section | Route | Notes |
|---------|-------|-------|
| Routers | `PUT /api/routers/:id` with the `revision` read just before (`409` if someone saved it in between: the import fails and is undone), then `PUT /api/routers/:id/profiles` | A field the router has and the file lacks goes back to its absent value (the same table as the undo of a change). `name`, `models` and `candidates` cannot be emptied. Switching security off asks the route's confirmation, which the import gives because you asked to replace and the preview showed the change |
| Connections | `PATCH /api/connections/:id` | Credentials are sent from the file when its secrets were opened (the clear public fields otherwise); the route keeps the credential fields the file does not carry |
| Models | `PATCH /api/instances/:id`, then `POST /api/models/state` for `enabled` | |
| Profiles | `PATCH /api/profiles/:id` | The route moves the profile's `version` on every write |
| Spend groups | `PATCH /api/spend-groups/:id` | |
| Experiments | `PATCH /api/experiments/:id` | |

**Fields the route cannot empty.** A field that differs because the file lacks it (or because only the creation route
takes it: a passthrough's `slug`, a profile's `kind`) and that the update route cannot empty is left as it is on the
instance and listed in `applied[].notClearable`. The other fields of the element are replaced.

**Tokens.** A router or experiment that exists gets the tokens of the file it lacks (`POST .../tokens`, with the id and
value of the file); the tokens it has stay. A token whose value or id is held by another router or experiment is never
written and is listed in `tokensSkipped`.

**Undo.** If a later step fails, every replaced element is put back with the same route and the element as it was
before the import, in reverse order, as long as it is still as the import wrote it (otherwise `changed_since_import`, as
for creations; this includes a save that lands between the read of the router's revision and the restore). Credentials
are restored by sending the previous ones in clear, so they are encrypted once. Tokens the import added are deleted.
What cannot be put back is reported in `notRolledBack` as `restore_failed`: the route refused (`status`), or a field the
import wrote cannot be emptied by its route (`fields`, for example an experiment `description` that was absent). What
the routes maintain themselves (a profile's `version`, the `fieldOverrides` pin of a model's capabilities) is not
restored. The copies of the files are the last resort.

The answer lists `applied` (with the route steps of each element and `updated` for a replaced one), `skipped` with the reason, `tokensSkipped`,
`failed`, `rolledBack`, `notRolledBack`, `backups` and `counts`. `outcome` is `success`, `rolled_back` (a step failed
and every creation was undone) or `partial` (some could not be undone). Each import is recorded in the audit log as
`config:import` with the sections, the counts, whether secrets were opened, the copies and the outcome; never the
passphrase, a token or a credential.

---

## CLI and MCP

- [`routerly export`](../cli/commands.md#routerly-export) writes the file; the passphrase of its secrets is asked on the
  terminal or read from `ROUTERLY_CONFIG_PASSPHRASE`, never taken as an argument.
- [`routerly import <file>`](../cli/commands.md#routerly-import) prints the preview, asks, then imports.
- MCP: `export_config`, `preview_config_import`, `apply_config_import`, [without secrets](./mcp.md#config-secrets).

---

## Permissions

| Permission | Allows | Built-in roles |
|------------|--------|----------------|
| `config:export` | Export the sections you can read, without secrets | Admin, Operator |
| `config:secrets` | Add tokens and credentials to an export | Admin |
| `config:import` | Preview and import a configuration file (each section of the file also needs its read permission; opening its secrets needs `config:secrets`) | Admin, Operator |

Custom roles do not receive these permissions on their own: add them to the role if it needs them. Every export is
recorded in the [audit log](../dashboard/settings.md#audit-log) as `config:export` with the sections and whether secrets were
included, every import as `config:import`. Importing also needs the write permission of each route it calls
(`connections:manage`, `model:write`, `profiles:manage`, `router:write`, `spend-groups:manage`, `experiments:manage`, plus
`trace:capture`, `notification:write` or `optimizers:manage` when the file sets the fields those routes protect): a
route that refuses undoes the import.

See [`POST /api/config/export`](../api/management.md#configuration-export) and
[`POST /api/config/import/preview`](../api/management.md#import-preview) and
[`POST /api/config/import`](../api/management.md#import-a-configuration-file) for the API.
