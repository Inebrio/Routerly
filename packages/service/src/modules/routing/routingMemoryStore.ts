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

/** True when the last message is a tool result, i.e. the client is continuing a tool-call loop. */
export function isToolLoopContinuation(request: ChatCompletionRequest): boolean {
  return request.messages?.[request.messages.length - 1]?.role === 'tool';
}

function loopKey(routerId: string, tokenId: string | undefined, request: ChatCompletionRequest): string | undefined {
  const msgs = request.messages ?? [];
  const lastUser = msgs.map(m => m.role).lastIndexOf('user');
  if (lastUser < 0) return undefined;
  const h = createHash('sha1').update(JSON.stringify(msgs.slice(0, lastUser + 1))).digest('hex');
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
