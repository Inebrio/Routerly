---
title: Spend groups
sidebar_position: 14
---

# Dashboard: Spend groups

A spend group is one ceiling shared by several routers: organisation > team.
See [Budgets & Limits](../concepts/budgets-and-limits.md#spend-groups-organisation-and-team-budgets)
for what a group counts and blocks.

Navigate to `/dashboard/spend-groups`. The **Spend groups** entry appears in the
sidebar when your role has `spend-groups:read`. It is a separate entry, like
Experiments, because a group spans routers and belongs to none of them.

## List

The page opens with a short explanation (always visible) of what groups are for:
gather the routers of a team, a project or an API key under one shared ceiling.
With no groups, the empty state offers **Create the first group** (needs
`spend-groups:manage`). Used cost is shown as money (`$12.35`).

Groups appear parent first, children indented. Per group: name and description,
the routers in it, and each limit with what is used so far. A limit that is
reached shows a **Limit reached** badge (text, not only colour).

| Action | Permission |
|--------|------------|
| See the list | `spend-groups:read` |
| **New spend group**, **Edit**, **Delete** (buttons on each row) | `spend-groups:manage` |

Without `spend-groups:manage` the create, edit and delete buttons are not shown;
the group name still opens its page, read-only.
Deleting a group asks for confirmation and says when child groups move up.

## Create and edit

**New spend group** opens `/dashboard/spend-groups/new`; **Edit** or the group
name opens the group's own page (`/dashboard/spend-groups/<id>`) with the form:

| Field | Description |
|-------|-------------|
| **Name** | Required, unique (case-insensitive) |
| **Description** | Optional |
| **Parent group** | Optional; the groups below the one you edit are not offered |
| **Routers** | Plain routers not already in another group. Orchestrators and Passthrough routers cannot join |
| **Limits** | The shared limit editor: metric, period or rolling window, value |

**Save** returns to the list. Leaving the page with unsaved changes asks for
confirmation. The service refuses a cycle, a duplicate name and a router
already in another group, and the message is shown under the form.

## CLI and API

`routerly spend-groups` ([CLI](../cli/commands.md#routerly-spend-groups)) and
`/api/spend-groups` ([API](../api/management.md#spend-groups)) do the same.
