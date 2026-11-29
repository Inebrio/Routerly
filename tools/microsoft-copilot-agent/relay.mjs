// Relays one conversation turn to Routerly's OpenAI-compatible chat endpoint
// and reports the answer while it streams. No dependencies: global fetch only.

/** Silence allowed between two stream chunks before the turn is abandoned. */
export const IDLE_TIMEOUT_MS = 40_000;

/** A failure with a stable code and a message the user can act on. */
export class RelayError extends Error {
  constructor(code, message, status) {
    super(message);
    this.name = 'RelayError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Maps an HTTP status of Routerly to a RelayError. The response body is not
 * read: it can echo the request, and the token must never reach a message.
 */
export function failureFromStatus(status) {
  if (status === 401 || status === 403) {
    return new RelayError('auth', `Routerly rejected the token (HTTP ${status}). Check ROUTERLY_TOKEN.`, status);
  }
  if (status === 429) {
    return new RelayError('rate_limited', 'Routerly limit reached (HTTP 429): budget or rate limit. Try again later.', status);
  }
  if (status === 400 || status === 404) {
    return new RelayError(
      'request_refused',
      `Routerly refused the request (HTTP ${status}): unknown model or conversation too long. Send /reset to start over.`,
      status
    );
  }
  return new RelayError('upstream', `Routerly failed (HTTP ${status}). Try again.`, status);
}

/**
 * Sends `messages` to `${baseUrl}/v1/chat/completions` with stream on and
 * calls `onDelta(text)` for each text chunk.
 *
 * Resolves `{ text, complete, reason }`. `complete` is false when the stream
 * broke after some text: the caller keeps the partial text and says so. Before
 * any text, every failure rejects with a RelayError.
 */
export async function relayChat({
  baseUrl,
  token,
  model,
  messages,
  onDelta,
  idleMs = IDLE_TIMEOUT_MS,
  fetchImpl = fetch,
}) {
  const controller = new AbortController();
  let timer;
  let idle = false;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      idle = true;
      controller.abort();
    }, idleMs);
  };
  const idleError = () =>
    new RelayError('idle', `Routerly sent nothing for ${Math.round(idleMs / 1000)} seconds. Try again.`);

  arm();
  let res;
  try {
    res = await fetchImpl(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ model, messages, stream: true }),
      signal: controller.signal,
    });
  } catch {
    clearTimeout(timer);
    if (idle) throw idleError();
    throw new RelayError('unreachable', `Routerly unreachable at ${baseUrl}.`);
  }

  if (!res.ok) {
    clearTimeout(timer);
    await res.body?.cancel().catch(() => {});
    throw failureFromStatus(res.status);
  }

  let text = '';
  const decoder = new TextDecoder();
  let pending = '';
  let finished = false;

  // Returns false when the stream ended with [DONE]. Throws on an error event.
  const consumeLine = (line) => {
    if (!line.startsWith('data:')) return true;
    const payload = line.slice(5).trim();
    if (payload === '[DONE]') return false;
    if (!payload) return true;
    const event = JSON.parse(payload);
    if (event.error) throw new RelayError('stream_error', 'Routerly reported an error while streaming.');
    const delta = event.choices?.[0]?.delta?.content;
    if (typeof delta === 'string' && delta.length > 0) {
      text += delta;
      onDelta(delta);
    }
    return true;
  };

  const reader = res.body.getReader();
  try {
    for (;;) {
      arm();
      const { value, done } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      const lines = pending.split('\n');
      pending = lines.pop();
      for (const raw of lines) {
        if (!consumeLine(raw.replace(/\r$/, ''))) {
          finished = true;
          break;
        }
      }
      if (finished) break;
    }
    // A last line without a newline still counts before the stream ends.
    if (!finished && pending.trim() && !consumeLine(pending.replace(/\r$/, ''))) finished = true;
  } catch (err) {
    clearTimeout(timer);
    await reader.cancel().catch(() => {});
    if (text.length === 0) {
      if (err instanceof RelayError) throw err;
      if (idle) throw idleError();
      throw new RelayError('stream_broken', 'Routerly closed the stream before answering. Try again.');
    }
    return { text, complete: false, reason: err instanceof RelayError ? err.message : 'The stream was interrupted.' };
  } finally {
    clearTimeout(timer);
  }
  // A stream without [DONE] may be cut: partial text is kept, empty is an error.
  if (!finished) {
    if (text.length === 0) throw new RelayError('stream_broken', 'Routerly closed the stream before answering. Try again.');
    return { text, complete: false, reason: 'The stream ended before its end marker.' };
  }
  return { text, complete: true };
}
