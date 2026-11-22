---
title: MCP Gateway
sidebar_position: 10
---

# MCP Gateway

The MCP gateway lets a client use the tools of **other** MCP servers through Routerly's
single `/mcp` endpoint. The client keeps one connection and one token; Routerly adds
authentication, per-tool permission, limits and a call log, the same controls it applies
to model requests.

Not to be confused with the [MCP server](./mcp.md) (Routerly's own tools, for agents that
manage Routerly): the gateway forwards to *upstream* MCP servers you register.

## How it works

1. An administrator registers an **MCP server** (Streamable HTTP URL, optional headers for the upstream's own authentication).
2. **Discover** asks the upstream which tools it offers. Discovered tools stay **off**: nothing is offered until someone switches it on, as **Read** or **Write** (write = changes things elsewhere; its calls are also written to the audit log).
3. A client with an MCP token sees enabled tools as `<server-id>__<tool>` in `tools/list` and calls them with `tools/call`.

Per call Routerly checks, in order: the token (401), the `mcpgw:use` permission, that the
tool is enabled, the arguments against the upstream's input schema (and a size cap), the
server's **calls limit**, then forwards with the server's timeout and response-size cap.
A call that is refused is answered as a tool error and logged as `blocked`.

## Permissions

| Permission | Allows |
|---|---|
| `mcpgw:read` | See the servers and their tools |
| `mcpgw:manage` | Add, edit, remove servers; enable tools; discover |
| `mcpgw:use` | Call upstream tools (token owner's role, narrowed by the token's own permissions). Without it the gateway tools are not listed |

Admin and Operator hold all three; Viewer holds `mcpgw:read`.

## Limits

A server can have a **calls** limit (period or rolling window), with the same windows and
semantics as model limits (`Budgets & limits`). Successful calls count; when the limit is
reached further calls are refused with `budget_exceeded` and logged as `blocked`. Limits
are per server in this version, not per token.

## Log

Each call is one event with server, tool, outcome (`success`, `error`, `blocked`) and
duration, shown in the **Usage › Calls** list as its own row marked **MCP** with the tool name
(to list MCP calls only: `routerly report timeline --kind mcp` or `GET /api/timeline?kind=mcp`). The log
never contains arguments, results or upstream headers. MCP calls are not model calls: they
have no tokens and no cost, and do not enter Usage totals.

## Security

- Tools are off until enabled (deny by default).
- Upstream header values are stored encrypted and never returned by the API, CLI or dashboard.
- Routerly refuses upstreams that resolve to loopback, private, link-local or cloud-metadata addresses unless **Allow private network** is set on that server. Redirects are not followed.
- Only Streamable HTTP upstreams are supported. stdio upstreams are not: running local processes on behalf of a remote client is a risk this version does not take.
- Concurrency per server is capped (10 calls in flight).

## Surfaces

- Dashboard: [Settings › MCP servers](../dashboard/settings.md#mcp-servers-tab)
- CLI: [`routerly mcp-server`](../cli/commands.md#routerly-mcp-server)
- API: [MCP servers](../api/management.md#mcp-servers)
