---
title: MCP gateway
sidebar_position: 6
---

# Dashboard: MCP gateway

Route: `/dashboard/mcp` (sidebar entry **MCP gateway**, after Routers). Visible only with `mcpgw:read`; without it the entry is absent and the routes redirect to the overview. Concept: [MCP gateway](../concepts/mcp-gateway.md). Twins: Profiles (two tabs, list, own pages), Providers (the catalog picker) and the personal token pages (secret creation).

Creating, editing, turning on/off, deleting, revoking, discovering and testing need `mcpgw:manage`. Without it the buttons are not offered, forms are locked with the reason, and no request fails. The permissions are on the Roles page.

## Server tab

Both lists filter by name, sort by name and page, like the Provider lists. Table: name and identifier, endpoint, **access** (*With secrets* or *Open*: the open badge is a text with a warning icon, not only a colour), state, how many tools and servers it exposes, how many secrets. Visible **Edit**, **Turn on/off**, **Delete** buttons (**View** only without `mcpgw:manage`); the row opens the gateway.

## Gateway page (`/dashboard/mcp/gateways/<id>`)

| Section | Content |
|---|---|
| General | Name, identifier (fixed), on/off |
| Access | **With secrets** / **Open**. Choosing Open asks for a confirmation; while open a warning stays on the page |
| Services | Only the services added to this gateway are listed. **Add service** picks one of the registered services not yet in it; **Remove** (with a confirmation) takes one out together with its exposed tools. Both are saved with the gateway; a new gateway starts with none. Without `mcpgw:manage` the buttons are hidden |
| Exposed tools | Per service, a checkbox for each tool switched on at the server. Tools off at the server are shown disabled with the reason; tools the server no longer offers are marked |
| Secrets | Name with its first characters, created, expiry (with days left), last use, scope, **Limits (used)** (each limit with its consumption, *Limit reached* and when it resets), **Edit** and **Revoke** (confirmation). **Add secret** opens `/dashboard/mcp/gateways/<id>/secrets/new`; **Edit** (or the name) opens `/dashboard/mcp/gateways/<id>/secrets/<secretId>` to change name, expiry, scope and limits, never the value. Both need `mcpgw:manage` |
| Connect a client | Endpoint, client configuration (JSON with a placeholder), `curl` test |

The secret creation page shows the value **once**, with the wiring for the client. A lost secret is replaced, never recovered.

## MCP services tab

Table: name and identifier (with *From the catalog: …*), Address (URL, or command line), state, tools on. **Add MCP server** opens the **catalog** (verified entries as tiles with *Verified on `<date>`*, plus *Another server*); picking one pre-fills name, an identifier (a suffix is proposed when taken), URL, the headers to fill with how to get each value. The same entry can be added several times.

## Server page (`/dashboard/mcp/servers/<id>`)

Sections: **General** (timeout and response cap under **Advanced settings**, closed), **Headers** (values write-only, shown as *Stored*), **OAuth sign-in** (**Use OAuth**; state *Not connected* / *Connected* / *Needs authorization again*, who authorized it, **Authorize** and **Disconnect**; client ID, secret, scopes and redirect URI under **Advanced settings**; save the server before authorizing — see [OAuth](../concepts/mcp-gateway.md#oauth)), **Tools** (Off / Read / Write per tool, **Test connection**, **Discover tools**, **Switch on the suggested tools** for catalog servers). A server has no limits and no security profile: limits belong to gateway secrets.

A **local** server (tile **Local command (stdio)** next to *Another server*) has, in General, a warning that it runs on the Routerly machine, **Command** and **Arguments** (one field per argument, **Add argument**; each is saved exactly as written, spaces and line breaks included); **Environment variables** instead of Headers (name and write-only value). In the list the **Address** column shows its command line with the badge **Local**.

## Usage

MCP calls are rows of the Calls list marked **MCP** with the gateway, the tool and the caller (secret name, *Personal token*, or **Anonymous**). Filter **MCP** in the Caller filter. With that filter the page shows only the Calls list and a note: summary cards, savings chart and model ranking describe model calls, so they are hidden.
