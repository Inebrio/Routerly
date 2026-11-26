---
title: Preparing a Demo Instance
sidebar_position: 7
---

# Preparing a Demo Instance

Checklist to get a Routerly instance ready to present: real models, ready-made routers, a read-only user and some traffic in Usage. Everything below uses the management API; the same can be done from the dashboard or the CLI.

## 1. Models

Add three or more real models with valid provider keys (for example `openai/gpt-5-nano`, `anthropic/claude-haiku-4-5`, `gemini/gemini-3.5-flash`) and set their prices, otherwise Usage shows a cost of `$0.0000`:

```bash
curl -X PUT "$URL/api/models/openai%2Fgpt-5-nano" \
  -H "authorization: Bearer $ADMIN_JWT" -H 'content-type: application/json' \
  -d '{"provider":"openai","inputPerMillion":0.05,"outputPerMillion":0.4}'
```

## 2. Routers

```bash
# standard router with the three models
curl -X POST "$URL/api/routers" -H "authorization: Bearer $ADMIN_JWT" -H 'content-type: application/json' \
  -d '{"name":"demo-default","models":[{"modelId":"openai/gpt-5-nano"},{"modelId":"anthropic/claude-haiku-4-5"},{"modelId":"gemini/gemini-3.5-flash"}]}'
# passthrough router
curl -X POST "$URL/api/routers" -H "authorization: Bearer $ADMIN_JWT" -H 'content-type: application/json' \
  -d '{"name":"demo-passthrough","kind":"passthrough","models":[]}'
```

The response of the first call contains the router token (`sk-rt-…`); it is shown only once.

## 3. Read-only user

```bash
curl -X POST "$URL/api/users" -H "authorization: Bearer $ADMIN_JWT" -H 'content-type: application/json' \
  -d '{"email":"demo@example.com","password":"<password>","roleId":"viewer","routerIds":["<demo-default id>","<demo-passthrough id>"]}'
```

## 4. Sample traffic

Send a few requests with the router token so Usage and the Overview are populated:

```bash
curl "$URL/v1/chat/completions" -H "authorization: Bearer $ROUTER_TOKEN" -H 'content-type: application/json' \
  -d '{"model":"demo","messages":[{"role":"user","content":"Say hello"}],"max_tokens":200}'
```

Reasoning models (for example Gemini) may return empty content with a very low `max_tokens`: the thinking tokens consume the budget.

## 5. Check

- Log in as admin and as the viewer; Overview, Models, Routers, Usage and Playground must load without console errors.
- Playground over plain `http://<lan-ip>` fails (`crypto.randomUUID` needs a secure context): use `ssh -L 3300:localhost:3000 <host>` and open `http://localhost:3300/dashboard`.

## 6. Decision model (TypeSafe AI)

A demo shows the decision-model ranking algorithm working on real traffic. The connection comes with its base configuration: the endpoint is prefilled by the provider (`https://api.typesafe.ai/v1`, one copy in `packages/shared/src/conf/providers.json`) and the model `jev-latest` comes from the verified catalog. Never write the key in the repository, a comment or a log: read it from the knowledge base at seed time (Homelab/Segreti/TypeSafe AI) into `TYPESAFE_API_KEY`.

```bash
# language of the instance: every user without a personal choice opens in Italian
routerly service configure --default-language it
# Model ids are `<connection name at creation>/<model>`, so the demo connection is added with its final name:
# the decision model is `TypeSafe AI – modelli decisionali/jev-latest` (en dash, quote it in the shell).
# A connection added from the catalog already holds `jev-latest` (disabled, new): enable it, do not import it again.
# Already there? Skip the `add` (`routerly model list` shows the id to use).
JEV="TypeSafe AI – modelli decisionali/jev-latest"
if ! routerly connections list --json | grep -q '"typesafe"'; then
  routerly connections add --provider-id typesafe --label "TypeSafe AI – modelli decisionali" --api-key "$TYPESAFE_API_KEY"
fi
routerly model enable "$JEV"
routerly model test "$JEV"                                # must answer ok (type decision); on error do not go on

routerly router create --name demo-modello-decisionale    # prints the router token once: keep it for the requests
# five real chat models of the instance (`routerly model list`); swap an id the instance does not have
routerly model enable openai/gpt-5-mini
for m in openai/gpt-5-nano openai/gpt-5-mini anthropic/claude-haiku-4-5 deepseek/deepseek-chat gemini/gemini-3.5-flash; do
  routerly router model add demo-modello-decisionale "$m"
done
# policies in this order (the first weighs more)
for p in cheapest capability context health performance; do
  routerly router routing policy enable demo-modello-decisionale "$p"
done
routerly router routing update demo-modello-decisionale --ranking-algorithm decision-model --ranking-model "$JEV"
```

There is no fallback decision model: TypeSafe publishes one verified decision model (`jev-latest`), so the fallback is the default ranking algorithm (the request is served and the trace says so). Send a few real requests and open one in Usage: the trace shows the ranking decided by the model, its confidence, latency and tokens. The decision cost appears as routing cost in the reports.

Seed on the demo boxes: after the seed, keep the personal dashboard language of the demo users consistent (`routerly user list --json` shows the `language` field; a demo user stuck on `en` is moved to `it` with `PATCH /api/me/language` `{"language":"it"}`). Then capture the golden copy again, otherwise the seed is lost at the next clean.

## 7. Full-feature demo coverage

A demo instance is only convincing when every feature has been exercised with real traffic. Use one router per feature (name them `demo-<feature>`), send real requests and check Usage:

| Area | What to create and check |
|------|--------------------------|
| Models | Real models only: at least one top-tier model per provider (for example an Opus/Sonnet-class Claude, GPT-5.x, Gemini Pro) next to the cheap ones. Remove fake or test models, and any fake connection (for example a mock provider on the local network): before removing it, list the routers, profiles, experiments and tokens that reference its models and replace them with real ones, then `routerly connections remove`. Include the TypeSafe AI connection of section 6. |
| Profiles | Auto, Cheap, Fast, Coding and a cloned custom profile, each assigned to a router. |
| Routing policies | `cheapest`, `health`, `performance`, `capability`, `context`, `llm`, `rate-limit`, `fairness`, `budget-remaining`, `semantic-intent`, each alone and in combinations. |
| Routers | `router`, `orchestrator` (two or more candidate routers) and `passthrough` kinds. |
| Optimizers | `session-dedup`, `ccr`, `rtk`, `headroom`, `json-table`, `relevance`, `caveman`, `llmlingua-2`, each alone and combined; check the recorded savings. |
| Security | Guardrails (regex, semantic, topic, moderation, injection) and PII policies (request, response, both, streaming), alone and combined. |
| Experiments | Sticky, weighted and round-robin rotation with real traffic, then metrics. |

Finish by running the whole `docs/uat` catalog on the instance.
