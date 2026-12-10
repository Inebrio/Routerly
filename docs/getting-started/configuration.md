---
title: Configuration
sidebar_position: 3
---

# Configuration

Routerly stores all configuration as JSON files under `~/.routerly/`. This page explains the layout, the main settings, and all environment variables.

---

## Directory structure

```
~/.routerly/
├── config/
│   ├── settings.json     # Port, log level, notifications, …
│   ├── models.json       # Registered LLM models (API keys encrypted)
│   ├── routers.json     # Routers, routing policies, tokens, members
│   ├── users.json        # Dashboard users (passwords bcrypt-hashed)
│   ├── roles.json        # Custom RBAC role definitions
│   └── secret            # AES-256 encryption key (auto-generated)
└── data/
    └── usage.ndjson     # Append-only usage records (NDJSON)
```

Override the base directory with the `ROUTERLY_HOME` environment variable — useful for Docker volumes or multi-instance setups.

```bash
# Docker example
docker run -e ROUTERLY_HOME=/data -v routerly_data:/data ...
```

---

## Service settings (`settings.json`)

### Configure via CLI

```bash
routerly service configure \
  --port 3000 \
  --host 0.0.0.0 \
  --dashboard true \
  --log-level info \
  --timeout 30000 \
  --public-url https://routerly.example.com
```

### Configure via dashboard

Open **Settings → General** in the dashboard. Changes take effect immediately (no restart required except for port/host changes).

### Settings reference

| Field | Default | Description |
|-------|---------|-------------|
| `port` | `3000` | TCP port the service listens on |
| `host` | `"0.0.0.0"` | Bind address (`"127.0.0.1"` for local-only) |
| `dashboardEnabled` | `true` | Whether to serve the web dashboard |
| `logLevel` | `"info"` | Log verbosity: `fatal` / `error` / `warn` / `info` / `debug` / `trace` (other values are rejected with 400) |
| `publicUrl` | not set | Address clients use to reach the gateway (connection snippets, MCP gateway endpoints, SSO and OAuth redirects). When not set, the snippets and gateway endpoints use the address the request reached Routerly on (honouring a reverse proxy's `X-Forwarded-Proto`/`X-Forwarded-Host`); SSO and OAuth redirects fall back to `http://localhost:3000`. `GET /api/settings` returns that detected address as `detectedUrl` |
| `channel` | `"current"` | Update channel: `"latest"`, `"current"`, `"next"`, `"stable"`, `"develop"`, or a version tag (e.g. `"v0.2.0"`). Editable from the dashboard or via `routerly update channel` |
| `notifications` | `[]` | Array of notification channel configurations |

---

## Environment variables

| Variable | Description |
|----------|-------------|
| `ROUTERLY_HOME` | Config/data directory (default: `~/.routerly`) |
| `ROUTERLY_PORT` | Service port (overrides `settings.json`) |
| `ROUTERLY_SCOPE` | Installation scope: `user` or `system` |
| `ROUTERLY_PUBLIC_URL` | External URL of the service |
| `ROUTERLY_DOCKER` | Set to `1` by the official Docker image. Disables in-app update (`POST /api/system/update`) |
| `NODE_ENV` | Set to `production` to disable pretty-printed logs |

---

## Security notes

- **API keys** (in `models.json`) and **router tokens** (in `routers.json`) are AES-256 encrypted using the key stored in the `secret` file.
- **User passwords** (in `users.json`) are bcrypt-hashed and never stored in plain text.
- The `secret` file is generated automatically on first run.

:::warning Back up the `secret` file
If you lose the `secret` file, all API keys and router tokens become unreadable. Always include it in your backups alongside the rest of `~/.routerly/config/`.
:::

---

## Notification channels

Routerly can send budget alerts and other notifications via email or webhook. Configure channels from **Settings → Notifications** in the dashboard, or by editing the `notifications` array in `settings.json`.

Supported providers: `smtp`, `ses`, `sendgrid`, `azure`, `google`, `webhook`.

See [Concepts: Notifications](../concepts/notifications.md) for per-provider configuration details.

---

## Full config file schemas

For the complete JSON schema of each configuration file, see [Reference: Config Files](../reference/config-files.md).
