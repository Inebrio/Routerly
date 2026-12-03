import { readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import type { FastifyBaseLogger } from 'fastify';
import type { ServerResponse } from 'node:http';
import type {
  AppliedCallConfig, CallSettings, ChatCompletionRequest, ChatCompletionResponse, ChoiceDelta, ModelConfig, PiiConfig, StreamChoice, StreamChunk, TraceEntry,
} from '@routerly/shared';
import { mergePolicies, StreamingScrubber } from '../../pii/piiScrubber.js';
import { trackUsage } from '../../usage/tracker.js';
import { handleProviderResult, upstreamResponseFromError } from '../execute.js';
import { classifyUpstreamError } from '../../resilience/classifier.js';
import { calculateCost } from '../../../lib/cost.js';
import { readConfig } from '../../config/loader.js';
import { decryptCredential } from '../../../lib/crypto-cred.js';
import { resolveOpenAIOAuthCredential, withRefreshLock } from '../../provider/openai-oauth.js';
import { normalizeForModel } from '../../provider/compat/normalize.js';

const CHATGPT_BASE = 'https://chatgpt.com';
const CODEX_PATH = '/backend-api/codex/responses';
const DEFAULT_AUTH_PATH = '~/.codex/auth.json';
const OAUTH_ENDPOINT = 'https://auth.openai.com/oauth/token';
const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const REFRESH_BUFFER_SECONDS = 300;

interface CodexTokens {
  access_token: string;
  refresh_token: string;
  account_id: string;
  id_token?: string | undefined;
}

interface CodexAuth {
  auth_mode?: string;
  tokens: CodexTokens;
  last_refresh?: string;
  [key: string]: unknown;
}

function resolvePath(p: string): string {
  return p.startsWith('~/') ? homedir() + p.slice(1) : p;
}

function jwtExp(token: string): number {
  try {
    const raw = Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf-8');
    const exp = (JSON.parse(raw) as Record<string, unknown>)['exp'];
    return typeof exp === 'number' ? exp : 0;
  } catch {
    return 0;
  }
}

async function refreshTokens(tokens: CodexTokens): Promise<CodexTokens> {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: tokens.refresh_token,
    client_id: CODEX_CLIENT_ID,
  });
  const res = await fetch(OAUTH_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  if (!res.ok) {
    throw new Error(`token refresh failed: HTTP ${res.status}${res.status === 400 || res.status === 401 ? ' — the login in the auth file was revoked or already rotated, sign in again' : ''}`);
  }
  const data = (await res.json()) as Record<string, unknown>;
  return {
    access_token: (data['access_token'] as string) ?? tokens.access_token,
    refresh_token: (data['refresh_token'] as string) ?? tokens.refresh_token,
    account_id: tokens.account_id,
    id_token: (data['id_token'] as string | undefined) ?? tokens.id_token,
  };
}

/** Auth-file failure. `message` is user-facing and never carries the path: the path stays in the service log. */
export class OpenAIOAuthCredentialError extends Error {
  readonly code = 'auth_file_unreadable';
  constructor(detail: string) {
    super(`openai-oauth: credentials unavailable. ${detail} Reconnect the account.`);
    this.name = 'OpenAIOAuthCredentialError';
  }
}

/** Maps a read or parse failure on an imported auth.json to an actionable, path-free error. */
export function describeAuthFileError(err: unknown): OpenAIOAuthCredentialError {
  if (err instanceof OpenAIOAuthCredentialError) return err;
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code === 'ENOENT') return new OpenAIOAuthCredentialError('The auth file does not exist on the host running Routerly: mount it there, or use the built-in login.');
  if (code === 'EACCES' || code === 'EPERM') return new OpenAIOAuthCredentialError('The auth file is not readable by the Routerly service user: provide a copy owned by that user, or use the built-in login.');
  if (err instanceof SyntaxError) return new OpenAIOAuthCredentialError('The auth file is not valid JSON.');
  return new OpenAIOAuthCredentialError('The auth file could not be read.');
}

/** Parses an auth.json and checks it carries a refreshable ChatGPT login. */
export function parseCodexAuth(raw: string): CodexAuth {
  let auth: CodexAuth;
  try { auth = JSON.parse(raw) as CodexAuth; } catch (e) { throw describeAuthFileError(e); }
  const t = auth?.tokens;
  if (!t || typeof t.access_token !== 'string' || typeof t.refresh_token !== 'string' || !t.access_token || !t.refresh_token) {
    throw new OpenAIOAuthCredentialError('The auth file has no ChatGPT login (tokens.access_token and tokens.refresh_token are required): run `codex login` on that host, or use the built-in login.');
  }
  return auth;
}

/** Reads and validates an imported auth.json without refreshing it: used when a connection is saved (AC3). */
export async function checkCodexAuthFile(authFilePath: string): Promise<void> {
  const resolved = resolvePath(authFilePath);
  try {
    parseCodexAuth(await readFile(resolved, 'utf-8'));
  } catch (err) {
    throw describeAuthFileError(err);
  }
}

export async function resolveCodexToken(
  authFilePath: string,
  log: FastifyBaseLogger,
): Promise<{ accessToken: string; accountId: string }> {
  const resolved = resolvePath(authFilePath);
  return withRefreshLock(`file:${resolved}`, async () => {
    let auth: CodexAuth;
    try {
      auth = parseCodexAuth(await readFile(resolved, 'utf-8'));
    } catch (err) {
      log.warn({ err, authFile: resolved }, 'openai-oauth auth file unavailable');
      throw describeAuthFileError(err);
    }
    let tokens = auth.tokens;

    const exp = jwtExp(tokens.access_token);
    const nowSec = Math.floor(Date.now() / 1000);
    if (exp > 0 && exp - nowSec < REFRESH_BUFFER_SECONDS) {
      log.info({ expires_in: exp - nowSec }, 'openai-oauth token expiring, refreshing');
      try {
        tokens = await refreshTokens(tokens);
        const updated: CodexAuth = { ...auth, tokens, last_refresh: new Date().toISOString() };
        try {
          await writeFile(resolved, JSON.stringify(updated, null, 2), 'utf-8');
        } catch (e) {
          // The refresh token was rotated but cannot be saved: surface it, never silently lose it.
          throw new Error(`token refreshed but auth file ${resolved} is not writable (${(e as NodeJS.ErrnoException).code ?? 'write error'}): the login will break at next refresh; use a writable copy or the built-in login`);
        }
        log.info('openai-oauth token refreshed and saved');
      } catch (err) {
        if (String((err as Error).message).startsWith('token refreshed but')) throw err; // already expired: nothing usable
        log.warn({ err }, 'openai-oauth token refresh failed, using existing token');
      }
    }
    return { accessToken: tokens.access_token, accountId: tokens.account_id || accountIdFromJwt(tokens.access_token) };
  });
}

function accountIdFromJwt(token: string): string {
  try {
    const raw = Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf-8');
    const auth = (JSON.parse(raw) as Record<string, Record<string, unknown> | undefined>)['https://api.openai.com/auth'];
    return String(auth?.['chatgpt_account_id'] ?? '');
  } catch {
    return '';
  }
}

/**
 * The one credential source for openai-oauth, shared by the chat lanes and the model Test:
 * connection `authFilePath` → stored token pair (refreshed) → stored static JWT → default auth file.
 * A non-JWT `oauthEnc` is a file path saved by the old form (it used to land in the token slot).
 */
export async function resolveOpenAICodexAuth(
  model: ModelConfig,
  log: FastifyBaseLogger,
): Promise<{ accessToken: string; accountId: string }> {
  const c = model as unknown as { authFilePath?: string; oauthEnc?: string; refreshEnc?: string; connectionId?: string };
  if (c.authFilePath) return resolveCodexToken(c.authFilePath, log);
  if (c.oauthEnc) {
    if (c.refreshEnc) {
      const connection = ((await readConfig('connections')) ?? []).find((x) => x.id === c.connectionId);
      if (!connection) throw new Error('openai-oauth: connection not found');
      const accessToken = await resolveOpenAIOAuthCredential(connection);
      return { accessToken, accountId: accountIdFromJwt(accessToken) };
    }
    const stored = decryptCredential(c.oauthEnc);
    if (stored.split('.').length === 3) return { accessToken: stored, accountId: accountIdFromJwt(stored) };
    return resolveCodexToken(stored, log);
  }
  return resolveCodexToken(DEFAULT_AUTH_PATH, log); // legacy connections saved with a blank path
}

/**
 * Models the ChatGPT/Codex backend offers to THIS account (not the paid-API catalog).
 * Billing note: usage counts against the subscription quota, not per-token API billing.
 */
export async function listCodexAccountModels(accessToken: string, accountId: string): Promise<Array<{ id: string; displayName?: string }>> {
  const res = await fetch(`${CHATGPT_BASE}/backend-api/codex/models?client_version=1.0.0`, {
    headers: { Authorization: `Bearer ${accessToken}`, originator: 'codex_cli_rs', ...(accountId ? { 'chatgpt-account-id': accountId } : {}) },
  });
  if (!res.ok) {
    const authFailed = res.status === 401 || res.status === 403;
    throw Object.assign(
      new Error(`account model listing failed: HTTP ${res.status}${authFailed ? ' — the account login is no longer valid, reconnect it' : ''}`),
      { code: authFailed ? 'authorization_expired' : 'account_unreachable' },
    );
  }
  const data = (await res.json()) as { models?: Array<Record<string, unknown>> };
  return (data.models ?? [])
    .filter((m) => typeof m['slug'] === 'string' && m['visibility'] !== 'hide')
    .map((m) => ({ id: m['slug'] as string, ...(typeof m['display_name'] === 'string' ? { displayName: m['display_name'] } : {}) }));
}

/** Renders chat message content (plain string or OpenAI part list) as text. */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((p) => (typeof (p as { text?: unknown })?.text === 'string' ? (p as { text: string }).text : ''))
    .filter(Boolean)
    .join('');
}

/**
 * Chat-completions messages → Responses `input` items.
 *
 * The Codex backend speaks the Responses API only and rejects chat shapes.
 * Verified against the live endpoint:
 *   assistant `tool_calls` message → 400 "Invalid type for 'input[1].content'"
 *   assistant part `input_text`    → 400 "Supported values are: 'output_text'"
 * So: user parts become `input_text`/`input_image`, assistant parts `output_text`,
 * tool calls and their results become their own top-level items.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toResponsesInput(messages: Array<Record<string, any>>): Array<Record<string, unknown>> {
  const items: Array<Record<string, unknown>> = [];
  for (const m of messages) {
    const role = m.role as string;
    if (role === 'system') continue;
    if (role === 'tool') {
      items.push({ type: 'function_call_output', call_id: String(m.tool_call_id ?? ''), output: contentText(m.content) });
      continue;
    }
    const content = m.content;
    if (Array.isArray(content)) {
      const parts = content.map((p) => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const part = p as any;
        if (part?.type === 'image_url') return { type: 'input_image', image_url: part.image_url?.url ?? '' };
        return {
          type: role === 'assistant' ? 'output_text' : 'input_text',
          text: typeof part?.text === 'string' ? part.text : '',
        };
      });
      if (parts.length > 0) items.push({ type: 'message', role, content: parts });
    } else if (typeof content === 'string' && content) {
      items.push({ type: 'message', role, content });
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const call of (m.tool_calls as Array<Record<string, any>> | undefined) ?? []) {
      items.push({
        type: 'function_call',
        call_id: String(call?.id ?? ''),
        name: call?.function?.name ?? '',
        arguments: call?.function?.arguments ?? '{}',
      });
    }
  }
  return items;
}

/** Chat tool definitions → Responses tools (flat `name`, not nested under `function`). */
function toResponsesTools(tools: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  return tools.map((t) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const raw = t as any;
    const fn = raw?.function ?? raw ?? {};
    return {
      type: 'function',
      name: fn.name ?? '',
      description: fn.description ?? '',
      parameters: fn.parameters ?? { type: 'object', properties: {} },
      // Client schemas (Claude Code ships 25 of them) are not strict-mode compliant.
      strict: false,
    };
  });
}

/** Chat tool_choice → Responses tool_choice (`{ type: 'function', name }`, no nesting). */
function toResponsesToolChoice(choice: unknown): unknown {
  if (typeof choice === 'string') return choice;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const c = choice as any;
  if (c?.type === 'function') return { type: 'function', name: c.function?.name ?? c.name ?? '' };
  return undefined;
}

export function buildCodexPayload(
  body: Record<string, unknown>,
  modelId: string,
  settings?: CallSettings,
): Record<string, unknown> {
  const messages = (body.messages as Array<Record<string, unknown>> | undefined) ?? [];
  const systemMsg = messages.find((m) => m.role === 'system');
  const tools = toResponsesTools(body.tools);
  const toolChoice = tools ? toResponsesToolChoice(body.tool_choice) : undefined;

  return {
    model: modelId,
    input: toResponsesInput(messages),
    instructions: contentText(systemMsg?.content),
    stream: true,
    store: false,
    ...(tools ? { tools } : {}),
    ...(toolChoice ? { tool_choice: toolChoice } : {}),
    // Router-chosen call settings in their Responses form (the Codex backend takes no token cap).
    ...(settings?.effort ? { reasoning: { effort: settings.effort } } : {}),
    ...(settings?.verbosity ? { text: { verbosity: settings.verbosity } } : {}),
  };
}

const DROP_REQUEST = new Set([
  'host', 'content-length', 'connection', 'transfer-encoding', 'authorization',
]);

export function buildOpenAIOAuthHeaders(
  accessToken: string,
  accountId: string,
  incoming: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (DROP_REQUEST.has(lower)) continue;
    out[lower] = Array.isArray(value) ? value.join(', ') : value;
  }
  out['authorization'] = `Bearer ${accessToken}`;
  out['originator'] = 'codex_cli_rs';
  out['openai-beta'] = 'responses=experimental';
  out['content-type'] = 'application/json';
  if (accountId) out['chatgpt-account-id'] = accountId;
  return out;
}

/**
 * Runs a chat-completions request through the Codex Responses backend and yields
 * it back as OpenAI stream chunks — the one shape every lane already consumes
 * (`/v1/chat/completions` writes them as-is, `/v1/messages` runs them through
 * `openAIChunksToAnthropicSSE`). Tool calls included: the Responses function-call
 * events map onto `delta.tool_calls`, so a client that calls tools works on both
 * lanes without either of them knowing this provider is special.
 *
 * Throws on auth/upstream failure so the caller can fall back to another
 * candidate; usage is tracked once, whatever the outcome.
 */
export async function* streamOpenAIOAuthChunks(
  body: Record<string, unknown>,
  model: ModelConfig,
  log: FastifyBaseLogger,
  opts: { traceId: string; routerId: string; pii?: PiiConfig | undefined; tokenId?: string | undefined; emit?: ((entry: TraceEntry) => void) | undefined; callSettings?: AppliedCallConfig | undefined; routedBy?: 'exception' | undefined; clientGone?: (() => boolean) | undefined },
): AsyncGenerator<StreamChunk> {
  const startMs = Date.now();
  const modelId = model.id.includes('/') ? model.id.split('/').slice(1).join('/') : model.id;
  const chatId = `chatcmpl-${opts.traceId}`;
  const created = Math.floor(Date.now() / 1000);
  // ponytail: null when PII scrubbing disabled, avoids per-chunk branch overhead
  const outPii = opts.pii?.policies?.length ? mergePolicies(opts.pii.policies, 'output') : null;
  const scrubber = (outPii && (outPii.entities?.length || outPii.customPatterns?.length)) ? new StreamingScrubber(outPii) : null;

  let outcome: 'success' | 'error' = 'error';
  let inputTokens = 0;
  let outputTokens = 0;
  let errorMessage = 'openai-oauth stream ended without a result';
  let failure: unknown;

  // Same trace entries llmStream emits, so the recap reports this provider too.
  opts.emit?.({
    panel: 'request',
    message: 'model:request',
    details: {
      modelId: model.id, provider: model.provider, stream: true, messageCount: Array.isArray(body.messages) ? body.messages.length : 0,
      ...(opts.callSettings ? { callSettings: { applied: opts.callSettings.applied, ...(opts.callSettings.skipped ? { skipped: opts.callSettings.skipped } : {}) } } : {}),
    },
    // Prompt: dropped by publishTrace unless the router opted in.
    content: { messages: body.messages },
  });

  const chunk = (
    delta: ChoiceDelta,
    finish: StreamChoice['finish_reason'] = null,
    usage?: { prompt_tokens: number; completion_tokens: number },
  ): StreamChunk => ({
    id: chatId,
    object: 'chat.completion.chunk',
    created,
    model: modelId,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  }) as StreamChunk;

  try {
    const { accessToken, accountId } = await resolveOpenAICodexAuth(model, log);
    const endpoint = (model.endpoint?.replace(/\/$/, '') ?? CHATGPT_BASE) + CODEX_PATH;
    const upstream = await fetch(endpoint, {
      method: 'POST',
      headers: buildOpenAIOAuthHeaders(accessToken, accountId, {}),
      body: JSON.stringify(buildCodexPayload(normalizeForModel(body as unknown as ChatCompletionRequest, model) as unknown as Record<string, unknown>, modelId, opts.callSettings?.applied)),
    });

    log.info(
      { oauth: true, provider: 'openai-oauth', modelId: model.id, status: upstream.status, traceId: opts.traceId },
      'openai-oauth pass-through',
    );

    if (!upstream.ok) {
      const errBody = await upstream.text().catch(() => '');
      throw new Error(`openai-oauth upstream HTTP ${upstream.status}: ${errBody.slice(0, 300)}`);
    }
    if (!upstream.body) throw new Error('openai-oauth upstream returned no body');

    // Responses streams one item per output; `slotByItem` maps its id onto the
    // tool_call index OpenAI chunks are keyed by.
    const slotByItem = new Map<string, number>();
    const streamedArgs = new Set<string>();
    let nextSlot = 0;
    let sawTool = false;

    const handle = (block: string): StreamChunk[] => {
      let eventType = '';
      let dataStr = '';
      for (const line of block.split('\n')) {
        if (line.startsWith('event: ')) eventType = line.slice(7).trim();
        else if (line.startsWith('data: ')) dataStr = line.slice(6);
      }
      if (!dataStr) return [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let data: any;
      try { data = JSON.parse(dataStr); } catch { return []; }

      switch (eventType) {
        case 'response.output_text.delta': {
          const text = typeof data.delta === 'string' ? data.delta : '';
          if (!text) return [];
          const content = scrubber ? scrubber.push(text) : text;
          return content ? [chunk({ content })] : [];
        }
        case 'response.output_item.added': {
          const item = data.item ?? {};
          if (item.type !== 'function_call') return [];
          sawTool = true;
          const slot = nextSlot++;
          slotByItem.set(String(item.id ?? ''), slot);
          return [chunk({
            tool_calls: [{
              index: slot,
              id: String(item.call_id ?? item.id ?? ''),
              type: 'function',
              function: { name: item.name ?? '', arguments: '' },
            }],
          })];
        }
        case 'response.function_call_arguments.delta': {
          const itemId = String(data.item_id ?? '');
          const args = typeof data.delta === 'string' ? data.delta : '';
          if (!args) return [];
          streamedArgs.add(itemId);
          return [chunk({ tool_calls: [{ index: slotByItem.get(itemId) ?? 0, function: { arguments: args } }] })];
        }
        case 'response.output_item.done': {
          // Fallback for a call whose arguments never arrived as deltas.
          const item = data.item ?? {};
          const itemId = String(item.id ?? '');
          if (item.type !== 'function_call' || streamedArgs.has(itemId)) return [];
          const args = typeof item.arguments === 'string' ? item.arguments : '';
          if (!args) return [];
          return [chunk({ tool_calls: [{ index: slotByItem.get(itemId) ?? 0, function: { arguments: args } }] })];
        }
        case 'response.completed': {
          const usage = data.response?.usage ?? {};
          inputTokens = usage.input_tokens ?? 0;
          outputTokens = usage.output_tokens ?? 0;
          return [];
        }
        case 'response.failed':
        case 'error':
          throw new Error(String(data.response?.error?.message ?? data.error?.message ?? data.message ?? 'openai-oauth stream failed'));
        default:
          return [];
      }
    };

    const reader = upstream.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split('\n\n');
        buffer = blocks.pop()!; // ponytail: split always returns ≥1 element; pop() is never undefined
        for (const block of blocks) {
          if (block.trim()) yield* handle(block);
        }
      }
      if (buffer.trim()) yield* handle(buffer);
    } finally {
      // No-op after a full read; when the consumer stopped early (client gone) it closes the upstream (ROUT-809).
      reader.cancel().catch(() => {});
      reader.releaseLock();
    }

    if (scrubber) {
      const flushed = scrubber.flush();
      if (flushed.length > 0) yield chunk({ content: flushed });
    }
    yield chunk({}, sawTool ? 'tool_calls' : 'stop', { prompt_tokens: inputTokens, completion_tokens: outputTokens });
    outcome = 'success';
  } catch (err) {
    errorMessage = err instanceof Error ? err.message : String(err);
    failure = err;
    throw err;
  } finally {
    const latencyMs = Date.now() - startMs;
    // Consumer stopped because the client left: the call itself went fine (ROUT-809).
    const clientAborted = outcome === 'error' && failure === undefined && opts.clientGone?.() === true;
    if (clientAborted) outcome = 'success';
    // Same breaker/event bookkeeping as the adapter lane: success closes it, a fault feeds it.
    handleProviderResult(model, outcome === 'success', outcome === 'success' ? undefined : classifyUpstreamError(failure ?? new Error(errorMessage), upstreamResponseFromError(failure)), opts.routerId, log);
    if (outcome === 'success') {
      const totalCostUsd = calculateCost(inputTokens, outputTokens, model, 0, 0);
      opts.emit?.({
        panel: 'response',
        message: 'model:success',
        details: {
          modelId: model.id, inputTokens, outputTokens, latencyMs, totalCostUsd,
          tokensPerSec: latencyMs > 0 ? Math.round((inputTokens + outputTokens) / (latencyMs / 1000)) : 0,
        },
      });
    } else {
      opts.emit?.({ panel: 'response', message: 'model:error', details: { modelId: model.id, error: errorMessage, latencyMs } });
    }
    if (opts.routerId) {
      void trackUsage({
        routerId: opts.routerId, model, inputTokens, outputTokens,
        latencyMs: Date.now() - startMs, outcome, callType: 'completion', traceId: opts.traceId,
        ...(clientAborted ? { clientAborted: true as const } : {}),
        ...(opts.tokenId ? { tokenId: opts.tokenId } : {}),
        ...(opts.callSettings ? { callConfig: opts.callSettings } : {}),
        ...(opts.routedBy ? { routedBy: opts.routedBy } : {}),
      }).catch(() => {});
    }
  }
}

/** Collapses a chunk stream into a single chat completion, for non-streaming callers. */
export async function chunksToChatResponse(
  chunks: AsyncIterable<StreamChunk>,
  modelId: string,
): Promise<ChatCompletionResponse> {
  let id = '';
  let upstreamModel = '';
  let content = '';
  let finish: string | null = null;
  let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const calls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> = [];

  for await (const c of chunks) {
    id ||= c.id;
    upstreamModel ||= c.model;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const u = (c as any).usage;
    if (u) usage = { prompt_tokens: u.prompt_tokens ?? 0, completion_tokens: u.completion_tokens ?? 0, total_tokens: (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0) };
    const choice = c.choices?.[0];
    if (choice?.delta?.content) content += choice.delta.content;
    for (const call of choice?.delta?.tool_calls ?? []) {
      const slot = (calls[call.index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
      if (call.id) slot.id = call.id;
      if (call.function?.name) slot.function.name = call.function.name;
      if (call.function?.arguments) slot.function.arguments += call.function.arguments;
    }
    if (choice?.finish_reason) finish = choice.finish_reason;
  }

  return {
    id: id || `chatcmpl-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    // Same value the stream reports (upstream id), the given id only when no chunk carried one.
    model: upstreamModel || modelId,
    choices: [{
      index: 0,
      message: { role: 'assistant', content: content || null, ...(calls.length ? { tool_calls: calls } : {}) },
      finish_reason: (finish ?? 'stop'),
    }],
    usage,
  } as ChatCompletionResponse;
}

/**
 * Pulls the first chunk eagerly and hands back an equivalent stream.
 *
 * A generator does no work until it is iterated, so without this an auth or upstream
 * failure would surface at egress — too late to try the next candidate — as a stream
 * that opens and turns out to be empty. Awaiting the first chunk here makes the
 * failure throw inside the candidate loop instead.
 */
export async function primeStream<T>(chunks: AsyncIterable<T>): Promise<AsyncGenerator<T>> {
  const iter = chunks[Symbol.asyncIterator]();
  const first = await iter.next();
  return (async function* () {
    if (!first.done) yield first.value;
    for (let next = await iter.next(); !next.done; next = await iter.next()) yield next.value;
  })();
}

/**
 * Writes the Codex stream back to the client as OpenAI SSE (the `/v1/chat/completions`
 * lane). Never throws: a failed upstream still terminates the stream cleanly.
 */
export async function forwardOpenAIOAuthSSE(
  raw: ServerResponse,
  body: Record<string, unknown>,
  model: ModelConfig,
  log: FastifyBaseLogger,
  traceId: string,
  routerId: string,
  piiConfig?: PiiConfig,
  tokenId?: string,
): Promise<void> {
  try {
    for await (const chunk of streamOpenAIOAuthChunks(body, model, log, { traceId, routerId, pii: piiConfig, tokenId })) {
      raw.write(`data: ${JSON.stringify(chunk)}\n\n`);
    }
  } catch (err) {
    log.error({ err, traceId }, 'openai-oauth stream failed');
  }
  raw.write('data: [DONE]\n\n');
}
