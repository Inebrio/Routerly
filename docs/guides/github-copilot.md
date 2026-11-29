---
title: Use your GitHub Copilot subscription
sidebar_label: GitHub Copilot
sidebar_position: 5
---

# Use your GitHub Copilot subscription

A GitHub Copilot plan (individual, Business or Enterprise) can serve as a provider in Routerly: chat, tools and streaming, on both the OpenAI and the Anthropic lane.

:::warning
Unofficial integration. GitHub does not document an HTTP chat API for Copilot: its documented route for third parties is the Copilot SDK, an agent runtime that rewrites requests. Routerly uses the sign-in of the editor extensions (their public OAuth client id and editor headers), which GitHub may change or refuse at any time. Check that your plan and your organization's policy allow it. A Copilot seat is for one person (GitHub Terms of Service, B.3).
:::

## How it works

1. You authorize Routerly with the GitHub **device flow**: GitHub shows a code and you confirm it on `https://github.com/login/device`, signed in to the account that owns the seat.
2. Routerly stores the GitHub token encrypted in the connection. It never leaves the service: not in API answers, logs or audit entries.
3. Routerly exchanges it for a short-lived Copilot token, kept in memory and renewed 5 minutes before it expires.
4. Chat requests go to the connection **endpoint** if set, otherwise to the host returned by the exchange (only an `https` host of `githubcopilot.com`), otherwise `https://api.githubcopilot.com`. The headers Copilot expects (editor identity, `x-initiator`, `Openai-Intent`, `Copilot-Vision-Request` with images) are added on this hop only.

## Set it up

Dashboard: **Providers**, add a connection, pick **GitHub Copilot**, press **Authorize with GitHub**, enter the code on GitHub, then **Create**.

CLI:

```bash
routerly connections authorize --label copilot
routerly connections catalog copilot            # models of your subscription
routerly connections import copilot gpt-4.1     # or --all
```

In the dashboard, open the connection and press **Import from the catalog**. The list is read from your account (`GET /models`): chat models only, without those your organization disabled. Imported models have no price (cost not tracked) until you set one. You can still add a model by id with `routerly model add`.

## Cost

GitHub bills Copilot in AI credits with its own per-token prices. A model costs what you configure, as for any provider: enter the prices, or leave them out (`--price-untracked`) and usage shows the cost as not tracked.

## Errors

| Situation | What happens |
|-----------|--------------|
| Token revoked, seat removed or no Copilot subscription | 401/403 asking to authorize again; the router tries the next candidate. **Import from the catalog** shows the reason with a **Re-authorize with GitHub** link |
| Rate limit (`429`) | Cooldown from `retry-after`; the router tries the next candidate |
| Quota exhausted | Treated as quota exhaustion |
| GitHub unreachable or `5xx` | Treated as a provider failure |

To authorize again: `routerly connections authorize --connection <id>`, or **Re-authorize with GitHub** on the connection.

## Limits

- Models that Copilot serves only on `/responses` do not work.
- Claude models go through chat completions, not `/v1/messages`.
- GitHub Enterprise Cloud with data residency (GHE.com) is not supported.
