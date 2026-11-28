---
sidebar_position: 12
---

# Single sign-on (OIDC)

Routerly can sign people in with your identity provider (Keycloak, Entra ID, Okta, Google Workspace, any OpenID Connect provider) and give them a role and a set of routers from their groups. Local accounts keep working: keep one admin as an emergency account.

## How it works

1. The user clicks **Sign in with single sign-on** (dashboard) or runs `routerly auth login --sso` (CLI, opens the browser).
2. The provider authenticates the user (its own password, MFA, policies). Routerly uses the authorization code flow with PKCE and checks the ID token signature, issuer, audience, expiry and nonce.
3. Routerly creates the account at the first login, or updates it at every later one. The identity is the provider's `sub` claim; the email is only a label and may change. An existing **local** account with the same email is never taken over: the login is refused with `sso_failed`.
4. Role and routers are set from the groups in the ID token (see below) and are re-evaluated at every login. The session is the normal Routerly session (1 hour token plus refresh token), with a limit: it can be refreshed for **Session length** hours (default 12) after the provider login, then the user signs in again at the provider (see [Session and revocation](#session-and-revocation)).

SSO accounts have no password and are not asked for Routerly 2FA (the provider does MFA). In **Users** they carry an **SSO** badge and are read-only; change the mapping instead.

## Set up

1. Set **Public URL** first (Settings › General, or `routerly service configure --public-url http://routerly.example.com:3000`): the redirect URI is built from it. With the default (`http://localhost:3000`) the settings and `routerly sso show` warn you when you are on another machine.
2. At the provider register a client (authorization code flow, PKCE). The redirect URI is shown in Settings › Security › Single sign-on (`<publicUrl>/api/auth/sso/callback`); register exactly that. It is the only address the provider needs: the CLI login returns to a loopback port through Routerly, not through the provider. Use https in production; http is accepted for a provider on a trusted network.
3. Make the provider put the user's groups in the **ID token** (Keycloak: a *Group Membership* mapper, claim `groups`, "Add to ID token").
4. Configure, in the dashboard (Settings › Security) or the CLI:

```bash
routerly sso set --issuer https://idp.example.com/realms/corp --client-id routerly --client-secret '...'
routerly sso test
routerly sso map add platform-admins --role admin
routerly sso map add team-support --role operator --router support
routerly sso set --enable
```

### Keycloak

Tested against Keycloak 26. In the realm (for example `routerly-test`):

1. **Clients › Create client**: client type *OpenID Connect*, client ID `routerly`. In *Capability config* turn **Client authentication** ON (confidential client) and keep **Standard flow** ON; direct access grants can be OFF. In *Advanced*, set **Proof Key for Code Exchange Code Challenge Method** to `S256`.
2. In *Login settings* set **Valid redirect URIs** to the redirect URI copied from Routerly. The client secret is on the **Credentials** tab.
3. **Groups**: create the groups you want to map (for example `rt-admins`, `rt-support`) and add users to them.
4. **Clients › routerly › Client scopes › routerly-dedicated › Add mapper › By configuration › Group Membership**: *Name* `groups`, *Token Claim Name* `groups`, **Full group path OFF** (with it ON the group arrives as `/rt-support` and will not match `rt-support`), **Add to ID token ON**.
5. In Routerly: issuer `https://keycloak.example.com/realms/routerly-test`, the client ID and secret, then **Test connection** (or `routerly sso test`).

If a user signs in but is refused with `sso_no_group`, decode the ID token (Keycloak: *Client scopes › Evaluate › Generated ID token*) and check that `groups` is there and spelled like your rule.

## Group mapping

Rules are ordered. For a user:

- the **first** rule whose group the user has gives the **role**;
- **all** matching rules together give the **routers**; one matching rule with no router means every router;
- no match: the **default role** on every router, or, with no default role, the login is refused (`sso_no_group`).

A user limited to some routers sees and manages only those (same rule as a local user assigned to routers). Role and routers are re-read from the account on every request, and rewritten at every provider login: a change of group applies at the next login (see below for how long that can take).

Whoever saves the configuration can only map roles whose permissions they hold themselves.

## Session and revocation

Routerly does not call the provider again after the login, so it cannot see a group change or a disabled user by itself. Instead the session has a limit:

- **Session length** (Settings › Security › Single sign-on, or `routerly sso set --session-max-hours 8`; 1 to 720, default 12). After that many hours from the provider login, `POST /api/auth/refresh` answers `401 sso_reauth_required`, the dashboard goes back to the login page with a message and the CLI asks for `routerly auth login --sso`. The provider then decides again: a user disabled there cannot sign in, a user moved to another group gets the new role and routers.
- Worst case for a user disabled at the provider: **Session length plus one hour** (the access token already issued). Lower the session length if that is too long for you.
- Turning single sign-on off also stops the refresh of SSO sessions.

### Suspended accounts

If an existing SSO account signs in and its groups match no rule (and there is no default role), or the mapped role no longer exists, the login is refused and the account is **suspended**: **Users** shows a *Suspended* badge, and its open sessions, its refresh token and its personal tokens answer `401 account_suspended`. Role and routers are kept as history (emptying the router list would mean *every* router, so Routerly never does that). The next login with a mapped group lifts the suspension and applies the new role and routers.

## When something is wrong

- **The identity provider does not answer** (stopped, wrong address, firewall): the login page shows "The identity provider does not answer" and `routerly sso test` / `routerly auth login --sso` print `Identity provider unreachable (host): reason`. Routerly checks the provider (3 seconds) before sending anyone there, and waits at most 5 seconds for its token endpoint and keys. Discovery documents are cached for 5 minutes.
- **Wrong client secret or redirect URI**: the message of the provider's token endpoint (for example `HTTP 401: Invalid client secret`) is shown after the login.
- **Too many requests**: `start`, `callback` and `exchange` accept 30 requests a minute from one IP (`429 rate_limited`, with `Retry-After`) and at most 10,000 logins in progress (`503 sso_busy`).

## Limits

OIDC only (no SAML, LDAP). Groups are read from the ID token only (no userinfo call, no nested groups). A user removed at the provider keeps the account until the session limit above; delete it in Users to close it at once. Login attempts in progress and the request counters are kept in memory by the service: a restart during a login asks the user to start again, and the limits are per instance.
