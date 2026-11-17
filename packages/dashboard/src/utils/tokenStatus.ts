import { ACCESS_TOKEN_WARN_DAYS } from '@routerly/shared';

export type TokenExpiryState = 'none' | 'ok' | 'soon' | 'expired';

/** Where a token stands against its expiry: none (never expires), ok, soon (within the warning window), expired. */
export function tokenExpiryState(expiresAt: string | undefined, now = Date.now()): TokenExpiryState {
  if (!expiresAt) return 'none';
  const left = new Date(expiresAt).getTime() - now;
  if (left <= 0) return 'expired';
  return left <= ACCESS_TOKEN_WARN_DAYS * 86_400_000 ? 'soon' : 'ok';
}
