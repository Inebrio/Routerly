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

## Connections list

Open **Providers** in the sidebar: the section has two tabs, **Connections** (`/dashboard/connections`) and **Models** (`/dashboard/models`, see [Models](models.md)). Each tab is its own URL, so direct links and reloads keep the tab.

### Connections list

Each connection is one row: name (a link to the connection page), the count of its
models (with how many are **new** or **unavailable** after a catalog sync, and the
worst model health), provider badge (a `custom` connection also shows the upstream
provider name), endpoint (or a dash if using the provider default) and
`Enabled` / `Disabled`. When a provider limit has paused the connection, the state cell adds a
badge **Paused until 11:05** (or **Models paused until …** when only some of its models are paused, for
example on a model-family window); the time is local, with the date when it is not today. No badge when
there is no running pause, or when the resilience module is off (the state is then unknown). On a phone the table keeps its
columns and scrolls sideways inside its frame, like the Models and Users lists (the page itself does not
scroll): Models, Calls and State (with the pause badge) are reached by scrolling the table. There is no accordion and no **⋯** menu: every action is a visible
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

The list also has a **Quota** column (ROUT-1371, everyone with `connections:read`), updated every 20 seconds
while the tab is visible: for each connection a thin bar per window with its percentage, reset time, origin and
`up to date` / **stale**. A row keeps the 5-hour session and the weekly window, plus a third one only when it is
tighter than both (without session and week, the two tightest); **+N more** opens the connection. Below the bars
one short line says when something is not fine: **No readings**, the provider read out of date, never done, off
or without an endpoint, and the error of the last attempt.

### Connection page

The same readings are also shown, compact, on the [overview](overview.md#quota), on a router's [Dashboard tab](routers.md#dashboard-tab) and on the page of each [model](models.md#editing-a-model) of the connection.

`/dashboard/connections/:id` (a direct link works, and the browser Back button returns
to the list) shows the connection and its models. With `connections:manage` the
toolbar has **Edit**, **Enable** / **Disable**, **Sync** (shown disabled, with the
reason, when catalog sync is off) and **Remove**.

**Quota** (everyone with `connections:read`, always visible, under the toolbar and above the models;
ROUT-1278) shows what Routerly reads right now for each provider window of the connection, one card per
window: its name, where the value comes from (provider, response header, declared, measured) with a **stale** badge
(Italian «non aggiornata») when a preferred source had expired and an older one is shown, a bar with the share
used (`percent` windows; requests, tokens, USD and units when the limit is known; always the accent colour, no
thresholds), the used amount with its unit and a **Limit reached** badge once nothing is left, what is left and
the reset time in local time (with the date when it is not today). Times, numbers, model ids and raw window
keys are isolated from the sentence, so they keep their order in right-to-left languages. A window with limit 0 shows only the used amount, without a bar.
No window: **No readings** (never an empty bar or 0%); a read error says so. The time to the reset is written
both ways (`in 3 hours`, and the local time), a prepaid balance leads with the amount left, and a window that
is current says **up to date**.

The readings update by themselves every 20 seconds (nothing is asked while the browser tab is hidden, and the
page reads at once when it comes back); a failed update keeps the last readings and says so. Above the cards one
line says how the [read from the provider](../reference/quota-sources.md#provider-read) is going (ROUT-1371):
up to date or out of date with the last read time, never read, off, no quota endpoint, and the kind of error of
the last attempt (credentials refused, no permission, no answer in time, unreachable, answer not understood,
asked to slow down). With `connections:manage` the line has **Refresh now** (when the read is on and supported;
a read made moments ago is not repeated) and, when the read is off, **Turn it on**, which opens the form.
When a provider limit has paused the connection, a warning above the cards says until when (local time),
which window and where the end comes from; when only some models are paused it lists them. The warning
goes away by itself when the pause ends, without reloading. With `resilience:manage` (built-in role: admin)
it has a **Resume now** button: after a confirmation it calls `POST /api/resilience/reset`
`{ level: "connection", id, includeModels: true }` (same as `routerly resilience reset --level connection
--id <id> --include-models` and the MCP tool `resume_connection`), which ends the pause of the connection
and of its models, then reads the quota and the models again. If the provider limit is still reached, the
next call is refused and the pause starts again. A failed resume shows the error under the warning and the
button stays available. Operator and viewer see the warning and the readings, not the button.

With `model:read` the models follow, in the
**same table as the Models page** (one component, ROUT-862): sortable columns (ID, **Type**,
state, prices per 1M tokens, context), conformance, last test, filters (state, type), search,
paging (20 a page) and a row checkbox. The page adds, with `model:write`, **Add model** and, with `connections:manage`, **Import from the catalog**.

**Nothing is read from the provider.** The table lists only the models already in Routerly (added from the
catalog or by hand with **Add model**); Routerly never calls the provider's `/models`. The state of a model comes
from what Routerly knows: the catalog (removed, deprecated), its type (realtime, audio, image, responses-only... show
their **Type** and "not usable by routers", with no **Test**) and the **test**: a test that gets a 404 naming the model,
or an answer that it is no chat model or needs audio, disables the model and marks it **Unavailable** ("detected by a
test"); a later successful test restores it. If every tested model of a connection answers 404 nothing is marked and the
summary tells you to check the connection's endpoint.

Every row has visible buttons: **Test**, and with `model:write` **Edit** (opens the model page),
**Enable** / **Disable**, **Verify** (conformance, chat models), **Clone**, **Remove** (asks to
confirm; when the model is in use a second dialog lists the routers, profiles and experiments that use it,
each name a link, and asks to remove it from them too: on confirm the model leaves them and is deleted in
one operation, nothing half-changed)
**Test** shows a readable reason when it fails ("the provider does not serve this model", "not a chat
model"...) and the provider's raw text only as a second line. Select rows (or the whole page) for the bar of
bulk actions: **Enable**, **Disable**, **Test** (one call, 4 at a time), **Verify** (asks to confirm:
it consumes tokens) and **Remove** (asks to confirm with the count; when some models are in use, one summary lists every
use and one confirmation removes them from there and deletes all the selected models together).
**Enable all new** acts only on models that are new, disabled and available. A partly failed bulk action
reports "N ok, M failed" with the reason.

#### Editing happens on its own page

There are no side panels or inline editing. **Edit**, **Add connection** and **Add
model** open the form as a full page: `/dashboard/connections/new`,
`/dashboard/connections/:id/edit`, `/dashboard/models/new` and `/dashboard/models/:id`.
Saving a connection (creating it, editing it, or completing the OpenAI sign-in) opens
the [Models](models.md) page filtered to that connection; without `model:read` it opens
the connection page instead. Cancelling returns to the connection page (or to the list
when creating from there). A model opened from a connection returns to that connection
(`?from=connection&connection=ID`). Without `connections:manage` (when editing a
connection, `/dashboard/connections/:id/edit`) or `model:write` (model form) the form is
read-only: fields are locked, Save is hidden and a note names the missing permission.
Creating is different: `/dashboard/connections/new` without `connections:manage` opens
no form and shows a permission empty state naming the missing permission; without
`connections:read` it shows the same permission-denied empty state as the list.

Users without `connections:read` see a permission-denied empty state instead
of the list.

### Adding a connection

**Add connection** opens the connection form on its own page,
`/dashboard/connections/new` (needs `connections:manage`).

1. Click **+ Add connection**. This navigates to `/dashboard/connections/new`.
2. Fill in the form:
   - **Provider** - a tile per provider, populated from `GET /api/providers/descriptors` and grouped by what you need to bring: **Direct API** (an API key), **Cloud platform** (Azure, Bedrock, Vertex credentials), **Subscription** (a paid chat plan, the OAuth providers), **Browser session** (the web providers), **Self-hosted** (Ollama and custom endpoints). One click picks the provider; picking one fills **Endpoint** with that provider's default address, and providers with no fixed address leave it empty
   - **Provider (upstream provider name)** - shown only when the provider is `custom`. Names the service the endpoint belongs to (e.g. `deepseek`); models created on this connection use it as their ID prefix, e.g. `deepseek/deepseek-r1`
   - **Name** - identifies the connection everywhere it is referenced, so it has to be unique. Leave it blank and the server names it after the provider (`openai`, then `openai-2`, `openai-3`, ...); the field placeholder previews the exact name you would get. A custom connection is named after its upstream instead (`deepseek`)
   - **Endpoint** (optional) - override base URL, for custom/self-hosted deployments
   - **Credentials** - typed fields, the same ones the model form shows for that provider (see [Credential Fields](#credential-fields))
   - **Enabled** - the toggle next to the page title, not a field in the form. Controls whether routing may use the connection
3. Click **Create**. You land on the [Models](models.md) page filtered to the new connection (`/dashboard/models?connection=<id>`). When catalog sync has loaded models for it, a notice such as "N loaded, disabled" says so. Without `model:read` you land on the connection's page (`/dashboard/connections/:id`). Saving an edit leads to the same place.

Secrets are never displayed once saved - the form only accepts new values, it
never pre-fills or echoes existing ones. Non-secret cloud settings (AWS region
and access key ID, the Azure resource/deployment/API version, the Vertex
router and location) are returned by the API and do pre-fill on edit.

### Credential fields

The credential section is rendered by the provider, not by free-form key/value
rows: picking a provider swaps in exactly the fields that provider needs. It is
the same component the model form uses for a custom connection, so both forms
ask for the same things in the same order.

| Provider | Fields |
|----------|--------|
| API-key providers (`openai`, `anthropic`, `ollama`, `ollama-cloud`, `minimax`, `custom`, …) | **API key / token** (masked, with a show/hide toggle) |
| `anthropic-oauth` | **Subscription OAuth token**, with instructions to generate it via `claude setup-token`. Spaces at the ends are removed on save; a space or line break inside the token blocks Save and says so under the field (the token is one piece). |
| `openai-oauth` | A **Connect account** panel: it shows a link and a code, you authorize on any device with your ChatGPT account, and the connection is created with credentials stored in the Routerly data directory (works as non-root in Docker, survives restart and container recreation, refreshed automatically). On an existing connection the same panel reconnects the account. Under **Import an existing Codex auth.json (advanced)** you can instead point to a Codex login file on the Routerly host (the file must be readable and writable by the Routerly process; sharing it with the Codex app can sign that app out when the token is refreshed). The file is checked when you save: a missing file, invalid JSON or a file without a ChatGPT login is refused with an actionable message and nothing is saved. A **Test** button reports the account and token expiry. Usage counts against the ChatGPT subscription quota, not the OpenAI API |
| `github-copilot` | **Authorize with GitHub** (device flow: shows a code to enter on `github.com/login/device`), and a terms warning; on an existing connection **Re-authorize with GitHub**. **Create** stays disabled until the authorization completes. A blank endpoint uses the one of the account |
| `openai-web`, `anthropic-web` | the session token for that provider, an optional **cf_clearance**, and an unofficial-provider warning |
| `azure-openai` | **Azure resource name**, **Deployment ID**, **API version** |
| `bedrock` | **AWS region**, **AWS access key ID**, **AWS secret access key**, optional **Session token** |
| `vertex` | **GCP project ID**, **Location**, **Service account key** (JSON) |

**Endpoint URL** sits above them and is optional on a connection: leaving it
blank keeps the provider default. Routerly encrypts OAuth and web-session
credentials server-side on save and never returns them; see
[Connections: Credential encryption](../api/management.md#connections) for the
field mapping.

### Editing a connection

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
### Import from the catalog

**Import from the catalog** (on the connection page) opens `/dashboard/models/discover?connection=<id>`, the Model discovery page in *import mode*: the connection is fixed, the catalog lists only the models of its provider (for `github-copilot`, the models of your subscription, read from the account), and each row has a checkbox (plus **Select the models of this page**). Models already on **this** connection show **Already imported** and cannot be selected; the same upstream model on another connection of the same provider does not count. Pick several, leave **Enable right away** on (default) or turn it off to create them disabled, and press **Import selected**. You stay in the catalog: the notice says how many were imported and which were skipped and why (`already on this connection`, `not in the catalog`, `id already used`), with a link back to the connection page (`/dashboard/connections/<id>`). Imported models are not marked **New** (you chose them). The per-row **Add** button still opens the model form with the connection preselected (for example to override prices) and brings you back to the catalog afterwards. Needs `connections:manage` and `model:write`; with only one of them the page is read-only and says so. The button is always on the connection page when the provider has a catalog. Providers with no catalog (`custom`, `azure-openai`...) do not offer it: add their models with **Add model**. CLI: `routerly connections catalog` and `routerly connections import`.

### Catalog sync

The **Catalog sync** switch makes the connection load its provider's models from the Routerly catalog and keep their availability up to date. It is on by default for new connections, except `ollama`, `custom` and `azure-openai`; connections that existed before stay off until you turn it on. Loaded models arrive disabled and marked **New** (see [Models](models.md)). **Sync now** re-checks the catalog on demand (needs `connections:manage`); the catalog is also checked every 6 hours and with `routerly catalog refresh`. When a model disappears from the catalog, the `config.model_unavailable` notification names the routers that use it; `config.model_restored` follows when it returns.

Removing a connection also removes its unused catalog models; if a router still uses one, the removal is refused with `409`.

### Removing a connection

Press **Remove** (a visible button on the row and on the connection page). You will be asked to confirm; the dialog
warns that instances bound to the connection will stop working - the API does
not cascade-delete instances when a connection is deleted.

### Connections created from the model form

Registering or editing a model with **Custom** credentials (see
[Models: Preconfigured vs. Custom connection](models.md#preconfigured-vs-custom-connection))
does not bypass the connection layer. Routerly creates (or updates) a
dedicated, single-model connection for it with id `conn-for-<model-id>`
(named after the model), and it shows up here like any other
connection. Deleting that model also removes its dedicated connection,
provided no other instance references it.

---

## Models on a connection

The connection page (above) and the **Models** page (`/dashboard/models?connection=<id>`)
share one table: the same columns, filters, row actions (test, verify, enable, clone, remove) and bulk
bar. The Models page lists the models of every connection (it adds the Provider and Endpoint columns
and the **Connection** filter); the connection page also lists what the provider offers and you did not add.

On the connection page, **+ Add model** opens the form
(`/dashboard/models/new?connection=<id>&from=connection`), so the new model is bound to the
same connection without picking it again. Pricing, context window, and
capabilities are set on the model, see [Models](models.md).

For a decision provider (for example TypeSafe AI) the form shows a notice that the text a feature sends to it is shared with that third party.

## Equivalent cost for the cheapest policy (connection form)

On a connection whose models draw on a quota (a subscription provider, **Quota-based models** set to *Yes*, or a declared non-rolling window) the form shows **Advanced settings** under *Quota-based models*, with **Equivalent cost**: input and output price in USD per 1M tokens, read by the [`cheapest` and `decision` policies](../concepts/routing.md#quota-cost). Empty fields mean the public API price of each model. Fill both or neither; `0` and `0` makes `cheapest` treat the models as free. The section is closed by default and open when a value is stored. It never changes recorded costs or budgets. Without `connections:manage` it is open and read-only. The call detail and the Playground trace show the price compared and where it comes from on the `cheapest` policy row. CLI: `routerly connections edit <id> --quota-cost-input <usd> --quota-cost-output <usd>`.

## Real quota (connection form)

Section "Real quota" of the connection form (twin: the privacy section). In view are two switches only:

- **Read the quota from the provider** (off by default, ROUT-1371): Routerly asks the provider's own endpoint on a
  timer. For a provider with no quota endpoint the switch is locked and says so (a switch already on can still be
  turned off); on a connection typed with an address that is not the provider's own, whether it can be read is
  known after saving.
- **Read the provider's limit headers**.

Every parameter is under one **Advanced settings** section, closed unless something is set or was refused by the
service: read interval (30-3600 seconds, default 60) and validity of a provider reading (default 3 times the
interval, at least 180), validity of a header reading, free quota window, declared windows (window, unit, used,
limit for units, optional reset time; the read time is set when the value is edited), alert thresholds and quota
weights. Read-only without `connections:manage`: the section is open and locked. The form holds only these
settings: what Routerly reads right now, and any provider-limit pause, are on the [connection page](#connection-page)
(a note in the form links there; ROUT-1278). Sources and expiry: [real-quota sources](../reference/quota-sources.md).

**Quota weights** (ROUT-1137, ROUT-1258) are part of the same Advanced settings: four optional numbers, input, output, cache read and cache write, each relative to an input token. An empty field follows the model price (shown as a placeholder); a saved connection also lists the effective weight of each model and where it comes from (set here, from the model price, or unknown). A value the service refuses shows under its field and nothing is saved. Without `connections:manage` the fields are read-only.

**Alert thresholds** (ROUT-1296, ROUT-1091) are part of the same Advanced settings: one row per percentage (whole number 1-100, at most 10, no repeats), removed with the row's icon, **Add threshold** below the list, "No alert thresholds" when empty. When a subscription window (5 hours, 7 days) of the connection crosses a threshold, the notification channels subscribed to quota events are told, and also when the quota runs out and resets. A value outside 1-100, not whole or repeated shows its error under the field and blocks saving; an empty row is ignored. Saved sorted (`quota.alertAt`); removing every row removes the field. Editing requires `connections:manage` (admin, operator); viewers see the thresholds read-only. With **Read the provider's limit headers** off the thresholds are kept but locked, like the header max age: nothing is read, so nothing would alert. The same field is set from the CLI, API and MCP (ROUT-1294).
