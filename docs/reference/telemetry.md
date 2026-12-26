---
title: Anonymous Telemetry
sidebar_position: 4
---

# Anonymous telemetry

Routerly **never** sends any data automatically. Telemetry is strictly opt-in: nothing leaves your machine until you explicitly say yes, either during installation or from the dashboard/CLI at any time.

This page documents exactly what is sent, when, and why — so you can make an informed decision.

---

## Why telemetry exists

Routerly is self-hosted. That means we have no way to know how many instances are running, whether people are updating, or whether the installer works on different platforms — unless someone tells us.

The data collected helps answer one question: **is Routerly being used, and are upgrades reaching people?** That's it. No usage patterns, no model calls, no cost data, nothing about your workload.

---

## What is sent

A single HTTP `POST` request to `https://telemetry.routerly.ai/ping` with this JSON body:

```json
{
  "event":     "install",
  "version":   "0.2.0",
  "platform":  "linux",
  "installId": "a3f1c8b2d4e6..."
}
```

| Field | Type | Example | Description |
|-------|------|---------|-------------|
| `event` | string | `install` | One of `install`, `upgrade`, or `uninstall` |
| `version` | string | `0.2.0` | Routerly version being installed or running |
| `platform` | string | `linux` | OS platform: `linux`, `darwin`, or `win32` |
| `installId` | string | `a3f1c8b2...` | Random ID generated once at opt-in time: 32 hex characters when created by the installer, a UUID when created by the dashboard or CLI toggle (`PUT /api/settings`) |

**Nothing else is sent.** No hostname, no IP address logged server-side, no email, no router names, no model IDs, no usage data, no tokens.

The `installId` is a random string (see above for the two formats) generated locally the moment you opt in. It has no relation to your identity — it exists only to deduplicate counts (so a single instance upgrading ten times is counted as one installation, not ten).

---

## When events are sent

| Event | When |
|-------|------|
| `install` | On the first service startup after opting in, when no previous ping has been recorded |
| `upgrade` | On service startup, when the running version differs from the last pinged version |
| `uninstall` | Once, just before the uninstaller removes your files, if you had previously opted in |

The service checks on every startup whether a ping is due (version changed or first run after opt-in). If telemetry is disabled or no version change is detected, nothing is sent.

Events have a 3-second timeout. If the request fails (network error, server down), Routerly continues normally. Because `lastPingedVersion` is only written on a successful ping, the event will be retried on the next startup until it succeeds. Opting in from the dashboard or CLI is the exception today: the event is sent at once and the version is recorded without waiting for the answer, so a failed one is not retried.

---

## What is NOT sent

- LLM requests, prompts, or completions
- Token counts or cost data
- Router names, model IDs, or API keys
- User email addresses or any account information
- Hostname, IP address, or any network identifier
- Usage statistics or performance metrics
- Anything from your `~/.routerly/` config directory

---

## Opt in

**During installation** — the installer asks once, while it writes the configuration and before the service is started. An existing `settings.json` is changed under the service's file lock: only `telemetry` changes, and an install ID already there is kept. It does not ask on an update, with `--yes` or `--no-telemetry`, or when `CI` is set. Answering no leaves the file as it was. The installer does not send the `install` event itself: the service sends it when it starts, so a failed one is retried at the next start. An installation that had already sent a ping before opting out sends nothing new until its version changes.

```
Help improve Routerly? (completely optional)
Sends only: event type, version, platform, and a random ID.
No personal data. No IP stored. Opt out anytime:
  routerly telemetry off

Send anonymous install metrics? (yes/[no]):
```

The default is **no**. You must type `yes` to enable it.

**From the dashboard** — if you installed via Docker or another method that skipped the installer prompt, a one-time banner appears after your first login. Two explicit buttons: "Yes, help out" and "No thanks". Nothing is sent until you click one.

**From the CLI** at any time:

```bash
routerly telemetry on     # opt in
routerly telemetry off    # opt out
routerly telemetry status # check current setting
```

---

## Opt out

You can opt out at any time, even after opting in:

```bash
routerly telemetry off
```

This sets `telemetry.enabled: false` in your `settings.json` and stops all future pings immediately. No further data is sent after this point.

Telemetry is also automatically skipped when the environment variable `CI=true` is detected, so automated deployments and CI pipelines are never prompted and never send data.

**With an environment variable** — set `ROUTERLY_TELEMETRY_DISABLED` to any non-empty value (for example `ROUTERLY_TELEMETRY_DISABLED=1`) and the service sends no pings, whatever `settings.json` says. See [Environment variables](./environment-variables.md).

**Installer sandbox** — a service whose data folder is inside an `install.mjs --sandbox` folder (marked by its `.routerly-sandbox` file) sends no pings either, so a consent given while trying the installer stays on the machine.

---

## Where the setting is stored

The preference is stored in your local `settings.json` file:

```
~/.routerly/config/settings.json
```

```json
{
  "telemetry": {
    "enabled": true,
    "installId": "a3f1c8b2d4e6f7089a1b2c3d4e5f6071",
    "lastPingedVersion": "0.2.1"
  }
}
```

| Field | Description |
|-------|-------------|
| `enabled` | `true` if you have opted in, `false` or absent if not |
| `installId` | Random string generated once at opt-in time: 32 hex characters (installer) or a UUID (dashboard/CLI toggle) |
| `lastPingedVersion` | Version number of the last successful ping; used to detect upgrades on next startup |

If `telemetry` is absent from the file, Routerly has not asked you yet and no data has ever been sent.

---

## Server-side data handling

The telemetry endpoint receives the four fields listed above. IP addresses are never stored: the IP is held in memory only to apply the rate limit below.

### What the receiver keeps

| Data | Content | Retention |
|------|---------|-----------|
| Aggregate counters | Number of pings per event, version and platform (also per day) | No expiry. They contain no `installId`. |
| Last contact | `installId` and the time of its last ping | Planned: deleted after 12 months without contact. Not yet enforced: kept until the purge job is released. |
| Ping log | One row per ping: time, event, version, platform. **No `installId`.** | Planned: deleted after 90 days. Not yet enforced: kept until the purge job is released. |

The `installId` is never stored together with any other field. The data is used only to maintain aggregate counts of active installations, upgrade adoption, and uninstalls. No individual records are shared with third parties.

### Receiver limits

| Limit | Value |
|-------|-------|
| Request body | 1 KB maximum |
| Same `installId` and same `event` | 1 request per hour is counted |
| Requests per IP address | 100 per hour |

A request over a limit, or with an invalid field, is answered with `200` and changes nothing. Routerly is never affected: telemetry is fire-and-forget.
