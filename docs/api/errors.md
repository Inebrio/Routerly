---
title: Management API errors
sidebar_position: 4
description: Form of a management API error and the list of the error codes with their parameters.
---

# Management API errors

An error of the management API (`/api/*`) on the routes listed below has this form:

```json
{
  "error": "email_taken",
  "message": "The email user@example.com is already in use",
  "params": { "email": "user@example.com" }
}
```

| Property | Content |
|---|---|
| `error` | Stable code, in `snake_case`. Programs compare this value |
| `message` | English sentence for people and logs. It can change between releases |
| `params` | The values used in the sentence, strings or numbers; `{}` when there are none. The dashboard uses them to say the sentence in the user's language |
| `fields` | Only on some errors: `[{ "path", "message" }]`, the request fields at fault (`message` in English) |

Some codes add a property of their own: `files` on `unsafe_permissions`, `revision` on `revision_conflict`.

The dashboard ends the session on a `401` only when the code is `unauthorized` or `account_suspended`. The other `401` codes (`invalid_credentials`, `current_password_invalid`, `totp_invalid`) are about a credential just typed.

## Codes

These codes come from the routes of sign-in, single sign-on, setup, profile, personal access tokens, users and roles, and from the permission checks of every management route. An answer with a code of this table carries `params`, unless its sentence says more than the code: text of an identity provider or directory, or a more precise diagnosis. Such an answer has `error` and `message` only, and the dashboard shows the sentence as it is.

The single sign-on redirects (`/api/auth/sso/start` and `callback`) carry the same answer on the address: `sso_error` is the code, `sso_message` the sentence and `sso_params`, present only when the code has values, the `params` as JSON.

| Code | Status | Meaning | Params |
|---|---|---|---|
| `unauthorized` | 401 | No session or token, or an invalid or expired one | - |
| `account_suspended` | 401 | Single sign-on no longer grants access to this account | - |
| `invalid_credentials` | 401 | Wrong email or password at sign-in | - |
| `current_password_invalid` | 401 | `PUT /api/me` with a wrong current password | - |
| `totp_invalid` | 401, 400 on `2fa/confirm` | Wrong two-factor or backup code | - |
| `two_factor_not_enabled` | 400 | The account has no two-factor authentication | - |
| `two_factor_setup_not_started` | 400 | `2fa/confirm` without a previous `2fa/setup` | - |
| `refresh_token_required` | 401 | `POST /api/auth/refresh` without a refresh token | - |
| `refresh_token_invalid` | 401 | Unknown or already used refresh token | - |
| `sso_reauth_required` | 401 | The single sign-on session is too old to be refreshed | - |
| `local_login_disabled` | 403 at sign-in, 401 on refresh | Password sign-in is turned off | - |
| `mfa_required` | 403 | Two-factor authentication is required and not set up | - |
| `setup_already_completed` | 403 | The first admin already exists | - |
| `required_fields` | 400 | Required values are missing | `fields` |
| `invalid_language` | 400 | `language` is empty or too long | `max` |
| `password_too_short` | 400 | New password shorter than the minimum | `min` |
| `email_taken` | 409 | Another account has this email | `email` |
| `user_not_found` | 404 | No such user | - |
| `last_admin` | 409 | The last admin account cannot be deleted or lose its role | - |
| `sso_managed` | 422 | Role, routers and email of this account follow single sign-on | - |
| `role_exists` | 409 | A role with this name already exists | `role` |
| `role_not_found` | 404 | No such role | - |
| `role_builtin` | 409 on create, 403 otherwise | Built-in roles cannot be created, changed or deleted | `role` |
| `role_assigned` | 409 | The role cannot be deleted while users have it | `role`, `total`, `emails` |
| `forbidden` | 403 | The caller lacks a permission; `permission` names it (several are separated by commas) | `permission` |
| `permission_not_held` | 403 | A caller cannot grant or manage permissions they do not hold | `permissions` |
| `router_not_assigned` | 403 | The router is outside the caller's assignment | - |
| `admin_only` | 403 | Only the admin role can do this | - |
| `token_forbidden_for_api_token` | 403 | API tokens cannot manage tokens, credentials or two-factor authentication | - |
| `unsafe_permissions` | 423 | Secrets files are readable by others: the API is blocked until the fix is confirmed | `files` |
| `config_busy` | 503 | Another request is writing the configuration: retry shortly | - |
| `api_key_required` | 400 | The provider refuses a connection without an API key | `provider`, `url` |
| `authorization_expired` | 422 | The provider account must be authorized again | `provider` |
| `github_unreachable` | 502 | GitHub did not answer | - |
| `revision_conflict` | 409 | The resource changed after it was read | - |
| `sso_disabled` | 404 | Single sign-on, or this sign-in system, is not enabled | - |
| `sso_failed` | 400, 401, 502 | The login did not succeed; when the reason is known it is in `message`. Can carry a sentence of its own, without `params` | - |
| `sso_no_group` | 403 | The identity provider groups map to no role | - |
| `sso_unreachable` | 502 | The identity provider or directory did not answer. Can carry a sentence of its own, without `params` | - |
| `sso_invalid_credentials` | 401 | Wrong user name or password of a directory system | - |
| `sso_busy` | 503 | Too many logins in progress | - |
| `rate_limited` | 429 | Too many single sign-on requests from this address (`Retry-After`) | - |
| `sso_domain_not_allowed` | 403 | Google account outside the allowed domains, or a personal one. Can carry a sentence of its own, without `params` | - |
| `sso_groups_overage` | 403 | Microsoft Entra: too many groups for the token, and Microsoft Graph did not list them | `reason` |
| `sso_email_in_use` | 403 | Another account already has this email: it is not taken over | - |
| `sso_role_missing` | 403 | The role mapped to the groups does not exist | `role` |
| `sso_provider_exists` | 409 | A sign-in system with this id exists, or accounts still cite it | `id` |
| `sso_provider_not_found` | 404 | No sign-in system with this id | `id` |
| `sso_identity_locked` | 422 | Issuer, tenant or endpoints cannot change while accounts are linked (see `fields`) | - |
| `sso_api_moved` | 410 | The old `/api/sso/config` and `/api/sso/test` | - |
| `sso_device_expired` | 401 on `device/token`, 404 on `device/lookup` | Unknown, expired or already used code of a command line sign-in | - |
| `sso_device_login_off` | 422 | The sign-in system does not allow the command line sign-in without a browser | - |
| `sso_device_provider_mismatch` | redirect | The command line asked for another sign-in system | - |
| `sso_device_unconfirmed` | redirect | The code was not typed in the browser that signs in | - |
| `sso_device_pending` | 400 | The sign-in is not approved yet | - |
| `sso_device_slow_down` | 429 | Polling faster than the interval | - |
| `local_login_unsafe` | 422 | Password sign-in cannot be turned off now; `fields` says which condition is missing | - |
| `validation_error` | 400 | Bad body of a personal access token. Can carry a sentence of its own, without `params` | - |
| `token_expiry_required` | 422 | An `api` token without an expiry date | - |
| `token_expiry_past` | 422 | The expiry date is not in the future | - |
| `token_expiry_too_far` | 422 | The expiry date of an `api` token is too far | `days` |
| `token_scope_exceeds_owner` | 403 | The token asks for permissions the caller does not hold | `permissions` |
| `token_name_taken` | 409 | The caller already has a token with this name | `name` |
| `token_not_found` | 404 | No such personal access token | - |

## Other codes

The other routes keep their codes, documented with each route in the [management API](./management.md). Their answers have `error` and, on most routes, `message`, without `params`.
