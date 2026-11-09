---
title: Use your GitHub Copilot subscription
sidebar_label: GitHub Copilot
sidebar_position: 5
---

# Use your GitHub Copilot subscription

A GitHub Copilot plan (individual, Business or Enterprise) can serve as a provider in Routerly: chat, tools and streaming, on both the OpenAI and the Anthropic lane.

:::warning
The Copilot API is not publicly documented and GitHub may change it. Check that your Copilot plan and your organization's policy allow use through a gateway before enabling the connection. Copilot is flat-rate: Routerly records usage with a cost of 0 per token.
:::

## How it works

1. You authorize Routerly once with the GitHub **device flow**: GitHub shows a code, you confirm it on `https://github.com/login/device` while signed in to the account that owns the Copilot seat.
2. Routerly stores the resulting GitHub token encrypted in the connection. It is never returned by the API, written to logs or audit entries.
3. For every request Routerly exchanges that token for a short-lived Copilot token (kept in memory only, renewed automatically before it expires) and calls the Copilot endpoint with the editor headers Copilot requires. Clients keep using the standard OpenAI or Anthropic SDK against Routerly.

## Set it up

Dashboard: **Connections › Add**, pick **GitHub Copilot**, press **Authorize with GitHub**, enter the displayed code on GitHub, then **Create**. **Show account models** (when editing) lists the models your account can use.

CLI:

```bash
routerly connections authorize --label "Copilot"
routerly connections models <connection-id>
routerly model add --id github-copilot/gpt-4o --provider github-copilot --connection <connection-id>
```

## When the authorization is revoked

If the GitHub token is revoked or the seat is removed, requests fail with `GitHub authorization expired or revoked: re-authorize the github-copilot connection`. Run `routerly connections authorize --connection <id>` or **Re-authorize with GitHub** in the dashboard.
