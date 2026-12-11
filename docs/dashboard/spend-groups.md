---
title: Spend groups
sidebar_position: 14
---

# Dashboard: Spend groups

A spend group is one ceiling shared by several routers: organisation > team.
See [Budgets & Limits](../concepts/budgets-and-limits.md#spend-groups-organisation-and-team-budgets)
for what a group counts and blocks.

The page has two tabs, one URL each: **Groups** (`/dashboard/spend-groups`) and
**Limits** (`/dashboard/spend-limits`).

Navigate to `/dashboard/spend-groups`. The **Spend groups** entry appears in the
sidebar when your role has `spend-groups:read`. It is a separate entry, like
Experiments, because a group spans routers and belongs to none of them.

## Groups tab

The page opens with a short explanation (always visible) of what groups are for:
gather the routers of a team, a project or an API key under one shared ceiling.
With no groups, the empty state offers **Create the first group** (needs
`spend-groups:manage`). Used cost is shown as money (`$12.35`).

Groups appear parent first, children indented. Per group: name and description,
the routers in it, and each limit with what is used so far. A limit that is
reached shows a **Limit reached** badge (text, not only colour).

| Action | Permission |
|--------|------------|
| See the list, **Trend** (button on each row) | `spend-groups:read` |
| **New spend group**, **Edit**, **Delete** (buttons on each row) | `spend-groups:manage` |

Without `spend-groups:manage` the create, edit and delete buttons are not shown;
a row click and the group name still open the group's page.
Deleting a group asks for confirmation, says when child groups move up and how
many spend limits naming the group are left without effect.

A click on a row, Enter on a focused row or the group name opens the group's page.

## Group page

`/dashboard/spend-groups/<id>` (`spend-groups:read`) shows the spend trend of the
group first, then its routers, its parent group and its sub-groups (both
linked). Every figure comes from `GET /api/spend-groups/:id/dashboard`
([API](../api/management.md#spend-groups)). Nothing is folded away.

With one or more limits, the first one is shown and a selector switches between
them; the window is that of the limit. A group without limits shows the spend and
the calls of a period you pick (**This month** by default, in UTC like the budget
windows; there is no "All time").

| Part | What it says |
|------|--------------|
| **Used** | Consumption against the limit and its percentage. Calls without a known price are counted apart as `n/a`; a limit fed only by subscription calls says so |
| **Remaining** | What is left before the group is blocked |
| **Resets** | When the window resets (your local time), or that a rolling window never does, or that no session is running |
| **Pace** | On track, over pace, limit reached or not estimated (with the reason). The estimate at reset is linear; over pace also says when the limit would run out |
| Chart | Cumulative consumption over the window (UTC), the limit as a dashed line and the projection to the reset |
| Ranking | By router, model, token and, with sub-groups, group: calls, share of the limit's unit, errors, tokens and cost. Per-token figures need `report:read` |

A window without calls keeps the figures and says so in place of chart and
ranking. A group with no routers, of its own or in a sub-group, invites you to
add one. A user limited to some routers sees a note: ranking and totals count
only those routers, the limit counts the whole group. Removed routers and tokens
are named as removed, never by id. In the list and on this page a router you
cannot see (no `router:read`, or not assigned to you) is counted, not named.

| Action | Permission |
|--------|------------|
| Open the page (row click, group name, **Trend** button on each row and on the edit page) | `spend-groups:read` |
| Per-token ranking | `report:read` |
| Router names and links to a router | `router:read` |
| **Edit**, **Delete** | `spend-groups:manage`; deleting returns to the list |

The page is the dashboard counterpart of the router **Dashboard** tab (figure
cards, chart) and of the **Usage** ranking, which shares its table.

## Create and edit

**New spend group** opens `/dashboard/spend-groups/new`; **Edit** opens
`/dashboard/spend-groups/<id>/edit`, with the form:

| Field | Description |
|-------|-------------|
| **Name** | Required, unique (case-insensitive) |
| **Description** | Optional |
| **Parent group** | Optional; the groups below the one you edit are not offered |
| **Routers** | Plain routers not already in another group. Orchestrators and Passthrough routers cannot join |
| **Limits** | The shared limit editor: metric, period or rolling window, value |

**Save** returns to the list after a creation, to the group's page after an edit
(so do **Cancel** and **Back**). Leaving the page with unsaved changes asks for
confirmation. The service refuses a cycle, a duplicate name and a router
already in another group, and the message is shown under the form.

## Limits tab

Every ceiling in one table, with what is used so far and when it resets:

| Origin | What it is | **Edit** opens |
|--------|------------|----------------|
| Spend limit | A limit on a user, a model for a user, or either inside a group | its own page |
| Group ceiling | The limits of a spend group | the group's edit page |
| Model limit, all routers | A model's limits that apply on every router | the model page |

Ceilings of groups and models are edited only on their own page. A reached limit
shows **Limit reached**. The table can be filtered by user and by model and is
paged at 25 rows.

A limit whose user, model or group was deleted stays in the list with the badge
**deleted**. It has no effect and is removed by hand.

**New limit** and **Edit** open a page with **User**, **Model** and **Limits**;
**Spend group** is under **Advanced settings**. A limit needs a user, or a model
together with a group, or a user with either of them. A user limit counts the
requests made with the tokens assigned to that user; requests without a user are
not counted. Limits do not apply to passthrough routers.

| Action | Permission |
|--------|------------|
| See the list | `spend-groups:read` (model limit rows also need `model:read`) |
| **New limit**, **Edit**, **Delete** | `spend-groups:manage` |
| Pick a user / a model in the form | `user:read` / `model:read` |
| **Edit** on a model limit row | `spend-groups:manage` and `model:write` |

Without `spend-groups:manage` no edit control is shown and the limit's page is
read-only.

## CLI and API

`routerly spend-limits` ([CLI](../cli/commands.md#routerly-spend-limits)) and
`/api/spend-limits` ([API](../api/management.md#spend-limits)) cover the limits.

`routerly spend-groups` ([CLI](../cli/commands.md#routerly-spend-groups)) and
`/api/spend-groups` ([API](../api/management.md#spend-groups)) do the same.
