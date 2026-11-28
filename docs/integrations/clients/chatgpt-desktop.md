---
title: ChatGPT Desktop
sidebar_label: ChatGPT Desktop
---

# ChatGPT Desktop

The ChatGPT desktop app (macOS, Windows) has several surfaces. Only the
**Codex** mode reads a local config file, so only that mode can send
inference through Routerly.

| Surface | Routable through Routerly? | Source (checked 2026-11-28) |
|---|---|---|
| Chat | Not documented as routable; not covered here | OpenAI does not document a base-URL override |
| Codex | Yes, through `~/.codex/config.toml` (same file as the CLI) | OpenAI Codex docs, MCP and config pages |
| Work | No: managed environment, does not read the local config | OpenAI docs |
| ChatGPT connectors (MCP) | No: OAuth or no auth only, no static header | OpenAI developer docs |

The Codex CLI is covered on the [Codex](./codex.md) page.

**Support state:** `auto-configurable`. **Connect modes:** LLM and MCP.

:::caution Not verified on a real app
The setup below follows the documented configuration. It has not been run
on the macOS or Windows app. Check the steps in
[Verification](#verification) before you rely on it.
:::

## Auto-configure the model endpoint

With the [CLI](../../cli/commands.md#routerly-clients) installed and logged in:

```bash
routerly clients configure chatgpt-desktop --router <your-router>
```

The command writes the same `[model_providers.routerly]` block as
`routerly clients configure codex`. It backs up the file first and leaves
the other settings untouched. The file is:

- `$CODEX_HOME/config.toml` when `CODEX_HOME` is set;
- otherwise `~/.codex/config.toml` (macOS, Windows: `%USERPROFILE%\.codex\config.toml`).

Restart the app after the change. To go back, run
`routerly clients undo <backupId>` and restart the app again.

## Routerly tools (MCP)

Add this block to the same `config.toml`:

```toml
[mcp_servers.routerly]
url = "http://localhost:3000/mcp"
http_headers = { Authorization = "Bearer sk-rt-mcp-YOUR_TOKEN" }
```

Create the token with `routerly token create chatgpt-desktop --for mcp`, or
copy the block from the dashboard under **Connect > ChatGPT Desktop**. The
header is static on purpose: a desktop app does not inherit the shell
variables that the `codex` snippet relies on. The block is written in plain
text, so keep the file private.

## Limits

- Chat mode is not routed. Its messages never reach Routerly and do not
  appear in **Usage**.
- Hosted tools of the Responses API (`web_search`, `file_search`) are dropped
  on Routerly's chat channel (`packages/service/src/modules/provider/responses-compat.ts`).
- The app asks for a ChatGPT sign-in. Whether it accepts a custom provider
  without that sign-in is not documented.
- It is not documented whether models you add to the router appear in the
  app's model picker. To force a local or a remote model, use a router that
  contains only that model.
- No minimum app version is documented.

## Verification

Run these steps on each machine, then record the result in your change log:

1. `routerly clients configure chatgpt-desktop --router <your-router>`, then restart the app.
2. Start a new Codex session and send a multi-turn prompt that calls a tool, with streaming on.
3. Repeat with a router that holds only a local model, then only a remote model.
4. Check **Usage** for the router, model and token of each call.

If the app ignores the file, the Codex mode cannot be routed. Then use the
[Codex](./codex.md) CLI instead.
