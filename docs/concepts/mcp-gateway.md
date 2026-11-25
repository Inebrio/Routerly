---
title: MCP Gateway
sidebar_position: 10
---

# MCP Gateway

The MCP gateway lets MCP clients use the tools of **other** MCP servers through a named
Routerly endpoint. Routerly adds authentication, per-tool switches, limits, security
profiles and a call log, the same kind of control it applies to model requests.

## Four things, kept apart

| | What it is | Who it is for |
|---|---|---|
| **Routerly's MCP server** (`/mcp`) | Routerly's *own* tools, for agents that manage Routerly. Personal tokens, with the permissions of the owner's role. See [MCP Server](./mcp.md) | Agents managing Routerly |
| **Connected MCP server** | An MCP server Routerly reaches over [HTTP or as a local process](#transports): URL and encrypted headers, or an allowed command and encrypted environment; timeout, calls limit, response cap, tools switched on one by one (Read or Write), a security profile | The administrator configures it |
| **Gateway** | A named endpoint `POST /mcp/gateways/<id>` offering some tools of the connected servers | MCP clients |
| **Roles and permissions** (`mcpgw:read`, `mcpgw:manage`, `mcpgw:use`) | What a dashboard user may do in this area | Users of the dashboard and the CLI |

The last one is a **separate level**. Roles decide who can *configure*; the **access mode** of
a gateway decides who can *call* it. Tools of connected servers are never offered on `/mcp`.

## How a call goes

1. An administrator connects an **MCP server**: a Streamable HTTP address with optional headers, or a [local command](#transports). The catalog has known HTTP servers to start from.
2. **Discover** lists the tools it offers. They stay **off**: nothing is offered until someone switches a tool on, as **Read** or **Write** (write = changes things elsewhere; its calls are also written to the audit log).
3. A **gateway** exposes some of those tools. Clients see them as `<server-id>__<tool>`.
4. A client calls the gateway's endpoint with a credential (see below). For each `tools/call` Routerly checks, in order: the credential; that the tool is exposed, on, and in the secret's scope; the arguments against the tool's schema (and a 100 KB cap); the calls limits of the server and of the secret; the security profile on the arguments; then forwards with the server's timeout; then checks the result against the response cap and the security profile.

A refused call is answered as a tool error and logged as `blocked`.

## Transports

The transport of a connected server is chosen at creation and never changes. Tools, gateways, secrets, limits, security profiles, call log and audit work the same for both.

| | HTTP (Streamable HTTP) | Local (stdio) |
|---|---|---|
| What you give | URL, headers | An allowed command, environment variables |
| Where it runs | Wherever the URL points | On the Routerly machine, started by Routerly |
| Per call | One session | One process, closed with its child processes |

**Who decides what can run.** Only the file `config/mcp-stdio-commands.json` in the Routerly home, written by whoever administers the machine. No API, dashboard or CLI command can add or change an entry: `mcpgw:manage` only picks among them. The file starts empty, so local servers are unavailable until someone fills it.

```json
[
  { "id": "git", "label": "Git", "command": "npx", "args": ["--no-install", "my-mcp-git"], "cwd": "/srv/mcp-git", "env": ["GITHUB_TOKEN"] }
]
```

`env` lists the variable **names** a server may set; values are stored encrypted and never returned. `PATH`, `HOME`, `NODE_OPTIONS`, `NODE_PATH`, `LD_*`, `DYLD_*`, `NPM_CONFIG_*`, `PYTHON*`, `PERL5*`, `RUBYOPT`, `BASH_ENV`, `ENV` and `SHELL` are refused even when listed. The file is read at every call; a removed command blocks the calls of its servers. A malformed file counts as empty. Keep it `chmod 600`.

**Isolation.** No shell: arguments are passed as written. The process gets only `HOME`, `LOGNAME`, `PATH`, `SHELL`, `TERM`, `USER` of the service plus the allowed variables, never the service's own environment. Without `cwd` it runs in a private `data/mcp-stdio/<server-id>` folder (0700). On timeout and at the end of the call the whole process group gets SIGTERM, then SIGKILL after 2 seconds. A process that deliberately calls `setsid()` leaves the group and is not reached.

**Residual risk.** The process runs with the **same user as the service**: it can read and change whatever that user can, including the Routerly configuration. Routerly warns when an argument or the `cwd` names a path that reaches its home (`exposes_routerly_home`); the check reads what is written in the command, it is not a sandbox. The boundary is your deployment: in Docker the process runs inside the service container. On native Linux you can wrap a command, for example:

```json
{ "id": "files", "label": "Files", "command": "bwrap", "args": ["--die-with-parent", "--ro-bind", "/", "/", "--tmpfs", "/home/routerly", "--", "my-mcp-files", "/srv/data"] }
```

Do not use `docker run` as a command: access to the Docker socket is root on the host. With `npx`, prefer `--no-install` on a package you installed yourself: `npx -y` downloads and runs whatever the registry serves that day.

**Limits.** 10 calls in flight per server, 20 local processes overall; a call beyond either is refused and logged as `blocked`. **Windows**: local servers are not available (no POSIX process groups). The error output of a process (last 1 KB, with the variable values masked) appears only in the answer of **Test connection** and **Discover**, never in logs or audit.

## Access modes of a gateway

- **With secrets** (the default). Each client gets its own **secret** (`sk-rt-mcpgw-…`), with a name, an optional expiry, an optional scope (some servers/tools only) and an optional calls limit. A secret is **shown once**, stored only as a hash, and revoked on its own: the request after the revocation gets 401 (nothing is cached). `lastUsedAt` is updated at most once a minute. A personal MCP token of a user whose role (narrowed by the token) holds `mcpgw:use` also works, and the call is recorded with the user.
- **Open**. No credential: anyone who reaches the endpoint calls the exposed tools. It is **never a default**: the dashboard asks for a confirmation, the API needs `confirmOpen: true`, the page keeps a fixed warning, and the call log marks every call as **anonymous**.

An unknown or disabled gateway answers the same `404`; every wrong credential answers the same `401`.

## Permissions

| Permission | Allows |
|---|---|
| `mcpgw:read` | See the section: servers, gateways, secrets (never their values), catalog |
| `mcpgw:manage` | Create, edit, remove servers and gateways; discover and test; switch tools; limits; security profiles; secrets; catalog check |
| `mcpgw:use` | Call a gateway with a **personal token**. Not needed with a gateway secret |

Admin and Operator hold all three; Viewer holds `mcpgw:read`. The permissions appear on the Roles page and can be given to custom roles. Without `mcpgw:read` the menu entry and the routes are gone. Every change is in the [audit log](../dashboard/settings.md) with the user and the detail (`mcp-server:*`, `mcp-gateway:*`, `mcp-catalog:verify`); secrets appear by name and id, never by value.

## What is configurable and what is fixed

| Configurable (dashboard, CLI, API) | Fixed |
|---|---|
| Calls limit, per period or rolling window, on a server and on a secret | Arguments: at most 100 KB, checked against the tool's schema |
| Local server: which allowed command, its variables | Local server: one process per call, no shell, at most 20 processes overall |
| Timeout per call, response cap per server | At most 10 calls in flight per server |
| Tool Off / Read / Write | One short session per call |
| Security profile on the server, replaced per tool | Redirects are never followed |
| Access mode, exposure, secrets (name, expiry, scope, limit) | Every address allowed: LAN, localhost, link-local |

Both limits (server and secret) apply and the tighter wins. Successful calls count; when a limit is
reached the call is refused with `budget_exceeded` and logged as `blocked`. A burst can overshoot by the calls in flight (known, see QUALITY-DEBT).

## Security profiles on MCP

A [security profile](./security.md) (Profiles › Security) can be bound to a server and replaced per tool. It checks the **arguments** before they leave and the **text of the result** before it returns. Routerly reuses the existing policies and creates none:

| Policy | On MCP |
|---|---|
| Injection detection | Applies, on the arguments |
| Regex rules | Apply: target request = arguments, response = result, both = both; `block` and `log` as for models |
| Injection detection on the result | **Does not apply**: owner's decision (25/11), only the arguments are checked |
| PII policies (redact, reversible) | **Do not apply**: owner's decision (25/11), arguments and results pass in clear |
| Semantic, topic, moderation | **Do not apply**: they need a judge or embedding model charged to a router, and an MCP call has none |
| Inject | **Does not apply**: there is no system prompt |

A profile that was deleted while bound blocks the calls (prudent) and the page says so. The outcome of the checks is in the call log (`passed`, `blocked`), never the text.

## Network exposure (read this)

Connections to servers on your **LAN and localhost are always allowed**. The consequence: whoever holds `mcpgw:manage` can make Routerly reach any service on those networks (databases, panels, internal APIs without authentication), and with an **open** gateway anyone who reaches the endpoint calls the tools of such servers. Mitigations: tools are off by default; the URL is fixed by the administrator and never chosen by the client; redirects are never followed; headers of the client are never forwarded; the audit log records who created or changed a server and its URL; open access needs a confirmation and is marked anonymous in the log; limits and concurrency apply to every gateway.

**Link-local and cloud-metadata addresses** (169.254.0.0/16 incl. 169.254.169.254, fe80::/10) are allowed too, by decision of the owner (25/11): no address is refused. On a cloud host this means that whoever holds `mcpgw:manage` can point a server at the metadata service of the instance (credentials of the instance role). Keep `mcpgw:manage` to trusted roles. Only `http` and `https` URLs are accepted (`400 validation_failed` otherwise).

The full review is in `docs/analysis/ROUT-588-security-review.md` in the repository.

## Log

Each call is one event with gateway, server, tool, outcome (`success`, `error`, `blocked`), duration and the caller: the secret's **name**, the user, or **Anonymous**. It shows in the **Usage › Calls** list as its own row marked **MCP** (filter **MCP**; or `routerly report timeline --kind mcp`, `GET /api/timeline?kind=mcp`). The log never contains arguments, results, headers or secret values. MCP calls are not model calls: no tokens, no cost, not in Usage totals.

## Surfaces

- Dashboard: [MCP Gateway](../dashboard/mcp-gateway.md)
- CLI: [`routerly mcp-server`, `routerly mcp-gateway`](../cli/commands.md#routerly-mcp-server)
- API: [MCP gateway](../api/management.md#mcp-servers)
- Step by step: [guide](../guides/mcp-gateway.md) (also [in Italian](../guides/mcp-gateway.it.md))
