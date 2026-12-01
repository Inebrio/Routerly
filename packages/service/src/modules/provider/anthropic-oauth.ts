import Anthropic from '@anthropic-ai/sdk';
import type { ModelConfig, ProviderConnection } from '@routerly/shared';
import { AnthropicAdapter } from './anthropic.js';
import { decryptCredential, encryptCredential } from '../../lib/crypto-cred.js';
import { readConfig, writeConfig } from '../config/loader.js';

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
  const accessToken = data['access_token'] as string;
  const newRefreshToken = (data['refresh_token'] as string | undefined) ?? refreshToken;
  // expires_in missing → unknown expiry, sentinel 0 (not Date.now(): that would read as
  // "already expired" on the very next check and force-refresh every request).
  const expiresInRaw = data['expires_in'] as number | undefined;
  const expiresAt = typeof expiresInRaw === 'number' ? Date.now() + expiresInRaw * 1000 : 0;
  return { accessToken, refreshToken: newRefreshToken, expiresAt };
}

/**
 * Decrypts the stored access token for an anthropic-oauth connection, refusing to run
 * unless the 'provider-oauth' module is enabled, and refreshing it (and persisting the
 * refreshed credential) if it's within 5 minutes of expiry. Unknown expiry (`expiresAt <= 0`)
 * is treated as "don't force a refresh", mirroring the `exp > 0` guard in
 * openaiOAuthForward.ts's resolveCodexToken.
 */
export async function resolveAnthropicOAuthCredential(connection: ProviderConnection): Promise<string> {
  const creds = connection.credentials as { oauthEnc?: string; refreshEnc?: string; expiresAt?: number; apiKey?: string };
  if (!creds.oauthEnc) {
    // Legacy/migrated connections keep a static bearer in apiKey; no refresh.
    if (typeof creds.apiKey === 'string' && creds.apiKey) return creds.apiKey;
    throw new Error('oauth connection missing encrypted credentials');
  }
  // A `claude setup-token` token is long-lived and comes without refresh token or expiry
  // (the connection stores only oauthEnc): use it as-is, there is nothing to refresh.
  if (!creds.refreshEnc || typeof creds.expiresAt !== 'number') return decryptCredential(creds.oauthEnc);
  const accessToken = decryptCredential(creds.oauthEnc);

  if (creds.expiresAt <= 0 || Date.now() < creds.expiresAt - REFRESH_BUFFER_MS) {
    return accessToken;
  }

  const refreshed = await refreshAnthropicOAuthToken(decryptCredential(creds.refreshEnc));

  const connections = (await readConfig('connections')) ?? [];
  const index = connections.findIndex((c) => c.id === connection.id);
  if (index !== -1) {
    connections[index] = {
      ...connections[index]!,
      credentials: {
        ...connections[index]!.credentials,
        oauthEnc: encryptCredential(refreshed.accessToken),
        refreshEnc: encryptCredential(refreshed.refreshToken),
        expiresAt: refreshed.expiresAt,
      },
    };
    await writeConfig('connections', connections);
  }

  return refreshed.accessToken;
}
