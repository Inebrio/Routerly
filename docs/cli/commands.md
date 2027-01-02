---
title: Commands
sidebar_position: 2
---

# CLI commands

Complete reference for all `routerly` CLI commands.

---

## `routerly catalog`

Manage the provider catalog repositories and cache.

### `routerly catalog repos list`

```
routerly catalog repos list [--json]
```

List the configured provider repositories in priority order (first = checked first). With no repository configured the built-in default Routerly catalog is used, and the command says so. `--json` prints the configured list as stored in the settings (`url`, `channel`, `enabled`).

**Columns:**
- **URL** - repository endpoint
- **Channel** - catalog channel set with `--channel`; empty = the repository default
- **Enabled** - whether the repository is fetched

The fetch status of each repository (resolved file, last check, error) is printed by `routerly catalog refresh`.

The default repo (Inebrio) is always present. Additional repos are appended at lower priority.

### `routerly catalog repos add`

```
routerly catalog repos add <url>
```

Add a new repository to the list. The repo is appended at the end (lowest priority). It is enabled by default.

```bash
routerly catalog repos add https://your-org.com/catalog/
```

### `routerly catalog repos remove`

```
routerly catalog repos remove <url>
```

Remove a repository by URL. Requires `settings:write` permission.

```bash
routerly catalog repos remove https://your-org.com/catalog/
```

### `routerly catalog repos enable`

```
routerly catalog repos enable <url>
```

Enable a previously disabled repository.

### `routerly catalog repos disable`

```
routerly catalog repos disable <url>
```

Disable a repository without removing it from the list. Disabled repos are not fetched.

### `routerly catalog repos probe`

```
routerly catalog repos probe <url> [--json]
```

Check that a URL serves a valid catalog without adding it. Prints `ok` or `error: <cause>`; exit code 1 when the probe fails. It reads the repository the way the sync does, with the same fallback rules (see [providers](../concepts/providers.md)); `--json` adds `errorCauses` (one `{ code, file, status?, version? }` per failed file). The dashboard runs the same probe when a repository is added (`GET /api/catalog/probe`); there is no separate Test button.

### `routerly catalog repos edit`

```
routerly catalog repos edit <url> [--url <newUrl>] [--channel <channel>] [--clear-channel]
```

Change the URL or channel of a repository. Its position and enabled state are kept. Requires `settings:write` permission.

### `routerly catalog repos move`

```
routerly catalog repos move <url> (--to <position> | --up | --down | --first | --last)
```

Reorder repositories. Order is priority: the first repository is checked first. `--to` is 1-based. Requires `settings:write` permission, also when the position does not change (the command always writes).

### `routerly catalog refresh`

```
routerly catalog refresh [--json]
```

Invalidate the in-memory catalog cache and fetch all enabled repositories immediately, then print one line per repository with its state (`ok`, `disabled` or `error: <cause>`) and its model count (`N models`, `1 model` for one). `--json` prints the status array returned by `POST /api/catalog/refresh` (`url`, `enabled`, `resolvedFile`, `updatedAt`, `lastChecked`, `error` and `totalModels`). Useful after adding a new repo or when you know the catalog has been updated.

### `routerly catalog status`

```
routerly catalog status [--json]
```

Print one line per repository: URL, state, model count (`N models`, omitted for a disabled or never read repository) and last check. `--json` prints the array returned by `GET /api/catalog/status`.

---

## `routerly modules`

List the service modules. Every module is core and always active: there is no command to enable or disable one. A configuration that still marks a module as disabled (older versions allowed it) is cleared at the next service start, which logs the modules it re-enabled.

### `routerly modules list`

```
routerly modules list [--json]
```

List all modules with version and dependencies.

**Table columns:**
- **ID** - module identifier
- **Version** - module semantic version
- **Enabled** - always `yes`
- **Always-on** - always `yes`
- **Depends on** - comma-separated list of module IDs this module requires; empty if no dependencies

**JSON output** (`--json`):
```json
[
  {
    "id": "guardrails",
    "version": "0.6.0",
    "enabled": true,
    "alwaysOn": true,
    "dependsOn": ["reverse-proxy"]
  }
]
```

Exit code: `0` on success, `1` on error.

---

## `routerly connections`

Manage provider connections - credentials (API key, endpoint) shared by one or more model instances. Requires `connections:read` (list) / `connections:manage` (add, remove).

### `routerly connections list`

```
routerly connections list [--router <id|name>] [--json]
```

List all configured provider connections. With `--router` only the connections that router can call, and the **Quota** column adds, under each window its [`quota-throttle`](../concepts/routing.md#quota-throttle) policy considers, `cap 80% · pace 6.5%/h · reduced: 30% of requests pass` (`pace` only while the policy judges by pace, `reduced` only while it holds requests back). Needs `router:read` too; exits 1 on `403` and `404`. A router outside your assignment must be given by id to get `403`: by name it is not found (`404`).

**Table columns:**
- **ID** - connection identifier
- **Provider** - provider ID (e.g. `openai`, `anthropic`, `ollama`); a `custom` connection also shows its upstream provider name, e.g. `custom (deepseek)`
- **Label** - unique name of the connection
- **Endpoint** - custom endpoint, or `-` if using the provider default
- **Enabled** - `yes` / `no`
- **Catalog sync** - catalog sync setting
- **Quota** - one line per quota window: `<window> <used>` (a percentage, or `used/limit <unit>` for `requests`, `tokens`...) and `· reset <local time>`; `no reading` when no window is known (never 0%)
- **Paused until** - end of the provider-limit pause in local time, `(models: n)` when only some models are paused, `-` when not paused, `unknown` when the resilience module is off

The command reads `GET /api/connections?quota=1`. `--json` prints that array (with `windows` and `pause`, the API field names). Credentials are never printed, in the table or in `--json` output.

```bash
routerly connections list
routerly connections list --json
routerly connections list --router production
```

### `routerly connections authorize`

```
routerly connections authorize [--label <label>] [--connection <idOrLabel>]
```

Authorizes a GitHub Copilot connection with the GitHub device flow: prints a code and `https://github.com/login/device`, waits until you confirm it, then creates a `github-copilot` connection (or, with `--connection <idOrLabel>`, replaces the token of an existing one). The GitHub token stays in the service: the CLI only receives a single-use `authorizationId` (valid 10 minutes). Exits 1 when the code expires, GitHub denies the authorization, the account has no Copilot access or GitHub is unreachable. Requires `connections:manage`. See the [GitHub Copilot guide](../guides/github-copilot.md).

### `routerly connections add`

```
routerly connections add --provider-id <id> [options]
```

| Option | Description |
|--------|-------------|
| `--provider-id <id>` | Provider ID (e.g. `openai`, `anthropic`, `ollama`, `ollama-cloud`, `minimax`, `custom`) - required |
| `--label <label>` | Unique name for this connection. Omit it and the server names it after the provider: `openai`, then `openai-2`, `openai-3`, ... A `custom` connection is named after `--provider-name` instead. A name already used by another connection is rejected with `API error 400: Label "<name>" is already used by another connection` |
| `--provider-name <name>` | Upstream provider behind a `custom` connection (e.g. `deepseek`); models on this connection use it as their ID prefix |
| `--endpoint <url>` | Custom API endpoint (uses provider default if omitted) |
| `--api-key <key>` | API key credential (stored plaintext; file permissions protect it). An OAuth token is pasted whole: spaces at the ends are removed, a space or line break inside is refused (`oauth_token_whitespace`) and nothing is saved |
| `--credentials-json <json>` | Full credentials object as JSON (advanced; merges over `--api-key` on conflict) |
| `--enabled` / `--no-enabled` | Enable immediately (default: `true`) |
| `--privacy <json\|@file>` | [Privacy claims](../concepts/privacy.md#claims) (`retention`, `training`, `region`) as inline JSON or `@path` |
| `--quota-cost-input <usd>` / `--quota-cost-output <usd>` | [Equivalent price](../concepts/routing.md#quota-cost) (USD per 1M tokens) the `cheapest` and `decision` policies read for the quota models. Both or neither; numbers `>= 0`. Default: the public price of each model |
| `--json` | Print the created connection as JSON (credentials omitted). It includes `sync` with `added`, `unavailable`, `restored`, `skipped` and `catalogAvailable` when catalog sync ran |

```bash
routerly connections add --provider-id openai --api-key sk-...
routerly connections add --provider-id openai --label "Main OpenAI" --api-key sk-...
routerly connections add --provider-id ollama --label "Local Ollama" --endpoint http://localhost:11434/v1
routerly connections add --provider-id ollama-cloud --api-key <key from ollama.com/settings/keys>   # endpoint defaults to https://ollama.com/v1; the key is required
routerly connections add --provider-id minimax --api-key <key from platform.minimax.io>   # endpoint defaults to https://api.minimax.io/v1; the key is required
routerly connections add --provider-id anthropic --label "Anthropic" \
  --credentials-json '{"apiKey":"sk-ant-..."}'
routerly connections add --provider-id custom --provider-name deepseek --label "DeepSeek" \
  --endpoint https://api.deepseek.com/v1 --api-key sk-...
routerly connections add --provider-id openai --label "OpenAI EU" --api-key sk-... \
  --privacy '{"region":{"value":"eu","source":"operator","verifiedAt":"2026-01-15"}}'
```

An OpenAI-compatible service that has no dedicated provider ID is registered with
`--provider-id custom`. `--provider-name` names the service behind the endpoint: a model
created on that connection is addressed as `<provider-name>/<model>`, e.g.
`deepseek/deepseek-r1`.

### `routerly connections login`

Connect an OpenAI (ChatGPT) account with the device-code login. Prints a URL and a code; authorize on any device. The credentials are stored in the Routerly data directory and refreshed automatically. Usage counts against the ChatGPT subscription quota.

```bash
routerly connections login --label "My ChatGPT"
routerly connections login --connection c1          # re-authenticate an existing connection
routerly connections login --no-wait --json         # print the code and exit
routerly connections login-status <loginId> [--json]
routerly connections login-cancel <loginId>
```

Without `--no-wait` the command waits and exits 0 once the account is connected (1 if denied, expired or cancelled; Ctrl-C cancels the login). To import an existing Codex login file instead: `routerly connections add --provider-id openai-oauth --api-key /path/to/auth.json`. The file is checked before the connection is saved: a missing or unreadable file, invalid JSON or a file without a ChatGPT login (access and refresh token) is refused with `auth_file_invalid` and exit 1, and nothing is saved; `connections edit --api-key` checks a new path the same way.

### `routerly connections test` and the account models

```bash
routerly connections test <id> [--json]     # check that an openai-oauth connection's credentials work
routerly connections catalog <id> [--json]  # models available to that account (same list as the dashboard)
routerly connections import <id> <model...> # add them to the connection
```

### `routerly connections edit`

```
routerly connections edit <id|label> [options]
```

Update a connection; only the fields passed are changed. Accepts the same
`--label`, `--provider-name`, `--endpoint`, credential and `--enabled` / `--no-enabled`
options as `add`. Credential flags replace only the fields passed; the rest of the stored
credentials are preserved.

| Option | Description |
|--------|-------------|
| `--privacy <json\|@file>` | Replace the connection's [privacy claims](../concepts/privacy.md#claims) |
| `--clear-privacy` | Remove them. Mutually exclusive with `--privacy` (exit 1) |
| `--quota-cost-input <usd>` / `--quota-cost-output <usd>` | Replace the [equivalent price](../concepts/routing.md#quota-cost). Both together, numbers `>= 0` (exit 1 otherwise, nothing sent) |
| `--clear-quota-cost` | Remove it: `cheapest` uses the public price of each model again. Cannot be used with the two flags above |
| `--quota-weights <json\|@file>` | Replace only the [quota weights](../reference/quota-sources.md#quota-weights) (`input`, `output`, `cacheRead`, `cacheWrite`, numbers `>= 0`; a component left out comes from the model price). The rest of the saved quota (declared windows, `freeWindow`, headers) is kept |
| `--quota-provider <on\|off>` / `--quota-provider-interval <seconds>` | Also on `add`. Change only the [provider read](../reference/quota-sources.md#provider-read) (off by default; 30-3600 s); the rest of the quota is kept, and they combine with `--quota-weights`. Not with `--quota`/`--clear-quota` on `edit` (exit 1) |
| `--clear-quota-weights` | Remove only the quota weights; a quota left empty is removed. `--quota`/`--clear-quota`, `--quota-weights` and `--clear-quota-weights` are mutually exclusive (exit 1, nothing sent) |

```bash
routerly connections edit c1 --label "Renamed"   # blank name regenerates it from the provider
routerly connections edit c1 --provider-name deepseek
routerly connections edit c1 --api-key sk-new
routerly connections edit c1 --no-enabled   # ALL models of c1 leave routing; nothing is deleted; --enabled undoes it
routerly connections edit c1 --privacy @privacy.json
routerly connections edit c1 --clear-privacy
routerly connections edit c1 --quota-cost-input 15 --quota-cost-output 75
routerly connections edit c1 --clear-quota-cost
routerly connections edit c1 --quota-weights '{"output":5,"cacheRead":0.1}'
routerly connections edit c1 --clear-quota-weights
routerly connections edit c1 --quota-provider on --quota-provider-interval 120
```

`connections show` prints «Equivalent price (cheapest, decision)»: the stored value, «public list price of each model» for a quota connection without one, or «not used» for a pay-per-use connection. `show --json` and `list --json` carry `quotaCost`. Writing needs `connections:manage`.

### `routerly connections sync`

```
routerly connections sync <idOrLabel> [--json]
```

Re-sync one connection with the provider catalog (needs `connections:manage`). Prints the models added (disabled, marked new), flagged unavailable (removed from the catalog, or of a kind no router can use), restored and skipped. The sync never asks the provider for its model list: new models come from the catalog only. A model the provider does not serve is marked by `model test` (see `not offered by the provider` in `model list`). Fails with exit code 1 if catalog sync is off for the connection.

`connections add` and `connections edit` accept `--catalog-sync` / `--no-catalog-sync`. `connections list` and `show` display the setting.

`connections add` and `connections edit` accept `--quota <json|@file>` (header, headerMaxAgeSec, declared windows, freeWindow, weights, [`provider`](../reference/quota-sources.md#provider-read), `alertAt`: percentages 1-100 that raise an alert, e.g. `--quota '{"declared":[...],"alertAt":[50,80]}'`; `edit --quota` replaces the whole quota, so a field left out is removed) and `edit` accepts `--clear-quota` (it removes the quota weights too); both accept `--quota-based` / `--no-quota-based` (the connection's models draw on a quota or are pay-per-use; `edit --clear-quota-based` goes back to automatic, decided by the provider and the declared windows, see [quota models last](../concepts/routing.md#quota-models-last-quotalastresort)); `show` prints a "Quota sources" section with `Alerts at: 50%, 80%` or `Alerts: off`; `connections quota <connection> [--router <id|name>] [--json]` (with `--router`, a **Throttle** column with the same `cap · pace · reduced` text, see [quota of a router](../api/management.md#quota-of-a-router); needs `router:read` too) lists the windows with used (with the unit), limit, remaining, reset in local time, source (`provider | header | declared | measured`) and a `(stale)` marker (a prepaid account shows a `balance` window; to stop a model under a minimum balance give it a `cost` limit with `providerWindow: "balance"` through `model edit --limits-json`, see [prepaid balance floor](../concepts/budgets-and-limits.md#prepaid-balance-floor)); it first prints the same `Alerts at: …` / `Alerts: off` line, and before the windows `Provider read: <state> · last <time> · next <time> · error <category>` (only the state when `disabled` or `unsupported`; `show` prints `Provider read: off` or `on, every <n> s`); with no window it says no quota window is known (never 0%). A paused connection first prints `Paused until <local time> · window <w> · source <s>` (`· models: a, b` when only some models are paused) and `Resume now: routerly resilience reset --level connection --id <id> --include-models (requires resilience:manage)`; `Pause state unknown` when the resilience module is off. `--json` prints the API body (`windows`, `weights`, `alertAt`, `providerRead`, `pause`). `connections quota refresh <connection> [--json]` (needs `connections:manage`) [reads the provider quota now](../api/management.md#refresh-the-provider-quota) and prints `Read now.` or `Not read: …`, then the state and the windows; a connection labelled `refresh` is given to `connections quota` by id. See [real-quota sources](../reference/quota-sources.md).

### `routerly connections catalog`

```
routerly connections catalog <id|label> [--json]
```

Lists the built-in catalog models of the connection's provider (needs `connections:read` and `model:read`): type (`chat`, `embedding`, `decision`; `kind` in `--json`), context, prices per 1K tokens whether the model is already on **this** connection (`present` in `--json`) For `github-copilot` the list is read from the subscription of the account (an expired or revoked authorization is an error that asks to authorize again). A provider without a catalog (`custom`, `azure-openai`...) answers with an error: add its models by hand with `routerly model add`. A model included in a subscription (`billing: subscription` in `--json`) shows `subscription` in both price cells, never `$0` (a free local model keeps `$0`).

### `routerly connections import`

```
routerly connections import <id|label> [model...] [--all] [--no-enable] [--kind <chat|embedding|decision>] [--json]
```

Imports catalog models (upstream ids, see `routerly connections catalog`) into the connection in one call (needs `connections:manage` and `model:write`). Give model ids, or `--all` for every catalog model the connection does not have yet (not both). Models are created enabled; `--no-enable` creates them disabled. `--kind` sets the [kind](../concepts/models.md#model-kind) of every imported model and pins it against the catalog sync; without it the catalog and the id decide. A decision provider (TypeSafe) only accepts `decision`. Models already on the connection (`already_present`), unknown to the catalog, deprecated or unpriced (`not_in_catalog`) or whose id (`<label>/<model>`) is taken (`id_taken`) are skipped and listed; the others are still imported. Exit code 1 when nothing was imported. The dashboard equivalent is Providers > connection > **Import from the catalog** (multi-select).

### `routerly connections show`

```
routerly connections show <id|label> [--json]
```

Show one connection. Credentials are never printed. `Provider name` appears only when the
connection carries an upstream provider name. A **Privacy** block lists each claim (`value`, `source`, `verified`, `expires`, `EXPIRED` when past expiry) or `(not declared)`; `--json` returns the `privacy` object.

The **Quota sources** section ends with the effective [quota weights](../reference/quota-sources.md#quota-weights) of each model of the connection, read from `GET /api/connections/:id/quota` (`connections:read`), with their origin: `set` (on the connection), `price` (ratio of the model price, with the pay-per-use twin that gave it), `n/a` (unknown). On a pay-per-use connection the title adds `not used: pay-per-use connection`.

```
  Quota weights (per model, relative to input):
    sub/claude-sonnet  input 1 (price, anthropic)  output 5 (set)  cache read 0.1 (price, anthropic)  cache write n/a
```

```bash
routerly connections show c1
routerly connections show c1 --json
```

### `routerly connections remove`

```
routerly connections remove <id|label>
```

Remove a provider connection by ID or label.

```bash
routerly connections remove c1
```

**Error cases:**
- Connection not found: `Error: Connection "<id>" not found.`
- Connection still used by a model: `Error: Connection is used by model(s): <ids>` (nothing is removed)

Exit code: `0` on success, `1` on error.

---

## `routerly auth`

### `routerly auth login`

Authenticate with a Routerly service and save credentials locally.

```
routerly auth login [options]
```

| Option | Description |
|--------|-------------|
| `--url <url>` | Service URL (default: value from installation) |
| `--email <email>` | Your dashboard email address |
| `--password <password>` | Your password (prompted interactively if omitted; without a terminal the command exits 1 asking for the options) |
| `--alias <name>` | Friendly name for this account |
| `--token <token>` | Log in with a management API token (`sk-rt-api-…`, from `routerly token create`) instead of email and password. The account expires with the token and has no refresh token |
| `--sso` | Log in through a single sign-on system (`--provider <id>`; asked in a terminal when several are active): opens the browser, waits for the return on a loopback address (`127.0.0.1`) and saves the account like a password login. On an LDAP or Active Directory system no browser opens: it uses `--username` and `--password`, or asks for them in a terminal (without a terminal both are required). See [Single sign-on](../guides/single-sign-on.md) |
| `--device` | With `--sso`, for a computer with no browser (SSH, container, CI): prints an address and a code to type on any other device, then waits. Only systems with device login on. See [Command line without a browser](../guides/single-sign-on.md#device-login) |
| `--username <name>` | With `--sso` on an LDAP system: the directory user name |
| `--overwrite` | With `--email` and `--password`: replace the saved account when the email or alias already exists |

With both `--email` and `--password` the command never prompts (scripts, CI). If the email or the `--alias` is already saved it exits 1 with a clear message unless `--overwrite` is given. In interactive use you are asked whether to overwrite the existing entry or create a new one. The first account is named `default` unless you give `--alias`. The account you just logged in with becomes the active one.

Several `routerly` commands can run at the same time: none of them loses the accounts saved by the others. If two email and password logins end up with the same alias for different accounts and you did not choose to overwrite, the later one is saved as `<alias>-2` (then `-3`, and so on) and the command prints the alias it used. If the account file (`~/.routerly/cli/config.json`) is not valid JSON or cannot be written, the command stops, names the file and leaves it as it is.

While the account file cannot be saved (read-only folder, full disk), an expired session is not renewed, because a refresh token works only once: the command reports the error and stops, and the session is renewed at the first command after the file can be saved again. A command run while the current access token is still valid reports the error and goes on.

On success, a permanent **refresh token** is saved alongside the session token so future sessions are renewed automatically.

### `routerly auth local-login`

The email and password login can be turned off so that only single sign-on signs in ("Only SSO").

| Command | Description |
|---------|-------------|
| `auth local-login status` | Whether the password login is on, and why it cannot be turned off yet when the guards are not met |
| `auth local-login disable --yes` | Turn it off. Refused unless a sign-in system is active and tested and a non-suspended SSO account has Settings write permission. Without `--yes` it only explains the effect |
| `auth local-login enable` | Turn it on (needs a signed-in administrator) |
| `auth local-login enable --recovery` | **Emergency, no login.** Run on the machine where the service runs, as the service's user or as root: edits `config/settings.json` directly (backup next to it), takes effect at once; the service logs it in the audit log at the next password login, at startup or at the next `status`, whichever comes first |

The recovery keeps the owner, group and permissions of `settings.json` (and a symbolic link stays a link). With an empty file it says the password login is already on and writes nothing. It exits with `1`, changing nothing, when the file is missing or not valid JSON, the folder cannot be written, the owner cannot be kept or another process keeps the file locked.

After `disable`, `routerly auth login` with a password answers `local_login_disabled` and points to `routerly auth login --sso`.

### `routerly auth refresh [alias]`

Manually obtain a new access token using the saved refresh token. Useful after a long suspension.

```
routerly auth refresh [alias]
```

If `alias` is omitted, the currently active account is used. Fails if no refresh token is stored (run `auth login` to re-authenticate).

### `routerly auth logout [alias]`

```
routerly auth logout [alias]
```

Removes the saved account (defaults to the active account). Removes the access token and refresh token from local storage.

### `routerly auth ps`

List all saved accounts.

```
routerly auth ps
```

The active account is marked with `*`.

### `routerly auth switch <alias>`

```
routerly auth switch <alias>
```

Sets the active account for subsequent commands.
 The `routerly` wrapper written by the installer keeps a `ROUTERLY_HOME` already set by the caller (it only falls back to the install default when unset).
The active account is stored per `ROUTERLY_HOME` (default `~/.routerly`), so it is shared by every shell using the same home. `routerly status` and `routerly auth whoami` print the home in use (`home` in `--json`; a `Home:` line in text output when `ROUTERLY_HOME` is set), so an override is never silent. For parallel sessions that must not interfere (for example concurrent test runs), give each its own home:

```
export ROUTERLY_HOME=/tmp/routerly-home-session-a
routerly auth login ...
routerly auth switch <alias>
```

### `routerly auth rename <old-alias> <new-alias>`

```
routerly auth rename <old-alias> <new-alias>
```

### `routerly auth whoami`

```
routerly auth whoami [--json]
```

Prints the active account alias, email, role, and server URL. With `--json`, prints `id`, `email`, `roleId`, `language` (`null` if the user has not chosen one), `serverUrl`, `alias`, and `expiresAt`.

---

## `routerly sso`

Sign-in systems (single sign-on) and the mapping of their groups to roles and routers; several can be active at once. Same names and fields as the API and [Settings › Access](../dashboard/settings.md#access-tab). Guide: [Single sign-on](../guides/single-sign-on.md).

| Command | Description |
|---------|-------------|
| `sso types [--json]` | The provider types (`microsoft`, `azure-b2c`, `cognito`, `google`, `keycloak`, `okta`, `github`, `oidc`, `oauth2`, `ldap`, `active-directory`) and the fields each needs |
| `sso list [--json]` | One row per system: id, name, type, state, linked accounts, last test |
| `sso show <id> [--json]` | Fields, client (the secret is never printed), groups claim, default role, session length, last test, the redirect URI to register (with a warning when it uses localhost), device login on or off and the mapping table |
| `sso add <id> --type <type> --client-id <id> [--client-secret <s>] [type fields] [--label <name>] [--groups-claim <c>] [--scopes <s>] [--default-role <role>] [--session-max-hours <h>] [--device-login on\|off] [--enable]` | Create a system (off unless `--enable`). Type fields are options named like the field: `--tenant-id`, `--server-url`, `--realm`, `--allowed-domains`, `--authorization-url`…; `--param key=value` works for any. LDAP: `--client-id` is the bind DN, `--client-secret` the bind password, `--ca-certificate` takes PEM text or `@file` |
| `sso set <id> [same options] [--no-default-role] [--enable \| --disable]` | Change only the given options (`--device-login on\|off` for [command line sign-in without a browser](../guides/single-sign-on.md#device-login), off by default). Identity fields are refused while accounts are linked |
| `sso enable <id>`, `sso disable <id>` | Turn a system on or off |
| `sso remove <id> --yes` | Delete; its accounts are suspended (without `--yes` it says how many) |
| `sso test <id>` | Test and store the result (needed for Only SSO). A failure exits 1 |
| `sso map add <id> <group> --role <role> [--router <id...>]` | Add or replace the rule of a group (no `--router` = all routers) |
| `sso map remove <id> <group>` | Remove the rule. Existing accounts change at their next login |

```bash
routerly sso add corp-kc --type keycloak --server-url https://sso.example.com --realm corp --client-id routerly --client-secret s3cret
routerly sso test corp-kc
routerly sso map add corp-kc platform-admins --role admin
routerly sso enable corp-kc
```

## `routerly model`

### `routerly model list`

```
routerly model list [--connection <idOrLabel>] [--status <enabled|disabled|new|unavailable|connection_disabled|orphan>] [--kind <chat|embedding|decision>] [--json]
```

A model included in a subscription (`billing: subscription` in `--json`) shows `subscription` in both price cells, never `$0` (a free local model keeps `$0`).

| Option | Description |
|--------|-------------|
| `--connection <idOrLabel>` | Only the models of this connection |
| `--kind <kind>` | Only models of this [kind](../concepts/models.md#model-kind): `chat`, `embedding` or `decision` |
| `--status <status>` | Only models in this state (filtered by the service): `enabled` (can receive traffic), `disabled`, `new` (loaded from the catalog, not yet enabled; no longer part of `disabled`), `unavailable` (withdrawn by the catalog or by a test), `connection_disabled` (its connection is disabled), `orphan` (its connection was deleted) |
| `--json` | Print the models as JSON. Each entry has `enabled`, `connectionId`, `status` and, when set, `isNew`, `source`, `unavailable` and `limits` |

```bash
routerly model list --connection openai --status new --json
```

**Columns:**
- **ID** - model identifier
- **Provider** - provider name
- **Type** - the [model kind](../concepts/models.md#model-kind): `chat`, `embedding` or `decision` (`kind` in `--json`)
- **Endpoint** - base URL (custom endpoint or provider default)
- **Catalog** - tracking status: `(catalog)` (auto-synced), `(partial override)` (some fields locked), or empty (no catalog entry)
- **Status** - `enabled`, `disabled`, `new` or `unavailable (removed|deprecated)`
- **Conformance** - `unverified`, or `conformant` / `limited` with the date of the last `model conformance` run
- **Connection ID** - ID of the `routerly connections` entry backing this model, or `-` if the model has no matching connection (not yet migrated, or the caller lacks `connections:read`)

---

Reasoning (Ollama): `model list` has a `Reasoning` column and `model show` prints support (`supported`, `not supported`, `not detected`), the levels, the default (on/off, level) and where each comes from (detected/catalog, manual/catalog). `model edit --thinking on|off` and `--thinking-level low|medium|high` set the default (other capabilities are kept; the default is pinned manually); both are refused with a clear message when the model does not reason or does not offer the level, and `not detected` models get a hint to run `model detect`.

### `routerly model detect`

```
routerly model detect <id> [--json]
```

Probes the model again (`POST /api/models/:id/detect`, Ollama models only) and prints the support and levels. Requires `model:write` (admin and operator roles); a role without it gets `Permission denied: model:write is required`. Exit code `1` on 403, 404, 400 (not Ollama), 409 (connection disabled) or 502 (Ollama unreachable, the previous detection is kept).

### `routerly model show`

```
routerly model show <id> [--json]
```

Display all details of a model, including pricing, context window, capabilities, its **Kind** line (`chat model`, `embedding model` or `decision model`), and (if applicable) catalog tracking status. For a model included in a subscription (`billing: subscription`) the price lines read `subscription` and a `Billing` line says `Calls are not billed per token (included in subscription)`.

**Output includes:**
- Model configuration (ID, provider, endpoint, API key status, enabled flag)
- Pricing (input/output/cache rates, pricing tiers, context window)
- Capabilities (tools, thinking, vision, JSON, embedding, streaming, audio, decision) and, for a decision model, its kind and the note that request and response text is sent to the provider
- For capabilities taken from the catalog (not overridden), one `<capability> source` line per declared value: the official page URL, or `not declared`
- Catalog tracking section (only if the model is linked to a catalog entry):
  - **Auto-synced fields** - fields currently tracking the catalog
  - **Overridden fields** - locked fields with their catalog defaults shown
  - **Last synced** - timestamp of the most recent auto-sync

```bash
routerly model show gpt-5-mini
routerly model show gpt-5-mini --json
```

---

### `routerly model conformance`

```
routerly model conformance <id> [--json]
```

Run the provider conformance suite against a model and store the result. The suite sends a fixed corpus of requests through the same adapter path as production traffic (basic chat, multiple system messages, streaming, tool calling and tool-result continuation, JSON mode, vision, thinking). A case runs only if the model declares the capability. Requires `model:write`.

Prints one row per case (`pass`, `fail`, `skip`) and the overall status: `conformant` or `limited`. Exit code `1` when the status is `limited`. The result and its date appear in `routerly model list` and `routerly model show`; a model that was never checked shows `unverified`. A `limited` model stays enabled.

```bash
routerly model conformance gpt-5-mini
routerly model conformance gpt-5-mini --json
```

---

### `routerly model test`

```bash
routerly model test [ids...] [--connection <idOrLabel>] [--json]
```

Probes models with a minimal request and prints whether each answered and how long it took: a short ping for chat models, an embeddings call for embedding models, one yes/no question for decision models. Give several ids, or `--connection` for every model of that connection that is not unavailable (one call, 4 at a time). Models of a kind the gateway cannot call (audio, realtime, image, responses-only...) are **not called**: they print `not testable` with their kind, which is not a failure. A failure prints a readable reason first (the provider does not serve the model, not a chat model, credentials refused, rate limited...) and the provider's raw text only in brackets. The probe is billed by the provider. Exit code 1 when a probe fails, 0 when everything is ok or not testable. Needs `model:read`; same calls as **Test** in the dashboard.

### `routerly model add`

```
routerly model add --id <id> --provider <provider> [options]
```

| Option | Description |
|--------|-------------|
| `--id <id>` | Model identifier (e.g. `gpt-5-mini`), required |
| `--provider <provider>` | Provider: `openai`, `anthropic`, `anthropic-oauth`, `gemini`, `ollama`, `ollama-cloud`, `minimax`, `custom`, `azure-openai`, `bedrock`, `vertex`, required |
| `--connection <id\|label>` | Bind to an existing provider connection by id or label (see `routerly connections list`); omits inline credentials |
| `--endpoint <url>` | Custom API endpoint (uses provider default if omitted) |
| `--api-key <key>` | API key (stored plaintext; file permissions protect it) |
| `--price-untracked` | No tracked price (virtual aliases such as OmniRoute `auto/*`): calls are not priced and not counted in cost limits; not the same as free (0). Excludes the price options |
| `--input-price <usd>` | Cost per 1M input tokens in USD |
| `--output-price <usd>` | Cost per 1M output tokens in USD |
| `--cache-price <usd>` | Cache read cost per 1M tokens in USD |
| `--cache-write-price <usd>` | Cache write cost per 1M tokens in USD; unset, writes bill at the input price |
| `--daily-budget <usd>` / `--monthly-budget <usd>` | Global spend limit shorthand for `--limits-json` |
| `--limits-json <json>` | Limits array as JSON string |
| `--pricing-tiers-json <json>` | Pricing tiers array as JSON string |
| `--interactive` | Open interactive wizard for limits and pricing tiers |
| `--capabilities <list>` | Comma-separated capability declarations: `tools`, `thinking`, `vision`, `json`, `embedding`, `streaming`, `audio`, `reasoningEffort`, `verbosity`, `decision`. A bare key means true, `key=false` excludes the model for requests needing it (e.g. `tools,vision=false,streaming`). `functionCalling` is accepted as an alias of `tools`. `decision` makes the model a [decision model](../concepts/decision-providers.md) (it answers the decision questions over chat and is never a chat candidate); `decision=false` turns it back into a chat model; on a TypeSafe connection it stays on. On `model edit`, `--capabilities ""` clears all declarations. Unknown keys are rejected |
| `--kind <kind>` | The [model kind](../concepts/models.md#model-kind): `chat`, `embedding` (serves `/v1/embeddings`) or `decision`. Omitted on `add`: the catalog and the id decide (`text-embedding-3-small` is `embedding`). Pinned against the catalog sync. Refused when it contradicts `--capabilities` or on a decision provider with a kind other than `decision`. On `model edit`, a model in use is changed anyway and the routers, profiles and experiments using it are printed |
| `--timeout <ms>` | Upstream request timeout in ms (default 60000). On `model edit`, `0` resets to the default |
| `--privacy <json\|@file>` | [Privacy claims](../concepts/privacy.md#claims) overriding the connection's, per property: inline JSON or `@path` |

Azure, AWS Bedrock, Google Vertex, and ChatGPT-web-session providers accept
additional provider-specific flags (`--azure-resource`, `--aws-region`,
`--vertex-router`, `--cf-clearance`, etc.); see `routerly model add --help`.

**`--connection` vs. inline credentials:**
- With `--connection <id|label>`: the model binds to that existing connection. The value is matched against connection ids first, then labels; an unknown value fails with `Connection 'x' not found, see \`routerly connections list\`` (exit 1) and nothing is created. Without `connections:read` the value is sent unchanged and must be an id. No credential flags (`--api-key`, `--endpoint`, and the provider-specific credential flags) are sent; the connection already owns them. The connection's provider must match `--provider`.
- Without `--connection`: `--endpoint`/`--api-key` (and provider-specific flags) are sent inline, same as before the connections cutover. The service creates a dedicated, single-model connection with id `conn-for-<id>` from them and binds the model to it.

```bash
# Inline credentials (creates a dedicated conn-for-gpt-4o connection)
routerly model add --id gpt-4o --provider openai --api-key sk-...

# Bind to a preconfigured connection instead
routerly model add --id gpt-4o-mini --provider openai --connection conn-abc123
```

### `routerly model edit`

```
routerly model edit <id> [field options]
```

| Option | Description |
|--------|-------------|
| `--new-id <id>` | Change the model ID |
| `--provider <provider>` | Change provider |
| `--endpoint <url>` | Change API endpoint |
| `--api-key <key>` | Update API key |
| `--price-untracked` | No tracked price (virtual aliases such as OmniRoute `auto/*`): calls are not priced and not counted in cost limits; not the same as free (0). Excludes the price options |
| `--input-price <usd>` | Cost per 1M input tokens in USD |
| `--output-price <usd>` | Cost per 1M output tokens in USD |
| `--cache-price <usd>` | Cache read cost per 1M tokens in USD (empty string resets to the catalog value) |
| `--cache-write-price <usd>` | Cache write cost per 1M tokens in USD; unset, writes bill at the input price (empty string resets to the catalog value) |
| `--context-window <tokens>` | Context window size in tokens |
| `--capabilities <list>` | Declared capabilities (same syntax as `add`); an empty string clears them |
| `--kind <kind>` | Change the [model kind](../concepts/models.md#model-kind) (same values and rules as `add`) |
| `--timeout <ms>` | Upstream request timeout in ms (default 60000; `0` resets to default) |
| `--limits-json <json>` | Limits array as JSON string (**replaces** the existing limits) |
| `--pricing-tiers-json <json>` | Pricing tiers as JSON string (**replaces** the existing tiers) |
| `--pricing-schedule-json <json>` | Time-of-day price windows as a JSON array (**replaces** the existing windows; `[]` removes them). Each window: `from`, `to` (`24:00` allowed), `timezone`, `inputPerMillion`, `outputPerMillion`, optional `label`, `days`, `cachePerMillion`, `cacheWritePerMillion`, `pricingTiers`. API errors (overlap, timezone, tiers) are printed as they are. Without the flag the stored windows are kept. `--interactive` also edits the windows |
| `--interactive` | Open the interactive wizard for limits and pricing tiers |
| `--reset <fields>` | Return catalog-tracked fields to the catalog value (comma-separated) |

Only specified fields are updated. `model edit` does **not** accept
`--daily-budget`/`--monthly-budget`, `--connection` or the provider-specific
flags of `add`. Budgets are set with `--limits-json`, which replaces the whole
limits array, so include the limits you want to keep:

```bash
routerly model edit gpt-4o --limits-json '[{"metric":"cost","windowType":"period","period":"monthly","value":50}]'
```

To rebind a model to a different connection use the dashboard model form, or
the API's `PUT /api/models/:id` with a `connectionId` body field.

| Option | Description |
|--------|-------------|
| `--privacy <json\|@file>` | Replace the model's [privacy override](../concepts/privacy.md#where-claims-live) |
| `--clear-privacy` | Remove it: the connection's claims apply again. Mutually exclusive with `--privacy` (exit 1) |

```bash
routerly model edit gpt-4o --privacy @privacy.json
routerly model edit gpt-4o --clear-privacy
```

`model show` prints the model's own override and its effective claims.
### `routerly model enable` / `routerly model disable`

```
routerly model enable [ids...] [--connection <idOrLabel>] [--new] [--json]
routerly model disable [ids...] [--connection <idOrLabel>] [--json]
```

Enable or disable models for routing (needs `model:write`). `--connection` targets every model of that connection; with `--new` only the models loaded from the catalog and not yet reviewed (never the ones marked unavailable, such as a model the provider does not offer). Acting on a model clears its "new" mark. All-or-nothing: an unknown id changes nothing.

```bash
routerly model enable --connection openai --new
routerly model disable openai/gpt-4o
```

`model list` and `model show` display a Status (`enabled`, `disabled`, `new`, `connection disabled`, `orphan (connection missing)`, `unavailable (removed|deprecated|not offered by the provider|kind no router can use)`; `model list` also has a **Type** column and `kind` in `--json`). `model edit --reset <fields>` returns catalog-tracked fields (`inputPerMillion`, `outputPerMillion`, `cachePerMillion`, `cacheWritePerMillion`, `pricingTiers`, `contextWindow`, `capabilities`; comma-separated) to the catalog value.

### `routerly model schedule`

```bash
routerly model schedule <id> [--json]
```

Shows the time-of-day price windows of a model (label, days, from, to, timezone, prices, tiers), the price a call pays now (and the window it comes from) and the next price change. Set or remove the windows with `routerly model edit <id> --pricing-schedule-json '[...]'` (or `'[]'`); `--reset pricingSchedule` takes the catalog value. Needs `model:read`; editing needs `model:write`.

### `routerly model limits`

```
routerly model limits <id> [--json]
```

Remaining quota of each limit of a model: metric, window, used, max, remaining, reset time, source (`estimated` by Routerly; for a limit with a provider window the real origin, `provider`, `header`, `declared` or `measured`, followed by `(stale)` when a preferred source had expired) and reference (limits declared by the provider catalog). The interactive limit wizard (`model add/edit --interactive`) also offers `session` and `days` windows and the `provider_units` metric, with units per call, sharing across routers (`scope: global`) and provider window; when the window is not `balance` it then asks at what percentage of the limit to stop (`providerMaxPercent`, see [stop below 100%](../concepts/budgets-and-limits.md#stop-below-100-of-a-provider-window)). `model show` prints it as `(stop at 90% of unified-7d)`, and `model limits` shows the ceiling in the **Max** column. `--limits-json` accepts the field.

```bash
routerly model limits anthropic/claude-sonnet-5-5
```

### `routerly model remove`

```
routerly model remove <ids...> [--cascade]
```

All or nothing: when one model is missing or in use, nothing is removed. A model still used by a router (any kind, also through a router token), a profile or an experiment is not removed: the command exits `1` and lists each use (`<model>  router "<name>" (<id>)`). With `--cascade` the models are first removed from those routers, profiles and experiments (a scoring or judge model is replaced by its first fallback when there is one; an experiment judge without a model is removed), then deleted, in one operation that leaves nothing half-changed. The detached uses are printed.

### `routerly model discover`

Browse the built-in model catalog with capabilities and pricing. A model included in a subscription (`billing: subscription` in `--json`) shows `subscription` in both price cells, never `$0` (a free local model keeps `$0`).

```
routerly model discover [options]
```

| Option | Description |
|--------|-------------|
| `--provider <name>` | Filter by provider (`openai`, `anthropic`, `gemini`, `ollama`, …) |
| `--connection <id\|label>` | Only the catalog of that connection's provider; `★` means already on that connection (ROUT-768) |
| `--json` | Output raw JSON |

Displays a table of known models with their type (`chat`, `embedding`, `decision`), context window, modalities, and pricing. It does not group the same model offered by different providers and does not show the cache price: filter with `--provider` and compare the rows. Models already configured in your Routerly instance are marked with a `★`.

Pricing is shown as the per-1,000-token rate (the dashboard Discovery page shows per 1,000,000 tokens: multiply by 1000 to compare). A context window of `0` in `--json` means the catalog does not state it (the table prints it as `0k`). See [Compare prices across providers](../guides/compare-model-prices.md). Models that carry a `local` flag in the catalog **or** that are zero-priced on both input and output are labelled `free/local` in green - this covers Ollama and other self-hosted models regardless of whether the catalog explicitly marks them as local.

If the server does not yet expose the model catalog (older versions), the command exits gracefully with a message instead of an error.

```bash
routerly model discover
routerly model discover --provider anthropic
routerly model discover --json
```

---

## `routerly router`

Router commands are organised into sub-groups. The first argument is always a **router name or ID**.

**Concurrent changes.** A command that changes a router reads it first and sends back the `revision` it read (the router's, or the token's / member's for `token edit` and `member set-role`). If someone else changed the router in between, the service answers `409 revision_conflict`, nothing is saved, and the command stops with exit code `1`:

```
Error: Router "my-api" changed after it was read: nothing was saved. Run the command again.
```

The CLI does not retry on its own: running the command again reads the current router and applies your change to it. Commands with `--json` print `{ "error": "<message>", "code": "revision_conflict" }` on stdout instead. The `revision` values are visible in `router list --json`, `router show --json`, `router token list --json` and `router member list --json`. This applies to `router edit`, `routing update`, `routing policy enable|disable|reorder`, `model add|remove|set-prompt|reorder`, `passthrough exception add|remove|move`, `token edit`, `member set-role`, `call-config set|clear`, `privacy set|clear`, `compactor set|enable|disable|clear`, `rewrite set|clear`, `guardrails`, `pii add|remove`, `profiles set` and `optimizers config`.

### `routerly router list`

```
routerly router list [--json]
```

### `routerly router create`

```
routerly router create [options]
```

| Option | Description |
|--------|-------------|
| `--name <name>` | Router display name (required) |
| `--timeout <ms>` | Time-to-first-token timeout per model attempt, in ms (default `30000`, `0` disables it). Without streaming it bounds the whole response |
| `--routing-model <id>` | Model ID used for routing decisions |
| `--kind <kind>` | Router kind: `router` (default), `orchestrator`, or `passthrough`. Budgets/limits do not apply to a passthrough router's fixed pass-through entry, but do apply to any real target model added to it, exactly like on a `router`-kind router. |
| `--candidate <routerId>` | Candidate router for an orchestrator (repeatable). Order of repetition sets priority: the first `--candidate` given is highest priority. **Previously `--candidate <routerId>:<weight>`, now `--candidate <routerId>`** — the old colon-weight syntax is rejected with an error naming the new syntax; order of repetition on the command line replaces the numeric weight. |
| `--candidate-limit <spec>` | Usage limit for a candidate router (repeatable), format `<routerId>:<metric>:period\|rolling:...:<value>`. Requires a matching `--candidate`. |
| `--quota-alert` / `--quota-alert-tokens <n>` | Create the router with the [hourly token alert on quota models](../concepts/routing.md#quota-consumption) enabled, above `n` tokens an hour. Without them the router has no alert. Kind `router` only |
| `--no-quota-alert` | With `--quota-alert-tokens`: save the threshold, disabled |
| `--alert-quota-tokens-per-hour <n\|off>`, `--alert-cache-writes-per-message <n\|off>` | Create the router with the [consumption alerts](../concepts/routing.md#consumption-alerts) on, above `n`. Without them the router has none. Kind `router` only |
| `--auxiliary-requests <mode>` / `--auxiliary-model <id>` | Create the router with the [auxiliary requests](#routerly-router-edit) setting (`client` or `models` with at least one repeated `--auxiliary-model`; `off` is the default and sends nothing). Kind `router` only; needs `router:write` |
| `--forward-unreadable` / `--no-forward-unreadable` | Create the router with the [forwarding of what Security cannot read](../concepts/security.md#forwarding-what-cannot-be-read) on, or explicitly off (the default; without a flag nothing is sent). Both flags together are an error. Routers of kind `router` and `passthrough`; needs `router:write`. It applies only with Security on, which a new router does not have, so `--forward-unreadable` prints a warning |

```bash
# An orchestrator, routing to two candidate routers in priority order (first = highest priority)
routerly router create --name "Global" --kind orchestrator --candidate <router-id-1> --candidate <router-id-2>

# An orchestrator candidate with a usage limit
routerly router create --name "Global" --kind orchestrator \
  --candidate <router-id-1> --candidate <router-id-2> \
  --candidate-limit <router-id-1>:cost:period:daily:50
```

`--inhibit-cache-rewrites` / `--no-inhibit-cache-rewrites` and
`--inhibit-costlier-models` / `--no-inhibit-costlier-models` set the two
[inhibitions](#routerly-router-edit) at creation, with the same permissions as on
`router edit`; both are off by default and nothing is sent without a flag.

Candidate limit spec format (repeatable, requires a matching `--candidate`):
```
<router-id>:<metric>:period:<period>:<value>
<router-id>:<metric>:rolling:<amount>:<unit>:<value>
```
Metrics: `cost | calls | input_tokens | output_tokens | total_tokens` · Periods: `hourly | daily | weekly | monthly | yearly` · Units: `second | minute | hour | day | week | month`

### `routerly router clone`

```bash
routerly router clone <router> [--name <name>] [--json]
```

Copies a router, orchestrator or passthrough router through `POST /api/routers/:id/clone` (`<router>` is a name or id). The copy is named `<name> copy` (numbered when taken) unless `--name` is given, gets a new token shown once (a passthrough router without a real model gets none), has the caller as only member, and does not copy spend groups or token limits. `--json` prints the copy and its token.

Needs `router:write` (admin and operator; a viewer gets 403), plus `optimizers:manage` / `trace:capture` when the source uses optimizers or trace content (the error names the permission). A taken `--name` fails with 409 `router_name_taken`. The MCP equivalent is `clone_router`, which issues no token.

### `routerly router edit`

```
routerly router edit <router> [options]
```

| Option | Description |
|--------|-------------|
| `--name <name>` | New display name |
| `--timeout <ms>` | New time-to-first-token timeout per model attempt, in ms (`0` disables it). Without streaming it bounds the whole response |
| `--trace-content` | Record prompts and answers in the router's traces |
| `--no-trace-content` | Record metadata only: no prompts, no answers (default) |
| `--quota-priority` | Priority router for the `quota-reserve` policy: keeps using a quota-based model below the reserve threshold. Routers of kind `router` only: the API rejects it on a passthrough or orchestrator router (see `routerly router routing policy enable <router> quota-reserve --config '{"reservePercent":20}'`) |
| `--no-quota-priority` | Not a priority router: below the threshold the quota-based model goes last (default) |
| `--quota-last-resort` | Quota models (subscriptions, connections with `quotaBased`, declared non-rolling windows) go after the other models, unless the request names one. Kind `router` only. New routers get it by default |
| `--no-quota-last-resort` | Quota models are ranked like the others |
| `--quota-alert` | Enable the [hourly token alert on quota models](../concepts/routing.md#quota-consumption) (off by default). Needs a threshold, saved or given with `--quota-alert-tokens`. Kind `router` only |
| `--no-quota-alert` | Disable the alert; the saved threshold is kept. Both flags together are an error |
| `--quota-alert-tokens <n>` | Threshold of the alert: input plus output tokens on quota models in one UTC hour, a whole number of at least 1. Alone it saves the threshold and leaves the alert as it is |
| `--alert-quota-tokens-per-hour <n\|off>` | [Consumption alert](../concepts/routing.md#consumption-alerts) on the weighted quota tokens of the last 60 minutes: a whole number of at least 1 turns it on with that threshold, `off` turns it off and keeps the saved threshold. The other consumption alert is kept as saved. Kind `router` only; needs `router:write` (a viewer gets the `403` of the API) |
| `--alert-cache-writes-per-message <n\|off>` | Consumption alert on the cache write tokens per message of the last 60 minutes, judged from 5 requests with cache writes. Same `n` / `off` rules. Any other value is refused before any call: `--alert-cache-writes-per-message must be a whole number of at least 1, or off.` |
| `--optimizers` | Run the optimizer pipeline on this router (off by default). The saved optimizer configuration is kept either way |
| `--no-optimizers` | Run no optimizer on this router; the saved optimizer configuration is kept. Both flags together are an error |
| `--security` | Run guardrails and PII on this router (off by default). The saved configuration is kept either way |
| `--no-security` | Run no guardrail or PII on this router. On a router that is on, it shows how many rules and PII policies stop and asks to confirm (`--yes` skips the question; without a terminal and without `--yes` it fails and writes nothing). A refused question writes nothing, not even the other options of the command. Both flags together are an error |
| `--yes` | With `--no-security`: confirm turning security off without asking |
| `--forward-unreadable` | With Security on, forward part of what it cannot read, unchecked: unlisted paths, token-number input, `previous_response_id` on compaction, unreadable answers ([details](../concepts/security.md#forwarding-what-cannot-be-read)). It does not change `/passthrough/<slug>`. Off by default. Routers of kind `router` and `passthrough`; needs `router:write`. Warns if Security is off; `router show` prints the state |
| `--no-forward-unreadable` | Refuse what Security cannot read (default). Both flags together are an error |
| `--keep-model-in-tool-loop` | Keep the same model for every tool step of a task, on all protocols (Chat Completions, Messages, Responses). Off by default: every step is routed again. Router kind only; needs `router:write`. `router show` prints the state. See [Same model during tool use](../concepts/routing.md#same-model-during-tool-use-keepmodelintoolloop) |
| `--no-keep-model-in-tool-loop` | Route every tool step of a task again; the model may change between steps (default) |
| `--reasoning-output <mode>` | Where the model's reasoning goes: `standard` (each endpoint's standard field), `hide` (kept out of chat answers; the trace keeps it) or `default` (removes the setting: the provider's answer goes out as is). Any other value fails before anything is sent. Needs `router:write`. `router show` prints the state. See [Reasoning returned to the client](../reference/provider-compatibility.md#reasoning-returned-to-the-client) |
| `--auxiliary-requests <mode>` | Who serves the auxiliary requests of a client (title, summary and the like): `off` (default, removes the setting), `client` (the model the client asked for) or `models` (dedicated models, see `--auxiliary-model`). Kind `router` only |
| `--auxiliary-model <id>` | Dedicated chat model for the auxiliary requests; repeat it, the first is tried first and the others are reserves. Needs `--auxiliary-requests models`, which needs at least one |
| `--inhibit-cache-rewrites` | Inhibit cache rewrites: optimizers and compactor keep the part of the conversation already sent to a provider with [prompt cache](../concepts/compactor.md#prompt-cache) as it was. Rewriting it makes the provider write the whole context again, at 1.25x the input price. Needs `router:write` and `optimizers:manage` |
| `--no-inhibit-cache-rewrites` | A cached prefix may be rewritten (default). Same permissions. Both flags together are an error |
| `--inhibit-costlier-models` | Inhibit costlier models: never serve a model more expensive than the one the client asked for (routers of kind `router`). Needs `router:write` |
| `--no-inhibit-costlier-models` | A costlier model may be served (default). Both flags together are an error |
| `--moderation-fallback` | When a provider refuses a request for content-policy reasons, try another model of the router on a different provider (at most two) |
| `--no-moderation-fallback` | Return the original refusal to the client (default) |
| `--notification-channel <idOrName>` | Also send this router's events to a notification channel (repeatable, replaces the existing override). Requires `router:write` and `notification:write` |
| `--no-notification-channels` | Remove the router's notification channel override |
| `--candidate <routerId>` | Candidate router for an orchestrator (repeatable); order of repetition sets priority; replaces the existing candidate list. **Previously `--candidate <routerId>:<weight>`, now `--candidate <routerId>`** — the old colon-weight syntax is rejected with an error naming the new syntax; order of repetition on the command line replaces the numeric weight. |
| `--candidate-limit <spec>` | Usage limit for a candidate router (repeatable); requires `--candidate`, format `<routerId>:<metric>:period\|rolling:...:<value>` |

Traces always carry metadata (models, policies, guardrail outcomes, tokens,
timings). Prompts and answers are recorded only with `--trace-content`, and the
setting applies to every surface that reads a trace: the dashboard, the
Playground, and any integration exporting traces. A flag that is not passed
leaves the stored value alone. `router show` prints the quota alert as `Quota token alert:` (`off (default)`, or the state and the threshold), and the consumption alerts as `Consumption alerts:` (`none`, or `quota per hour > 200,000 tokens (on) · cache writes per message > 30,000 tokens (off)`). To always serve the model the client names, use the routing policy: `routerly router routing policy enable <router> model-preference --config '{"required":true}'`. `routerly router show` prints the current state
as `Traces: metadata only` or `Traces: metadata + content`. Its Routing section lists the bound routing and optimizer profiles (label, id, version) and the policies in force, marked `(from profile)` when they come from the profile. Its Security section prints what a request on the router runs, as the service resolves it (`POST /api/security/preview`): the profile (`none (no profile)`, `custom`, or label and id), the guardrail rules and the PII policies, `(none)` when empty. With `none (no profile)` both lists are empty even when Custom rules are saved.

`router show` prints both inhibitions and what they hold back, read from
[`GET /api/routers/:id/cache-settings`](../api/management.md#router-cache-settings)
(`--json` adds it as `cacheSettings`):

```
  Inhibit cache rewrites: on (optimizers and compactor keep the cached prefix as sent; lift with router edit --no-inhibit-cache-rewrites)
  Inhibit costlier models: off (a costlier model may be served; inhibit with router edit --inhibit-costlier-models)
  Cache risk: rewriting a cached prefix makes the provider write the whole context again, at 1.25x the input price
  Models with prompt cache: 2 of 3
  Skipped to keep the cache: ccr (optimizer step)
  Compactor held back for the cache: runs only over 90% of the context window on models with prompt cache
```

One `Skipped to keep the cache` line per skipped optimizer step; the compactor
line appears only while it waits. If the details cannot be read the command still
succeeds and prints `Cache details unavailable: <reason>`. On an orchestrator or
passthrough router the price ceiling reads `(no effect on a router of kind …)`.
Without the permission, `router create` and `router edit` fail with
`Error: Required permission: <permission>` and write nothing.

```bash
routerly router edit my-api --trace-content
routerly router edit my-api --no-trace-content

# Switch to another provider when one refuses a prompt for content-policy reasons
routerly router edit my-api --moderation-fallback

# Warn when the router consumes more than 200000 tokens on quota models in one hour
routerly router edit my-api --quota-alert --quota-alert-tokens 200000

# Warn when the last 60 minutes go over 200000 quota tokens, or over 30000 cache write tokens per message
routerly router edit my-api --alert-quota-tokens-per-hour 200000 --alert-cache-writes-per-message 30000
routerly router edit my-api --alert-cache-writes-per-message off

# Replace an orchestrator's candidates, in priority order (first = highest priority)
routerly router edit my-api --candidate <router-id-1> --candidate <router-id-2>

# Replace candidates, one with a usage limit
routerly router edit my-api \
  --candidate <router-id-1> --candidate <router-id-2> \
  --candidate-limit <router-id-1>:cost:period:daily:50
```

### `routerly router remove`

```
routerly router remove <router>
```

---

### Routing - `routerly router routing`

#### `routerly router routing show <router>`

```
routerly router routing show <router> [--json]
```

Display the routing configuration (auto-routing flag, routing model, reserve models and time budget of the `llm` policy, ranking algorithm, and policy stack). Everything about the policies and profiles comes from the service (`effectiveRouting` in `GET /api/routers`), so it is the same for every role and never needs `profiles:read`.

- `Routing profile:` and `Optimizer profile:` (label, id, version) appear when the router is bound to one; a bound profile that no longer exists is shown with `(not found: the default applies)`.
- The policy table is the one actually applied, headed `Policies from the routing profile` or `Policies from the router` (the router's own, or the default when it has none). Settings are shown as `key=value` with the stored setting names (the keys of `config` in `--json` and in the API, e.g. `circuitBreaker=0.5`), the same rendering as `routerly profiles show` and as the call configuration (`effort=override`); the dashboard shows the same settings with translated labels.
- The ranking algorithm is the effective one: `(profile <label>)` when a profile supplies it, otherwise `(router)`. `Routing model`, `Reserve models` and `Routing timeout` are what the `llm` routing policy really asks (`effectiveRouting.llmRouting`), with where the model comes from: `from the llm policy` or `from the router default`. When the `llm` policy is off the lines show what it holds, marked `llm policy not running`.

Routing warnings (`routingWarnings` of the API, never recomputed by the CLI) are printed in yellow after the profile lines, here and in the `Routing` section of `router show`: the routing model sharing a subscription with a target, a routing model on a subscription with no reserve on another connection, or every target on one subscription, each with the model, `provider/connection` and the suggested reserve. Nothing is printed when there are none or when an older server does not send the field. The same warnings go to stderr after `router create`, `router edit`, `router routing update`, `router routing policy enable|disable|reorder` and `profiles set` (the profile assignment), so `--json` stays valid. They need only `router:read`, so every role that can read the router sees them.

`--json` prints `{ routerId, routingProfileId, routingProfile?, rankingAlgorithm, rankingDecision? (with `decision-model`), rankingSource, policies, effectiveRouting, routingWarnings? }`, where `rankingSource` is `router` or `profile` and `effectiveRouting` is the object returned by the API (see [Management API](../api/management.md)). Fields only grew: none was removed.

#### `routerly router routing update <router>`

```
routerly router routing update <router> [options]
```

| Option | Description |
|--------|-------------|
| `--routing-model <id>` | Main model of the `llm` routing policy (must be in the model registry, otherwise the service answers 400) |
| `--fallback-models <ids>` | Comma-separated reserve routing models, tried in order when the main one gives no usable answer (empty string clears) |
| `--routing-timeout-ms <ms>` | Time budget of the whole `llm` policy, 500-120000, or `none` to clear; needs an `llm` policy on the router |
| `--auto-routing` / `--no-auto-routing` | Enable or disable auto-routing |
| `--ranking-algorithm <id>` | Ranking algorithm: how policy results become the candidate order: `default` or `decision-model`; any other value is rejected with exit code 1 |
| `--ranking-model <id>` | Decision model used by `--ranking-algorithm decision-model` |
| `--ranking-fallback-models <ids>` | Comma-separated reserve decision models, tried in order |
| `--ranking-timeout-ms <ms>` | Time budget of the whole ranking decision (default 8000) |
| `--ranking-min-confidence <0..1>` | Mean confidence below which the default algorithm ranks instead (default 0.5); outside 0..1 exits 1 without writing |

`--routing-model`, `--fallback-models` and `--routing-timeout-ms` write the `config` of the router's own `llm` policy (on or off), the place the policy reads first; they never add or switch on a policy. A router without an `llm` policy gets the router default updated instead (the policy uses it once added) and the command says so on stderr; `--routing-timeout-ms` is refused there. Permission: `router:write`, same as the rest of `routing update`; a role without it gets the API's 403.

If the router is bound to a routing profile, the profile's algorithm applies; the command still saves the router's value and prints `warning: router uses profile "<label>"; its ranking algorithm applies` to stderr.

#### `routerly router routing policy list <router>`

List all routing policies with their priority order, enabled status, and configuration. When the router is bound to a routing profile, the command prints `Routing profile:   <label> (<id>, v<n>)` and lists the profile's policies, which are the ones actually applied. Without a profile the output is the router's own policy stack.

#### `routerly router routing policy enable <router> <type>`

Enable a policy type (adds it to the stack if not present). Optionally pass `--config <json>` for policy-specific settings.

Available types: `health`, `context`, `capability`, `budget-remaining`, `window-pacing`, `rate-limit`, `llm`, `performance`, `fairness`, `cheapest`, `semantic-intent`, `decision`, `model-preference`, `quota-throttle` (config such as `{"dayCap":80,"weeklyCap":90}`), `quota-first`, `quota-reserve` (config `{"reservePercent":20}`; priority routers are set with `router edit --quota-priority`), `inertia` (config `{"mode":"always"}` or `{"mode":"savings","expectedCalls":3}`: `mode` is required when the policy is enabled, `ttlMinutes`, `fullStrengthTokens` and `expectedCalls` optional; checked like `window-pacing`; see [routing concepts](../concepts/routing.md#inertia))

The `decision` policy needs `mode` (`models` or `intents`) and `model` (a decision model); mode `intents` also needs `intents` (name → `examples` and `candidate_models`). See [routing policies](../concepts/routing.md#decision). `policy list` and `router show` print its models, reserves and the threshold in force (`minConfidence=0.6 (default)` when not set), and the intents as `intents=<name> (<n> examples) -> <models>`. An invalid config is refused with the field that is wrong.

```bash
routerly router routing policy enable my-api quota-first --config '{"onExhausted":"last-resort"}'
routerly router routing policy enable my-api health
routerly router routing policy enable my-api llm --config '{"memoryCount":3}'
routerly router routing policy enable my-api decision --config '{"mode":"models","model":"typesafe/jev-latest","minConfidence":0.6,"timeoutMs":4000}'
routerly router routing policy enable my-api decision --config '{"mode":"intents","model":"typesafe/jev-latest","intents":{"customer support":{"examples":["I want a refund"],"candidate_models":["openai/gpt-4o","openai/gpt-4o-mini"]}}}'
routerly router routing policy enable my-api model-preference --config '{"required":true}'
routerly router routing policy enable my-api context --config '{"allowCompaction":true,"feasibilityRatio":2}'
routerly router routing policy enable my-api window-pacing --config '{"kinds":["session","weekly"],"gain":1.5,"nearReset":0.2}'
routerly router routing policy enable my-api quota-throttle --config '{"dayCap":80,"weeklyCap":90}'
```

`window-pacing --config` is checked before saving with the same rule as the API: an unknown key (`gian`) or a value out of range prints `Error: Invalid policy config: config.gain: gain must be between 0.1 and 10` and exits with code 1 without saving. Fields and defaults: [routing concepts](../concepts/routing.md#window-pacing).

`quota-throttle --config` is checked the same way, field by field, with the rule of the API and the other surfaces: `--config '{"dayCap":101,"cap":1}'` prints `Error: Invalid policy config: config.cap: unknown setting "cap"; config.dayCap: dayCap must be between 0 and 100` and exits with code 1 without saving. Fields and defaults: [routing concepts](../concepts/routing.md#quota-throttle). The write needs `router:write` (`routerly profiles policy enable` needs `profiles:manage`); without it the API answers `403`, the CLI prints its message and exits with code 1. `router show` prints a `warning:` line when the policy is on and the router puts quota models last (`router edit --no-quota-last-resort` turns that off).

The `model-preference` policy accepts `bonus` (0 to 1) and `required` (boolean, default false): with `required: true` only the model named by the client is served (by its connection id or by its upstream name, such as `claude-sonnet-5-5`), see [`model-preference`](../concepts/routing.md#model-preference).

With a router bound to a routing profile, `enable` prints the same stderr warning as `disable` and `reorder` (see below).

The `context` policy accepts `allowCompaction` (boolean), `feasibilityRatio` (number greater than 1) and `compactScore` (number from 0 to 1); see [Compactor](../concepts/compactor.md#context-routing-policy-soft-mode). An invalid value is rejected on stderr with exit code 1, for example `Error: Invalid context policy config: feasibilityRatio: Too small: expected number to be >1`.

#### `routerly router routing policy disable <router> <type>`

Disable a policy without removing it from the stack.

If the router is bound to a routing profile, the command still saves the router's own stack and prints `warning: router uses routing profile "<label>" (<id>); its policies apply, the router's own policies are ignored. Edit the profile instead.` to stderr. The exit code does not change.

#### `routerly router routing policy reorder <router> <types>`

Reorder the policy stack. Provide a comma-separated list of types in the desired evaluation order; any unlisted policies are appended at the end.

If the router is bound to a routing profile, the command still saves the router's own stack and prints `warning: router uses routing profile "<label>" (<id>); its policies apply, the router's own policies are ignored. Edit the profile instead.` to stderr. The exit code does not change.

```bash
routerly router routing policy reorder my-api health,context,budget-remaining,llm,cheapest
```

---

### Privacy - `routerly router privacy`

Require destinations to declare zero retention, no training use and/or an allowed region. Off by default. See [Concepts: Privacy](../concepts/privacy.md).

#### `routerly router privacy show <router>`

```
routerly router privacy show <router> [--json]
```

Shows the router's own requirements, the bound profile's, the effective ones, and a table with every destination (`Destination`, `Role`, `Eligible`, `Reasons`, `Claims`). Above the table it says how many destinations receive requests, or that none is eligible and the router answers every request with a 503. `--json` prints the [diagnostics](../api/management.md#get-router-privacy) object (with `summary`). Requires `router:read`.

```bash
routerly router privacy show my-api
```

#### `routerly router privacy set <router>`

```
routerly router privacy set <router> [options]
```

Replaces the router's own requirements with the ones you pass. At least one option is required, otherwise the command exits 1.

| Option | Description |
|--------|-------------|
| `--zero-retention` | Only destinations that declare zero retention |
| `--no-training-use` | Only destinations that declare no training use |
| `--regions <list>` | Only these regions, comma separated (e.g. `eu,ch`) |
| `--verified-only` | Ignore `operator` claims |
| `--from-file <path>` | Start from a JSON file; the other options apply on top |
| `--json` | Print the saved router as JSON |

```bash
routerly router privacy set my-api --zero-retention --no-training-use
routerly router privacy set my-api --regions eu,ch --verified-only
```

**Output on success** (example):
```
✓ Privacy requirements saved for "my-api": zero-retention, no-training-use.
```

The service validates the shape; a `400` or `403` prints the error to stderr and exits 1. If the router is bound to a routing profile, the profile's requirements still apply on top. Requires `router:write`.

#### `routerly router privacy clear <router>`

```
routerly router privacy clear <router> [--json]
```

Removes the router's own requirements (a bound profile's stay). Output: `✓ Privacy requirements cleared for "my-api".` Requires `router:write`.
### Response rewrite - `routerly router rewrite`

Rewrite the final text answer with a model that adds no watermark. Off by default; never proves a watermark is gone. See [Guide: Response rewrite](../guides/response-rewrite.md).

#### `routerly router rewrite show <router>`

Show the rewrite settings. `--json` prints `{ "rewrite": <config> }`, or `{ "rewrite": null }`. Without a config: `Rewrite not configured (off: no extra call, the response is untouched)`.

#### `routerly router rewrite set <router>`

Create or modify the rewrite. Only the options you pass change. At least one option is required; enabling needs a model.

| Option | Description |
|--------|-------------|
| `--enable` / `--disable` | Turn it on (needs `--model`) or off; the settings are kept |
| `--model <id>` | Chat model that rewrites (local/Ollama or OpenAI-compatible, no watermark in its serving) |
| `--fallback-models <ids>` | Comma-separated reserve models, tried in this order when the main one fails, is too slow or returns nothing (empty string clears) |
| `--intensity <level>` | `light` (default), `medium`, `strong` |
| `--timeout <ms>` | Model call timeout (default 30000) |
| `--max-input <chars>` / `--max-output <chars>` | Longest answer rewritten (20000) / longest rewrite accepted (30000) |
| `--max-cost <usd>` | Ceiling on the extra cost of one rewrite |
| `--stream-max-chars <chars>` / `--stream-timeout <ms>` | Streaming hold limits (20000 / 60000) |
| `--json` | Print the stored rewrite as JSON |

```bash
routerly router rewrite set my-api --enable --model ollama/llama3 --intensity light
routerly router rewrite set my-api --max-cost 0.01 --timeout 20000
routerly router rewrite set my-api --disable
```

#### `routerly router rewrite clear <router>`

Remove the rewrite settings of a router.

### Compactor - `routerly router compactor`

Fit the request into the context window of the model of each attempt. Off by default. A saved compactor can be switched off and on without losing its configuration (`disable`, `enable`). See [Concepts: Compactor](../concepts/compactor.md).

#### `routerly router compactor show <router>`

Show the router's compactor, its `State` first (`on` or `off`). `--json` prints `{ "compactor": <config> }`, with `enabled` in the config, or `{ "compactor": null }` when none is set.

```
$ routerly router compactor show my-api

Compactor — my-api
  State:         on
  Mode:          over-threshold
  Context check: on
  Target:        70% of the context window
  Prompt cache:  rewrites inhibited: on models with prompt cache, compacts only over 90% of the context window
  Policies:
    1. on  clear-tool-results (recoverable) keep=5
    2. on  condense (recoverable)
    3. on  truncate-oldest (lossy)
```

`Prompt cache` says what a compaction does to a provider's [prompt cache](../concepts/compactor.md#prompt-cache) on this router: with rewrites inhibited (`router edit --inhibit-cache-rewrites`), the percent of the window that `always` and `over-threshold` wait for (90, or the target when higher); otherwise that a compaction drops the cached prefix. It is not printed while the mode is `never`.

`Summary reserves:` lists the ordered reserve models of the `llm-summary` policy, printed only when they are set.

Without a compactor: `Compactor not configured (mode never, context check on)`.

#### `routerly router compactor set <router>`

Create or modify the compactor. Only the options you pass change; a router without a compactor starts from mode `never` and no policies, saved **off** (turn it on with `enable`). A stored compactor keeps its on/off state. At least one option is required.

| Option | Description |
|--------|-------------|
| `--mode <mode>` | `never`, `if-needed`, `over-threshold` or `always` |
| `--target <percent>` | Percent of the model's context window to aim for, integer 10 to 100 (default 80) |
| `--summary-model <id>` | Model used by the `llm-summary` policy |
| `--summary-fallback <ids>` | Reserve models for `llm-summary`, tried in order when the summary model fails, times out or answers nothing. Comma-separated; an empty string clears the list. A model listed twice, or repeating the summary model, is rejected on stderr with exit code 1 |
| `--context-check <on\|off>` | Skip an attempt whose model cannot hold the request (default `on`) |
| `--enable <policy>` | Enable a policy, appended to the list if absent. Repeatable. Policies: `clear-tool-results`, `condense`, `llm-summary`, `truncate-oldest` |
| `--disable <policy>` | Disable a policy, kept in the list. Repeatable |
| `--order <ids>` | Run the listed policies first, in this order, comma-separated. Each must already be in the list |
| `--keep <policy=n>` | Recent turns or results the policy leaves untouched, integer >= 0. Repeatable. The policy must already be in the list |
| `--json` | Print the stored compactor as JSON |

```bash
routerly router compactor set my-api --mode if-needed --enable clear-tool-results --enable condense
routerly router compactor set my-api --mode over-threshold --target 70 --keep clear-tool-results=5
routerly router compactor set my-api --enable truncate-oldest --enable llm-summary --summary-model openai/gpt-4o-mini
routerly router compactor set my-api --summary-fallback openai/gpt-4o,anthropic/claude-3-5-haiku
```

Output: `✓ Compactor saved for "my-api" (mode if-needed).` On a router without a compactor it adds `Saved off. Turn it on with: routerly router compactor enable my-api`. Invalid values are rejected on stderr with exit code 1, for example `Error: --mode must be one of: never, if-needed, over-threshold, always.` or `Error: --enable must name a compactor policy, one of: clear-tool-results, condense, llm-summary, truncate-oldest. Got "foo".` or `Error: --summary-fallback lists a model twice.` An enabled `llm-summary` needs `--summary-model` with a known model id, and every reserve must be a known model too (the service rejects the update while the block is enabled).

#### `routerly router compactor enable <router>`

Turns the saved compactor on, changing only its flag. Output: `✓ Compactor enabled for "my-api".` It fails with exit code 1 when the router has no compactor: `run "routerly router compactor set my-api" first`. If the mode is `never` or no policy is on, it succeeds and adds a note that nothing is compacted yet. Enabling an enabled compactor saves it again and succeeds. `--json` prints `{ "compactor": <config> }`.

#### `routerly router compactor disable <router>`

Turns the compactor off and keeps its configuration. The router then runs as if it had no compactor: no policy runs and the context check stays on. Output: `✓ Compactor disabled for "my-api".` Same exit codes and `--json` as `enable`.

#### `routerly router compactor clear <router>`

Removes the compactor configuration, the saved block included. Output: `✓ Compactor cleared for "my-api".` With `--json`: `{ "compactor": null }`. Use `disable` to keep the configuration.

`set`, `enable`, `disable` and `clear` require `router:write` and `optimizers:manage`; `show` requires `router:read`.

---

### Call configuration - `routerly router call-config`

Set how a router calls its models (effort, max output tokens, verbosity) by request complexity. Off by default. See [Concepts: Call configuration](../concepts/call-configuration.md).

#### `routerly router call-config show <router>`

```
routerly router call-config show <router> [--json]
```

Shows the configuration in force and where it comes from. When the router is bound to a routing profile, the profile's configuration is shown (`Source` names it). `--json` prints `{ "source": "router" | "profile", "profileId"?, "callConfig": {...} | null }`. Requires `router:read`.

```bash
routerly router call-config show my-api
```

#### `routerly router call-config preview <router>`

```
routerly router call-config preview <router> --tokens <n> [--output-tokens <n>] [--tools] [--json]
```

With `--json` it prints `{ tier, applied, reason }`. When the configuration is off or no policy is enabled, `tier` and `applied` are `null`, `reason` is `off` or `no_policy` and the text says the request is sent unchanged. Says which tier a request of `--tokens` estimated input tokens falls in (with `--tools` it is at least medium; with `--output-tokens` and output thresholds set, the higher of the input and output tiers) and which settings it would be called with, using the configuration in force (the bound profile's, if any). Same rule as the dashboard Preview. Only the `tokens` policy is simulated: the `llm` and `decision` policies, in both modes, read the real request (see the Test page and Usage). Requires `router:read`.

`show` prints the ordered policies (`llm=openai/gpt-5-nano>openai/gpt-5-mini@5000 (values) > tokens`, main model first, then the reserves), the input and output thresholds, client values and tiers. `show` and `set` also print a non-blocking warning for incoherent combinations (tier low with effort high, a smaller tier set higher than a larger one, a policy in values mode with nothing to propose or a single max output tokens value). `routerly router call-config --help` explains the feature.

#### `routerly router call-config set <router>`

```
routerly router call-config set <router> [options]
```

Only the options you pass change. At least one option is required.

| Option | Description |
|--------|-------------|
| `--enable` / `--disable` | Turn the configuration on or off (tier data is kept). Mutually exclusive |
| `--tier <tier>` | `low`, `medium` or `high`: the tier the next three options apply to. Needs at least one of them |
| `--effort <level>` | `low`, `medium`, `high` or `unset` |
| `--max-output-tokens <n>` | Integer 16 to 1000000, or `unset`. A hard cap: longer answers are cut |
| `--verbosity <level>` | `low`, `medium`, `high` or `unset` |
| `--client-values <list>` | Per-setting policy, e.g. `effort=override,verbosity=keep` |
| `--thresholds <medium>,<high>` | Estimated input tokens where each tier starts; medium below high. The output thresholds are kept |
| `--medium-from-output-tokens <n\|none>` | Output tokens requested by the client (`max_tokens`) from which the tier is at least medium; `none` stops using it |
| `--high-from-output-tokens <n\|none>` | Output tokens requested by the client from which the tier is high; `none` stops using it |
| `--policies <list>` | Ordered policies that decide the tier, first = most relevant: `tokens`, `llm=<model>[@ms]`, `decision=<model>[@ms]`; `-` before a name switches it off; `none` = no policy (`default` is refused: no policy is on by default) |
| `--policy-mode <list>` | Mode of the model policies, e.g. `llm=values,decision=tier`. `values` = the model also proposes effort, max output tokens and verbosity inside the range of the tier columns; `tier` = default. Only `llm` and `decision`, and only when listed in the policies |
| `--from-file <path>` | Replace the whole configuration from a JSON file, before the other options apply |
| `--fixed-effort <on\|off>` | [Fixed effort per task](../concepts/call-configuration.md#fixed-effort-per-task): a task's tool steps keep the effort of its first round. `off` saves `false`; absent is off. Any other value exits 1 before any request. On a router without a call configuration it needs `--enable` or `--from-file`, otherwise `Error: This router has no call configuration: add --enable or --from-file.` |
| `--json` | Print the saved router as JSON |

```bash
routerly router call-config set my-api --enable --tier low --effort low --max-output-tokens 512
routerly router call-config set my-api --client-values effort=override --thresholds 3000,20000
routerly router call-config set my-api --policies tokens
routerly router call-config set my-api --policies llm=openai/gpt-5-nano@5000,tokens --policy-mode llm=values
routerly router call-config set my-api --policies llm=openai/gpt-5-nano>openai/gpt-5-mini@8000,tokens   # reserves after ">", tried in order
routerly router call-config set my-api --high-from-output-tokens 16000
routerly router call-config set my-api --fixed-effort off
```

**Output on success:**
```
✓ Call configuration saved for "my-api" (enabled).
```

**First enable.** `--enable` on a router that has no call configuration yet saves `fixedEffortPerTask: true` with it, as the dashboard does, and says so (the same happens with `--from-file` when the file does not name the field; a file that names it is kept as written):
```
✓ Call configuration saved for "my-api" (enabled).
Fixed effort per task: on (set on first enable; turn off with --fixed-effort off)
No tier sets an effort: the option applies once one does.
```
The second line appears only when no tier sets an effort and `clientValues.effort` is not `override`. `--fixed-effort off` in the same command wins (saved `false`). A configuration that already exists without the field stays off; `--fixed-effort on|off` prints the new value, and on a configuration that is off adds `Saved; the call configuration is off, so it does not apply yet.` With `--json` only the saved router is printed (the value is in `callConfig.fixedEffortPerTask`). `show` prints `Fixed effort: on` or `off` (off when the field is absent).

If the router is bound to a routing profile, a warning goes to stderr: the profile's configuration is in force and the router's own is ignored until the profile is unbound. Invalid options print the error to stderr and exit 1. Requires `router:write`. Profiles take the same fields as JSON (`routerly profiles update <id> --call-config @file`, with `policies[].config.mode` and the output thresholds).

#### `routerly report call-config <id>`

```
routerly report call-config <usage-id> [--json]
```

Shows how the call configuration decided one call: the tier and its source, each policy with its weight, answer (tier, or `failed` / `timeout` with the error) and, in values mode, its proposal with what was clamped, rejected or ignored; then the values combined (or the tier's values) and what reached the model. `--json` prints `{ applied, decision }` (the usage record `callConfig` and the `router:call-config` trace details). `routerly report calls` marks combined values in its Call config column (`low (values combined): ...`). When the provider compat rules turned thinking off for the call (ROUT-1057), each decision is printed first, one line with the model and the reason: a tool-call turn came back without its reasoning, or the provider refused the request about `reasoning_content` and was retried once. `--json` adds a `compat` array with the same decisions. The `Sent to the model` line also names, in words, each setting that was not sent and why (for example `effort (the model takes no effort in a request with tools)`, reason `tools_unsupported`). With [fixed effort per task](../concepts/call-configuration.md#fixed-effort-per-task) on, a `Fixed effort:` line and the end of the `Sent to the model` line say where the effort came from (`set by the first step of the task`, `kept from the task`, `decided again: configuration changed`, `not remembered, decided normally`; an unknown code prints `reason not recognized`); the same words close the Call config column of `routerly report calls`. With the option off nothing is added. Before them, one `Thinking off` or `Effort adjusted` line per [compat decision](../reference/provider-compatibility.md#openai) of the call (the effort asked, the one sent, and whether the provider refused it); `--json` carries them as `compat`.

#### `routerly report call <id>`

```
routerly report call <id> [--json]
```

Summarizes one call (record id or trace id; needs `report:read`) in four sections, preceded by **Experiment** on a call routed by an experiment (the experiment's name, or its id without `experiments:read`, `(deleted)` when gone; the variant, `(deleted)` when gone, `not recorded` on older calls with only the experiment token; the router of the variant, by name with `router:read`, by id otherwise; `Variant chosen:` the rotation's reason in words, e.g. `sticky, the caller keeps the variant it had`, or `not recorded (call made before the reason was recorded)`): **Request** (model asked or automatic, messages, tools, input tokens counted by the provider, Routerly's estimates before and after optimizers and compactor, effort and output limit asked), **Decision** (served model, `Decision policy: not decided (<reason>)` when the `decision` policy ran and did not decide, whether the router changed it, the reason code and the deciding policy, tier, settings applied and skipped, and with fixed effort per task on where the effort came from, e.g. `effort kept from the task`), **Response** (outcome, output tokens with `(reasoning N, provider|estimate)` or `(reasoning n/a)`, stop reason, tool calls, then one line `Total X ms, provider Y ms, first token Z ms, first answer token A ms, reasoning B ms, generation N tok/s, routing W ms (sum of its calls)`) and **Cost** (cost, or `Subscription: paid by quota` with the quota readings, never `$0`; optimizer and compactor savings with their percentage; cache; comparison with the requested model, or why it is not available; the routing calls with purpose, model, tokens, cost and policy weight; `Request total $X USD over N calls`, with `(plus subscription quota)` and `(partial: some costs unknown)` when they apply, or `Request total: subscription quota only` when nothing else was paid). A value that cannot be computed says why in words instead of a number: the total `not available: trace not recorded` (or, on Routerly's own calls, `the total is on the client request`), the first token `not streamed`, `not measured by this lane` or `no output` (the first answer token and the reasoning time also `only reasoning arrived`, the reasoning time `not streamed by the provider`), the generation speed `not available: not streamed`, `tokens not reported by the provider`, `no output`, `first token not measured by this lane`, `the answer arrived in a single chunk` or `not recorded (call written before 0.6.2)`. The speed counts output tokens only, over the time after the first output chunk (see [Latency and speed of a call](../api/management.md#call-latency-speed)). The estimate line ends with `(partial: images, documents or redacted thinking not counted)` when the request carried content the estimate cannot count. A routing, guardrail, judge or compaction call describes only itself, with the same timing line, and names the client request it belongs to. Unknown values print `n/a` or `unknown`. `--json` prints the summary computed by the service, the same as `summary` in `GET /api/usage/:id`. Each routing call listed under `Routing:` ends, when the `llm` policy had the [routing memory](../concepts/routing.md#llm) on, with `memory turn N (K logged, <state>)` (or `memory no identity`) and the tokens read from cache when the provider reported some; without the field nothing is printed.

#### `routerly report tool-loop <id>`

```
routerly report tool-loop <usage-id> [--json]
```

Shows what happened to the model of a task on one tool step, on a router with [Same model during tool use](../concepts/routing.md#same-model-during-tool-use-keepmodelintoolloop) on: one line per event (kept, released with the reason, fallback, failed), with the model and the task fingerprint. `<usage-id>` is the record id or the trace id. A call with no event says so (option off for its router, first step of a task, or trace not available). `--json` prints the trace events (`message`, `details`, `router`). Requires `report:read` (admin, operator and viewer among the built-in roles).

```bash
routerly report tool-loop 3f2b1c4d-8a51-4c0e-9d2a-5b7e6f1a2c3d
```
```
task a1b2c3d4e5f6  kept: the step stays on openai/gpt-5-mini
```

#### `routerly router call-config clear <router>`

```
routerly router call-config clear <router> [--json]
```

Removes the router's call configuration. Output: `✓ Call configuration cleared for "my-api".` Requires `router:write`.

---

### Models - `routerly router model`

A passthrough-kind router's model list always contains one **pass-through
entry** (`__passthrough__`) alongside zero or more real target models, in one
ordered array — it forwards the client's own credential unchanged and is
created automatically, never by hand. `model list` and `model reorder` render
it as `(pass-through) __passthrough__`, distinct from a real model ID.
`model add`, `model remove`, and `model set-prompt` all reject an attempt to
touch it (named stderr error, exit 1) — it has no prompt and can never be
removed. Reorder it like any other entry with `model reorder`.

#### `routerly router model list <router>`

List the models configured in the router in their saved order (column `#`), with their type (`chat` or `embedding`) and routing guidance. Embedding models are for clients calling `/v1/embeddings` and are never used for chat. On a
passthrough router, the pass-through entry is shown as `(pass-through)
__passthrough__`.

#### `routerly router model add <router> <model-id>`

```bash
routerly router model add my-api openai/gpt-5.2
routerly router model add my-api anthropic/claude-opus-4-6 --prompt "Use for complex reasoning"
```

| Option | Description |
|--------|-------------|
| `--prompt <text>` | Routing guidance for the LLM routing policy (not sent upstream) |

A model that cannot receive traffic (disabled, new, unavailable, or on a disabled or deleted connection) cannot be added: exit code `1` with the reason and what to do. The same applies to every command that writes a model into a router, profile or experiment ([`model_not_selectable`](../api/management.md#selecting-a-model-model_not_selectable)). Models already saved there stay.

```
Error: Model "openai/gpt-5.1" cannot be selected: it is disabled. Enable it in Models (routerly model enable openai/gpt-5.1) or choose another model.
```

Rejects `__passthrough__` (exit 1) — the pass-through entry cannot be added
manually. A model id that is not in the model registry is still added, with a
`Warning: Model "<id>" is not in the model registry` line on stderr (exit 0).

#### `routerly router model remove <router> <model-id>`

Remove a target model from the router. Rejects `__passthrough__` (exit 1) —
the pass-through entry is always present on a passthrough-kind router and
cannot be removed.

#### `routerly router model set-prompt <router> <model-id>`

Update (or clear) the routing guidance for a model. It is read by the LLM routing policy only and is never sent to the provider.

```bash
routerly router model set-prompt my-api openai/gpt-5.2 --prompt "Fast tasks only"
routerly router model set-prompt my-api openai/gpt-5.2 --prompt ""  # clear
```

Rejects `__passthrough__` (exit 1) — it forwards the request unmodified, so
there is no prompt to set.

#### `routerly router model reorder <router> <model-ids>`

Reorder target models: a comma-separated list of model IDs in the desired
order. Any model not mentioned is appended at the end, in its current
relative order. `__passthrough__` can appear anywhere in the list, including
first or last. An ID that is not a model of the router, or that is repeated,
is refused (exit 1) and the router is not changed; the message names the IDs.
Each model keeps its prompt, `enabled` flag and limits. `router show` numbers
the target models 1..n in this order.

```bash
routerly router model reorder my-api openai/gpt-5.2,anthropic/claude-opus-4-6

# Move the pass-through entry to the front of a passthrough router's model list
routerly router model reorder my-api __passthrough__,openai/gpt-5.2
```

Moving the pass-through entry to the front, as in the example above, makes
raw-forward the router's default outcome for every request reaching it
through its token: real models are never scored, regardless of how many are
configured. Anywhere else in the list, real models are scored and routed
normally, and the pass-through entry is used only as a last-resort fallback
when none of them turn out eligible. See
[Concepts: Architecture](../concepts/architecture.md#passthrough-which-path-a-request-takes)
for the full rule, including the fallback's forwarded-credential caveat.

A passthrough-kind router with real target models needs a Routerly bearer token
to be called directly on `/v1`. `router create` with a real model issues one and
shows it once; `model add` never does, and says to run `router token create`
when the router has no token. All tokens are revoked when a save removes the
last real model (`model remove`), leaving only the pass-through entry. No other
save touches the tokens.

#### `routerly router passthrough exception`

Exceptions send requests for specific model names to one of the passthrough
router's own real models. They apply to token-authenticated requests only,
never to `/passthrough/<slug>/*`. Rules are evaluated in order and the first
match wins. See
[Concepts: Architecture](../concepts/architecture.md#passthrough-exceptions).

```
routerly router passthrough exception list <router> [--json]
routerly router passthrough exception add <router> --match <pattern> --target <model-id> [--position <n>] [--json]
routerly router passthrough exception remove <router> <id> [--json]
routerly router passthrough exception move <router> <id> (--to <n> | --before <id>) [--json]
```

| Command | Option | Description |
|---------|--------|-------------|
| `list` | `--json` | Print the exceptions array, `[{ id, match, targetModelId }]` (`[]` when empty) |
| `add` | `--match <pattern>` | Requested model name to match: exact, case-sensitive, `*` matches any sequence (required) |
| `add` | `--target <model-id>` | One of the router's own models, see `router model list` (required) |
| `add` | `--position <n>` | 1-based position of the new rule (default: last) |
| `add` | `--json` | Print the saved exceptions array |
| `remove` | `<id>` | Id of the rule as shown by `list`; an unambiguous prefix is enough |
| `remove` | `--json` | Print the remaining exceptions array |
| `move` | `<id>` | Id (or unambiguous prefix) of the rule to move |
| `move` | `--to <n>` / `--before <id>` | New 1-based position, or place the rule right before another rule (exactly one) |
| `move` | `--json` | Print the saved exceptions array |

```
routerly router passthrough exception add my-passthrough --match 'gpt-4*' --target openai/gpt-4o
routerly router passthrough exception list my-passthrough
routerly router passthrough exception move my-passthrough exc_3fa9c2d1e0 --to 1
routerly router passthrough exception remove my-passthrough exc_3fa9c2d1e0
```

Errors exit with code `1`. Without `--json` the message goes to stderr (`Error: No exception with id "exc_x"…`). With `--json` the error is printed on stdout as `{ "error": "<message>", "code": "<code>" }`, so a script can parse both outcomes. Codes: `exception_not_found`, `ambiguous_id`, `not_passthrough`, `invalid_target`, `invalid_match`, `invalid_position`, `invalid_arguments`, or the service code (`validation_failed`, `exceptions_not_supported`, `exception_target_not_in_router`, `exception_duplicate_match`).

The order is the matching order (first match wins), so `move` changes behaviour
when patterns overlap. `list` prints a table with `#` (position), `Id`, `Match`
and `Target` columns, or `No exceptions: every request follows the router's
model list.` when there are none. `add` prints `✓ Exception <id> added to
"<router>" at position <n>: <match> → <target>`; `remove` and `move` print the
affected id.

Errors go to stderr with exit code 1: a router that is not passthrough-kind, an
empty `--match`, a `--target` that is not one of the router's models (the
pass-through entry is rejected too), a duplicate `--match`, an unknown or
ambiguous id, a position outside the list, or `move` without exactly one of
`--to`/`--before`. The message is the service's `message`.

---

### Tokens - `routerly router token`

#### `routerly router token list <router>`

List all API tokens for the router, with their creation and last use.

```bash
routerly router token list my-api
routerly router token list my-api --json
```

`--json` prints the tokens as the API returns them (never the secret), each with its `revision`.

Output columns: **ID**, **Snippet**, **User**, **Labels**, **Tags**, **Created**, **Last used**, **Per-model limits**.

**Last used** reads `never` when no call with the token has been recorded on this installation. It does not mean that the token is lost or should be revoked. `routerly router show` prints the same on each token line.

#### `routerly router token create <router>`

Create a new router API token. The token value is shown **once only**.

```bash
routerly router token create my-api
routerly router token create my-api --tag environment=prod --tag team=backend
routerly router token create my-api --scopes batch,internal
printf %s "$TOKEN" | routerly router token create my-api --token-stdin
```

| Option | Description |
|--------|-------------|
| `--token <value>` | Use this value instead of a generated one. Same rule as the dashboard (an `sk-rt-` prefix, length and characters) and unique across routers and experiments. The value stays in the shell history: prefer `--token-stdin` |
| `--token-stdin` | Read the value from the first line of standard input. Cannot be combined with `--token` |
| `--user <user>` | Assign the token to a user (email or id): its calls count toward that user's [spend limits](#routerly-spend-limits). Looking up an email needs `user:read`; an id does not |
| `--labels <list>` | Comma-separated free-text labels shown next to the token in the dashboard |
| `--scopes <list>` | Comma-separated free-form scopes (e.g. `batch,internal`), stored with the token for your own bookkeeping |
| `--tag <key=value>` | Attach key-value metadata to the token (repeatable). Tags are included in every usage record created with this token. |

```bash
routerly router token create Test --scopes batch,internal --labels nightly
```
```
✓ Token created for router "Test".

Token (save this - shown only once):
sk-rt-d551c6a3bc1c126f938839ec654806ebd0a86968824b81ccf81fb842ea82f54f
  ID:      b75b0cf0-5ba9-4c42-af93-e92059180cae
  Snippet: sk-rt-d551…
  Labels:  nightly
  Scopes:  batch, internal
```

#### `routerly router token edit <router> <token-id>`

Update the user, tags or spending limits of an existing token. Requires `token:write` or `router:write`, like `token create`.
`token list` shows the assigned user (a short id without `user:read`).

```bash
routerly router token edit my-api abc123 --tag environment=staging --tag team=qa
```

| Option | Description |
|--------|-------------|
| `--labels <list>` | Replace all labels with this comma-separated list. Omit to keep existing labels unchanged. |
| `--scopes <list>` | Replace all access scopes with this comma-separated list. Omit to keep existing scopes unchanged. |
| `--tag <key=value>` | Replace all tags with these key-value pairs (repeatable). Omit to keep existing tags unchanged. |
| `--add-limit <spec>` | Add a limit (repeatable) |
| `--remove-limit <spec>` | Remove a limit matching model+metric+window (repeatable) |
| `--limits-mode <spec>` | `<model>:replace\|extend\|disable` (repeatable) |
| `--user <user>` | Assign the token to a user (email or id) |
| `--clear-user` | Remove the user from the token. Cannot be combined with `--user` |

#### `routerly router token remove <router> <token-id>`

Revoke and delete an API token.

---

### Members - `routerly router member`

#### `routerly router member list <router>`

List router members with their role.

```bash
routerly router member list my-api
routerly router member list my-api --json
```

`--json` prints the members as the API returns them (`userId`, `role`, `origin`, `revision`).

#### `routerly router member add <router>`

```bash
routerly router member add my-api --email user@example.com --role viewer
```

| Option | Description |
|--------|-------------|
| `--email <email>` | Member's email address |
| `--role <role>` | Role to assign (`admin`, `editor`, `viewer`, or a custom role) |

#### `routerly router member set-role <router>`

```bash
routerly router member set-role my-api --email user@example.com --role editor
```

#### `routerly router member remove <router>`

```bash
routerly router member remove my-api --email user@example.com
```

---

### Guardrails - `routerly router guardrails`

Manage the content guardrail configuration for a router. Guardrails evaluate each request and/or response against an ordered list of rules; each enabled rule is evaluated and triggers its configured actions independently.

#### `routerly router guardrails <router>`

Show the current guardrail configuration.

```bash
routerly router guardrails my-api
routerly router guardrails my-api --json   # raw JSON output
```

Output example:

```
Guardrails — my-api

Injection detection: on (reads: new)
Rules:
  #     Type          Target      Summary
  0     regex         request     2 pattern(s) [reads: new]
  1     semantic      both        model: text-embedding-3-small, 3 example(s), threshold: 0.82 [reads: conversation]
  2     topic         request     model: claude-haiku-4-5, threshold: 0.5 [inject] [reads: user]
  3     moderation    response    model: claude-haiku-4-5, threshold: 0.5
```

The Target column is the side a rule judges (`request`, `response`, `both`, or `inject` for a rule that only steers); `[inject]` in the summary marks a rule that also appends its instruction to the request system prompt. `[reads: …]` is the [text a request rule checks](../concepts/security.md#which-text-is-checked). The first line says whether injection detection is on and what it reads, also when it is off.

#### Adding a security rule

```bash
routerly router guardrails my-api --add-rule
```

Launches an interactive wizard. Steps:

1. **Rule type**: choose from:
   - `regex`: block requests/responses matching regex patterns
   - `semantic`: block semantically similar content using embeddings
   - `topic`: block off-topic requests using an LLM judge
   - `moderation`: detect harmful content using an LLM judge

2. **Scope flags** (topic/moderation only):
   - Three independent checkboxes: Request (judge the user message), Inject (append to system prompt), Response (judge the model response)
   - At least one must be enabled
   - Request and response toggle hard blocks + logging; Inject is soft steering only
   - For regex/semantic: choice of request, response, or both (no inject option)

3. **Judge configuration** (topic/moderation only, when Request and/or Response is checked):
   - Judge model ID: select from available models (filtered to exclude embedding-only models)
   - Optional fallback judge models: comma-separated list of model IDs to try if the primary is unavailable or errors. If the primary model returns a budget-exceeded error, fallbacks are not tried (fail-closed).

4. **Threshold**: harm score for moderation (default 0.5, triggers when score > threshold), or topic score for topic (default 0.5, triggers when score < threshold for off-topic).

5. **Type-specific fields**: prompts depend on the rule type selected.
   - **Regex**: regex patterns (one per line, case-insensitive)
   - **Semantic**: embedding model, fallback models, example phrases to block, similarity threshold
   - **Topic**: allowed-topics description
   - **Moderation**: policy in plain words (required; used for injection, and the judge scores how much content violates it)

6. **Text checked** (rules that judge requests): `new` (default), `user` or `conversation`.

New rules are appended to the end of the list and are active by default.

#### Removing a security rule

```bash
routerly router guardrails my-api --remove-rule 2   # delete rule at index 2
routerly router guardrails my-api --rule 0 --request-rounds first   # skip tool rounds of a conversation already judged
routerly router guardrails my-api --rule 0 --request-scope conversation
routerly router guardrails my-api --injection-scope user
```

| Option | Description |
|--------|-------------|
| `--remove-rule <index>` | Remove the security rule at 0-based index |
| `--rule <index>` | Rule changed by `--request-rounds` and `--request-scope` (0-based index of a saved rule; with `--add-rule` the new rule comes after). Not combinable with `--remove-rule` |
| `--request-scope <user\|new\|conversation>` | [Text of a request](../concepts/security.md#which-text-is-checked) that `--rule` checks. `new` (default) removes the saved field. Only for rules that judge requests. Forwarded formats that are not conversations are read whole whatever the scope |
| `--injection-scope <user\|new\|conversation>` | Text that injection detection checks. With detection off it is saved, a warning goes to stderr and the exit code is 0: nothing is switched on |
| `--request-rounds <every\|first>` | How often the request judge of `--rule` runs in a tool-call loop. `every` (default) judges every round; `first` skips a tool round only when the server already judged the same conversation and the rule passed it ([when](../concepts/security.md#tool-call-rounds-requestrounds)); no effect on Passthrough routers. Only for rules that judge requests (target `request` or `both`). `detectInjection` still scans every round |

---

### PII: `routerly router pii`

Manage PII scrubbing policies for a router. PII detection and scrubbing configuration uses policies, each with its own entity set, patterns, direction, and streaming buffer.

#### `routerly router pii list <router>`

List all PII policies for a router.

```bash
routerly router pii list my-api
routerly router pii list my-api --json
```

Output example:

```
PII policies - my-api
  #   Enabled   Target     Entities
  0   yes       both       EMAIL, PHONE, CREDIT_CARD, SSN, IBAN
  1   yes       request    EMAIL, PHONE
```

Policies are identified by their 0-based index (`#` column).

#### `routerly router pii add <router>`

Add a new PII policy.

```bash
routerly router pii add my-api
routerly router pii add my-api --mode reversible
```

`--mode redact|reversible` (default `redact`). `reversible` masks the request with numbered placeholders (`[EMAIL_1]`) and restores the original values in the answer; the wizard skips the target step (the request is always masked, the answer always restored; stored as `request`) and the buffer step. `pii list` shows the mode column. See [PII scrubbing](../concepts/security.md#reversible-mode).

Launches an interactive wizard. Steps:

1. **Target**: `request`, `response`, or `both` (which side(s) to scrub)
2. **Entities**: comma-separated list of entity types to detect (EMAIL, PHONE, CREDIT_CARD, SSN, IBAN). Leave empty to include none.
3. **Custom patterns**: comma-separated regex patterns to scrub in addition to entity detection. Leave empty for none.
4. **Output buffer size**: (response scrubbing only) suffix buffer size in characters (default 30, valid range: 10 to 500). Used to catch patterns spanning chunk boundaries when streaming. Prompted only when target includes response.

#### `routerly router pii remove <router> <index>`

Remove a PII policy by its 0-based index (from `pii list`).

```bash
routerly router pii remove my-api 0   # Remove the first policy
routerly router pii remove my-api 1   # Remove the second policy
```

The index is validated against the current policy list.

---

## `routerly integrations`

Manage metric export integrations for external observability platforms.

### `routerly integrations list`

```
routerly integrations list [--json]
```

Lists all configured integrations in a table with ID (truncated), Type, Enabled status, and Name/Endpoint.

**Table columns:**
- **ID** - integration UUID (first 8 chars)
- **Type** - provider type (prometheus, otel, datadog, grafana, influxdb, webhook)
- **Enabled** - yes/no status
- **Name/Endpoint** - friendly name or primary identifier

**JSON output:**
```json
{
  "integrations": [
    {
      "id": "int-uuid",
      "type": "prometheus",
      "enabled": true,
      "name": "Prometheus"
    },
    {
      "id": "int-uuid2",
      "type": "datadog",
      "enabled": true,
      "name": "Datadog Prod",
      "apiKey": null,
      "site": "datadoghq.com"
    }
  ]
}
```

### `routerly integrations add`

```
routerly integrations add --type <type> [options]
```

Creates a new integration. Type-specific options vary. Without options, launches an interactive wizard.

| Option | Description |
|--------|-------------|
| `--type <type>` | Required. One of: `prometheus`, `otel`, `datadog`, `grafana`, `influxdb`, `webhook` |
| `--name <name>` | Friendly name (prompted if omitted) |

**Type-specific options:**

**Prometheus** (pull-based, optional auth):
```bash
routerly integrations add --type prometheus --name "Prometheus" --auth-token my-token
```

| Option | Description |
|--------|-------------|
| `--auth-token <token>` | Optional bearer token for `/metrics` endpoint auth |

**OpenTelemetry** (push):
```bash
routerly integrations add --type otel --name "OTEL Collector" \
  --endpoint http://localhost:4318 \
  --protocol http \
  --header "Authorization: Bearer token" \
  --header "X-Custom: value"
```

| Option | Description |
|--------|-------------|
| `--endpoint <url>` | Required. Base URL of the OTLP receiver (e.g. `http://localhost:4318`). Routerly appends `/v1/metrics`, and `/v1/traces` when trace export is on. A trailing `/v1/traces` or `/v1/metrics` pasted by mistake is removed. |
| `--protocol <proto>` | Required. `http` or `grpc` (default: `http`) |
| `--header <key=value>` | Optional custom header (repeatable, format: `Key: Value`) |

**Datadog** (push):
```bash
routerly integrations add --type datadog --name "Datadog Prod" \
  --api-key dd_key_123 \
  --site datadoghq.com
```

| Option | Description |
|--------|-------------|
| `--api-key <key>` | Required. Datadog API key |
| `--site <site>` | Site identifier (default: `datadoghq.com`). Options: `datadoghq.com`, `datadoghq.eu`, `us3.datadoghq.com`, `us5.datadoghq.com`, `ddog-gov.com` |

**Grafana Cloud** (push):
```bash
routerly integrations add --type grafana --name "Grafana" \
  --url https://prometheus-blocks-prod-us-central1.grafana.net/api/prom/push \
  --username 123456 \
  --api-key glc_key_123
```

| Option | Description |
|--------|-------------|
| `--url <url>` | Required. Prometheus remote_write endpoint |
| `--username <id>` | Required. Numeric Grafana Cloud instance ID |
| `--api-key <key>` | Required. Grafana Cloud API key |

**InfluxDB** (push):
```bash
routerly integrations add --type influxdb --name "InfluxDB" \
  --url http://localhost:8086 \
  --token influx_token_123 \
  --org routerly \
  --bucket metrics
```

| Option | Description |
|--------|-------------|
| `--url <url>` | Required. InfluxDB server URL |
| `--token <token>` | Required. InfluxDB API token |
| `--org <org>` | Required. Organization name |
| `--bucket <bucket>` | Required. Target bucket name |

**Webhook** (push):
```bash
routerly integrations add --type webhook --name "Webhook" \
  --url https://example.com/metrics \
  --secret signing_secret_123 \
  --header "X-Custom: value"
```

| Option | Description |
|--------|-------------|
| `--url <url>` | Required. HTTPS endpoint for metric POST requests |
| `--secret <secret>` | Optional. If set, requests are HMAC-SHA256 signed (header: `X-Routerly-Signature`) |
| `--header <key=value>` | Optional custom header (repeatable, format: `Key: Value`) |

**Trace export** (`otel` and `webhook` only):

| Option | Description |
|--------|-------------|
| `--traces` | Also export request traces, not only metrics |
| `--trace-sample-rate <rate>` | Fraction of traces to export, `0`..`1` (default `1`, all of them) |

```bash
routerly integrations add --type otel --name "Tempo" \
  --endpoint http://localhost:4318 \
  --traces --trace-sample-rate 0.1
```

Passing `--traces` on any other type is an error. See
[`routerly integrations traces`](#routerly-integrations-traces) for what gets exported.

### `routerly integrations traces`

```
routerly integrations traces <id> <on|off> [--sample-rate <rate>]
```

Turns request-trace export on or off for an existing `otel` or `webhook`
integration, without touching its metric export.

| Parameter | Description |
|-----------|-------------|
| `<id>` | Integration ID (full UUID or first 8 chars) |
| `<state>` | `on` or `off` |
| `--sample-rate <rate>` | Fraction of traces to export, `0`..`1` (default `1`); ignored with `off` |

```bash
routerly integrations traces int-uuid2 on --sample-rate 0.25
routerly integrations traces int-uuid2 off
```

What each type receives:

| Type | Shape |
|------|-------|
| `otel` | Native OTLP spans on `<endpoint>/v1/traces`: a `routerly.request` root span with one `routerly.<phase>` child per pipeline phase, and each trace entry as a span event |
| `webhook` | One POST per completed request, `{ "source": "routerly", "type": "trace", "timestamp", "trace": { "id", "routerId", "entries" } }`, signed like the metric payloads when a secret is set |

Sampling is per request and decided once, so a sampled-out request produces no
partial export. Prompts and answers appear in the exported entries only for
routers with trace content enabled (`routerly router edit <router> --trace-content`).

### `routerly integrations remove`

```
routerly integrations remove <id>
```

Deletes an integration by ID. Prompts for confirmation.

| Parameter | Description |
|-----------|-------------|
| `<id>` | Integration ID (full UUID or first 8 chars) |

### `routerly integrations test`

```
routerly integrations test <id>
```

Tests connectivity to the external system. For Prometheus (pull-based), the test is a no-op. For push-based integrations, sends a real metric payload and reports success or error.

| Parameter | Description |
|-----------|-------------|
| `<id>` | Integration ID (full UUID or first 8 chars) |

**Output:**
```
Testing integration int-uuid2 (Datadog)...
✓ Connection successful
```

Or on failure:
```
✗ Connection failed: HTTP 401 Unauthorized
```

### `routerly integrations enable`

```
routerly integrations enable <id>
```

Activates an integration (sets `enabled: true`). Metric pushes resume.

| Parameter | Description |
|-----------|-------------|
| `<id>` | Integration ID |

### `routerly integrations disable`

```
routerly integrations disable <id>
```

Pauses an integration (sets `enabled: false`). Metric pushes stop without deleting the configuration.

| Parameter | Description |
|-----------|-------------|
| `<id>` | Integration ID |

---

## `routerly user`

### `routerly user list`

```
routerly user list [--json]
```

The table has an `Access` column: `local` for a password account, `SSO: <system id>` for an account created by a sign-in system (see [Single sign-on](../guides/single-sign-on.md)), followed by `(suspended)` when the account is suspended. With `--json`, prints an array of `id`, `email`, `roleId`, `routerIds`, `language` (`null` if the user has not chosen one), `source` (`local` or `sso`) `ssoProviderId` (`null` for local accounts) and `suspendedAt` (suspension date, `null` if active). Secret-bearing fields are never printed. The CLI itself stays English-only.

### `routerly user add`

```
routerly user add --email <email> --role <role>
```

You will be prompted for the new user's password.

### `routerly user remove`

```
routerly user remove --email <email>
```

---

## `routerly role`

### `routerly role list`

```
routerly role list [--json]
```

### `routerly role add`

```
routerly role add --id <id> --name <name> [--permissions <perm1,perm2,...>]
```

Available permissions: `router:read`, `router:write`, `model:read`, `model:write`, `user:read`, `user:write`, `report:read`, `settings:read`, `settings:write`, `notification:write`, `token:read`, `token:write`, `role:write`, `audit:read`, `modules:read`, `connections:read`, `connections:manage`, `resilience:read`, `resilience:manage`, `profiles:read`, `profiles:manage`, `optimizers:read`, `optimizers:manage`, `experiments:read`, `experiments:manage`, `trace:capture`, `trace:read`, `config:export`, `config:secrets`, `config:import`.

### `routerly role edit`

```
routerly role edit <id> [--name <name>] [--permissions <perm1,perm2,...>]
```

### `routerly role remove`

```
routerly role remove <id>
```

---

## `routerly audit`

### `routerly audit list`

List audit log entries.

```
routerly audit list [options]
```

| Option | Description |
|--------|-------------|
| `--user <email>` | Filter by user email or ID |
| `--action <str>` | Filter by action substring (e.g. `model:create`) |
| `--from <date>` | Start date (ISO format, e.g. `2026-01-01`) |
| `--to <date>` | End date (ISO format, e.g. `2026-12-31`); a date alone includes that whole day (UTC) |
| `--limit <n>` | Max entries to return (default: 50) |
| `--changes` | Only entries that recorded a configuration change (`withChanges=true`); these can be undone with `audit revert` |
| `--json` | Output raw JSON |

The first column is the entry `ID`, used by `audit show` and `audit revert`.

Examples:

```
routerly audit list
routerly audit list --user admin@example.com --limit 20
routerly audit list --action model:create --json
routerly audit list --from 2026-01-01 --to 2026-06-30
routerly audit list --changes
```

Requires `audit:read` permission.

### `routerly audit show`

Show one entry: who, when, action, result, the object (router or profile name; its id when you cannot read it or it is gone; `Settings`), `Undoes <id>` for an undo, and a `Field | Before | After` table. A value that was absent reads `not set`; a secret reads `value not recorded`. When the service reports them, `Undone by <id>` and `Undo requires: <permissions>` (or `Undo not available: <reason>`) are shown too.

```
routerly audit show <id> [--json]
```

`--json` prints the entry as returned by `GET /api/audit/:id`. Requires `audit:read` (admin and read-only roles; an operator gets `You need the audit:read permission to read audit entries.`, exit 1). An unknown entry, or one of a router outside your scope, gives `Audit entry <id> not found (or not visible to you).`, exit 1.

### `routerly audit revert`

Undo the configuration change recorded by an entry (`POST /api/audit/:id/revert`). The fields go back to their value before the change through the same route that made it, with your permissions, and a new audit entry (`Undoes <id>`) records it.

```
routerly audit revert <id> [--yes] [--confirm-disable-security] [--confirm-data-loss] [--json]
```

| Option | Description |
|--------|-------------|
| `-y, --yes` | Do not ask for confirmation. Without a terminal it is required: otherwise the command exits 1 and writes nothing |
| `--confirm-disable-security` | Confirm an undo that turns a router's security off. Without it the service refuses (`security_disable_unconfirmed`); in a terminal the CLI explains and asks again |
| `--confirm-data-loss` | Confirm an undo that makes the usage retention stricter and deletes records (the undo does not bring them back). Without it the service refuses (`data_loss_unconfirmed`); in a terminal the CLI explains and asks again |
| `--json` | Print the API answer (or the error body, exit 1) on stdout; needs `--yes`, the summary goes to stderr |

The command first prints a summary (`<field>: <current> -> <restored>`), asks `Undo this change?` (default no), then reports `Undone <id>.`, the restored fields and the skipped ones (values not recorded, fields that cannot be undone). Refusals, exit 1, nothing written:

- `Entry <id> was already undone by <id2> (routerly audit show <id2>). Nothing was changed.`: the service lists an undo of this entry (`revertedBy`); no request is sent, as the dashboard shows no Undo button for it.
- `Not undone: the configuration changed after this entry.` with `<field>: expected <v>, now <v>` per field (or `the router or profile no longer exists`): a newer change touched the same fields; undo the newer entry instead.
- `Not undone: <message>` for an entry that cannot be undone, a missing permission or a validation error of the original route.

Permissions: the permission of the original write, checked by the service: `router:write` for router changes, `profiles:manage` for profiles, `settings:write` for settings. Admin can undo everything; operator can undo router and profile changes (without `audit:read` the summary is skipped with a notice) and gets 403 on settings; read-only roles get 403. An API token undoes what its permissions allow.

### Change id after writes

After a write that records a configuration change (`router edit` and its subcommands, profile changes, settings), the CLI prints on stderr:

```
Change recorded: <id> (undo: routerly audit revert <id>)
```

Stdout and `--json` output are unchanged.

---

## `routerly resilience`

View and manage circuit-breaker resilience state (per-connection and per-model fault tracking used to route around a degraded upstream).

### `routerly resilience status`

```
routerly resilience status [options]
```

| Option | Description |
|--------|-------------|
| `--json` | Output raw JSON |

**Table columns:**
- **Level** - `connection` / `model`
- **ID** - the connection or model ID this entry tracks
- **State** - `closed` (green, healthy) / `open` (red, tripped) / `half-open` (yellow, probing recovery)
- **Last fault** - most recent failure category (e.g. `rate-limit`, `timeout`, `server`), or `-`
- **Failures** - failure count contributing to the current state
- **Opened at** - when the breaker left `closed`, or `-`
- **Cooldown until** - connection cooldown / rate-limit expiry, or `-`
- **Reason** - why the pause started: `provider-limit` when the provider declared the rejected limit, `-` when there is no reason recorded (ROUT-1200)
- **Window** - the provider quota window the pause names (e.g. `unified-5h`, `unified-7d_opus`), or `-`
- **Term source** - what set the end of the pause: `provider` (the provider's own reset), `retry-after` (the `Retry-After` header won) or `backoff` (no provider data: 30 s doubled on every consecutive fault up to 15 min), or `-`
- **Lockout until** - model-instance lockout expiry, or `-`

If no entries have been recorded yet, prints `No resilience entries recorded yet.` instead of an empty table.

Examples:

```
routerly resilience status
routerly resilience status --json
```

**JSON output** (`--json`) is the raw `ResilienceSnapshot`:
```json
{
  "entries": [
    {
      "key": { "level": "connection", "id": "openai" },
      "state": "open",
      "lastFault": "rate-limit",
      "failureCount": 5,
      "openedAt": 1700000000000,
      "cooldownUntil": 1700000060000,
      "reason": "provider-limit",
      "window": "unified-5h",
      "origin": "provider"
    }
  ],
  "generatedAt": 1700000100000
}
```

Requires `resilience:read` permission.

### `routerly resilience reset`

```
routerly resilience reset [options]
```

| Option | Description |
|--------|-------------|
| `--level <level>` | Resilience level: `connection` or `model` (requires `--id`) |
| `--id <id>` | ID within the given level (requires `--level`) |
| `--include-models` | With `--level connection`: also end the provider-limit pauses of the connection's models (a model lockout of another cause stays; the connection itself is reset as without the flag); prints `Model pauses ended: a, b`. Refused before any call with another level |

Resets circuit-breaker state back to `closed` and clears the `health` routing policy demotion: failed calls recorded before the reset no longer count for the affected models (the reset is held in memory, a service restart reads the health window again). A pause the provider declared (term source `provider` or `retry-after`) is kept across restarts in [`data/provider-limits.json`](../reference/config-files.md#data-provider-limits); the reset removes it there too, so it does not come back after a restart. Omit both flags to reset every tracked entry; pass both together to reset a single key. Passing only one of `--level`/`--id` is rejected with an error (both-or-neither).

Examples:

```
routerly resilience reset
routerly resilience reset --level connection --id openai
routerly resilience reset --level connection --id c1 --include-models
routerly resilience reset --level model --id gpt-4
```

**Output on success:**
```
✓ Reset resilience state for connection "openai".
```
(or `✓ Reset all resilience state.` when both flags are omitted)

**Error cases:**
- Only one of `--level`/`--id` provided: `API error 400: Invalid resilience reset body: level and id must both be provided together, or both omitted`

Requires `resilience:manage` permission.

Exit code: `0` on success, `1` on error (both subcommands).

---

## `routerly profiles`

Manage profiles: reusable configuration bundles a router can adopt in place of its own inline setup. A profile has one `kind`:

| Kind | What it bundles |
|------|-----------------|
| `routing` | the ordered policy list and the selector |
| `optimizer` | the ordered optimizer pipeline |
| `security` | guardrail rules and PII policies |

A router binds at most one profile per kind, and the three are independent. See [Dashboard: Profiles](../dashboard/profiles.md) for the equivalent UI.

### `routerly profiles list`

```
routerly profiles list [--kind <kind>] [--json]
```

List all profiles (built-in presets and user profiles), optionally filtered by kind.

| Option | Description |
|--------|-------------|
| `--kind <kind>` | Filter by `routing`, `optimizer` or `security` |
| `--json` | Output the profile list as raw JSON |

**Table columns:**
- **ID** - profile identifier
- **Kind** - `routing` / `optimizer` / `security`
- **Label** - display label
- **Builtin** - `yes` / `no`
- **Version** - profile version, bumped on each update
- **Summary** - one-line, kind-specific description of the configuration. For a routing profile it reads `N active policies, selector X`, e.g. `4 active policies, selector argmax`

```bash
routerly profiles list
routerly profiles list --kind optimizer
routerly profiles list --json
```

**Error cases:**
- Unknown kind: `Unknown kind "<value>". Expected one of: routing, optimizer, security.`

Requires `profiles:read` permission.

### `routerly profiles show`

```
routerly profiles show <id> [--json]
```

Show full details of one profile. There is no single-item GET endpoint for profiles; `show` fetches the full list and filters client-side by ID.

Prints the common fields (`id`, `kind`, `label`, `builtin`, `version`, and `baseId` if the profile was cloned), followed by a kind-specific block: policies, the call configuration and the privacy requirements for `routing`, the pipeline in execution order for `optimizer`, guardrail rules and PII policies for `security`.

A routing profile also prints its `selector` (`argmax` or `weighted-random`) and its `fallback strategy`; `--json` returns the stored profile as the API serves it. `profiles list` appends the selector and the fallback strategy to the routing summary.

```
id:               d969e975-e7e2-42e3-96ba-d71f806a91b6
kind:             routing
label:            Spread
builtin:          no
version:          1
selector:         weighted-random
ranking algorithm: default
fallback strategy: next-best
```

```bash
routerly profiles show auto
routerly profiles show optimizer-balanced --json
```

**Error cases:**
- Unknown ID: `Profile "<id>" not found. Run \`routerly profiles list\` to see available profiles.`

Requires `profiles:read` permission.

### `routerly profiles create`

```
routerly profiles create --kind <kind> --label <label> [--ranking-algorithm <id>] [--selector <type>] [--fallback-strategy <strategy>] [--json]
```

Create an empty profile of the given kind. The CLI has no editor for profile bodies: fill the new profile in from the dashboard, or use `clone` to start from a preset.

| Option | Description |
|--------|-------------|
| `--kind <kind>` | `routing`, `optimizer` or `security` - required |
| `--label <label>` | Label for the new profile - required |
| `--ranking-algorithm <id>` | Ranking algorithm, `routing` profiles only (`default`, `decision-model`); with another kind the command exits 1 |
| `--ranking-model`, `--ranking-fallback-models`, `--ranking-timeout-ms`, `--ranking-min-confidence` | Decision model, reserves, time budget and minimum confidence of `decision-model` (same as `router routing update`) |
| `--selector <type>` | `routing` profiles only: `argmax` (default) or `weighted-random`, see [Selectors](../concepts/routing.md#selectors). With another kind the command exits 1 |
| `--fallback-strategy <strategy>` | `next-best` (default), `retry-after-cooldown` or `abort`, `routing` profiles only; with another kind the command exits 1. `abort` prints a warning on stderr: the request fails at the first provider error. See [Fallback Strategies](../concepts/routing.md#fallback-strategies) |
| `--call-config <json\|@file>` | Routing kind only: a [call configuration](../concepts/call-configuration.md) as inline JSON or `@path`. An enabled configuration whose JSON does not name `fixedEffortPerTask` is created with it on (first enable, printed after the success line) |
| `--fixed-effort <on\|off>` | Routing kind only, needs `--call-config`: sets [fixed effort per task](../concepts/call-configuration.md#fixed-effort-per-task) in that JSON, winning over the field in the JSON (`off` saves `false`). Without `--call-config`: `Error: This profile has no call configuration: add --call-config.` |
| `--privacy-requirements <json\|@file>` | Routing kind only: [privacy requirements](../concepts/privacy.md#requirements) as inline JSON or `@path` |
| `--json` | Output the created profile as raw JSON |

```bash
routerly profiles create --kind routing --label "My Routing"
routerly profiles create --kind routing --label "Spread" --selector weighted-random
routerly profiles create --kind routing --label "My Routing" --ranking-algorithm default
routerly profiles create --kind routing --label "Strict" --fallback-strategy abort
routerly profiles create --kind routing --label "Capped" --call-config '{"enabled":true,"policies":[{"type":"tokens","enabled":true}],"tiers":{"low":{"maxOutputTokens":512}}}'
routerly profiles create --kind routing --label "EU only" --privacy-requirements '{"regions":["eu"],"noTraining":true}'
routerly profiles create --kind security --label "My Guardrails" --json
```

**Output on success:**
```
✓ Created routing profile "My Routing" -> 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31
```

**Error cases:**
- A selector other than the two valid ones, including the removed `cheapest`, `lowest-latency` and `round-robin`: `error: option '--selector <type>' argument 'cheapest' is invalid. Allowed choices are argmax, weighted-random.` (exit 1, no request is sent)
- `--selector` with a kind other than `routing`: `Error: --selector only applies to routing profiles.`
- `--fallback-strategy` with a kind other than `routing`: `--fallback-strategy is only valid with --kind routing.` (exit 1)

Requires `profiles:manage` permission.

### `routerly profiles update`

```
routerly profiles update <id> [--label <label>] [--ranking-algorithm <id>] [--selector <type>] [--fallback-strategy <strategy>] [--call-config <json|@file> | --clear-call-config] [--fixed-effort <on|off>] [--privacy-requirements <json|@file> | --clear-privacy-requirements] [--rule <index> --request-scope <scope>] [--injection-scope <scope>] [--json]
```

Update a user profile. At least one of `--label`, `--ranking-algorithm`, `--selector`, `--fallback-strategy`, `--call-config`, `--clear-call-config`, `--fixed-effort`, `--privacy-requirements`, `--clear-privacy-requirements`, `--trace-content`, `--injection-scope` or `--rule` with `--request-scope` is required, otherwise the command exits 1 with `Error: provide --label, --ranking-algorithm, --selector, --fallback-strategy, --call-config, --clear-call-config, --fixed-effort, --privacy-requirements and/or --clear-privacy-requirements (or --trace-content, --injection-scope, --rule with --request-scope).` Built-in profiles cannot be changed. `--call-config` and `--clear-call-config` are mutually exclusive; the service validates the call configuration JSON and answers `400` when it is invalid.

| Option | Description |
|--------|-------------|
| `--label <label>` | New label |
| `--ranking-algorithm <id>` | Ranking algorithm, `routing` profiles only (`default`, `decision-model`) |
| `--ranking-model`, `--ranking-fallback-models`, `--ranking-timeout-ms`, `--ranking-min-confidence` | Decision model, reserves, time budget and minimum confidence of `decision-model`; reserves, timeout or confidence alone edit the stored settings |
| `--selector <type>` | Selector, `routing` profiles only: `argmax` or `weighted-random`. Any other value exits 1 as for `create` |
| `--fallback-strategy <strategy>` | `next-best`, `retry-after-cooldown` or `abort`, `routing` profiles only; `abort` prints a warning on stderr |
| `--call-config <json\|@file>` | Replace the [call configuration](../concepts/call-configuration.md), `routing` profiles only |
| `--clear-call-config` | Remove the call configuration |
| `--fixed-effort <on\|off>` | [Fixed effort per task](../concepts/call-configuration.md#fixed-effort-per-task) in the saved call configuration (only the field changes; `off` saves `false`), or in the `--call-config` JSON. A profile without a call configuration exits 1 (`This profile has no call configuration: add --call-config.`); mutually exclusive with `--clear-call-config`. Profile updates carry no revision: two concurrent writers can overwrite each other, as with `--ranking-*`. Prints `Fixed effort per task: on\|off`. `--call-config` on a profile that had no configuration follows the first-enable rule of `create` |
| `--privacy-requirements <json\|@file>` | Replace the [privacy requirements](../concepts/privacy.md#requirements), `routing` profiles only |
| `--clear-privacy-requirements` | Remove them. Mutually exclusive with `--privacy-requirements` |
| `--rule <index>`, `--request-scope <user\|new\|conversation>` | `security` profiles only, always together: the [text of a request](../concepts/security.md#which-text-is-checked) a rule checks, as for [`router guardrails`](#routerly-router-guardrails-router). The command reads the profile and sends its `guardrails` back with only the scopes changed |
| `--injection-scope <user\|new\|conversation>` | `security` profiles only: text that injection detection checks; with detection off it is saved and a warning goes to stderr |
| `--json` | Output the updated profile as raw JSON |

```bash
routerly profiles update 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 --ranking-algorithm default
routerly profiles update 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 --selector weighted-random
routerly profiles update 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 --fallback-strategy retry-after-cooldown
routerly profiles update 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 --call-config @call-config.json
routerly profiles update 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 --clear-call-config
routerly profiles update 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 --fixed-effort on
routerly profiles update 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 --privacy-requirements '{"regions":["us"],"noTraining":true}'
```

**Output on success:**
```
✓ Updated routing profile "My Routing" (version 2)
```

Requires `profiles:manage` permission.

### `routerly profiles policy enable <profile> <type>`

```
routerly profiles policy enable <profile> <type> [--config <json>]
```

Enable one routing policy of a user routing profile: the policy is added to the profile's policies when not configured, otherwise it is turned on. `--config <json>` replaces the stored settings of the policy; without it the stored settings (if any) are kept. The policy types and configs are the same as [`routerly router routing policy`](#routerly-router-routing-policy-enable-router-type): `health`, `context`, `capability`, `budget-remaining`, `window-pacing`, `rate-limit`, `llm`, `performance`, `fairness`, `cheapest`, `semantic-intent`, `decision`, `model-preference`, `quota-first`, `quota-reserve`, `inertia` (fields and defaults: [routing concepts](../concepts/routing.md)).

The `inertia`, `window-pacing` and `quota-throttle` configs are checked field by field before the write with the same validators as the API: an unknown key or a value out of range prints `Error: Invalid policy config: config.mode: mode must be one of always, savings` (or `config.gain: gain must be between 0.1 and 10`) and exits 1 without saving. An enabled `inertia` entry without `mode` (a `--config` without it, or re-enabling a stored entry that has none) prints `Error: Invalid policy config: config.mode: mode is required when the policy is enabled: always or savings` and exits 1 without saving; the same check runs on `router routing policy enable|disable`, and a change to another policy is refused while the list holds an enabled inertia without mode (`inertia config.mode: ...`). `profiles show` and `router show` list such an entry, saved before the rule, as `inertia (enabled) mode=none (scores only; choose always or savings)`; an entry saved with a mode that is not `always` or `savings` also scores only and shows as `mode=foo (not valid; scores only; choose always or savings)`. A disabled entry gives no scores: without mode it shows only its settings, and with an unknown mode `mode=foo (not valid; choose always or savings)`. The other types are validated by the profile route on save.

Built-in profiles cannot be changed: the command refuses before any write and points to `routerly profiles clone`. A profile that is not of kind `routing` is refused too.

```bash
routerly profiles policy enable 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 inertia --config '{"mode":"always"}'
routerly profiles policy enable 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 llm --config '{"model":"team/judge"}'
routerly profiles policy enable 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 health
```

**Output on success:**
```
✓ Policy "inertia" enabled for profile "My Routing" (version 2).
```

**Error cases:**
- Unknown policy type: `Unknown policy type "<type>". Valid: health, context, ...` (exit 1)
- Profile not found: `Profile "<id>" not found. Run \`routerly profiles list\` to see available profiles.`
- Not a routing profile: `Error: policies apply to routing profiles only; "<id>" has kind optimizer.`
- Built-in profile: `Profile "<id>" is a built-in profile and cannot be changed. Clone it first with \`routerly profiles clone <id> --label "<name>"\`.`

Requires `profiles:manage` permission.

### `routerly profiles policy disable <profile> <type>`

```
routerly profiles policy disable <profile> <type>
```

Disable one routing policy of a user routing profile without removing it from the list; the stored settings are kept, so `enable` without `--config` turns it back on with the same settings. Disabling a policy that is not configured prints `Policy "<type>" is not configured for profile "<id>".` and changes nothing (exit 0). Same profile errors as `enable` (not found, not a routing profile, built-in).

```bash
routerly profiles policy disable 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 inertia
```

**Output on success:**
```
✓ Policy "inertia" disabled for profile "My Routing" (version 3).
```

Requires `profiles:manage` permission.

### `routerly profiles clone`

```
routerly profiles clone <baseId> --label <label> [--json]
```

Clone a built-in profile of any kind into a new, editable user profile. The clone keeps the base profile's kind and configuration.

| Option | Description |
|--------|-------------|
| `--label <label>` | Label for the new profile - required |
| `--json` | Output the created profile as raw JSON |

```bash
routerly profiles clone auto --label "My Routing"
routerly profiles clone optimizer-aggressive --label "My Optimizers"
```

**Output on success:**
```
✓ Cloned routing profile "auto" -> 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31
```

Requires `profiles:manage` permission.

### `routerly profiles delete`

```
routerly profiles delete <id>
```

Delete a user profile. Built-in profiles cannot be deleted, and a profile still assigned to a router is refused.

```bash
routerly profiles delete 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31
```

**Output on success:**
```
✓ Profile "8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31" deleted
```

**Error cases:**
- Profile assigned to a router: `Cannot delete "<id>": it is still assigned to a router.`

Requires `profiles:manage` permission.

### `routerly profiles set`

```
routerly profiles set <router> <kind> [profileId | --none | --custom] [--json]
```

Set the profile of one kind for a router. Provide exactly one of: `profileId` to assign it, `--none` for profile mode with no profile (optimizer and security: nothing is applied, the stored custom settings are kept but unused), or `--custom` to go back to the router's own inline configuration for that kind. The other two kinds are left untouched. Same meaning as the dashboard and `PUT /api/routers/:id/profiles`. Needs `router:write`.

A routing profile applies to routers and passthrough routers. On an orchestrator `routing <profileId>` exits with an error and the message of the service (`422 routing_profile_unsupported`); `routing --custom` is accepted. Set what orders an orchestrator's candidates with `routerly router routing`.

| Option | Description |
|--------|-------------|
| `--none` | No profile (optimizer and security only) |
| `--custom` | Back to the router's own custom settings |
| `--json` | Output the updated (sanitized) router as raw JSON |

```bash
routerly profiles set my-api routing auto
routerly profiles set my-api optimizer optimizer-aggressive
routerly profiles set my-api security --none
routerly profiles set my-api optimizer --custom
```

**Output on success:**
```
✓ routing profile set to "auto" on router "my-api"
```
(or `✓ security profile set to none on router "my-api"` with `--none`, `set to custom` with `--custom`)

**Behaviour change:** before 0.6.1 `--none` meant "back to custom"; that is now `--custom`.

**Switch warning:** a `profileId` or `--custom` on a `security` or `optimizer` profile saved to a router whose switch is off prints a warning on stderr (`security is off on "<router>": saved, but it acts only after: routerly router edit "<router>" --security`; `--optimizers` for optimizers). The change is saved and the exit code is 0. `--none` and the routing kind print no warning. `--json` stdout stays valid JSON.

**Error cases:**
- Not exactly one of `profileId`, `--none`, `--custom`: `Error: provide exactly one of a profileId, --none or --custom.`
- `--none` on `routing`: `Error: a routing profile always applies: use --custom or a profileId.`
- Unknown kind: `Unknown kind "<value>". Expected one of: routing, optimizer, security.`
- Router not found: `Router "<name>" not found. Run \`routerly router list\` to see available routers.`

Requires `router:write` permission.

### `routerly profiles get`

```
routerly profiles get <router> [--json]
```

Show which profile each kind is bound to for a router. A kind with no profile assigned prints `custom`, meaning the router uses its own inline configuration. `--json` prints an object keyed by kind, with `null` for unassigned kinds.

```bash
routerly profiles get my-api
routerly profiles get my-api --json
```

No extra permission beyond dashboard authentication: it reads the router list.

Exit code: `0` on success, `1` on error (all subcommands).

---

## `routerly optimizers`

Manage the prompt/context optimizer catalog and a router's per-optimizer
pipeline config. See [Concepts: Optimizers](../concepts/optimizers.md) for
what each optimizer does and its class.

### `routerly optimizers list`

```
routerly optimizers list [--json]
```

List the installed optimizer catalog (all 8 optimizer ids ship built-in;
`installed` reflects whether the module registered itself, which is always
`true` unless a module was intentionally removed from the build).

**Table columns:**
- **ID** - optimizer id
- **Name** - display name
- **Klass** - `lossless` / `recoverable` / `lossy`
- **Prompt cache** - `new messages only` or `moves the prefix`: on a model with
  prompt cache the second kind is skipped unless the router allows cache
  rewrites (see [Concepts: Prompt cache](../concepts/optimizers.md#prompt-cache))
- **Installed** - `yes` / `no`
- **Threshold** - accepted range and unit, and the value used when the step
  leaves it unset. `-` when the optimizer takes no threshold

```bash
routerly optimizers list
```
```
┌───────────────┬────────────────────────────────┬─────────────┬───────────────────┬───────────┬──────────────────────────────┐
│ ID            │ Name                           │ Klass       │ Prompt cache      │ Installed │ Threshold                    │
├───────────────┼────────────────────────────────┼─────────────┼───────────────────┼───────────┼──────────────────────────────┤
│ session-dedup │ Session dedup                  │ lossless    │ moves the prefix  │ yes       │ -                            │
├───────────────┼────────────────────────────────┼─────────────┼───────────────────┼───────────┼──────────────────────────────┤
│ ccr           │ Conversation context reduction │ recoverable │ moves the prefix  │ yes       │ 1-50 turns, default 3        │
├───────────────┼────────────────────────────────┼─────────────┼───────────────────┼───────────┼──────────────────────────────┤
│ rtk           │ Redundant token killer         │ recoverable │ new messages only │ yes       │ -                            │
├───────────────┼────────────────────────────────┼─────────────┼───────────────────┼───────────┼──────────────────────────────┤
│ headroom      │ Context headroom               │ lossless    │ moves the prefix  │ yes       │ 0-32768 tokens, default 1024 │
├───────────────┼────────────────────────────────┼─────────────┼───────────────────┼───────────┼──────────────────────────────┤
│ json-table    │ JSON table                     │ recoverable │ new messages only │ yes       │ 2-500 rows, default 5        │
├───────────────┼────────────────────────────────┼─────────────┼───────────────────┼───────────┼──────────────────────────────┤
│ relevance     │ Relevance filter               │ lossy       │ moves the prefix  │ yes       │ 0-1 ratio, default 0.1       │
├───────────────┼────────────────────────────────┼─────────────┼───────────────────┼───────────┼──────────────────────────────┤
│ caveman       │ Caveman                        │ lossy       │ new messages only │ yes       │ -                            │
├───────────────┼────────────────────────────────┼─────────────┼───────────────────┼───────────┼──────────────────────────────┤
│ llmlingua-2   │ LLMLingua-2                    │ lossy       │ new messages only │ yes       │ 0.05-0.95 ratio, default 0.5 │
└───────────────┴────────────────────────────────┴─────────────┴───────────────────┴───────────┴──────────────────────────────┘
```

`required` in the threshold column would mean an optimizer with no default,
which stays inert until a router sets one. No shipped optimizer is in that
state today.

```bash
routerly optimizers list --json
```
```json
[
  {
    "id": "session-dedup",
    "klass": "lossless",
    "installed": true,
    "label": "Session dedup",
    "description": "Drops exact-duplicate repeated messages within a conversation, keeping the first and last of any run."
  },
  {
    "id": "ccr",
    "klass": "recoverable",
    "installed": true,
    "label": "Conversation context reduction",
    "description": "Keeps the system prefix and the most recent turns; older turns are condensed into a single compact block.",
    "threshold": {
      "label": "Recent turns to keep",
      "unit": "turns",
      "min": 1,
      "max": 50,
      "step": 1,
      "default": 3,
      "help": "Fewer turns means a shorter prompt and less history for the model to work with."
    }
  }
]
```

The `label`, `description` and `threshold` fields come from the shared
optimizer catalog, the same source the dashboard reads, so both surfaces
describe an optimizer identically. `threshold` is absent for optimizers that
take none.

Requires `optimizers:read` permission.

### `routerly optimizers fixtures`

```
routerly optimizers fixtures [--json]
```

List the sample conversations shipped with Routerly. Feed one to
[`optimizers preview --fixture`](#routerly-optimizers-preview). Each is
written to exercise a different group of steps, because a short invented
prompt lacks the repetition and history optimizers cut.

```bash
routerly optimizers fixtures
```
```
┌──────────────────┬────────────────────────────────────────────────┬──────┬──────────┬───────────────────────────────────────────────────────┐
│ ID               │ Name                                           │ Lang │ Messages │ Exercises                                             │
├──────────────────┼────────────────────────────────────────────────┼──────┼──────────┼───────────────────────────────────────────────────────┤
│ support-chat-en  │ Support chat (English, 17 messages)             │ en   │ 17       │ session-dedup, ccr, rtk, relevance and caveman         │
├──────────────────┼────────────────────────────────────────────────┼──────┼──────────┼───────────────────────────────────────────────────────┤
│ brief-en         │ Long brief (English, single turn)              │ en   │ 1        │ caveman and llmlingua-2                               │
├──────────────────┼────────────────────────────────────────────────┼──────┼──────────┼───────────────────────────────────────────────────────┤
│ agent-tools-en   │ Coding agent with tool results (16 messages)    │ en   │ 16       │ json-table, session-dedup, rtk and ccr                │
├──────────────────┼────────────────────────────────────────────────┼──────┼──────────┼───────────────────────────────────────────────────────┤
│ long-context-en  │ Incident log triage (English, very long)        │ en   │ 91       │ headroom, previewed against a 32k window or smaller   │
└──────────────────┴────────────────────────────────────────────────┴──────┴──────────┴───────────────────────────────────────────────────────┘
```

`--json` prints the fixtures whole, messages included.

These conversations ship with Routerly, are identical on every install, and
are the only preview material: the service never records real prompts (see
[Concepts: Optimizers, Privacy](../concepts/optimizers.md#privacy)).

No permission beyond dashboard authentication: the fixtures are in the CLI
itself and the command makes no API call.

### `routerly optimizers model`

```
routerly optimizers model [--install [key]] [--json]
```

Show, and install, the optional LLMLingua-2 checkpoints on the **service
host**. Checkpoints are shared by every router; which one a router uses is
set with [`optimizers config --checkpoint`](#routerly-optimizers-config).

| Option | Description |
|--------|-------------|
| `--install [key]` | Start a checkpoint's download, the default one when no key is given |
| `--json` | Output the raw model state as JSON |

```bash
routerly optimizers model
```
```
runtime: ready
┌───────────────────────────────┬───────────────────────────────┬────────┬──────────────────────────┬──────────────────────────────────────┐
│ Key                           │ Name                          │ Size   │ State                    │ Notes                                │
├───────────────────────────────┼───────────────────────────────┼────────┼──────────────────────────┼──────────────────────────────────────┤
│ bert-multilingual-q8 (default)│ BERT multilingual, quantized  │ 182 MB │ downloading 42% 76/182 MB│ The default. Smallest and fastest... │
├───────────────────────────────┼───────────────────────────────┼────────┼──────────────────────────┼──────────────────────────────────────┤
│ xlm-roberta-large-int8        │ XLM-RoBERTa large, int8       │ 579 MB │ absent                   │ Better compression quality...        │
├───────────────────────────────┼───────────────────────────────┼────────┼──────────────────────────┼──────────────────────────────────────┤
│ bert-multilingual-fp32        │ BERT multilingual, full prec. │ 713 MB │ ready                    │ Same model without quantization...   │
└───────────────────────────────┴───────────────────────────────┴────────┴──────────────────────────┴──────────────────────────────────────┘
Downloading. Run `routerly optimizers model` again to check progress.
```

The `runtime:` line is `ready`, `not installed`, or `installed, cannot load on
this host (<error>)` (a glibc-only native library on a musl host). In the last
two no download is possible and `--install` fails with `optimizer_runtime_unavailable`.

`(default)` marks the checkpoint a step with no checkpoint of its own runs
on. The service reports it, so an `ROUTERLY_LLMLINGUA_MODEL` override on the
host shows up here.

```bash
routerly optimizers model --install
routerly optimizers model --install xlm-roberta-large-int8
```

The download runs on the service host, not here, and is hundreds of
megabytes: `--install` returns as soon as it has started, and the command
run again reports progress. A failed download reads `failed` in the State
column and prints its reason to stderr; running `--install` again retries.

**Error cases:**
```bash
routerly optimizers model --install
```
```
Error: @huggingface/transformers is not installed on the service host
```
```bash
routerly optimizers model --install not-a-checkpoint
```
```
Error: Unknown checkpoint not-a-checkpoint
```

See [Concepts: Optimizers,
llmlingua-2](../concepts/optimizers.md#llmlingua-2) for what to install on
the host first, and what each checkpoint costs.

`optimizers:read` to show, `optimizers:manage` to install.

### `routerly optimizers config`

```
routerly optimizers config <router> [--enable id] [--disable id] [--threshold id=val] [--checkpoint key] [--order ids] [--json]
```

Read-modify-write a router's `optimizers.steps`. Run with no flags to print
the current pipeline unchanged.

| Option | Description |
|--------|-------------|
| `--enable <id>` | Enable an optimizer step (repeatable) |
| `--disable <id>` | Disable an optimizer step (repeatable) |
| `--threshold <id=val>` | Set an optimizer step's threshold, range depends on the optimizer id (repeatable), see [Threshold Range](../concepts/optimizers.md#threshold-range) |
| `--checkpoint <key>` | LLMLingua-2 checkpoint this router runs on, from [`optimizers model`](#routerly-optimizers-model) |
| `--order <ids>` | Comma-separated optimizer ids controlling step order |
| `--json` | Output the updated (sanitized) router as raw JSON |

`--enable`/`--disable`/`--threshold` create the step if it is not already
configured (new steps default to `enabled: false` unless `--enable` is also
given for that id). `--checkpoint` lands on the `llmlingua-2` step, the only
one that runs on a model, creating it the same way. `--order` stable-sorts
existing steps to the given id order; ids not listed keep their relative
order at the end.

When a change is saved on a router whose optimizers switch is off, a warning
goes to stderr and names `routerly router edit "<router>" --optimizers`. The
steps act only after the switch is on. Stdout (and `--json`) is unchanged.

```bash
routerly optimizers config Test --order session-dedup,caveman,rtk,relevance,ccr
```
```
✓ Updated optimizer pipeline on router "Test"
┌───┬───────────────┬────────────────────────────────┬─────────┬─────────────┬────────────┐
│ # │ ID            │ Name                           │ Enabled │ Threshold   │ Checkpoint │
├───┼───────────────┼────────────────────────────────┼─────────┼─────────────┼────────────┤
│ 1 │ session-dedup │ Session dedup                  │ yes     │ -           │ -          │
├───┼───────────────┼────────────────────────────────┼─────────┼─────────────┼────────────┤
│ 2 │ caveman       │ Caveman                        │ yes     │ -           │ -          │
├───┼───────────────┼────────────────────────────────┼─────────┼─────────────┼────────────┤
│ 3 │ rtk           │ Redundant token killer         │ yes     │ -           │ -          │
├───┼───────────────┼────────────────────────────────┼─────────┼─────────────┼────────────┤
│ 4 │ relevance     │ Relevance filter               │ yes     │ 0.3         │ -          │
├───┼───────────────┼────────────────────────────────┼─────────┼─────────────┼────────────┤
│ 5 │ ccr           │ Conversation context reduction │ no      │ 3 (default) │ -          │
└───┴───────────────┴────────────────────────────────┴─────────┴─────────────┴────────────┘
```

A step that leaves its threshold unset shows the value it will run with,
marked `(default)`; `-` means the optimizer takes no threshold at all. The
**Checkpoint** column is `-` on every step but `llmlingua-2`, which shows the
key it runs on, or `-` for the host's default.

```bash
routerly optimizers config Test --enable llmlingua-2 --checkpoint xlm-roberta-large-int8
```

**Error cases:**
```bash
routerly optimizers config Test --threshold badformat
```
```
Error: --threshold expects id=value, got "badformat".
```
```bash
routerly optimizers config Test --threshold relevance=1.5
```
```
Error: Invalid optimizers config
```
`relevance` and `llmlingua-2` thresholds are capped at `1` (a
ratio); `ccr`, `headroom` and `json-table` accept any positive number (a turn
count, a token budget and a row count respectively). See [Concepts:
Optimizers, Threshold Range](../concepts/optimizers.md#threshold-range).
```bash
routerly optimizers config Test --checkpoint not-a-checkpoint
```
```
Error: Invalid optimizers config
```
The checkpoint must be one the service publishes, see [`optimizers
model`](#routerly-optimizers-model).
```bash
routerly optimizers config nonexistent-router-xyz --enable rtk
```
```
Router "nonexistent-router-xyz" not found. Run `routerly router list` to see available routers.
```

Requires `optimizers:manage` permission.

### `routerly optimizers preview`

```
routerly optimizers preview <router> (--message <text> ... | --fixture <id>) [--model <id>] [--json]
```

Dry-run the optimizer pipeline the router really uses (its assigned optimizer
profile, else its custom steps; the output names which) against a sample
message list. No upstream call is made and the router's config is
not modified.

| Option | Description |
|--------|-------------|
| `--message <text>` | Sample user message (repeatable) |
| `--fixture <id>` | Use a shipped sample conversation instead, from [`optimizers fixtures`](#routerly-optimizers-fixtures) |
| `--model <id>` | Address the sample to this model, so context-window steps have a window to fit |
| `--json` | Output the raw preview result as JSON |

Exactly one prompt source is required: give `--message` at least once, or
`--fixture`, not both.

`--model` matters to `headroom`, which sizes its budget on the requested
model's context window. Without it the sample is addressed to no model and
that step reports it has nothing to size against instead of trimming, which
is exactly what a live request naming an unknown model does.

```bash
routerly optimizers preview Test \
  --message "The quick brown fox jumps over the lazy dog. The quick brown fox jumps over the lazy dog. Please remember: the quick brown fox jumps over the lazy dog." \
  --message "What is the capital of France?"
```
```
Tokens before: 46
Tokens after:  32
Saved:         14

┌───────────────┬────────────────────────────────┬────────┬───────┬───────┬───────────────────────────────────────────────────────────┐
│ ID            │ Name                           │ Before │ After │ Saved │ Note                                                      │
├───────────────┼────────────────────────────────┼────────┼───────┼───────┼───────────────────────────────────────────────────────────┤
│ ccr           │ Conversation context reduction │ 46     │ 46    │ 0     │ Conversation has 2 turns; condensing starts above 3.      │
├───────────────┼────────────────────────────────┼────────┼───────┼───────┼───────────────────────────────────────────────────────────┤
│ session-dedup │ Session dedup                  │ 46     │ 46    │ 0     │ No message repeats three or more times in a row.          │
├───────────────┼────────────────────────────────┼────────┼───────┼───────┼───────────────────────────────────────────────────────────┤
│ caveman       │ Caveman                        │ 46     │ 32    │ 14    │                                                           │
├───────────────┼────────────────────────────────┼────────┼───────┼───────┼───────────────────────────────────────────────────────────┤
│ rtk           │ Redundant token killer         │ 32     │ 32    │ 0     │ No redundant whitespace or repeated block found.          │
├───────────────┼────────────────────────────────┼────────┼───────┼───────┼───────────────────────────────────────────────────────────┤
│ headroom      │ Context headroom               │ 32     │ 32    │ 0     │ No context window known for the requested model (unnamed).│
└───────────────┴────────────────────────────────┴────────┴───────┴───────┴───────────────────────────────────────────────────────────┘
```

Preview something that resembles real traffic by running a fixture, and name
a model so the context-window steps have a window:

```bash
routerly optimizers fixtures
routerly optimizers preview Test --fixture support-chat-en
routerly optimizers preview Test --fixture long-context-en --model ollama/qwen3:4b
```

When a provider with prompt cache can serve the sample (the `--model`, or one
of the router's candidates), a `Prompt cache:` line precedes the table:
``protected: the router inhibits cache rewrites, steps that move the prefix are skipped (lift it with `routerly router edit <router> --no-inhibit-cache-rewrites`)``
or `rewrites not inhibited: the cached prefix may be lost` (the default). The skipped steps say so in **Note**, and
`--json` carries `cacheMode` and `perStep[].skipCode`. See
[Concepts: Prompt cache](../concepts/optimizers.md#prompt-cache).

The per-step table lists every configured step in pipeline order, including
disabled ones (`Saved: 0` for a disabled or no-op step). **Note** carries the
step's own reason when it declined to run, so a `0` that means "nothing to
do" is not confused with one that means "never ran". A step whose result was
rejected by the safety gate reads `rolled back` instead of a number,
followed by:

```
A rolled-back step produced a prompt the service judged unsafe, so its change was discarded.
```

That distinction matters when tuning: a `0` means the step had nothing to
do, a rollback means it went too far and the threshold needs raising. Token
counts are the `chars / 4` approximation used by the live pipeline, not a
provider-exact tokenizer.

With `--json`, each `perStep` entry also carries the prompt as that step left
it, so a script can diff step against step (see [API: Preview
Optimizers](../api/management.md#preview-optimizers)).

**Error cases:**
```bash
routerly optimizers preview Test
```
```
Error: provide at least one --message, or --fixture <id>.
```
```bash
routerly optimizers preview Test --message "hi" --fixture brief-en
```
```
Error: --message and --fixture are mutually exclusive.
```
```bash
routerly optimizers preview Test --fixture nope
```
```
Error: unknown fixture "nope". Available: support-chat-en, brief-en, agent-tools-en, long-context-en.
```

Requires `optimizers:read` permission.

Exit code: `0` on success, `1` on error (all subcommands).

---

## `routerly spend-groups`

Spend groups: one ceiling shared by several routers (organisation > team). A group
limit caps the whole spend, on all models, of its routers and of its child groups;
when it is reached those routers are refused until the window resets. See
[Budgets & Limits](../concepts/budgets-and-limits.md#spend-groups-organisation-and-team-budgets)
and [Dashboard: Spend groups](../dashboard/spend-groups.md).

A group is addressed by id or name; `--parent` and `--router` also take a name or an id.
`--limit` is `<metric>:period:<period>:<value>` or `<metric>:rolling:<amount>:<unit>:<value>`
(metrics `cost`, `calls`, `input_tokens`, `output_tokens`, `total_tokens`).

```bash
routerly spend-groups list
routerly spend-groups show acme
routerly spend-groups dashboard acme
routerly spend-groups dashboard team-a --limit 1 --json
routerly spend-groups create --name acme --limit cost:period:monthly:500
routerly spend-groups create --name team-a --parent acme --router api-a --router api-b --limit calls:period:daily:10000
routerly spend-groups update team-a --limit cost:period:monthly:200
routerly spend-groups update team-a --clear-parent --clear-limits
routerly spend-groups delete team-a
```

| Subcommand | Flags | Permission |
|------------|-------|------------|
| `list`, `show <group>` | `--json` | `spend-groups:read` |
| `dashboard <group>` | `--limit <n>` (index of the group limit, `0` = first, the default; not a limit specification), `--json` | `spend-groups:read` (per-token rows also need `report:read`) |
| `create` | `--name` (required), `--description`, `--parent`, `--router` (repeat), `--limit` (repeat), `--json` | `spend-groups:manage` |
| `update <group>` | the same plus `--clear-parent`, `--clear-routers`, `--clear-limits`; only the given flags change; `--router` and `--limit` replace the lists | `spend-groups:manage` |
| `delete <group>` | | `spend-groups:manage` |

`delete` lifts the ceiling and moves child groups up to the deleted group's parent.

`dashboard` prints what [`GET /api/spend-groups/:id/dashboard`](../api/management.md#trend-of-one-group)
returns: for one limit the used and remaining amounts, the reset, the pace with its linear estimate (or why
it is not available), then the spend by router, model, token and sub-group, ordered by share. A cost that is
unknown is `n/a`, a partial one `<amount> (+N n/a)`, and calls included in a subscription say `subscription`. A group without limits shows the
current UTC month. The point by point series is only in `--json`.

---

## `routerly spend-limits`

Spend limits: a ceiling on a user, a model for a user, or either of them inside a
spend group. See [Budgets & Limits](../concepts/budgets-and-limits.md#spend-limits-per-user-and-per-model).

```bash
routerly spend-limits list --all
routerly spend-limits list --user alice@example.com
routerly spend-limits show <id>
routerly spend-limits add --user alice@example.com --limit cost:period:monthly:50
routerly spend-limits add --group team-a --model openai/gpt-5.2 --limit calls:period:daily:100
routerly spend-limits edit <id> --limit cost:period:monthly:80 --clear-model
routerly spend-limits remove <id>
```

| Subcommand | Flags | Permission |
|------------|-------|------------|
| `list` | `--user`, `--model`, `--group` (filters), `--all`, `--json` | `spend-groups:read` (model rows of `--all` also need `model:read`) |
| `show <id>` | `--json` | `spend-groups:read` |
| `add` | `--user`, `--model`, `--group`, `--limit` (required, repeat), `--json` | `spend-groups:manage` |
| `edit <id>` | the same plus `--clear-user`, `--clear-model`, `--clear-group`; only the given flags change; `--limit` replaces the list | `spend-groups:manage` |
| `remove <id>` | | `spend-groups:manage` |

`--user` takes an email or an id (an email needs `user:read`), `--group` an id or a name,
`--model` a model id. `--limit` has the syntax of `spend-groups`. The targets allowed are
user, user + model, user + group, user + group + model and group + model.

`list --all` adds the group ceilings and the global model limits: the **Origin** column says
what to edit a row with (`limit` here, `group` with `routerly spend-groups`, `model` with
`routerly model`). A limit whose user, model or group no longer exists is shown as an orphan:
it blocks nothing and can be edited or removed.

A refused request (for example a missing permission or a duplicate) prints the API message
and exits 1.

---

## `routerly mcp-server`

Manage the connected MCP servers of the [MCP gateway](../concepts/mcp-gateway.md) (not the personal tokens of `routerly mcp`). Tools stay off until enabled. Header values are stored encrypted and never printed. Permissions: `mcpgw:read` to list/show, `mcpgw:manage` for the rest. Every upstream address is allowed (LAN, localhost, link-local); only `http` and `https` URLs. A server has no limits and no security profile: limits belong to [gateway secrets](#routerly-mcp-gateway).

`--stdio <command>` creates a [local server](../concepts/mcp-gateway.md#transports): any program on the Routerly machine, with one `--arg` per argument (dashes included) and one `--env NAME=value` per variable. It excludes `--url`, `--header` and `--from-catalog`, and prints the risk notice. In `update`, `--arg` replaces all arguments, `--clear-args` removes them, `--env`/`--remove-env` keep the other stored variables. `list` and `show` print transport and command line.

```bash
routerly mcp-server add demo --stdio npx --arg -y --arg @modelcontextprotocol/server-everything --env API_TOKEN=abc
```

```bash
routerly mcp-server list [--json]
routerly mcp-server show <id> [--json]
routerly mcp-server add <id> [--url <url> | --from-catalog <entry> | --stdio <command>] [--label <l>] [--header Name=value]... [--arg <value>]... [--env NAME=value]... [--timeout-ms <ms>]
routerly mcp-server update <id> [--label] [--url] [--enable|--disable] [--header Name=value]... [--remove-header Name]... [--stdio <command>] [--arg <value>]... [--clear-args] [--env NAME=value]... [--remove-env NAME]...
routerly mcp-server remove <id>
routerly mcp-server discover <id>
routerly mcp-server test <id>
routerly mcp-server tool enable <id> <tool> [--write]
routerly mcp-server tool disable <id> <tool>
routerly mcp-server catalog list|show <entry>|verify [entry]
routerly mcp-server add <id> --url <url> --oauth [--oauth-client-id <id>] [--oauth-client-secret-stdin] [--oauth-scope <scope>]
routerly mcp-server update <id> [--oauth|--no-oauth] [--oauth-client-id <id>] [--oauth-client-secret-stdin] [--oauth-scope <scope>]
routerly mcp-server oauth connect <id> [--no-wait]          # prints the address to approve in a browser
routerly mcp-server oauth status <id> [--json]
routerly mcp-server oauth disconnect <id> [--yes]           # forgets and revokes; says so when there was nothing to forget
```

```bash
routerly mcp-server add wiki --from-catalog deepwiki
routerly mcp-server discover wiki
routerly mcp-server tool enable wiki ask_wiki_question

# A server that asks you to sign in
routerly mcp-server add notes --url https://mcp.example.com/mcp --oauth
routerly mcp-server oauth connect notes
routerly mcp-server discover notes
```

## `routerly mcp-gateway`

Manage gateways and their secrets. Permissions as above. A secret value is printed **once**.

```bash
routerly mcp-gateway list|show <id> [--json]
routerly mcp-gateway add <id> [--label <l>]                 # access with secrets; nothing exposed yet
routerly mcp-gateway edit <id> [--label <l>] [--enable|--disable]
routerly mcp-gateway remove <id>
routerly mcp-gateway expose <id> <server/tool>...
routerly mcp-gateway unexpose <id> <server/tool>...
routerly mcp-gateway server add <id> <server>               # make a registered server a member; its tools stay off
routerly mcp-gateway server remove <id> <server> [--yes]    # asks to confirm; exposed tools stop being offered
routerly mcp-gateway open <id> [--yes]                      # OPEN access: asks to confirm
routerly mcp-gateway close <id>                             # back to secrets
routerly mcp-gateway secret add <id> <name> [--expires <date>] [--tool <server/tool>]... [--limit <spec>]...
routerly mcp-gateway secret list <id>
routerly mcp-gateway secret edit <id> <secretId> [--name] [--expires <date>|--no-expiry] [--limit <spec>]... [--clear-limits]
routerly mcp-gateway secret revoke <id> <secretId>
```

Only member servers can have tools exposed: `expose` on a non member fails and names the `server add` command. `show` lists the members. `server add|remove` need `mcpgw:manage` (read-only roles and tokens without it get 403); `show` needs `mcpgw:read`.

Guide: [MCP gateway, step by step](../guides/mcp-gateway.md).

## `routerly experiments`

Also reachable as `routerly experiment` (alias, same subcommands). Run A/B tests that route each call to one of several routers. A variant is
an existing router taken whole, so two model sets, two routing profiles or
two optimizer pipelines become directly comparable on cost, latency, errors
and judge score. See [Concepts: Experiments](../concepts/experiments.md) for
how a test lives and how the numbers are computed, and
[Dashboard: Experiments](../dashboard/experiments.md) for the same thing in
the browser.

| Rotation | Behaviour |
|----------|-----------|
| `sticky` | The same caller keeps the same variant for the whole conversation. Default |
| `weighted` | Every request draws a variant independently, with the share each variant declares |
| `round-robin` | Requests alternate between variants in order |

Every subcommand answers the same way when the module is off:

```
```

### `routerly experiments list`

```
routerly experiments list [--json]
```

| Option | Description |
|--------|-------------|
| `--json` | Output raw JSON |

**Table columns:**
- **ID** - experiment id
- **Name** - experiment name
- **Rotation** - the rotation's display label
- **Variants** - number of arms
- **Created** - creation date

```bash
routerly experiments list
```
```
┌──────────────────────────────────────┬──────────────────┬────────────────────┬──────────┬────────────┐
│ ID                                   │ Name             │ Rotation           │ Variants │ Created    │
├──────────────────────────────────────┼──────────────────┼────────────────────┼──────────┼────────────┤
│ 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 │ Cheap vs premium │ Sticky per session │ 2        │ 8/1/2026   │
└──────────────────────────────────────┴──────────────────┴────────────────────┴──────────┴────────────┘
```

With no experiments yet:
```
No experiments found.
```

Requires `experiments:read` permission.

### `routerly experiments show`

```
routerly experiments show <id> [--json]
```

Print one experiment with its variants and tokens. The variant table shows
router **names**, the same values `--variant` takes; ids stay in `--json`.

| Option | Description |
|--------|-------------|
| `--json` | Output raw JSON |

**Variant columns:** ID, Label,
Router (`<id> (deleted)` in red when the router is gone), Weight (`1` when
unset).

**Token columns:** ID, Token (first characters only), Created, Last used
(`never` until the token serves a call).

```bash
routerly experiments show 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31
```
```
id:          8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31
name:        Cheap vs premium
description: Is the cheap model good enough for support replies?
rotation:    Sticky per session, on automatic
created:     8/1/2026, 10:12:03 AM
judge:       gpt-4o, 20% of calls
             - Answers the question asked
             - No invented facts

Variants:
┌──────────────────────────────────────┬─────────┬─────────────┬────────┐
│ ID                                   │ Label   │ Router     │ Weight │
├──────────────────────────────────────┼─────────┼─────────────┼────────┤
│ 4d3b2a10-8c7e-4f21-9b0d-1e2f3a4b5c6d │ Cheap   │ cheap-api   │ 1      │
├──────────────────────────────────────┼─────────┼─────────────┼────────┤
│ 6a1c9e07-5b3d-42f8-8e10-7c4d9f2b0a35 │ Premium │ premium-api │ 1      │
└──────────────────────────────────────┴─────────┴─────────────┴────────┘

Tokens:
┌──────────────────────────────────────┬──────────────┬────────────────────────┬───────────┐
│ ID                                   │ Token        │ Created                │ Last used │
├──────────────────────────────────────┼──────────────┼────────────────────────┼───────────┤
│ b7e5c3a1-9f2d-4e60-a8b3-0c1d2e3f4a5b │ sk-rt-2246a1 │ 8/1/2026, 10:12:03 AM  │ never     │
└──────────────────────────────────────┴──────────────┴────────────────────────┴───────────┘
```

Requires `experiments:read` permission.

### `routerly experiments create`

```
routerly experiments create --name <name> [--description <text>] [--rotation <rotation>]
  [--sticky-key <key>] [--variant <spec>] [--judge-model <modelId>] [--criteria <text>]
  [--sample-rate <percent>] [--min-samples <n>] [--json]
```

Create an experiment with its first token. It routes traffic from the moment
it exists: there is no start step.

| Option | Description |
|--------|-------------|
| `--name <name>` | Required |
| `--description <text>` | What this test is trying to settle |
| `--rotation <rotation>` | `sticky` (default), `weighted`, `round-robin` |
| `--sticky-key <key>` | `auto` (default), `end-user`, `conversation`, `client`. Read only by `sticky` |
| `--variant <spec>` | An arm of the test: `<router>[:label][=weight]`. Weights are relative, not percentages. Repeat for each variant |
| `--judge-model <modelId>` | Score answers with this model |
| `--criteria <text>` | One judge criterion. Repeat for each |
| `--sample-rate <percent>` | Share of calls the judge scores, `0`-`100` (default `100`) |
| `--min-samples <n>` | Calls per variant below which the comparison is not conclusive (default `30`) |
| `--json` | Output raw JSON |

One `--variant` carries a whole arm: `cheap-api` is the router alone,
`cheap-api:Cheap` renames it in the tables, `cheap-api=80` gives it a weight.
The router is taken by name or by id.

`--help` lists every rotation and sticky key with its one-line meaning,
generated from the same catalog the dashboard reads.

```bash
routerly experiments create --name "Cheap vs premium" \
  --variant cheap-api --variant premium-api
```
```
✓ Experiment "Cheap vs premium" created -> 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31

Token (shown once, point your client at it instead of a router token):
sk-rt-2246a1f0c8b34d17a9e05c2b6f8d41e37a0b9c5d8e2f1a4b7c6d0e9f3a2b5c8
```

```bash
routerly experiments create --name "Split 80/20" --rotation weighted \
  --variant cheap-api=80 --variant premium-api=20
```

```bash
routerly experiments create --name "Prompt test" \
  --variant a:Baseline --variant b:Rewritten \
  --judge-model gpt-4o --criteria "Answers the question asked" --sample-rate 20
```

**Error cases:**
```bash
routerly experiments create --name Test --variant ":Label"
```
```
Invalid --variant ":Label". Expected <router>[:label][=weight].
```
```bash
routerly experiments create --name Test --variant "cheap-api=-1"
```
```
Invalid weight in --variant "cheap-api=-1". Expected a number >= 0.
```
```bash
routerly experiments create --name Test --variant nonexistent-router-xyz
```
```
Router "nonexistent-router-xyz" not found. Run `routerly router list` to see available routers.
```
```bash
routerly experiments create --name Test --criteria "Is correct"
```
```
Error: --criteria and --sample-rate need --judge-model.
```

Requires `experiments:manage` permission.

### `routerly experiments update`

```
routerly experiments update <id> [--name <name>] [--description <text>] [--rotation <rotation>]
  [--sticky-key <key>] [--variant <spec>] [--judge-model <modelId>] [--criteria <text>]
  [--sample-rate <percent>] [--no-judge] [--min-samples <n>] [--json]
```

Same flags as `create`, plus `--no-judge`. Only the fields actually passed
are sent, so an update never rewrites what it was not asked to change.
`--variant` and `--criteria` replace the whole list rather than appending to
it.

Every field stays editable for the whole life of the experiment, including
one already serving traffic. Redesigning a test that already has traffic mixes
two different measurements under one set of numbers, so narrow the metrics
window to the period after the change.

```bash
routerly experiments update 8f2c1d64 --name "Cheap vs premium, take 2"
```
```
✓ Experiment "Cheap vs premium, take 2" updated
```

```bash
routerly experiments update 8f2c1d64 --rotation weighted \
  --variant cheap-api=70 --variant premium-api=30
```

```bash
routerly experiments update 8f2c1d64 --no-judge
```

**Error cases:**
```bash
routerly experiments update 8f2c1d64
```
```
Error: nothing to update. Pass at least one field.
```
```bash
routerly experiments update 8f2c1d64 --no-judge --judge-model gpt-4o
```
```
Error: --no-judge and --judge-model cannot be used together.
```
```bash
routerly experiments update 8f2c1d64 --no-judge
```
```
This experiment has no judge to disable.
```

Requires `experiments:manage` permission.

### `routerly experiments metrics`

```
routerly experiments metrics <id> [--days <n>] [--from <iso>] [--to <iso>] [--json]
```

Compare the variants on cost, latency, errors and judge score, over the
window. With no window flags the whole history of the experiment is measured.

| Option | Description |
|--------|-------------|
| `--days <n>` | Only the last N days, `1`-`3650` |
| `--from <iso>` | Start of the window, ISO 8601 |
| `--to <iso>` | End of the window, ISO 8601 |
| `--json` | Output raw JSON |

`--from` overrides the start `--days` computed, so the two are not meant to
be combined.

A bare day (`--to 2026-08-01`) covers that whole day, the same window the
dashboard picker asks for. A full instant is taken as given.

**Table columns:** Variant (with `(low sample)` below the minimum), Calls,
Errors (count and rate), Tokens in / out, Cost, Cost / call, Avg latency,
p95, TTFT (mean time to first token on streamed calls, followed by `(answer N ms)`, the mean time to the first answer token, when it differs), Judge score (mean out
of 10, with the judged-call count).

The judge score is the only column the window does not narrow: it is a running
average kept on the experiment, so it always reads over the experiment's whole
life, and its call count can exceed the calls measured in the window.

A variant with no call in the window shows `-` in Tokens in / out, Cost,
Cost / call, Avg latency, p95 and TTFT: nothing was measured, so there is no
number to show. Calls and Errors stay `0`, a measured zero.

Only the chat and completion calls made with the **experiment token** are
counted. When none landed in the window, the command prints instead of the
table:

```
No completion calls measured in this window. Only completion calls made with the experiment token are counted; calls made with a router token, even one of its variants, are not.
```

followed, when the experiment has records the comparison leaves out
(`uncountedRecords` > 0), by:

```
3 records of this experiment were not counted: they are not completion calls of the client (for example embeddings, audio, images, rerank, or internal routing and guardrail calls) or have no variant attributed.
```

or, when the experiment was never used, by
`Point a client at the experiment token to start the comparison.`

`--json` prints the API object as is, `uncountedRecords` included, also with
no call; the exit code is `0`. Requires `experiments:read`: without it the
command exits `1` with the API's 403 error.

```bash
routerly experiments metrics 8f2c1d64 --days 7
```
```
4 calls measured

┌──────────────────────┬───────┬───────────┬─────────────────┬──────────┬─────────────┬─────────────┬───────────┬────────┬──────────────┐
│ Variant              │ Calls │    Errors │ Tokens in / out │     Cost │ Cost / call │ Avg latency │       p95 │   TTFT │  Judge score │
├──────────────────────┼───────┼───────────┼─────────────────┼──────────┼─────────────┼─────────────┼───────────┼────────┼──────────────┤
│ Cheap (low sample)   │     2 │ 1 (50.0%) │     1,204 / 318 │ $0.00012 │    $0.00006 │   114289 ms │ 114289 ms │      - │            - │
├──────────────────────┼───────┼───────────┼─────────────────┼──────────┼─────────────┼─────────────┼───────────┼────────┼──────────────┤
│ Premium (low sample) │     2 │         0 │     1,204 / 402 │ $0.00240 │    $0.00120 │      881 ms │    881 ms │ 612 ms │ 8.5 / 10 (2) │
└──────────────────────┴───────┴───────────┴─────────────────┴──────────┴─────────────┴─────────────┴───────────┴────────┴──────────────┘

Not conclusive yet: every variant needs at least 30 calls in this window.
```

Only the client's own calls are counted. Router decision calls, guardrail
passes and the judge's own verdicts are gateway overhead and stay out of the
comparison.

```bash
routerly experiments metrics 8f2c1d64
```
```
No calls in this window yet. Point a client at the experiment token to start the comparison.
```

**Error cases:**
```bash
routerly experiments metrics 8f2c1d64 --from yesterday
```
```
Invalid --from "yesterday". Expected an ISO 8601 date, e.g. 2026-08-01T00:00:00Z.
```

Requires `experiments:read` permission.

### `routerly experiments clone`

```
routerly experiments clone <id> [--name <name>] [--json]
```

Copy an experiment through `POST /api/experiments/:id/clone`. Description,
rotation, sticky key, variants (routers and weights, with new variant ids),
judge and minimum samples are copied; tokens, judge scores and metrics are not.
The copy gets a new token, printed once. `--name` sets the name (default
`<name> copy`, numbered when taken; a taken `--name` fails with 409
`experiment_name_taken`); `--json` prints the copy and its token.

```bash
routerly experiments clone 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31 --name "Cheap vs premium v2"
```

Requires `experiments:manage` permission (admin and operator; a read-only user
gets 403). The MCP equivalent is `clone_experiment`, which issues no token.

### `routerly experiments delete`

```
routerly experiments delete <id>
```

Delete an experiment. Its tokens stop working immediately, so move clients to
a router token first.

```bash
routerly experiments delete 8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31
```
```
✓ Experiment "8f2c1d64-2f1e-4c0a-9a1b-6b5c2d0e7f31" deleted
```

Requires `experiments:manage` permission.

### `routerly experiments token`

```
routerly experiments token list <id> [--json]
routerly experiments token create <id> [--user <user>] [--token <value> | --token-stdin] [--json]
routerly experiments token edit <id> <tokenId> (--user <user> | --clear-user)
routerly experiments token revoke <id> <tokenId>
```

The tokens clients call to reach the experiment. Same shape as a router
token, `sk-rt-...`, and used the same way: same base URL, this value in
place of a router token. Each request lands on one variant and is billed to
that variant's router.

`token create` generates the value, or uses the one given with `--token`
or, out of the shell history, `--token-stdin` (first line of standard
input); the two options cannot be combined. A refused value exits 1 with
the API code and message, e.g. `Error: token_taken: ...`.

```bash
routerly experiments token list 8f2c1d64
```
```
┌──────────────────────────────────────┬──────────────┬────────────────────────┬────────────────────────┐
│ ID                                   │ Token        │ Created                │ Last used              │
├──────────────────────────────────────┼──────────────┼────────────────────────┼────────────────────────┤
│ b7e5c3a1-9f2d-4e60-a8b3-0c1d2e3f4a5b │ sk-rt-2246a1 │ 8/1/2026, 10:12:03 AM  │ 8/1/2026, 10:41:55 AM  │
└──────────────────────────────────────┴──────────────┴────────────────────────┴────────────────────────┘
```

```bash
routerly experiments token create 8f2c1d64
```
```
✓ Token created. Copy it now, it will not be shown again:
sk-rt-91b0d4e7c2a58f36b1d09e4c7a2f5b8d3e6c1a0f9b4d7e2c5a8f1b6d3e0c9a4
```

```bash
routerly experiments token revoke 8f2c1d64 b7e5c3a1-9f2d-4e60-a8b3-0c1d2e3f4a5b
```
```
✓ Token "b7e5c3a1-9f2d-4e60-a8b3-0c1d2e3f4a5b" revoked
```

An experiment with no tokens prints `No tokens on this experiment.`

What a client gets back: the provider's own response once a variant is
resolved, `401 Token expired` past the token's expiry, and
`503 experiment_misconfigured` when no variant points at an existing router.

`--user` (email or id) assigns the token to a user, whose
[spend limits](#routerly-spend-limits) then count its calls; `token edit` changes or
removes the assignment and `token list` shows it. Looking up an email needs `user:read`.

`token list` requires `experiments:read`; `create`, `edit` and `revoke` require
`experiments:manage`.

Exit code: `0` on success, `1` on error (all subcommands).

---

## `routerly clients`

Connect local AI clients to Routerly. Unlike the rest of the CLI, these
commands write files on **this machine** (your workstation running the CLI),
not on the Routerly server: they edit the config file of a client tool
installed locally. Clients that Routerly cannot safely write for get their
manual steps printed instead. See [Integrations: Connect a
client](../integrations/overview.md#connect-a-client) for one reference page
per client, and [Dashboard: Connect](../dashboard/connect.md) for the same
steps in the browser.

These commands require a logged-in session (`routerly auth login`). No
specific permission is required for `list`, `endpoints`, `inspect`, `doctor`, `undo`,
`launch`, or `configure --token <token>` (reusing an existing token skips
minting). Minting a new token via `configure` (the default, when `--token`
is omitted) requires `router:write` permission on the target router.

### `routerly clients list`

```
routerly clients list [--json]
```

List every supported client with its support level and connect modes.

**Table columns:**
- **ID**: client identifier, used by `inspect`/`configure`/`launch`
- **Label**: display name
- **Support**: `auto-configurable` (green, `configure` writes the file for
  you), `launchable` (green), `documented` (gray, manual-only, no file this
  CLI can safely write), `partial`/`stale` (yellow)
- **Modes**: `llm` (the client's model traffic goes through Routerly),
  `mcp` (the client loads Routerly as an MCP server), or both

```bash
routerly clients list
```
```
┌───────────────────┬───────────────────────┬───────────────────┬──────────┐
│ ID                │ Label                 │ Support           │ Modes    │
├───────────────────┼───────────────────────┼───────────────────┼──────────┤
│ claude-code       │ Claude Code           │ auto-configurable │ llm, mcp │
├───────────────────┼───────────────────────┼───────────────────┼──────────┤
│ claude-desktop    │ Claude Desktop        │ documented        │ llm, mcp │
├───────────────────┼───────────────────────┼───────────────────┼──────────┤
│ codex             │ Codex                 │ auto-configurable │ llm, mcp │
├───────────────────┼───────────────────────┼───────────────────┼──────────┤
│ chatgpt-desktop   │ ChatGPT Desktop       │ auto-configurable │ llm, mcp │
├───────────────────┼───────────────────────┼───────────────────┼──────────┤
│ opencode          │ OpenCode              │ auto-configurable │ llm, mcp │
├───────────────────┼───────────────────────┼───────────────────┼──────────┤
│ openclaw          │ OpenClaw              │ documented        │ llm, mcp │
├───────────────────┼───────────────────────┼───────────────────┼──────────┤
│ continue          │ Continue              │ auto-configurable │ llm      │
├───────────────────┼───────────────────────┼───────────────────┼──────────┤
│ cursor            │ Cursor                │ documented        │ llm, mcp │
├───────────────────┼───────────────────────┼───────────────────┼──────────┤
│ cline             │ Cline                 │ documented        │ llm, mcp │
├───────────────────┼───────────────────────┼───────────────────┼──────────┤
│ zed               │ Zed                   │ documented        │ llm, mcp │
├───────────────────┼───────────────────────┼───────────────────┼──────────┤
│ generic-openai    │ Any OpenAI SDK app    │ documented        │ llm      │
├───────────────────┼───────────────────────┼───────────────────┼──────────┤
│ generic-anthropic │ Any Anthropic SDK app │ documented        │ llm      │
├───────────────────┼───────────────────────┼───────────────────┼──────────┤
│ microsoft-copilot │ Microsoft 365 Copilot │ documented        │ llm      │
└───────────────────┴───────────────────────┴───────────────────┴──────────┘
```

With `--json`, each entry carries `id`, `label`, `supportState` and `modes`:

```json
[
  {
    "id": "claude-code",
    "label": "Claude Code",
    "supportState": "auto-configurable",
    "modes": ["llm", "mcp"]
  }
]
```

### `routerly clients endpoints`

```
routerly clients endpoints [--json]
```

Print what any OpenAI- or Anthropic-compatible client needs, whether or not
it appears in `clients list`: the two base URLs, how the key travels, and the
model to ask for. Nothing else changes on the client side, since requests and
responses cross Routerly untouched.

```bash
routerly clients endpoints
```
```
Point any client here
  OpenAI base URL:     http://localhost:3000/v1
  Anthropic base URL:  http://localhost:3000
  API key:             a router token, as Authorization: Bearer or x-api-key
  Model:               routerly/ada (Routerly picks), or any model id
  From other machines: 192.168.1.116, 192.168.1.111
```

`routerly/ada` hands the model choice to the router; any model id from
`routerly models list` works in its place. Mint the token with
`routerly router token create <router>`.

With `--json`:

```json
{
  "openaiBaseUrl": "http://localhost:3000/v1",
  "anthropicBaseUrl": "http://localhost:3000",
  "model": "routerly/ada",
  "advertisedAddresses": ["192.168.1.116", "192.168.1.111"]
}
```

### `routerly clients inspect`

```
routerly clients inspect <id> [--json]
```

Detect whether a client is installed on this machine and whether its config
file already points at Routerly.

```bash
routerly clients inspect claude-code
```
```
Claude Code
  Support:    auto-configurable
  Installed:  yes (2.1.209 (Claude Code))
  Config:     /Users/you/.claude/settings.json
  Configured: no
```

If the config file is already pointed at a different Routerly instance than
the CLI's currently active account, `Base URL:` is printed with a `(stale)`
suffix.

**Error cases:**
```bash
routerly clients inspect not-a-real-client
```
```
Unknown client "not-a-real-client". Run `routerly clients list` to see supported clients.
```
Exit code `1`, printed to stderr, before any file I/O.

### `routerly clients configure`

```
routerly clients configure <id> [--router <id>] [--token <token>] [--yes] [--json]
```

Write Routerly connection settings into a client's own config file. Shows a
before/after plan, then applies it.

| Option | Description |
|--------|-------------|
| `--router <id>` | Router name or ID to mint/use a token for (prompts with a picker if omitted) |
| `--token <token>` | Use this token instead of minting a new one, skips the consent prompt |
| `--yes` | Skip the consent prompt without supplying `--token` (a new token is still minted) |
| `--json` | Output `{ plan, applied, validated }` as JSON instead of the human-readable plan |

**Gateway address:** the base URL written into the file (and into the manual
steps) is the one the service reports in `GET /api/clients`, the same as
`clients endpoints`: the configured Public URL, or, when it is empty, the
address the CLI used to reach the service. If that route is unavailable
(404, 5xx, network error) the login URL is used and a warning is printed; a
401/403 stops the command without writing anything. When the address is a
loopback (`localhost`, `127.x`, `::1`) a warning on stderr suggests
`routerly service configure --public-url <url>`, because clients on other
machines cannot reach it.

**Mint vs. `--token`:** by default `configure` mints a brand-new router
token via `POST /api/routers/:id/tokens` and asks for confirmation first
(`Mint a new Routerly token for router "…" to configure …?`). Pass an
existing token with `--token` to reuse it instead. No new token is created
and no prompt is shown. `--yes` skips the confirmation prompt but still
mints a new token; use `--token` if you don't want a new token minted at all.

```bash
routerly clients configure opencode --router Test --token sk-rt-YOUR_ROUTER_TOKEN
```
```
Plan for OpenCode (/Users/you/.config/opencode/opencode.json):
--- before ---
(file does not exist)
--- after ----
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "routerly": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "Routerly",
      "options": {
        "baseURL": "http://localhost:3000/v1",
        "apiKey": "sk-rt-***"
      },
      "models": {
        "routerly/ada": {
          "name": "Routerly (auto-routed)"
        }
      }
    }
  }
}

✓ OpenCode configured (/Users/you/.config/opencode/opencode.json).
  Backup ID: 3c2d1970-e4b6-4902-a798-84cdd86cb92d (undo with `routerly clients undo 3c2d1970-e4b6-4902-a798-84cdd86cb92d`)
✓ Routerly service reachable at http://localhost:3000
```

**Secrets are never printed:** the plan (`before`, `after` and the `--json`
`plan`) masks every Routerly token as `sk-rt-***` (also tokens already present
in the existing file) and the token you pass with `--token` as `***`. The file
written still holds the real token.

**Backup guarantee:** before writing, `configure` always backs up the
existing file (or records that it did not exist) under
`~/.routerly/cli/client-backups/<backupId>/`: `manifest.json` (backup ID,
client ID, original path, SHA-256 checksum of the original content,
whether the file existed before, mode `0o600`) plus the original file's
bytes (mode `0o600`), in a directory (mode `0o700`), fsync'd to disk before
the write proceeds. `ROUTERLY_HOME` defaults to `~/.routerly` (overridable
via the `ROUTERLY_HOME` env var). Every successful `configure` prints its
`Backup ID`. Save it if you want to `undo` later.

**Clients configured by hand** (`documented`) never have their file touched.
`configure` prints the steps, with the real token (you need it to type it into the client), and exits `0`:

```bash
routerly clients configure cline --router Test --token sk-rt-YOUR_ROUTER_TOKEN
```
```
Cline: is configured by hand

Cline panel > settings (gear icon):
1. API Provider: OpenAI Compatible.
2. Base URL: http://localhost:3000/v1
3. API key: sk-rt-YOUR_ROUTER_TOKEN
4. Model ID: routerly/ada, or any model registered in your router.

Docs: https://doc.routerly.ai/next/integrations/clients/cline
```

Clients with a config file print the path plus the block to paste (Zed,
`~/.config/zed/settings.json`); clients configured through environment
variables print the variables (`generic-openai`, `generic-anthropic`,
`microsoft-copilot`).

See [`routerly mcp`](#routerly-mcp) for the token commands.

### `routerly clients doctor`

```
routerly clients doctor
```

Checks Routerly service reachability (`GET /api/system/info`) and whether
the client-configurator module is enabled on the server (`GET
/api/clients`).

```bash
routerly clients doctor
```
```
✓ Routerly service reachable (version 0.3.0).
✓ Client configurator module enabled (5 client(s) registered).
```

If the module is disabled on the server, this is reported as informational,
not a failure (exit code stays `0`):
```
  Client configurator module is disabled on the service.
```
Any other error (service unreachable, network failure) on either check sets
exit code `1`.

### `routerly clients undo`

```
routerly clients undo <backupId>
```

Restore a client config file to its exact state before a `configure` run,
using the backup ID printed by that run. If the file did not exist before
`configure` created it, `undo` deletes it. The restore is checksum-verified
against the backup manifest before it is written back.

```bash
routerly clients undo 3c2d1970-e4b6-4902-a798-84cdd86cb92d
```
```
✓ Restored /Users/you/.config/opencode/opencode.json (client: opencode).
```

**Error cases:**
```bash
routerly clients undo bogus-id-1234
```
```
Backup "bogus-id-1234" not found. Backup IDs are printed by `routerly clients configure`.
```
Exit code `1`. An unknown backup ID is rejected before any file I/O: the
backup manifest is looked up first.

### `routerly clients launch`

```
routerly clients launch <id>
```

Launch an installed client binary, for clients whose integration supports
it (spawns the process with inherited stdio).

```bash
routerly clients launch cline
```
```
Cline does not support launching from Routerly.
```
Exit code `1`. Cline has no standalone CLI binary. Clients without a
`launch` step behave the same way; the error names the client.

Exit code: `0` on success, `1` on error (all subcommands).

---

## `routerly token`

Your personal access tokens: the credential for automations, the CLI and MCP
clients, so nobody keeps a password on a machine. A token acts as you, limited
to a scope, and every use is recorded in the audit log under its name. They are
yours only; no permission beyond being logged in is needed. Same tokens as the
dashboard's [Profile: Access tokens tab](../dashboard/profile.md#tokens-tab).

```
routerly token list [--for <api|mcp>] [--all] [--json]
routerly token create <name> [--for <api|mcp>] [--scope <list|read-only|full>] [--days <n> | --expires <date>] [--json]
routerly token revoke <token-id>
```

| Option | Description |
|--------|-------------|
| `--for <audience>` | `api` (management API and CLI, default) or `mcp` (the `/mcp` endpoint) |
| `--all` | `list`: show tokens of both uses |
| `--scope <list>` | `create`: comma-separated permissions (a subset of yours, e.g. `model:read,router:read`), or the preset `read-only` / `full`. Required for `api`; optional for `mcp` (default: all your permissions, [read tools only](../concepts/mcp.md#write-scope)) |
| `--days <n>` | `create`: validity in days. `api`: 1-365, default 90; `mcp`: optional |
| `--expires <date>` | `create`: expiry date instead of `--days`, e.g. `2027-01-01` |
| `--json` | Output raw JSON |

```bash
routerly token create ci --scope read-only --days 30
```
```
✓ API token "ci" created.

Token (save it now, it is shown only once):
sk-rt-api-8f3c1d...
  ID:      2f1c0b8a-...
  Expires: 12/9/2026, 11:00:00 AM
```

`list` shows ID, name, use, scope, created, last used and expiry; a token
expiring within 7 days is marked `(expires in Nd)` and an expired one
`(expired)`. An `mcp` token without a scope shows `all yours, read tools only`,
plus `(+ create_router_token kept)` when it predates that rule. The raw value is returned once; Routerly stores only its SHA-256
hash. Use an `api` token on another machine with
`routerly auth login --url <url> --token sk-rt-api-…`, or send it as a Bearer
token to the management API; it cannot create tokens or change credentials.

**Error cases (checked before the API call):**
- `--days` out of range: `Error: --days must be an integer between 1 and 365.`
- `--days` together with `--expires`: `Error: Use either --days or --expires, not both.`
- `--expires` not a date: `Error: --expires must be a valid date, e.g. 2027-01-01.`
- `api` without `--scope`: `Error: --scope is required for an api token: a permission list, or read-only | full.`
- A permission you do not hold, or a duplicate name: `Error: …` from the service (403, 409)
- `revoke` with an unknown id: `Token "<id>" not found.`

## `routerly mcp`

Inspect and exercise the [MCP server](../concepts/mcp.md): the tools Routerly
exposes to MCP clients (Claude Code, Claude Desktop, Codex, ChatGPT Desktop, OpenCode,
OpenClaw, and similar) over `/mcp`, plus the personal tokens those clients
authenticate with.

MCP is per-user: a token acts as its owner, within its scope and the owner's
role; tools that change configuration need a
[token with an explicit scope](../concepts/mcp.md#write-scope). `test` and `serve` need one, and resolve it in this
order:

1. `--token <token>`
2. the `ROUTERLY_MCP_TOKEN` environment variable
3. a token named `routerly-cli`, revoked and re-minted on each run

The third path exists because stored tokens are hashed and cannot be read
back: the CLI can only use a token it has just created. Pass `--token` or
export `ROUTERLY_MCP_TOKEN` to keep a long-lived token of your own instead.
The `routerly-cli` token has no scope, so it can only read.

### `routerly mcp tools`

```
routerly mcp tools [--token-id <id|name>] [--json]
```

| Option | Description |
|--------|-------------|
| `--token-id <id\|name>` | List exactly what this MCP token of yours can use (what `tools/list` answers to it) |
| `--json` | Output raw JSON |

Without options, list the tools your permissions open (`GET /api/me/mcp-tools`).
The **Tokens** column says which of your MCP tokens can use each one: `any`, or
`scoped only` for tools that change configuration. A tool is listed only when
your role holds its permission and its backing module is bootstrapped.

```bash
routerly mcp tools
```
```
┌────────────────────────────────────┬───────┬────────────────────────┬────────────────────┬─────────────┐
│ Name                               │ Scope │ Module                 │ Permission         │ Tokens      │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ list_models                        │ read  │ catalog.registry       │ model:read         │ any         │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ get_model                          │ read  │ catalog.registry       │ model:read         │ any         │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ test_model                         │ read  │ catalog.registry       │ model:read         │ any         │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ route_preview                      │ read  │ routing.router         │ router:read        │ any         │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ get_usage_summary                  │ read  │ usage.tracker          │ report:read        │ any         │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ get_call                           │ read  │ usage.tracker          │ report:read        │ any         │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ get_budget_status                  │ read  │ cost.budget            │ report:read        │ any         │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ get_metrics_snapshot               │ read  │ observability.registry │ report:read        │ any         │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ get_model_health                   │ read  │ usage.tracker          │ report:read        │ any         │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ list_routers                       │ read  │ config.store           │ router:read        │ any         │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ get_router                         │ read  │ config.store           │ router:read        │ any         │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ get_router_config                  │ read  │ config.store           │ router:read        │ any         │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ list_profiles                      │ read  │ config.store           │ profiles:read      │ any         │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ get_profile                        │ read  │ config.store           │ profiles:read      │ any         │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ list_connections                   │ read  │ config.store           │ connections:read   │ any         │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ get_quota_consumption              │ read  │ usage.tracker          │ report:read        │ any         │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ list_requests                      │ read  │ usage.tracker          │ report:read        │ any         │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ list_errors                        │ read  │ usage.tracker          │ report:read        │ any         │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ get_request                        │ read  │ usage.tracker          │ report:read        │ any         │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ create_router_token                │ write │ config.store           │ token:write        │ scoped only │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ create_experiment_token            │ write │ config.store           │ experiments:manage │ scoped only │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ clone_experiment                   │ write │ config.store           │ experiments:manage │ scoped only │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ reorder_router_models              │ write │ config.store           │ router:write       │ scoped only │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ set_router_quota_last_resort       │ write │ config.store           │ router:write       │ scoped only │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ set_router_fixed_effort            │ write │ config.store           │ router:write       │ scoped only │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ set_router_forward_unreadable      │ write │ config.store           │ router:write       │ scoped only │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ set_connection_quota_cost          │ write │ config.store           │ connections:manage │ scoped only │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ set_connection_quota_alerts        │ write │ config.store           │ connections:manage │ scoped only │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ set_quota_weights                  │ write │ config.store           │ connections:manage │ scoped only │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ set_router_quota_consumption_alert │ write │ config.store           │ router:write       │ scoped only │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ set_usage_alerts                   │ write │ config.store           │ router:write       │ scoped only │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼────────
│ set_router_cache_settings          │ write │ config.store           │ router:write       │ scoped only │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼────────
│ set_auxiliary_requests             │ write │ config.store           │ router:write       │ scoped only │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ update_router_config               │ write │ config.store           │ router:write       │ scoped only │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ set_router_profiles                │ write │ config.store           │ router:write       │ scoped only │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ update_profile                     │ write │ config.store           │ profiles:manage    │ scoped only │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ export_config                      │ read  │ config.store           │ config:export      │ any         │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ preview_config_import              │ write │ config.store           │ config:import      │ scoped only │
├────────────────────────────────────┼───────┼────────────────────────┼────────────────────┼─────────────┤
│ apply_config_import                │ write │ config.store           │ config:import      │ scoped only │
└────────────────────────────────────┴───────┴────────────────────────┴────────────────────┴────────
```

A role holding none of these permissions gets
`No MCP tool is available to your role.`; a token that can use nothing,
`No MCP tool is available to this token.` An unknown `--token-id` exits 1 with
`MCP token "<value>" not found.`

### `routerly mcp test`

```
routerly mcp test <tool> [--input <json>] [--token <token>] [--json]
```

Invoke one tool over the live `/mcp` transport with a real MCP token, useful
to verify a tool works before wiring a client to it.

| Option | Description |
|--------|-------------|
| `--input <json>` | Tool arguments as a JSON object (default `{}`) |
| `--token <token>` | Use an explicit MCP token instead of the CLI one |
| `--json` | Output the raw tool result as JSON |

```bash
routerly mcp test get_model --input '{"id":"openai/gpt-5.2"}'
```
```
{
  "id": "openai/gpt-5.2",
  "provider": "openai",
  "contextWindow": 400000
}
```

**Error cases:**
- `--input` is not valid JSON: `Error: --input must be valid JSON.` (checked before any network call or token minting)
- Token unknown or revoked: `Error: Invalid MCP token.`
- Token past its expiry: `Error: MCP token expired.`
- Role or scope lacks the tool's permission: `Error: Permission denied: <permission> is required to call <tool>.`
- Write tool with a token without a scope (including the CLI's own): `Error: Permission denied: <tool> changes configuration and this token has no explicit permission scope. …`
- Tool call fails (e.g. unknown id): the tool's `isError` message, printed to stderr

### `routerly mcp serve`

```
routerly mcp serve [--token <token>]
```

Run the MCP server over stdio for local clients (Claude Desktop and similar).
Resolves an MCP token, then spawns the Routerly service binary with
`ROUTERLY_MCP_STDIO=1` and `ROUTERLY_MCP_TOKEN=<token>` set. See
[Reference: Environment variables](../reference/environment-variables.md#mcp-server-variables).
This is the command a client's MCP config points its `command`/`args` at.
For tools that change configuration give it a
[scoped token](../concepts/mcp.md#write-scope).

| Option | Description |
|--------|-------------|
| `--token <token>` | Use an explicit MCP token instead of the CLI one |

```bash
routerly mcp serve
```
```
Starting MCP stdio server...
```

With `--token` or `ROUTERLY_MCP_TOKEN` set, no CLI login is needed: a desktop
client can spawn this command with the token in its own environment. Without
either, the CLI mints its token through the API and therefore needs an active
account.

Diagnostics print to stderr only; stdout is reserved for the MCP protocol
stream. The process stays attached until the client disconnects; the CLI
propagates the child process's exit code.

### `routerly mcp connect`

```
routerly mcp connect [client] [--transport http|stdio] [--token <token>]
```

Prints the configuration snippet that connects a client to the Routerly MCP
server — the same generator the dashboard uses, so the snippet always matches
the product. Without `client`, list the MCP clients and exit. With one
(`claude-code`, `claude-desktop`, `codex`, `chatgpt-desktop`, `opencode`,
`openclaw`, `cursor`, `cline`, `zed`), print its snippet.

| Option | Description |
|--------|-------------|
| `--transport <transport>` | `http` (default: the client connects to the `/mcp` endpoint) or `stdio` (the client spawns `routerly mcp serve` on the Routerly machine) |
| `--token <token>` | Personal MCP token to embed; without it the snippet carries a placeholder |

For `--transport http` the address comes from the service (`GET
/api/clients`, the configured Public URL); with none set, the CLI falls back
to the address it is logged in on. If the address is loopback or private, or
plain `http`, the command prints a warning about reach and encryption before
the snippet.

The command never creates or reads tokens: it needs no permission beyond an
active session (the same one `routerly auth login` establishes), and without
`--token` it only shows `sk-rt-mcp-YOUR_TOKEN` as a placeholder. Create a
token with [`routerly token create <name> --for mcp`](#routerly-token).

```bash
routerly mcp connect                 # list the MCP clients
routerly mcp connect claude-code     # claude mcp add … with your address
routerly mcp connect claude-desktop --transport stdio
```

See [Guides: Connect an MCP client](../guides/mcp-clients.md) for what each
client expects.

### `routerly mcp token` (deprecated)

Alias of [`routerly token`](#routerly-token) fixed to `--for mcp`, with
`remove` as another name for `revoke`. It prints `Deprecated: use "routerly token"
(add --for mcp).` on stderr and will be removed in a later release.

Exit code: `0` on success, `1` on error (all subcommands).

---

## `routerly report`

`routerly usage` is the same command group: `routerly usage quota-consumption` and `routerly report quota-consumption` are one command.

### `routerly report usage`

Aggregated usage summary grouped by model.

```
routerly report usage [options]
```

| Option | Description |
|--------|-------------|
| `--period <period>` | `daily`, `weekly`, `monthly` (default: `monthly`) |
| `--from <date>` / `--to <date>` | A custom window (ISO 8601, UTC when it has no zone); replaces `--period` |
| `--group-by <group>` | One row per `hour`, `day`, `model`, `token` or `router` instead of the model table: calls, errors, input, output, cache read, median and p95 latency and cost. Hours and days are UTC. Calls without a router token are one row, `(no router token)`. Reads [`GET /api/usage/aggregate`](../api/management.md#usage-aggregate) |
| `--compare` | With `--group-by`: adds the window just before this one (same length) and the difference in calls and cost (`Δ calls`, `Δ cost`). Needs a window with a start, so not `--period all`; a `Δ cost` with an unknown side reads `n/a` |
| `--router <name\|id>` | Filter to one router (name or ID; an unknown router exits with an error) |
| `--type <type>` | Filter by request type: `chat`, `completion`, `embedding`, `rerank`, `image`, `audio` |
| `--auxiliary <value>` | [Accessory requests](../concepts/routing.md#accessory-requests): `all`, `only`, `exclude` (work only), `classifier`, `title`, `summary`, `other`; an unknown value exits with an error |
| `--caller <caller>` | Filter by who made the call: `routing`, `completion`, `guardrail`, `judge`, `compaction` |
| `--session-id <id>` | Filter by session ID |
| `--end-user <id>` | Filter by end-user ID |
| `--token <id>` | Filter by router token ID, comma-separated for several |
| `--experiment <id>` | Filter by experiment ID (`routerly experiments list`): the calls made with its token (also older calls that carry only the token), comma-separated for several |
| `--tag <key=value>` | Filter by tag |
| `--cache-switch` | Only calls that moved their conversation to another model while its context was cached. Adds a line with the tokens rewritten and their cost (`n/a` when unknown) |
| `--json` | JSON output |

```
routerly report usage --period daily --group-by hour --compare   # today by UTC hour against the day before
routerly report usage --period weekly --group-by token           # one row per router token (client)
```

An unknown cost (`Δ cost` included) reads `n/a`, never 0, and `<amount> (+N n/a)` leaves N calls out; lines under the table say how many calls have no token count, no price or no cache data. `--json` prints the response of the endpoint. `--group-by` needs the `report:read` permission, like the rest of the command.

With no call in the period the command prints `No usage records for period: <period>` and, when the period is not `all`, a line suggesting `--period all`; with `--router` it adds how to connect a client (`routerly clients list`). `--json` is unchanged. `report savings` prints the same hints when the period had no call at all.

The **Cache read** and **Cache write** columns show the input tokens read from and written to the provider's prompt cache: `n/a` when no call of the model reported the value, `600 (+2 n/a)` when two calls carry no cache data. A reported zero reads `0`. A line under the table gives the totals for the window, input not cached included:

```
Prompt cache — read: 90,000  |  written: 12,000  |  input not cached: 40,000 (24 calls without cache data not included)
```

The footer line below the model table shows a summary and a **callType breakdown**:

```
Total: $0.001234 USD (142 ok, 2 errors, 3 blocked)
Breakdown - completion: 142 calls / $0.001200  |  routing decisions: 8 calls / $0.000011  |  guardrail: 12 calls / $0.000023  |  blocked: 3 calls
Types - Chat: 138  |  Embedding: 24
```

`routing decisions` counts the model calls Routerly makes to decide routing (routing policies, ranking and call configuration), not the client requests that went through a router. An unknown cost reads `n/a`, never `$0`: in every cost of `report usage` (`--group-by` included), `calls`, `sessions`, `leaderboard`, `timeline` and `call`. An amount that leaves calls out reads `<amount> (+N n/a)`, N being the successful calls with no known cost as the service counts them; a service that does not send the count adds nothing. The `Total:` line names the excluded calls, also after `n/a`. Calls included in a [subscription](../concepts/routing.md#quota-models-last-quotalastresort) are never shown as `$0`: a model, call type or total made only of them reads `subscription` (`Included in subscription` in the `Total:` line and the breakdown), and a mixed total reads `<amount> + N calls included in subscription`. A free local model still reads `$0`. The same wording applies to `report calls`, `report timeline`, `report sessions`, `report leaderboard` and `experiments metrics`; `--json` returns the service fields unchanged (`subscriptionCalls`, `subscriptionOnly`). Needs `report:read`.

The command always asks [`GET /api/usage?cacheQuota=1`](../api/management.md) and ends with the **Cache and quota** block, the measures of `modules/usage/cache-metrics.ts` as the API returns them (no arithmetic in the CLI): a total line, then one table per router and one per model with hit rate, cache writes per message, model changes per task, routing calls per request, quota tokens of the last hour, peak UTC hour, quota tokens of the period and share of the connection. A value with nothing to measure reads `n/a`, never 0; `(N excl.)` counts the calls the measure leaves out (no cache data, no trace or task id, no weight or token count). With no call in the period the total line still prints, all `n/a`. After the tables, `Consumption alerts (last 60 minutes):` prints one line per saved [consumption alert](../concepts/routing.md#consumption-alerts) from `cacheQuota.usageAlerts`: router, alert, value / threshold, then `over`, `ok`, or `n/a` with the reason (`fewer than 5 requests with cache writes`, `calls without weights or token counts`), and `(off)` for an alert turned off. `--json` carries the `cacheQuota` object unchanged. Needs `report:read` (admin, operator, viewer, tokens that hold it); without it the API answers `403` and the command exits with code 1.

```
Cache and quota — total: hit rate 42.5% (2 excl.)  |  cache writes/msg 1,200  |  model changes/task 0.5  |  routing calls/req 1  |  quota last hour 300  |  peak hour 2026-12-07 10:00 UTC: 4,000  |  quota period 5,000 (1 excl.)
```

The summary suffix `, N blocked` appears when at least one request was blocked by a guardrail rule. Blocked requests contribute zero cost. The breakdown line includes a `blocked: N calls` entry for the same count.

The **Types** line lists the request types the window actually holds, busiest first: it says which values of `--type` are worth passing. It counts the window before `--type` and `--caller` narrow it, so it stays the same when either flag is set.

The `--json` output includes these fields in `summary`:

| Field | Type | Description |
|-------|------|-------------|
| `guardrailCalls` | number | Model calls made by the guardrail pipeline (embedding, topic, moderation judges) |
| `guardrailCost` | number | USD cost of guardrail judge calls |
| `blockedCalls` | number | Requests blocked before reaching a model (zero cost) |

Models deleted from the configuration keep their history in the per-model breakdown and are shown as `<model> (deleted)`. The `--json` output lists them in `deletedModelIds`. Experiments deleted from the configuration that still have calls in the window are listed in `deletedExperimentIds` of the `--json` output, and `--experiment <id>` still filters their calls. Detection needs records written against a configured model (from 0.6.1 this includes models without prices); passthrough client model strings are never flagged. Older records of a deleted model without a price snapshot are not marked, but still count in the totals.

The totals include `First token p50/p95: 210/900 ms (n=176)  |  First answer token p50/p95: …`, `n/a` with no sample (see `ttftMedianMs` and `answerTtftMedianMs` in [`GET /api/usage`](../api/management.md#usage)).

### `routerly report quota-consumption`

Tokens consumed on [quota models](../concepts/routing.md#quota-consumption), per hour, router and router token, with the state of the hourly alerts.

```
routerly report quota-consumption [options]
```

| Option | Description |
|--------|-------------|
| `--period <period>` | `daily` (default), `weekly`, `monthly`, `all`, or `custom` |
| `--from <date>` / `--to <date>` | Range of `--period custom` |
| `--router <name\|id>` | Filter to one router (an unknown router exits with an error) |
| `--token <id>` | Filter by router token ID, comma-separated for several |
| `--experiment <id>` | Filter by experiment ID (`routerly experiments list`): the calls made with its token (also older calls that carry only the token), comma-separated for several |
| `--json` | The response of [`GET /api/usage/quota-consumption`](../api/management.md#quota-consumption) |

Columns: hour (UTC), router, token, calls, input tokens, cache read, cache write, output tokens, followed by a total. The two cache columns are part of the input. A removed router or token is marked `(deleted)`. A window with only calls of deleted models or connections says that the consumption is unknown. The series over time of the response is shown by `--json`. A row whose calls report no token counts shows `n/a`, and a note says how many calls the sums leave out or could not be classified. **Alerts (current hour)** lists every router that has an alert: threshold, consumption and state. Routers are shown by id to a role without `router:read`. Requires `report:read`.

```bash
routerly usage quota-consumption
routerly report quota-consumption --period weekly --router my-api --json
```

### `routerly report calls`

Recent request log. A `Total:` line under the table gives the cost of all the calls that match the filters, not only the ones listed.

```
routerly report calls [options]
```

| Option | Description |
|--------|-------------|
| `--limit <n>` | Number of records to return (default: 20) |
| `--router <name\|id>` | Filter to one router (name or ID; an unknown router exits with an error) |
| `--type <type>` | Filter by request type: `chat`, `completion`, `embedding`, `rerank`, `image`, `audio` |
| `--auxiliary <value>` | [Accessory requests](../concepts/routing.md#accessory-requests): `all`, `only`, `exclude` (work only), `classifier`, `title`, `summary`, `other`; an unknown value exits with an error |
| `--caller <caller>` | Filter by who made the call: `routing`, `completion`, `guardrail`, `judge`, `compaction` |
| `--token <id>` | Filter by router token ID, comma-separated for several |
| `--experiment <id>` | Filter by experiment ID (`routerly experiments list`): the calls made with its token (also older calls that carry only the token), comma-separated for several |
| `--status <list>` | Only failed calls with these HTTP statuses, comma-separated (`429,503`); `unknown` selects failed calls with no recorded status. An invalid value exits with the service's error |
| `--from <iso>` | Only calls from this instant, ISO 8601 (`2026-12-01T10:00:00Z`); a date-time without a zone is UTC, a bare date starts that day |
| `--to <iso>` | Only calls up to this instant, ISO 8601; a bare date ends that day |
| `--json` | Print the records as JSON, including `callConfig` and `errorStatus` |

A call made with an experiment token has a dimmed `experiment <name>, variant <variant>` line under its router, as the dashboard's Experiment badge: the variant's own name, else its router's; `not recorded` when the call carries no variant (older calls left with only the experiment's token, recognised by that token as `--experiment` does); an experiment or variant that no longer exists shows its id and `(deleted)`. Without `experiments:read` the ids are shown, and a call known only by its token cannot be recognised. `GET /api/experiments` is read only when a call of the page carries an experiment or a token (or `--experiment` is set), `GET /api/routers` only when a variant has no name of its own.

The **HTTP** column shows the HTTP status of a failed call (the provider's, or the one Routerly answered when it refused itself), `n/a` when the call failed without a recorded status (records written before 0.6.2 included) and `-` on a success. `routerly report call <id>` prints the same status on its last line. Needs `report:read`.

**Cache read** and **Cache write** are the parts of **In tokens** the provider read from and wrote to its prompt cache, priced at the model's cache read and cache write prices: they explain why a call with a cache hit costs less than its input tokens suggest. A reported zero reads `0`; `n/a` when the provider did not report them. `--json` also carries `uncachedInputTokens` and `taskId` (the same on every round of a tool loop).

The table has a **Type** column showing what each call asked for and a **Caller** column showing who made it: `completion` for what a client asked for, `routing` for the router's own decision calls (with what it decided for when the record says it: `routing (llm)`, `routing (call-config)`, `routing (decision)`, `routing (semantic-intent)`, `routing (ranking)`), `guardrail` for security-rule calls, `judge` for experiment judges. Records written before 0.4.0 carry neither field and are shown as `Chat` / `completion`, which is what the gateway tracked at the time.

A call of an accessory request carries its kind in the Type column (`Chat [Classifier]`). `report timeline` marks the request the same way, and `report usage` adds a line counting the accessory records of the period (`Accessory — Classifier: 4  |  Title: 2`), counted before `--auxiliary` is applied.

The **Token** column shows the head of the router token the call came in on, the one identifier that separates two clients of the same router. It reads `-` on records written before 0.4.0 and on calls the gateway made on its own behalf. Pass the full token ID to `--token` to keep only that client's traffic.

When a passthrough exception rule picked the model, the **Model** cell reads `<model id> (exception)`.

On a call that moved its conversation to another model while the context was cached ([model changes](../concepts/routing.md#model-changes-and-the-prompt-cache-rout-1108)), the **Model** cell also carries `model change from <model id>`, the tokens written again with their cost (`rewritten: 11,700 tok · cost: $0.035100`, `n/a` when unknown) and the reason; when the [cache affinity](../concepts/routing.md) hold had been released before the call, the cell also carries `hold released: <reason>` (`limit reached`, `privacy`, `provider cooling down or failing`, `excluded by policy`, `model no longer available`, `client asked for another model`, `demoted by policies`, `held model failed`; `n/a` for a reason not yet known); `--json` carries it as `cacheSwitch`.

The **Call config** column shows the [call configuration](../concepts/call-configuration.md) the call was served with (`low: effort=low max-output-tokens=300`), or `-` when none applied. Compare it across calls to the same model to explain cost differences; `--json` carries the full `callConfig` (`tier`, `source`, `applied`, `skipped`).

```
routerly report calls --type embedding --limit 10
routerly report calls --caller routing --limit 10
routerly report calls --token 3f2b1c4d-9a8b-4c7d-8e6f-1a2b3c4d5e6f
```

Requests still being served are listed first with the status `pending`. The row shows the token, the model being tried, the models lined up after it (`then: …`) and whether the compactor summary came from the cache (`summary: cached`). Tokens and cost show `-` until the call ends. `--type` and `--caller` hide pending rows, because those values are not known yet. `--json` prints only the finished records. The pending entries are in `inFlight` of `GET /api/usage`.

An unknown `--type` or `--caller` value exits 1 with the list of accepted values, rather than returning an empty report.

`report timeline <id>` shows in the TTFT column `120ms (answer 980ms)` when the first answer token came later than the first token.

A call that went out without the security checks reading all of it says `forwarded unread (<reason>)` in the Outcome column of `report calls` and `report timeline`, in the Detail column of `report timeline <id>` and as `Security checks: forwarded unread (<reason>)` in `report call`. `--json` returns `forwardedUnread` as the service does. The reasons are listed in [Security](../concepts/security.md#forwarding-what-cannot-be-read).

### `routerly report savings`

What the routing, the prompt cache and the optimizers saved over a period.

```
routerly report savings [options]
```

| Option | Description |
|--------|-------------|
| `--period <period>` | `daily`, `weekly`, `monthly`, `all` (default: `monthly`) |
| `--router <name\|id>` | Filter by router name or ID |
| `--type <type>` | Filter by request type: `chat`, `completion`, `embedding`, `rerank`, `image`, `audio` |
| `--auxiliary <value>` | [Accessory requests](../concepts/routing.md#accessory-requests): `all`, `only`, `exclude` (work only), `classifier`, `title`, `summary`, `other`; an unknown value exits with an error |
| `--trend` | Add a per-bucket breakdown: one row per hour with `--period daily`, one per day otherwise |
| `--json` | Output the raw savings block |

The command reads `GET /api/usage?savings=1` (see [API: Usage](../api/management.md#usage)) and needs the same `report:read` permission as the rest of `report`. With `--router`, the counterfactual is computed against that router's **enabled target models**, so the flag narrows both the traffic and the models it is compared against. Without it, the comparison covers the paid models **in play** in the period: the enabled target models of the routers that produced traffic, plus the models that actually served a client call. Embedding models are never baselines, since they cannot answer a completion call.

```
routerly report savings --router my-api --period weekly
```

```
Savings report — WEEKLY

Compared calls: 187
Actual cost:    $0.114500
Tokens:         1,204,880 in / 96,410 out
Prompt cache:   402,110 tokens served from cache, $0.030800 saved

If everything had gone to one model
┌─────────────────┬────────────┬────────────┬─────────┬────────────┬────────────┬──────────────┐
│ Model           │ Would cost │ Saved      │ Saved % │ Would take │ Time saved │ Tokens saved │
├─────────────────┼────────────┼────────────┼─────────┼────────────┼────────────┼──────────────┤
│ gpt-4o          │ $0.412900  │ $0.298400  │ 72.3%   │ 18,420 ms  │ 6,180 ms   │ 0            │
├─────────────────┼────────────┼────────────┼─────────┼────────────┼────────────┼──────────────┤
│ claude-sonnet-4 │ $0.238100  │ $0.123600  │ 51.9%   │ no sample  │ -          │ 195,193      │
├─────────────────┼────────────┼────────────┼─────────┼────────────┼────────────┼──────────────┤
│ qwen3:4b        │ $0.061200  │ -$0.053300 │ -46.6%  │ 31,900 ms  │ -19,300 ms │ 130,129      │
└─────────────────┴────────────┴────────────┴─────────┴────────────┴────────────┴──────────────┘
Cost saved:   $0.298400 (vs always openai/gpt-4o)
              -$0.053300 (vs always ollama/qwen3:4b)
Time saved:   6,180 ms (vs always openai/gpt-4o)
Tokens saved: 148,665 cut by optimizers, measured
              0 vs always openai/gpt-4o, estimated

What the optimizers removed
┌───────────────┬────────────────────────────────┬───────────────┬──────────────┬────────────┬─────────────┐
│ ID            │ Name                           │ Calls changed │ Tokens saved │ Cost saved │ Rolled back │
├───────────────┼────────────────────────────────┼───────────────┼──────────────┼────────────┼─────────────┤
│ session-dedup │ Session dedup                  │ 91            │ 18,442       │ $0.014120  │ 0           │
├───────────────┼────────────────────────────────┼───────────────┼──────────────┼────────────┼─────────────┤
│ ccr           │ Conversation context reduction │ 74            │ 126,905      │ $0.097180  │ 0           │
├───────────────┼────────────────────────────────┼───────────────┼──────────────┼────────────┼─────────────┤
│ caveman       │ Caveman                        │ 12            │ 3,318        │ $0.002540  │ 5           │
└───────────────┴────────────────────────────────┴───────────────┴──────────────┴────────────┴─────────────┘

What the compactor did
Calls compacted: 37
Tokens saved:    412,880 (estimated, before/after compaction)
Summary cost:    $0.000000
Cache rewrites:  3 (compactions that dropped a provider's cached prefix)

Costs are the observed tokens repriced, times are estimated from each model's own throughput in the period.
```

Reading the two tables:

- **If everything had gone to one model** is a counterfactual, one row per enabled target model. `Saved` is positive when the routing came out cheaper than sending everything to that model and negative (red) when it did not, which is the expected shape for a cheap local model. `Would take` reads `no sample` when that model produced no output tokens in the period, so there is no throughput to estimate from, and `Time saved` then shows `-`. `Tokens saved` is an estimate from the ratio between tokenizer families, not a re-tokenization: Routerly does not retain prompts.
- The lines under the table are the **summary**, the same figures the dashboard [Overview](../dashboard/overview.md#the-saving-cards) shows as cards. Each one is anchored on the costliest paid baseline, the worst case routing avoided, and names it. The second cost line repeats the comparison against the cheapest paid baseline, which is usually negative: sending everything to the cheapest model always costs less than routing, and costs quality. Free models are left out entirely: a saving measured against a local model that costs nothing says nothing about what routing avoided paying. Token savings are kept apart on purpose, what the optimizers really removed against what a different tokenizer would have counted.
- **What the compactor did** is printed only when the [compactor](../concepts/compactor.md) compacted at least one call or paid for a summary in the period. `Calls compacted` counts compared calls whose outcome is `compacted` or `target-missed`, `Tokens saved` is the compactor's own before/after estimate (kept apart from the optimizers' measured figure above), `Summary cost` is what the summary model calls cost, and `Cache rewrites` counts the compactions that rewrote the conversation sent to a provider with [prompt cache](../concepts/compactor.md#prompt-cache). `--json` carries the same numbers as `compactor: { calls, tokensSaved, summaryCostUsd, cacheRewrites }`, next to `optimizers`.
- **What the optimizers removed** is measured on the calls as they were served, not repriced. It is printed only when at least one optimizer changed a call in the period, and stays empty for records written before 0.4.0, which carry no per-optimizer numbers. A non-zero `Rolled back` count is highlighted: those results were rejected by the safety gate, which means that optimizer's threshold is too aggressive for this traffic. Tune it with [`routerly optimizers config`](#routerly-optimizers-config).

When nothing in the window can be compared, the command prints `No comparable calls for period: <period>` instead of a table of zeros. When the traffic belongs to routers with no enabled target model, the headline still prints and the counterfactual is replaced by `No target model to compare against.`

### Breaking the saving down over time

`--trend` adds a table under the two above, showing how the gap between the routed traffic and the counterfactual moved over the period. It reads `GET /api/usage?series=1` (see [API: Savings series](../api/management.md#savings-series)).

```
routerly report savings --period weekly --trend
```

```
Per day, against openai/gpt-4o
┌────────────┬───────┬───────────┬────────────┬───────────┬─────────────────┬────────┬────────────┐
│ Bucket     │ Calls │ Cost      │ Would cost │ Saved     │ Tokens in/out   │ Avg ms │ Would take │
├────────────┼───────┼───────────┼────────────┼───────────┼─────────────────┼────────┼────────────┤
│ 2026-07-27 │ 42    │ $0.024100 │ $0.092400  │ $0.068300 │ 260,410 / 21,880│ 1,204  │ 1,602      │
├────────────┼───────┼───────────┼────────────┼───────────┼─────────────────┼────────┼────────────┤
│ 2026-07-28 │ 61    │ $0.038200 │ $0.141900  │ $0.103700 │ 402,110 / 33,240│ 1,318  │ 1,744      │
└────────────┴───────┴───────────┴────────────┴───────────┴─────────────────┴────────┴────────────┘
```

The counterfactual columns are priced against the costliest target model in the window, the worst case the routing avoided, which is the same figure the dashboard [Overview](../dashboard/overview.md#what-routing-saved) shows. `Avg ms` and `Would take` are per call, not totals. Buckets with no comparable call are left out rather than printed as zeros, and only the most recent 60 buckets are shown.

`--json` prints the savings block on its own (`null` when the period is empty), which is the shape documented under [API: Usage](../api/management.md#usage):

```bash
routerly report savings --json | jq '.optimizers[] | select(.rolledBack > 0)'
```

With `--trend`, the series is added next to the savings fields rather than replacing them, so a script reading the block keeps working:

```bash
routerly report savings --json --trend | jq '.series.points[] | {bucket, saved: (.baselineCost - .cost)}'
```

### `routerly report trace-content`

Show the captured prompt and response text of a request, phase by phase, marking what each step changed. A step published by an orchestrator's candidate is headed with `router: <name>` (ROUT-945). Answers are printed as one object under `body`, streamed ones recomposed from their chunks; a step of a stream that was cut is flagged `(stream interrupted: partial answer)`. Each streamed step then says how many chunks the trace kept (`2 of 1500 stream chunks kept` when it had more than 1000); `--chunks` lists them, one per line with position, arrival time after the request started and the payload as received. Chunk timings are left out when comparing steps, and `--json` returns them under `content.chunks`. Needs `trace:read` and capture switched on for the router (`routerly router edit <router> --trace-content`; routing profiles: `routerly profiles update <id> --trace-content`; both need `trace:capture`).

```
routerly report trace-content <id> [--json]
```

### `routerly report promotion-guard`

Show which models one call left out because they cost more than the model it asked for ([No promotion beyond the requested model](../concepts/routing.md#no-promotion-beyond-the-requested-model)): the requested model, the price ceiling, each model left out with its price and the ones kept because their price is unknown. Under an orchestrator, one block per candidate router. `--json` prints the `router:promotion-guard` entries (an empty list when the call has none). Needs `report:read`.

```
routerly report promotion-guard <id> [--json]
```

### `routerly report trace-content-delete`

Delete captured text from stored traces on demand (needs `trace:capture`). `--router <name|id>` and `--trace <id>` narrow it. Retention: `routerly service configure --trace-content-retention-hours <n>` (default 24, 0 = never stored; lowering it deletes older text within a minute; needs `settings:write` and `trace:capture`).

### `routerly report timeline`

Shows each client request as one ordered sequence of events: routing, guardrail and judge calls, upstream attempts, MCP tool calls and non-model proxy routes.

```
routerly report timeline [id] [options]
```

| Option | Description |
|--------|-------------|
| `--period <p>` | `daily`, `weekly`, `monthly` (default) or `all` |
| `--router <name\|id>` | Filter by router |
| `--session-id <id>` / `--end-user <id>` / `--token <id>` | Filter by session, end user or router token |
| `--experiment <id>` | Only requests made with the token of these experiments, comma-separated for several |
| `--model <id>` / `--type <type>` / `--tag <key=value>` | Only requests that used this model (comma-separated for several), asked for this request type, or carry this tag |
| `--auxiliary <value>` | [Accessory requests](../concepts/routing.md#accessory-requests): `all`, `only`, `exclude` (work only), `classifier`, `title`, `summary`, `other`; an unknown value exits with an error |
| `--kind <kind>` | Only requests holding this event kind: `attempt`, `routing`, `guardrail`, `judge`, `compaction`, `mcp`, `proxy` |
| `--outcome <o>` | `success`, `error`, `blocked`, `timeout` or `budget_exceeded` |
| `--limit <n>` | Requests to show (default 20, max 200) |
| `--json` | Output the API response |

Requests still being served come first, with the outcome column reading `in progress (<step>)`. The footer line gives the totals for every matching request (MCP tool calls and proxy routes are counted as events, not as requests, and the footer says how many it left out); its cost follows `report usage` (successful calls only) and reads `n/a` when no call has a known price. A request made only of MCP or proxy activity shows `-` as its cost. A request whose client dropped a stream before the end shows `client disconnected` next to its outcome (the provider call completed and is billed, so outcome and cost are unchanged). A request answered by a [quota model](../concepts/routing.md#quota-models-last-quotalastresort) after a fallback reads `(quota fallback)` in the Attempts column instead of `(fallback)`. With an `id` (first column of the list) the command prints a recap of the request (`Calls:` with how many succeeded, failed and were blocked, `Models:` in the order they were called, `Tokens:` input, cached and output over every model call, and next to the cost `(+N n/a)` for the successful calls with no known cost), then that request's events in order (a routing call says in the Detail column what it decided for, `purpose llm`, `purpose call-config`, `reserve N` when a reserve model made it, and the state of the [routing memory](../concepts/routing.md#llm) when the `llm` policy had it on: `memory turn 3 (2 logged, continued)`, where `logged` is the register entries sent with the call and the state is `new`, `continued` or `compacted`; `memory no identity` when the conversation had nothing to remember it by; nothing when memory was off) and, below them, one `Quota model chosen` line when the router [picked a quota model](../concepts/routing.md#quota-models-last-quotalastresort) (the model, the quota and why), one `Fallback:` line for each decision of the [fallback strategy](../concepts/routing.md#fallback-strategies) (the model that failed, why, what happened next, `fallback onto a quota model` when that is where it went) one `Thinking off` line for each time the [reasoning mode was turned off](../reference/provider-compatibility.md#3-reasoning--thinking), one `Effort adjusted` line for each time the effort of a call with tools was [changed or retried](../reference/provider-compatibility.md#openai), one `Cache rewrite` line for each time the compactor rewrote the part a provider with [prompt cache](../concepts/optimizers.md#prompt-cache) had already received (the model and the tokens before and after) and one `Optimizer <id> skipped to keep the prompt cache` line for each step held back to protect it; under an Orchestrator each line starts with the candidate Router's name. An unknown `--kind` exits 1 with the accepted values. Needs `report:read`; see [API: Timeline](../api/management.md#timeline).

```bash
routerly report timeline --kind attempt --outcome error
routerly report timeline --kind mcp --router my-api --json
routerly report timeline 3f2b1c4d-9a8b-4c7d-8e6f-1a2b3c4d5e6f
```

---

## `routerly service`

### `routerly service status`

```
routerly service status [--json]
```

Shows the service configuration (not the same command as `routerly status`): version, uptime, port, host, dashboard, log level, the usage retention and how long captured text is kept, the default language, the number of models and routers, and one `Listening at:` line per address the service is reachable at (every IPv4 interface when bound to `0.0.0.0`, the single bind address otherwise). It also shows what the history weighs and how the retention sweep went (read from [`GET /api/usage/storage`](../api/management.md#usage-storage), needs `settings:read`):

```
  Usage retention: 30d, 500MB
  Trace text kept: 24h
  Usage history:  12.4 MB, 18,203 records, oldest 2026-11-07 10:00 UTC
  Activity log:   220.1 KB, 1,040 records, oldest 2026-11-07 10:02 UTC
  Retention sweep: last success 2026-12-07 11:42 UTC, removed 120 usage, 4 activity, 30 trace texts
```

The sweep line is `not run since the service started`, `running (started ...)`, or the last success with the records removed by that round. When the last round failed it shows `last error <time>: <file>: <message>` in red (no absolute paths), what that round still removed and the last success. An empty file reads `empty`. Without permission, or on a service that does not have the route, the line reads `Storage: not available`.

`--json` prints `{ server, version, uptimeSeconds, port, host, dashboardEnabled, logLevel, usageRetention, traceContentRetentionHours, defaultLanguage, models, routers, listeningAddresses, storage }`, where `storage` is the answer of the route (`usage`, `activity`, `retention`, `sweep`) or `null` when it is not available.

### `routerly service health`

```
routerly service health [--json]
```

Prints the provider health table: status, error rate, the tool error rate (requests that carried tools, five minutes; `no data` when there were none), p95 latency, requests in the last hour and the last success. `--json` returns the same fields as `GET /api/health/providers`, with `toolRequests` set to `null` when the model had no request with tools. Needs `report:read`.

### `routerly service configure`

```
routerly service configure [options]
```

| Option | Description |
|--------|-------------|
| `--port <n>` | Service port (1-65535; applies after a service restart) |
| `--host <host>` | Bind address (applies after a service restart) |
| `--dashboard <bool>` | Enable/disable web dashboard |
| `--log-level <level>` | `trace` / `debug` / `info` / `warn` / `error` |
| `--metrics <bool>` | Enable/disable the Prometheus `/metrics` endpoint |
| `--metrics-token <token>` | Bearer token protecting `/metrics` (empty string removes it) |
| `--public-url <url>` | External URL of the service |
| `--require-mfa <bool>` | Require two-factor authentication for all users |. Only `true` or `false` accepted (exit 1 otherwise); same for `--dashboard` and `--metrics`

A stricter retention (`--usage-retention-days`, `--usage-retention-max-mb`, `--trace-content-retention-hours`) deletes records within a minute and the undo does not bring them back, so the service asks for confirmation (`422 data_loss_unconfirmed`). In a terminal `service configure` prints the message and asks `Delete the records beyond the new limit?` (default no; answering no changes nothing); without a terminal it exits 1 with `Pass --yes to confirm. Nothing was changed.`. `--yes` sends the confirmation straight away. Widening or removing a limit never asks.

| Option | Description |
|--------|-------------|
| `--yes` | Confirm a stricter retention that deletes records, without asking |

`routerly service metrics [--raw] [--token <token>]` reads `/metrics`; when it is protected by a token, pass `--token` or set `ROUTERLY_METRICS_TOKEN` (default: the account token).

Per-request timeouts are configured per router with `routerly router edit --timeout <ms>`, not service-wide.

---

## `routerly update`

Manage Routerly version channels and trigger in-app updates.

### `routerly update check`

Check whether a newer version is available on the current channel.

```
routerly update check [--json]
```

| Option | Description |
|--------|-------------|
| `--json` | Print output as JSON for scripting |

Prints the current version, the latest version available on the active channel, and when the last check was performed. Exit code `0` when the check completes. When update checking is disabled on the instance or the check fails (network error, rate limit), the reason is printed to stderr and the exit code is `1`; with `--json` the full JSON is printed and the exit code is also `1` for `disabled` or `error` (the `status` field tells which). A missing channel pointer (`channel_not_found`), the GitHub request limit (`rate_limited`) and an unreachable GitHub (`network`) each get a single clear message, and `--json` carries the same `errorCode`. When the configured channel is not a release channel (for example `custom` from a local build) the status is `no_channel`: nothing is checked, the exit code is `0`, and the message asks you to pick a channel with `routerly update channel <name>`.

```bash
routerly update check
#   Routerly v0.2.0 is up to date.
#   Channel: current   Checked: 6/9/2026, 10:00:00 AM

routerly update check --json
```

### `routerly update channel [name]`

Show or change the update channel.

```
routerly update channel [name]
```

With no argument, prints the current channel and, for every channel, the version it points to. With an argument, updates the channel immediately - the running service is notified without a restart.

Valid values:

| Value | Description |
|-------|-------------|
| `latest` | Newest production-ready release |
| `current` | Newest production-ready release (same as `latest`) |
| `next` | Validated pre-release line, promoted from `develop` |
| `stable` | Release explicitly promoted to stable; moves only on promotion, so it can lag behind `current` |
| `develop` | Bleeding-edge, unreviewed release line |
| `vX.Y.Z` | Pin to a specific version tag (e.g. `v0.2.0`) |

:::warning Breaking change
`develop` is not an alias for `next`: it is its own channel, the bleeding-edge line. An instance that had `develop` persisted under the old meaning now tracks the bleeding-edge line instead of `next`. See [Update channel](../dashboard/settings.md#update-channel).
:::

```bash
routerly update channel           # show current channel
routerly update channel latest    # switch to latest
routerly update channel current   # switch to current
routerly update channel next      # switch to the validated pre-release line
routerly update channel stable    # switch to the promoted stable release
routerly update channel develop   # switch to the bleeding-edge line
routerly update channel v0.2.0    # pin to a specific version
```

Changing the channel to a version tag sets the channel to `custom` internally and disables automatic update notifications for that version.

### `routerly update run`

Trigger an in-app update to the newest version on the current channel.

```
routerly update run [--yes]
```

| Option | Description |
|--------|-------------|
| `--yes` | Skip the interactive confirmation prompt |

The service downloads and installs the update in the background, then restarts automatically. The CLI polls `/health` for up to 60 seconds and prints a confirmation when the service comes back online.

```bash
routerly update run          # interactive confirmation
routerly update run --yes    # non-interactive (for scripts)
```

:::note Requirements
Admin role required. Not available inside Docker containers - pull the new image and recreate the container instead. Not available on Windows - run the installer script manually.
:::

---

## `routerly notification`

Manage the in-app notification inbox and delivery channels.

This includes `system.update_available`, raised when the update checker finds a release newer than the one running on the configured channel. No CLI code is specific to this event: `routerly notification list` and `routerly notification show` render any event through the shared catalog, so it already appears with its readable title, "A newer release is available", the moment the check raises it.

### `routerly notification list`

```
routerly notification list [--json] [--severity <level>] [--category <name>]
                           [--event <slug>] [--unread] [--from <date>] [--to <date>]
```

List the 50 most recent inbox notifications. Results are newest-first. Each row shows the severity, the category, the human title with the event name underneath, and the cause built from the event details.

| Option | Description |
|--------|-------------|
| `--json` | Output raw JSON array |
| `--severity <level>` | Only items of this severity: `info`, `warning`, `critical` |
| `--category <name>` | Only items of this category: `routing`, `provider`, `budget`, `config`, `security`, `system` |
| `--event <slug>` | Only items whose event name contains this text |
| `--unread` | Only unread items |
| `--from <date>` | Only items on or after this date (YYYY-MM-DD or ISO 8601) |
| `--to <date>` | Only items on or before this date (YYYY-MM-DD or ISO 8601) |

```bash
routerly notification list
routerly notification list --category provider --severity critical
routerly notification list --event budget --unread
routerly notification list --from 2026-06-01 --to 2026-06-30
routerly notification list --json
```

An unknown `--category` is rejected before any request is sent, with the valid values listed on stderr and exit code 1.

### `routerly notification show <id>`

```
routerly notification show <id> [--json]
```

Show a single notification: title, event name, category, severity, read status, timestamp, the cause, the trace id when the item belongs to a correlated incident, and the full `details` object. Secrets are masked.

When several events share the same trace, the command also prints **Events in this incident** listing the whole sequence in the order it happened.

```bash
routerly notification show 8f3c…
routerly notification show 8f3c… --json
```

### `routerly notification read [id]`

```
routerly notification read [id]
```

Mark a notification as read. Omit `<id>` to mark all as read.

```bash
routerly notification read 8f3c…
routerly notification read  # mark all as read
```

### `routerly notification unread [id]`

```
routerly notification unread [id]
```

Mark a notification as unread (inverse of `read`). Omit `<id>` to mark all as unread.

```bash
routerly notification unread 8f3c…
routerly notification unread  # mark all as unread
```

### `routerly notification archive [ids...]`

```
routerly notification archive [<id> ...] [--all] [--json]
```

Archive one or more notifications from your inbox. Archiving is per-user only; other users' copies remain. `routerly notification delete` is kept as an alias of this command.

| Option | Description |
|--------|-------------|
| `<id> ...` | One or more notification IDs to archive |
| `--all` | Archive all notifications in your inbox |
| `--json` | Output the archived count as JSON |

```bash
routerly notification archive 8f3c…
routerly notification archive 8f3c… 1a2b… 3c4d…
routerly notification archive --all
routerly notification archive --all --json
```

### `routerly notification channel list`

```
routerly notification channel list [--json]
```

List all configured notification channels. The table columns are: **Name**, **Type**, **Config**, **Events** (patterns routed to this channel, `*` = all), and **Targets** (who receives - `everyone` when unset).

```bash
routerly notification channel list
routerly notification channel list --json
```

### `routerly notification channel show <id>`

```
routerly notification channel show <id> [--json]
```

Show a single channel with all configuration fields (secrets are masked and shown as `*** (configured)`).

```bash
routerly notification channel show abc-uuid
routerly notification channel show abc-uuid --json
```

### `routerly notification channel add`

```
routerly notification channel add --type <type> --name <name> [options]
```

Add a notification channel.

| Flag | Required | Description |
|------|----------|-------------|
| `--type <type>` | yes | `dashboard`, `smtp`, `ses`, `sendgrid`, `azure`, `google`, `webhook`, `slack`, `teams`, `pagerduty`, `discord` |
| `--name <name>` | yes | Friendly label shown in the UI |
| `--events <patterns>` | no | Comma-separated event patterns this channel receives (e.g. `budget.*,model.added`). Omit for all events on `dashboard` channels; external channels without events are silent. |
| `--target-roles <roles>` | no | Comma-separated role IDs to target. Omit for everyone. |
| `--target-permissions <perms>` | no | Comma-separated permission names to target. |
| `--target-users <users>` | no | Comma-separated user IDs to target. |
| `--json` | no | Print the created channel as JSON. |

**Provider-specific flags:**
| Provider | Flags |
|----------|-------|
| `slack` | `--bot-token` (xoxb-…), `--channel-id` |
| `teams` / `discord` | `--webhook-url` |
| `pagerduty` | `--integration-key` |
| `dashboard` | (no additional flags) |
| `smtp` | `--host`, `--port`, `--from-address`, `--from-name`, `--username`, `--password` |
| `ses` | `--region`, `--access-key-id`, `--secret-access-key` |
| `sendgrid` | `--api-key` |
| `azure` | `--connection-string` |
| `google` | `--client-id`, `--client-secret`, `--refresh-token` |
| `webhook` | `--url`, `--method` (POST or GET), `--secret` |

```bash
# In-app inbox channel: budget events to admin role only
routerly notification channel add \
  --type dashboard --name "Budget Alerts" \
  --events "budget.*" \
  --target-roles "admin"

# Slack channel for all events, everyone
routerly notification channel add \
  --type slack --name "ops-alerts" \
  --bot-token xoxb-... --channel-id C1234567890

# Webhook channel with HMAC-SHA256 signature (X-Routerly-Signature)
routerly notification channel add \
  --type webhook --name "hook" \
  --url https://hooks.example.com/routerly --method POST --secret s3cret

# SMTP channel for provider errors to operators
routerly notification channel add \
  --type smtp --name "Email Alerts" \
  --host smtp.example.com --port 587 \
  --from-address "alerts@example.com" \
  --username "user@example.com" \
  --password "secret" \
  --events "provider.error,provider.degraded" \
  --target-roles "operator"
```

### `routerly notification channel show <id>`

```
routerly notification channel show <id> [--json]
```

Display channel details. Secrets are masked as `*** (configured)` or `(not set)`.

### `routerly notification channel edit <id>`

```
routerly notification channel edit <id> [options]
```

Edit a channel's configuration. Only provided options are updated; omitted options are left unchanged. Secret fields are only updated when explicitly provided and non-empty.

| Flag | Description |
|------|-------------|
| `--name <name>` | New friendly name |
| `--events <patterns>` | Comma-separated event patterns (empty string to clear all) |
| `--target-roles <roles>` | Comma-separated role IDs |
| `--target-permissions <perms>` | Comma-separated permission names |
| `--target-users <users>` | Comma-separated user IDs |
| `--host <host>` | SMTP host |
| `--port <port>` | SMTP port |
| `--from-address <addr>` | From email address |
| `--from-name <name>` | From display name |
| `--username <user>` | SMTP username |
| `--password <pass>` | SMTP password (secret) |
| `--region <region>` | AWS region (SES) |
| `--access-key-id <id>` | AWS access key ID (SES) |
| `--secret-access-key <key>` | AWS secret key (SES, secret) |
| `--api-key <key>` | SendGrid API key (secret) |
| `--connection-string <str>` | Azure connection string (secret) |
| `--client-id <id>` | Google client ID |
| `--client-secret <secret>` | Google client secret (secret) |
| `--refresh-token <token>` | Google refresh token (secret) |
| `--url <url>` | Webhook URL |
| `--method <method>` | HTTP method (POST or GET) |
| `--secret <secret>` | HMAC signing secret (secret) |
| `--clear-secret` | Remove the webhook signing secret (deliveries are no longer signed) |
| `--clear-password` | Remove the SMTP password |
| `--clear-secret-access-key` | Remove the AWS secret access key (SES) |
| `--bot-token <token>` | Slack bot token (secret) |
| `--channel-id <id>` | Slack channel ID |
| `--webhook-url <url>` | Webhook URL (Teams/Discord, secret) |
| `--integration-key <key>` | PagerDuty integration key (secret) |

```bash
routerly notification channel edit abc-uuid --name "Updated Name"
routerly notification channel edit abc-uuid --events "budget.*" --target-roles "admin,operator"
routerly notification channel edit abc-uuid --password "new_secret"
```

### `routerly notification channel delete <id>`

```
routerly notification channel delete <id>
```

Delete a channel by ID. Use `channel list --json` to find IDs.

```bash
routerly notification channel delete abc-uuid
```

### `routerly notification channel test <id>`

```
routerly notification channel test <id> [--to <email>]
```

Send a test notification through the channel.

| Option | Description |
|--------|-------------|
| `--to <email>` | Override recipient for email-provider channels (defaults to your account email) |

```bash
routerly notification channel test abc-uuid
routerly notification channel test abc-uuid --to test@example.com
```

### `routerly notification rules`

Manage notification routing rules. Routing rules map event patterns to one or more channels; matching events are dispatched to those channels.

#### `routerly notification rules list`

```
routerly notification rules list [--json]
```

List all configured routing rules.

```bash
routerly notification rules list
routerly notification rules list --json
```

Output example:
```
#   Events                        Channels
1   provider.error, provider.degraded   webhook-ops
2   budget.*                      smtp-admin
```

#### `routerly notification rules add`

```
routerly notification rules add --events <patterns> --channels <ids> [--json]
```

Add a new routing rule.

| Option | Description |
|--------|-------------|
| `--events <patterns>` | Comma-separated event patterns (e.g. `budget.*,provider.error`). Supports exact names, wildcards, and prefix globs |
| `--channels <ids>` | Comma-separated channel IDs to route matching events to |
| `--json` | Output all rules as JSON after adding |

```bash
routerly notification rules add --events "provider.error,provider.degraded" --channels "webhook-ops"
routerly notification rules add --events "budget.*" --channels "smtp-admin,slack-ops"
```

#### `routerly notification rules delete`

```
routerly notification rules delete <index>
```

Delete a routing rule by its 1-based index (as shown in `list`).

```bash
routerly notification rules delete 1
```

### `routerly notification cooldowns`

Manage notification cooldown intervals. Cooldowns suppress repeated dispatches of the same event type within a time window. Suppressed events are still recorded in the inbox and logs; they are simply not sent to external channels.

#### `routerly notification cooldowns list`

```
routerly notification cooldowns list [--json]
```

List all configured cooldowns.

```bash
routerly notification cooldowns list
routerly notification cooldowns list --json
```

Output example:
```
Event                Duration
provider.degraded    15m
budget.threshold     1h
```

#### `routerly notification cooldowns set`

```
routerly notification cooldowns set <event> <duration>
```

Set a cooldown for an event. Duration format: `15m`, `1h`, `30s`, `2d` (supports `s` / `m` / `h` / `d` suffixes).

```bash
routerly notification cooldowns set provider.degraded 15m
routerly notification cooldowns set budget.threshold 1h
routerly notification cooldowns set provider.error 30m
```

#### `routerly notification cooldowns delete`

```
routerly notification cooldowns delete <event>
```

Delete the cooldown for an event.

```bash
routerly notification cooldowns delete provider.degraded
```

---

## `routerly export`

```
routerly export [--sections <names>] [--with-tokens] [--with-credentials] [-o <file>]
```

Export the [configuration](../concepts/config-transfer.md). Without options the file holds no secrets and goes to
standard output.

| Option | Description |
|--------|-------------|
| `--sections <names>` | Comma-separated: `connections`, `models`, `spendGroups`, `profiles`, `routers`, `experiments`. Default: all |
| `--with-tokens` | Include router and experiment tokens, encrypted with a passphrase |
| `--with-credentials` | Include provider credentials, encrypted with a passphrase |
| `-o, --output <file>` | Write to a file readable only by you (mode `0600`); an existing file is replaced, also when reached through a link; a pipe or a device (`/dev/stdout`) is written into and keeps its own permissions |

With either secret option the passphrase is asked twice on the terminal, without echo, or read from the
`ROUTERLY_CONFIG_PASSPHRASE` environment variable. It is never an argument. Needs `config:export`, the read permission
of each section, and `config:secrets` for secrets. A refusal prints the service's message and exits `1`.

```bash
routerly export -o routerly-config.json
routerly export --with-tokens --with-credentials -o full.json
```

## `routerly import`

```
routerly import <file> [--dry-run] [--on-conflict skip|replace] [--ignore-secrets] [--yes]
```

Prints one table per section with what happens to each element, then asks before writing.

| Option | Description |
|--------|-------------|
| `--dry-run` | Print the preview and write nothing |
| `--on-conflict <choice>` | Existing elements that differ: `skip` (default) leaves them, `replace` updates them |
| `--ignore-secrets` | Import a file with secrets without opening them: no tokens, connections without credentials |
| `-y, --yes` | Do not ask for confirmation (required without a terminal) |

A file with secrets asks for its passphrase (or reads `ROUTERLY_CONFIG_PASSPHRASE`). Needs `config:import` and the
[permissions of what the file holds](../concepts/config-transfer.md#permissions). Errors (`403`, `409` when the
configuration changed after the preview, `422`) print the service's message and exit `1`; a failed import also prints
what was applied, undone and left in place.

```bash
routerly import routerly-config.json --dry-run
routerly import full.json --on-conflict replace --yes
```

---

## `routerly status`

```
routerly status [--json]
```

Check whether the active Routerly service is reachable. Prints URL, version, uptime, the address the service actually listens on (it follows `ROUTERLY_PORT`, not only `settings.json`), the Public URL (only when set) and the dashboard address. Exit code `0` if the service is up, `1` otherwise.

