---
title: MCP gateway
sidebar_position: 10
---

# MCP gateway

The MCP gateway lets MCP clients use the tools of **other** MCP servers through a named
Routerly endpoint. Routerly adds authentication, per-tool switches, limits per client
secret and a call log.

## Four things, kept apart

| | What it is | Who it is for |
|---|---|---|
| **Routerly's MCP server** (`/mcp`) | Routerly's *own* tools, for agents that manage Routerly. Personal tokens, with the permissions of the owner's role. See [MCP server](./mcp.md) | Agents managing Routerly |
| **Connected MCP server** | An external MCP server Routerly reaches: URL, encrypted headers, timeout, response cap, tools switched on one by one (Read or Write). No limits and no security profile of its own | The administrator configures it |
| **Gateway** | A named endpoint `POST /mcp/gateways/<id>` offering some tools of the connected servers | MCP clients |
| **Roles and permissions** (`mcpgw:read`, `mcpgw:manage`, `mcpgw:use`) | What a dashboard user may do in this area | Users of the dashboard and the CLI |

The last one is a **separate level**. Roles decide who can *configure*; the **access mode** of
a gateway decides who can *call* it. Tools of connected servers are never offered on `/mcp`.

## How a call goes

1. An administrator connects an **MCP server**: a Streamable HTTP address with optional headers, or a [local command](#transports) with arguments and environment variables. The catalog has known HTTP servers to start from.
2. **Discover** lists the tools it offers. They stay **off**: nothing is offered until someone switches a tool on, as **Read** or **Write** (write = changes things elsewhere; its calls are also written to the audit log).
3. A **gateway** has **member servers** (a new server joins no gateway by itself) and exposes some of the tools of its members. Removing a server from a gateway does not touch the server or other gateways; deleting the server removes it from every gateway; adding it back starts with every tool off. Clients see them as `<server-id>__<tool>`.
4. A client calls the gateway's endpoint with a credential (see below). For each `tools/call` Routerly checks, in order: the credential; that the tool is exposed, on, and in the secret's scope; the arguments against the tool's schema (and a 100 KB cap); the calls limit of the secret; then forwards with the server's timeout; then checks the result against the response cap.

A refused call is answered as a tool error and logged as `blocked`.

## OAuth sign-in {#oauth}

A connected server that asks for a sign-in instead of a key (MCP authorization, OAuth 2.1) is set to **Use OAuth**; off by default. Routerly discovers the authorization server (RFC 9728, RFC 8414), registers itself (RFC 7591) or uses the client you enter, and signs in with PKCE. Servers without dynamic registration need a client created at the provider, with the redirect URI the server page shows. Set the **public URL** of Routerly first: the provider sends the browser back there.

- **Whose account**: the one of whoever authorized. Every client of every gateway acts on that server with it. There is no per-user token.
- **Tokens** are stored encrypted in `config/mcp-oauth.json` (owner read/write only), never returned, logged or shown to clients. Gateway clients only ever hold their gateway secret.
- **Refresh** happens before expiry (10% of the token's lifetime, between 5 and 60 seconds), once for all concurrent calls. A `401` from the server triggers one refresh and one retry.
- **Needs authorization again**: the provider refused the refresh. Calls are `blocked` until someone authorizes again.
- **Forgetting**: Disconnect, turning OAuth off, deleting the server, or changing its URL or client ID removes the tokens and asks the provider to revoke them. The local removal does not depend on the provider's answer. The CLI and the dashboard say when a save left the server without authorization; a consent still open at that point ends with «removed or changed».
- **Addresses**: the authorization endpoints come from the server's metadata and, like the server URL, are not filtered. Connect only servers you trust.

## Transports

A connected server is either HTTP or local (stdio). The transport is chosen at creation and never changes. Tools, gateways, secrets, call log and audit work the same for both. Any MCP server can be connected.

| | HTTP (Streamable HTTP) | Local (stdio) |
|---|---|---|
| What you give | URL, headers | Command, arguments, environment variables |
| Where it runs | Wherever the URL points | On the Routerly machine, started by Routerly |
| Per call | One session | One process, closed with its child processes |

A local server is written as in any MCP client, for example command `npx` with arguments `-y` and `@modelcontextprotocol/server-everything`. Whoever holds `mcpgw:manage` chooses what runs.

> **Risk.** The process runs with the **same user as the service**: it can read and change whatever that user can, including the Routerly configuration. Give `mcpgw:manage` only to people you would let run a program on that machine. The boundary is your deployment: in Docker the process runs inside the service container.

**How it runs.** No shell: each argument is passed as written (one field each in the dashboard, one `--arg` each in the CLI; spaces, empty strings and line breaks are kept). The process gets `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM`, `USER` of the service plus its own variables, never the rest of the service's environment (a proxy, for example, must be set as a variable of the server). The folder of the Node.js that runs Routerly is put first in `PATH`, so `node`, `npm` and `npx` work even when the service manager does not list it; a `PATH` variable of the server replaces the whole value. The command runs in a private `data/mcp-stdio/<server-id>` folder (0700). On timeout and at the end of the call the whole process group gets SIGTERM, then SIGKILL after 2 seconds. A process that deliberately calls `setsid()` leaves the group and is not reached.

**Secrets.** Variable values are stored encrypted and never returned. Arguments are **not** secret: they are shown to whoever holds `mcpgw:read`.

**Windows**: local servers are not available (no POSIX process groups). The error output of a process (last 1 KB, with the variable values masked) appears only in the answer of **Test connection** and **Discover**, never in logs or audit.

## Access modes of a gateway

- **With secrets** (the default). Each client gets its own **secret** (`sk-rt-mcpgw-…`), with a name, an optional expiry, an optional scope (some servers/tools only) and an optional calls limit. A secret is **shown once**, stored only as a hash, and revoked on its own: the request after the revocation gets 401 (nothing is cached). `lastUsedAt` is updated at most once a minute. A personal MCP token of a user whose role (narrowed by the token) holds `mcpgw:use` also works, and the call is recorded with the user.
- **Open**. No credential: anyone who reaches the endpoint calls the exposed tools. It is **never a default**: the dashboard asks for a confirmation, the API needs `confirmOpen: true`, the page keeps a fixed warning, and the call log marks every call as **anonymous**.

An unknown or disabled gateway answers the same `404`; every wrong credential answers the same `401`.

## Permissions

| Permission | Allows |
|---|---|
| `mcpgw:read` | See the section: servers, gateways, secrets (never their values), catalog |
| `mcpgw:manage` | Create, edit, remove servers and gateways; discover and test; switch tools; secrets and their limits; catalog check |
| `mcpgw:use` | Call a gateway with a **personal token**. Not needed with a gateway secret |

With an API or MCP token, creating or editing a gateway secret also needs `mcpgw:use`, and open access is switched on from a signed-in session only.

Admin and Operator hold all three; Viewer holds `mcpgw:read`. The permissions appear on the Roles page and can be given to custom roles. Without `mcpgw:read` the menu entry and the routes are gone. Every change is in the [audit log](../dashboard/settings.md) with the user and the detail (`mcp-server:*`, `mcp-gateway:*`, `mcp-catalog:verify`); secrets appear by name and id, never by value.

## What is configurable and what is fixed

| Configurable (dashboard, CLI, API) | Fixed |
|---|---|
| Calls limit of a secret, per period or rolling window | Arguments: at most 100 KB, checked against the tool's schema |
| Timeout per call, response cap per server | At most 10 calls in flight per server |
| Tool Off / Read / Write | One short session per call |
| Access mode, exposure, secrets (name, expiry, scope, limit) | Redirects are never followed |
| | Every address allowed: LAN, localhost, link-local |

Limits belong to gateway secrets only; an MCP server has none. A personal token and an open gateway have no MCP limit. The windows are the ones of model limits (calendar period or rolling).

- **What counts**: every call that reached the upstream server, whether it succeeded or failed there. Calls Routerly refused before sending them (`blocked`) do not count, so a client that keeps retrying does not push its own window forward.
- **Concurrency**: calls in flight are counted too, so a burst cannot pass a limit. This holds within one service process; after a restart the count restarts from the activity log.
- **When a limit is reached** the tool call returns an MCP error (`isError`) starting with `budget_exceeded:` that names the limit, its window and, when known, `resets <ISO date>`. It is logged as `blocked`.
- **Consumption** of each secret limit is visible in the API (`secrets[].usage`), in `routerly mcp-gateway secret list` and in the secrets table of the gateway.

## Network exposure (read this)

Connections to servers on your **LAN and localhost are always allowed**. The consequence: whoever holds `mcpgw:manage` can make Routerly reach any service on those networks (databases, panels, internal APIs without authentication), and with an **open** gateway anyone who reaches the endpoint calls the tools of such servers. Mitigations: tools are off by default; the URL is fixed by the administrator and never chosen by the client; redirects are never followed; headers of the client are never forwarded; the audit log records who created or changed a server and its URL; open access needs a confirmation and is marked anonymous in the log; the concurrency cap applies to every gateway.

**Link-local and cloud-metadata addresses** (169.254.0.0/16 incl. 169.254.169.254, fe80::/10) are allowed too, by decision of the owner (25/11): no address is refused. On a cloud host this means that whoever holds `mcpgw:manage` can point a server at the metadata service of the instance (credentials of the instance role). Keep `mcpgw:manage` to trusted roles. Only `http` and `https` URLs are accepted (`400 validation_failed` otherwise).

The full review is in `docs/analysis/ROUT-588-security-review.md` in the repository.

## Log

Each call is one event with gateway, server, tool, outcome (`success`, `error`, `blocked`), duration and the caller: the secret's **name**, the user, or **Anonymous**. It shows in the **Usage › Calls** list as its own row marked **MCP** (filter **MCP**; or `routerly report timeline --kind mcp`, `GET /api/timeline?kind=mcp`). The log never contains arguments, results, headers or secret values. MCP calls are not model calls: no tokens, no cost, not in Usage totals.

## Surfaces

- Dashboard: [MCP gateway](../dashboard/mcp-gateway.md)
- CLI: [`routerly mcp-server`, `routerly mcp-gateway`](../cli/commands.md#routerly-mcp-server)
- API: [MCP gateway](../api/management.md#mcp-servers)
- Step by step: [guide](../guides/mcp-gateway.md) (also [in Italian](../guides/mcp-gateway.it.md))
