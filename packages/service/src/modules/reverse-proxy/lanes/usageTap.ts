import { Transform } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { createChunkRecorder, createResponseAssembler, type ReceivedStreamChunk } from '@routerly/shared';

export interface TappedUsage {
  /** Total input tokens, cache reads and writes included (same convention as the SDK adapters). */
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheCreationInputTokens: number;
  /** Assistant text seen in the response; only collected when the tap is asked to (trace content capture). */
  text?: string;
  /** The whole answer recomposed as one `message` object (ROUT-892); same condition as `text`. */
  response?: Record<string, unknown>;
  /** The SSE `data:` payloads as received, capped; same condition as `text`. */
  chunks?: ReceivedStreamChunk[];
  /** How many there were, when more than `chunks` kept. */
  chunksTotal?: number;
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

function collect(acc: Record<string, number>, json: unknown): void {
  if (!json || typeof json !== 'object') return;
  const o = json as { usage?: RawUsage; message?: { usage?: RawUsage } };
  merge(acc, o.usage); // non-stream body and message_delta
  merge(acc, o.message?.usage); // message_start
}

function toUsage(acc: Record<string, number>): TappedUsage {
  const cached = acc['cache_read_input_tokens'] ?? 0;
  const created = acc['cache_creation_input_tokens'] ?? 0;
  return {
    inputTokens: (acc['input_tokens'] ?? 0) + cached + created,
    outputTokens: acc['output_tokens'] ?? 0,
    cachedInputTokens: cached,
    cacheCreationInputTokens: created,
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
  const assembly = captureContent ? createResponseAssembler() : undefined;
  const received = captureContent && sse ? createChunkRecorder(startedAt) : undefined;
  let pending = ''; // SSE: incomplete trailing line; JSON: whole body. ponytail: JSON body buffered whole, fine for non-stream responses.
  const decoder = new StringDecoder('utf8'); // a chunk may end inside a multi-byte character
  let done = false;
  const read = (json: string): void => {
    const parsed: unknown = JSON.parse(json);
    collect(acc, parsed);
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
    onDone({ ...toUsage(acc), ...(text ? { text } : {}), ...(response ? { response } : {}), ...(kept?.chunks.length ? kept : {}) });
  };
  // Without capture only the lines that carry usage are parsed.
  const eat = (line: string): void => {
    if (!line.startsWith('data:') || !(assembly || line.includes('"usage"'))) return;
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
