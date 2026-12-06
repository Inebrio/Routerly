import { createHash, randomUUID } from 'node:crypto';
import OpenAI from 'openai';
import type {
  ChatCompletionRequest, ChatCompletionResponse, MessagesRequest, MessagesResponse,
  ModelConfig, ProviderConnection, StreamChunk,
} from '@routerly/shared';
import { OpenAIAdapter } from './openai.js';
import type { CallOptions } from './passthrough.js';
import { decryptCredential } from '../../lib/crypto-cred.js';

// ─── GitHub Copilot ─────────────────────────────────────────────────────────
// The Copilot API is not publicly documented by GitHub; endpoints and headers follow the
// docs/guides/github-copilot.md and are NOT verified against a real account.
// The long-lived credential is a GitHub OAuth token (device flow, stored encrypted as
// `oauthEnc`). The short-lived Copilot token obtained from it lives in memory only.

// Public OAuth client id of the GitHub Copilot plugin for VS Code (not a Routerly secret).
const GITHUB_CLIENT_ID = 'Iv1.b507a08c87ecfe98';
const DEVICE_CODE_URL = 'https://github.com/login/device/code';
const ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const COPILOT_TOKEN_URL = 'https://api.github.com/copilot_internal/v2/token';
const DEFAULT_API_BASE = 'https://api.githubcopilot.com';
const REFRESH_BUFFER_MS = 300_000;
const DEFAULT_TTL_MS = 25 * 60_000;
const AUTHORIZATION_TTL_MS = 10 * 60_000;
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

/** Why a model's connection could not obtain a Copilot token; thrown by the adapter at call time. */
export type CopilotModel = ModelConfig & { credentialError?: Error };

/**
 * Failure of the token exchange, shaped like an SDK error (`status`, `headers`, `error`) so the
 * shared classifier, health, trace and usage treat it as any other provider error.
 */
export class CopilotAuthError extends Error {
  readonly status?: number;
  readonly headers?: Record<string, string>;
  readonly error?: unknown;
  constructor(message: string, status?: number, headers?: Record<string, string>, error?: unknown) {
    super(message);
    this.name = 'CopilotAuthError';
    if (status !== undefined) { this.status = status; this.error = error ?? { message }; }
    if (headers) this.headers = headers;
  }
}

/** `user` when a person started the turn, `agent` for tool results and follow-ups: Copilot bills them differently. */
function turnHeaders(messages: unknown): Record<string, string> {
  const list = (Array.isArray(messages) ? messages : []) as Array<{ role?: string; content?: unknown }>;
  const parts = (content: unknown): Array<{ type?: string }> => (Array.isArray(content) ? content : []);
  const last = list.at(-1);
  const fromUser = last?.role === 'user' && !parts(last.content).some((p) => p.type === 'tool_result');
  const vision = list.some((m) => parts(m.content).some((p) => p.type === 'image' || p.type === 'image_url'));
  return {
    'x-initiator': fromUser ? 'user' : 'agent',
    'Openai-Intent': 'conversation-panel',
    ...(vision ? { 'Copilot-Vision-Request': 'true' } : {}),
  };
}

export class GithubCopilotAdapter extends OpenAIAdapter {
  protected override getClient(model: CopilotModel): OpenAI {
    if (model.credentialError) throw model.credentialError;
    return new OpenAI({
      apiKey: model.apiKey ?? '',
      baseURL: model.endpoint || DEFAULT_API_BASE,
      timeout: model.timeout ?? 60000,
      maxRetries: 0,
      defaultHeaders: EDITOR_HEADERS,
    });
  }

  private withHeaders(messages: unknown, opts?: CallOptions): CallOptions {
    // The client's own headers win over the per-turn ones; the editor identity always applies.
    return { ...opts, headers: { ...turnHeaders(messages), ...opts?.headers, ...EDITOR_HEADERS } };
  }

  /** A 401 from the chat endpoint means the cached Copilot token is dead: exchange again next time. */
  private forgetOn401(err: unknown, model: ModelConfig): never {
    if ((err as { status?: number })?.status === 401) dropCopilotToken(model.apiKey);
    throw err;
  }

  override async chatCompletion(request: ChatCompletionRequest, model: ModelConfig, opts?: CallOptions): Promise<ChatCompletionResponse> {
    try { return await super.chatCompletion(request, model, this.withHeaders(request.messages, opts)); }
    catch (err) { return this.forgetOn401(err, model); }
  }

  override async *streamCompletion(request: ChatCompletionRequest, model: ModelConfig, opts?: CallOptions): AsyncIterable<StreamChunk> {
    try { yield* super.streamCompletion(request, model, this.withHeaders(request.messages, opts)); }
    catch (err) { this.forgetOn401(err, model); }
  }

  protected override messagesOptions(request: MessagesRequest): { headers: Record<string, string> } {
    return { headers: turnHeaders(request.messages) };
  }

  override async messages(request: MessagesRequest, model: ModelConfig): Promise<MessagesResponse> {
    try { return await super.messages(request, model); }
    catch (err) { return this.forgetOn401(err, model); }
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

// ── Pending authorizations ───────────────────────────────────────────────────
// The GitHub token never leaves the service: the client gets a single-use id and sends it back
// with the connection create/patch.
// ponytail: in memory, lost on restart (the user authorizes again).

interface Authorization { token: string; userId: string; expiresAt: number }
const authorizations = new Map<string, Authorization>();

export function keepAuthorization(token: string, userId: string): string {
  for (const [id, a] of authorizations) if (a.expiresAt <= Date.now()) authorizations.delete(id);
  const id = randomUUID();
  authorizations.set(id, { token, userId, expiresAt: Date.now() + AUTHORIZATION_TTL_MS });
  return id;
}

/** The token behind an id, only for the user who authorized it and while it is fresh. Does not consume. */
export function peekAuthorization(id: string, userId: string): string | undefined {
  const a = authorizations.get(id);
  return a && a.userId === userId && a.expiresAt > Date.now() ? a.token : undefined;
}

export function consumeAuthorization(id: string): void { authorizations.delete(id); }

// ── Copilot token exchange (in-memory cache, refreshed 5 min before expiry) ──

interface CopilotSession { token: string; expiresAt: number; apiBase: string }
// Keyed by connection and stored credential, so a re-authorization never reuses the old token.
const sessions = new Map<string, CopilotSession>();
const pending = new Map<string, Promise<CopilotSession>>();

/** Test hook: forget every cached Copilot token. */
export function clearCopilotSessions(): void { sessions.clear(); pending.clear(); }

function dropCopilotToken(token: string | undefined): void {
  for (const [key, s] of sessions) if (s.token === token) sessions.delete(key);
}

function validApiBase(value: unknown): string {
  if (value === undefined) return DEFAULT_API_BASE;
  try {
    const u = new URL(String(value));
    if (u.protocol === 'https:' && (u.hostname === 'githubcopilot.com' || u.hostname.endsWith('.githubcopilot.com'))) {
      return u.origin;
    }
  } catch { /* fall through */ }
  console.warn('github-copilot: ignoring the API host returned by the token exchange (not an https githubcopilot.com host)');
  return DEFAULT_API_BASE;
}

/** One exchange of a GitHub token for a short-lived Copilot token. Never logs either token. */
export async function exchangeCopilotToken(githubToken: string): Promise<CopilotSession> {
  let res: Response;
  try {
    res = await fetch(COPILOT_TOKEN_URL, {
      headers: { Accept: 'application/json', Authorization: `token ${githubToken}`, ...EDITOR_HEADERS },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new CopilotAuthError('github copilot token exchange failed: network error or timeout');
  }
  if (!res.ok) {
    const headers = Object.fromEntries(res.headers);
    const body = (await res.json().catch(() => undefined)) as { error?: unknown; message?: string } | undefined;
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      throw new CopilotAuthError(
        `${COPILOT_REAUTH_MESSAGE} (HTTP ${res.status}; the account may also lack a Copilot subscription)`,
        res.status === 403 ? 403 : 401, headers,
      );
    }
    throw new CopilotAuthError(`github copilot token exchange failed: HTTP ${res.status}`, res.status, headers, body?.error ? body : undefined);
  }
  const data = (await res.json()) as { token?: string; expires_at?: number; endpoints?: { api?: string } };
  if (!data.token) throw new CopilotAuthError('github copilot token exchange returned no token', 502);
  return {
    token: data.token,
    expiresAt: data.expires_at ? data.expires_at * 1000 : Date.now() + DEFAULT_TTL_MS,
    apiBase: validApiBase(data.endpoints?.api),
  };
}

export async function resolveGithubCopilotCredential(
  connection: ProviderConnection,
): Promise<{ token: string; apiBase: string }> {
  const missing = 'github-copilot connection has no GitHub authorization: authorize it first';
  const { oauthEnc } = connection.credentials as { oauthEnc?: string };
  if (!oauthEnc) throw new CopilotAuthError(missing, 401);
  const key = `${connection.id}:${createHash('sha256').update(oauthEnc).digest('hex')}`;
  const cached = sessions.get(key);
  if (cached && Date.now() < cached.expiresAt - REFRESH_BUFFER_MS) return cached;

  let flight = pending.get(key);
  if (!flight) {
    let githubToken: string;
    try { githubToken = decryptCredential(oauthEnc); } catch { throw new CopilotAuthError(missing, 401); }
    flight = exchangeCopilotToken(githubToken)
      .then((s) => { sessions.set(key, s); return s; })
      .finally(() => pending.delete(key));
    pending.set(key, flight);
  }
  return flight;
}

// ── Models of the account ────────────────────────────────────────────────────

export interface CopilotAccountModel {
  id: string;
  notes?: string;
  contextWindow?: number;
  capabilities?: { tools?: boolean; vision?: boolean; streaming?: boolean };
}

interface RawModel {
  id?: string;
  name?: string;
  policy?: { state?: string };
  capabilities?: {
    type?: string;
    limits?: { max_context_window_tokens?: number };
    supports?: { tool_calls?: boolean; vision?: boolean; streaming?: boolean };
  };
}

/**
 * Chat models the subscription gives access to, read from `GET /models` of the account's Copilot host.
 * Models the organization policy disabled and non-chat models (the adapter serves chat only) are left out.
 */
export async function listCopilotModels(connection: ProviderConnection): Promise<CopilotAccountModel[]> {
  const session = await resolveGithubCopilotCredential(connection);
  let res: Response;
  try {
    res = await fetch(`${(connection.endpoint || session.apiBase).replace(/\/$/, '')}/models`, {
      headers: { Accept: 'application/json', Authorization: `Bearer ${session.token}`, ...EDITOR_HEADERS },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new CopilotAuthError('github copilot model list failed: network error or timeout');
  }
  if (res.status === 401) dropCopilotToken(session.token);
  if (res.status === 401 || res.status === 403) throw new CopilotAuthError(`${COPILOT_REAUTH_MESSAGE} (HTTP ${res.status})`, res.status);
  if (!res.ok) throw new CopilotAuthError(`github copilot model list failed: HTTP ${res.status}`, res.status);
  const body = (await res.json().catch(() => undefined)) as { data?: RawModel[] } | undefined;
  if (!Array.isArray(body?.data)) throw new CopilotAuthError('github copilot model list failed: unexpected answer', 502);
  const models = new Map<string, CopilotAccountModel>();
  for (const m of body.data) {
    const type = m.capabilities?.type;
    if (!m.id || m.policy?.state === 'disabled' || (type !== undefined && type !== 'chat')) continue;
    const contextWindow = m.capabilities?.limits?.max_context_window_tokens;
    const s = m.capabilities?.supports;
    const capabilities = {
      ...(s?.tool_calls !== undefined ? { tools: s.tool_calls } : {}),
      ...(s?.vision !== undefined ? { vision: s.vision } : {}),
      ...(s?.streaming !== undefined ? { streaming: s.streaming } : {}),
    };
    models.set(m.id, {
      id: m.id,
      ...(m.name ? { notes: m.name } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(Object.keys(capabilities).length ? { capabilities } : {}),
    });
  }
  return [...models.values()];
}
