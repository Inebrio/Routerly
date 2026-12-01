---
title: Microsoft Copilot (desktop app)
sidebar_label: Microsoft Copilot
---

# Microsoft 365 Copilot (desktop app)

**Status: implemented from the documented configuration, not verified on the real apps.** The agent below was built and tested against Routerly and a fake Copilot channel. It was never opened from the Windows or macOS Copilot app, and no Microsoft 365 tenant was used. The checks that remain open are listed at the end.

Microsoft Copilot is not GitHub Copilot. GitHub Copilot CLI and Visual Studio are different clients and do not count here.

## Which surface can use Routerly

| Surface | Custom endpoint or model | Routerly serves the inference |
|---------|--------------------------|-------------------------------|
| Copilot app, personal account (Windows, macOS) | No endpoint or model setting found in Microsoft's public documentation | No |
| Microsoft 365 Copilot, declarative agent | The agent uses the Microsoft model and orchestrator | No. Routerly can only be a tool (API plugin or MCP) |
| Microsoft 365 Copilot, custom engine agent (Microsoft 365 Agents SDK) | The agent brings its own model and orchestrator | Yes. The agent you host calls Routerly |

Only the last row is a route. The agent in `tools/microsoft-copilot-agent` is that agent. Normal Copilot chat keeps using Microsoft models: only messages sent to the agent reach Routerly.

Public documentation does not confirm that a custom engine agent opens in the Windows or macOS desktop app. Treat that as unverified until you check it on a tenant (see below).

## Personal and business accounts

- **Personal account:** the Copilot app has no endpoint setting, so this page offers no way to point it at Routerly.
- **Business account (Microsoft 365 Copilot):** the custom engine agent works if the tenant allows it. Requirements, to confirm on your tenant:
  - a Microsoft 365 Copilot licence for the users;
  - an admin policy that allows custom agents and uploading custom apps;
  - an Entra ID app registration, with an Azure Bot that uses it;
  - a public HTTPS endpoint for the agent, reachable from Microsoft (`/api/messages`).

## Setup

1. Run the agent on a host with Node 22.9 or later:

   ```bash
   cd tools/microsoft-copilot-agent
   npm ci
   cp .env.example .env
   ```

   Fill `ROUTERLY_BASE_URL` (the Routerly root, without `/v1`), `ROUTERLY_TOKEN` (a router token, `sk-rt-...`) and, from the Entra app, `CONNECTIONS__SERVICE_CONNECTION__SETTINGS__CLIENTID`, `...CLIENTSECRET` and `...TENANTID`. Routerly prints the variables for a router with `routerly clients configure microsoft-copilot --router <name>`.

2. Start it with `npm start`, which reads `.env`. Variables already set in the environment win over the file, and a change needs a restart of the agent. Without the Entra client id the agent refuses to start, so nobody can call it anonymously.

3. Put the agent behind HTTPS and note its public address.

4. Create the Entra app registration and an Azure Bot that uses it. Set the bot's messaging endpoint to `https://<your-host>/api/messages`.

5. Edit `appPackage/manifest.json`: replace the `REPLACE-WITH-...` values with the app id, a new GUID and your domain, and add `color.png` (192x192) and `outline.png` (32x32). Zip the folder by hand.

6. In the Microsoft 365 admin centre, upload the zip as a custom app and make it available to the users or groups that should use it. Custom app upload must be allowed for the tenant.

7. Open the agent from Microsoft 365 Copilot (or Teams) and send a message.

The agent returns a message as soon as it starts, then streams the answer. Send `/reset` to start a new conversation.

## What goes through Routerly

- Each message sent to the agent is sent to `POST /v1/chat/completions` on the router, with `stream: true`. The conversation so far is sent with it.
- The agent keeps the history of each conversation in memory. A turn is added to the history only when the answer completes.
- Routing, budgets, policies and the Usage page apply to these calls, as for any other client.
- Copilot chat that does not go to the agent does not reach Routerly.

## Limits

- **Tools:** the agent does not declare tools, and the custom engine agent surface does not pass the client's tools. Tool use is not supported through this route.
- **Attachments:** only the text of a message is sent. A message with only attachments gets a short reply saying so.
- **History:** held in memory, lost on restart. There is no compaction in the agent; the routing policies decide what to do with long contexts.
- **One token:** the agent uses one router token for all its users. Every user's calls count against that router.
- **Language:** the agent's own messages are in English.

## Errors

| Situation | What the user sees |
|-----------|--------------------|
| Token rejected (401, 403) | `Routerly rejected the token (HTTP 401). Check ROUTERLY_TOKEN.` |
| Limit reached (429) | `Routerly limit reached (HTTP 429): budget or rate limit. Try again later.` |
| Unknown model or context too long (400, 404) | `... Send /reset to start over.` |
| Routerly failure (5xx) | `Routerly failed (HTTP 5xx). Try again.` |
| Routerly unreachable | `Routerly unreachable at <url>.` |
| No data for 40 seconds | `Routerly sent nothing for 40 seconds. Try again.` |
| Stream broken after some text | The partial text stays, followed by `Incomplete answer: ...`. The turn is not kept in the history. |
| Empty answer | `Routerly returned an empty answer.` |

The token never appears in a message or in the log.

## Restore

Remove the app from the Microsoft 365 admin centre and stop the agent. Routerly keeps nothing on the Microsoft side. Revoke the router token from Routerly if it must not be used again.

## Not verified

These checks have no evidence yet. They need a Windows or macOS Copilot client and a tenant:

- that the personal Copilot app has no endpoint setting on either OS;
- that the custom engine agent opens from the Windows and macOS Copilot apps, and which requests it receives there;
- multi-turn use with a local and a remote model, streaming, and the routing shown in Usage, from the Copilot app (the agent was checked against Routerly directly);
- the admin steps above, with the current Microsoft 365 admin pages.

Until those checks run, use [Open WebUI](./open-webui), [LibreChat](./librechat) or another [documented client](./overview) for a chat surface backed by Routerly.
