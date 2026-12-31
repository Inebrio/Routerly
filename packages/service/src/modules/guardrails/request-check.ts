/**
 * The one place for the request side of a guardrail, used by the pipeline and by every forwarding lane
 * (RLY-635): the judgement of the text, and the shape of the refusal the client reads.
 */
import type { FastifyBaseLogger } from 'fastify';
import type { ChatCompletionResponse, GuardrailConfig, StreamChunk } from '@routerly/shared';
import { checkGuardrails, type GuardrailResult, type GuardrailRouterCtx } from './guardrails.js';
import type { RequestPrefix } from './checked-memory.js';
import type { TextSegment } from './request-text.js';
import { maskForJudge, type EffectivePii } from '../pii/piiScrubber.js';
import { openAIChunksToAnthropicSSE } from '../provider/messages-compat.js';
import { chatToResponsesObject, openAIChunksToResponsesSSE, type ResponsesRequest } from '../provider/responses-compat.js';
import { protocolError, protocolForUrl } from '../../lib/protocol-errors.js';

/**
 * Runs the request rules on `segments`, masked for the judge with `piiLayers`, and traces the verdict
 * on `pctx.emit`. A judge over budget throws `BudgetExceededError`: each lane answers it its own way.
 */
export async function checkRequest(input: {
  segments: readonly TextSegment[];
  piiLayers?: readonly EffectivePii[] | undefined;
  guardrails: GuardrailConfig;
  pctx: GuardrailRouterCtx;
  log?: FastifyBaseLogger;
  continuation?: RequestPrefix | undefined;
}): Promise<GuardrailResult & { message: string }> {
  const { segments, piiLayers, guardrails, pctx, log, continuation } = input;
  const result = await checkGuardrails('request', maskForJudge(segments, piiLayers), guardrails, pctx, log, continuation);
  if (result.evaluated.length > 0) {
    pctx.emit?.({ panel: 'request', message: 'guardrail:evaluated', details: { target: 'request', rules: result.evaluated } });
  }
  const message = result.blockMessage ?? 'This request was blocked by content guardrails.';
  if (result.triggered) {
    pctx.emit?.({ panel: 'request', message: 'guardrail:triggered', details: { rule: result.triggered, target: 'request', block: result.block, log: result.log, blockMessage: message } });
  }
  return { ...result, message };
}

/** An error answer in the format of the protocol of `endpoint`. */
export function protocolRefusal(endpoint: string, status: number, code: string, message: string): { status: number; body: Record<string, unknown> } {
  const protocol = protocolForUrl(endpoint);
  // The Anthropic error shape has no `code` field: the code opens the message.
  return { status, body: protocolError(protocol, status, protocol === 'anthropic' ? `${code}: ${message}` : message, code) };
}

/** A refusal is either one JSON body or, for a client that asked to stream, its server-sent events. */
export type Refusal =
  | { status: number; stream: false; body: unknown }
  | { status: 200; stream: true; events: AsyncIterable<string> };

async function* one<T>(value: T): AsyncGenerator<T> {
  yield value;
}

async function* dataEvents(chunk: unknown): AsyncGenerator<string> {
  yield `data: ${JSON.stringify(chunk)}\n\n`;
  yield 'data: [DONE]\n\n';
}

/**
 * The answer to a blocked request, in the shape the SDK of the called endpoint reads. `endpoint` is
 * matched exactly: a path with no empty form of its own answers a 400 `content_filter`.
 * The block message is on the wire only there; a completion shaped refusal keeps it in the trace.
 */
export function requestRefusal(input: {
  endpoint: string;
  stream: boolean;
  /** Suffix of the ids of the answer. */
  id: string;
  model: string | undefined;
  /** The request as the client wrote it: `/v1/responses` echoes some of it. */
  request: unknown;
  message: string;
}): Refusal {
  const { endpoint, stream, id, model, request, message } = input;
  const created = Math.floor(Date.now() / 1000);
  const usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const json = (body: unknown): Refusal => ({ status: 200, stream: false, body });
  const events = (lines: AsyncIterable<string>): Refusal => ({ status: 200, stream: true, events: lines });
  const chunk: StreamChunk = {
    id: `chatcmpl-${id}`, object: 'chat.completion.chunk', created, model: model ?? '',
    choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }],
  };
  const chat: ChatCompletionResponse = {
    id: `chatcmpl-${id}`, object: 'chat.completion', created, model: model ?? '',
    choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'content_filter' }],
    usage,
  };

  switch (endpoint) {
    case '/v1/chat/completions':
      return stream ? events(dataEvents(chunk)) : json(chat);
    case '/v1/messages':
      // An empty message, stop_reason refusal.
      return stream
        ? events(openAIChunksToAnthropicSSE(one(chunk), `msg_${id}`, model ?? ''))
        : json({
          id: `msg_${id}`, type: 'message', role: 'assistant', content: [],
          model: model ?? 'unknown', stop_reason: 'refusal', stop_details: { type: 'refusal' },
          usage: { input_tokens: 0, output_tokens: 0 },
        });
    case '/v1/responses':
      // An empty response that ends `incomplete` with reason content_filter; the stream has no `[DONE]`.
      return stream
        ? events(openAIChunksToResponsesSSE(one(chunk), id, model ?? '', request as ResponsesRequest))
        : json(chatToResponsesObject(chat, model ?? '', id, request as ResponsesRequest));
    case '/v1/completions': {
      const completion = {
        id: `cmpl-${id}`, object: 'text_completion', created, model: model ?? '',
        choices: [{ index: 0, text: '', logprobs: null, finish_reason: 'content_filter' }],
      };
      return stream ? events(dataEvents(completion)) : json({ ...completion, usage });
    }
    default:
      // No empty form (a 200 without vectors, images or a count would break the client's SDK).
      return { stream: false, ...protocolRefusal(endpoint, 400, 'content_filter', message) };
  }
}
