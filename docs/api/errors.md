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
| `reason` | Only when the code has more than one sentence: the stable name of the one in `message` (see [Variants](#variants)). `error` stays the code |
| `fields` | Only on some errors: `[{ "path", "message" }]`, the request fields at fault (`message` in English) |

Some codes add a property of their own: `files` on `unsafe_permissions`, `revision` on `revision_conflict`.

The dashboard ends the session on a `401` only when the code is `unauthorized` or `account_suspended`. The other `401` codes (`invalid_credentials`, `current_password_invalid`, `totp_invalid`) are about a credential just typed.

## Codes

These codes come from the routes of sign-in, single sign-on, setup, profile (with `GET /api/me/mcp-tools`), profiles, personal access tokens, users and roles, spend groups, spend limits, experiments, the value of router and experiment tokens, and from the permission checks of every management route. Their request bodies that are not valid answer `400 validation_failed` with `fields` and without `params`. `router_not_found` and `usage_read_failed` are also answered by the other routes that read a router or the usage log. Where routes name unknown routers, the answer also has `routerIds`. An answer with a code of this table carries `params`. The exceptions are a `token_forbidden_for_api_token` that says which operation needs a session, which has `error` and `message` only (the dashboard shows the sentence as it is), and the `profile_not_found` of `POST /api/security/preview`, which has `error` and `kind` only.

The single sign-on redirects (`/api/auth/sso/start` and `callback`) carry the same answer on the address: `sso_error` is the code, `sso_reason` the variant when there is one, `sso_message` the sentence and `sso_params`, present only when the sentence has values, the `params` as JSON.

The result of «Test connection» (`POST /api/sso/providers/test` and `/api/sso/providers/{id}/test`) and the one saved on a sign-in system (`lastTest`) follow the same form: `{ "ok", "at", "message" }`, plus `error`, `reason` and `params` when it failed, or `reason` and `params` when it passed. A result saved by an earlier version has `ok`, `at` and `message` only.

When the identity provider or directory does not answer during a sign-in, the answer is the generic `sso_unreachable`: anyone can reach the sign-in page, so the host and the cause are only in the service log and in the result of «Test connection».

| Code | Status | Meaning | Params |
|---|---|---|---|
| `unauthorized` | 401 | No session or token, or an invalid or expired one | - |
| `account_suspended` | 401 | Single sign-on no longer grants access to this account | - |
| `invalid_credentials` | 401 | Wrong email or password at sign-in | - |
| `current_password_invalid` | 401 | `PUT /api/me` with a wrong current password | - |
| `totp_invalid` | 401, 400 on `2fa/confirm` | Wrong two-factor or backup code | - |
| `two_factor_not_enabled` | 400 | The account has no two-factor authentication | - |
| `two_factor_already_enabled` | 409 | `2fa/setup` on an account that already has two-factor authentication: disable it first | - |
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
| `sso_failed` | 400, 401, 502 | The login did not succeed; `reason` says why, when known | - |
| `sso_no_group` | 403 | The identity provider groups map to no role | - |
| `sso_unreachable` | 502 | The identity provider or directory did not answer | - |
| `sso_invalid_credentials` | 401 | Wrong user name or password of a directory system | - |
| `sso_busy` | 503 | Too many logins in progress | - |
| `rate_limited` | 429 | Too many single sign-on requests from this address (`Retry-After`) | - |
| `sso_domain_not_allowed` | 403 | Google account outside the allowed domains, or a personal one | - |
| `sso_groups_overage` | 403 | Microsoft Entra: too many groups for the token, and Microsoft Graph did not list them | `status` |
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
| `local_login_unsafe` | 422 | Password sign-in cannot be turned off now; `reason` and `fields` say which condition is missing | - |
| `validation_error` | 400 | Bad body of a personal access token | - |
| `token_expiry_required` | 422 | An `api` token without an expiry date | - |
| `token_expiry_past` | 422 | The expiry date is not in the future | - |
| `token_expiry_too_far` | 422 | The expiry date of an `api` token is too far | `days` |
| `token_scope_exceeds_owner` | 403 | The token asks for permissions the caller does not hold | `permissions` |
| `token_name_taken` | 409 | The caller already has a token with this name | `name` |
| `token_not_found` | 404 | No such personal access token | - |
| `token_expired` | 422 | `GET /api/me/mcp-tools` for an MCP token that has expired | - |
| `spend_group_not_found` | 404 | No such spend group, or no such parent group | - |
| `spend_group_name_taken` | 409 | A spend group with this name already exists | `name` |
| `spend_group_cycle` | 422 | The parent would make a group its own ancestor | - |
| `spend_group_router_taken` | 409 | The router already belongs to another group | `router`, `group` |
| `spend_group_router_unsupported` | 422 | An orchestrator or passthrough router cannot join a group | `router`, `kind` |
| `spend_limit_not_found` | 404 | No such spend limit | - |
| `spend_limit_duplicate` | 409 | A limit on the same user, model and group exists | - |
| `spend_limit_scope_invalid` | 422 | These targets cannot make a spend limit | - |
| `model_not_found` | 404 | A new spend limit names a model that does not exist | - |
| `router_not_found` | 404 | No such router | - |
| `experiment_not_found` | 404 | No such experiment | - |
| `experiment_name_taken` | 409 | An experiment with this name already exists (create and copy) | `name` |
| `invalid_window` | 400 | `from` or `to` of the experiment metrics is not a date | `bound`, `value` |
| `usage_read_failed` | 500 | The usage log could not be read | - |
| `token_invalid_chars` | 400 | A typed router or experiment token has other characters than letters, digits, `_`, `-` | - |
| `token_prefix_required` | 400 | A typed token does not start with the required prefix | `prefix` |
| `token_prefix_reserved` | 400 | A typed token starts with the prefix of another credential | `prefixes` |
| `token_too_short` | 400 | A typed token is too short | `min`, `prefix` |
| `token_too_long` | 400 | A typed token is too long | `max` |
| `token_weak` | 400 | A typed token is too predictable | `distinct`, `run` |
| `token_taken` | 409 | A typed token value is already in use (the holder is never named) | - |
| `profile_not_found` | 404 | No such profile (also the clone of an unknown `baseId`, and an unknown profile in a router assignment, with `kind`) | - |
| `profile_in_use` | 409 | A router still uses the profile | - |
| `immutable_builtin_profile` | 409 | A built-in profile cannot be changed or deleted | - |
| `invalid_kind` | 400 | The `kind` filter is not routing, optimizer or security | - |
| `routing_profile_unsupported` | 422 | An orchestrator takes no routing profile | - |
| `privacy_requirements_routing_only` | 400 | Privacy requirements on a profile that is not a routing profile | - |
| `field_not_in_kind` | 400 | The body has settings of another kind | `kind`, `fields` |

## Variants

The value of `reason`, the code it comes with and its English sentence. `{{name}}` stands for the value of `params.name`.

| Reason | Code | Sentence | Params |
|---|---|---|---|
| `sso_account_not_found` | `sso_failed` | `Account not found` | - |
| `sso_attempt_expired` | `sso_failed` | `Unknown or expired login attempt: start again` | - |
| `sso_provider_refused` | `sso_failed` | `The identity provider refused the login` | - |
| `sso_ticket_invalid` | `sso_failed` | `Invalid or expired login ticket` | - |
| `sso_attribute_missing` | `sso_failed` | `The directory entry has no "{{attribute}}" attribute` | `attribute` |
| `sso_userinfo_field_missing` | `sso_failed` | `The userinfo answer has no "{{field}}" field` | `field` |
| `sso_github_no_email` | `sso_failed` | `No verified email on the GitHub account` | - |
| `sso_tenant_mismatch` | `sso_failed` | `The ID token belongs to another Microsoft Entra tenant` | - |
| `sso_claim_missing` | `sso_failed` | `The ID token has no {{claim}} claim` | `claim` |
| `sso_idp_http` | `sso_failed` | `{{path}} answered HTTP {{status}}` | `path`, `status` |
| `sso_idp_http_detail` | `sso_failed` | `{{path}} answered HTTP {{status}}: {{detail}}` | `path`, `status`, `detail` |
| `sso_idp_not_json` | `sso_failed` | `{{path}} did not return JSON` | `path` |
| `sso_discovery_incomplete` | `sso_failed` | `The discovery document has no {{field}}` | `field` |
| `sso_issuer_mismatch` | `sso_failed` | `The issuer in the discovery document differs from the configured one` | - |
| `sso_token_missing` | `sso_failed` | `The token endpoint returned no {{token}}` | `token` |
| `sso_id_token_malformed` | `sso_failed` | `The ID token is malformed` | - |
| `sso_id_token_algorithm` | `sso_failed` | `Unsupported ID token algorithm {{alg}}` | `alg` |
| `sso_id_token_signature` | `sso_failed` | `The ID token signature is not valid` | - |
| `sso_id_token_claim` | `sso_failed` | `The ID token is not valid: the check of its {{claim}} claim failed` | `claim` |
| `sso_next_page_foreign` | `sso_failed` | `The next page link points to another origin` | - |
| `sso_directory_starttls` | `sso_failed` | `Directory configuration: STARTTLS ({{detail}})` | `detail` |
| `sso_directory_bind` | `sso_failed` | `Directory configuration: the bind DN or bind password is refused ({{detail}})` | `detail` |
| `sso_directory_user_search` | `sso_failed` | `Directory configuration: user search ({{detail}})` | `detail` |
| `sso_directory_group_search` | `sso_failed` | `Directory configuration: group search ({{detail}})` | `detail` |
| `sso_directory_base_dn` | `sso_failed` | `Directory configuration: the base DN cannot be read ({{detail}})` | `detail` |
| `sso_directory_group_base_dn` | `sso_failed` | `Directory configuration: the group base DN cannot be read ({{detail}})` | `detail` |
| `sso_directory_user_filter` | `sso_failed` | `Directory configuration: the user filter is not a valid LDAP filter ({{detail}})` | `detail` |
| `sso_directory_group_filter` | `sso_failed` | `Directory configuration: the group filter is not a valid LDAP filter ({{detail}})` | `detail` |
| `sso_bind_password_missing` | `sso_failed` | `Bind password missing` | - |
| `sso_idp_unreachable_host` | `sso_unreachable` | `Identity provider unreachable ({{host}}): {{cause}}` | `host`, `cause` |
| `sso_idp_timeout` | `sso_unreachable` | `Identity provider unreachable ({{host}}): no answer in {{seconds}} s` | `host`, `seconds` |
| `sso_directory_unreachable` | `sso_unreachable` | `Directory unreachable: {{cause}}` | `cause` |
| `sso_groups_overage_no_token` | `sso_groups_overage` | `The user belongs to too many Microsoft Entra groups for the token to list them. In the app registration add the delegated permission GroupMember.Read.All, grant admin consent and add GroupMember.Read.All to the scopes of this sign-in system (Microsoft Graph: no access token)` | - |
| `sso_groups_overage_no_answer` | `sso_groups_overage` | `The user belongs to too many Microsoft Entra groups for the token to list them. In the app registration add the delegated permission GroupMember.Read.All, grant admin consent and add GroupMember.Read.All to the scopes of this sign-in system (Microsoft Graph: no usable answer)` | - |
| `sso_domain_rejected` | `sso_domain_not_allowed` | `The Google Workspace domain "{{domain}}" is not allowed` | `domain` |
| `token_scope_required` | `validation_error` | `An API token needs a permission scope` | - |
| `local_login_no_provider` | `local_login_unsafe` | `Password login cannot be off now: no sign-in system is active and tested. Enable one and run "Test connection" first` | - |
| `local_login_no_admin` | `local_login_unsafe` | `Password login cannot be off now: no administrator (Settings write permission) can sign in through an active, tested sign-in system. Sign in once as one first` | - |
| `spend_group_parent_not_found` | `spend_group_not_found` | `Parent group "{{id}}" not found` | `id` |
| `router_id_not_found` | `router_not_found` | `Router "{{id}}" not found` | `id` |
| `experiment_router_gone` | `router_not_found` | `A router of the experiment no longer exists` | - |
| `spend_limit_scope_model` | `spend_limit_scope_invalid` | `A limit on a model alone is set on the model. Choose a user or a spend group too.` | - |
| `spend_limit_scope_group` | `spend_limit_scope_invalid` | `A limit on a group alone is set on the group page. Choose a user or a model too.` | - |
| `usage_read_failed_quota` | `usage_read_failed` | `Quota consumption could not be read` | - |
| `usage_read_failed_storage` | `usage_read_failed` | `Usage storage could not be read` | - |

A passed «Test connection» has these values of `reason` (no `error`):

| Reason | Sentence |
|---|---|
| `sso_test_discovery` | `Discovery document read ({{issuer}})` |
| `sso_test_endpoints` | `The endpoints answer (reachability only: the login itself is not tried)` |
| `sso_test_directory` | `Connected, bind DN accepted, base DN read (no user login tried)` |
| `sso_test_directory_groups` | `Connected, bind DN accepted, base DN read, group base DN read (no user login tried)` |

## Other codes

The other routes keep their codes, documented with each route in the [management API](./management.md). Their answers have `error` and, on most routes, `message`, without `params`.
