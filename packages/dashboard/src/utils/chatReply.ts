import { createResponseAssembler } from '@routerly/shared';

/** One `data:` payload of a stream, with its arrival time from the moment the request was sent. */
export interface ReceivedChunk { at: number; data: string }

/** What the technical view of a reply shows (ROUT-892). */
export interface RawReply {
  response?: Record<string, unknown>;
  chunks: ReceivedChunk[];
  interrupted: boolean;
  error?: string;
}

/** The connection dropped while the answer was being read. */
export class StreamCutError extends Error {}

/**
 * Reads one chat reply, streamed (SSE) or whole (JSON), calling `onData` for every parsed
 * event. What was received stays readable through `raw()` after a stop or a failure.
 */
export function createChatReply(startedAt: number) {
  const assembly = createResponseAssembler();
  const chunks: ReceivedChunk[] = [];
  let whole: Record<string, unknown> | undefined;
  let streamed = false;
  let sawDone = false;
  let finished = false;

  async function read(res: Response, onData: (data: any) => void): Promise<void> { // eslint-disable-line @typescript-eslint/no-explicit-any -- provider payload
    // Non-streaming reply (stream:false, e.g. a response-blocking rule): one JSON body, not SSE.
    streamed = !(res.headers.get('content-type') ?? '').includes('application/json');
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    function take(payload: string): void {
      let data: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- provider payload
      try { data = JSON.parse(payload); } catch { return; }
      if (data?.type === 'result') return;
      assembly.push(data);
      if (data?.type === 'error' || data?.error) throw new Error(data.message || data.error?.message || 'Service error');
      if (!streamed) whole = data;
      onData(data);
    }

    function line(text: string): void {
      if (!text.startsWith('data:')) return;
      const payload = text.slice(5).trim();
      if (payload === '[DONE]') { sawDone = true; return; }
      if (!payload) return;
      chunks.push({ at: Date.now() - startedAt, data: payload });
      take(payload);
    }

    for (;;) {
      let step: ReadableStreamReadResult<Uint8Array>;
      try {
        step = await reader.read();
      } catch (e) {
        if (e instanceof Error && e.name === 'AbortError') throw e;
        throw new StreamCutError(e instanceof Error ? e.message : String(e));
      }
      if (step.done) break;
      buffer += decoder.decode(step.value, { stream: true });
      if (!streamed) continue;
      // Lines can be split across two network reads.
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      lines.forEach(line);
    }
    buffer += decoder.decode();
    const tail = buffer.trim();
    if (tail) { if (streamed) line(tail); else take(tail); }
    finished = true;
  }

  /** Undefined when nothing of a reply arrived. */
  function raw(): RawReply | undefined {
    const assembled = assembly.result();
    const response = assembled.response ?? whole;
    if (!response && chunks.length === 0) return undefined;
    // A stream that closed without its end marker and without saying how it ended was cut too.
    const interrupted = !finished || (streamed && !sawDone && !assembled.complete);
    return {
      ...(response ? { response } : {}),
      chunks: [...chunks],
      interrupted,
      ...(assembled.error ? { error: assembled.error } : {}),
    };
  }

  return { read, raw };
}
