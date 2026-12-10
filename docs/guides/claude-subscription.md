---
title: Use your Claude subscription
sidebar_label: Claude subscription
sidebar_position: 2
---

# Use your Claude Pro/Max subscription

If you have an active **Claude Pro or Max subscription**, you can use it as a model in Routerly without a separate API key.

:::warning
Using a consumer subscription through a gateway may be against Anthropic's Terms of Service. Use at your own risk.
:::

---

## How it works

1. You generate a long-lived token from your Claude account.
2. You add it to Routerly as a model (provider: **Anthropic Pro/Max subscription**).
3. Any client pointed at Routerly can use that model. Routerly handles the authentication with Anthropic transparently.

Your token is stored in `~/.routerly/config/models.json` and is never sent to clients.

---

## Step 1: Get your subscription token

Open a terminal and run:

```bash
claude setup-token
```

This prints a long-lived token starting with `sk-ant-oat...`. Copy it.

:::info Token expiry
This token is not auto-refreshed. When it expires, run `claude setup-token` again and update the model in Routerly.
:::

:::note Reading the subscription quota
A setup token carries inference only, so Routerly cannot read the account's usage endpoint with it; the 5-hour and 7-day usage still comes from the response headers. To read the endpoint too, see [Anthropic subscription usage](../reference/quota-sources.md#anthropic-subscription-usage).
:::

---

## Step 2: Add the model in Routerly

### Via the dashboard

Go to **Models > Add model** and fill in:

| Field | Value |
|-------|-------|
| Provider | Anthropic (Pro/Max subscription) |
| Model preset | pick from the list, or enter a custom model name |
| Subscription OAuth token | paste the `sk-ant-oat...` token |

The endpoint URL is filled in automatically.

### Via the CLI

```bash
routerly model add \
  --id claude-max \
  --provider anthropic-oauth \
  --api-key sk-ant-oat...
```

---

> **Playground, model *Test* and Auto routing.** Anthropic accepts a subscription token on the Claude 5.x models (Sonnet 5.5, Opus 5.5) only when the first system block of the request is the Claude Code identity (`You are Claude Code, Anthropic's official CLI for Claude.`); otherwise it answers `429 rate_limit_error` with the message `Error`. For every request it builds itself (Playground, the model *Test* button, chat completions and Auto routing, Anthropic `/v1/messages` outside pass-through), Routerly puts that identity first and keeps your system prompt after it, so these calls work with the subscription. A subscription model can also be the routing model of a router, an `llm` policy fallback or a guardrail judge. The identity can make the model introduce itself as Claude Code when there is no system prompt. Pass-through traffic from Claude Code is forwarded unchanged, and Claude Code already sends the identity. Connections with an API key (`anthropic`) are not changed.

## Step 3: Attach the model to a router

In the dashboard, go to **Routers > your router > Models** and add the model you just created. Copy the router token: you will use it as the API key for your client.

---

## Step 4: Use it from your client

Point your client at Routerly and authenticate with the **Routerly router token** (not the OAuth token):

```bash
# Example with Claude Code
export ANTHROPIC_BASE_URL="http://localhost:3000"
export ANTHROPIC_AUTH_TOKEN="<routerly-router-token>"

claude -p "hello"
```

```python
# Example with the Anthropic Python SDK
import anthropic

client = anthropic.Anthropic(
    base_url="http://localhost:3000",
    api_key="<routerly-router-token>",
)
```

Routerly authenticates the request, swaps in your stored subscription token, and forwards to Anthropic.

---

## API-key model vs. subscription model

|  | API-key (`anthropic`) | Subscription (`anthropic-oauth`) |
|--|--|--|
| Credential | `sk-ant-api...` | `sk-ant-oat...` |
| Cost tracking | per-token | not available (flat subscription): the dashboard shows *Included in the subscription* instead of `$0`. A price other than 0 set on the model makes its calls count in cost limits and ranking |
| Compatible clients | any | any (token swap is server-side) |

Both can coexist: you can have an `anthropic-oauth` model alongside your existing `anthropic` API-key models in the same router.
