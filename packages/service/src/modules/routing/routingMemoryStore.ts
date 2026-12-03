/**
 * In-memory store for per-conversation routing decisions.
 * Keyed by `${routerId}:${conversationId}` to avoid cross-router collisions.
 * Entries expire after MAX_AGE_MS.
 */

export interface RoutingMemoryEntry {
  model: string;
  ts: number;
}

const MAX_AGE_MS = 60 * 60 * 1_000; // 1 hour
const MAX_ENTRIES_PER_CONV = 50;

const store = new Map<string, RoutingMemoryEntry[]>();

function cleanup(): void {
  const cutoff = Date.now() - MAX_AGE_MS;
  for (const [id, entries] of store) {
    const filtered = entries.filter(e => e.ts >= cutoff);
    if (filtered.length === 0) store.delete(id);
    else store.set(id, filtered);
  }
}

export function addRoutingDecision(routerId: string, conversationId: string, model: string): void {
  cleanup();
  const key = `${routerId}:${conversationId}`;
  const existing = store.get(key) ?? [];
  existing.push({ model, ts: Date.now() });
  if (existing.length > MAX_ENTRIES_PER_CONV) existing.splice(0, existing.length - MAX_ENTRIES_PER_CONV);
  store.set(key, existing);
}

export function getRoutingHistory(routerId: string, conversationId: string, count: number): RoutingMemoryEntry[] {
  const key = `${routerId}:${conversationId}`;
  return (store.get(key) ?? []).slice(-count);
}

// ── Tool-loop pinning (keepModelInToolLoop) ─────────────────────────────────
// A tool loop re-sends the same conversation up to the user turn plus assistant tool calls and
// tool results. The turn is identified by a hash of the messages up to the last user message,
// so clients that send no conversation id (Open WebUI) are covered too.
import { createHash } from 'node:crypto';
import type { ChatCompletionRequest } from '@routerly/shared';

const loopStore = new Map<string, RoutingMemoryEntry>();

/** A user turn that carries Anthropic tool_result blocks (the Messages wire shape of a tool result). */
function carriesToolResult(m: { role: string; content?: unknown }): boolean {
  return Array.isArray(m.content) && m.content.some(b => (b as { type?: unknown } | null)?.type === 'tool_result');
}

/** A tool result in either wire shape: an OpenAI `tool` message, or an Anthropic user turn with tool_result blocks. */
function isToolResult(m: { role: string; content?: unknown }): boolean {
  return m.role === 'tool' || (m.role === 'user' && carriesToolResult(m));
}

/** True when the last message is a tool result, i.e. the client is continuing a tool-call loop. */
export function isToolLoopContinuation(request: ChatCompletionRequest): boolean {
  const last = request.messages?.[request.messages.length - 1];
  return last !== undefined && isToolResult(last);
}

function loopKey(routerId: string, tokenId: string | undefined, request: ChatCompletionRequest): string | undefined {
  const msgs = request.messages ?? [];
  // The turn's own user message: Anthropic clients send tool results as user turns too, so those do not count.
  let lastUser = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.role === 'user' && !carriesToolResult(m)) { lastUser = i; break; }
  }
  if (lastUser < 0) return undefined;
  // cache_control marks where a client's prompt-cache breakpoint sits, not what the turn says: the client moves it
  // from round to round, so it stays out of the key.
  const turn = JSON.stringify(msgs.slice(0, lastUser + 1), (k, v) => (k === 'cache_control' ? undefined : v));
  const h = createHash('sha1').update(turn).digest('hex');
  return `${routerId}:${tokenId ?? '-'}:${h}`;
}

export function rememberToolLoopModel(routerId: string, tokenId: string | undefined, request: ChatCompletionRequest, model: string): void {
  const key = loopKey(routerId, tokenId, request);
  if (!key) return;
  const cutoff = Date.now() - MAX_AGE_MS;
  for (const [k, e] of loopStore) if (e.ts < cutoff) loopStore.delete(k);
  loopStore.set(key, { model, ts: Date.now() });
}

export function recallToolLoopModel(routerId: string, tokenId: string | undefined, request: ChatCompletionRequest): string | undefined {
  const key = loopKey(routerId, tokenId, request);
  const e = key ? loopStore.get(key) : undefined;
  return e && e.ts >= Date.now() - MAX_AGE_MS ? e.model : undefined;
}
