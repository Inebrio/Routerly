import { createHash } from 'node:crypto';
import type { ChatCompletionResponse, StreamChunk } from '@routerly/shared';

/**
 * Round-trip of the reasoning a model produced (ROUT-704). Providers such as DeepSeek and Fireworks want
 * the previous assistant turn's `reasoning_content` back when a tool result continues it, but protocol
 * clients (Anthropic Messages, plain chat) never carry it. The gateway remembers it, keyed by what the
 * client does send back: the tool-call ids, or the text for a turn without tool calls.
 *
 * In memory with a TTL: a continuation arrives seconds or minutes later. After a restart or on another
 * instance the entry is missing and the profile's fallback applies (see normalizeRequest).
 * ponytail: move to a file under data/ if continuations must survive restarts.
 */
const TTL_MS = 60 * 60 * 1000;
const MAX_ENTRIES = 2000;
const store = new Map<string, { reasoning: string; at: number }>();

const textKey = (content: string) => `t:${createHash('sha256').update(content).digest('hex').slice(0, 32)}`;

type Msg = { role?: string; content?: unknown; tool_calls?: { id?: string }[]; [k: string]: unknown };

/** Keys under which the reasoning of an assistant message can be found again. */
function keysOf(m: { content?: unknown; tool_calls?: { id?: string }[] }): string[] {
  const ids = (m.tool_calls ?? []).map(c => c.id).filter((id): id is string => !!id).map(id => `c:${id}`);
  if (ids.length) return ids;
  return typeof m.content === 'string' && m.content ? [textKey(m.content)] : [];
}

export function rememberReasoning(message: { content?: unknown; tool_calls?: { id?: string }[] }, reasoning: string | undefined): void {
  if (!reasoning) return;
  const now = Date.now();
  for (const k of keysOf(message)) {
    store.delete(k); // re-insert last: Map order doubles as LRU
    store.set(k, { reasoning, at: now });
  }
  for (const [k, v] of store) {
    if (store.size <= MAX_ENTRIES && now - v.at <= TTL_MS) break;
    store.delete(k);
  }
}

function recall(m: Msg): string | undefined {
  for (const k of keysOf(m)) {
    const e = store.get(k);
    if (e && Date.now() - e.at <= TTL_MS) return e.reasoning;
  }
  return undefined;
}

/**
 * Puts the remembered reasoning in `field` of every assistant message that lacks it. Returns the same
 * array when nothing changes; never overwrites what the client sent.
 */
export function restoreReasoning<T extends Msg>(messages: T[], field: string): T[] {
  let out: T[] | undefined;
  messages.forEach((m, i) => {
    if (m.role !== 'assistant' || typeof m[field] === 'string') return;
    const r = recall(m);
    if (r === undefined) return;
    out ??= messages.slice();
    out[i] = { ...m, [field]: r };
  });
  return out ?? messages;
}

/** Remembers the reasoning of a non-streaming chat response. */
export function captureResponse(response: ChatCompletionResponse, field: string): void {
  const m = (response as unknown as { choices?: { message?: Msg }[] })?.choices?.[0]?.message;
  if (m && typeof m[field] === 'string') rememberReasoning(m, m[field] as string);
}

/** Passes stream chunks through unchanged and remembers the reasoning once the stream ends. */
export async function* captureStream(chunks: AsyncIterable<StreamChunk>, field: string): AsyncGenerator<StreamChunk> {
  let reasoning = '';
  let content = '';
  const ids: { id?: string }[] = [];
  try {
    for await (const chunk of chunks) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- provider-specific delta fields
      const d = (chunk as any).choices?.[0]?.delta;
      if (typeof d?.[field] === 'string') reasoning += d[field];
      if (typeof d?.content === 'string') content += d.content;
      for (const c of d?.tool_calls ?? []) if (c?.id) ids.push({ id: c.id });
      yield chunk;
    }
  } finally {
    rememberReasoning({ content, tool_calls: ids }, reasoning);
  }
}

export function clearReasoningStore(): void { store.clear(); }
