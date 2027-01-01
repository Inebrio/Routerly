---
sidebar_position: 12
---

# Single sign-on

Routerly signs people in with your identity provider and gives them a role and a set of routers from their groups. You can configure **several sign-in systems and keep them all active at once** (for example Microsoft Entra ID for the company, Keycloak for contractors and Google Workspace): the login page shows one button per active system, with the name you chose. Local accounts keep working unless you turn on [Only SSO](#only-sso).

## Provider types

Pick the type in **Settings › Access › Add sign-in system**; each type pre-fills its endpoints, scopes and groups claim and shows the registration steps next to the redirect URI.

| Type | What you enter | Groups the rules match |
|---|---|---|
| **Microsoft Entra ID** | Tenant ID (the GUID: `common`, `organizations`, `consumers` and domain names are refused) | Group object IDs (claim `groups`). A user in too many groups (token overage) needs an extra Graph permission, otherwise refused with `sso_groups_overage` |
| **Azure AD B2C** | Tenant name and user flow (policy) | B2C does not send groups by itself: add a custom attribute and give its claim name in the advanced settings; without it only the default role applies |
| **AWS Cognito** | Region and user pool ID | Cognito groups (claim `cognito:groups`) |
| **Google Workspace** | Allowed domains (required) | The Workspace domain (`hd`). A personal Google account, or a domain not in the list, is refused with `sso_domain_not_allowed` before any rule |
| **Keycloak** | Server URL and realm | Groups (claim `groups`; mapper *Group Membership* with *Full group path* off) |
| **Okta** | Okta domain and authorization server (default `default`) | Groups (claim `groups`, scope `groups`) |
| **GitHub** | Client ID and secret (required) | Organizations (`org`) and teams (`org/team`). Needs a verified primary email. Organizations that restrict OAuth apps are not visible |
| **OpenID Connect** | Issuer URL | Claim `groups` (configurable) |
| **LDAP** | Server URL, base DN, bind DN and password. See [LDAP and Active Directory](#ldap-and-active-directory) | `memberOf` of the user entry, or a group search; rules match the group `cn` (case does not matter) |
| **Active Directory** | Same as LDAP; the user name is `sAMAccountName` and the person is `objectGUID` | Same as LDAP |
| **OAuth 2.0** | Authorization, token and userinfo URLs; the userinfo fields for id, email, name and groups | The groups field of the userinfo answer. No ID token: the person is the userinfo id field |

A new OIDC preset is one entry in the catalogue (`packages/shared/src/types/sso.ts`) plus its translations: no migration.

## How it works

1. The user clicks **Sign in with `<name>`** (dashboard) or runs `routerly auth login --sso [--provider <id>]` (CLI, opens the browser; with several active systems it asks which one in a terminal, or needs `--provider`).
2. The provider authenticates the user (its own password, MFA, policies). Routerly uses the authorization code flow with PKCE and, for OIDC types, checks the ID token signature, issuer, audience, expiry and nonce.
3. Routerly creates the account at the first login, or updates it at every later one. The identity is the pair (sign-in system, id at the provider: `sub`, or the GitHub numeric id): the same `sub` on two systems is two accounts. The email is only a label and may change. **An email belongs to one account**: a login whose email is already used by another account (local, or from another system) is refused with `sso_failed`, so a weaker provider can never take over an existing account. An account with no email from the provider gets a service address `<id>@<system>.sso.invalid`, shown in the dashboard as "no email from the sign-in system".
4. Role and routers are set from the groups (see below) and are re-evaluated at every login. The session is the normal Routerly session (1 hour token plus refresh token), with a limit: it can be refreshed for the system's **Session duration** (default 12 hours) after the provider login, then the user signs in again at the provider (see [Session and revocation](#session-and-revocation)).

SSO accounts have no password and are not asked for Routerly 2FA (the provider does MFA), also when *Require 2FA* is on. In **Users** they carry a badge with the name of their system and are read-only; change the mapping instead.

For LDAP and Active Directory there is no redirect: see [LDAP and Active Directory](#ldap-and-active-directory).

## Set up

1. Set **Public URL** first (Settings › General, or `routerly service configure --public-url http://routerly.example.com:3000`): the redirect URI is built from it. With the default (`http://localhost:3000`) the page and `routerly sso show` warn you when you are on another machine.
2. At the provider register a client (authorization code flow, PKCE). The redirect URI is shown in Settings › Access (`<publicUrl>/api/auth/sso/callback`) with the steps for the chosen type; register exactly that. It is the same address for every system (the `state` of the login tells them apart). It is the only address the provider needs: the CLI login returns to a loopback port through Routerly, not through the provider. Use https in production.
3. Make the provider put the user's groups where the type expects them (table above).
4. Add the system in the dashboard (Settings › Access › Add sign-in system) or with the CLI, run **Test connection** (for OIDC types it reads the discovery document; for OAuth 2.0 and GitHub it only checks that the endpoints answer, it does not try a login), add the group rules and turn it on:

```bash
routerly sso types                       # types and the fields of each
routerly sso add corp-kc --type keycloak --server-url https://sso.example.com --realm corp --client-id routerly --client-secret '...'
routerly sso test corp-kc
routerly sso map add corp-kc platform-admins --role admin
routerly sso map add corp-kc team-support --role operator --router support
routerly sso enable corp-kc
routerly sso list
```

### Keycloak

Tested against Keycloak 26. In the realm (for example `routerly-test`):

1. **Clients › Create client**: client type *OpenID Connect*, client ID `routerly`. In *Capability config* turn **Client authentication** ON (confidential client) and keep **Standard flow** ON; direct access grants can be OFF. In *Advanced*, set **Proof Key for Code Exchange Code Challenge Method** to `S256`.
2. In *Login settings* set **Valid redirect URIs** to the redirect URI copied from Routerly. The client secret is on the **Credentials** tab.
3. **Groups**: create the groups you want to map (for example `rt-admins`, `rt-support`) and add users to them.
4. **Clients › routerly › Client scopes › routerly-dedicated › Add mapper › By configuration › Group Membership**: *Name* `groups`, *Token Claim Name* `groups`, **Full group path OFF** (with it ON the group arrives as `/rt-support` and will not match `rt-support`), **Add to ID token ON**.
5. In Routerly: type **Keycloak**, server URL `https://keycloak.example.com` and realm `routerly-test`, the client ID and secret, then **Test connection** (or `routerly sso test <id>`).

If a user signs in but is refused with `sso_no_group`, decode the ID token (Keycloak: *Client scopes › Evaluate › Generated ID token*) and check that `groups` is there and spelled like your rule.

### Services and redirect URI

Every service is added, tested, turned on and removed on its own. The redirect URI is the one Routerly shows (`<publicUrl>/api/auth/sso/callback`). Microsoft Entra ID, Google, Azure AD B2C and Cognito accept `http` only for `localhost`: anywhere else the Public URL must use `https`. Multi-factor authentication is handled by the provider.

For OpenID Connect types Routerly sends the client secret with `client_secret_basic`, or in the request body when the discovery document offers only `client_secret_post`. If the provider's client is set to another method, change it there.

### Microsoft Entra ID

1. In the [Entra admin center](https://entra.microsoft.com): **App registrations › New registration**, single tenant, platform **Web**, redirect URI from Routerly.
2. **Certificates & secrets**: create a client secret. **Token configuration › Add groups claim › Security groups**.
3. Fields: **Tenant ID** (GUID of the directory), client ID (application ID), client secret. Rules match the **group object IDs** (case does not matter). The person is the `oid` claim of that tenant (`tid` must equal the Tenant ID), never the email.
4. **Users in many groups** (token overage): Routerly reads the groups from Microsoft Graph (`getMemberGroups`). Add the delegated permission `GroupMember.Read.All`, grant admin consent, and set the scopes of the system to `openid email profile GroupMember.Read.All` (Advanced settings, or `--scopes`). Without it those users are refused; everyone else needs no extra permission.

```bash
routerly sso add entra --type microsoft --tenant-id <guid> --client-id <app-id> --client-secret <secret>
routerly sso map add entra <group-object-id> --role admin
```

Typical errors: `sso_groups_overage` (permission of step 4 missing), `sso_failed` "another Microsoft Entra tenant" (wrong Tenant ID). Specification: [ID token claims](https://learn.microsoft.com/entra/identity-platform/id-token-claims-reference).

### Google Workspace

1. [Google Cloud console](https://console.cloud.google.com/apis/credentials): **APIs & Services › Credentials › Create credentials › OAuth client ID**, type *Web application*, authorized redirect URI from Routerly.
2. Fields: **Allowed domains** (required), client ID, client secret. The group is the Workspace domain (`hd`), compared without case.

```bash
routerly sso add google --type google --allowed-domains example.com --client-id <id> --client-secret <secret>
routerly sso map add google example.com --role viewer
```

Typical errors: `sso_domain_not_allowed` (personal account or domain not in the list), `redirect_uri_mismatch` at Google. Specification: [OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect).

### GitHub

1. [Developer settings](https://github.com/settings/developers): **OAuth Apps › New OAuth App**, authorization callback URL from Routerly; generate a client secret.
2. Fields: client ID and client secret. Groups are organizations (`org`) and teams (`org/team`), compared without case. Up to 1,000 of each are read (10 pages of 100). The person is the numeric GitHub id; the account needs a **verified primary email**.
3. An organization with **OAuth app access restrictions** does not appear until an owner approves the app: its members get no group from it.

```bash
routerly sso add github --type github --client-id <id> --client-secret <secret>
routerly sso map add github acme/platform --role admin
```

Typical errors: `sso_failed` "No verified email", `sso_no_group` (organization not approved, or rule spelled differently). Specification: [authorizing OAuth apps](https://docs.github.com/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps).

### AWS Cognito

1. In the user pool create an **app client** with a secret, *authorization code grant*, scopes `openid email profile`, callback URL from Routerly, and a hosted domain.
2. Fields: **Region**, **User pool ID**, client ID and secret. Rules match Cognito group names (claim `cognito:groups`, case sensitive).

```bash
routerly sso add cognito --type cognito --region eu-west-1 --user-pool-id eu-west-1_AbCdEf123 --client-id <id> --client-secret <secret>
routerly sso map add cognito admins --role admin
```

Typical errors: `sso_no_group` (the user is in no Cognito group), `invalid_client` (wrong secret). Specification: [user pool endpoints](https://docs.aws.amazon.com/cognito/latest/developerguide/federation-endpoints.html). AWS IAM Identity Center is not covered: it signs in applications with SAML.

### Azure AD B2C

Microsoft no longer sells Azure AD B2C to new customers since 1 May 2025; existing tenants stay supported. For its successor, Microsoft Entra External ID, use the **OpenID Connect** type with the `issuer` of the tenant's discovery document.

1. In the B2C tenant register a web application with the redirect URI from Routerly and create a client secret.
2. B2C sends no groups by itself: add a custom attribute to the user flow and return it in the token.
3. Fields: **Tenant** name, **User flow**, client ID and secret; in Advanced settings the **groups claim** (the attribute name). Without the claim only the default role applies.

```bash
routerly sso add b2c --type azure-b2c --tenant contoso --policy B2C_1_signupsignin --client-id <id> --client-secret <secret> --groups-claim extension_groups
routerly sso map add b2c staff --role viewer
```

Typical errors: `sso_no_group` (claim missing and no default role). Specification: [OpenID Connect with Azure AD B2C](https://learn.microsoft.com/azure/active-directory-b2c/openid-connect).

### Okta

1. **Applications › Create App Integration › OIDC › Web Application**, sign-in redirect URI from Routerly; client authentication *Client secret*.
2. In the authorization server (**Security › API**) add a `groups` claim to the ID token (filter on the groups to send).
3. Fields: **Okta domain**, **Authorization server** (default `default`), client ID and secret. Rules match group names (case sensitive).

```bash
routerly sso add okta --type okta --domain example.okta.com --client-id <id> --client-secret <secret>
routerly sso map add okta Engineering --role operator
```

Typical errors: `sso_no_group` (claim not added), `invalid_scope` at Okta (add the `groups` scope to the authorization server or remove it from the scopes). Specification: [authorization servers](https://developer.okta.com/docs/concepts/auth-servers/).

## LDAP and Active Directory

The person types a directory user name and password in Routerly. On the dashboard the **Sign in with `<name>`** button opens that form; on the CLI `routerly auth login --sso --provider <id> [--username <name>] [--password <password>]` asks for what you do not pass.

At each login Routerly connects, signs in with the **bind DN** (a read-only service account), searches the base DN for exactly one entry with the user filter, then signs in with the DN of that entry and the password typed. The password is never stored or logged. An empty password is refused before any connection. Not found, not unique, wrong password and disabled account all answer the same `sso_invalid_credentials`.

| Field | Default | Notes |
|---|---|---|
| Server URL | | `ldaps://host[:636]` or `ldap://host[:389]` |
| Base DN | | Where users are searched (whole subtree) |
| Bind DN, bind password | | Stored encrypted; never returned |
| User filter | `(uid={username})`, Active Directory `(sAMAccountName={username})` | `{username}` is escaped (RFC 4515). Saving refuses a filter whose parentheses do not balance or that has anything after its closing one |
| Id field | `entryUUID`, Active Directory `objectGUID` | The identity of the account: it never changes, also when the DN does |
| Email field | `mail` | Without a value the account gets a service address |
| Groups attribute | `memberOf` | Not used when a group base DN is set |
| Group base DN, group filter | empty, `(\|(member={dn})(uniqueMember={dn}))` | Searches the groups of the user and takes their `cn` |
| Connection security | STARTTLS | For `ldap://` only. `none` sends passwords in clear text |
| CA certificate | system trust store | PEM of a private authority. There is no option to skip certificate checks |

Example with OpenLDAP:

```bash
routerly sso add corp-ldap --type ldap --server-url ldaps://ldap.example.com --base-dn dc=example,dc=com \
  --client-id cn=routerly,ou=services,dc=example,dc=com --client-secret '...' --ca-certificate @ca.pem \
  --group-base-dn ou=groups,dc=example,dc=com
routerly sso test corp-ldap
routerly sso map add corp-ldap platform-admins --role admin
routerly sso enable corp-ldap
routerly auth login --sso --provider corp-ldap --username ann
```

**Test connection** connects, signs in with the bind DN and reads the base DN (and group base DN). It does not try a user login. On a form that is not saved, type the bind password: a stored password is never sent to a changed server.

Limits: only direct group membership counts (no nested groups, no Active Directory primary group such as *Domain Users*). Active Directory has not been tried against a real domain controller; OpenLDAP has. *Require 2FA* does not apply to these accounts and a directory login asks for no second factor. Failed attempts are limited per IP only: account lockout stays with the directory.

Typical errors: `sso_unreachable` (server down, certificate not trusted, STARTTLS refused: there is no fallback to clear text), `sso_failed` (bind DN or password refused, base DN or filter wrong, entry without the id field), `sso_no_group`.

## Group mapping

Each system has its own rules. Rules are ordered. Group names are compared exactly, except for Microsoft Entra ID (object IDs), GitHub and Google (domain), which ignore case (as do LDAP and Active Directory group names). For a user:

- the **first** rule whose group the user has gives the **role**;
- **all** matching rules together give the **routers**; one matching rule with no router means every router;
- no match: the **default role** on every router, or, with no default role, the login is refused (`sso_no_group`).

A user limited to some routers sees and manages only those (same rule as a local user assigned to routers). Role and routers are re-read from the account on every request, and rewritten at every provider login: a change of group applies at the next login (see below for how long that can take).

Whoever saves the configuration can only map roles whose permissions they hold themselves.

## Command line without a browser {#device-login}

`routerly auth login --sso` needs a browser on the same computer. Over SSH, in a container or in CI use the device flow: the command line shows an address and a code, you sign in on any other device.

LDAP and Active Directory systems do not need it: the command line asks for the user name and password and opens no browser, so the setting is not offered for them.

It is **off** until the administrator turns it on for a sign-in system: **Settings › Access › the system › Command line sign-in without a browser**, or:

```bash
routerly sso set corp-kc --device-login on
routerly auth login --sso --device --url https://routerly.example.com   # [--provider <id>] [--alias <name>]
```

1. The command prints `<publicUrl>/dashboard/login?device` and a code like `BCDF-GHJK`, valid 10 minutes, and waits.
2. Open the address on any device and type the code. The page shows where the request comes from: sign-in system, time, IP address seen by the server, and the computer name and command line version declared by the client.
3. Check them, then sign in with the one button of that system. The page says *Command line authorised*; the command saves the account as `--sso` does.

The dashboard session of the browser you use does not change, and each client (browser, command line) keeps its own session: refreshing one never signs the other out. An account keeps at most 10 sessions; the 11th login drops the one refreshed longest ago. Group mapping, suspension and session duration apply as for any single sign-on login.

**Phishing.** A code is a request to give a terminal your identity. Type a code only if you started the command yourself and the shown origin matches. Routerly never puts the code in a link, and only the browser where the code was typed can approve it (a cookie set on that page): a link to the sign-in, or to the identity provider, sent by someone else is refused with `sso_device_unconfirmed`. Type the code and sign in on the address the command line printed. Every request, approval and refusal is in the audit log (`sso:device_requested`, `sso:login` with `via: device`, `sso:device_denied`), without the codes.

**Public URL.** The address printed and the return from the identity provider use it: with the default `http://localhost:3000` the flow works only on the server itself (the command warns).

**Behind a reverse proxy** the IP address shown and logged is the proxy's: Routerly does not read `X-Forwarded-For`.

Pending codes are kept in memory: after a restart of the service, run the command again.

## Session and revocation

Routerly does not call the provider again after the login, so it cannot see a group change or a disabled user by itself. Instead the session has a limit:

- **Session duration** of the system (advanced settings of the system, or `routerly sso set <id> --session-max-hours 8`; 1 to 720, default 12). After that many hours from the provider login, `POST /api/auth/refresh` answers `401 sso_reauth_required`, the dashboard goes back to the login page with a message and the CLI asks for `routerly auth login --sso`. The provider then decides again: a user disabled there cannot sign in, a user moved to another group gets the new role and routers.
- Worst case for a user disabled at the provider: **Session duration plus one hour** (the access token already issued). Lower the session length if that is too long for you.
- Turning a system off stops the refresh of the sessions of its accounts. Deleting a system **suspends** its accounts (`401 account_suspended`); the id of a deleted system is never reused.
- The identity fields of a system (issuer, tenant, endpoints) cannot be changed while accounts are linked (`sso_identity_locked`): create a new system instead.

### Suspended accounts

If an existing SSO account signs in and its groups match no rule (and there is no default role), or the mapped role no longer exists, the login is refused and the account is **suspended**: **Users** shows a *Suspended* badge (`routerly user list` shows `(suspended)` in the Access column, `--json` the `suspendedAt` date), and its open sessions, its refresh token and its personal tokens answer `401 account_suspended`. Role and routers are kept as history (emptying the router list would mean *every* router, so Routerly never does that). The next login with a mapped group lifts the suspension and applies the new role and routers.

## When something is wrong

- **The identity provider does not answer** (stopped, wrong address, firewall): the login page and `routerly auth login --sso` say "The identity provider does not answer" and nothing more, because anyone can reach them. The host and the cause (`Identity provider unreachable (host): reason`, `Directory unreachable: reason`) are in the result of **Test connection** (`routerly sso test <id>`) and in the service log. Routerly checks the provider (3 seconds) before sending anyone there, and waits at most 5 seconds for its token endpoint and keys. Discovery documents are cached for 5 minutes.
- **Wrong client secret or redirect URI**: the message of the provider's token endpoint (for example `HTTP 401: Invalid client secret`) is shown after the login.
- **Too many requests**: `start`, `callback`, `exchange`, `device`, `device/lookup` and `login` accept 30 requests a minute from one IP (`429 rate_limited`, with `Retry-After`) and at most 10,000 logins in progress (`503 sso_busy`).

## Only SSO

**Settings › Access › Only single sign-on** (or `routerly auth local-login disable`) turns the email and password login off: `POST /api/auth/login` answers `403 local_login_disabled`, local sessions are no longer refreshed, the login page shows only the sign-in buttons and says why. API tokens of the routers are not touched.

It is refused (`422 local_login_unsafe`, with the reason) unless: (a) at least one system is **active and tested** (the connection test passed after its last identity change), and (b) at least one account of such a system, not suspended, has a role with `settings:write` and its system still grants that role. The same check blocks turning off or deleting the last valid system, and a mapping change that would leave no SSO administrator, while Only SSO is on.

**Emergency recovery** (the identity provider is down and nobody can sign in): on the machine where the service runs, as the user the service runs as or as root:

```bash
routerly auth local-login enable --recovery
```

It edits `settings.json` directly (with a backup next to it); no login is needed, because the authority is the file system, as for the first setup. It takes effect at once. The service records `auth:local_login_enabled` in the audit log at the next password login, at startup or when somebody opens the password login state, whichever comes first. Set `ROUTERLY_HOME` when the service stores its files elsewhere than the default home of that user.

The file keeps its owner, group and permissions, and a symbolic link stays a link, so running the command as root does not lock the service out of its own settings. An empty `settings.json` is left as it is: the service then uses the defaults, and the password login is already on. When the command cannot do its job (missing or invalid file, folder that cannot be written, owner that cannot be kept, file locked by another process) it exits with `1` and changes nothing.

## Limits

OIDC, OAuth 2.0 and LDAP (no SAML). Groups are read from the ID token (OIDC types), the userinfo answer (OAuth 2.0, GitHub) or the directory (LDAP), no nested groups. Every service is tested with a fake provider that follows the published specifications and with a local Keycloak; none has been tried with a real account of Google, Microsoft, AWS, Okta or GitHub. A user removed at the provider keeps the account until the session limit above; delete it in Users to close it at once. Login attempts in progress and the request counters are kept in memory by the service: a restart during a login asks the user to start again, and the limits are per instance.
