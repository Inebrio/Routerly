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
// tool results. The turn is identified by a hash of the messages up to the start of the turn,
// so clients that send no conversation id (Open WebUI) are covered too.
// Every lane is read the same way (ROUT-1030): chat sends a `tool` message, /v1/messages sends
// `tool_result` blocks inside a `user` message, /v1/responses is converted to chat before routing.
import { createHash } from 'node:crypto';
import { stripSystemReminders } from './request-content.js';

const loopStore = new Map<string, RoutingMemoryEntry>();

type LoopMessage = { role?: string; content?: unknown };
type LoopRequest = { messages?: LoopMessage[] };

const REMINDER_TAG = '<system-reminder>';
/** Blocks that carry new user input on their own (an image or a file, no text needed). */
const INPUT_BLOCK_TYPES = new Set(['image', 'image_url', 'document', 'file', 'input_file']);

type Block = { type?: unknown; text?: unknown };

function isReminderOnlyText(b: unknown): boolean {
  if (!b || typeof b !== 'object') return false;
  const block = b as Block;
  return block.type === 'text' && typeof block.text === 'string'
    && block.text.includes(REMINDER_TAG) && stripSystemReminders(block.text) === '';
}

/** A user message carries new input when it has non-reminder text or an image/file block. */
function carriesNewInput(content: unknown): boolean {
  if (typeof content === 'string') return content.includes(REMINDER_TAG) ? stripSystemReminders(content) !== '' : content !== '';
  if (!Array.isArray(content)) return false;
  return content.some(b => {
    if (!b || typeof b !== 'object') return false;
    const block = b as Block;
    if (block.type === 'text') return typeof block.text === 'string' && stripSystemReminders(block.text) !== '';
    return typeof block.type === 'string' && INPUT_BLOCK_TYPES.has(block.type);
  });
}

/** True when the last message is a tool result, i.e. the client is continuing a tool-call loop. */
export function isToolLoopContinuation(request: LoopRequest): boolean {
  const msgs = request.messages ?? [];
  const last = msgs[msgs.length - 1];
  if (!last) return false;
  if (last.role === 'tool') return true;
  if (last.role !== 'user' || !Array.isArray(last.content)) return false;
  const hasToolResult = last.content.some(b => (b as Block | null)?.type === 'tool_result');
  return hasToolResult && !carriesNewInput(last.content);
}

/** Index of the message that starts the current turn: the last user message with new input. */
function turnStart(msgs: LoopMessage[]): number {
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]!.role === 'user' && carriesNewInput(msgs[i]!.content)) return i;
  }
  return -1;
}

/**
 * Normalises what changes between rounds without changing the turn: reminders added by the
 * client, `cache_control` markers that move to the last blocks. Other content is kept as is.
 */
function normalizeForKey(v: unknown): unknown {
  if (typeof v === 'string') return v.includes(REMINDER_TAG) ? stripSystemReminders(v) : v;
  if (Array.isArray(v)) return v.filter(b => !isReminderOnlyText(b)).map(normalizeForKey);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) {
      if (k !== 'cache_control') out[k] = normalizeForKey(val);
    }
    return out;
  }
  return v;
}

function loopKey(routerId: string, tokenId: string | undefined, request: LoopRequest): string | undefined {
  const msgs = request.messages ?? [];
  const start = turnStart(msgs);
  if (start < 0) return undefined;
  const h = createHash('sha1').update(JSON.stringify(msgs.slice(0, start + 1).map(normalizeForKey))).digest('hex');
  return `${routerId}:${tokenId ?? '-'}:${h}`;
}

/**
 * Id of the turn a client call belongs to (`UsageRecord.taskId`, ROUT-1135): the same
 * key as the tool-loop pin, hashed and truncated, so no text can be read back from it.
 * Undefined when the request carries no user turn (no message history).
 */
export function turnTaskId(routerId: string, tokenId: string | undefined, request: unknown): string | undefined {
  const messages = (request as { messages?: unknown } | null | undefined)?.messages;
  // Runs before validation: anything that is not a list of objects has no turn.
  if (!Array.isArray(messages) || !messages.every(m => m !== null && typeof m === 'object')) return undefined;
  const key = loopKey(routerId, tokenId, { messages: messages as LoopMessage[] });
  return key ? createHash('sha256').update(key).digest('hex').slice(0, 16) : undefined;
}

export function rememberToolLoopModel(routerId: string, tokenId: string | undefined, request: LoopRequest, model: string): void {
  const key = loopKey(routerId, tokenId, request);
  if (!key) return;
  const cutoff = Date.now() - MAX_AGE_MS;
  for (const [k, e] of loopStore) if (e.ts < cutoff) loopStore.delete(k);
  loopStore.set(key, { model, ts: Date.now() });
}

export function recallToolLoopModel(routerId: string, tokenId: string | undefined, request: LoopRequest): string | undefined {
  const key = loopKey(routerId, tokenId, request);
  const e = key ? loopStore.get(key) : undefined;
  return e && e.ts >= Date.now() - MAX_AGE_MS ? e.model : undefined;
}
