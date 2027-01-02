/**
 * Stable machine-readable codes of the management API error contract
 * (`{ error, message, params, fields? }`, see ARCHITECTURE.md §4). Codes already used by
 * clients are kept; new areas add theirs here so CLI and dashboard share them.
 */

/**
 * Codes of the catalog: each one with its English sentence, `{{name}}` standing for a value of `params`.
 * The service builds `message` from it and the dashboard translates the code with the same params.
 * A parameter is never called like an i18next option (count, context, ns, lng, defaultValue, replace).
 */
export const API_ERROR_MESSAGES = {
  unauthorized: 'Unauthorized',
  account_suspended: 'This account is suspended: single sign-on no longer grants it access',
  invalid_credentials: 'Invalid email or password',
  current_password_invalid: 'Current password is incorrect',
  totp_invalid: 'Invalid 2FA code',
  two_factor_not_enabled: '2FA is not enabled',
  two_factor_already_enabled: '2FA is already enabled. Disable it before setting it up again.',
  two_factor_setup_not_started: '2FA setup not started: call /api/auth/2fa/setup first',
  refresh_token_required: 'Refresh token required',
  refresh_token_invalid: 'Invalid refresh token',
  sso_reauth_required: 'Single sign-on session expired: sign in again with your identity provider',
  local_login_disabled: 'Password login is turned off: sign in with single sign-on',
  mfa_required: 'Two-factor authentication is required for all users. Set up 2FA in your profile first.',
  setup_already_completed: 'Setup already completed. An admin user already exists.',
  required_fields: 'Missing required fields: {{fields}}',
  invalid_language: 'language must be a non-empty string of at most {{max}} characters',
  password_too_short: 'Password must be at least {{min}} characters',
  email_taken: 'The email {{email}} is already in use',
  user_not_found: 'User not found',
  last_admin: 'This is the last admin account: it cannot be deleted or lose the admin role',
  sso_managed: 'This account is managed by single sign-on: role, routers and email follow the identity provider groups. Change the group mapping in the access settings.',
  role_exists: 'Role "{{role}}" already exists',
  role_not_found: 'Role not found',
  role_builtin: 'Built-in role "{{role}}" cannot be created, changed or deleted',
  role_assigned: 'Role "{{role}}" is assigned to {{total}} user(s): {{emails}}. Reassign them first.',
  forbidden: 'Required permission: {{permission}}',
  permission_not_held: 'Cannot grant or manage permissions you do not hold: {{permissions}}',
  router_not_assigned: 'Router not assigned to this user',
  admin_only: 'Admin only',
  token_forbidden_for_api_token: 'API tokens cannot manage tokens, credentials or 2FA',
  unsafe_permissions: 'Unsafe permissions on secrets file(s): {{files}}. An operator must confirm a fix via POST /api/system/permissions/fix.',
  config_busy: 'Configuration is busy being updated by another request: retry shortly',
  api_key_required: 'API key is required for {{provider}}. Create one at {{url}}',
  authorization_expired: 'The {{provider}} authorization is unknown, expired or revoked: authorize again',
  github_unreachable: 'GitHub could not be reached: try again',
  revision_conflict: 'The resource was changed after it was read; read it again and retry.',
  sso_disabled: 'Single sign-on is not enabled.',
  sso_failed: 'Single sign-on failed.',
  sso_no_group: 'Your identity provider groups are not mapped to any role. Ask your administrator to give you access.',
  sso_unreachable: 'The identity provider does not answer. Try again in a few minutes or contact your administrator.',
  sso_invalid_credentials: 'Wrong user name or password.',
  sso_busy: 'Too many login attempts in progress: try again in a few minutes',
  rate_limited: 'Too many attempts. Wait a minute and try again.',
  sso_domain_not_allowed: 'This account is not allowed: only Google Workspace accounts of the allowed domains can sign in.',
  sso_groups_overage: 'The user belongs to too many Microsoft Entra groups for the token to list them. In the app registration add the delegated permission GroupMember.Read.All, grant admin consent and add GroupMember.Read.All to the scopes of this sign-in system (Microsoft Graph: HTTP {{status}})',
  sso_email_in_use: 'An account with this email already exists and is not linked to this sign-in system',
  sso_role_missing: 'Mapped role "{{role}}" does not exist',
  sso_provider_exists: 'A sign-in system with id "{{id}}" already exists or was used by accounts',
  sso_provider_not_found: 'Sign-in system "{{id}}" not found',
  sso_identity_locked: 'Locked while accounts are linked: to connect another identity provider create a new sign-in system',
  sso_api_moved: 'The single sign-on configuration moved to /api/sso/providers: update the CLI (routerly sso list)',
  sso_device_expired: 'This code is unknown, expired or already used. Start again from the command line.',
  sso_device_login_off: 'Command line sign-in without a browser is turned off for this sign-in system.',
  sso_device_provider_mismatch: 'The command line asked for another sign-in system.',
  sso_device_unconfirmed: 'Type the code on this page, in this browser, before you sign in.',
  sso_device_pending: 'Waiting for the sign-in in the browser',
  sso_device_slow_down: 'Polling too fast: wait longer between requests',
  local_login_unsafe: 'Password login cannot be off now: it needs an active and tested sign-in system and an administrator (Settings write permission) who signs in through it',
  validation_error: 'Check the name, the expiry date and the permissions.',
  token_expiry_required: 'An API token needs an expiry date.',
  token_expiry_past: 'The expiry date must be in the future.',
  token_expiry_too_far: 'The expiry date can be at most {{days}} days from today.',
  token_scope_exceeds_owner: 'Cannot grant permissions you do not hold: {{permissions}}',
  token_name_taken: 'A token named "{{name}}" already exists',
  token_not_found: 'Token not found: it may already be revoked.',
  token_expired: 'This MCP token has expired: it can no longer use any tool',
  spend_group_not_found: 'That spend group no longer exists.',
  spend_group_name_taken: 'A spend group named "{{name}}" already exists',
  spend_group_cycle: 'A group cannot be its own ancestor',
  spend_group_router_taken: 'Router "{{router}}" already belongs to group "{{group}}"',
  spend_group_router_unsupported: 'Router "{{router}}" is a {{kind}}: only plain routers can join a group',
  spend_limit_not_found: 'Spend limit not found. It may have been deleted.',
  spend_limit_duplicate: 'A limit on this user, model and group already exists.',
  spend_limit_scope_invalid: 'Choose a user, or a model together with a spend group.',
  model_not_found: 'That model no longer exists.',
  router_not_found: 'Router not found',
  experiment_not_found: 'Experiment not found',
  experiment_name_taken: 'An experiment named "{{name}}" already exists',
  invalid_window: "Invalid '{{bound}}' bound: {{value}}",
  usage_read_failed: 'Usage could not be read',
  token_invalid_chars: 'Use only letters, digits, "_" and "-": no spaces or other symbols.',
  token_prefix_required: 'The value must start with "{{prefix}}".',
  token_prefix_reserved: 'This prefix is reserved for other credentials ({{prefixes}}).',
  token_too_short: 'Too short: at least {{min}} characters are needed after "{{prefix}}".',
  token_too_long: 'Too long: at most {{max}} characters in all.',
  token_weak: 'Too predictable: use at least {{distinct}} different characters, no {{run}} equal or consecutive characters in a row, and a random value.',
  token_taken: 'This value is already in use. Choose another one.',
  profile_not_found: 'Profile not found',
  profile_in_use: 'This profile is used by a router: assign another profile to that router first.',
  immutable_builtin_profile: 'Built-in profiles cannot be changed or deleted: clone one first.',
  invalid_kind: 'Unknown profile kind: use routing, optimizer or security.',
  routing_profile_unsupported: 'A routing profile cannot be assigned to an orchestrator: it orders its candidate routers with its own routing policies and ranking algorithm.',
  privacy_requirements_routing_only: 'Privacy requirements apply to routing profiles only.',
  field_not_in_kind: 'Not settings of the {{kind}} profile: {{fields}}',

  // Variants (see `API_ERROR_REASONS`): the precise sentence of a code that has more than one.
  sso_account_not_found: 'Account not found',
  sso_attempt_expired: 'Unknown or expired login attempt: start again',
  sso_provider_refused: 'The identity provider refused the login',
  sso_ticket_invalid: 'Invalid or expired login ticket',
  sso_attribute_missing: 'The directory entry has no "{{attribute}}" attribute',
  sso_userinfo_field_missing: 'The userinfo answer has no "{{field}}" field',
  sso_github_no_email: 'No verified email on the GitHub account',
  sso_tenant_mismatch: 'The ID token belongs to another Microsoft Entra tenant',
  sso_claim_missing: 'The ID token has no {{claim}} claim',
  sso_idp_http: '{{path}} answered HTTP {{status}}',
  sso_idp_http_detail: '{{path}} answered HTTP {{status}}: {{detail}}',
  sso_idp_not_json: '{{path}} did not return JSON',
  sso_discovery_incomplete: 'The discovery document has no {{field}}',
  sso_issuer_mismatch: 'The issuer in the discovery document differs from the configured one',
  sso_token_missing: 'The token endpoint returned no {{token}}',
  sso_id_token_malformed: 'The ID token is malformed',
  sso_id_token_algorithm: 'Unsupported ID token algorithm {{alg}}',
  sso_id_token_signature: 'The ID token signature is not valid',
  sso_id_token_claim: 'The ID token is not valid: the check of its {{claim}} claim failed',
  sso_next_page_foreign: 'The next page link points to another origin',
  sso_directory_starttls: 'Directory configuration: STARTTLS ({{detail}})',
  sso_directory_bind: 'Directory configuration: the bind DN or bind password is refused ({{detail}})',
  sso_directory_user_search: 'Directory configuration: user search ({{detail}})',
  sso_directory_group_search: 'Directory configuration: group search ({{detail}})',
  sso_directory_base_dn: 'Directory configuration: the base DN cannot be read ({{detail}})',
  sso_directory_group_base_dn: 'Directory configuration: the group base DN cannot be read ({{detail}})',
  sso_directory_user_filter: 'Directory configuration: the user filter is not a valid LDAP filter ({{detail}})',
  sso_directory_group_filter: 'Directory configuration: the group filter is not a valid LDAP filter ({{detail}})',
  sso_bind_password_missing: 'Bind password missing',
  sso_idp_unreachable_host: 'Identity provider unreachable ({{host}}): {{cause}}',
  sso_idp_timeout: 'Identity provider unreachable ({{host}}): no answer in {{seconds}} s',
  sso_directory_unreachable: 'Directory unreachable: {{cause}}',
  sso_groups_overage_no_token: 'The user belongs to too many Microsoft Entra groups for the token to list them. In the app registration add the delegated permission GroupMember.Read.All, grant admin consent and add GroupMember.Read.All to the scopes of this sign-in system (Microsoft Graph: no access token)',
  sso_groups_overage_no_answer: 'The user belongs to too many Microsoft Entra groups for the token to list them. In the app registration add the delegated permission GroupMember.Read.All, grant admin consent and add GroupMember.Read.All to the scopes of this sign-in system (Microsoft Graph: no usable answer)',
  sso_domain_rejected: 'The Google Workspace domain "{{domain}}" is not allowed',
  token_scope_required: 'An API token needs a permission scope',
  local_login_no_provider: 'Password login cannot be off now: no sign-in system is active and tested. Enable one and run "Test connection" first',
  local_login_no_admin: 'Password login cannot be off now: no administrator (Settings write permission) can sign in through an active, tested sign-in system. Sign in once as one first',
  spend_group_parent_not_found: 'Parent group "{{id}}" not found',
  router_id_not_found: 'Router "{{id}}" not found',
  experiment_router_gone: 'A router of the experiment no longer exists',
  spend_limit_scope_model: 'A limit on a model alone is set on the model. Choose a user or a spend group too.',
  spend_limit_scope_group: 'A limit on a group alone is set on the group page. Choose a user or a model too.',
  usage_read_failed_quota: 'Quota consumption could not be read',
  usage_read_failed_storage: 'Usage storage could not be read',
} as const;
export type ApiErrorMessageCode = keyof typeof API_ERROR_MESSAGES;

/**
 * Variant → code. The answer carries the code in `error` (what programs compare) and the variant in
 * `reason`, only when its sentence is not the one of the code; a client translates `reason ?? error`.
 */
export const API_ERROR_REASONS = {
  sso_account_not_found: 'sso_failed',
  sso_attempt_expired: 'sso_failed',
  sso_provider_refused: 'sso_failed',
  sso_ticket_invalid: 'sso_failed',
  sso_attribute_missing: 'sso_failed',
  sso_userinfo_field_missing: 'sso_failed',
  sso_github_no_email: 'sso_failed',
  sso_tenant_mismatch: 'sso_failed',
  sso_claim_missing: 'sso_failed',
  sso_idp_http: 'sso_failed',
  sso_idp_http_detail: 'sso_failed',
  sso_idp_not_json: 'sso_failed',
  sso_discovery_incomplete: 'sso_failed',
  sso_issuer_mismatch: 'sso_failed',
  sso_token_missing: 'sso_failed',
  sso_id_token_malformed: 'sso_failed',
  sso_id_token_algorithm: 'sso_failed',
  sso_id_token_signature: 'sso_failed',
  sso_id_token_claim: 'sso_failed',
  sso_next_page_foreign: 'sso_failed',
  sso_directory_starttls: 'sso_failed',
  sso_directory_bind: 'sso_failed',
  sso_directory_user_search: 'sso_failed',
  sso_directory_group_search: 'sso_failed',
  sso_directory_base_dn: 'sso_failed',
  sso_directory_group_base_dn: 'sso_failed',
  sso_directory_user_filter: 'sso_failed',
  sso_directory_group_filter: 'sso_failed',
  sso_bind_password_missing: 'sso_failed',
  sso_idp_unreachable_host: 'sso_unreachable',
  sso_idp_timeout: 'sso_unreachable',
  sso_directory_unreachable: 'sso_unreachable',
  sso_groups_overage_no_token: 'sso_groups_overage',
  sso_groups_overage_no_answer: 'sso_groups_overage',
  sso_domain_rejected: 'sso_domain_not_allowed',
  token_scope_required: 'validation_error',
  local_login_no_provider: 'local_login_unsafe',
  local_login_no_admin: 'local_login_unsafe',
  spend_group_parent_not_found: 'spend_group_not_found',
  router_id_not_found: 'router_not_found',
  experiment_router_gone: 'router_not_found',
  spend_limit_scope_model: 'spend_limit_scope_invalid',
  spend_limit_scope_group: 'spend_limit_scope_invalid',
  usage_read_failed_quota: 'usage_read_failed',
  usage_read_failed_storage: 'usage_read_failed',
} as const satisfies Partial<Record<ApiErrorMessageCode, ApiErrorMessageCode>>;
export type ApiErrorReason = keyof typeof API_ERROR_REASONS;

/** Codes whose routes still write their own sentence, without `params`: the list only gets shorter. */
export const LEGACY_API_ERROR_CODES = [
  'validation_failed',
  'model_not_selectable',
  'exceptions_not_supported',
  'exception_target_not_in_router',
  'exception_duplicate_match',
  'exception_not_found',
  'optimizer_runtime_unavailable',
  'timeline_entry_not_found',
  'connection_without_catalog',
  'router_name_taken',
  'config_transfer_busy',
  'config_credential_unreadable',
  'config_import_unsupported',
  'config_import_bad_passphrase',
  'config_import_stale',
  'config_import_failed',
  'config_backup_failed',
  'payload_too_large',
  'id_taken',
  'token_in_use',
  'slug_taken',
  'sso_device_denied',
  'mcp_server_not_found',
  'mcp_server_exists',
  'mcp_server_unreachable',
  'mcp_server_oauth_required',
  'mcp_server_oauth_not_configured',
  'mcp_server_oauth_discovery_failed',
  'mcp_server_oauth_client_required',
  'mcp_stdio_unsupported_platform',
  'mcp_gateway_not_found',
  'mcp_gateway_exists',
  'mcp_gateway_secret_not_found',
  'mcp_gateway_tool_not_on_server',
  'mcp_gateway_open_unconfirmed',
  'mcp_catalog_entry_not_found',
  'router_has_no_token',
  'integration_not_found',
  'integration_exists',
  'security_disable_unconfirmed',
  'data_loss_unconfirmed',
  'oauth_token_whitespace',
  'mcp_oauth_unsupported',
] as const;
export type ApiErrorCode = Exclude<ApiErrorMessageCode, ApiErrorReason> | (typeof LEGACY_API_ERROR_CODES)[number];

export const API_ERROR_CODES: readonly ApiErrorCode[] = [
  ...(Object.keys(API_ERROR_MESSAGES).filter((k) => !Object.prototype.hasOwnProperty.call(API_ERROR_REASONS, k)) as ApiErrorCode[]),
  ...LEGACY_API_ERROR_CODES,
];

/** The 401 codes that end the dashboard session; any other 401 code is about a credential the user just typed. */
export const SESSION_ENDED_CODES: readonly ApiErrorCode[] = ['unauthorized', 'account_suspended'];

type Placeholders<S extends string> = S extends `${string}{{${infer P}}}${infer R}` ? P | Placeholders<R> : never;
/** Parameter names of a catalog code, read from its sentence. */
export type ApiErrorPlaceholder<C extends ApiErrorMessageCode> = Placeholders<(typeof API_ERROR_MESSAGES)[C]>;
export type ApiErrorParams = Record<string, string | number>;

export interface ApiErrorField {
  path: string;
  message: string;
  /** `model_not_selectable` only: the refused model and why, so a client can say it in its own words. */
  modelId?: string;
  status?: import('./config.js').ModelStatus;
}
export interface ApiErrorBody {
  error: ApiErrorCode | (string & {});
  message: string;
  /** Variant of the code, when the sentence is not the one of the code (`API_ERROR_REASONS`). */
  reason?: string;
  /** Values of the catalog sentence; present (also empty) only on the routes converted to the catalog. */
  params?: ApiErrorParams;
  fields?: ApiErrorField[];
}
