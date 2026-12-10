import type { ProviderConnection } from '@routerly/shared';
import { resolveAnthropicOAuthCredential } from '../provider/anthropic-oauth.js';
import { QuotaReadError, type QuotaReader } from './provider-read.js';
import type { ReaderReading } from './provider-quota.js';

/**
 * Anthropic subscription usage (`GET /api/oauth/usage`, ROUT-1377). Not a documented API: the shape and
 * the `user:profile` scope it asks for come from public sources (docs/reference/quota-sources.md).
 */

/** `five_hour` and `seven_day[_<family>]` named as the unified headers name them; any other key is ignored. */
function windowOf(key: string): string | undefined {
  if (key === 'five_hour') return 'unified-5h';
  if (key === 'seven_day') return 'unified-7d';
  const family = /^seven_day_(opus|sonnet|haiku|fable)$/.exec(key)?.[1];
  return family && `unified-7d_${family}`;
}

/** A known window out of shape refuses the whole answer, and so does an answer with no window at all. */
function parse(body: unknown): ReaderReading[] {
  const windows = Object.entries(body as object).flatMap(([key, value]) => {
    const window = windowOf(key);
    if (!window || value === null) return [];
    const { utilization, resets_at: resetsAt } = value as { utilization?: unknown; resets_at?: unknown };
    if (typeof utilization !== 'number' || utilization < 0 || utilization > 100
      || (resetsAt != null && (typeof resetsAt !== 'string' || Number.isNaN(Date.parse(resetsAt))))) {
      throw new QuotaReadError('invalid_response');
    }
    return [{ window, unit: 'percent' as const, limit: 100, used: utilization, ...(resetsAt != null ? { resetsAt: resetsAt as string } : {}) }];
  });
  if (!windows.length) throw new QuotaReadError('invalid_response');
  return windows;
}

/** The error body is only searched for the scope refusal, never logged or kept. */
async function failure(res: Response): Promise<QuotaReadError> {
  if (res.status === 403 && /oauth_scope_insufficient|user:profile/.test(await res.text())) return new QuotaReadError('scope');
  if (!res.bodyUsed) await res.body?.cancel();
  if (res.status === 401 || res.status === 403) return new QuotaReadError('auth');
  if (res.status === 429) return new QuotaReadError('rate_limited');
  return new QuotaReadError(res.status >= 500 ? 'network' : 'invalid_response');
}

export const anthropicQuotaReader: QuotaReader = {
  supports: (connection: ProviderConnection) => connection.providerId === 'anthropic-oauth',

  async read(connection, signal) {
    // Where the token already goes for inference.
    const url = `${(connection.endpoint || 'https://api.anthropic.com').replace(/\/+$/, '')}/api/oauth/usage`;
    const bearer = (rejected?: string) => resolveAnthropicOAuthCredential(connection, rejected !== undefined ? { rejected } : {})
      .catch(() => { throw new QuotaReadError('auth'); });
    const get = (token: string) => fetch(url, {
      headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20' },
      redirect: 'error', // the token never follows a redirect
      signal,
    });

    const token = await bearer();
    let res = await get(token);
    if (res.status === 401 && connection.credentials['refreshEnc']) {
      await res.body?.cancel();
      res = await get(await bearer(token));
    }
    if (!res.ok) throw await failure(res);
    return parse(await res.json());
  },
};
