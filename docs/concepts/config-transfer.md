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

- the `id` of routers, profiles, spend groups, experiments and models, so references between sections still match;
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
| `reference_missing` | It refers to a model, connection, profile, router or parent group that is neither in the file nor on the instance (models are found in router and profile policies, fallbacks, compactor, auxiliary models, experiment judge and token limits; built-in presets always exist). An element of the file that is itself in conflict does not count: whatever refers to it is in conflict too, and the detail says it is in the file but cannot be imported |
| `name_exists` | Another element already has its unique name: connection label, router name (passthroughs among themselves, routers and orchestrators among themselves), passthrough slug, spend group name, experiment name. Names are compared without case and outer spaces |
| `router_in_other_group` | A spend group lists a router that already belongs to another group |

**Notes.** An element that can be imported may still differ from the file:

- `credentials_required`: a new connection that cannot work without its secret credentials (OAuth token, required API
  key, web session) and does not have them, because the file has no secrets or they were ignored. It is created disabled.
- `not_importable`: fields no route writes, listed by name: a router's `description` and the deprecated `profileId`,
  `reasoningOutput` (until the router API takes it, ROUT-1335), a model's `fieldOverrides`, `catalogDefaults` and `source`, a profile's `baseId`.
- `token_in_use`: tokens whose value or id is already held by another router or experiment, or by an earlier element of
  the file. They are left out; the element is still imported.

**Secrets.** A file with a `secrets` block needs the export passphrase and `config:secrets`, or `ignoreSecrets: true`
to preview the clear part only. A wrong passphrase and a file changed after the export give the same answer. A file
whose key derivation asks for more than this version accepts (scrypt N above 2^20, r above 16, p above 4, a salt outside
16 to 64 bytes, or more than 256 MB of memory) is refused as unsupported without deriving anything.

**`baseRevision`.** A fingerprint of the part of the instance the import depends on: the exported form of every entry
of the file's sections and of the sections they refer to (models need connections, profiles need models, routers need
models, profiles and routers, spend groups need routers, experiments need routers and models), plus a hash of each
router and experiment token and of each connection's stored credentials. The import computes it again and refuses to apply a preview made on a different state.
Traffic does not change it.

---

## Permissions

| Permission | Allows | Built-in roles |
|------------|--------|----------------|
| `config:export` | Export the sections you can read, without secrets | Admin, Operator |
| `config:secrets` | Add tokens and credentials to an export | Admin |
| `config:import` | Preview and import a configuration file (each section of the file also needs its read permission; opening its secrets needs `config:secrets`) | Admin, Operator |

Custom roles do not receive these permissions on their own: add them to the role if it needs them. Every export is
recorded in the [audit log](../dashboard/settings.md#audit-log) as `config:export` with the sections and whether secrets were
included.

See [`POST /api/config/export`](../api/management.md#configuration-export) and
[`POST /api/config/import/preview`](../api/management.md#import-preview) for the API.
