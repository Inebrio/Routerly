<div align="center">
  <img src="docs/logo.svg" width="96" alt="Routerly" />
  <h1>Routerly</h1>
  <p><strong>Self-hosted LLM gateway. You decide what "best model" means.</strong></p>
  <p>
    <a href="https://github.com/Inebrio/Routerly/releases"><img src="https://img.shields.io/github/v/release/Inebrio/Routerly?style=flat-square" alt="Release" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue?style=flat-square" alt="License: AGPL-3.0" /></a>
    <a href="https://hub.docker.com/r/inebrio/routerly"><img src="https://img.shields.io/docker/pulls/inebrio/routerly?style=flat-square&label=Docker%20pulls" alt="Docker pulls" /></a>
  </p>
</div>

- **One endpoint.** Your app talks to Routerly with the OpenAI or Anthropic SDK. Only the base URL changes.
- **You decide.** Combine routing policies (cost, speed, health, quality, your own mix) to rank the models behind each router.
- **You see every choice.** Each call stores a decision trace: which models were candidates, how each policy scored them, why one answered.

![A decision trace: two candidate models, scores per policy, the ranking and the result](docs/assets/decision-trace.png)

[Quick proof](#quick-proof) · [Recipes](#three-recipes) · [Clients](#works-with-your-clients) · [Who it is for](#who-it-is-for) · [How it works](#how-it-works) · [Benchmark](#benchmark) · [Comparison](#how-it-compares) · [Limits](#known-limits) · [Help the project](#help-the-project) · [License](#license)

---

## Quick proof

```bash
curl -fsSL https://www.routerly.ai/install.sh | bash -s -- --version v0.6.1   # Windows: see Installation
# open http://localhost:3000/dashboard once and create the admin account
routerly auth login --url http://localhost:3000 --email you@example.com
routerly model add --id gpt-5-mini --provider openai --api-key "$OPENAI_API_KEY" --input-price 0.25 --output-price 2
routerly model add --id gpt-5-nano --provider openai --api-key "$OPENAI_API_KEY" --input-price 0.05 --output-price 0.4
routerly router create --name "My App"                          # prints the router token sk-rt-…, once
routerly router model add "My App" gpt-5-mini && routerly router model add "My App" gpt-5-nano
routerly router routing policy enable "My App" cheapest && routerly router routing policy enable "My App" health
curl localhost:3000/v1/chat/completions -H "Authorization: Bearer sk-rt-…" -H 'content-type: application/json' \
  -d '{"model":"auto","messages":[{"role":"user","content":"Say ok"}]}'
```

The request is answered by `gpt-5-nano`, the cheaper candidate. Open **Usage › the call › Trace log** in the dashboard to see why, as in the image above. The same data is returned by `GET /api/usage/:id` (field `trace`). Prices are required: without them `cheapest` cannot tell models apart.

Optional llmlingua-2 optimizer: needs a glibc host (its `onnxruntime-node` backend does not load on the Alpine-based Docker image; Routerly then reports it unavailable, see [Optimizers](docs/concepts/optimizers.md#llmlingua-2)).

Docker, update channels and building from source: [Installation](docs/getting-started/installation.md). Longer walkthrough: [Quick Start](docs/getting-started/quick-start.md).

If it worked, a [star on GitHub](https://github.com/Inebrio/Routerly) helps other people find the project.

---

## Three recipes

Each recipe is a set of policies on one router. Policies are combined into one ranking; the highest score answers. All thirteen are described in [Routing](docs/concepts/routing.md).

**Cost.** Cheapest model that is healthy.
```bash
routerly router routing policy enable "My App" cheapest
routerly router routing policy enable "My App" health
```
Trace: the cheapest candidate scores 1.00, the others less; `health` keeps a failing model out of the top.

**Speed and continuity.** Fastest model, away from rate-limited or failing ones.
```bash
routerly router routing policy enable "My App" performance
routerly router routing policy enable "My App" rate-limit
routerly router routing policy enable "My App" health
```
Trace: `performance` scores from observed latency, so it needs some traffic before it separates candidates.

**Quality.** Respect the model the client names, break ties on price.
```bash
routerly router routing policy enable "My App" model-preference --config '{"bonus":0.8}'
routerly router routing policy enable "My App" cheapest
```
Trace: a client asking for `gpt-5-mini` gets it (0.60 against 0.33 for the cheaper candidate); a client sending `auto` gets the cheapest.

---

## Works with your clients

Routerly serves the OpenAI (`/v1/chat/completions`, `/v1/responses`) and Anthropic (`/v1/messages`) formats. Use the router token as the API key.

```python
from openai import OpenAI
client = OpenAI(base_url="http://localhost:3000/v1", api_key="sk-rt-…")
client.chat.completions.create(model="auto", messages=[{"role": "user", "content": "Hello"}])
```

```python
import anthropic
client = anthropic.Anthropic(base_url="http://localhost:3000", api_key="sk-rt-…")
client.messages.create(model="auto", max_tokens=256, messages=[{"role": "user", "content": "Hello"}])
```

Documented setups: OpenAI and Anthropic SDKs, Open WebUI, LangChain, LlamaIndex, Cursor, Continue.dev, LibreChat, OpenClaw, plain `curl`. Steps for each: [Integrations](docs/integrations/overview.md). Providers: [Providers](docs/concepts/providers.md), including OmniRoute as a built-in provider ([guide](docs/guides/omniroute.md)) and GitHub Copilot (unofficial integration, [guide](docs/guides/github-copilot.md)). Capabilities per provider, verified by a fixed conformance suite: [Provider compatibility](docs/reference/provider-compatibility.md). To keep automatic routing inside one provider's models: [One-provider routing](docs/guides/single-provider-routing.md).

**Comparing prices.** To compare offers of the same model across providers use **Models › Discover** (search, provider filter, sort by price), `routerly model discover` or the API; Routerly does not group offers automatically. How to read catalog, custom and effective prices, and when two offers are not the same: [Compare prices across providers](docs/guides/compare-model-prices.md).

---

## Who it is for

- **Developers.** One local endpoint for every provider, a trace for every decision, no database to run.
- **Small teams.** A router per app or tenant, each with its own token and spend limit. Roles and permissions decide who changes what.
- **Organizations.** Audit log, guardrails, PII scrubbing (redaction of e-mail, phone, card, SSN, IBAN and custom patterns, streaming included, plus a reversible mode that restores the values in the answer on `release/0.6.1`; [what is covered](docs/guides/pii-protection.md)) and notifications on every request. Single sign-on with OIDC and group mapping to roles and routers is available ([guide](docs/guides/single-sign-on.md)); organization-wide budgets are not available yet (see [Known limits](#known-limits)).

---

## How it works

Routerly sits between your applications and your providers.

1. A request arrives on the OpenAI or Anthropic endpoint with a router token.
2. The router's policies filter and score the models attached to it.
3. The top candidate gets the request; on a provider error the next one is tried.
4. The provider's response goes back unchanged. Routerly adds no header and no field.
5. The call, its cost and its trace are stored.

Payload changes happen only when you switch them on: PII scrubbing, guardrail steering, token optimizers, context compaction (the compactor), response rewrite (see [Response rewrite](docs/guides/response-rewrite.md)). Configuration lives in JSON files under `~/.routerly/`. Prompts reach the providers you configured: a self-hosted gateway does not keep requests on your machine when the model is remote. See [Compactor](docs/concepts/compactor.md).

Details: [Architecture](docs/concepts/architecture.md), [Routers](docs/concepts/routers.md), [Budgets](docs/concepts/budgets-and-limits.md), [Security policies](docs/concepts/security.md), [Dashboard](docs/dashboard/overview.md), [CLI](docs/cli/commands.md), [API](docs/api/overview.md).

---

## Benchmark

Source: [routerly-benchmark](https://github.com/Inebrio/routerly-benchmark), `Benchmark_Report/REPORT.md`, campaign of April 2026 (Routerly version not recorded in the report). Baseline: Claude Sonnet 4.6 used directly. Router: DeepSeek Chat for most questions, Sonnet for about 10% (LLM routing policy). 10 seeds, 20 questions per seed on MMLU and HumanEval. Run by the Routerly author.

| Dataset | Accuracy, Routerly | Accuracy, baseline | Accuracy change | Cost change |
|---|---|---|---|---|
| MMLU | 83.5% | 86.5% | −3.0 points | −20% |
| HumanEval | 95.0% | 97.0% | −2.0 points | −17% |
| BIRD | 49.5% | 55.5% | −6.0 points | −6% |

Cheaper does not mean as accurate: every saving above comes with an accuracy loss. Not measured: latency added by Routerly, baselines other than Sonnet in this table, non-English prompts, your own workload.

---

## How it compares

Verified on 2026-11-11 against each project's public documentation (links in the last row). Cells state what the source says, and "not stated" where it is silent.

| | **Routerly** | **LiteLLM** | **Bifrost** | **Portkey** gateway | **OpenRouter** |
|---|---|---|---|---|---|
| Self-hosted | yes | yes | yes | yes (hosted option exists) | no, hosted service |
| License | AGPL-3.0 | MIT, plus paid Enterprise features (SSO/SAML, audit logs) | Apache-2.0 | MIT | not applicable |
| Needs a database | no, JSON files | yes, Postgres | not stated | not stated | not applicable |
| Anthropic `/v1/messages` | yes | not stated | yes (`/anthropic`) | Anthropic listed as provider | not stated |
| Routing | 15 composable policies, profiles, orchestrators | load balancing, fallbacks, retries | failover, key and provider load balancing | fallbacks, retries, weighted load balancing | sort by price, throughput or latency; fallbacks on |
| Budgets | per model, router, token | per key, team, user, tag | virtual keys, teams, customers | not stated | not stated |
| Guardrails | rules, judge, PII | content filters, PII masking | enterprise offering | 40+ prebuilt checks | not stated |
| MCP | tool gateway (HTTP and stdio servers; gateway secrets with call limits; call log) and management server | tool gateway | client and server | separate MCP gateway | not stated |
| SSO | OIDC and OAuth 2.0: Entra ID, Google Workspace, Keycloak, Okta, Cognito, Azure AD B2C, GitHub or any OIDC provider, several at once (group mapping to roles and routers) | Enterprise | OAuth/OIDC, enterprise | not stated | not stated |
| Published latency overhead | none | not stated | 11 µs at 5k RPS (own benchmark) | not stated | not stated |
| Source | this repo | [docs](https://docs.litellm.ai/docs/simple_proxy) | [repo](https://github.com/maximhq/bifrost) | [repo](https://github.com/Portkey-AI/gateway) | [docs](https://openrouter.ai/docs/features/provider-routing) |

**When to pick something else.** Pick Bifrost if published gateway overhead is your deciding figure. Pick LiteLLM if you need team budget management today. Pick OpenRouter if you want one hosted account and no server to run. Pick Portkey if you want its prebuilt guardrail library.

---

## Known limits

- SSO is OIDC and OAuth 2.0 (authorization code + PKCE) plus LDAP bind: no SAML; Active Directory is not tried on a real domain controller; Google, Entra, Okta, Cognito, B2C and GitHub are tested with servers that follow their specifications and with Keycloak, not with real provider accounts, and no provider callback for removed users (the SSO session can be refreshed for 12 hours by default after the provider login, then the provider decides again; delete the account in Users to close it at once).
- No organization or team budgets. A team is a router with its tokens. Budget groups are under verification.
- PII scrubbing in `redact` mode is one-way: values are not restored in the response. It covers 5 built-in entities and custom regex on string message content, request and response, streaming and not; array content, tool calls and extra choices are not scanned in that mode ([coverage matrix](docs/concepts/security.md#coverage)). The `reversible` mode (restores values, covers array text parts and tool-call arguments) is on `release/0.6.1`, not in a published release yet.
- No published measure of the latency Routerly adds.
- The JSON audit log keeps 10,000 entries or 90 days.
- No proof of high-availability deployments: one instance, JSON files.
- Prompts sent to remote providers leave your network.

---

## Help the project

- **Try it and report what breaks.** Open an [issue](https://github.com/Inebrio/Routerly/issues/new/choose) with the Routerly version (`routerly --version`), how you installed it, your OS, the steps to reproduce and the error or log lines. Remove API keys and router tokens first.
- **Share your setup.** Tell us in [Discussions](https://github.com/Inebrio/Routerly/discussions) which client you connect and which policies you combine. Real configurations decide what we test next.
- **Star the repository** if Routerly is useful to you.
- **Contribute code or docs.** Start from [CONTRIBUTING.md](CONTRIBUTING.md).

---

## License

[AGPL-3.0](LICENSE). Draft summary, to be read with the license text: sending requests to Routerly does not by itself change the license of your application. If you modify Routerly and let others use the modified version over a network, you must offer them its source. For a commercial license: carlo.satta@routerly.ai.

Documentation: [doc.routerly.ai](https://doc.routerly.ai). Security reports: [SECURITY.md](SECURITY.md). Contributing: [CONTRIBUTING.md](CONTRIBUTING.md).
