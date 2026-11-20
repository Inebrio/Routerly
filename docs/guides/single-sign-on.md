---
sidebar_position: 12
---

# Single sign-on (OIDC)

Routerly can sign people in with your identity provider (Keycloak, Entra ID, Okta, Google Workspace, any OpenID Connect provider) and give them a role and a set of routers from their groups. Local accounts keep working: keep one admin as an emergency account.

## How it works

1. The user clicks **Sign in with single sign-on** (dashboard) or runs `routerly auth login --sso` (CLI, opens the browser).
2. The provider authenticates the user (its own password, MFA, policies). Routerly uses the authorization code flow with PKCE and checks the ID token signature, issuer, audience, expiry and nonce.
3. Routerly creates the account at the first login, or updates it at every later one. The identity is the provider's `sub` claim; the email is only a label and may change. An existing **local** account with the same email is never taken over: the login is refused with `sso_failed`.
4. Role and routers are set from the groups in the ID token (see below) and are re-evaluated at every login. The session is the normal Routerly session (1 hour token plus refresh token).

SSO accounts have no password and are not asked for Routerly 2FA (the provider does MFA). In **Users** they carry an **SSO** badge and are read-only; change the mapping instead.

## Set up

1. At the provider register a client (authorization code flow, PKCE). The redirect URI is shown in Settings › Security › Single sign-on (`<publicUrl>/api/auth/sso/callback`; set **Public URL** in Settings › General first).
2. Make the provider put the user's groups in the **ID token** (Keycloak: a *Group Membership* mapper, claim `groups`, "Add to ID token").
3. Configure, in the dashboard (Settings › Security) or the CLI:

```bash
routerly sso set --issuer https://idp.example.com/realms/corp --client-id routerly --client-secret '...'
routerly sso test
routerly sso map add platform-admins --role admin
routerly sso map add team-support --role operator --router support
routerly sso set --enable
```

## Group mapping

Rules are ordered. For a user:

- the **first** rule whose group the user has gives the **role**;
- **all** matching rules together give the **routers**; one matching rule with no router means every router;
- no match: the **default role** on every router, or, with no default role, the login is refused (`sso_no_group`).

A user limited to some routers sees and manages only those (same rule as a local user assigned to routers). Removing a rule or a group does not end an open session; the change applies at the next login (within the hour of the token plus refresh).

Whoever saves the configuration can only map roles whose permissions they hold themselves.

## Limits

OIDC only (no SAML, LDAP). The provider is not asked about removed users: delete the account in Users when someone leaves. Login attempts in progress are kept in memory by the service, so a restart during the login asks the user to start again.
