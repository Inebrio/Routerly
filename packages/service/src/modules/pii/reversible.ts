import type { RouterConfig } from '@routerly/shared';
import { mergePolicies, scrubPii, type EffectivePii } from './piiScrubber.js';

/**
 * Reversible PII masking (ROUT-565). The request is masked with numbered
 * placeholders (`[EMAIL_1]`), the upstream only ever sees those, and the answer
 * given back to the client has them swapped for the original values.
 *
 * The map lives in memory on the request context and is dropped with it: nothing
 * is written to disk, trace, usage, cache or log, and two requests never share one.
 * Multi-turn needs no storage: the client resends the history with the original
 * values and masking is deterministic (numbering follows first appearance).
 */

const TOKEN = /\[([A-Z][A-Z_]*)_(\d+)\]/g;
/** An unclosed `[LABEL_12` at the end of a chunk: held back until it closes or stops looking like a placeholder. */
const OPEN_TOKEN = /^\[(?:[A-Z][A-Z_]*\d*)?$/;
const MAX_HELD = 40;

export class PlaceholderMap {
  private readonly byValue = new Map<string, string>();
  private readonly byToken = new Map<string, string>();
  private readonly used = new Set<string>();
  private readonly counters = new Map<string, number>();
  /** How many placeholders were swapped back (a count only: the trace never carries values). */
  restored = 0;

  get size(): number { return this.byToken.size; }

  /** Marks placeholder-shaped text already in the input: those indices are never assigned and never restored. */
  reserve(text: string): void {
    for (const m of text.matchAll(TOKEN)) this.used.add(m[0]);
  }

  tokenFor(label: string, value: string): string {
    const key = `${label}\0${value}`;
    const known = this.byValue.get(key);
    if (known) return known;
    let n = this.counters.get(label) ?? 0;
    let token: string;
    do { n += 1; token = `[${label}_${n}]`; } while (this.used.has(token));
    this.counters.set(label, n);
    this.byValue.set(key, token);
    this.byToken.set(token, value);
    this.used.add(token);
    return token;
  }

  /** Swaps known placeholders back; unknown ones stay. `json` escapes the value for use inside a JSON string. */
  restore(text: string, json = false): string {
    if (this.byToken.size === 0 || !text.includes('[')) return text;
    return text.replace(TOKEN, (tok) => {
      const v = this.byToken.get(tok);
      if (v === undefined) return tok;
      this.restored += 1;
      return json ? JSON.stringify(v).slice(1, -1) : v;
    });
  }

  clear(): void {
    this.byValue.clear(); this.byToken.clear(); this.used.clear(); this.counters.clear();
  }
}

type Visit = (s: string) => string;

/** Applies `fn` to every text the masking covers: string content, `text` parts, tool-call arguments. */
function mapMessageStrings(message: unknown, fn: Visit): unknown {
  if (!message || typeof message !== 'object') return message;
  const m = message as { content?: unknown; tool_calls?: unknown };
  const out: Record<string, unknown> = { ...(message as Record<string, unknown>) };
  if (typeof m.content === 'string') out.content = fn(m.content);
  else if (Array.isArray(m.content)) {
    out.content = m.content.map((part: unknown) => {
      const p = part as { type?: string; text?: unknown } | null;
      return p && p.type === 'text' && typeof p.text === 'string' ? { ...p, text: fn(p.text) } : part;
    });
  }
  if (Array.isArray(m.tool_calls)) {
    out.tool_calls = m.tool_calls.map((tc: unknown) => {
      const f = (tc as { function?: { arguments?: unknown } } | null)?.function;
      return f && typeof f.arguments === 'string' ? { ...(tc as object), function: { ...f, arguments: fn(f.arguments) } } : tc;
    });
  }
  return out;
}

/**
 * Masks the request messages with the shared map. Two passes: first every
 * placeholder-shaped text already present is reserved (collision rule), then values are replaced.
 */
export function maskMessages(
  messages: unknown[],
  effective: EffectivePii,
  map: PlaceholderMap,
): { messages: unknown[]; redacted: string[]; counts: Record<string, number>; scanned: number } {
  for (const m of messages) mapMessageStrings(m, (s) => { map.reserve(s); return s; });
  const entities = effective.entities ?? [];
  const patterns = effective.customPatterns ?? [];
  const found = new Set<string>();
  const counts: Record<string, number> = {};
  let scanned = 0;
  const masked = messages.map((m) => mapMessageStrings(m, (s) => {
    scanned += 1;
    const r = scrubPii(s, entities, patterns, (label, value) => map.tokenFor(label, value));
    r.found.forEach((e) => found.add(e));
    for (const [k, n] of Object.entries(r.counts)) counts[k] = (counts[k] ?? 0) + n;
    return r.text;
  }));
  return { messages: masked, redacted: [...found], counts, scanned };
}

/**
 * Restores a completed (non-streaming) body in place: OpenAI `choices[].message`
 * (content, tool_calls arguments) or Anthropic `content[]` (text, tool_use input).
 * Schema and JSON stay intact: tool arguments are restored with JSON escaping.
 */
export function restoreBody(body: unknown, map: PlaceholderMap): void {
  const b = body as { choices?: unknown; content?: unknown } | undefined;
  if (!b) return;
  for (const c of Array.isArray(b.choices) ? b.choices : []) {
    const msg = (c as { message?: { content?: unknown; tool_calls?: unknown } }).message;
    if (!msg) continue;
    if (typeof msg.content === 'string') msg.content = map.restore(msg.content);
    for (const tc of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
      const f = (tc as { function?: { arguments?: unknown } }).function;
      if (f && typeof f.arguments === 'string') f.arguments = map.restore(f.arguments, true);
    }
  }
  const deep = (v: unknown): unknown => {
    if (typeof v === 'string') return map.restore(v);
    if (Array.isArray(v)) return v.map(deep);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)]));
    return v;
  };
  for (const blk of Array.isArray(b.content) ? b.content : []) {
    const x = blk as { type?: string; text?: unknown; input?: unknown };
    if (x?.type === 'text' && typeof x.text === 'string') x.text = map.restore(x.text);
    else if (x?.type === 'tool_use' && x.input !== undefined) x.input = deep(x.input);
  }
}

/**
 * Streaming restore for one text stream (a content block or one tool call's
 * arguments). Holds back an unclosed `[LABEL_n` tail so a placeholder split across
 * chunks is still restored; everything else is emitted at once.
 */
export class StreamingRestorer {
  private buffer = '';
  constructor(private readonly map: PlaceholderMap, private readonly json = false) {}

  push(text: string): string {
    this.buffer += text;
    const open = this.buffer.lastIndexOf('[');
    if (open >= 0) {
      const tail = this.buffer.slice(open);
      if (tail.length <= MAX_HELD && OPEN_TOKEN.test(tail)) {
        const head = this.buffer.slice(0, open);
        this.buffer = tail;
        return this.map.restore(head, this.json);
      }
    }
    const out = this.buffer;
    this.buffer = '';
    return this.map.restore(out, this.json);
  }

  /** End of stream: the held tail can no longer complete, so it goes out as received. */
  flush(): string { return this.drain(); }

  /** Abort / incomplete output: whatever is held goes out unrestored. Never a partial restore. */
  drain(): string {
    const out = this.buffer;
    this.buffer = '';
    return out;
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any -- untyped provider/SDK payload */
/** Restores an OpenAI chat-chunk stream. Wrap OUTSIDE every other response wrapper (restore is the last step). */
export async function* wrapWithStreamingRestorer(iter: AsyncIterable<any>, map: PlaceholderMap): AsyncGenerator<unknown> {
  const text = new Map<number, StreamingRestorer>();
  const tools = new Map<string, StreamingRestorer>();
  const tr = (choice: number): StreamingRestorer => { let r = text.get(choice); if (!r) text.set(choice, (r = new StreamingRestorer(map))); return r; };
  const tl = (choice: number, idx: number): StreamingRestorer => {
    const k = `${choice}:${idx}`;
    let r = tools.get(k);
    if (!r) tools.set(k, (r = new StreamingRestorer(map, true)));
    return r;
  };
  let last: any;
  const tailChunk = (): any => {
    const choices: any[] = [];
    for (const [i, r] of text) { const t = r.drain(); if (t) choices.push({ index: i, delta: { content: t }, finish_reason: null }); }
    for (const [k, r] of tools) {
      const t = r.drain();
      if (!t) continue;
      const [c, idx] = k.split(':').map(Number);
      choices.push({ index: c, delta: { tool_calls: [{ index: idx, function: { arguments: t } }] }, finish_reason: null });
    }
    return choices.length ? { id: last?.id, object: 'chat.completion.chunk', created: last?.created, model: last?.model, choices } : undefined;
  };
  try {
    for await (const chunk of iter) {
      last = chunk;
      const choices = Array.isArray(chunk?.choices) ? chunk.choices : [];
      if (choices.length === 0) { yield chunk; continue; }
      const outChoices = choices.map((c: any) => {
        const ci = c.index ?? 0;
        const delta = { ...(c.delta ?? {}) };
        if (typeof delta.content === 'string') delta.content = tr(ci).push(delta.content);
        if (Array.isArray(delta.tool_calls)) {
          delta.tool_calls = delta.tool_calls.map((t: any) => (typeof t?.function?.arguments === 'string'
            ? { ...t, function: { ...t.function, arguments: tl(ci, t.index ?? 0).push(t.function.arguments) } }
            : t));
        }
        if (c.finish_reason) {
          const r = text.get(ci);
          if (r) delta.content = (delta.content ?? '') + r.flush();
          for (const [k, tr2] of tools) {
            const [kc, idx] = k.split(':').map(Number);
            const rest = kc === ci ? tr2.flush() : '';
            if (!rest) continue;
            delta.tool_calls = [...(delta.tool_calls ?? []), { index: idx, function: { arguments: rest } }];
          }
        }
        return { ...c, delta };
      });
      yield { ...chunk, choices: outChoices };
    }
    const rest = tailChunk();
    if (rest) yield rest;
  } catch (err) {
    const rest = tailChunk(); // abort: held text goes out as received, never half-restored
    if (rest) yield rest;
    throw err;
  } finally {
    map.clear();
  }
}

/** Said when a lane cannot restore: it fails closed rather than send the value in clear or leave placeholders in the answer. */
export const REVERSIBLE_UNSUPPORTED_MESSAGE =
  'Reversible PII masking is not supported on this route (verbatim pass-through): the request was not forwarded. Use a redact policy or a non-pass-through route.';

/** Whether the router masks its request reversibly: an input policy in reversible mode that has something to look for. */
export function reversiblePiiActive(router: RouterConfig | undefined): boolean {
  const policies = router?.pii?.policies;
  if (!policies?.length) return false;
  const effective = mergePolicies(policies, 'input', 'reversible');
  return !!(effective.entities?.length || effective.customPatterns?.length);
}
