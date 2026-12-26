import { randomUUID } from 'node:crypto';
import { v4 as uuidv4 } from 'uuid';
import type { ProviderConnection } from '@routerly/shared';
import { suggestConnectionLabel, isConnectionLabelTaken } from '@routerly/shared';
import { encryptCredential } from '../../lib/crypto-cred.js';
import { readConfig, updateConfig } from '../config/loader.js';
import { jwtExpMs } from './openai-oauth.js';

// Device-code login against OpenAI's Codex OAuth client (same flow as `codex login --device-auth`).
// Spec: github.com/openai/codex codex-rs/login/src/device_code_auth.rs (checked 2026-11-09).
const ISSUER = 'https://auth.openai.com';
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const MAX_SESSIONS = 20;

export type LoginStatus = 'pending' | 'completed' | 'expired' | 'denied' | 'cancelled' | 'error';

export interface LoginSnapshot {
  loginId: string;
  status: LoginStatus;
  verificationUrl: string;
  userCode: string;
  expiresAt: string;
  interval: number;
  connectionId?: string;
  error?: string;
}

interface Session extends LoginSnapshot {
  deviceAuthId: string;
  label: string | undefined;
  target: string | undefined; // existing connection to re-authenticate
  nextPollAt: number;
}

const sessions = new Map<string, Session>();

const snapshot = ({ deviceAuthId: _d, label: _l, target: _t, nextPollAt: _n, ...pub }: Session): LoginSnapshot => pub;

function purge(): void {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (s.status !== 'pending' && now - Date.parse(s.expiresAt) > 600_000) sessions.delete(id);
  }
  while (sessions.size >= MAX_SESSIONS) sessions.delete(sessions.keys().next().value as string);
}

async function postJson(path: string, body: unknown): Promise<Response> {
  return fetch(`${ISSUER}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export async function startOpenAILogin(opts: { label?: string | undefined; connectionId?: string | undefined }): Promise<LoginSnapshot> {
  if (opts.connectionId) {
    const c = (await readConfig('connections')).find((x) => x.id === opts.connectionId);
    if (!c || c.providerId !== 'openai-oauth') throw Object.assign(new Error('connection not found or not openai-oauth'), { statusCode: 404 });
  }
  const res = await postJson('/api/accounts/deviceauth/usercode', { client_id: CLIENT_ID });
  if (res.status === 404) throw Object.assign(new Error('OpenAI device login is not enabled for this client'), { statusCode: 502 });
  if (!res.ok) throw Object.assign(new Error(`OpenAI device login request failed: HTTP ${res.status}`), { statusCode: 502 });
  const d = (await res.json()) as Record<string, unknown>;
  const deviceAuthId = String(d['device_auth_id'] ?? '');
  const userCode = String(d['user_code'] ?? d['usercode'] ?? '');
  if (!deviceAuthId || !userCode) throw Object.assign(new Error('OpenAI device login: malformed response'), { statusCode: 502 });
  const interval = Math.max(1, Number.parseInt(String(d['interval'] ?? '5'), 10) || 5);
  const expiresAtMs = Date.parse(String(d['expires_at'] ?? '')) || Date.now() + 15 * 60_000;
  purge();
  const s: Session = {
    loginId: randomUUID(), status: 'pending', verificationUrl: `${ISSUER}/codex/device`, userCode,
    expiresAt: new Date(expiresAtMs).toISOString(), interval, deviceAuthId,
    label: opts.label, target: opts.connectionId, nextPollAt: 0,
  };
  sessions.set(s.loginId, s);
  return snapshot(s);
}

async function complete(s: Session, grant: Record<string, unknown>): Promise<void> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: String(grant['authorization_code'] ?? ''),
    redirect_uri: `${ISSUER}/deviceauth/callback`,
    client_id: CLIENT_ID,
    code_verifier: String(grant['code_verifier'] ?? ''),
  });
  const res = await fetch(`${ISSUER}/oauth/token`, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString(),
  });
  if (!res.ok) throw new Error(`token exchange failed: HTTP ${res.status}`);
  const t = (await res.json()) as Record<string, unknown>;
  const access = t['access_token'];
  const refresh = t['refresh_token'];
  if (typeof access !== 'string' || typeof refresh !== 'string') throw new Error('token exchange returned incomplete credentials');
  const oauth = { oauthEnc: encryptCredential(access), refreshEnc: encryptCredential(refresh), expiresAt: jwtExpMs(access) };

  // Under the file lock: the label and the target are checked against the list being written.
  let connectionId!: string;
  await updateConfig('connections', (connections) => {
    const prev = s.target ? connections.find((c) => c.id === s.target) : undefined;
    if (prev) {
      if (prev.providerId !== 'openai-oauth') throw new Error('connection is no longer openai-oauth');
      // Re-authentication replaces only this connection's pair; a file reference would win over it.
      const { authFilePath: _drop, ...rest } = prev.credentials as Record<string, unknown>;
      connectionId = prev.id;
      return connections.map((c) => (c === prev ? { ...prev, credentials: { ...rest, ...oauth } } as ProviderConnection : c));
    }
    const wanted = s.label?.trim();
    if (wanted && isConnectionLabelTaken(wanted, connections.map((c) => c.label))) throw new Error(`label "${wanted}" is already used by another connection`);
    const label = wanted || suggestConnectionLabel('openai-oauth', 'OpenAI (OAuth)', connections.map((c) => c.label));
    const conn = { id: uuidv4(), providerId: 'openai-oauth', providerName: 'OpenAI (OAuth)', label, credentials: oauth } as unknown as ProviderConnection;
    connectionId = conn.id;
    return [...connections, conn];
  });
  s.connectionId = connectionId;
}

/** One on-demand poll, at most once per `interval`. Never returns tokens. */
export async function pollOpenAILogin(loginId: string): Promise<LoginSnapshot | undefined> {
  const s = sessions.get(loginId);
  if (!s) return undefined;
  if (s.status !== 'pending') return snapshot(s);
  if (Date.now() > Date.parse(s.expiresAt)) { s.status = 'expired'; return snapshot(s); }
  if (Date.now() < s.nextPollAt) return snapshot(s);
  s.nextPollAt = Date.now() + s.interval * 1000;
  try {
    const res = await postJson('/api/accounts/deviceauth/token', { device_auth_id: s.deviceAuthId, user_code: s.userCode });
    if (res.status === 403 || res.status === 404) return snapshot(s);
    if (res.status === 400 || res.status === 401 || res.status === 410) { s.status = 'denied'; s.error = `authorization refused or code expired (HTTP ${res.status})`; return snapshot(s); }
    if (!res.ok) { s.status = 'error'; s.error = `OpenAI device login failed: HTTP ${res.status}`; return snapshot(s); }
    await complete(s, (await res.json()) as Record<string, unknown>);
    s.status = 'completed';
  } catch (err) {
    s.status = 'error';
    s.error = err instanceof Error ? err.message : String(err);
  }
  return snapshot(s);
}

export function cancelOpenAILogin(loginId: string): LoginSnapshot | undefined {
  const s = sessions.get(loginId);
  if (!s) return undefined;
  if (s.status === 'pending') s.status = 'cancelled';
  return snapshot(s);
}

/** test hook */
export const _resetLoginSessions = (): void => sessions.clear();
