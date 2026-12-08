// ─── Router / experiment token format: one rule for every surface ─────────────
// The service validates a manually entered token with it, the generator checks
// its own output against it, and the CLI and dashboard can show the same answer
// before sending. Browser-safe: no node imports.

import { ACCESS_TOKEN_PREFIX } from './types/access-tokens.js';
import { MCP_GATEWAY_SECRET_PREFIX } from './types/mcp-gateway.js';

/** A router or experiment token starts with this; the longer prefixes below belong to other credentials. */
export const ROUTER_TOKEN_PREFIX = 'sk-rt-';
/** Per-request keys the MCP tools use to call the management API in-process (service `management-client.ts`). */
export const INTERNAL_KEY_PREFIX = 'sk-rt-int-';
/** The prefix decides how a bearer is authenticated, so a router token may not start with another credential's. */
export const ROUTER_TOKEN_RESERVED_PREFIXES = [ACCESS_TOKEN_PREFIX.mcp, ACCESS_TOKEN_PREFIX.api, MCP_GATEWAY_SECRET_PREFIX, INTERNAL_KEY_PREFIX] as const;
export const ROUTER_TOKEN_MIN_BODY = 32;
export const ROUTER_TOKEN_MAX_LENGTH = 128;
export const ROUTER_TOKEN_MIN_ENTROPY_BITS = 96;
export const ROUTER_TOKEN_MIN_DISTINCT = 10;
/** Longest allowed run of equal or consecutive (ascending or descending) characters. */
export const ROUTER_TOKEN_MAX_RUN = 5;

export type RouterTokenIssue = 'token_invalid_chars' | 'token_prefix_required' | 'token_prefix_reserved' | 'token_too_short' | 'token_too_long' | 'token_weak';

/** Constant per code: an error never repeats the value the user typed. `token_taken` never says who holds the value. */
export const ROUTER_TOKEN_ISSUE_MESSAGE: Record<RouterTokenIssue | 'token_taken', string> = {
  token_invalid_chars: 'The token may contain only letters, digits, "_" and "-".',
  token_prefix_required: `The token must start with "${ROUTER_TOKEN_PREFIX}".`,
  token_prefix_reserved: `The token starts with a prefix reserved for other credentials (${ROUTER_TOKEN_RESERVED_PREFIXES.join(', ')}).`,
  token_too_short: `The token needs at least ${ROUTER_TOKEN_MIN_BODY} characters after "${ROUTER_TOKEN_PREFIX}".`,
  token_too_long: `The token may be at most ${ROUTER_TOKEN_MAX_LENGTH} characters long.`,
  token_weak: `The token is too predictable: use at least ${ROUTER_TOKEN_MIN_DISTINCT} different characters, no runs of ${ROUTER_TOKEN_MAX_RUN + 1} equal or consecutive characters, and enough randomness (${ROUTER_TOKEN_MIN_ENTROPY_BITS} bits).`,
  token_taken: 'This token value is already in use. Choose another one.',
};

/** Estimated Shannon entropy of the whole string, in bits (per-character entropy x length). */
function entropyBits(s: string): number {
  const counts = new Map<string, number>();
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
  let perChar = 0;
  for (const n of counts.values()) perChar -= (n / s.length) * Math.log2(n / s.length);
  return perChar * s.length;
}

function longestRun(s: string): number {
  let longest = 1, equal = 1, up = 1, down = 1;
  for (let i = 1; i < s.length; i++) {
    const d = s.charCodeAt(i) - s.charCodeAt(i - 1);
    equal = d === 0 ? equal + 1 : 1;
    up = d === 1 ? up + 1 : 1;
    down = d === -1 ? down + 1 : 1;
    longest = Math.max(longest, equal, up, down);
  }
  return longest;
}

/**
 * The first rule a token value breaks, or null when it is valid. The caller trims
 * the value first (outer spaces are not part of a token); inner spaces are invalid.
 */
export function routerTokenIssue(value: string): RouterTokenIssue | null {
  if (!/^[A-Za-z0-9_-]*$/.test(value)) return 'token_invalid_chars';
  if (!value.startsWith(ROUTER_TOKEN_PREFIX)) return 'token_prefix_required';
  if (ROUTER_TOKEN_RESERVED_PREFIXES.some(p => value.startsWith(p))) return 'token_prefix_reserved';
  if (value.length > ROUTER_TOKEN_MAX_LENGTH) return 'token_too_long';
  const body = value.slice(ROUTER_TOKEN_PREFIX.length);
  if (body.length < ROUTER_TOKEN_MIN_BODY) return 'token_too_short';
  if (new Set(body).size < ROUTER_TOKEN_MIN_DISTINCT || longestRun(body) > ROUTER_TOKEN_MAX_RUN || entropyBits(body) < ROUTER_TOKEN_MIN_ENTROPY_BITS) return 'token_weak';
  return null;
}
