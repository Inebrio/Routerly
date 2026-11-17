---
title: ChatGPT Desktop
sidebar_label: ChatGPT Desktop
---

# ChatGPT Desktop

The ChatGPT desktop app (macOS, Windows) has three different surfaces. Only
one of them can send inference through Routerly.

| Surface | Routable through Routerly? | How |
|---|---|---|
| Standard chat | **No.** It talks to OpenAI's own backend and has no base-URL override. | none |
| Codex app | Expected yes, **not yet verified on a real app** | same `config.toml` as the CLI, see [Codex](./codex.md#codex-desktop-app) |
| Connectors (MCP) | Tools only, no inference | custom connector pointing at `/mcp` |

The Codex CLI is covered separately by the [Codex](./codex.md) page.

**Support state:** `documented`. Configured by hand.
**Connect modes:** MCP only

## Connect Routerly's tools (MCP)

```bash
routerly clients configure chatgpt-desktop
routerly token create chatgpt-desktop --for mcp
```

The first command prints the connector URL and header. In ChatGPT open
**Settings → Connectors** (developer mode), add a custom connector with
that URL (`https://<your-routerly>/mcp`) and the `Authorization: Bearer
sk-rt-mcp-…` header. The connector is called from OpenAI's cloud, so the
URL must be public HTTPS: `localhost` does not work. Availability of
connectors and of custom headers depends on your ChatGPT plan and app
version; this has not been verified on a real app yet.

## Limits

- Chat messages never reach Routerly, so they do not appear in Usage.
  Only MCP tool calls do.
- For inference from the desktop, use the Codex app.
