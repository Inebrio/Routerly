import type { RouterConfig, StreamChunk } from '@routerly/shared';

/**
 * Where the model's reasoning reaches the client (ROUT-1334). Providers name it differently: DeepSeek and
 * the standard chat field `reasoning_content`, Ollama's native API `thinking`, Ollama /v1 and OpenRouter
 * `reasoning`. With `reasoningOutput: 'standard'` the lanes give it back in each endpoint's standard field;
 * absent, the answer goes out as the provider sent it.
 */
export function reasoningToClient(router: Pick<RouterConfig, 'reasoningOutput'> | undefined): boolean {
  return router?.reasoningOutput === 'standard';
}

/** The reasoning text of a chat message or delta under any of its provider names; '' when none. */
export function reasoningOf(m: unknown): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider payload
  const o = m as any;
  for (const v of [o?.reasoning_content, o?.thinking, o?.reasoning]) if (typeof v === 'string' && v) return v;
  return '';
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

export interface ReasoningOnly { reasoningChars: number }

/** A response whose first choice carries reasoning but no text and no tool call; undefined otherwise. */
export function reasoningOnlyOf(resp: unknown): ReasoningOnly | undefined {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider payload
  const m = (resp as any)?.choices?.[0]?.message;
  const reasoning = reasoningOf(m);
  if (!reasoning || (typeof m?.content === 'string' && m.content) || m?.tool_calls?.length) return undefined;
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
