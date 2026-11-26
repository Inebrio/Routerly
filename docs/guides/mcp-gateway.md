---
title: MCP Gateway, step by step
---

# MCP Gateway, step by step

You will connect the test server that ships with Routerly, offer its `echo` tool through a
gateway, and call it from an MCP client. About ten minutes. Concepts: [MCP Gateway](../concepts/mcp-gateway.md).

## 1. Start the test server

In the Routerly repository (needs Node):

```bash
node tools/mcp-echo-server/index.mjs --port 4790
```

It offers two read-only tools: `echo` (returns `text`) and `add` (sums `a` and `b`) at `http://localhost:4790/mcp`.

## 2. Connect it

**Dashboard**: MCP Gateway › Connected servers › **Add MCP server** › **Server di prova Routerly (echo)** from the catalog. The form is pre-filled: name `Server di prova Routerly (echo)`, identifier `echo`, URL `http://localhost:4790/mcp`. Save, then **Discover tools** and **Switch on the suggested tools** (`echo` as Read). Save again.

**CLI**:

```bash
routerly mcp-server add echo --from-catalog routerly-echo
routerly mcp-server discover echo
routerly mcp-server tool enable echo echo
```

## 3. Create a gateway and a secret

```bash
routerly mcp-gateway add demo --label "Demo"
routerly mcp-gateway expose demo echo/echo
routerly mcp-gateway secret add demo "My client"      # prints the value ONCE: copy it
```

In the dashboard: Gateways › **Add gateway**, tick `echo__echo` under *Exposed tools*, Save; then **Add secret** and copy the value.

## 4. Call it

```bash
curl -s http://localhost:3000/mcp/gateways/demo \
  -H "Authorization: Bearer $SECRET" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'

curl -s http://localhost:3000/mcp/gateways/demo \
  -H "Authorization: Bearer $SECRET" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"echo__echo","arguments":{"text":"ciao"}}}'
```

The answer to the second call contains `ciao`. For Cursor and similar clients, paste the configuration the gateway page shows (**Connect a client**):

```json
{ "mcpServers": { "routerly": { "url": "http://localhost:3000/mcp/gateways/demo", "headers": { "Authorization": "Bearer <your secret>" } } } }
```

## 5. See it, limit it, revoke it

- **Usage › Calls** (filter **MCP**): one row per call with gateway, tool, outcome, duration and the caller (the secret's name).
- A limit: `routerly mcp-gateway secret edit demo <secretId> --limit calls:period:hourly:5`; the 6th call in the hour is refused with `budget_exceeded`.
- Revoke: `routerly mcp-gateway secret revoke demo <secretId>`; the next request gets 401.

## Settings you can change, and what is fixed

Configurable: calls limit (period or rolling window) of each secret, timeout, response cap, tool Off/Read/Write, access mode, exposure, secret name, expiry and scope. Fixed: arguments at most 100 KB, at most 10 calls in flight per server, one session per call, redirects never followed.

## A server with sign-in (OAuth)

```bash
node tools/mcp-echo-server/index.mjs --oauth        # http://localhost:4791/mcp
```

**Dashboard**: **Add MCP server** › **Server di prova Routerly (OAuth)** › Save › **Authorize** › **Consenti** on the test provider's page. The state becomes **Connected**; then **Discover tools** as above.

**CLI**:

```bash
routerly mcp-server add signed --from-catalog routerly-echo-oauth
routerly mcp-server oauth connect signed        # open the printed address and approve
routerly mcp-server discover signed
```

Real services (Linear, Notion, Sentry, Atlassian, …) are added the same way with **Another server**, their MCP URL and **Use OAuth**. See [OAuth](../concepts/mcp-gateway.md#oauth).

## Other catalog entries

DeepWiki, Context7, Cloudflare Docs and Hugging Face are in the catalog (**Add MCP server**), each reached and tested before being listed. `routerly mcp-server catalog verify` repeats the check and lists the entries that no longer answer.
