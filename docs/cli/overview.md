---
title: CLI Overview
sidebar_position: 1
---

# CLI overview

The `routerly` CLI lets you manage all aspects of a Routerly instance from the terminal — models, routers, users, usage reports, and service configuration. It communicates with the running Routerly service via its management API.

---

## Installation

The CLI is installed automatically by the Routerly installer. Verify it is available:

```bash
routerly --version
```

---

## Authentication

The CLI needs credentials to connect to a Routerly service. Authenticate with:

```bash
routerly auth login --url http://localhost:3000 --email admin@example.com
```

You will be prompted for your password. On success, a JWT session token is saved in `~/.routerly/cli/auth.json`.

### Multiple accounts

You can manage multiple Routerly instances with named aliases:

```bash
routerly auth login \
  --url https://routerly.example.com \
  --email admin@example.com \
  --alias production

routerly auth login \
  --url http://localhost:3000 \
  --email dev@example.com \
  --alias local
```

Switch between accounts with:

```bash
routerly auth switch --alias production
```

Rename an alias:

```bash
routerly auth rename --alias local --new-alias dev
```

List all saved accounts:

```bash
routerly auth list
```

Log out:

```bash
routerly auth logout              # logs out the active account
routerly auth logout --alias production   # logs out a specific account
```

---

## Current service status

```bash
routerly status
```

Prints: service URL, version, uptime, whether the service is reachable, and the gateway URL clients should use, marked `(configured)` when it comes from the Public URL or `(detected)` when it is the address the CLI reached; a loopback gateway URL prints a hint to set `routerly service configure --public-url`. Add `--json` for machine-readable output (`service.gatewayUrl`, `gatewayUrlSource`, `gatewayUrlLoopback`).

---

## Global options

| Option | Description |
|--------|-------------|
| `--alias <name>` | Use a specific saved account instead of the active one |
| `--url <url>` | Connect to this service URL (overrides the saved account) |
| `--json` | Output as JSON (available on most commands) |
| `--help` | Show help |
| `--version` | Print CLI version |

---

## Command groups

| Group | Description |
|-------|-------------|
| `routerly auth` | Authentication and account management |
| `routerly model` | Register and manage LLM models |
| `routerly router` | Create and manage routers |
| `routerly user` | Manage dashboard users |
| `routerly role` | Manage RBAC roles |
| `routerly report` | Usage and billing reports |
| `routerly service` | Service configuration |
| `routerly status` | Check service reachability |

See [CLI: Commands](./commands.md) for the full reference.
