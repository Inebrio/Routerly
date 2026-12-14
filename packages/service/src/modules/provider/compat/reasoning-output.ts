import type { RouterConfig, StreamChunk } from '@routerly/shared';

/**
 * Where the model's reasoning reaches the client (ROUT-1334). Providers name it differently: DeepSeek and
 * the standard chat field `reasoning_content`, Ollama's native API `thinking`, Ollama /v1 and OpenRouter
 * `reasoning`. With `reasoningOutput: 'standard'` the lanes give it back in each endpoint's standard field;
 * with `'hide'` the chat lanes take it out of the answer (the trace keeps it); absent, the answer goes out
 * as the provider sent it.
 */
export function reasoningToClient(router: Pick<RouterConfig, 'reasoningOutput'> | undefined): boolean {
  return router?.reasoningOutput === 'standard';
}

/** `hide`: the answer carries no readable reasoning (ROUT-1340). */
export function reasoningHidden(router: Pick<RouterConfig, 'reasoningOutput'> | undefined): boolean {
  return router?.reasoningOutput === 'hide';
}

/** The names a chat message or delta carries reasoning text under; one list for reading, moving and hiding. */
const REASONING_FIELDS = ['reasoning_content', 'thinking', 'reasoning'] as const;

/** The reasoning text of a chat message or delta under any of its provider names; '' when none. */
export function reasoningOf(m: unknown): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider payload
  const o = m as any;
  for (const f of REASONING_FIELDS) { const v = o?.[f]; if (typeof v === 'string' && v) return v; }
  return '';
}

type Message = Record<string, unknown>;

/** The assistant messages passed through `change`; the same value when none of them changes. */
function mapAssistant<T>(messages: T, change: (m: Message) => Message): T {
  if (!Array.isArray(messages)) return messages;
  let changed = false;
  const out = messages.map((m: Message) => {
    const next = m?.role === 'assistant' ? change(m) : m;
    if (next !== m) changed = true;
    return next;
  });
  return (changed ? out : messages) as T;
}

/**
 * Renames the reasoning of every earlier assistant turn to `field`, the only name the provider reads
 * (ROUT-1046); text already in `field` wins. Turns without readable reasoning are left as they are.
 */
export function reasoningInto<T>(messages: T, field: string): T {
  return mapAssistant(messages, (m) => {
    const aliases = REASONING_FIELDS.filter(f => f !== field && typeof m[f] === 'string');
    const own = m[field];
    const text = typeof own === 'string' && own ? own : reasoningOf(m);
    if (!aliases.length || !text) return m;
    const next: Message = { ...m, [field]: text };
    for (const f of aliases) delete next[f];
    return next;
  });
}

/** What `withoutReasoning` drops: also OpenRouter's `reasoning_details`, which strict providers refuse (ROUT-1414). */
const HISTORY_REASONING_FIELDS = [...REASONING_FIELDS, 'reasoning_details'] as const;

/** The history without any reasoning field on its assistant turns (ROUT-1046). */
export function withoutReasoning<T>(messages: T): T {
  return mapAssistant(messages, (m) => {
    if (!HISTORY_REASONING_FIELDS.some(f => f in m)) return m;
    const next: Message = { ...m };
    for (const f of HISTORY_REASONING_FIELDS) delete next[f];
    return next;
  });
}

/** Moves `thinking` / `reasoning` to `reasoning_content` in place; an existing `reasoning_content` wins. */
function normalizeOne(m: Record<string, unknown> | undefined): void {
  if (!m || typeof m !== 'object') return;
  const text = reasoningOf(m);
  delete m.thinking;
  if (typeof m.reasoning === 'string') delete m.reasoning;
  if (text) m.reasoning_content = text;
}

/** Normalises every choice's message of a chat completion, in place. */
export function normalizeReasoningResponse(resp: unknown): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider payload
  for (const c of (resp as any)?.choices ?? []) normalizeOne(c?.message);
}

/** Same rule on each delta of a chat stream. */
export async function* normalizeReasoningStream(chunks: AsyncIterable<StreamChunk>): AsyncGenerator<StreamChunk> {
  for await (const chunk of chunks) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider payload
    for (const c of (chunk as any)?.choices ?? []) normalizeOne(c?.delta);
    yield chunk;
  }
}

/** OpenRouter `reasoning_details` entries the client sends back on the next tool turn: signatures and encrypted blobs, not text. */
const isReadableDetail = (d: unknown): boolean => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider payload
  const t = (d as any)?.type;
  return t === 'reasoning.text' || t === 'reasoning.summary';
};

/** Takes the readable reasoning out of a chat message or delta; true when something was removed. */
function stripOne(m: Record<string, unknown> | undefined): boolean {
  if (!m || typeof m !== 'object') return false;
  let removed = false;
  for (const f of REASONING_FIELDS) if (f in m) { delete m[f]; removed = true; }
  const details = m.reasoning_details;
  if (Array.isArray(details)) {
    const kept = details.filter(d => !isReadableDetail(d));
    if (kept.length < details.length) { if (kept.length) m.reasoning_details = kept; else delete m.reasoning_details; removed = true; }
  } else if ('reasoning_details' in m) { delete m.reasoning_details; removed = true; }
  return removed;
}

/** `hide` on a chat completion: removes the reasoning from every choice's message, in place. */
export function stripReasoningResponse(resp: unknown): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider payload
  for (const c of (resp as any)?.choices ?? []) stripOne(c?.message);
}

const meaningful = (v: unknown): boolean => v != null && v !== '' && !(Array.isArray(v) && v.length === 0);

/**
 * `hide` on a chat stream: removes the reasoning from each delta. A chunk that only carried reasoning
 * (nothing left in the delta, no finish_reason, logprobs, usage or error) is dropped, so the client gets
 * no empty deltas.
 */
export async function* stripReasoningStream(chunks: AsyncIterable<StreamChunk>): AsyncGenerator<StreamChunk> {
  for await (const chunk of chunks) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider payload
    const c = chunk as any;
    const choices: Array<Record<string, unknown>> = Array.isArray(c?.choices) ? c.choices : [];
    let removed = false;
    for (const ch of choices) if (stripOne(ch?.delta as Record<string, unknown> | undefined)) removed = true;
    const left = (ch: Record<string, unknown>) =>
      Object.values((ch.delta as Record<string, unknown>) ?? {}).some(meaningful) || meaningful(ch.finish_reason) || meaningful(ch.logprobs);
    if (removed && !meaningful(c.usage) && !meaningful(c.error) && choices.every(ch => !left(ch))) continue;
    yield chunk;
  }
}

export interface ReasoningOnly { reasoningChars: number }

/** A response whose first choice carries reasoning but no text and no tool call; undefined otherwise. */
export function reasoningOnlyOf(resp: unknown): ReasoningOnly | undefined {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider payload
  const m = (resp as any)?.choices?.[0]?.message;
  const reasoning = reasoningOf(m);
  if (!reasoning || m?.content?.length || m?.tool_calls?.length) return undefined; // string or parts list
  return { reasoningChars: reasoning.length };
}

/** Passes a chat stream through and, once it ends with reasoning but no text and no tool call, reports it. */
export async function* tapReasoningOnly(chunks: AsyncIterable<StreamChunk>, report: (r: ReasoningOnly) => void): AsyncGenerator<StreamChunk> {
  let reasoningChars = 0;
  let answered = false;
  for await (const chunk of chunks) {
    const delta = chunk.choices?.[0]?.delta;
    reasoningChars += reasoningOf(delta).length;
    if (delta?.content || delta?.tool_calls?.length) answered = true;
    yield chunk;
  }
  if (reasoningChars > 0 && !answered) report({ reasoningChars });
}

/**
 * Blocks a gateway-made answer leaves in the history that Anthropic refuses (ROUT-1334): `thinking` with an
 * empty or missing signature (the gateway signs nothing) and empty `text`. Signed thinking and
 * `redacted_thinking` stay. An assistant message left empty keeps one minimal text block. Messages with
 * nothing to drop are returned as they are (same array when none changes).
 */
export function dropUnsignedThinking(messages: unknown): unknown {
  if (!Array.isArray(messages)) return messages;
  let changed = false;
  const out = messages.map((m: { role?: unknown; content?: unknown }) => {
    if (m?.role !== 'assistant' || !Array.isArray(m.content)) return m;
    const kept = m.content.filter((b: { type?: unknown; signature?: unknown; text?: unknown }) =>
      !(b?.type === 'thinking' && !(typeof b.signature === 'string' && b.signature)) && !(b?.type === 'text' && b.text === ''));
    if (kept.length === m.content.length) return m;
    changed = true;
    return { ...m, content: kept.length ? kept : [{ type: 'text', text: '(no content)' }] };
  });
  return changed ? out : messages;
}
