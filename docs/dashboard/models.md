---
title: Models
sidebar_position: 3
---

# Dashboard: Models

The Models page is the cross-provider view for **selecting and changing several models together**, whichever provider they belong to (enable or disable many at once, filter by provider, connection and status, compare prices and health). It does not hold per-model actions: you add, edit, clone, test, verify and delete a single model from its provider page (**Providers**, then the connection). Both views list the same models, so there is one place for each action. All models registered become available in router routing configurations.

Open **Providers** in the sidebar and pick the **Models** tab, or navigate to `/dashboard/models` (there is no separate Models entry in the sidebar).

Health status is shown inline in the same table as configuration. The **Health** tab (`/dashboard/models?tab=health`) adds the per-model health detail and the resilience reset.

---

## Model list

![Models page with provider filter, search, and merged config + health columns](../assets/screenshot-models.png)

### Filtering and search

- **Provider filter** -- dropdown to show models for a single provider (OpenAI, Anthropic, Ollama, etc.) or all providers.
- **Status filter** -- Enabled, Disabled, New, Unavailable, Connection disabled, Orphan. Each model has one state, the same shown by its badge and by `routerly model list --status`. **Connection disabled** means the model itself is on but its connection is off, so it receives no traffic; **Enabled** lists only models that can receive traffic. Saving a router, profile or experiment that adds a model in any other state is refused with a message naming the model and the state. The model selectors of the dashboard (router targets, routing and decision policies, security rules, playground, optimizer, tokens, experiments) still list such a model, greyed out and not selectable, with its state, the reason and a link to the page that turns it back on (the connection for **Connection disabled**, the model otherwise): searching for a model of a disabled connection finds it and says why, instead of showing *No results*.
- **Type filter** -- chat, embedding, realtime, audio, image... (only the types present).
- **Search** -- text search by model ID, filtered live as you type.

Results are paginated at 20 models per page with the shared pager. The same table (ROUT-862) is used on the provider page, where it also lists what the provider offers and you did not add.

### Model list columns

| Column | Description |
|--------|-------------|
| **ID** | Provider model identifier |
| **Type** | What the model is for (chat, embedding, realtime, audio, image...). Types a router cannot use are marked |
| **Provider** | Provider badge |
| **Endpoint** | Base URL used for this model |
| **Input $/1M** | Input token price in USD |
| **Output $/1M** | Output token price in USD |
| **Cache $/1M** | Cache read price (if applicable) |

For a model included in a subscription (billing `subscription`, e.g. `anthropic-oauth`, `openai-oauth`, `github-copilot`) with price 0, Input and Output show *Included in the subscription* and Cache shows `—`, never `$0`. A model with a price other than 0 shows the amount. In the add/edit form a one-line hint under the prices explains that a price other than 0 makes the calls count in cost limits and ranking.
| **Context size** | Maximum context window tokens |
| **Status** | `Healthy`, `Unavailable` -- based on recent error rate. Shows a neutral badge when no traffic has been recorded yet |
| **Error rate (5m)** | Percentage of failed requests in the last 5 minutes |
| **Tool error rate (5m)** | Percentage of failed requests that carried tools in the last 5 minutes, with the same status colour as the error rate. A dash when the model had no request with tools in that window (no data, not 0%) |
| **P95 latency (5M)** | 95th-percentile response time in the last 5 minutes |
| **Requests (1H)** | Total requests in the last hour |
| **Last success** | Time of the most recent successful request |
| **Cooldown** | Remaining cooldown if the model triggered rate-limiting |

Health columns show a dash when no data is available for the window. The health data refreshes automatically every 30 seconds (visible in the subtitle bar).

Rows are not clickable; the model id is a link to the model's own page. Each row has visible buttons: **Test**, and with `model:write` **Edit**, **Enable** / **Disable**, **Verify**, **Clone** and **Remove** (orphan models only have **Remove**). Select rows for the bar of bulk actions: **Enable**, **Disable**, **Test**, **Verify** (asks to confirm, it consumes tokens) and **Remove** (asks to confirm with the count, the outcome is per model). Rows on the Health tab have only the per-row resilience reset button.

Click any column header to sort.

:::note Redirected from /dashboard/health
The standalone Provider Health page has been merged into this page. `/dashboard/health` redirects to the **Health** tab of this page, `/dashboard/models?tab=health`.
:::

### Adding a model

1. On the provider page (**Providers**, then the connection), click **+ Add model**
2. Fill in the form:
   - **Model ID** -- the identifier sent to the provider (e.g. `gpt-5-mini`)
   - **Provider** -- select from the dropdown
   - **Connection details** -- choose **Preconfigured** or **Custom**; see [Preconfigured vs Custom Connection](#preconfigured-vs-custom-connection) below
   - **Context window** -- pre-filled for known models
   - **Pricing** -- input/output/cache prices per 1M tokens; pre-filled for known models
   - **Pricing tiers** -- add a tier for long-context pricing (e.g. Anthropic above 200k tokens)
   - **Model type** -- always visible: *Chat*, *Embedding* or *Decision*, a segmented control (arrow keys move the choice). A new model is preselected from what is known: the catalog entry's type, else what the model id reads as (an `embedding` id is Embedding), else Chat; typing an id by hand or picking a preset follows it until you pick a type, and a type you picked stays when you then change the preset; a clone starts from the source's type and an existing model shows its stored type. The type is saved as `kind` (always on create; on edit only when you change it, so a type nobody touched is not rewritten). Changing the type of a model already used in routers, profiles or experiments asks for confirmation before the write: the dialog lists the places using it (the same list the removal uses, each name a link that opens in a new tab) and the new type is sent only if you confirm; cancelling writes nothing, a model used nowhere saves without a dialog, and when the places cannot be read the error is shown and nothing is saved. *Decision* on a provider that is not TypeSafe makes the model answer decision questions through chat, with its confidence declared by the model itself; the form says so and that request and response text goes to that provider. A decision provider (TypeSafe) locks the type on *Decision* and says why. Without `model:write` (viewer) the type is shown read-only and nothing is sent. A type the service refuses (`kind_conflict`, `kind_not_supported`) is explained under the control.
   - **Capabilities** (Chat only) -- one *Not declared / Yes / No* selector per capability (tools, thinking, vision, JSON, streaming, audio, reasoning effort, verbosity). *Not declared* keeps the model eligible (for reasoning effort and verbosity it means the built-in list used by [call configuration](../concepts/call-configuration.md) applies); *No* excludes it for requests that need the capability. When a value comes from the catalog (not overridden), a line under the selector shows its source: the host name of the official page, as a link that opens in a new tab, or *Source not declared* when the catalog gives none. Only http(s) pages are shown; the line disappears once you override the capabilities. Embedding and Decision models declare no chat capabilities. For a model of a decision provider (TypeSafe) the type is Decision and cannot change (pricing fields are optional for such a provider, since its price may not be published); see [Decision providers](../concepts/decision-providers.md)
   - **Reasoning** (Ollama and Ollama Cloud chat models, when editing) -- a row under the capabilities with what Ollama declares: *supported (levels low, medium, high)* or *supported* when the levels are unknown, or *not detected* when the model was never probed. The badge *Detected by Ollama* marks the answer of the probe; *Set by hand* appears when you pinned the capabilities. The button *Detect again* (needs `model:write`) probes the model now; it answers an error if Ollama does not reply and keeps the previous value. The default *Thinking* is the existing *Yes / No / Not declared* selector; the default level is in *Advanced settings* and starts on *None* (offers only the detected levels). If Ollama says the model does not reason, the *Thinking* row and the level are not shown (a note appears only when a stored value is ignored) and saving drops them

     ![Edit model, Capabilities: tools and vision show their catalog source as a link to platform.openai.com; json shows Source not declared](../assets/screenshot-model-capability-source.png)

3. Click **Save**

### Choosing the model of a custom connection

For a `custom` connection the **Model** field is a text field: type the id the upstream expects (Routerly does not read the provider's model list). An OmniRoute connection offers the routing aliases of the catalog (`auto`, `auto/best-coding`...) as a list, with **Custom model** for any other id.

### Price not tracked

A model with no published price (the OmniRoute aliases) is saved with the **Price not tracked** switch on: it has no price fields, the table shows «Not tracked» (not `$0`), its calls are counted as "calls without a price" and cost limits do not count them (token and request limits do). A price of `0` means free. In the API this is `cost: null` on POST/PUT (and a missing `cost` in the response); in the CLI `routerly model add|edit --price-untracked`.

### Preconfigured vs custom connection

The model form's "Connection details" section is a **Preconfigured / Custom**
toggle, not a fixed API key + Base URL pair:

- **Preconfigured** -- pick an existing [connection](connections.md) from a
  dropdown, filtered to connections whose provider matches the model's
  **Provider**. No endpoint or credential fields are shown; none are sent.
  The model binds to that connection's `connectionId`. If no connection
  exists yet for the selected provider, the dropdown is replaced with a
  message pointing you to the Connections page. Picking a `custom` connection
  that carries an upstream provider name fills the model's **Provider
  (upstream provider name)** field with it, so the model ID prefix follows the
  connection; the same happens when the form is opened with **Add model** from
  that connection.
- **Custom** -- the classic inline **Base URL** and **API key** fields (plus
  the provider-specific fields for Azure/Bedrock/Vertex/web providers), typed
  directly into the model form. On save, Routerly creates or updates a
  dedicated, single-model connection with id `conn-for-<model-id>` from those
  values and binds the model to it. This is functionally identical to the
  pre-cutover behavior; the credentials still end up on a connection under
  the hood.

Both modes produce a model that resolves through a real connection --
Preconfigured just lets more than one model reuse the same one.

:::note Change one, change all
Editing a **Preconfigured** connection on the [Connections page](connections.md)
updates the endpoint and credentials for every model bound to it, immediately.
There is no per-model override once a model is on a shared connection. If a
model needs its own credentials, switch it to Custom instead.
:::

**Editing an existing model** defaults the toggle based on how the model is
currently bound:

- Bound to a connection shared with other models (any `connectionId` other
  than that model's own `conn-for-<model-id>`) -- defaults to
  **Preconfigured**, with that connection pre-selected.
- Bound to its own dedicated `conn-for-<model-id>` connection -- defaults to
  **Custom**, with the Base URL pre-filled and API key left blank (never
  echoed back).

:::tip Adding from the catalog
Use the **Model discovery** page (open a provider page and click **Import from catalog**) to browse the built-in catalog. Clicking **Add** next to any entry opens the new-model form with the **Provider** and **Model ID** already filled in, and pre-populates pricing and context window from the catalog entry. You only need to supply the API key.
:::

![Add model form opened from the catalog, with Provider and Model preset pre-filled for gpt-4o and pricing auto-populated in the Pricing & context section](../assets/screenshot-models-new-prefilled.png)

### Editing a model

For a saved model whose connection has a quota, a **Quota** section sits above **Limits**: the same cards, read state and provider-limit pause as the [connection page](connections.md#connection-page), read only and updated every 20 seconds. It shows for a subscription or quota-based connection, for a model with a limit on a provider window, and when the connection has a window other than a per-minute rate limit or the provider read is on. It needs `connections:read`; without it nothing is shown and nothing is requested.

The **Limits** section starts with a table of what is used right now: the limit in words, used, remaining (with **Limit reached**), when it resets and where the figure comes from (the provider, a response header, a declared value, Routerly's own measure or estimate), with a **stale** badge on an out-of-date reading. A balance floor with no reading says **No readings** instead of numbers. The table updates every 20 seconds. CLI equivalent: `routerly model limits <model>`.

Open the model from its provider page (**Edit**). All fields except the Model ID are editable.

The Connection details toggle opens on **Preconfigured** or **Custom**
depending on the model's current binding -- see
[Preconfigured vs Custom Connection](#preconfigured-vs-custom-connection). In
Custom mode, to update the API key enter a new value -- Routerly re-encrypts
it immediately and writes it to the model's dedicated `conn-for-<model-id>`
connection. Leaving the API key field blank keeps the currently stored
credentials unchanged.

#### Usage limits and the provider window

A limit row can name a **Provider window (real data)** (for example `unified-7d`). Under **Advanced settings** of that row, **Ceiling (% of the window)** stops the model below 100% of the limit (1 to 100, empty = 100); it is not offered for `balance`. The limit status of the model then shows the ceiling, for example `91 / 90`. See [stop below 100%](../concepts/budgets-and-limits.md#stop-below-100-of-a-provider-window).

#### Limits of users on this model

Below the Limits section, the model page lists the [spend limits](spend-groups.md) that name this model together with a user (read only, with `spend-groups:read`): the user, the limits and what is used so far. With `spend-groups:manage` each row has **Edit limits**. The model's own limit, valid for everyone on all routers, stays in the **Limits** section above: there is no second place to set it.

#### Catalog tracking and field overrides

Models linked to the catalog show status badges on editable fields:

- **Auto** (green badge) -- field is synced from the catalog; your edit will override it
- **Override** (amber badge) -- field is manually locked to your custom value; it will not auto-sync
- No badge -- model is not in the catalog (local Ollama, custom endpoint) or field is always manual (API key, enabled status)

**To override a catalog field:** edit it normally. The badge changes to "Override" and the field is locked. An edit indicator appears showing the catalog default value.

**To reset an overridden field:** click the **Reset** button next to it. The field reverts to the catalog value and the override lock is removed. Auto-sync resumes.

The override status is saved with the model; if you edit the same model again, your locks persist.

### Privacy

The model form has the same **Privacy** section as the connection form, as an override. A property you leave on **Unknown** shows `Inherited from the connection: <value>` (or `Not declared on the connection (unknown)`); declaring a value overrides the connection for this model only. See [Concepts: Privacy](../concepts/privacy.md#where-claims-live). Without `model:write` the section is read-only.

### Cloning a model

Use **Clone** on the provider page to create a copy of a model entry. Useful when registering a fine-tuned variant that shares the same provider and pricing as a base model.

Change the **Model ID** and **API key** as needed, then save.

### Disabling a model

Toggle the **Enabled** switch to `off` to temporarily remove a model from routing without deleting it. Disabled models are visible in the list but are excluded from all routing decisions.

### Models loaded from the catalog

A connection with **Catalog sync** on loads its provider's models from the Routerly catalog. New models arrive with the catalog prices and context window, **disabled** and marked **New**: nothing is routed to them until you enable it. The **Status** column shows one of:

- **Enabled** / **Disabled** - routing on or off.
- **New** - loaded from the catalog, not yet reviewed. Enabling or disabling the model clears the mark.
- **Unavailable**, with the reason (removed / deprecated / not available at the provider / unusable type) next to the badge - the catalog dropped or deprecated the model, a **test** proved the provider does not serve it (404 naming the model; the row says "detected by a test") or that it is no chat model, or it is of a type no router can use (realtime, audio, image, responses-only). A model marked by a test is never proposed as New; a later successful test restores it. It is skipped by routing but stays in the routers that use it; hover the badge to see which routers. It returns to normal if the catalog lists it again or a test succeeds.

Select rows with the checkboxes (or use **Enable all new**) to enable or disable several models at once. Filter by status with the Status filter. Prices and the context window show whether the value comes from the catalog or was set by you; a value you set is never overwritten by a sync, and **Reset to catalog** returns it to the catalog value. Limits are never set automatically.

Both pages have the per-model **Enable/Disable** button and the bulk bar.

Viewers without `model:write` see the statuses but not the controls.

### Removing a model

Use **Remove** on the provider page. You will be asked to confirm; if spend limits name the model, the confirmation says how many are left without effect (they are not deleted).

:::warning
Removing a model that is assigned to active router routing configurations will cause routing failures for those routers. Remove the model from all router routing configs before deleting it.
:::

---

## Model discovery

Navigate to `/dashboard/models/discover` (or click **Import from catalog** on a provider page) to browse the built-in model catalog. The catalog lists known models from supported providers with their context window and published pricing.

The page needs the `model:read` permission; without it the page shows a no-permission message and does not load the catalog.

![Model discovery catalog showing provider filter and per-model Add buttons](../assets/screenshot-models-discover.png)

| Column | Description |
|--------|-------------|
| **Model** | Model ID (sortable) |
| **Provider** | Provider name (sortable) |
| **Context** | Maximum context window, e.g. `128k`, `1.0M` (sortable) |
| **Input /1M** | Input price per 1,000,000 tokens; *free* (translated) for local models and a zero price (sortable) |
| **Output /1M** | Output price per 1,000,000 tokens; *free* likewise, e.g. the output of embedding models (sortable) |

Click any column header to sort ascending; click again to reverse. All five columns are sortable.

**Filters (two rows):**

- **Search** -- filter by model ID or name substring
- **Provider** -- multi-select dropdown; leave empty to show all providers
- **Context** -- limit by context window size: All, &lt;32k, 32k–200k, 200k–1M, &gt;1M
- **Price /1M** -- filter by input price tier: All, Free, &lt;$1, $1–$5, &gt;$5. Models included in a subscription show *Included in the subscription* in the price columns and are in none of the tiers (not even Free)
- **Show** -- All, Configured only (models already added to Routerly)
- **Model type** -- a segmented control: All types, Chat, Embedding, Decision. Each row carries the same type badge as the Models table (shown for Embedding and Decision).

Click **Reset filters** to clear all filters at once.

In import mode, selecting models shows an **Import as** control next to the selection count: *As in catalog* (default, no type is sent, the service decides), *Chat*, *Embedding* or *Decision*. A chosen type is sent as `kind` to `POST /api/connections/:id/models/import` and applies to the whole batch; a refusal (`kind_conflict`, `kind_not_supported`) is explained in the notice. Import needs `connections:manage` and `model:write`; without them (viewer) there is no selection and no control.

Opened from a connection (**Import from the catalog** on the Providers page) the page works in *import mode*: it shows only that connection's provider, with checkboxes for a multi-select import and **Already imported** for what the connection has. See [Connections › Import from the catalog](connections.md#import-from-the-catalog).

Discovery does not show a cache price (`GET /api/providers` returns it, with the price bands) or the endpoint, and it does not group the same model offered by different providers: model ids differ per provider, so search for the model name and filter the providers you want to compare. A context window shown as `—` is not stated by the catalog. See [Compare prices across providers](../guides/compare-model-prices.md).

Click **Add** next to any model, or anywhere else on its row, to open the new-model form with that model's details pre-filled. Pricing, context window and the model type are populated automatically from the catalog. You only need to supply the API key to complete registration.
