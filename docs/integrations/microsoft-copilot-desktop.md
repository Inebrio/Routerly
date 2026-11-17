---
title: Microsoft Copilot (desktop app)
sidebar_label: Microsoft Copilot
---

# Microsoft Copilot (desktop app)

**Status: not verified, no supported path.** This page records what is known from public sources and what still needs a live check. It is not a setup guide.

Microsoft Copilot is not GitHub Copilot. For GitHub Copilot as an upstream provider see [GitHub Copilot provider](../analysis/github-copilot-provider.md). GitHub Copilot CLI and Visual Studio are different clients and do not count here.

## What is known

| Surface | Custom endpoint or model | Routerly can serve inference |
|---------|--------------------------|------------------------------|
| Copilot app, personal account (Windows, macOS) | No setting documented | No |
| Microsoft 365 Copilot, declarative agent | Uses the Microsoft model and orchestrator | No. Routerly can only be a tool (MCP or API plugin) |
| Microsoft 365 Copilot, custom engine agent (Microsoft 365 Agents SDK) | The agent brings its own model and orchestrator | Yes, if you host the agent and it calls Routerly |

The custom engine agent is the only plausible route. You host a bot that receives the Copilot message and calls Routerly `/v1/chat/completions` with a router token (streaming and tools included). It needs, to be confirmed on a tenant:

- a Microsoft 365 Copilot licence and the admin policy that allows custom agents;
- an Entra ID app registration;
- a public HTTPS messages endpoint;
- an app manifest uploaded by the tenant admin.

Only requests sent to that agent reach Routerly. Normal Copilot chat stays on Microsoft models.

## Not yet verified

No Windows or macOS Copilot client and no Microsoft 365 tenant were available, so these have no evidence:

- that the personal app has no endpoint setting on either OS;
- that a custom engine agent can be opened from the desktop app and which requests it receives;
- multi-turn flow with a local and a remote model, streaming, tool use, and the routing seen in Usage.

Until those checks run, use [Open WebUI](./open-webui), [LibreChat](./librechat) or another [documented client](./overview) for a chat surface backed by Routerly.
