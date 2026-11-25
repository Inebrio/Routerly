---
title: Decision providers
sidebar_position: 8
---

# Decision providers

A **decision model** does not generate text. It receives some content and one or more questions with predefined answers, and returns the chosen answer. TypeSafe AI (`jev-latest`) is the first decision provider. Routerly uses the model as a building block for internal decisions; it never serves chat requests.

## Configure a decision provider

A decision provider is configured like any other provider: a connection with the API key, then a model on that connection.

```bash
routerly connections add --provider-id typesafe --label "TypeSafe" --api-key <key>
routerly model enable --connection TypeSafe --new
```

Adding the connection loads `jev-latest` from the catalog, disabled and marked new: enable it instead of adding it again with `model add`, or you get the same model twice. The catalog entry is verified (real call, model type and price, see [Providers](./providers.md)) and carries the published price: $0.042 per million input tokens, output tokens free (output shown as `-`). If your contract price differs, change it with `model edit`.

In the dashboard use **Connections › Add** with the provider `typesafe`, then enable the new model in **Models** (or add a different one with **Models › Add**). The default endpoint is `https://api.typesafe.ai/v1`.

The model gets `capabilities.decision: true` from its provider. The flag is not editable. The dashboard shows a "Decision model" notice in place of the embedding checkbox, and Discover shows a "Decision" badge.

Content you send to a decision model leaves your infrastructure for the vendor. Check the vendor's data terms before enabling it.

## Test a decision

`POST /api/models/:id/test` (dashboard: **Test** on the model page; CLI: `routerly model test <id>`) sends a one-question probe to the decision endpoint. The result is `{ "ok": true, "latencyMs": … }`, or `{ "ok": false, "error": "…" }` with the vendor HTTP status when the key is wrong or the endpoint is unreachable.

## Routing and availability

- A decision model is never a chat candidate. If a router lists one, it is skipped when the request is routed, a warning is logged and the router save response warns about it. A router that holds only decision models cannot serve requests.
- Chat model pickers in the dashboard (routing, security rules, optimizer, experiments, profiles) do not list decision models.
- Failures of a decision model never fail a client request: callers use a non-throwing wrapper and fall back to the existing behaviour.
- Permissions are the existing `connections:*` and `model:*` ones.

## Prices, data sent to the provider and traces

- TypeSafe publishes its price at https://docs.typesafe.ai/models ($0.042 per million input tokens, output free); the catalog model carries it. The price fields stay optional for a decision provider (CLI: omit `--input-price` and `--output-price`): left empty, no cost is attributed to its calls.
- In the usage detail the `decision:ok` and `decision:error` entries are shown as a "Decision model" box: model, latency, tokens or the error. A network failure reads "Provider unreachable" in the dashboard language, not the raw runtime message.
- The text a feature sends to the provider (requests and responses) is shared with that third party. The dashboard says so on the connection and model forms; `routerly model show` says so for a decision model.
- Every decision call a feature makes leaves one trace entry, `decision:ok` (model, latency, tokens) or `decision:error` (model, latency, error). An error never fails the client request.
- In the dashboard, pickers of chat models never list decision models; pickers of decision models (used by the features that need one) list only them.
