---
title: Experiments
sidebar_position: 13
---

# Dashboard: Experiments

The Experiments section runs A/B tests that split live traffic across whole
routers. See [Concepts: Experiments](../concepts/experiments.md) for what a
variant is, how the rotation picks one, and how the numbers are computed.

Navigate to `/dashboard/routers/experiments`. Experiments are the third tab of
the **Routers** section, next to Routers and Profiles; the tab appears when
your role has `experiments:read` and the module is on. Old `/dashboard/experiments`
links redirect to the new address.

---

## Experiments list

![The experiments list: name and description, the variants each one compares, rotation and creation date](../assets/screenshot-experiments.png)

| Column | Description |
|--------|-------------|
| **Name** | A link to the experiment, with its description underneath when it has one, plus a `No token` badge when no client can reach it yet |
| **Variants** | What the test compares, by name: each variant's label, or the router it routes to when it has none |
| **Rotation** | How traffic is split: Sticky per session, Random with weights, Round robin |
| **Created** | Creation date |

The counter on the left shows how many experiments there are.

The row actions are **Token** (opens the token tab, `experiments:read`),
**Edit** and **Clone** (`experiments:manage`), and **Delete** (`experiments:manage`).
Clone opens its own page (`/dashboard/routers/experiments/new/clone?base=<id>`), the same page as router Clone:
the name is proposed as «Copia di X» (translated, counting up « 2», « 3» while taken) and can be edited, a line says
what is copied (description, rotation, sticky key, variants with their routers and weights, judge and minimum samples)
and what is not (existing tokens, judge scores, results), and the copy gets a new token, shown once with **Go to
experiment**, which opens the copy. Variants and judge of the copy are changed afterwards on the copy's Configuration
tab. With a missing permission (or a router or judge model the source uses that no longer exists) the page says why
and nothing is written. The same **Clone** button is in the header of an experiment's detail page. Both show only with
`experiments:manage` (admin and operator; read-only users and tokens without it do not see them, and opening the
address anyway gives a disabled Clone that names the permission). The page calls only `POST /api/experiments/:id/clone`.
Clicking anywhere else on a row opens that experiment.

Deleting asks for confirmation and warns that the experiment's tokens stop
working immediately.

**New experiment** opens the same form as the Configuration tab, on an empty
experiment. It requires `experiments:manage`.

Without `experiments:read` the page renders an explicit "no permission"
state rather than an empty list.

---

## Experiment detail

Opening an experiment shows its name and id, with three tabs.

### Configuration tab

The whole design of the test, and the form used to create one.

**Basics**

| Field | Notes |
|-------|-------|
| **Name** | Required |
| **Description** | Optional, what the test is trying to settle. Shown in full under the name in the list |
| **Minimum calls per variant** | Below this the Metrics tab marks the comparison as not conclusive. Defaults to 30 |

**Traffic split**

**Rotation** offers the three strategies, each with its own one-line
explanation shown under the field. Choosing **Sticky per session** reveals
**Sticky on**, which decides what identifies "the same caller".

**Variants**

One row per arm: the **router** (searchable, required), an optional **label**
shown in place of the router name, and, when the rotation is weighted, a
**weight**. The weight field shows the resulting share as a percentage, live,
so `70` / `30` reads as 70% / 30% while you type. Rows can be added and
removed; a test needs at least two.

**Judge**

Off by default. Enabling it reveals:

| Field | Notes |
|-------|-------|
| **Judge model** | A chat model that receives traffic; a saved one that receives none stays, with a warning |
| **Criteria** | Free text, one per line, they go into the judge's prompt |
| **Share of calls judged (%)** | Percentage of the experiment's calls to score, default 100 |

Every judged call is an extra model call on your own bill, which is why the
share exists.

Every field stays editable for the whole life of the experiment, including one
already serving traffic. Redesigning a test that already has traffic mixes two
different measurements under one set of numbers, so narrow the Metrics window
to the period after the change.

Creating an experiment returns its first token once, in a green panel with a
Copy button. It is not shown again.

Tokens of an experiment can be assigned to a user, like router tokens (see
[User of a token](routers.md#user-of-a-token)): the **User** field is on the new-token page and on the **Edit**
page opened from the pencil icon of the Token tab (`experiments:manage`; choosing also needs `user:read`). The
list shows the user's email next to the token.

Without `experiments:manage` the form is read-only and the save button is
hidden.

### Metrics tab

One row per variant, over the selected window.

The window is chosen with the same date range picker the
[Overview](overview.md) and [Usage](usage.md) pages carry: the same presets
(today, yesterday, last 7 days, this month, and so on), a custom from/to
range, and **All time**, which is the default here since an experiment is
usually read over its whole history. The counter on the left shows how many
calls the window measured.

Only completion calls made with the **experiment token** are counted. Calls
made with a router token, even the token of a router that is one of the
variants, are not part of the experiment; the line above the table says so.

The table carries the whole comparison. The better figure of each pair is
highlighted (cheaper per call, faster, higher judge score) and the percentage
under a value is its distance from the best arm.

| Column | Description |
|--------|-------------|
| **Variant** | Label with the router it routes to underneath, and a `Low sample` badge below the minimum |
| **Calls** | Client calls the variant served |
| **Share** | That variant's percentage of the calls measured in the window |
| **Errors** | Failed calls, with the rate |
| **Tokens in / out** | Prompt and completion tokens the variant consumed |
| **Cost** | USD across those calls |
| **Cost / call** | Average per call. **—** for a variant with calls included in a subscription: it is never the best value and never the reference of a gap. **Cost** reads **Included in the subscription** or **the amount + subscription** |
| **Avg latency** | Mean end-to-end latency |
| **p95** | 95th percentile latency |
| **TTFT** | Mean time to first token on streamed calls, blank if none were streamed. A second line, `answer N ms`, gives the mean time to the first answer token when it differs |
| **Judge score** | Mean judge verdict out of 10, with the judged-call count next to it |

![Metrics of an experiment: calls, share, cost, latency and judge score per variant](../assets/screenshot-experiment-metrics.png)

The best value in **Cost / call**, **Avg latency** and **Judge score** is
highlighted in the accent colour. A tie highlights nothing, and a column with
fewer than two comparable values highlights nothing. Under every other value
of those three columns a percentage reads its distance from the best variant,
so a losing arm says how much it loses by.

A variant with no call in the window shows `—` in **Tokens in / out**,
**Cost**, **Cost / call**, **Avg latency**, **p95** and **TTFT**, and carries
no percentage gap: nothing was measured, and a zero would read as a result.
**Calls** and **Errors** show `0`. **Judge score** keeps the running average
described below, or `—` when nothing was judged.

:::note the judge score ignores the window
The judge keeps a running average per variant on the experiment itself, not a
score attached to each call, so **Judge score** and its call count cover the
experiment's whole life whichever window you pick. Every other figure on this
tab is measured over the window. That is why the judged-call count can be
higher than the calls measured in a narrow window.
:::

While any variant is below the minimum, a line above the table reads "Not
conclusive yet" and names the threshold.

With no calls measured in the window, the table is replaced by an empty state
that explains the counting rule above and offers the next step:

- when the window is narrower than the whole history, **Show all time**
  reloads the metrics over every call;
- when it already covers the whole history, **Open the experiment token**
  leads to the [Token tab](#token-tab), the token clients must use.

If the experiment has records the comparison does not count (the API's
`uncountedRecords`: embeddings, audio, images, rerank, internal routing and
guardrail calls, or records with no variant), a note under the explanation
says how many. The CLI (`routerly experiments metrics`) prints the same rule
and the same count.

![Metrics tab with no calls measured: counting rule, uncounted records and the next step](../assets/screenshot-experiment-metrics-empty.png)

An experiment without variants keeps its one-line empty state.

### Token tab

The tab opens with the base URL to point a client at, with a Copy button: it
is this instance's own address plus `/v1`, the same one routers use.

The tokens clients call to reach the experiment. Same shape as a router's
tokens: only the first characters of each are ever shown again, with its
creation date and last use. **Never used** means no call with the token has been
recorded on this installation, not that it is lost or should be revoked.

**New token** opens its own page (the tab never holds a form), the twin of a
router's new token page without labels, scopes and tags: choose **Generate
automatically** (the default) or **Enter a value**, checked as you type with
the same rule and messages as a router token (see
[Creating a token](routers.md#creating-a-token)); a value already in use is
refused under the field without losing what you typed. After **Create token**
the raw value is shown once, with a Copy button, and **Done** returns to the
tab. Creating a token needs `experiments:manage` (admin, operator): without it
the button is not shown and the page, opened directly, is read-only with a
note naming the permission. **Revoke**
deletes a token after confirmation, and any client still using it starts
failing immediately.

A client calls the experiment exactly like a router: same base URL, this
token in place of a router token. Each request lands on one variant and is
billed to that variant's router.

---

## Surfaces

- Concepts: [Experiments](../concepts/experiments.md)
- CLI: [`routerly experiments`](../cli/commands.md#routerly-experiments)
- API: [Experiments](../api/management.md#experiments)
