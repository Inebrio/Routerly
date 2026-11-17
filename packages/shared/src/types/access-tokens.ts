// ─── Personal access tokens: shared constants and error codes ────────────────
// One place for the values the service enforces and every surface (CLI,
// dashboard, docs) shows, so they cannot drift apart.

import type { AccessToken } from './config.js';

export type TokenAudience = AccessToken['audience'];

/** Raw-token prefixes. The prefix decides the audience; `sk-rt-` alone is a router token. */
export const ACCESS_TOKEN_PREFIX: Record<TokenAudience, string> = {
  mcp: 'sk-rt-mcp-',
  api: 'sk-rt-api-',
};

/** Longest validity of an `api` token, in days. */
export const API_TOKEN_MAX_DAYS = 365;
/** Tokens expiring within this window are flagged in the log and the dashboard. */
export const ACCESS_TOKEN_WARN_DAYS = 7;

/** Error codes of the token routes (contract: `{ error, message, fields? }`). */
export const TOKEN_ERROR_CODES = [
  'validation_error',
  'token_expiry_required',
  'token_expiry_past',
  'token_expiry_too_far',
  'token_scope_exceeds_owner',
  'token_scope_not_allowed',
  'token_name_taken',
  'token_not_found',
  'user_not_found',
  'token_forbidden_for_api_token',
] as const;
export type TokenErrorCode = (typeof TOKEN_ERROR_CODES)[number];

/** Permission area (`model:read` → `model`): the grouping used wherever permissions are listed. */
export const permissionArea = (permission: string): string => permission.split(':')[0] ?? permission;

/** Scope presets offered by the dashboard and the CLI, resolved against the permissions the owner holds. */
export const SCOPE_PRESETS = ['read-only', 'full'] as const;
export type ScopePreset = (typeof SCOPE_PRESETS)[number];
export const scopeFromPreset = (preset: ScopePreset, held: readonly string[]): string[] =>
  preset === 'full' ? [...held] : held.filter((p) => p.endsWith(':read'));
