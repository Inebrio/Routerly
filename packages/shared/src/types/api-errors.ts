/**
 * Stable machine-readable codes of the management API error contract
 * (`{ error, message, fields? }`, see ARCHITECTURE.md §4). Codes already used by
 * clients are kept; new areas add theirs here so CLI and dashboard share them.
 */
export const API_ERROR_CODES = [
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
  'authorization_expired',
  'github_unreachable',
  'spend_group_not_found',
  'spend_group_name_taken',
  'spend_group_cycle',
  'spend_group_router_taken',
  'spend_group_router_unsupported',
  'router_not_found',
  'profile_not_found',
  'sso_disabled',
  'sso_failed',
  'sso_no_group',
  'sso_managed',
  'sso_unreachable',
  'sso_invalid_credentials',
  'sso_reauth_required',
  'account_suspended',
  'rate_limited',
  'sso_busy',
  'config_transfer_busy',
  'config_credential_unreadable',
  'sso_provider_exists',
  'sso_provider_not_found',
  'sso_identity_locked',
  'sso_domain_not_allowed',
  'sso_groups_overage',
  'sso_api_moved',
  'sso_device_login_off',
  'sso_device_expired',
  'sso_device_pending',
  'sso_device_slow_down',
  'sso_device_denied',
  'sso_device_provider_mismatch',
  'sso_device_unconfirmed',
  'local_login_disabled',
  'local_login_unsafe',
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
  'api_key_required',
  'routing_profile_unsupported',
  'revision_conflict',
  'mcp_oauth_unsupported',
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export interface ApiErrorField {
  path: string;
  message: string;
  /** `model_not_selectable` only: the refused model and why, so a client can say it in its own words. */
  modelId?: string;
  status?: import('./config.js').ModelStatus;
}
export interface ApiErrorBody { error: ApiErrorCode | (string & {}); message: string; fields?: ApiErrorField[] }
