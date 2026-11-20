/**
 * Stable machine-readable codes of the management API error contract
 * (`{ error, message, fields? }`, see ARCHITECTURE.md §4). Codes already used by
 * clients are kept; new areas add theirs here so CLI and dashboard share them.
 */
export const API_ERROR_CODES = [
  'validation_failed',
  'exceptions_not_supported',
  'exception_target_not_in_router',
  'exception_duplicate_match',
  'exception_not_found',
  'optimizer_runtime_unavailable',
  'timeline_entry_not_found',
  'connection_without_catalog',
  'sso_disabled',
  'sso_failed',
  'sso_no_group',
  'sso_managed',
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export interface ApiErrorField { path: string; message: string }
export interface ApiErrorBody { error: ApiErrorCode | (string & {}); message: string; fields?: ApiErrorField[] }
