---
title: Use OmniRoute as an upstream
sidebar_label: OmniRoute
sidebar_position: 6
---

# Use OmniRoute as an upstream

[OmniRoute](https://omniroute.online) is an open-source gateway that exposes many model providers behind one OpenAI-compatible endpoint. Routerly treats it as a source of models, like any other OpenAI-compatible provider: you register it as an `omniroute` connection (provider **OmniRoute** in the list), and routing, budgets, guardrails, roles and usage reporting apply to its models as usual.

## Prerequisites

- A running OmniRoute instance reachable from the Routerly service. OmniRoute needs Node.js `>=22.22.2 <23` or `>=24 <27`.
- An OmniRoute API key (created in the OmniRoute dashboard, Endpoints page). By default OmniRoute serves its API at `http://localhost:20128/v1`.
- Check it first: `curl -H "Authorization: Bearer $OMNIROUTE_KEY" http://localhost:20128/v1/models`.

## Create the connection

CLI:

```bash
routerly connections add --provider-id omniroute --label "OmniRoute" --api-key "$OMNIROUTE_KEY"
```

The endpoint defaults to `http://localhost:20128/v1`; pass `--endpoint` for another address. The key is optional if your instance runs without authentication.

Dashboard: **Connections › Add**, provider **OmniRoute** (under Self-hosted, with its own mark). The endpoint is filled in, edit it if needed, then add the API key.

Models created on this connection get the `omniroute/` ID prefix (for example `omniroute/auto` or `omniroute/auto/best-coding`); the part after the prefix is the model id OmniRoute receives. If the id is taken (a second OmniRoute connection), the form proposes `omniroute/auto_1`. A `custom` connection named `omniroute` (created before OmniRoute was a provider) becomes an `omniroute` connection at the first start of the service; its id, key, endpoint and model ids do not change (the `connections.json` file is backed up first).

## Add models

Routerly does not read OmniRoute's model list. The catalog that ships with Routerly lists OmniRoute's stable routing aliases (`auto` and the eleven `auto/*`); pick them from the list:

- Dashboard: the connection page shows **Import from the catalog**; choose the aliases you want. Or **Models › Add**, provider **OmniRoute**, **Preconfigured**, your connection, and choose the **Model** from the list.
- CLI: `routerly connections catalog omniroute` lists them, `routerly connections import omniroute auto auto/best-coding` imports them.

A specific id that depends on your OmniRoute (for example `ds/deepseek-v4-flash`) is not in the catalog: add it by hand, in the **Model** field (**Custom model**) or with the CLI. Routerly sends the part after the `omniroute/` prefix to OmniRoute, so `omniroute/auto` calls the OmniRoute alias `auto`:

```bash
routerly model add --id omniroute/ds/deepseek-v4-flash --provider omniroute --connection omniroute --price-untracked
```

## Price not tracked

OmniRoute aliases are virtual models without a price. Routerly stores them as **price not tracked** (the model has no `cost`), which is not the same as free (a price of `0`):

- the Models table and the connection page show «Not tracked», the CLI `untracked`;
- their calls have no cost: Usage and the Overview count them as «calls without a price» and leave them out of the cost totals instead of adding $0;
- the `cheapest` routing policy gives them a neutral score and marks them «price unknown» in the trace, so a router never sends everything to `omniroute/auto` just because it looks free;
- cost limits do not count their calls (token and request limits do).

To track what you pay, set the prices yourself on the model (`--input-price`, `--output-price` or the form fields); to go back, **Price not tracked** in the form or `--price-untracked`.

## Test the connection

After importing the aliases, use **Test** on a model (Models page or the connection page; bulk test on the selection). The result tells apart a OmniRoute that does not answer («Provider not reachable», with the endpoint that was dialled) from a key OmniRoute rejects («The provider rejected the key»). Note that OmniRoute 3.8.52 did not reject a wrong key on `/v1/chat/completions`, so on that version a wrong key cannot be told apart by Test.

## Model ids

OmniRoute's `/v1/models` can hold several hundred ids; list it yourself with the `curl` above. Use ids OmniRoute resolves unambiguously: an alias such as `auto` or `auto/best-coding`, or a provider-prefixed id such as `ds/deepseek-v4-flash`. A bare upstream id that several OmniRoute providers serve (for example `deepseek-chat`) is rejected by OmniRoute with a 400 `Ambiguous model` error.

A router chooses among its own target models; the `model` field of the client request does not select one.

## What OmniRoute returns differently

Routerly returns OmniRoute's response as received, so clients see these differences from a first-party provider:

- The response `id` is a UUID, not an OpenAI `chatcmpl-…` or Anthropic `msg_…` id (the streamed `/v1/messages` lane uses `msg_<uuid>`).
- The response `model` is the model OmniRoute actually used (for example `deepseek-v4-pro` when you called `auto`), not the id you requested.
- Reasoning models return `reasoning_content` next to `content`; streamed chunks carry `content: null` while reasoning.
- `usage` may include extra keys (`cached_tokens`, `reasoning_tokens`). Routerly records the prompt and completion tokens it reads from it.
- Errors keep OmniRoute's own body, for example `{"error":{"type":"invalid_request_error","code":"bad_request",…}}` with status 400 for an unknown model.

## Notes

- Streaming and non-streaming calls on both `/v1/chat/completions` and `/v1/messages` go through the generic OpenAI-compatible adapter.
- Secure the OmniRoute instance itself: by default it listens on all interfaces, and it did not reject a wrong key on `/v1/chat/completions` in the tested version (3.8.52) although `/v1/models` required one. Bind it to loopback or put it behind your network controls, and let only Routerly reach it.
