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

---

## Permissions

| Permission | Allows | Built-in roles |
|------------|--------|----------------|
| `config:export` | Export the sections you can read, without secrets | Admin, Operator |
| `config:secrets` | Add tokens and credentials to an export | Admin |
| `config:import` | Import a configuration file | Admin, Operator |

Custom roles do not receive these permissions on their own: add them to the role if it needs them. Every export is
recorded in the [audit log](../dashboard/settings.md#audit-log) as `config:export` with the sections and whether secrets were
included.

See [`POST /api/config/export`](../api/management.md#configuration-export) for the API.
