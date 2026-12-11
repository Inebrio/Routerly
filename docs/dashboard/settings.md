---
title: Settings
sidebar_position: 8
---

# Dashboard: Settings

The Settings page allows admins to configure the Routerly service, notification channels, and view system information. It is only accessible to users with the `admin` role.

Open Settings from the **Settings** item in the sidebar.

---

## General tab

![Settings General tab showing server info, runtime settings, and anonymous metrics toggle](../assets/screenshot-settings.png)

### Server info

Read-only block. It answers one question: where is this service reachable, and from where.

Under **Reachable at any of these addresses** (**Reachable at** when there is only one) each address is listed with a badge:

| Badge | Meaning |
|-------|---------|
| **This machine** | Loopback address (`127.0.0.1`, `::1`, `localhost`). Only clients running on the same machine can use it |
| **Network** | Reachable from other machines that can route to this host |

Each address has a **Copy** button that puts it on the clipboard.

The list is derived at runtime from the bind address: a wildcard bind (`0.0.0.0`) expands to every IPv4 interface, any other host resolves to that single address.

Below the list:

| Row | Description |
|-----|-------------|
| **Address you are browsing from** | The address this page reached Routerly on (a reverse proxy's `x-forwarded-proto`/`x-forwarded-host` are honoured). It is what clients get when **Public URL** is empty |
| **Host and port** | The bind address the service was started with |
| **Version** | The running build |
| **Uptime** | Time since the service started |

Host and port come from the environment or the settings file and cannot be changed here; changing them requires a restart.

### Runtime settings

Everything in this block is editable and saved with **Save settings**.

| Field | Description |
|-------|-------------|
| **Log level** | `trace` / `debug` / `info` / `warn` / `error`. Routerly prints the [full request trace](../concepts/architecture.md#the-trace-on-the-console) on stdout, with failures on stderr; at `warn` and `error` only the failures are printed |
| **Public URL** | The externally accessible URL of this Routerly instance. Used by every connection snippet of the dashboard (see [Connect](./connect.md)) and shown by `routerly status`. Useful when the dashboard runs on a different machine or port than the service. Empty (the placeholder shows the address the service listens on) means connection snippets use the address in the browser. **Use this address** fills the field with the address you are browsing from; nothing is saved until **Save settings**. It is disabled without `settings:write`, hidden when the field already holds that address, and replaced by a note when you browse from the machine itself (`localhost`), since a loopback address would not work for other devices |
| **Default language** (Internationalization) | Language for users who have not picked their own, in Profile → Preferences or the sidebar selector. A user's own choice is never overridden. Editable with `settings:write` |

**Anonymous metrics** is a separate self-saving toggle at the bottom of the tab.

If the service rejects a value (for example a Public URL that is not `http://` or `https://`, or a retention that is not a positive whole number), the message is shown at the bottom of the form and under the field concerned; editing the field clears its message. Users without `settings:read` see a "no permission" notice instead of the form.

A stricter retention (a smaller number of days or MB, a limit added, or a shorter time for captured text) deletes records and cannot be undone, so the service refuses it without a confirmation (`422 data_loss_unconfirmed`, see [Update settings](../api/management.md#update-settings)). **Save settings** then opens a confirmation: records beyond the new limit are deleted at the next cleanup round, within a minute, and undoing the change does not bring them back. **Cancel** saves nothing; **Save and delete records** saves with `confirmDataLoss: true`, and the change appears in the audit log. Undoing an audit entry that makes the retention stricter asks the same question (**Undo and delete records**). Widening or removing a limit never asks.

**History storage**, under the runtime settings, is read-only and comes from [`GET /api/usage/storage`](../api/management.md#usage-storage) (`settings:read`: admin, operator and viewer see it, also without `settings:write`). It shows, for the request history (`usage.ndjson`) and the activity (`activity.ndjson`), the size, the number of records and the date of the oldest one (*Empty, no records* for an empty or missing file), and the last cleanup round: date and records removed, *Running now*, or *Not run since the service started*. When the last round failed, **Last error** shows its date and message with a warning icon. The block reloads after every save; if it cannot be read, it says so with **Retry**, and the rest of the form keeps working.

Per-request timeouts are configured per router (see [Routers](./routers.md#general-tab)), not globally.

---

## Security tab {#security-tab}

| Field | Description |
|-------|-------------|
| **Require two-factor authentication for all users** | When enabled, users without 2FA are prompted to set it up right after login. Users enrol from their [Profile](./profile) page |

Press **Save settings** to apply.

### Single sign-on

Moved to its own tab: see [Access](#access-tab).

---

## Access tab {#access-tab}

Settings › **Access** lists the sign-in systems (single sign-on) and holds the **Only single sign-on** switch. Readable with `settings:read`, editable with `settings:write`; without it everything is shown read-only. Full guide: [Single sign-on](../guides/single-sign-on.md).

The list is a table like Integrations: name, type, state, linked accounts and the result of the last connection test. Each row has **Edit**, **Turn on / Turn off** and **Delete** icons with a tooltip, and a click on the row opens the system; deleting asks for confirmation and says how many accounts will be suspended.

LDAP and Active Directory are in the Enterprise group: the page asks for server URL, base DN, bind DN and bind password, shows no redirect URI, and keeps filters, attributes, group search, connection security and CA certificate under **Advanced settings**. On the login page their button opens a user name and password form. See [LDAP and Active Directory](../guides/single-sign-on.md#ldap-and-active-directory).

**Add sign-in system** opens its own page: pick the provider type from the grid (Cloud identity, Enterprise and self-hosted, Developers, Standard protocols), then fill the fields of the type:

| Field | Description |
|-------|-------------|
| **Name** | Shown on the login button |
| Fields of the type | For example Tenant ID (Microsoft Entra ID), Server URL and Realm (Keycloak), Allowed domains (Google Workspace), authorization, token and userinfo URLs (OAuth 2.0). Identity fields are locked while accounts are linked |
| **Client ID**, **Client secret** | The client registered at the provider. The secret is never shown; leave it empty to keep it. Required for Google Workspace and GitHub |
| **Redirect URI** | Copy it and register it at the provider, with the steps for the chosen type. A warning shows when it uses `localhost` and you are on another machine: set **Public URL** in the General tab first |
| **Active** | Adds the button to the login page |
| **Command line sign-in without a browser** | Off by default. Allows `routerly auth login --sso --device`: the person types on another device the code shown by the command line. See the [guide](../guides/single-sign-on.md#device-login) |
| **Test connection** | OIDC types: reads the discovery document. OAuth 2.0 and GitHub: checks the endpoints answer, it does not try a login. The result is saved and is needed for Only SSO |
| **Group mapping** | Ordered rules: group (or domain, or GitHub org/team), role, routers (empty = all). The first match gives the role; all matches together give the routers. Drag or use the arrows to reorder |
| **Default role** | Optional. Empty: people with no matching rule are refused |
| Advanced settings | Groups claim, scopes, session duration (hours, 1-720, default 12). It opens by itself when something there needs attention |

**Only single sign-on** turns the email and password login off. It is blocked, with the reason, until a system is active and tested and an administrator has signed in through it; turning it on asks for confirmation and names the systems that stay and the recovery command (`routerly auth local-login enable --recovery`, run on the service machine).

### Approving a command line sign-in

`/dashboard/login?device` (the address printed by `routerly auth login --sso --device`) asks for the code from the terminal, shows where the request comes from and offers one sign-in button. It needs no Routerly permission: the identity provider login is the authority. Who is already signed in stays on the page and keeps the session. Twin: the login page.

---

## Notifications tab {#notifications-tab}

![Settings Notifications tab showing configured channels list with type, events, and action buttons](../assets/screenshot-settings-notifications.png)

Configure notification channels. Each channel routes events to a delivery method (in-app inbox, email, or webhook) and can be scoped to specific event types and recipients.

The Notifications tab provides a **channel management interface** with a full list of configured channels and options to create, edit, test, and delete them.

### Channel list

The list displays all configured channels in a table with:
- **Name** - friendly label
- **Type** - channel provider (Dashboard, SMTP, Slack, etc.)
- **Events** - event filter summary (shows first few patterns, `*` = all)
- **Targets** - target summary (role, permission, and user counts; empty = everyone)
- **Actions** - buttons to edit, test, and delete

Click a channel row to navigate to its **edit page** for detailed configuration.

### Adding a channel

1. Click **+ Add channel** (or navigate to **Settings > Notifications > New channel**)
2. Select the channel type: `Dashboard`, `SMTP`, `SES`, `SendGrid`, `Azure`, `Google`, `Webhook`, `Slack`, `Teams`, `PagerDuty`, or `Discord`
3. Fill in the friendly **Name** and any required connection details:
   - **Dashboard**: name only (no credentials)
   - **Email providers** (SMTP, SES, SendGrid, Azure, Google): host, auth, from address
   - **Webhooks/Native** (Webhook, Slack, Teams, PagerDuty, Discord): integration URLs and keys
4. (Optional) Filter by **Events** - select specific event types to route to this channel; required for external channels (no events = silent); `dashboard` channels receive all when empty
5. (Optional) Set **Recipients / Targets** - pick roles, permissions, or individual users; leave empty for everyone
6. Click **Create channel**
7. Use **Send test** to verify the channel works before relying on it for real events

See [Concepts: Notifications](../concepts/notifications.md) for the full event taxonomy and per-type configuration fields.

Among the built-in events, the update checker raises **System – Update available** whenever it finds a newer release on the configured update channel; it appears with that label in the Events dropdown here and in the routing-rule Events picker below, so it can be routed to any channel like any other event. It also lands in the in-app inbox for any `Dashboard` channel it matches.

:::note Target scope
**Recipients / Targets** control inbox visibility for the `Dashboard` channel and recipient resolution for email channels. Webhook and native channels (Slack, Teams, PagerDuty, Discord) deliver to a fixed endpoint - targets are stored but do not affect their delivery.
:::

### Editing a channel

Click the channel row or the **Edit** button to open the edit page. You can change:
- **Name** - friendly label
- **Events** - event filter (external channels with none are silent; `dashboard` channels receive all)
- **Recipients / Targets** - audience filter
- **Connection details** - provider-specific fields (host, API keys, etc.). Secret fields (passwords, API keys, tokens) show as masked (`***`) when present; clearing the field will leave it unchanged. To update a secret, re-enter it in the text field.

After making changes, click **Update channel** to save.

### Testing a channel

On the channel list or edit page, click **Send test**. Routerly sends a test message immediately. Check for a success toast or an error message with details about what went wrong.

For email-provider channels, you can optionally override the recipient email address before sending the test.

### Removing a channel

Click the **Delete** button on the channel row or edit page. You will be asked to confirm deletion.

### Routing rules

Routing rules map event patterns to one or more channels. When an event matches a rule's patterns, it is dispatched to the specified channels (in addition to any router-level overrides via the Notifications tab on the router page).

By default, events are not routed to any channels — they are only recorded in the inbox. Add a rule to enable routing.

**Adding a rule:**

1. Scroll to the **Routing rules** section
2. Click **+ Add rule**
3. Select one or more **Events** from the dropdown (e.g. `Provider - Error`, `Budget - Threshold`)
4. Select one or more **Channels** to route matching events to
5. Click **Add**

The rule is applied immediately.

**Event patterns:**

Rules support three pattern types:
- **Exact name** — e.g. `provider.error` (matches only that event)
- **Wildcard** — `*` (matches all events)
- **Prefix glob** — e.g. `budget.*` (matches `budget.threshold`, `budget.exhausted`, etc.)

**Removing a rule:**

Click the **×** icon next to a rule to delete it.

See [Concepts: Notifications — Routing Rules](../concepts/notifications.md#routing-rules) for additional details.

### Cooldowns

Cooldowns suppress repeated dispatches of the same event type within a specified interval. Suppressed events are still recorded in the inbox and logs; they are simply not sent to external channels.

This prevents alert fatigue when a system is repeatedly triggering the same issue.

**Adding a cooldown:**

1. Scroll to the **Cooldowns** section
2. Click **+ Add cooldown**
3. Select an **Event** from the dropdown (e.g. `Provider - Degraded`)
4. Enter a **Duration** in format: `15m`, `1h`, `30s`, `2d` (supports `s` / `m` / `h` / `d` suffixes)
5. Click **Add**

The cooldown is applied immediately.

**Removing a cooldown:**

Click the **×** icon next to a cooldown to delete it.

See [Concepts: Notifications — Cooldowns](../concepts/notifications.md#cooldowns) for additional details.

---

## MCP servers

Moved to its own section: see [MCP gateway](./mcp-gateway.md). The old addresses `/dashboard/settings/mcp-servers…` redirect there.

## Provider catalog tab {#catalog-tab}

Configure the provider and model catalog repositories. Routerly fetches the catalog dynamically from one or more remote repositories at runtime, enabling rapid updates without service restarts.

The default catalog source is the official Inebrio repository. Add custom repositories to merge additional providers or override defaults.

### Repository list

The table displays all configured repositories with the following columns:

- **#** — Priority (row order). Row 1 is checked first on merge conflict. Use the **Move up** / **Move down** buttons to reorder.
- **URL** — Repository endpoint (full value in the tooltip when truncated)
- **Channel** — Catalog channel set with `routerly catalog repos add --channel`; "Repository default" when none is set
- **Updated** — Timestamp from the catalog registry, indicating when the snapshot was created (or `—`)
- **Last check** — When Routerly last attempted to fetch from this repo (or `—` if never checked)
- **Status** — `Active` (green) for enabled repos, `Disabled` (muted) for disabled repos, or `Error` (red with tooltip showing details)

### Reordering repositories

Click the up/down arrow buttons on each row to change priority. The first repo in the list wins on merge conflict. Up arrow is disabled on row 1 (topmost); down arrow is disabled on the last row.

### Editing a repository

Click **Edit** to modify:
- **URL** — the repository endpoint (required)
- **Enabled** — checkbox to enable or disable the repo without removing it

Click **Save** to persist changes or **Cancel** to discard.

### Removing a repository

Click the **Remove** (trash icon) button and confirm to delete a repository from the list. With no repository left the built-in default catalog is used, as the empty list says.

### Adding a repository

1. Scroll to the **Add repository** form below the table
2. Enter the repository **URL** (e.g. `https://your-org.com/catalog/`)
3. Click **Add repository**

The new repo is appended at the end of the list (lowest priority). Enable/disable or reorder as needed.

### Refresh

Click the **Refresh** button in the top right to invalidate the 6-hour in-memory cache and fetch all enabled repositories immediately. The estimated next automatic refresh time is shown below the button. Useful after adding a new repo or when you know the catalog has been updated.

---

## Modules {#modules-tab}

Every module is core and always active, so the dashboard has no module controls. `routerly modules list` shows the modules. See [CLI — Commands](../cli/commands#routerly-modules).


---

## Integrations tab {#integrations-tab}

Export Routerly metrics to external monitoring and observability systems. Integrations push metrics every 60 seconds to your chosen platform.

Supports: **Prometheus** (pull), **OpenTelemetry**, **Datadog**, **Grafana Cloud**, **InfluxDB**, and **Webhook**.

The tab is a table of the configured integrations. Creating and editing happen on their own pages (`/dashboard/settings/integrations/new` and `/dashboard/settings/integrations/:id`). It needs the `settings:write` permission.

### Integration list

- **Type**: Prometheus, OpenTelemetry, Datadog, Grafana Cloud, InfluxDB or Webhook
- **Destination**: endpoint or URL; the site for Datadog; `/metrics` for Prometheus. A second Prometheus integration saved by an older version is marked *Not in use*: `/metrics` uses the first one.
- **State**: on or off
- **Traces**: for OpenTelemetry and Webhook, whether request traces are exported and at which rate; not available for the other types
- Row actions: **Edit** (also a click on the row), **Turn on / Turn off**, **Delete** (asks for confirmation)

![Integrations tab: table of integrations with type, destination, state, traces and row actions](../assets/screenshot-settings-integrations.png)

### Adding an integration

1. Click **Add integration**
2. Pick the type. Only one Prometheus integration can exist: when there is one, the entry links to it.
3. Fill in the configuration of the type:

   **Prometheus** (pull-based, no push):
   - **Bearer token** (optional) — if Routerly's `/metrics` endpoint requires bearer authentication

   **OpenTelemetry** (push):
   - **Endpoint URL** (required) — e.g. `http://localhost:4318`
   - **Protocol** (required) — `http` or `grpc`
   - **Headers** (optional) — one per line, format `Key: Value` (e.g. `Authorization: Bearer token`)

   **Datadog** (push):
   - **API key** (required) — your Datadog API key
   - **Site** (required) — `datadoghq.com` (US East), `datadoghq.eu` (EU), `us3.datadoghq.com`, `us5.datadoghq.com`, or `ddog-gov.com`

   **Grafana Cloud** (push):
   - **Remote write URL** (required) — Prometheus remote_write endpoint from your Grafana Cloud instance
   - **Username** (required) — numeric ID from Grafana Cloud
   - **API key** (required) — your Grafana Cloud API key

   **InfluxDB** (push):
   - **URL** (required) — e.g. `http://localhost:8086`
   - **Token** (required) — InfluxDB API token
   - **Organization** (required) — org name in InfluxDB
   - **Bucket** (required) — target bucket for metrics

   **Webhook** (push):
   - **URL** (required) — HTTPS endpoint to receive metric POST requests
   - **Secret** (optional) — if set, Routerly signs each request with HMAC-SHA256 in the `X-Routerly-Signature` header
   - **Headers** (optional) — custom headers to include with each request

5. For **OpenTelemetry** and **Webhook**, optionally turn on [trace export](#exporting-traces)
6. Leave **Enabled** on to activate it as soon as it is saved
7. Click **Save**: the page of the new integration opens, where **Test** is available

### Editing an integration

Click **Edit** or the row. Stored secrets and header values are never shown: leave the field empty to keep them, type to replace them. The optional secrets (Prometheus token, Webhook secret) have a **Remove** button. A rejected value is explained under its field. Leaving with unsaved changes asks for confirmation. The sample rate of the trace export is under **Advanced settings**.

### Testing an integration

On the page of a saved integration click **Test**. The test uses the saved configuration, so it is disabled while there are unsaved changes. It answers within 10 seconds: the destination answered or accepted a test write, the key or token was refused, the destination answered with an HTTP error, it did not answer in time, or it could not be reached.

### Enabling and disabling

Use the **Turn on / Turn off** action of the row, or the **Enabled** switch on the page. For Prometheus this also turns `/metrics` on or off.

### Removing an integration

Use the **Delete** action of the row and confirm.

### Metrics exported

All push-type integrations (OpenTelemetry, Datadog, Grafana, InfluxDB, Webhook) receive the same metrics every 60 seconds:

| Metric | Type | Dimensions | Description |
|--------|------|-----------|-------------|
| `routerly_requests_total` | Counter | router, model | Total request count by router and model |
| `routerly_tokens_total` | Counter | type (input/output/cached/cache_write), router, model | Total tokens consumed; `cached` (cache reads) and `cache_write` are parts of `input`, present only where the provider reported them |
| `routerly_cost_usd_total` | Gauge | router, model | Estimated USD cost by router and model |
| `routerly_request_duration_p50_ms` | Gauge | router | Median request latency per router |
| `routerly_request_duration_p95_ms` | Gauge | router | 95th percentile latency per router |
| `routerly_budget_used_ratio` | Gauge | router | Budget consumption ratio (0–1) per router |

The Prometheus endpoint `/metrics` also serves `routerly_fallbacks_total` (Counter, router, model, quota): requests answered by a fallback model since the service started; `quota="true"` when the fallback is a subscription quota model. It restarts at zero with the service and is not sent by the push integrations.

Each platform receives metrics in its native format:
- **OpenTelemetry** — OTLP JSON or gRPC
- **Datadog** — Datadog Series API v2
- **Grafana** — Prometheus remote_write format
- **InfluxDB** — InfluxDB v2 line protocol
- **Webhook** — JSON POST with metric snapshot

### Exporting traces {#exporting-traces}

Metrics are aggregates pushed every 60 seconds. A **trace** is the opposite: the
full record of one proxied request, every phase it went through and every module
that spoke in it. The two sinks that can carry a per-request payload,
**OpenTelemetry** and **Webhook**, can export traces as well, on the create and
edit forms:

| Field | Description |
|-------|-------------|
| **Export request traces** | Off by default. Unlike the 60-second metric push, this is one outbound request per proxied request |
| **Sample rate** | Shown once export is on. `1` exports every request, `0.1` one in ten. The decision is taken once per request, so a sampled-out request produces no partial export |

What each sink receives:

- **OpenTelemetry** — native OTLP spans on `<endpoint>/v1/traces`: a
  `routerly.request` root span with one `routerly.<phase>` child span per
  pipeline phase, and each trace entry as a span event. No extra configuration:
  the same endpoint already used for metrics.
- **Webhook** — one POST per completed request, `{ "source": "routerly", "type":
  "trace", "timestamp", "trace": { "id", "routerId", "entries" } }`, signed with
  the same `X-Routerly-Signature` HMAC as the metric payloads when a secret is set.

Traces always carry metadata: models, policies, guardrail outcomes, PII scan
results, tokens and timings. Prompts and answers are included only for routers
that opted in (**Trace content** on the router's General tab, or `routerly
router edit <router> --trace-content`).

---

## Export and import tab {#transfer-tab}

Moves the configuration of this instance to another one with a file: routing profiles, connections, models, routers,
spend groups and experiments. What the file holds, how secrets are protected and how the import decides are in
[Configuration export](../concepts/config-transfer.md).

The tab is shown to who has `config:export` or `config:import` (admin and operator). The read-only role does not see it.

### Export

1. Choose **What to export**. Only the parts your role can read are listed.
2. With `config:secrets` (admin) you can also turn on **Router and experiment tokens** and **Connection credentials**.
   Both are off by default; when one is on, type a passphrase of at least 12 characters twice. The passphrase is not
   stored: without it the secrets cannot be imported.
3. **Download the file** saves `routerly-config-<date>.json`.

### Import

**Import a file** opens its own page. It needs `config:import`.

1. Choose the file. If it contains secrets, type its passphrase or turn on **Import without the secrets**. Without
   `config:secrets` the secrets are always left out and the page says so.
2. **Preview** lists every element of the file by section as **To create**, **Different**, **Unchanged** or
   **Conflict**, with the fields that would change (before → after, limits included) or the reason it cannot be imported. Nothing is
   written yet.
3. On each **Different** element choose **Keep current** (the default) or **Replace**; with more than one you can set
   them all at once.
4. **Apply** imports. The outcome stays on the page: what was created or replaced, what was skipped, and, if a step
   failed, what was undone and what could not be, with the safety copies on the server.

If the configuration changed after the preview, the page asks you to compute it again and nothing is written.

---

## About tab

### Application

System information about the running instance:

| Field | Description |
|-------|-------------|
| **Version** | Routerly version string |
| **Channel** | Active update channel: `latest`, `current`, `next`, `develop`, or a pinned version tag. Editable — see [Update channel](#update-channel) below |
| **Uptime** | How long the service has been running since last start |
| **Node.js** | Node.js runtime version |
| **Platform** | OS and architecture |
| **Config directory** | Path to `~/.routerly/config/` (or `$ROUTERLY_HOME/config/`) |

### Update channel

The channel selector lets you choose which release stream Routerly follows when checking for updates. Each option shows the version the channel currently points to (for example `stable · 0.6.0`), and a note under the selector reminds you that `current` follows every new stable release while `stable` moves only when a release is promoted, so the two can differ:

| Channel | Description |
|---------|-------------|
| `latest` | Newest production-ready release |
| `current` | Newest production-ready release (same as `latest`) |
| `next` | Validated pre-release line, promoted from `develop` |
| `stable` | Release explicitly promoted to stable; moves only on promotion, so it can lag behind `current` |
| `develop` | Bleeding-edge, unreviewed release line |
| Custom version | Pin to a specific release tag (e.g. `v0.2.0`) |

:::warning Breaking change
`develop` is not an alias for `next`: it is its own channel, the bleeding-edge line. An instance that had `develop` persisted under the old meaning now tracks the bleeding-edge line instead of `next`.
:::

Changing the channel takes effect immediately — the running service is notified without a restart.

To enter a specific version tag, select **Custom…** in the dropdown. Type the tag (e.g. `v0.2.0`) and click **Apply**.

You can also change the channel from the CLI:

```bash
routerly update channel current
routerly update channel v0.2.0
```

### Software update

Shows the current update status for the active channel. The service checks for new releases automatically every 24 hours.

| Field | Description |
|-------|-------------|
| **Current version** | The version currently running |
| **Available version** | The latest version on the active channel, or "Up to date" if already current |
| **Last checked** | Timestamp of the most recent check against the GitHub Releases API |

If the configured channel is not a release channel (for example `custom` from a local build), the section says there is nothing to check and the Channel picker asks you to choose one. If GitHub cannot be reached, the request limit is reached or the channel has no release yet, the section explains it in your language and the button becomes **Retry**; the same reason appears under the Channel picker when the version list is empty.

When update checking is switched off on the instance (the service is not running in production, or `ROUTERLY_DISABLE_UPDATE_CHECK=true`), the Current version is still shown and the section says that the update check is disabled instead of "Up to date". If the check fails (network error, GitHub rate limit), the section shows the error instead of a result.

**Check for updates** forces an immediate check against the GitHub Releases API and refreshes the displayed result.

**Update to vX.Y.Z** — visible only when a newer version is available on the current channel and the service is not running inside Docker. Clicking it triggers an in-app update:

1. The service downloads and runs the installer for the new version in the background
2. The service restarts automatically
3. The dashboard reloads once the service is back online (polled every 3 seconds, up to 60 seconds)

:::note Docker deployments
In-app update is disabled when Routerly is running inside a Docker container. Pull the new image and recreate the container instead:
```bash
docker pull inebrio/routerly:latest
docker compose up -d
```
:::

### Admin update banner

When a newer version is available on the active channel, a yellow banner appears at the top of every page for admin users. The banner links to this page and can be dismissed for the current browser session by clicking **×**.

---

## Audit log

**Settings → Audit log**

The Audit log records every write operation performed on the Routerly instance: who did what, when, and whether it succeeded or was blocked.

### What is recorded

| Event | Trigger |
|-------|---------|
| `model:create/update/delete` | Model added, edited, or removed |
| `router:create/update/delete` | Router added, edited, or removed |
| `router:clone` | Router copied (`id` of the copy, `sourceId`) |
| `user:create/update/delete` | User added, edited, or removed |
| `role:create/update/delete` | Role added, edited, or removed |
| `token:create/delete` | API token issued or revoked |
| `settings:update` | Global settings changed |
| `forbidden` | Any action blocked by missing permission |

### Filters

- **Period** — date range picker with presets (today, last 7 days, this month, etc.)
- **User** — filter by email or user ID
- **Action** — filter by action substring (e.g. `model:create`)
- **Result** — toggle between All / Success / Forbidden / Error
- **Configuration changes only** — keeps the entries that carry what changed (`withChanges`): router, profile and settings writes

The **Details** column is a sentence, not data: for a configuration write it lists the fields that changed (*Changed: Timeout, Policies*) or says *Saved, nothing changed*; other entries list their plain facts. Click a row (or focus it and press Enter) to open the entry.

Results are paginated (50 entries per page), server-side.

### An entry on its own page

`/dashboard/settings/audit/:id` shows one entry: the action in words, the date, **who**, **when**, **from where** (Dashboard, API token with its id, or MCP), the **object** (a link to the router, profile or settings page when it exists and you may read it, otherwise its id), the **result** and the request. If the entry is an undo it links to the entry it undid; if it was undone it links to the undoing entries.

A configuration write shows **What changed** as a table with **Field / Before / After**, always visible, in the words of the product:

- field names as in the forms; a nested field shows only the parts that changed (*Policies › Health policy › Enabled*); a list shows its elements in order (the order is the weight);
- models, routers, profiles and notification channels by name; a model, profile or channel that no longer exists reads *id (removed)*;
- *Yes* / *No*, numbers with their unit (30 sec, 24 h), a value that was absent reads *Not set*, a value the log does not keep (secret settings) reads *Value not recorded*; never raw JSON;
- on a phone the table becomes one block per field.

An entry without changes says that the save changed nothing. An id that does not exist, or a router outside the ones you can see, shows *Entry not found*; a load error offers **Retry**.

Names are read only with the permission that allows it: models need `model:read`, routers `router:read`, profiles `profiles:read`, notification channels `notification:write`. Without it the page makes no request for that list and shows the ids; reading the entry itself needs only `audit:read`.

### Undo a change

A configuration change (router, router profiles, profile, settings) that nobody has undone yet shows **Undo change** under the title, a visible button, never in a menu. It goes back through the same route that made the change (`POST /api/audit/:id/revert`), with your own permissions, and records a new entry that links to this one.

- **Who sees the button.** You need every permission the original write asks for: `router:write` for a router or its profiles, `profiles:manage` for a profile, `settings:write` for the settings, plus `trace:capture` when trace content or its retention goes back, `optimizers:manage` for optimizers, the Compactor, rewrites and *Avoid cache rewrites*, `notification:write` for notification channels. The page reads the list from the entry itself (`revert.requires`), so it never offers an action that would be refused. Without one of them there is no button and a line names the missing permissions; the page sends no request that fails.
- **Confirmation.** The dialog lists the fields that go back to the previous value and those that stay as they are (values the log does not keep, or fields that cannot be undone). When the undo would turn a router's security off, the dialog says so and the button reads **Undo and turn security off**.
- **Outcomes.** Success: *Change undone* with a link to the new entry, and the page reloads, now showing *Undone by*. Conflict (the configuration changed after this entry, or the object was removed): nothing is written; the page explains it, shows **Field / Expected / Current** with the same words as *What changed* and links the object, so you can change it from its current state. An entry that cannot be undone, a refused permission or a configuration the route no longer accepts is told in words, with the service message as detail. The button is busy while the request runs.
- An entry already undone, or with nothing that can go back, shows no button; one whose fields cannot be undone at all says so.

The same undo is available as `routerly audit revert <id>` in the CLI and as the `revert_config_change` MCP tool.

### Retention

Entries older than 90 days are automatically pruned. Maximum 10,000 entries are kept at any time.

### Access control

Requires `audit:read` permission. Assign this permission to roles that should have read-only access to the audit trail (e.g. a dedicated "Auditor" role).
