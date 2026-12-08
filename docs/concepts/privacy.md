---
title: Privacy
sidebar_position: 7
---

# Privacy

Routerly can keep content away from destinations that do not meet a privacy bar you set: whether the provider **retains** prompts, whether it **trains** on them, and in which **region** they are processed.

It works in two steps:

1. You **declare** what you know about each [connection](./providers.md) (or a single model): retention, training use, region.
2. You set **requirements** on a [router](./routers.md) or a routing profile. A destination that does not satisfy them never receives the request.

Nothing is on by default. With no metadata and no requirements anywhere, routing, traces and payloads are exactly as before.

:::warning
Routerly selects destinations by the metadata **you declare**. It does not read provider contracts, does not query the provider, and is not a legal or compliance certification. A wrong claim gives a wrong result.
:::

## Wire format

Privacy changes nothing on the wire. No header and no payload field is added, removed or renamed, and the metadata is configuration only. A request that would have gone to an ineligible destination gets an error response (see [Refusals](#refusals)); a request served by an eligible destination is forwarded and answered exactly as without the feature.

## Claims

A claim is one declared property of a connection. There are three, each optional. A property with no claim is **unknown**.

| Property | Values | Meaning |
|----------|--------|---------|
| `retention` | `zero`, `retained` | The provider keeps (`retained`) or does not keep (`zero`) prompts and responses |
| `training` | `excluded`, `used` | The provider does not train (`excluded`) or may train (`used`) on them |
| `region` | a code such as `eu`, `us`, `eu-west-1` | Where the content is processed. Lower case letters, digits and `-`, 2 to 32 characters |

Each claim carries:

| Field | Required | Description |
|-------|----------|-------------|
| `value` | yes | One of the values above |
| `source` | yes | `verified` or `operator`. See [Sources](#sources) |
| `verifiedAt` | yes | ISO date (`2026-01-15`) the claim was checked |
| `expiresAt` | no | ISO date the claim stops being valid. Absent means `verifiedAt` plus 365 days |
| `reference` | no | A URL or a note, up to 500 characters. Never put a secret here |

```json
{
  "retention": { "value": "retained", "source": "operator", "verifiedAt": "2026-01-15" },
  "training":  { "value": "excluded", "source": "verified", "verifiedAt": "2026-01-15", "reference": "https://example.com/dpa" },
  "region":    { "value": "eu", "source": "verified", "verifiedAt": "2026-01-15", "expiresAt": "2027-01-15" }
}
```

### Where claims live

- On the **connection**: the connection is the unit of plan, account and endpoint. A different plan or endpoint is a different connection with its own claims.
- On a **model**, as an override. For each property the model's own claim wins; a property it does not set is inherited from its connection. A model's effective claims are the merge.

Routerly never fills a claim in for you. There is no default for any provider, and that includes aggregators and proxies such as OpenRouter or OmniRoute: the name of a provider says nothing reliable about where a request ends up or what happens to it. Everything starts unknown.

In the dashboard, the connection and model pages show an **Effect on routers** list: which routers with requirements accept or exclude the saved declaration. From the CLI: `routerly router privacy show <router>`.

### Sources

- `verified`: you checked it against the provider's published terms, your contract or DPA, for this plan and endpoint.
- `operator`: your own setting or assertion, for example a data-controls toggle you switched in the provider console.

A requirement can ignore `operator` claims with `verifiedOnly`.

### Expiry

A claim stops counting when `expiresAt` passes, or 365 days after `verifiedAt` when there is no `expiresAt`. Dates are compared as UTC instants. An expired claim is treated like an unknown one: it never satisfies a requirement.

## Requirements

Requirements are set on a router and on a routing profile. All router kinds accept them (router, orchestrator, passthrough).

| Field | Effect |
|-------|--------|
| `zeroRetention` | `retention` must be `zero` |
| `noTraining` | `training` must be `excluded` |
| `regions` | `region` must be one of the listed codes. Exact match, case-insensitive. `eu-west-1` is not `eu` |
| `verifiedOnly` | `operator` claims do not satisfy |

Requirements are active when at least one is set. A list of `regions` must be non-empty.

A destination is **eligible** when every property the requirements ask for is declared, current, matching and (with `verifiedOnly`) verified. Otherwise it is excluded, with one reason per failing property:

| Reason | Meaning |
|--------|---------|
| `<property>_unknown` | No claim for that property |
| `<property>_expired` | The claim is past its expiry |
| `<property>_unverified` | `verifiedOnly` is set and the claim is `operator` |
| `<property>_mismatch` | The claim has another value, or its region is not in `regions` |
| `passthrough_unverifiable` | A passthrough raw-forward (see [Limits](#limits)) |

`<property>` is `retention`, `training` or `region`.

### Combining requirements

The requirements in force for a call are the strictest combination of:

1. the router's own,
2. the bound routing profile's, if any,
3. the orchestrator's, when the call is forwarded through one.

Booleans are ORed. Region lists are intersected; an empty intersection leaves nothing eligible. Unlike [call configuration](./call-configuration.md), binding a profile never drops the router's own requirements: the two add up. A routing profile is shared, so changing its requirements changes every router bound to it.

## Enforcement

The same check runs everywhere content can leave Routerly.

- **Routing**: before candidates are scored, ineligible models are removed. The trace entry `router:privacy` lists the requirements, the eligible models and each excluded one with its reasons.
- **Every attempt**: just before a model is called, the check runs again. This covers retries and fallbacks, streaming and non-streaming, on both the OpenAI and Anthropic endpoints, and metadata that expired since routing. An ineligible attempt is skipped (`privacy:checked` in the trace) and the next candidate is tried. A skip is not an upstream failure and does not count against the model's resilience.
- **Internal calls**: a model that Routerly itself calls with your content, namely the routing model of the `llm` policy, the models of the `decision` routing policy (role `decision-policy`), the decision model of the `decision-model` ranking (role `ranking-decision`), the models of the enabled call-configuration policies (main and reserves, role `call-config`), the dedicated models of the [accessory requests rule](./routing.md#accessory-requests) (role `auxiliary-requests`, only with `serveWith: models`; as targets, they are left out of that request and the next one serves), a guardrail judge, a semantic guardrail or semantic-intent embedding model, and an experiment judge, is checked the same way. An ineligible one is not called (`privacy:blocked` in the trace). The feature behaves as it does when that model fails: the next fallback model is tried, then the policy is dropped or the rule skipped. The request itself is not blocked for that reason.
- **Orchestrators**: the orchestrator's requirements apply to every candidate router it forwards to.
- **Catch-all passthrough** (`/v1/embeddings`, audio, files and other endpoints without routing): if the model picked is ineligible the request is refused. Another model is never substituted.

### Refusals

When no destination is eligible, the request is refused with `503` in the error shape of the endpoint that received it:

| Endpoint | Body |
|----------|------|
| OpenAI (`/v1/chat/completions`, `/v1/responses`) | `{ "error": { "message": "No destination of this router satisfies its privacy requirements.", "type": "server_error" } }` |
| Anthropic (`/v1/messages`) | `{ "type": "error", "error": { "type": "overloaded_error", "message": "No destination of this router satisfies its privacy requirements." } }` |

An orchestrator says `this orchestrator` instead of `this router`. No upstream call is made and no usage record is written; the trace has the evidence.

When some destinations are eligible but a fallback would have gone to an ineligible one, the client gets the failure of the last eligible attempt, not a call to the ineligible model.

## Seeing eligibility

For one router, the diagnostics show the requirements in force (router, profile, effective) and, per destination (candidate models, routing model, guardrail models, semantic-intent model), whether it is eligible, why not, and the claims behind it, including their origin (`connection` or `model`) and whether they expired.

- Dashboard: the router's Routing tab, [Privacy](../dashboard/routers.md#privacy).
- CLI: [`routerly router privacy show`](../cli/commands.md#privacy---routerly-router-privacy).
- API: [`GET /api/routers/:id/privacy`](../api/management.md#get-router-privacy).

## Limits

- **Declared, not verified.** Eligibility is only as good as the claims. Routerly does not check them against the provider.
- **Aggregators and proxies.** A connection to a service that forwards to other providers (OpenRouter, OmniRoute, a `custom` endpoint) can reach many backends with different terms and regions. Routerly infers nothing from the provider name; declare a claim only if you can vouch for every backend you route to through it, otherwise leave it unknown.
- **Passthrough raw-forward.** A passthrough router can forward a request to `api.openai.com` or `api.anthropic.com` with the client's own credential. Routerly cannot see that plan, region or retention, so with any requirement active the raw-forward is refused (`passthrough_unverifiable`). Requirements on a passthrough router restrict it to its real models.
- **Region is exact.** There is no hierarchy: `eu-west-1` does not satisfy `eu`. Use the codes you declared.
- **No check at save time.** A router whose models are all ineligible can be saved; metadata also expires over time. Use the diagnostics.
- **Local processing.** Optimizers, the semantic cache and `/v1/models` send no content to a provider and are not affected.

## Permissions

No new permission. Connection claims need `connections:manage`, a model override `model:write` (or `connections:manage` through `/api/instances`), router requirements `router:write`, profile requirements `profiles:manage`. The diagnostics need `router:read`. A role that can set router requirements but not `connections:manage` cannot change the claims.
