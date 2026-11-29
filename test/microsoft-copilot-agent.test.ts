import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
// Plain ESM helper with no build step, shared with the agent that ships in tools/.
import { relayChat, failureFromStatus, RelayError } from '../tools/microsoft-copilot-agent/relay.mjs';

const BASE = 'https://routerly.example.com';
const TOKEN = 'sk-rt-test-token';

/** A fetch stub that answers with `chunks` as a streamed body. */
function streamingFetch(chunks: string[], status = 200, calls: { url?: string; init?: RequestInit }[] = []) {
  const encoder = new TextEncoder();
  return async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    });
    return new Response(body, { status, headers: { 'content-type': 'text/event-stream' } });
  };
}

const delta = (text: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;

async function run(fetchImpl: (url: string, init: RequestInit) => Promise<Response>, extra: object = {}) {
  const parts: string[] = [];
  const result = await relayChat({
    baseUrl: BASE,
    token: TOKEN,
    model: 'routerly/ada',
    messages: [{ role: 'user', content: 'hi' }],
    onDelta: (d: string) => parts.push(d),
    fetchImpl,
    ...extra,
  });
  return { result, parts };
}

async function failureOf(promise: Promise<unknown>): Promise<RelayError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(RelayError);
    return err as RelayError;
  }
  throw new Error('expected relayChat to reject');
}

describe('relayChat', () => {
  it('posts a streaming chat request with the router token', async () => {
    const calls: { url?: string; init?: RequestInit }[] = [];
    await run(streamingFetch([delta('ok'), 'data: [DONE]\n\n'], 200, calls));
    expect(calls[0].url).toBe(`${BASE}/v1/chat/completions`);
    const headers = calls[0].init?.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(String(calls[0].init?.body))).toEqual({
      model: 'routerly/ada',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
    });
  });

  it('streams deltas and completes at [DONE], even when events split across chunks', async () => {
    const whole = delta('Hel') + delta('lo');
    const chunks = [whole.slice(0, 7), whole.slice(7, 40), whole.slice(40), 'data: [DONE]\n\n'];
    const { result, parts } = await run(streamingFetch(chunks));
    expect(parts).toEqual(['Hel', 'lo']);
    expect(result).toEqual({ text: 'Hello', complete: true });
  });

  it('accepts CRLF line endings and a last line without a newline', async () => {
    const { result } = await run(streamingFetch([`${delta('a').replace('\n\n', '\r\n\r\n')}data: [DONE]`]));
    expect(result).toEqual({ text: 'a', complete: true });
  });

  it('keeps the partial text and reports it incomplete when the stream breaks after text', async () => {
    // Pull-based, so the error comes only after the first chunk was read.
    const encoder = new TextEncoder();
    let sent = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(encoder.encode(delta('partial')));
          } else {
            controller.error(new Error('socket reset'));
          }
        },
      },
      { highWaterMark: 0 }
    );
    const fetchImpl = async () => new Response(body, { status: 200 });
    const { result } = await run(fetchImpl);
    expect(result.text).toBe('partial');
    expect(result.complete).toBe(false);
  });

  it('reports incomplete when the stream ends without [DONE] after text', async () => {
    const { result } = await run(streamingFetch([delta('cut')]));
    expect(result).toMatchObject({ text: 'cut', complete: false });
  });

  it('fails with stream_broken when the stream ends before any text', async () => {
    const err = await failureOf(run(streamingFetch([])));
    expect(err.code).toBe('stream_broken');
  });

  it('fails with stream_error when Routerly sends an error event before any text', async () => {
    const err = await failureOf(run(streamingFetch([`data: ${JSON.stringify({ error: { message: 'x' } })}\n\n`])));
    expect(err.code).toBe('stream_error');
  });

  it('gives up when the stream is silent for longer than the idle limit', async () => {
    const fetchImpl = async (_url: string, init: RequestInit) => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          init.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
        },
      });
      return new Response(body, { status: 200 });
    };
    const err = await failureOf(run(fetchImpl, { idleMs: 30 }));
    expect(err.code).toBe('idle');
  });

  it('reports an unreachable Routerly without the token', async () => {
    const fetchImpl = async () => {
      throw new TypeError('fetch failed');
    };
    const err = await failureOf(run(fetchImpl));
    expect(err.code).toBe('unreachable');
    expect(err.message).toContain(BASE);
    expect(err.message).not.toContain(TOKEN);
  });
});

describe('failureFromStatus', () => {
  it.each([
    [401, 'auth'],
    [403, 'auth'],
    [429, 'rate_limited'],
    [400, 'request_refused'],
    [404, 'request_refused'],
    [500, 'upstream'],
    [503, 'upstream'],
  ])('maps HTTP %i to %s', (status, code) => {
    const err = failureFromStatus(status);
    expect(err.code).toBe(code);
    expect(err.status).toBe(status);
    expect(err.message).not.toContain(TOKEN);
  });

  it('tells the user to send /reset when the request is refused', () => {
    expect(failureFromStatus(400).message).toContain('/reset');
  });

  it('rejects a non-OK response without reading a token-bearing body', async () => {
    const err = await failureOf(run(streamingFetch(['{"error":"' + TOKEN + '"}'], 401)));
    expect(err.code).toBe('auth');
    expect(err.message).not.toContain(TOKEN);
  });
});

describe('agent start script', () => {
  it('loads the .env file the setup steps ask for', () => {
    const pkg = JSON.parse(readFileSync(new URL('../tools/microsoft-copilot-agent/package.json', import.meta.url), 'utf-8'));
    expect(pkg.scripts.start).toContain('--env-file-if-exists=.env');
  });
});
