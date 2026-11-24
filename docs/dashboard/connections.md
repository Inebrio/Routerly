---
title: Connections
sidebar_position: 4
---

# Dashboard: Connections

The Connections page lets you register provider accounts (credentials) once
and reuse them across models. A **connection** holds the account (e.g. one
OpenAI API key, one Anthropic OAuth login) and its endpoint; a **model** binds
to a connection and adds its own upstream model ID, pricing, context window,
and capability overrides. Editing a connection changes routing for every model
bound to it, which is the whole point of the layer, see
[Models: Preconfigured vs. Custom connection](models.md#preconfigured-vs-custom-connection).

---

## Connections List

Open **Providers** in the sidebar: the section has two tabs, **Connections** (`/dashboard/connections`) and **Models** (`/dashboard/models`, see [Models](models.md)). Each tab is its own URL, so direct links and reloads keep the tab.

### Connections list

Each connection is one row: name (a link to the connection page), the count of its
models (with how many are **new** or **unavailable** after a catalog sync, and the
worst model health), provider badge (a `custom` connection also shows the upstream
provider name), endpoint (or a dash if using the provider default) and
`Enabled` / `Disabled`. Rows wrap on a phone: there is no horizontal scroll at 390 px
and nothing is hidden. There is no accordion and no **⋯** menu: every action is a visible
button on the row.

Row buttons: **Models** (opens the connection page), and with `connections:manage`
**Edit**, **Enable** / **Disable** and **Remove** (asks for confirmation). **Add
connection** is a button in the toolbar. The filter box matches connection name,
provider, endpoint and model ids.

Models with no `connectionId` (for example created in the model form with an
inline endpoint) appear below the list under **Models without a connection**, with the
same visible buttons as a model on a connection page. The same section holds any model
whose `connectionId` `GET /connections` does not return. Model instances whose
connection no longer exists in the configuration (dangling instances) are discarded by
the service (`GET /api/models` never returns them), so the dashboard cannot show them.
Fix them in the configuration files.

### Connection page

`/dashboard/connections/:id` (a direct link works, and the browser Back button returns
to the list) shows the connection and its models. With `connections:manage` the
toolbar has **Edit**, **Enable** / **Disable**, **Sync** (shown disabled, with the
reason, when catalog sync is off) and **Remove**. With `model:read` the models follow, in the
**same table as the Models page** (one component, ROUT-862): sortable columns (ID, **Type**,
state, prices per 1M tokens, context), conformance, last test, filters (state, type), search,
paging (20 a page) and a row checkbox. The page adds **Refresh** (reads the provider's model list
again; it is cached 10 minutes) and, with `model:write`, **Add model**.

**The provider decides what exists.** The table lists the models you added **and** the
models the provider itself says it serves (see [`GET /api/connections/:id/models`](../api/management.md)),
the latter with the state **Offered** and the price and context of the catalog when it knows the
model (a dash and "not in the catalog" when it does not, never 0). A model the provider does not
serve is **Unavailable: not offered by the provider** and is never proposed as **New**. A model of
a kind no router can use (realtime, audio, image, responses-only...) shows its **Type**
and "not usable by routers", with no **Test** and no **Add**. If the provider's list cannot be read, a
notice says why ("presence not verified") and the added models are still shown; a provider with no
list (Bedrock, Vertex, Azure, OAuth, web) says so and keeps **Import from the catalog**.

Every row has visible buttons: **Test**, and with `model:write` **Edit** (opens the model page),
**Enable** / **Disable**, **Verify** (conformance, chat models), **Clone**, **Remove** (asks to
confirm; when the model is in use a second dialog lists the routers, profiles and experiments that use it,
each name a link, and asks to remove it from them too: on confirm the model leaves them and is deleted in
one operation, nothing half-changed); an **Offered** row has **Add** (catalog model, one call) or **Add** as a link to the
model form with the id filled in (the price is mandatory and an unknown price cannot be stored).
**Test** shows a readable reason when it fails ("the provider does not serve this model", "not a chat
model"...) and the provider's raw text only as a second line. Select rows (or the whole page) for the bar of
bulk actions: **Enable**, **Disable**, **Test** (one call, 4 at a time), **Verify** (asks to confirm:
it consumes tokens), **Add** (offered rows of the catalog; rows without a catalog entry are counted as
"to add from the form") and **Remove** (asks to confirm with the count; when some models are in use, one summary lists every
use and one confirmation removes them from there and deletes all the selected models together).
**Enable all new** acts only on models that are new, disabled and available. A partly failed bulk action
reports "N ok, M failed" with the reason.

#### Editing happens on its own page

There are no side panels or inline editing. **Edit**, **Add connection** and **Add
model** open the form as a full page: `/dashboard/connections/new`,
`/dashboard/connections/:id/edit`, `/dashboard/models/new` and `/dashboard/models/:id`.
Saving or cancelling returns to the connection page (or to the list when creating
from there); a model opened from a connection returns to that connection
(`?from=connection&connection=ID`). Without `connections:manage` (when editing a
connection, `/dashboard/connections/:id/edit`) or `model:write` (model form) the form is
read-only: fields are locked, Save is hidden and a note names the missing permission.
Creating is different: `/dashboard/connections/new` without `connections:manage` opens
no form and shows a permission empty state naming the missing permission; without
`connections:read` it shows the same permission-denied empty state as the list.

Users without `connections:read` see a permission-denied empty state instead
of the list.

### Adding a Connection

**Add connection** opens the connection form on its own page,
`/dashboard/connections/new` (needs `connections:manage`).

1. Click **+ Add Connection**. This navigates to `/dashboard/connections/new`.
2. Fill in the form:
   - **Provider** - a tile per provider, populated from `GET /api/providers/descriptors` and grouped by what you need to bring: **Direct API** (an API key), **Cloud platform** (Azure, Bedrock, Vertex credentials), **Subscription** (a paid chat plan, the OAuth providers), **Browser session** (the web providers), **Self-hosted** (Ollama and custom endpoints). One click picks the provider; picking one fills **Endpoint** with that provider's default address, and providers with no fixed address leave it empty
   - **Provider (upstream provider name)** - shown only when the provider is `custom`. Names the service the endpoint belongs to (e.g. `deepseek`); models created on this connection use it as their ID prefix, e.g. `deepseek/deepseek-r1`
   - **Name** - identifies the connection everywhere it is referenced, so it has to be unique. Leave it blank and the server names it after the provider (`openai`, then `openai-2`, `openai-3`, ...); the field placeholder previews the exact name you would get. A custom connection is named after its upstream instead (`deepseek`)
   - **Endpoint** (optional) - override base URL, for custom/self-hosted deployments
   - **Credentials** - typed fields, the same ones the model form shows for that provider (see [Credential Fields](#credential-fields))
   - **Enabled** - the toggle next to the page title, not a field in the form. Controls whether routing may use the connection
3. Click **Create**. You land on the new connection's page (`/dashboard/connections/:id`). When catalog sync has loaded models for it, you land on the [Models](models.md) page filtered to that connection instead, with a notice such as "N loaded, disabled" (needs `model:read`).

Secrets are never displayed once saved - the form only accepts new values, it
never pre-fills or echoes existing ones. Non-secret cloud settings (AWS region
and access key ID, the Azure resource/deployment/API version, the Vertex
router and location) are returned by the API and do pre-fill on edit.

### Credential Fields

The credential section is rendered by the provider, not by free-form key/value
rows: picking a provider swaps in exactly the fields that provider needs. It is
the same component the model form uses for a custom connection, so both forms
ask for the same things in the same order.

| Provider | Fields |
|----------|--------|
| API-key providers (`openai`, `anthropic`, `ollama`, `custom`, …) | **API Key / Token** (masked, with a show/hide toggle) |
| `anthropic-oauth` | **Subscription OAuth Token**, with instructions to generate it via `claude setup-token` |
| `openai-oauth` | **Auth file path** (stored per connection and used by chat and the model Test; blank means `~/.codex/auth.json`) plus a **Test** button that reports the account and token expiry |
| `openai-web`, `anthropic-web` | the session token for that provider, an optional **cf_clearance**, and an unofficial-provider warning |
| `azure-openai` | **Azure Resource Name**, **Deployment ID**, **API Version** |
| `bedrock` | **AWS Region**, **AWS Access Key ID**, **AWS Secret Access Key**, optional **Session Token** |
| `vertex` | **GCP Project ID**, **Location**, **Service Account Key** (JSON) |

**Endpoint URL** sits above them and is optional on a connection: leaving it
blank keeps the provider default. Routerly encrypts OAuth and web-session
credentials server-side on save and never returns them; see
[Connections: Credential encryption](../api/management.md#connections) for the
field mapping.

### Editing a Connection

Press **Edit** on the connection's row or page to open the page
`/dashboard/connections/:id/edit`, the same form used for creation, prefilled
with the connection's current **Provider**, **Name**, **Endpoint**, and
**Enabled** state. All fields are editable, including **Provider**. Renaming
onto a name another connection already uses is rejected with
`Label "<name>" is already used by another connection`; clearing the field
regenerates the provider-based name.
Secret fields start blank; leave them blank to keep the existing stored
credentials unchanged, or type a new value to replace them (replacing the whole
credentials object, not a per-field merge).

:::note Change one, change all
Every model instance bound to a connection resolves its endpoint and
credentials from that connection at request time. Editing a connection's
endpoint or credentials here immediately changes routing for **every** model
instance bound to it. There is no per-model override of connection-level
settings. See [Models: Preconfigured vs. Custom connection](models.md#preconfigured-vs-custom-connection).
:::

### Privacy

The connection form has a **Privacy** section with three rows: **Retention**, **Training** and **Region**. Each row has a value (**Unknown** by default, which declares nothing), a **Source** (**Verified** or **Operator**), a **Verified on** date, an optional **Expires on** date (empty means 365 days after verification) and an optional **Reference** (URL or note, never a secret). **Verified on** is required once a value is set; a region must be 2 to 32 lowercase letters, digits or hyphens. An error blocks saving.

An unset property is unknown and never satisfies a router's [privacy requirements](../concepts/privacy.md). A selection on declared metadata is not a legal certification. Without `connections:manage` the section is read-only.
### Import from the Catalog

**Import from the catalog** (on the connection page) opens `/dashboard/models/discover?connection=<id>`, the Model Discovery page in *import mode*: the connection is fixed, the catalog lists only the models of its provider, and each row has a checkbox (plus **Select the models of this page**). Models already on **this** connection show **Already imported** and cannot be selected; the same upstream model on another connection of the same provider does not count. Pick several, leave **Enable right away** on (default) or turn it off to create them disabled, and press **Import selected**. You stay in the catalog: the notice says how many were imported and which were skipped and why (`already on this connection`, `not in the catalog`, `id already used`), with a link back to the connection page (`/dashboard/connections/<id>`). Imported models are not marked **New** (you chose them). The per-row **Add** button still opens the model form with the connection preselected (for example to override prices) and brings you back to the catalog afterwards. Needs `connections:manage` and `model:write`; with only one of them the page is read-only and says so. Where the provider's own model list can be read, the table of the connection page already lists what the provider offers (**Offered** rows with **Add**) and the button is shown only for providers whose list cannot be read. Providers with no catalog (`custom`, `azure-openai`...) do not offer it: use `routerly connections models <connection>` to see what the upstream offers. CLI: `routerly connections catalog` and `routerly connections import`.

### Catalog Sync

The **Catalog sync** switch makes the connection load its provider's models from the Routerly catalog and keep their availability up to date. It is on by default for new connections, except `ollama`, `custom` and `azure-openai`; connections that existed before stay off until you turn it on. Loaded models arrive disabled and marked **New** (see [Models](models.md)). **Sync now** re-checks the catalog on demand (needs `connections:manage`); the catalog is also checked every 6 hours and with `routerly catalog refresh`. When a model disappears from the catalog, the `config.model_unavailable` notification names the routers that use it; `config.model_restored` follows when it returns.

Removing a connection also removes its unused catalog models; if a router still uses one, the removal is refused with `409`.

### Removing a Connection

Press **Remove** (a visible button on the row and on the connection page). You will be asked to confirm; the dialog
warns that instances bound to the connection will stop working - the API does
not cascade-delete instances when a connection is deleted.

### Connections Created from the Model Form

Registering or editing a model with **Custom** credentials (see
[Models: Preconfigured vs. Custom connection](models.md#preconfigured-vs-custom-connection))
does not bypass the connection layer. Routerly creates (or updates) a
dedicated, single-model connection for it with id `conn-for-<model-id>`
(named after the model), and it shows up here like any other
connection. Deleting that model also removes its dedicated connection,
provided no other instance references it.

---

## Models on a Connection

The connection page (above) and the **Models** page (`/dashboard/models?connection=<id>`)
share one table: the same columns, filters, row actions (test, verify, enable, clone, remove) and bulk
bar. The Models page lists the models of every connection (it adds the Provider and Endpoint columns
and the **Connection** filter); the connection page also lists what the provider offers and you did not add.

On the connection page, **+ Add model** opens the form
(`/dashboard/models/new?connection=<id>&from=connection`), so the new model is bound to the
same connection without picking it again. Pricing, context window, and
capabilities are set on the model, see [Models](models.md).

For a decision provider (for example TypeSafe AI) the form shows a notice that the text a feature sends to it is shared with that third party.

## Real quota (connection form)

Section "Real quota" of the connection form (twin: the privacy section): a checkbox to read the provider's limit headers, an optional validity in seconds, and a list of declared windows (window, unit, used, limit for units, optional reset time; the read time is set when the value is edited). Read-only without `connections:manage`. Below it, on a saved connection, "Current readings" lists each window with used / limit, remaining, reset, source and a *stale* marker (what Routerly uses right now, after the three sources). Sources and expiry: [real-quota sources](../reference/quota-sources.md).
