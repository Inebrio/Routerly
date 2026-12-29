---
title: Profiles
sidebar_position: 11
---

# Dashboard: Profiles

The Profiles page manages reusable configurations that any number of routers
can adopt. A profile comes in one of three kinds:

| Kind | What it bundles |
|------|-----------------|
| **Routing** | the ordered policy list and the selector |
| **Optimizer** | the ordered list of optimizer steps and which of them are enabled |
| **Security** | content guardrail rules and PII redaction policies |

A router can be assigned one profile per kind, independently: routing from a
profile, security custom, optimizer from another profile. See
[Routers](./routers.md#routing-tab) for the assignment controls.

Open **Router** in the sidebar and pick the **Profiles** tab (`/dashboard/routers/profiles`). Profiles has no sidebar entry of its own; the old `/dashboard/profiles` URLs redirect here.

![Profiles list with one tab per kind and the routing tab open](../assets/screenshot-profiles.png)

See [Concepts: Routing](../concepts/routing.md) for each routing policy's
behaviour and parameters.

---

## Profiles list

The page opens on three tabs, one per kind: **Routing**, **Optimizer**,
**Security**. Each tab shows how many profiles it holds and lists only those,
with a one-line reminder of what that kind configures. Routing is the tab the
page opens on.

| Column | Description |
|--------|-------------|
| **Label** | Display name of the profile |
| **Type** | `Built-in` (read-only) or `Custom` (user-created, editable) |
| **Configuration** | One-line summary of what the profile configures |
| **Version** | Increments by 1 on every edit |

A tab with no profiles shows a kind-specific empty state (for example
`No security profiles yet.`).

Routerly ships these built-in profiles:

- Routing: **Auto**, **Cheap**, **Fast**, **Coding**
- Optimizer: **Safe**, **Balanced**, **Aggressive**

Security ships no built-in profile. Guardrails and PII policies rewrite the
request, so a router never inherits them from a preset it did not choose: every
security profile is written by you, from scratch or by cloning one of your own.

Built-in profiles cannot be edited or deleted, so their row shows a **View**
(read-only) button instead of Edit. Custom profile rows show **Edit** and
**Delete** with `profiles:manage`. Every row has a **Clone** button with
`profiles:manage`.

Clicking a row opens the profile, in edit or view mode depending on the two
above: the same page **Edit** and **View** open. Clone and Delete stay on
their buttons.

Without `profiles:read`, the page shows a permission-denied empty state.
Without `profiles:manage`, every row is view-only and the create button is
hidden.

---

## Creating a profile

Each tab has its own create button, named after the kind it creates: **New
Routing profile**, **New optimizer profile**, **New security profile**. It
opens `/dashboard/routers/profiles/new?kind=<kind>`, one form per kind, headed the
same way. There is no kind to pick on the form: the three kinds share no
field beyond the label.

1. Enter a **Label**
2. Fill in the configuration (see the per-kind editors below)
3. Click **Create profile**

To create a profile of another kind, go back and use that tab's button: the
stored configuration shape depends on the kind, so an existing profile never
changes kind.

### Cloning

The **Clone** button on a list row opens the same form pre-filled with that
profile's configuration and a `<label> copy` label, on the source profile's
kind. Nothing is written until **Create profile** is clicked, so a clone can
be adjusted before it exists.

---

## Editing a profile

Click **Edit** on a custom profile row to open `/dashboard/routers/profiles/<id>`.
**Save profile** persists the change and bumps `version` by 1; **Cancel**
returns to the list without writing.

Built-in profiles open in the same page read-only: the fields are visible but
not editable and no save button is shown. Clone one to customize it.

### Routing configuration

- **Ranking algorithm**: select above the policies. `Default` (weighted mean
  of the policy scores) is the only option today. It is saved only when you
  change it, so an untouched profile keeps what is stored. Routers bound to
  the profile use this value.
- **Policies**: `health`, `context`, `capability`, `budget-remaining`,
  `rate-limit`, `semantic-intent`, `llm`, `performance`, `fairness`,
  `cheapest`, `model-preference`, `decision` (mode `models` or `intents`,
  chosen in the policy's form; on a profile each intent, of `decision` and of
  `semantic-intent`, picks its **Candidate models** inside its card, among
  the registered chat models). Drag to reorder, toggle **Enabled**, remove
  with the trash icon, or add one from the **Add a policy...** dropdown. A
  policy's advanced `config` (when present) is edited as raw JSON; invalid
  JSON blocks saving until fixed.

- **Model selectors**: policy and ranking models follow the router rules: only models that receive
  traffic are offered, a saved one that does not is kept with a warning
  ([which models the selectors offer](./routers.md#which-models-the-selectors-offer)).
- **Call configuration**: the same editor as the router [Call settings tab](./routers.md#call-settings-tab), shown for routing profiles, **Fixed effort per task** included (on when you enable a configuration the profile did not have; off for one saved before without it). Routers assigned to the profile use this configuration instead of their own. An invalid value blocks saving. Built-in profiles have none.

- **Privacy requirements**: the same editor as the router [Routing tab](./routers.md#privacy). Routers assigned to the profile merge these with their own requirements (strictest wins), so a change applies to every bound router. Built-in profiles have none.

The selector and the fallback strategy are not editable from the dashboard:
the engine defaults (`argmax` and `next-best`) apply to every profile created
here. A profile that already carries other values keeps them when it is
edited or cloned, and the [API](../api/management.md#profiles) still accepts
both fields.
- **Selector**: dropdown below the policies, with a one-line hint for the chosen
  value. `Highest score (argmax)` always picks the model with the highest score
  and is the default; `Weighted random` picks randomly, weighted by score, so
  higher-scoring models are chosen more often. The selector only sees the
  scores the policies computed: to make cost, latency or usage count, enable
  the matching policy (`cheapest`, `performance`, `fairness`). The dropdown is
  disabled on built-in profiles. See
  [Selectors](../concepts/routing.md#selectors).

- **Fallback strategy**: select below the policies, with a description of the chosen value. `Next best model` (default) tries the next candidate, `Retry after cooldown` waits 2 seconds and retries the same model (at most twice per request) before moving on, `Abort` returns the provider error at the first failure. `Abort` shows a warning because no other model is tried. See [Fallback Strategies](../concepts/routing.md#fallback-strategies).

The profile list shows the selector in each routing profile's summary, for
example `4 policies enabled · argmax`.

### Optimizer configuration

The list of installed optimizer steps, in execution order. Drag to reorder and
toggle each step on or off. Steps that are installed but absent from the
profile are listed after the configured ones, so enabling one is a single
click.

### Security configuration

- **Content guardrails**: `regex`, `semantic`, `topic` and `moderation` rules,
  each with a target (`request`, `response` or `both`) and per-target actions.
  Semantic, topic and moderation rules need a judge model (an embedding model
  for `semantic`), picked from the models that receive traffic; a saved one that
  receives none stays, with a warning
  ([which models the selectors offer](./routers.md#which-models-the-selectors-offer))
- **PII policies**: which entities to redact and on which target

Both editors are the same ones the router Security tab uses, so a profile and
an inline router configuration are always edited identically, including the
[**Text checked**](./routers.md#rule-cards) choice of a rule. Without
`profiles:manage`, and on a built-in profile, the form is read-only: its content
stays readable, also by screen readers, and advanced settings are shown open.
The selectors can still be reached with Tab but do not open; the other controls
are disabled.

---

## Deleting a profile

Click **Delete** (trash icon) on a custom profile row. A confirmation dialog
warns the action cannot be undone.

Delete can fail with:
- **In use**: a router currently has this profile assigned. Unassign it from
  every router (switch those routers back to Custom, or assign a different
  profile) before deleting.
- **Built-in**: built-in profiles cannot be deleted at all; the Delete button
  is not shown for them.

---

## Related

- [Concepts: Routing: Routing Profiles](../concepts/routing.md#routing-profiles): what a routing profile is, built-in presets, selectors, fallback strategies
- [API: Profiles](../api/management.md#profiles): endpoint reference
- [CLI: profiles](../cli/commands.md#routerly-profiles): the same operations from the terminal
- [Dashboard: Routers](./routers.md#routing-tab): assigning profiles to a router
