---
title: MCP Gateway
sidebar_position: 6
---

# Dashboard: MCP Gateway

Route: `/dashboard/mcp` (sidebar entry **MCP Gateway**, after Routers). Visible only with `mcpgw:read`; without it the entry is absent and the routes redirect to the overview. Concept: [MCP Gateway](../concepts/mcp-gateway.md). Twins: Profiles (two tabs, list, own pages), Providers (the catalog picker) and the personal token pages (secret creation).

Creating, editing, turning on/off, deleting, revoking, discovering and testing need `mcpgw:manage`. Without it the buttons are not offered, forms are locked with the reason, and no request fails. The permissions are on the Roles page.

## Gateways tab

Table: name and identifier, endpoint, **access** (*With secrets* or *Open*: the open badge is a text with a warning icon, not only a colour), state, how many tools and servers it exposes, how many secrets. Visible **Edit**, **Turn on/off**, **Delete** buttons (**View** only without `mcpgw:manage`); the row opens the gateway.

## Gateway page (`/dashboard/mcp/gateways/<id>`)

| Section | Content |
|---|---|
| General | Name, identifier (fixed), on/off |
| Access | **With secrets** / **Open**. Choosing Open asks for a confirmation; while open a warning stays on the page |
| Exposed tools | Per server, a checkbox for each tool switched on at the server. Tools off at the server are shown disabled with the reason; tools the server no longer offers are marked |
| Secrets | Name, first characters, created, expiry (with days left), last use, scope and limit, **Revoke** (confirmation). **Add secret** opens `/dashboard/mcp/gateways/<id>/secrets/new` |
| Connect a client | Endpoint, client configuration (JSON with a placeholder), `curl` test |

The secret creation page shows the value **once**, with the wiring for the client. A lost secret is replaced, never recovered.

## Connected servers tab

Table: name and identifier (with *From the catalog: …*), **Address** (the URL, or the badge **Local** with the command; text badges **Command missing** and **Exposes Routerly data**), state, tools on, security profile, calls limit. **Add MCP server** opens the **catalog** (verified entries as tiles with *Verified on <date>*, plus *Another server*); picking one pre-fills name, an identifier (a suffix is proposed when taken), URL, the headers to fill with how to get each value, and the suggested limit. The same entry can be added several times.

Next to *Another server*, **Local command (stdio)** starts a [local server](../concepts/mcp-gateway.md#transports). It is off, with the reason and a link to the guide, when the command file is empty or on Windows; without `mcpgw:manage` it is not offered.

## Server page (`/dashboard/mcp/servers/<id>`)

Sections always visible: **General**, **Headers** (values write-only, shown as *Stored*), **Limits and timing** (calls limit editor, timeout, response cap), **Fixed values** (read-only: arguments 100 KB, 10 concurrent calls, one session per call, redirects never followed, network), **Security** (profile; policies that do and do not apply to MCP), **Tools** (Off / Read / Write per tool, profile per tool, **Test connection**, **Discover tools**, **Switch on the suggested tools** for catalog servers). Without `profiles:read` the profile is shown read-only with the reason.

A **local** server has, in General, a warning that it runs on the Routerly machine, the command selector and the command line (read-only); **Environment variables** instead of Headers (one write-only field per allowed name); and its own fixed values (arguments, concurrent calls, 20 processes, one process per call, no shell, environment). Redirects and network never appear. If the command disappears from the file the page says calls are blocked, and other changes can still be saved.

## Usage

MCP calls are rows of the Calls list marked **MCP** with the gateway, the tool and the caller (secret name, *Personal token*, or **Anonymous**), and the outcome of the security checks. Filter **MCP** in the Caller filter.
