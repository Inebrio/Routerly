import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { createChunkRecorder, createResponseAssembler, type ReceivedStreamChunk } from '@routerly/shared';
import { readCacheUsage } from '../../../lib/cache-usage.js';

export interface TappedUsage {
  /** Total input tokens, cache reads and writes included (same convention as the SDK adapters). */
  inputTokens: number;
  outputTokens: number;
  /** Cache reads and writes, present only when the provider reported them (0 included). */
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  /** Assistant text seen in the response; only collected when the tap is asked to (trace content capture). */
  text?: string;
  /** The whole answer recomposed as one `message` object (ROUT-892); same condition as `text`. */
  response?: Record<string, unknown>;
  /** The SSE `data:` payloads as received, capped; same condition as `text`. */
  chunks?: ReceivedStreamChunk[];
  /** How many there were, when more than `chunks` kept. */
  chunksTotal?: number;
  /** The provider's `stop_reason` for the answer (ROUT-1102). Absent when the response did not carry one. */
  stopReason?: string;
  /** `tool_use` blocks in the answer (ROUT-1102). Absent when the response was not an Anthropic message. */
  toolCalls?: number;
  /** Streamed answers only: from `startedAt` to the first output event (see `isOutputEvent`, ROUT-1297). */
  ttftMs?: number;
  /** Streamed answers only: output events received, same definition. */
  outputChunks?: number;
}

type RawUsage = Record<string, unknown> | undefined;

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** Fold one Anthropic `usage` object into the running totals; later values win. */
function merge(acc: Record<string, number>, u: RawUsage): void {
  if (!u) return;
  for (const k of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
    const v = num(u[k]);
    if (v !== undefined) acc[k] = v;
  }
}

/** What the answer ended with and how many tool calls it made (ROUT-1102), folded from the same events as the usage. */
interface AnswerFacts { stopReason?: string; toolCalls: number; answered: boolean; firstOutputAt?: number; outputChunks: number }

/**
 * An output event carries part of the answer: a text, thinking or tool-input delta, or the start of a `tool_use`
 * block (the tool name is already output). Same definition as `isOutputChunk` of the chat lane (ROUT-1297).
 */
export function isOutputEvent(o: { type?: unknown; delta?: { type?: unknown }; content_block?: { type?: unknown } }): boolean {
  if (o.type === 'content_block_delta') return o.delta?.type === 'text_delta' || o.delta?.type === 'thinking_delta' || o.delta?.type === 'input_json_delta';
  return o.type === 'content_block_start' && o.content_block?.type === 'tool_use';
}

function collect(acc: Record<string, number>, json: unknown, facts: AnswerFacts): void {
  if (!json || typeof json !== 'object') return;
  const o = json as {
    type?: unknown; usage?: RawUsage; message?: { usage?: RawUsage };
    delta?: { stop_reason?: unknown; type?: unknown }; stop_reason?: unknown;
    content_block?: { type?: unknown }; content?: unknown;
  };
  merge(acc, o.usage); // non-stream body and message_delta
  merge(acc, o.message?.usage); // message_start
  if (o.type === 'message_start' || o.type === 'message_delta') facts.answered = true;
  if (typeof o.delta?.stop_reason === 'string') facts.stopReason = o.delta.stop_reason; // message_delta
  if (typeof o.stop_reason === 'string') facts.stopReason = o.stop_reason; // non-stream body
  if (o.type === 'content_block_start' && o.content_block?.type === 'tool_use') facts.toolCalls++;
  if (isOutputEvent(o)) {
    facts.outputChunks++;
    facts.firstOutputAt ??= Date.now();
  }
  if (Array.isArray(o.content)) {
    facts.answered = true; // non-stream body
    facts.toolCalls = o.content.filter(b => (b as { type?: unknown })?.type === 'tool_use').length;
  }
}

function toUsage(acc: Record<string, number>): TappedUsage {
  const cache = readCacheUsage(acc);
  return {
    inputTokens: (acc['input_tokens'] ?? 0) + (cache.cachedInputTokens ?? 0) + (cache.cacheCreationInputTokens ?? 0),
    outputTokens: acc['output_tokens'] ?? 0,
    ...cache,
  };
}

/** The text blocks of a recomposed Anthropic message, in order. */
function answerText(response: Record<string, unknown>): string {
  const content = Array.isArray(response['content']) ? response['content'] as Array<{ type?: string; text?: unknown }> : [];
  return content.map((b) => (b?.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('');
}

/**
 * Pass-through Transform: every chunk is forwarded untouched, while a side copy
 * is parsed for the Anthropic `usage` block (SSE `message_start`/`message_delta`
 * or a plain JSON body). `onDone` fires exactly once, when the stream ends or
 * is torn down, with whatever usage was seen. Parse errors are swallowed: the
 * client's bytes are never affected.
 */
export function createUsageTap(contentType: string | null, onDone: (u: TappedUsage) => void, captureContent = false, startedAt = Date.now()): Transform {
  const sse = (contentType ?? '').toLowerCase().includes('text/event-stream');
  const acc: Record<string, number> = {};
  const facts: AnswerFacts = { toolCalls: 0, answered: false, outputChunks: 0 };
  const assembly = captureContent ? createResponseAssembler() : undefined;
  const received = captureContent && sse ? createChunkRecorder(startedAt) : undefined;
  let pending = ''; // SSE: incomplete trailing line; JSON: whole body. ponytail: JSON body buffered whole, fine for non-stream responses.
  const decoder = new StringDecoder('utf8'); // a chunk may end inside a multi-byte character
  let done = false;
  const read = (json: string): void => {
    const parsed: unknown = JSON.parse(json);
    collect(acc, parsed, facts);
    assembly?.push(parsed);
  };
  const finish = (): void => {
    if (done) return;
    done = true;
    if (!sse && pending) {
      try { read(pending); } catch { /* not JSON */ }
    }
    const response = assembly?.result().response;
    const text = response ? answerText(response) : '';
    const kept = received?.content();
    onDone({
      ...toUsage(acc),
      ...(text ? { text } : {}),
      ...(response ? { response } : {}),
      ...(kept?.chunks.length ? kept : {}),
      ...(facts.stopReason !== undefined ? { stopReason: facts.stopReason } : {}),
      ...(facts.answered ? { toolCalls: facts.toolCalls } : {}),
      ...(sse && facts.firstOutputAt !== undefined ? { ttftMs: facts.firstOutputAt - startedAt, outputChunks: facts.outputChunks } : {}),
    });
  };
  // Without capture only the lines that carry usage are parsed.
  const eat = (line: string): void => {
    const wanted = assembly || line.includes('"usage"') || line.includes('"stop_reason"') || line.includes('"tool_use"') || line.includes('"content_block_delta"');
    if (!line.startsWith('data:') || !wanted) return;
    const payload = line.slice(5).trim();
    if (payload && payload !== '[DONE]') received?.push(payload);
    try { read(payload); } catch { /* ignore */ }
  };
  const t = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      try {
        pending += decoder.write(chunk);
        if (sse) {
          const lines = pending.split('\n');
          pending = lines.pop() ?? '';
          for (const l of lines) eat(l);
        }
      } catch { /* never break the stream */ }
      cb(null, chunk);
    },
    flush(cb) {
      pending += decoder.end();
      if (sse) { eat(pending); pending = ''; }
      finish();
      cb();
    },
  });
  t.on('close', finish);
  return t;
}
