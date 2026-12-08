---
title: Connect
sidebar_position: 12
---

# Dashboard: Connect

**Connect** is the discovery section for pointing a local AI client at this
Routerly instance. It lists every client Routerly knows about and, for each
one, shows the exact steps to connect it. It is read-only: there is nothing
to save here.

:::note Writing config files is CLI-only
The dashboard cannot write files on your workstation. To apply a client's
config file automatically, run the CLI on the machine where the client is
installed: `routerly clients configure <id>`. See [CLI: `routerly
clients`](../cli/commands.md#routerly-clients) for the full command
reference (`configure`, `undo`, `doctor`, `inspect`, `launch`).
:::

---

## The client grid

**Connect app** sits at the bottom of the sidebar, right under **Settings**,
next to the other instance-level entries rather than in the working section
above. Or navigate to `/dashboard/connect` directly.

![Connect page: the generic endpoint block on top, then the clients grouped by setup method, each tile with its brand mark, support badge and connect modes](../assets/screenshot-connect.png)

The Overview page carries a shortcut card to this section.

The page opens with **Point any client here**, the generic setup, valid for
anything built on the OpenAI or Anthropic SDK whether or not it appears in
the grid below:

| Row | Value |
|-----|-------|
| **OpenAI base URL** | `<gateway>/v1`, with a Copy button |
| **Anthropic base URL** | `<gateway>`, with a Copy button |
| **API key** | A router token, sent as `Authorization: Bearer` or `x-api-key`. Links to [Routers](./routers.md) to create one |
| **Model** | `routerly/ada` hands the choice to the router; any model id from [Models](./models.md) works too |

`<gateway>` is the same address on every page of the dashboard that shows one
(Connect, each client page, a router's **How to connect**, new access tokens,
MCP snippets, MCP gateways, experiment tokens): the **Public URL** from
[Settings](./settings.md#runtime-settings) when set, otherwise the address the
browser used to reach Routerly. When that address only works on the machine
running Routerly (`localhost`, `127.x`, `::1`), a warning says so and links to
the Public URL setting (users without `settings:read` are told to ask an
administrator).

Nothing else changes on the client side: requests and responses cross
Routerly as they are. The same four values are printed by [`routerly clients
endpoints`](../cli/commands.md#routerly-clients-endpoints), which also lists
the addresses that reach this instance from other machines.

Clients are split into two groups:

| Group | Who lands there |
|-------|-----------------|
| **One command** | Clients the CLI can configure for you, with a backup you can undo |
| **By hand** | Clients whose settings you copy in yourself |

Each client is a tile with:

| Element | Description |
|---------|-------------|
| **Mark + label** | The client's own brand mark and name. Only the two generic SDK entries, which stand for no single product, show a monogram instead |
| **Support badge** | `CLI setup` (green) when the CLI can write the config, `Manual setup` (amber) when the steps are by hand, `Partial support` (amber), `Out of date` (red) |
| **Mode badges** | `LLM` routes that client's model traffic through Routerly, `MCP` loads Routerly as a tool server inside it. Both are spelled out at the top of the page, and again on hover |

Selecting a tile opens that client's page.

## A client page

`/dashboard/connect/<id>` shows everything needed for one client:

| Section | Shown when | Content |
|---------|------------|---------|
| **Header** | always | Support badge, wire format (`openai` or `anthropic`), connect modes, and a link to the client's full documentation page |
| **Fastest: one command** | the client is auto-configurable | The `routerly clients configure <id>` command to copy and run on the machine where the client is installed |
| **Or set it up by hand** | the client has a config file or environment setup | The config path and the exact block to paste. Titled **Set it up by hand** (or **Set up the config file**) when there is no CLI alternative. Clients that route LLM traffic close with the model line: `routerly/ada` or any model id, and, for OpenAI-format clients, the note that the same three values fit any client offering an "OpenAI compatible" provider |
| **MCP server** | the client supports `mcp` | That client's own MCP configuration (`mcpServers`, `context_servers`, a TOML section, or a command) plus the command that mints an MCP token. **Connection** chooses **Network (HTTP)** (default: the `/mcp` endpoint, with a warning when the address works only on your local network or is plain `http` on a public one) or **Local (CLI)** (`routerly mcp serve`, only on the machine where Routerly runs). Same guide as **Profile → Access tokens**. Independent from the sections above |
| **Check it worked** | always | `routerly clients doctor`, and a link to [Usage](./usage.md) where the first call shows up |

Every code block has a Copy button.

![Client page for Codex: the CLI command, the manual snippet, the MCP block and the check step](../assets/screenshot-connect-client.png)

## Tokens are placeholders here

Snippets in the dashboard carry `sk-rt-YOUR_TOKEN` (and `<YOUR_MCP_TOKEN>`
for MCP), never a real credential: the dashboard has no raw router token to
embed. Replace the placeholder before saving the file.

- **Router tokens**, for LLM traffic, are created on the
  [Routers](./routers.md) page.
- **MCP tokens** are personal: create them under **Profile → Access tokens** or with
  `routerly token create <name> --for mcp`.

The CLI does this for you: `routerly clients configure <id> --router my-api`
mints a token when you do not pass `--token`, and writes the file with the
real value.

## Applying a snippet by hand

1. Open the client page and copy the snippet.
2. Paste it into the client's config file, at the path shown.
3. Replace the placeholder token with a real one.
4. Save. Most clients pick the change up on the next request; some need a
   restart.

Then check the connection from the same machine:

```bash
routerly clients doctor
```

See [CLI: `routerly clients`](../cli/commands.md#routerly-clients) for the
command reference, and [Integrations: Connect a
client](../integrations/overview.md#connect-a-client) for one manual guide
per client.
