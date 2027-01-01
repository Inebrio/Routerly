---
title: Routers
sidebar_position: 4
---

# Routers

A **Router** is an isolated workspace inside Routerly, and the entity your
application authenticates against. Every Router has a `kind` — `router`,
`orchestrator`, or `passthrough` — that decides what it targets. This page
covers the default `router` kind; see [Concepts: Architecture](./architecture.md#router-orchestrator-passthrough)
for what distinguishes the three, and [Concepts: Routing](./routing.md) for
how policies pick a model.

A `router`-kind Router has:

- Its own **API tokens** that your applications use to authenticate
- Its own **routing configuration** (which models to use and in what order)
- Its own **budget limits** (optional)
- An optional [call configuration](./call-configuration.md): effort, max output tokens and verbosity chosen by request complexity
- Optional [privacy requirements](./privacy.md): only destinations that declare the retention, training and region you need serve it
- Its own **usage logs**
- A set of **members** with specific roles (for dashboard access)

---

## Creating a router

### CLI

```bash
routerly router create --name "My App"
routerly router model add "My App" gpt-5-mini
routerly router model add "My App" claude-haiku-4-5
```

A Router is created empty. Target models are attached one at a time, so each one can carry its own routing guidance (read by the LLM routing policy, never sent upstream).

To keep a router on one provider's models, see [Route automatically within one provider](../guides/single-provider-routing.md).

### Dashboard

1. Open **Routers** in the sidebar
2. Click **+ New router**
3. Fill in the Router name and, if the default of 30000 ms does not fit, the TTFT timeout
4. Click **Create**, then open the **Routing** tab to add target models

---

## Router tabs

Each Router in the dashboard has tabs, including:

### Dashboard

The landing tab: what routing saved against the Router's own target models, latency and TTFT, tokens with the share served from cache, traffic distribution and reliability.

### General

Shows the Router name, the TTFT timeout, and the connection snippet (base URL and a masked token) ready to copy into your code. For an Orchestrator or a Passthrough router this tab also shows the kind-specific fields (candidates, or the `/passthrough/<slug>` base URL).

For a Router kind, **Advanced settings** also holds two limits, both off by default: **Inhibit rewriting the cached part** (the optimizers keep the part of the conversation already sent to a provider with prompt cache, and the compactor waits for the context limit before rewriting it; needs `optimizers:manage`, see [Prompt cache](./optimizers.md#prompt-cache)) and **Inhibit serving a costlier model** (the model the client asks for becomes a [price ceiling](./routing.md#no-promotion-beyond-the-requested-model)). They are stored as `inhibitCacheRewrites` and `inhibitCostlierModels`: nothing is inhibited until somebody sets one. Advanced settings opens by itself when one of them is on.

For a Router kind, the setting `auxiliaryRequests` chooses the model that serves the auxiliary requests of a client (title, summary and the like): the model the client asked for, or dedicated chat models in order, the rest being reserves. It is off by default and is set in the dashboard (router **General** tab, **Accessory requests without AI routing**), with the API, the CLI (`router edit --auxiliary-requests`) or MCP (`set_auxiliary_requests`).

### Orchestrator

Only shown on an `orchestrator`-kind Router: the priority-ordered list of candidate routers it forwards to (drag to reorder in the dashboard — the position determines tie-break priority, there is no separate weight). See [Concepts: Architecture](./architecture.md#router-orchestrator-passthrough). Each candidate applies its own guardrails, PII policies, optimizers and rewrite to the requests it serves and to the answers it gives, with its own switches (see [Security: orchestrator candidates](./security.md#orchestrator-candidates-rout-943)).

### Routing

Configure which models the Router can use and in what order. Add routing policies to the list, reorder them with the drag handle or the up/down buttons (they run from top to bottom), and set their parameters. For an Orchestrator this tab holds only what orders its candidate routers (ranking algorithm, the five [policies it supports](./routing.md#orchestrator)) and the privacy requirements, with no profile choice and no model list. A Passthrough router gets the model list and an **Exceptions** card instead of policies (see [Concepts: Architecture](./architecture.md#passthrough-exceptions)). See [Concepts: Routing](./routing.md) for details.

### Tokens

Manage the Bearer tokens used to authenticate API calls. Each token can have per-token budget limits that stack on top of the Router-level limits. Saving a Router never issues a token: a Passthrough router that gets real target models (besides its fixed pass-through entry) needs one that you create, here, with the CLI or with the API. Only a Passthrough router created with a real model receives a first token, shown once by the creation itself. All tokens of a Passthrough router are revoked when a save removes its last real model; no other save touches them.

**Never used** on a token means that no call with it has been recorded on this installation. It does not mean that the token is lost or should be revoked.

**Creating a token:**

1. Click **+ New token**
2. Give it a name (e.g. `production`, `staging`, `ci`)
3. Optionally configure per-token limits
4. Click **Create** — the token value is shown **once only**

**Per-token limits** allow you to cap spending for individual applications or environments independently of the Router-level budget.

### Users

Assign dashboard users to this Router and control what they can see and do. Available Router-scoped roles: `viewer`, `editor`, `admin`. See [Dashboard: Users & Roles](../dashboard/users-and-roles.md).

### Usage

Not a tab of its own: the **Usage** button in the page header opens the Usage page filtered on this Router, with its columns, filters, live refresh and trace view. See [Dashboard: Routers](../dashboard/routers.md#usage).

---

## How a request reaches a router

There is one set of proxy paths, `/v1/...`, and no router prefix in the URL. The Router is resolved from the Bearer token: a Router token belongs to exactly one Router, so the token alone says which routing configuration, budgets and guardrails apply. (A Passthrough router's pass-through entry is the exception: it is resolved from the `/passthrough/<slug>/...` URL path instead, with no Routerly-issued token. A Passthrough router that also has real target models configured needs a Router token like any other Router — see [Concepts: Architecture](./architecture.md#passthrough-which-path-a-request-takes) — and requests to those models go through `/v1/...` with that token like any other Router's.)

To send traffic to a different Router, use that Router's token.

---

## Listing and removing routers

```bash
routerly router list
routerly router remove "My App"
```

:::warning
Removing a Router deletes all its tokens and budget configuration. Usage records in `usage.ndjson` are preserved for historical reporting.
:::

> **Timeout and streaming.** The router timeout applies per attempt. With `stream: true` it bounds the wait for the first chunk; without streaming the first byte is the whole response, so it bounds the full response time (Ollama models are always streamed upstream, so for them the timeout covers the first token even without streaming). On timeout Routerly moves to the next candidate. Set `--timeout 0` for slow non-streaming generations.
