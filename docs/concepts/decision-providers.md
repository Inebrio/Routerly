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

Adding the connection loads `jev-latest` from the catalog, disabled and marked new: enable it instead of adding it again with `model add`, or you get the same model twice. The catalog entry carries the published price (see [Providers](./providers.md)): $0.042 per million input tokens, output tokens free. If your contract price differs, change it with `model edit`.

In the dashboard use **Connections › Add** with the provider `typesafe`, then enable the new model in **Models** (or add a different one with **Models › Add**). The default endpoint is `https://api.typesafe.ai/v1`.

The model gets `capabilities.decision: true` from its provider. On this provider the flag is not editable: it is always on, and the dashboard shows a "Decision model" notice in place of the capability list. Discover shows a "Decision" badge.

## Any provider as a decision model

Any other model can be a decision model too, when its operator declares it: the endpoint answers the decision questions over chat, in one call per decision. Use a model you trust with the request content, since it reads what a decision is made on.

```bash
routerly model edit <id> --kind decision   # keeps the other declared capabilities
routerly model edit <id> --kind chat       # back to a chat model
```

In the API, `capabilities.decision: true` on `POST /api/models`, `PUT /api/models/:id` or the instance routes (`/api/instances`); `false` removes it. Nothing becomes a decision model by itself, and no flag is on by default. The dashboard shows the same flag in the model form, under Capabilities, with the egress notice.

How the chat decision works:

- One chat call asks every question at once and expects a single JSON object (`response_format: json_object` when the model declares `json`). The token budget grows with the number of questions, and every model gets 2000 tokens more for hidden reasoning. Temperature is 0 where the model accepts it. An answer stopped at that limit (`finish_reason: length`) fails the attempt, even when it can be parsed, and the next reserve is asked.
- The answer is read strictly. A noul is a number from 0 to 1; a choice is one of its keys; a score is an integer from 0 to N-1, N being the number of its criteria; a confidence is from 0 to 1 and missing means 0. A missing, out-of-range or non-JSON answer fails the attempt, and the next reserve is asked. The client request is never failed. Answers sent without the `answers` envelope (the answers object itself, as qwen3.5 on Ollama does) are read the same way, with the same checks.
- A local Ollama model (provider `ollama`) without the `thinking` capability is asked with `reasoning_effort: "none"`: its OpenAI-compatible endpoint ignores `think`, and a thinking model would otherwise spend the whole budget reasoning and answer nothing.
- The model's limits apply to these calls too (budget and privacy). A refused call is recorded once, as the budget check does, and the next model is tried.
- A timeout or a cancelled request stops the upstream call. The trace shows `decision:ok` or `decision:error` with the code (`timeout`, `unreachable`, `upstream_error`, `unusable_answer`, `budget_exhausted`), as for TypeSafe, and the cost is one usage record of type routing.
- The confidence is declared by the model itself. It is less calibrated than TypeSafe's, so a threshold that suits TypeSafe may need to be raised.

Content you send to a decision model goes to that model's provider. With a hosted service (TypeSafe, or a cloud chat provider) it leaves your infrastructure: check the vendor's data terms before enabling it. With a model you run yourself (for example Ollama on the same host or on your network) it goes only where that endpoint is.

## Fully local decisions (Ollama)

A chat model you run yourself can make every decision, with no call to an outside service: ranking (`decision-model` algorithm), the decision policy and the call configuration's decision policy all accept it.

```bash
routerly connections add --provider-id ollama --label "Ollama" --endpoint http://<ollama-host>:11434/v1
routerly model add --id ollama/qwen2.5:7b --provider ollama --connection Ollama --capabilities json,streaming
routerly model edit ollama/qwen2.5:7b --kind decision
routerly model test ollama/qwen2.5:7b
routerly router routing update my-api --ranking-algorithm decision-model --ranking-model ollama/qwen2.5:7b --ranking-timeout-ms 30000
```

Declare `json` when the model supports Ollama's JSON mode: the decision then asks for `response_format: json_object`; without it the prompt alone asks for JSON, and a small model may answer outside it (`unusable_answer`, the next reserve is asked).

**Time budget.** A decision waits 8000 ms by default. A local model that is not loaded in memory spends its first call loading, which can take longer: the decision then ends with `decision:error` code `timeout` and the request is served as if the algorithm were `default` (or by the reserves). Raise the budget (ranking: `--ranking-timeout-ms`; policies: **Wait at most (ms)** in Advanced settings) or keep the model loaded on the Ollama side (`OLLAMA_KEEP_ALIVE`). When Ollama cannot be reached the trace shows `decision:error` code `unreachable`; a model that is not pulled gives `upstream_error`. The client request is served in every case.

## Test a decision

`POST /api/models/:id/test` (dashboard: **Test** on the model page; CLI: `routerly model test <id>`) sends a one-question probe to the decision endpoint. The result is `{ "ok": true, "latencyMs": … }`, or `{ "ok": false, "error": "…" }` with the vendor HTTP status when the key is wrong or the endpoint is unreachable.

## Routing and availability

- A decision model is never a chat candidate, whatever its provider. If a router lists one, it is skipped when the request is routed, a warning is logged and the router save response warns about it. A router that holds only decision models cannot serve requests.
- Chat model pickers in the dashboard (routing, security rules, optimizer, experiments, profiles) do not list decision models.
- Failures of a decision model never fail a client request: callers use a non-throwing wrapper and fall back to the existing behaviour.
- Turning the flag off (`decision=false`, or the API `decision: false`) makes the model a chat model again; TypeSafe cannot be turned off, its provider always makes it a decision model.
- Permissions are the existing `connections:*` and `model:*` ones.

## Prices, data sent to the provider and traces

- TypeSafe publishes its price at https://docs.typesafe.ai/models ($0.042 per million input tokens, output free); the catalog model carries it. The price fields stay optional for a decision provider (CLI: omit `--input-price` and `--output-price`): left empty, the price is not tracked and its calls are not priced.
- In the usage detail the `decision:ok` and `decision:error` entries are shown as a "Decision model" box: model, latency, tokens or the error. A network failure reads "Provider unreachable" in the dashboard language, not the raw runtime message.
- The text a feature sends to the provider (requests and responses) goes to that provider. The dashboard says so on the connection and model forms and under every decision-model picker (ranking, decision policy, call configuration's decision policy), with the notice that fits the chosen model: a native decision provider such as TypeSafe is an external service and gets the third-party notice; a chat model declared decision (hosted or local, such as Ollama) gets the notice that the text is sent to that model and its confidence is self-declared. A list with both kinds shows both; an empty list, or a model the dashboard cannot read, keeps the third-party notice. `routerly model show` says the text is sent to the provider for a decision model.
- Every decision call a feature makes leaves one trace entry, `decision:ok` (model, latency, tokens) or `decision:error` (model, latency, error). An error never fails the client request.
- The kind a picker reads is the `kind` the server answers on each model (`chat`, `embedding`, `decision`); the dashboard derives it only when an older server does not send it. A saved value of the wrong kind stays visible, marked as the wrong kind.
- In the dashboard, pickers of chat models never list decision models; pickers of decision models (used by the features that need one) list only them.
