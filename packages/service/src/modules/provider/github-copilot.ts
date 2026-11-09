import type { ProviderConnection } from '@routerly/shared';
import { OpenAIAdapter } from './openai.js';
import type { CallOptions } from './passthrough.js';
import { decryptCredential } from '../../lib/crypto-cred.js';

// ─── GitHub Copilot ─────────────────────────────────────────────────────────
// The Copilot API is not publicly documented by GitHub; endpoints and headers follow the
// sources listed in .claude/specs/ROUT-655/plan.md (verified live in the UAT).
// The long-lived credential is a GitHub OAuth token (device flow, stored encrypted as
// `oauthEnc`). The short-lived Copilot token obtained from it lives in memory only.

// Public OAuth client id of the GitHub Copilot plugin for VS Code (not a Routerly secret).
const GITHUB_CLIENT_ID = 'Iv1.b507a08c87ecfe98';
const DEVICE_CODE_URL = 'https://github.com/login/device/code';
const ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const COPILOT_TOKEN_URL = 'https://api.github.com/copilot_internal/v2/token';
const DEFAULT_API_BASE = 'https://api.githubcopilot.com';
const REFRESH_BUFFER_MS = 300_000;
const TIMEOUT_MS = 15_000;

// Identify the editor integration toward Copilot (required by the upstream). These headers
// concern the Routerly→Copilot hop only; client request/response payloads are untouched.
const EDITOR_HEADERS: Record<string, string> = {
  'Editor-Version': 'vscode/1.100.0',
  'Editor-Plugin-Version': 'copilot-chat/0.26.7',
  'Copilot-Integration-Id': 'vscode-chat',
  'User-Agent': 'GitHubCopilotChat/0.26.7',
};

export const COPILOT_REAUTH_MESSAGE =
  'GitHub authorization expired or revoked: re-authorize the github-copilot connection';

export class GithubCopilotAdapter extends OpenAIAdapter {
  protected override requestOptions(opts?: CallOptions): { headers: Record<string, string | null> } {
    const base = super.requestOptions(opts);
    return { headers: { ...base.headers, ...EDITOR_HEADERS } };
  }
}

// ── Device flow ──────────────────────────────────────────────────────────────

export interface DeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  expiresIn: number;
  interval: number;
}

async function postForm(url: string, body: Record<string, string>): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`github request failed: HTTP ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}

export async function startCopilotDeviceFlow(): Promise<DeviceCode> {
  const d = await postForm(DEVICE_CODE_URL, { client_id: GITHUB_CLIENT_ID, scope: 'read:user' });
  return {
    deviceCode: String(d['device_code']),
    userCode: String(d['user_code']),
    verificationUri: String(d['verification_uri']),
    expiresIn: Number(d['expires_in']),
    interval: Number(d['interval'] ?? 5),
  };
}

export type DevicePoll =
  | { status: 'pending' | 'slow_down' | 'expired' | 'denied' }
  | { status: 'authorized'; accessToken: string };

export async function pollCopilotDeviceFlow(deviceCode: string): Promise<DevicePoll> {
  const d = await postForm(ACCESS_TOKEN_URL, {
    client_id: GITHUB_CLIENT_ID,
    device_code: deviceCode,
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  });
  if (typeof d['access_token'] === 'string') return { status: 'authorized', accessToken: d['access_token'] };
  switch (d['error']) {
    case 'authorization_pending': return { status: 'pending' };
    case 'slow_down': return { status: 'slow_down' };
    case 'expired_token': return { status: 'expired' };
    case 'access_denied': return { status: 'denied' };
    default: throw new Error(`github device flow failed: ${String(d['error'] ?? 'unknown error')}`);
  }
}

// ── Copilot token exchange (in-memory cache, refreshed 5 min before expiry) ──

interface CopilotSession { token: string; expiresAt: number; apiBase: string }
const sessions = new Map<string, CopilotSession>();

/** Test hook: forget every cached Copilot token. */
export function clearCopilotSessions(): void { sessions.clear(); }

function validApiBase(value: unknown): string {
  try {
    const u = new URL(String(value));
    if (u.protocol === 'https:' && (u.hostname === 'githubcopilot.com' || u.hostname.endsWith('.githubcopilot.com'))) {
      return u.origin;
    }
  } catch { /* fall through */ }
  return DEFAULT_API_BASE;
}

export async function resolveGithubCopilotCredential(
  connection: ProviderConnection,
): Promise<{ token: string; apiBase: string }> {
  const cached = sessions.get(connection.id);
  if (cached && Date.now() < cached.expiresAt - REFRESH_BUFFER_MS) return cached;

  const creds = connection.credentials as { oauthEnc?: string };
  if (!creds.oauthEnc) throw new Error('github-copilot connection has no GitHub authorization: authorize it first');
  const res = await fetch(COPILOT_TOKEN_URL, {
    headers: { Accept: 'application/json', Authorization: `token ${decryptCredential(creds.oauthEnc)}`, ...EDITOR_HEADERS },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (res.status === 401 || res.status === 403 || res.status === 404) {
    sessions.delete(connection.id);
    throw new Error(`${COPILOT_REAUTH_MESSAGE} (HTTP ${res.status}; the account may also lack a Copilot subscription)`);
  }
  if (!res.ok) throw new Error(`github copilot token exchange failed: HTTP ${res.status}`);
  const data = (await res.json()) as { token?: string; expires_at?: number; endpoints?: { api?: string } };
  if (!data.token) throw new Error('github copilot token exchange returned no token');
  const session: CopilotSession = {
    token: data.token,
    expiresAt: (data.expires_at ?? 0) * 1000,
    apiBase: validApiBase(data.endpoints?.api),
  };
  sessions.set(connection.id, session);
  return session;
}

/** Model ids available to the authorized account (`GET {api}/models`). */
export async function listCopilotModels(connection: ProviderConnection): Promise<string[]> {
  const { token, apiBase } = await resolveGithubCopilotCredential(connection);
  const res = await fetch(`${connection.endpoint || apiBase}/models`, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, ...EDITOR_HEADERS },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`github copilot models failed: HTTP ${res.status}`);
  const data = (await res.json()) as { data?: Array<{ id?: string }> };
  return (data.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === 'string');
}
