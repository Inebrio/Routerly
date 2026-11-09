# Routerly

**One gateway. Any AI model. Total control.**

Routerly is the self-hosted decision and control layer for your LLM providers. It sits between your applications and OpenAI, Anthropic, Google Gemini, Ollama and more, **decides** which model serves each request through composable routing policies with explainable decisions, and **controls** who may send what through roles, permissions, budgets, guardrails and audit.

Compatible with the OpenAI and Anthropic SDKs: change the base URL, nothing else. Routerly adds no custom headers and no non-standard fields, and returns the provider's response as received.

## Quick start

```bash
docker run -d \
  --name routerly \
  -p 3000:3000 \
  -v routerly_data:/data \
  -e ROUTERLY_HOME=/data \
  --restart unless-stopped \
  inebrio/routerly:latest
```

Open `http://localhost:3000/dashboard` and create the admin account (first-run setup screen). Then register a model, create a router and point your client at `http://localhost:3000/v1` (OpenAI format) or `http://localhost:3000` (Anthropic format), using the router token as the API key.

The same setup as a `docker-compose.yml`:

```yaml
services:
  routerly:
    image: inebrio/routerly:latest
    ports:
      - "3000:3000"
    volumes:
      - routerly_data:/data
    environment:
      - ROUTERLY_HOME=/data
    restart: unless-stopped
volumes:
  routerly_data:
```

## What it does

- **Routers, orchestrators and passthrough**: a router scores models, an orchestrator forwards to a priority-ordered list of routers, a passthrough forwards the client's own credential to OpenAI or Anthropic.
- **11 routing policies** combined into one ranking, plus reusable routing profiles.
- **Explainable decisions**: routing trace per request, Playground with cost breakdown, per-call usage records.
- **Budgets and cost tracking** with hard limits enforced before the provider is called.
- **Guardrails and PII scrubbing** on requests, responses, or both.
- **8 token optimizers**, off by default, enabled per router.
- **Experiments**: A/B test whole routers with no client change.
- **Roles and audit**: custom roles over 26 permissions, two-factor authentication, audit log.
- **Notifications**: in-app, email and webhooks (generic, Slack, Teams, PagerDuty, Discord).
- **MCP server** to inspect and adjust Routerly from MCP clients.
- **No database, no Redis**: configuration lives in JSON files under `/data`.
- **Dashboard, CLI and API** for every function.

## Image

| Item | Value |
|---|---|
| Platforms | `linux/amd64`, `linux/arm64` |
| Port | `3000` (dashboard and API) |
| Data volume | `/data` (set `ROUTERLY_HOME=/data`) |

## Tags

| Tag | Meaning |
|---|---|
| `latest` | Current stable release |
| `vX.Y.Z` | A specific release (pin this in production) |
| `next`, `develop` | Pre-release channels |

## Links

- Documentation: https://doc.routerly.ai
- Website: https://www.routerly.ai
- Source code: https://github.com/Inebrio/Routerly
- Issues: https://github.com/Inebrio/Routerly/issues

Licensed under AGPL-3.0.
