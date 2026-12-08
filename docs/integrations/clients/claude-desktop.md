---
title: Claude Desktop
sidebar_label: Claude Desktop
---

# Claude Desktop

[Claude Desktop](https://claude.ai/download) is Anthropic's desktop app. It
connects to Routerly in two independent ways:

- **Cowork third-party inference (LLM mode):** Claude Cowork sends its
  conversations to Routerly as an Anthropic gateway, so local and remote
  models are served by your routers.
- **MCP:** the app loads Routerly as an MCP server, which gives Claude your
  gateway's tools: routers, models, usage, routing.

**Support state:** `documented`. Configured by hand.
**MCP config file:** `~/Library/Application Support/Claude/claude_desktop_config.json`
(macOS), `%APPDATA%\Claude\claude_desktop_config.json` (Windows)
**Connect modes:** LLM, MCP

---

## Cowork through Routerly (LLM mode)

```bash
routerly clients configure claude-desktop --router my-api
```

The command mints a router token and prints the steps below; it writes
nothing. The same steps are shown in the dashboard under **Connect → Claude
Desktop**.

1. In Claude Desktop open **Developer → Configure third-party inference** and
   choose **Gateway** as the inference provider.
2. **Gateway base URL:** the Routerly root, for example
   `https://routerly.example.com`, **without** `/v1`. The app appends
   `/v1/models` and `/v1/messages` itself.
3. **Gateway API key:** the router token (`sk-rt-…`). It is sent as
   `x-api-key` (or `Authorization: Bearer`), both of which Routerly accepts.
4. Make the router serve the model picked in the app: enable the
   `model-preference` routing policy with `required` (see below).
5. Apply, restart the app and pick a model in the picker.

What Routerly provides for this client:

- `GET /v1/models` answers in Anthropic shape (`type`, `display_name`,
  `created_at`, `has_more`, `first_id`, `last_id`) when the request carries
  the `anthropic-version` header, which every Anthropic client sends. Other
  clients get the unchanged OpenAI-style list. Unknown models answer a
  `not_found_error` in the same shape.
- Model ids are the registered ids, including the provider prefix
  (`ollama/llama3`, `anthropic/claude-sonnet-4`) and the `routerly/ada`
  auto-routing entry. The id picked in the app is the id sent in
  `POST /v1/messages`.
- **The model picked in the app.** The picker lists every model of the router. By default
  a router treats the requested model only as a preference of its routing
  policies, so on a router with several models another model can answer.
  Require it with the [`model-preference`](../../concepts/routing.md#model-preference)
  policy: dashboard routing policies editor (router or routing profile) ›
  model preference › *When the client picks a model*, or
  `routerly router routing policy enable my-api model-preference --config '{"required":true}'`.
  The router then serves exactly the model picked, so Usage shows the same
  provider and model, and a model that is not on the router (or whose provider is
  unavailable) is an error returned to the app: `404 not_found_error` for an
  unknown id, the provider's own error otherwise, with no silent substitution.
  Pick `routerly/ada` to let the router choose. Use a router (or a routing
  profile) dedicated to Cowork: other clients of the same router also get this
  behavior.
- Streaming and tool calling go through `POST /v1/messages`, translated for
  non-Anthropic providers.

**Credentials:** the router token lives in the app's settings. Revoke or
rotate it from **Profile → Access tokens** or the router's token list; a
revoked token makes the app show an authentication error (HTTP 401).

**Restore:** switch the inference provider back to Anthropic in the same
screen. Nothing is written on the Routerly side.

**Verification status:** the gateway side is covered by automated tests. The
end-to-end run inside Claude Desktop (picker, streaming, tool loop with a
file read and write, local and remote model) needs the desktop app and has
not been run by the integration tests: note the client version when you try
it and report problems.

## Print the MCP steps

The MCP block below is shown in the dashboard under **Connect → Claude
Desktop**.

## Create an MCP token

MCP tokens are personal, not per router:

```bash
routerly token create claude-desktop --for mcp
```

The token (`sk-rt-mcp-…`) is shown once. You can also create it from
**Profile → Access tokens** in the dashboard.

## Configure

Open the config file from the app (**Settings → Developer → Edit Config**)
and add the `routerly` entry. The app speaks only stdio, so a remote URL
needs a bridge: the recommended entry spawns `mcp-remote` (Node.js required)
against the `/mcp` endpoint, with the token in the environment:

```json
{
  "mcpServers": {
    "routerly": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "http://localhost:3000/mcp", "--header", "Authorization:${ROUTERLY_MCP_AUTH}"],
      "env": {
        "ROUTERLY_MCP_AUTH": "Bearer sk-rt-mcp-YOUR_TOKEN"
      }
    }
  }
}
```

On the Routerly machine, the stdio entry works instead — the app spawns
`routerly mcp serve`, which reads the token from `ROUTERLY_MCP_TOKEN`, so no
CLI login is needed:

```json
{
  "mcpServers": {
    "routerly": {
      "command": "routerly",
      "args": ["mcp", "serve"],
      "env": {
        "ROUTERLY_MCP_TOKEN": "sk-rt-mcp-YOUR_TOKEN"
      }
    }
  }
}
```

If the app cannot find the command, use its absolute path (`which npx` /
`which routerly`; `where npx.cmd` / `where routerly` on Windows).
`routerly mcp connect claude-desktop` prints either entry with your address.

Restart Claude Desktop. The tools appear under **Connectors**, filtered by
the permissions of the user who owns the token.

See also: [MCP clients guide](../../guides/mcp-clients.md),
[MCP concepts](../../concepts/mcp.md).
