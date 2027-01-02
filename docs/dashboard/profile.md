---
title: Profile
sidebar_position: 10
---

# Dashboard: Profile

The Profile page lets each logged-in user manage their own account settings, their personal notification inbox, and the access tokens that let an AI client act on their behalf. Access it by clicking your email address in the sidebar (bottom-left of the screen).

![My profile page showing Profile and Notifications tabs](../assets/screenshot-profile.png)

---

## Profile tab

### Changing your password

1. Enter your **Current password**
2. Enter your **New password** (minimum 8 characters)
3. Re-enter the new password in **Confirm new password**
4. Click **Change password**

Routerly hashes passwords with bcrypt. Your current session remains active after a password change.

### Two-factor authentication

Enable TOTP-based 2FA under the **Two-factor authentication** section.

![Two-factor authentication setup panel showing the scannable QR code](../assets/screenshot-profile-2fa.png)

When you click **Enable two-factor authentication**, the setup panel renders a scannable **QR code image** generated directly from the `otpauth://` URI. Open any TOTP authenticator app (Google Authenticator, Authy, 1Password, etc.) and scan the QR code. If your app does not support camera scanning, the underlying setup key (base32 secret) is still shown below the image so you can enter it manually.

Enter the 6-digit code from your authenticator app to confirm setup. Once enabled, you will be prompted for a TOTP code on every login.

To change authenticator app, disable two-factor authentication first (a current code is required), then enable it again.

### Account information

The profile card shows your **email address** and your **role**.

### Language

Pick the dashboard language in the sidebar selector or under Preferences. The choice is saved on your user and follows you across browsers. If saving fails, the previous language is restored and an error is shown. A missing translation shows the English text. The CLI and service stay English-only.

---

## Notifications tab {#notifications-tab}

The Notifications tab is your personal in-app notification inbox.

![Profile Notifications tab showing the in-app inbox](../assets/screenshot-profile-notifications.png)

It shows the notification events routed to you: those addressed to you by a `dashboard` channel's targets (or every event when no targeting is configured), minus what your permissions and router scope hide. Sign-in events need `audit:read`, model events `model:read`, router events `router:read`, service lifecycle events `settings:read`; an item about a router you cannot reach never appears. Items are listed newest-first.

### Filtering the inbox

The inbox supports several filters to help you find relevant notifications:

- **Severity** - `All`, `Info`, `Warning`, or `Critical`
- **Category** - `All categories`, `Routing`, `Provider`, `Budget`, `Config`, `Security`, `System`
- **Event** - pick a specific event from the list, for example `Budget exhausted (budget.exceeded)`
- **Date range** - pick a start and end date; date-only values span the full day

Filters work in combination: applying multiple filters shows only items matching all of them.

### Table and row selection

Each row shows the notification **title** with the raw event name underneath (`Provider call failed` / `provider.error`), severity color-coded, and the timestamp. Events emitted while serving the same request are folded into one row, badged with the event count (`3 events`). Click a row to open the **notification detail drawer** (see below).

Use the checkbox column to select multiple notifications. A **bulk action bar** appears when one or more items are selected, with options to:
- **Mark as read** - marks selected items as read
- **Mark as unread** - marks selected items as unread
- **Archive** - removes selected items from your inbox

### Notification detail drawer

Click on a notification row to open a detail drawer showing:
- The notification **title** and, under it, the **cause**: one line built from the details, ending with the provider's own message when there is one (`ollama/qwen2.5:3b on ollama - TTFT timeout after 3000ms`)
- **Event** name and **Category**
- **Severity** and **Timestamp** (ISO 8601 with full precision)
- **Details**, one row per key. Ids are links: `routerId` opens the router, `modelId` (also `primaryModelId` and `fallbackModelId`) opens the model, `traceId` opens the matching record in Usage
- **Events in this incident** - the full sequence in the order it happened, when the item folds more than one event
- **Status** - read or unread with a toggle button
- **Archive** button to remove this item from your inbox

Press **Esc** to close the drawer without saving changes.

The drawer's read/unread toggle is synced immediately to the server - you don't need to manually save.

### Unread badge

The notification bell icon next to your email address in the sidebar shows an unread count badge when new items arrive. Click the bell icon to open a quick-view popup showing the latest few notifications by title. Navigate to the **Notifications** tab here for the full inbox.

### Marking as read

Items are marked as read when you click them in the detail drawer. Use the bulk action bar to mark multiple items at once, or use the API endpoint `POST /api/notifications/inbox/read` with `{ "all": true }` to mark all as read programmatically. CLI: `routerly notification read`.

### Archiving notifications

Use the **Archive** button in the detail drawer or the bulk action bar **Archive** option (API: `POST /api/notifications/inbox/delete`, CLI: `routerly notification archive`). Archiving is **per-user only** - other users' copies of the same notification remain in their inboxes unless they also archive it. There is no global delete: an item archived by one user is never removed from anyone else's inbox.

---

## Access tokens tab {#tokens-tab}

The access tokens tab, at `/dashboard/profile/tokens`, is where you manage the
tokens that let an automation, the CLI or an [MCP](../concepts/mcp.md) client
act as you without your password, and see what an MCP client connected with
them would be able to do. Every user has this tab, with no extra permission
needed. (`/dashboard/profile/mcp` and `/dashboard/profile/api-tokens`, the
two tabs of earlier versions, redirect here.)

A token has a **use**: *Management API and CLI* (`sk-rt-api-…`) or *MCP*
(`sk-rt-mcp-…`). It is limited to the permissions you pick and never exceeds
yours, expires on the date you choose and can be revoked at any time. Every use
is recorded in the audit log under the token's name.

### Tokens

One table, one row per token: name with the visible prefix, **Use**, **Scope**
(`All your permissions`, for MCP `All your permissions, read tools only`, or the
number of permissions, with their names in the tooltip; a token that predates
the [write scope rule](../concepts/mcp.md#write-scope) also says it can create
router tokens), **Created**, **Last used** (`Never used`), **Expires** (`No expiry`).
A token expiring within 7 days shows an **Expires soon** badge and an expired
one **Expired**, and a notice above the table names them. The trash icon
revokes a token after a confirmation, immediately.

To create one:

1. Click **+ New token**, which opens `/dashboard/profile/tokens/new`
2. Choose the **Use**
3. Enter a **Name** (e.g. `nightly-ci`, `laptop`), unique among your tokens
4. Pick **Expires on**: mandatory for the management API (default 90 days, at
   most 365), optional for MCP
5. Pick the **Permissions**: grouped by area and named in words, only the ones
   you hold, with **Read only**, **All my permissions** and **Clear**. Mandatory
   for the management API; for MCP tick **Limit to some of my permissions** to
   let the token change something (include the write permissions), otherwise it
   only reads
6. Click **Create token**

The raw value appears once, on that page, with a **Copy** button. Copy it
before leaving: Routerly stores only its SHA-256 hash and cannot show it
again. Losing it means creating a new token. For a management API token the
page also shows the `routerly auth login --token` command.

For an MCP token, below the value the same page shows the configuration for
the client you pick, with the token already in it, so the wiring can be pasted
without a detour through the docs. **Done** goes back to the tab.

### Tools your tokens expose

A table of the tools your permissions open: **Name**, **Scope** (`read` or
`write`), **Description**, **Source module**, the **Permission** that gates it,
and **Available to** (*Every MCP token*, or *Only tokens with the permission in
their scope*). When you have MCP tokens, **Tools for** picks one and shows
exactly what that token can use; clearing it goes back to all the tools of your
role. A role without any of the tool permissions sees an empty state here.

### Connect an MCP client

Pick your client from the dropdown and the section shows where its
configuration lives and the exact snippet to put there. Nine clients are
covered: Claude Code, Claude Desktop, Codex, ChatGPT Desktop, OpenCode,
OpenClaw, Cursor, Cline, and Zed.

Under the client, **Connection** chooses how the client reaches Routerly:

- **Network (HTTP)**, the default: the client talks to this instance's `/mcp`
  endpoint (the **Public URL** of the settings, when set) with the token in an
  `Authorization: Bearer` header. Nothing of Routerly needs to be installed on
  the client's machine. Claude Desktop goes through the `mcp-remote` bridge,
  so it needs Node.js. Above the snippet a warning tells you when the address
  will not work for everyone: it only works on the machine running Routerly
  (localhost), only on your local network (set a Public URL or use a tunnel;
  claude.ai remote connectors cannot reach a local network address), or it is
  plain `http` on a public address, so the token travels in clear text. An
  `https` public address shows no warning. The warning links to
  **Settings > General** only if you can change the settings
  (`settings:write`); otherwise it asks you to contact an administrator.
- **Local (CLI)**: the client starts `routerly mcp serve`, which checks the
  token against this instance's data. It works only on the machine where
  Routerly runs. If the client cannot find `routerly` (Claude Desktop does not
  inherit your shell's `PATH`), put its absolute path in the snippet
  (`which routerly`, or `where routerly` on Windows).

Here the snippet carries the placeholder `<YOUR_MCP_TOKEN>`, since the tab
never holds a token after the one-time reveal. Replace it with one of yours,
or create a token and copy the snippet from the creation page, where the
value is already filled in. Each client's page under **Connect** shows the
same choice for its MCP snippet.

**Any other client** closes the section with the raw way in: JSON-RPC 2.0
over Streamable HTTP at the `/mcp` endpoint shown, authenticated with
`Authorization: Bearer <your MCP token>`.

For the same configurations outside the dashboard, see
[Guides: Connect an MCP client](../guides/mcp-clients.md).

---

## Navigation

Access the Profile page from the sidebar: click your email address (bottom-left of the sidebar, above Settings).
