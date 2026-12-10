import Anthropic from '@anthropic-ai/sdk';
import type { ModelConfig, ProviderConnection } from '@routerly/shared';
import { AnthropicAdapter } from './anthropic.js';
import { decryptCredential, encryptCredential } from '../../lib/crypto-cred.js';
import { readConfig, updateConfig } from '../config/loader.js';

const OAUTH_BETA = 'oauth-2025-04-20';
/**
 * Subscription tokens on the 5.x models (sonnet/opus 5.5) answer 429 rate_limit_error "Error" unless the
 * FIRST system block is the Claude Code identity (bisect ROUT-936, 27/11: identity first = 200; identity
 * after the caller's system, beta/x-app/user-agent headers alone = 429; cache_control, adaptive thinking
 * and effort are accepted). Haiku 4.5 accepts both shapes.
 */
export const CLAUDE_CODE_IDENTITY = "You are Claude Code, Anthropic's official CLI for Claude.";

/** Puts the Claude Code identity as first system block, keeping the caller's system after it. No-op if already first. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
export function withClaudeCodeIdentity(system: any): any[] {
  const blocks = system === undefined || system === null || system === ''
    ? []
    : typeof system === 'string' ? [{ type: 'text', text: system }] : [...system];
  const first = blocks[0]?.text;
  if (typeof first === 'string' && first.startsWith(CLAUDE_CODE_IDENTITY)) return blocks;
  return [{ type: 'text', text: CLAUDE_CODE_IDENTITY }, ...blocks];
}

export class AnthropicOAuthAdapter extends AnthropicAdapter {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  protected override finalizeParams(params: any): void {
    params.system = withClaudeCodeIdentity(params.system);
  }

  protected override getClient(model: ModelConfig): Anthropic {
    return new Anthropic({
      authToken: model.apiKey ?? '',
      baseURL: model.endpoint || 'https://api.anthropic.com',
      timeout: model.timeout ?? 60000,
      maxRetries: 0, // retry/failover is Routerly's job (resilience + candidate loop); SDK retries multiplied the timeout x3
      defaultHeaders: {
        'anthropic-dangerous-direct-browser-access': 'true',
        'anthropic-beta': OAUTH_BETA,
      },
    });
  }
}

// ─── OAuth credential resolution + refresh ──────────────────────────────────
// Client id is Anthropic's own public OAuth client for the official `claude`
// CLI (`claude setup-token`), not a Routerly secret.

const ANTHROPIC_OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const ANTHROPIC_OAUTH_URL_PRIMARY = 'https://platform.claude.com/v1/oauth/token';
const ANTHROPIC_OAUTH_URL_FALLBACK = 'https://console.anthropic.com/v1/oauth/token';
const REFRESH_TIMEOUT_MS = 15_000;
const REFRESH_BUFFER_MS = 300_000; // 5 minutes, mirrors REFRESH_BUFFER_SECONDS in openaiOAuthForward.ts

interface AnthropicOAuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

async function postAnthropicRefresh(url: string, refreshToken: string): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS), // a stalled token endpoint must not hang every request
    body: JSON.stringify({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: ANTHROPIC_OAUTH_CLIENT_ID,
    }),
  });
}

/** Refreshes an Anthropic OAuth access token. Retries once against the console.anthropic.com fallback. */
export async function refreshAnthropicOAuthToken(refreshToken: string): Promise<AnthropicOAuthTokens> {
  let res: Response;
  try {
    res = await postAnthropicRefresh(ANTHROPIC_OAUTH_URL_PRIMARY, refreshToken);
    if (!res.ok) throw new Error(`anthropic oauth refresh failed: HTTP ${res.status}`);
  } catch {
    res = await postAnthropicRefresh(ANTHROPIC_OAUTH_URL_FALLBACK, refreshToken);
    if (!res.ok) throw new Error(`anthropic oauth refresh failed: HTTP ${res.status}`);
  }
  const data = (await res.json()) as Record<string, unknown>;
  const accessToken = data['access_token'];
  if (typeof accessToken !== 'string' || !accessToken) throw new Error('anthropic oauth refresh failed: no access token');
  const newRefreshToken = (data['refresh_token'] as string | undefined) ?? refreshToken;
  // expires_in missing → unknown expiry, sentinel 0 (not Date.now(): that would read as
  // "already expired" on the very next check and force-refresh every request).
  const expiresInRaw = data['expires_in'] as number | undefined;
  const expiresAt = typeof expiresInRaw === 'number' ? Date.now() + expiresInRaw * 1000 : 0;
  return { accessToken, refreshToken: newRefreshToken, expiresAt };
}

type OAuthCredentials = { oauthEnc?: string; refreshEnc?: string; expiresAt?: number; apiKey?: string };

/** A bearer with nothing to refresh: a `claude setup-token` token (`oauthEnc` only) or a legacy/migrated `apiKey`. */
function staticBearer(creds: OAuthCredentials): string {
  if (creds.oauthEnc) return decryptCredential(creds.oauthEnc);
  if (typeof creds.apiKey === 'string' && creds.apiKey) return creds.apiKey;
  throw new Error('oauth connection missing encrypted credentials');
}

/** Unknown expiry (`expiresAt <= 0`) never forces a refresh, as in openaiOAuthForward.ts's resolveCodexToken. */
const expiring = (expiresAt: number) => expiresAt > 0 && Date.now() >= expiresAt - REFRESH_BUFFER_MS;

// shortcut: one refresh at a time per process only (`routerly mcp serve` is another one); a file lock if that bites.
const refreshing = new Map<string, Promise<string>>();

/** Refreshes from the credentials on file, not the caller's copy: the refresh token rotates at every use. */
async function refreshStored(connection: ProviderConnection, rejected: string | undefined): Promise<string> {
  const entry = ((await readConfig('connections')) ?? []).find((c) => c.id === connection.id);
  const stored = (entry ?? connection).credentials as OAuthCredentials;
  if (!stored.oauthEnc || !stored.refreshEnc) return staticBearer(stored);
  const current = decryptCredential(stored.oauthEnc);
  const stillGood = rejected === undefined ? !expiring(stored.expiresAt ?? 0) : current !== rejected;
  if (stillGood) return current;

  const refreshed = await refreshAnthropicOAuthToken(decryptCredential(stored.refreshEnc));

  await updateConfig('connections', (connections) => {
    const index = connections.findIndex((c) => c.id === connection.id);
    // Only the entry still holding the refresh token just spent: credentials changed meanwhile stay.
    if (index === -1 || connections[index]!.credentials['refreshEnc'] !== stored.refreshEnc) return connections;
    const next = [...connections];
    next[index] = {
      ...next[index]!,
      credentials: {
        ...next[index]!.credentials,
        oauthEnc: encryptCredential(refreshed.accessToken),
        refreshEnc: encryptCredential(refreshed.refreshToken),
        expiresAt: refreshed.expiresAt,
      },
    };
    return next;
  });

  return refreshed.accessToken;
}

/**
 * The access token to use for an anthropic-oauth connection. With a refresh token it is refreshed
 * (and saved) when it is within 5 minutes of expiry, or when it is the `rejected` one that just got
 * a 401. Concurrent callers of one connection share a single refresh.
 */
export async function resolveAnthropicOAuthCredential(
  connection: ProviderConnection,
  { rejected }: { rejected?: string } = {},
): Promise<string> {
  const creds = connection.credentials as OAuthCredentials;
  if (!creds.oauthEnc || !creds.refreshEnc || typeof creds.expiresAt !== 'number') return staticBearer(creds);
  if (rejected === undefined && !expiring(creds.expiresAt)) return decryptCredential(creds.oauthEnc);

  const join = (): Promise<string> => {
    let running = refreshing.get(connection.id);
    if (!running) {
      running = refreshStored(connection, rejected).finally(() => refreshing.delete(connection.id));
      refreshing.set(connection.id, running);
    }
    return running;
  };
  const token = await join();
  // The refresh joined was another caller's and gave back the very token refused here: one more round.
  return token === rejected ? join() : token;
}
