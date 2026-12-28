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
  sso_groups_overage: 'The user belongs to too many Microsoft Entra groups for the token to list them. In the app registration add the delegated permission GroupMember.Read.All, grant admin consent and add GroupMember.Read.All to the scopes of this sign-in system (Microsoft Graph: {{reason}})',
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
} as const;
export type ApiErrorMessageCode = keyof typeof API_ERROR_MESSAGES;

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
  'usage_read_failed',
  'connection_without_catalog',
  'spend_group_not_found',
  'spend_group_name_taken',
  'spend_group_cycle',
  'spend_group_router_taken',
  'spend_group_router_unsupported',
  'spend_limit_not_found',
  'spend_limit_duplicate',
  'spend_limit_scope_invalid',
  'model_not_found',
  'router_not_found',
  'router_name_taken',
  'experiment_not_found',
  'experiment_name_taken',
  'profile_not_found',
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
  'routing_profile_unsupported',
  'mcp_oauth_unsupported',
  'token_invalid_chars',
  'token_prefix_required',
  'token_prefix_reserved',
  'token_too_short',
  'token_too_long',
  'token_weak',
  'token_taken',
] as const;
export type ApiErrorCode = ApiErrorMessageCode | (typeof LEGACY_API_ERROR_CODES)[number];

export const API_ERROR_CODES: readonly ApiErrorCode[] = [
  ...(Object.keys(API_ERROR_MESSAGES) as ApiErrorMessageCode[]),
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
  /** Values of the catalog sentence; present (also empty) only on the routes converted to the catalog. */
  params?: ApiErrorParams;
  fields?: ApiErrorField[];
}
