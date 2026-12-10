---
slug: /
title: Introduction
sidebar_position: 1
---

# Routerly

**Self-hosted LLM gateway. You decide what "best model" means.**

Routerly is the self-hosted decision and control layer for your LLM providers. It sits between your applications and OpenAI, Anthropic, Google Gemini, Ollama and more, **decides** which model serves each request through composable routing policies with explainable decisions, and **controls** who may send what through roles, permissions, budgets, guardrails and audit.

**Wire-format transparent.** Compatible with the OpenAI and Anthropic SDKs out of the box: change the base URL in your client, nothing else. Routerly adds no custom headers and no non-standard fields, and returns the provider's response as received. Payloads change only for features you switch on yourself (PII scrubbing, guardrail steering, token optimizers).

---

## Key features

| Feature | Description |
|---------|-------------|
| **Routers, orchestrators, passthrough** | A router scores models; an orchestrator forwards to a priority-ordered list of routers; a passthrough forwards the client's own credential to OpenAI or Anthropic |
| **17 routing policies** | `llm`, `semantic-intent`, `model-preference`, `cheapest`, `health`, `performance`, `capability`, `context`, `budget-remaining`, `window-pacing`, `quota-throttle`, `rate-limit`, `fairness`, `quota-first`, `quota-reserve`, `decision`, `inertia`, combined into one ranking, plus reusable routing profiles (`auto`, `cheap`, `fast`, `coding`) |
| **Explainable decisions** | Routing trace per request, Playground with trace and cost breakdown, per-call usage records |
| **Budgets and cost tracking** | Every call priced per token; hard limits (hourly to yearly, rolling windows) at global, router and token level, enforced before the provider is called |
| **Guardrails and PII scrubbing** | Rule- and judge-based content guardrails and PII policies on requests, responses, or both |
| **8 token optimizers** | `session-dedup`, `ccr`, `rtk`, `headroom`, `json-table`, `relevance`, `caveman`, `llmlingua-2`; off by default, enabled per router |
| **Experiments** | A/B test whole routers against each other with no client change |
| **OpenAI + Anthropic compatible** | `/v1/chat/completions`, `/v1/responses` and `/v1/messages` |
| **Roles and audit** | Custom roles over 32 granular permissions, two-factor authentication, audit log |
| **Notifications** | In-app inbox, email (SMTP, SES, SendGrid, Azure, Google) and webhooks (generic, Slack, Teams, PagerDuty, Discord) |
| **MCP server** | Personal MCP tokens let Claude Code, Cursor, Cline and other MCP clients inspect and adjust Routerly with your permissions |
| **MCP gateway** | MCP clients use the tools of other MCP servers (HTTP or stdio) through one endpoint, with gateway secrets, call limits and a call log. See [MCP gateway](./concepts/mcp-gateway.md) |
| **Zero infrastructure** | No database, no Redis: configuration lives in JSON files |
| **Dashboard, CLI, API** | Every function is available in all three |
| **Self-updating** | Update check against GitHub Releases every 24 h. Channels: `latest`, `current`, `next`, `develop`. Update from the dashboard or with `routerly update run` |

---

## How it works

Point your app — or any AI tool like Cursor, Open WebUI, OpenClaw, or LangChain — at `localhost:3000` instead of the provider's URL. From that moment, Routerly takes over: it picks the best available model for each request, enforces your budget, tracks every token spent, and automatically reroutes if a provider fails.

```
Any Client                 Routerly             Providers
──────────                 ────────             ─────────
Your App   ──▶            Authenticate         OpenAI
Cursor                    Policy scoring  ──▶  Anthropic
Open WebUI  POST /v1/     Select model         Gemini
OpenClaw    chat/         Forward request      Ollama
LangChain   completions   Track cost     ◀──  ...
           ◀──            Return response
```

1. Your app sends a request to Routerly using a **router token** as the Bearer header
2. Routerly authenticates the token and resolves the router
3. Enabled routing policies run in parallel and score each candidate model
4. The highest-scoring model within budget receives the request
5. Response is forwarded back; tokens, cost, and latency are recorded
6. On error or timeout, the next candidate is tried automatically

---

## Use cases

| Scenario | How Routerly helps |
|----------|--------------------|
| **SaaS & multi-tenant** | One router per tenant, hard spend caps, automatic cheapest-model routing |
| **Local-first development** | Develop against Ollama locally, promote to a hosted model in production — same API, same code |
| **Automatic cost reduction** | Route simple tasks to cheap models, complex ones to capable models |
| **Resilience & failover** | Register the same capability across OpenAI, Claude, and Gemini — Routerly detects failures and reroutes in real time |
| **AI tools & chat UIs** | Cursor, Open WebUI, OpenClaw, LibreChat — any tool that speaks OpenAI or Anthropic format |
| **Model evaluation / A/B testing** | Run an experiment between routers; compare cost, latency, and error rate in the dashboard |

---

## Quick start

**macOS / Linux:**

```bash
# Install v0.6.1
curl -fsSL https://www.routerly.ai/install.sh | bash -s -- --version v0.6.1
```

**Windows (PowerShell):**

```powershell
# Install v0.6.1
powershell -c "& ([scriptblock]::Create((irm https://www.routerly.ai/install.ps1))) -Version v0.6.1"
```

Then create the admin account at `http://localhost:3000/dashboard`, log in from the CLI, register a model and create a router:

```bash
routerly auth login --url http://localhost:3000 --email you@example.com
routerly model add --id gpt-5-mini --provider openai --api-key sk-YOUR_KEY
routerly router create --name "My App"
routerly router model add "My App" gpt-5-mini
```

Open `http://localhost:3000/dashboard` to manage everything from the web UI.

→ See the [Installation guide](./getting-started/installation.md) and [Quick Start tutorial](./getting-started/quick-start.md) for full details.

---

## Comparison

Verified on 2026-11-11 against each project's public documentation (links in the last row). Cells state what the source says, and "not stated" where it is silent.

| | **Routerly** | **LiteLLM** | **Bifrost** | **Portkey** gateway | **OpenRouter** |
|---|---|---|---|---|---|
| Self-hosted | yes | yes | yes | yes (hosted option exists) | no, hosted service |
| License | AGPL-3.0 | MIT, plus paid Enterprise features (SSO/SAML, audit logs) | Apache-2.0 | MIT | not applicable |
| Needs a database | no, JSON files | yes, Postgres | not stated | not stated | not applicable |
| Anthropic `/v1/messages` | yes | not stated | yes (`/anthropic`) | Anthropic listed as provider | not stated |
| Routing | 17 composable policies, profiles, orchestrators | load balancing, fallbacks, retries | failover, key and provider load balancing | fallbacks, retries, weighted load balancing | sort by price, throughput or latency; fallbacks on |
| Budgets | per model, router, token | per key, team, user, tag | virtual keys, teams, customers | not stated | not stated |
| Guardrails | rules, judge, PII | content filters, PII masking | enterprise offering | 40+ prebuilt checks | not stated |
| MCP | tool gateway (HTTP and stdio servers; gateway secrets with call limits; call log) and management server | tool gateway | client and server | separate MCP gateway | not stated |
| SSO | OIDC (group mapping to roles and routers) | Enterprise | OAuth/OIDC, enterprise | not stated | not stated |
| Published latency overhead | none | not stated | 11 µs at 5k RPS (own benchmark) | not stated | not stated |
| Source | [README](https://github.com/Inebrio/Routerly#how-it-compares) | [docs](https://docs.litellm.ai/docs/simple_proxy) | [repo](https://github.com/maximhq/bifrost) | [repo](https://github.com/Portkey-AI/gateway) | [docs](https://openrouter.ai/docs/features/provider-routing) |

**When to pick something else.** Pick Bifrost if published gateway overhead is your deciding figure. Pick LiteLLM if you need team budget management today. Pick OpenRouter if you want one hosted account and no server to run. Pick Portkey if you want its prebuilt guardrail library.

These gateways overlap with Routerly and are not mutually exclusive: anything that speaks the OpenAI or Anthropic API can be registered behind Routerly as a custom provider.

---

![Routerly dashboard overview showing cost cards, chart, and per-model breakdown](./assets/screenshot-overview.png)

## Next steps

- [Install Routerly](./getting-started/installation.md)
- [Run through the Quick Start](./getting-started/quick-start.md)
- [Understand routing policies](./concepts/routing.md)
- [Configure budgets and limits](./concepts/budgets-and-limits.md)
- [Explore the API reference](./api/overview.md)
