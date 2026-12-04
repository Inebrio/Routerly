import OpenAI from 'openai';
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ModelConfig,
  StreamChunk,
  MessagesRequest,
  MessagesResponse,
} from '@routerly/shared';
import type { ProviderAdapter } from './types.js';
import { forwardableResponseHeaders, developerAsSystem, upstreamError, type CallOptions } from './passthrough.js';
import { anthropicToOpenAIMessages, openAIToAnthropicResponse } from './messages-compat.js';
import { normalizeForModelDetailed, disableThinking, isReasoningRejected } from './compat/normalize.js';
import { getCompatProfile } from './descriptor.js';
import { captureResponse } from './compat/reasoning-replay.js';

/** MiniMax `base_resp` codes → the HTTP status an OpenAI-style upstream would have answered (ROUT-975). */
const MINIMAX_STATUS: Record<number, number> = { 1002: 429, 1008: 402, 1004: 401, 2049: 401, 2013: 400, 2022: 404, 2069: 404 };

/**
 * MiniMax answers some failures with HTTP 200 and `base_resp` instead of `choices` (ROUT-975). Returns the
 * error to throw, shaped like `upstreamError`, so fallback and the classifier treat it like the HTTP failure.
 * Responses without `base_resp` (every other provider, and MiniMax successes) return undefined.
 */
export function minimaxBaseRespError(body: unknown, provider: string): Error | undefined {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return undefined;
  const { base_resp: base, choices } = body as { base_resp?: { status_code?: unknown; status_msg?: unknown }; choices?: unknown };
  if (!base || typeof base.status_code !== 'number' || base.status_code === 0 || Array.isArray(choices)) return undefined;
  const code = base.status_code;
  const message = typeof base.status_msg === 'string' ? base.status_msg : 'unknown error';
  const status = MINIMAX_STATUS[code] ?? 502;
  return Object.assign(new Error(`${provider} returned ${status}: ${message} (base_resp ${code})`), {
    status,
    headers: {},
    error: { error: { code: String(code), message } },
  });
}

/**
 * Generic adapter for any provider that exposes an OpenAI-compatible API.
 * `developer` messages are sent as `system`: DeepSeek and most compatible servers reject the role.
 * Requires a custom endpoint in ModelConfig.
 *
 * chatCompletion and streamCompletion use raw fetch to guarantee 100%
 * wire-format transparency — the OpenAI SDK may normalize/strip non-standard
 * fields (e.g. DeepSeek reasoning_content) before sending.
 */
export class CustomAdapter implements ProviderAdapter {
  // Resolve the model identifier to send to the upstream API.
  // Prefers the explicit upstreamModelId field; falls back to stripping the provider prefix.
  // e.g. upstreamModelId="deepseek-reasoner" → "deepseek-reasoner"
  // e.g. id="deepseek/deepseek-r1" (no upstreamModelId) → "deepseek-r1"
  private getUpstreamModelId(model: ModelConfig): string {
    if (model.upstreamModelId) return model.upstreamModelId;
    if (model.id.includes('/')) {
      return model.id.split('/').slice(1).join('/');
    }
    return model.id;
  }

  async chatCompletion(
    request: ChatCompletionRequest,
    model: ModelConfig,
    opts?: CallOptions,
  ): Promise<ChatCompletionResponse> {
    if (!model.endpoint) {
      throw new Error(`Custom provider model "${model.id}" has no endpoint configured.`);
    }
    const upstreamModel = this.getUpstreamModelId(model);
    const { stream: _stream, ...rest } = request;
    const response = await fetch(`${model.endpoint}/chat/completions`, {
      method: 'POST',
      headers: {
        ...opts?.headers,
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${model.apiKey ?? 'custom'}`,
      },
      // `stream` stays exactly as the client sent it.
      body: JSON.stringify({ ...rest, messages: developerAsSystem(rest.messages), ...(request.stream === false ? { stream: false } : {}), model: upstreamModel }),
      // The caller's signal (e.g. a routing policy attempt out of time) cancels the request before the model timeout.
      signal: opts?.signal ? AbortSignal.any([AbortSignal.timeout(model.timeout ?? 60000), opts.signal]) : AbortSignal.timeout(model.timeout ?? 60000),
    });
    opts?.onResponseHeaders?.(forwardableResponseHeaders(response.headers));
    if (!response.ok) {
      throw await upstreamError(response, model.provider);
    }
    const body = await response.json() as ChatCompletionResponse;
    const baseError = minimaxBaseRespError(body, model.provider);
    if (baseError) throw baseError;
    return body;
  }

  async *streamCompletion(
    request: ChatCompletionRequest,
    model: ModelConfig,
    opts?: CallOptions,
  ): AsyncIterable<StreamChunk> {
    if (!model.endpoint) {
      throw new Error(`Custom provider model "${model.id}" has no endpoint configured.`);
    }
    const upstreamModel = this.getUpstreamModelId(model);
    const { stream: _stream, ...rest } = request;
    // Timeout covers the wait for the response headers only; an established stream may run longer.
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(new DOMException('Request timed out.', 'TimeoutError')), model.timeout ?? 60000);
    const response = await fetch(`${model.endpoint}/chat/completions`, {
      method: 'POST',
      headers: {
        ...opts?.headers,
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${model.apiKey ?? 'custom'}`,
      },
      body: JSON.stringify({ ...rest, messages: developerAsSystem(rest.messages), model: upstreamModel, stream: true }),
      // The timeout timer is cleared once headers arrive; the caller's signal keeps cancelling the body.
      signal: opts?.signal ? AbortSignal.any([ctl.signal, opts.signal]) : ctl.signal,
    }).finally(() => clearTimeout(timer));
    opts?.onResponseHeaders?.(forwardableResponseHeaders(response.headers));
    if (!response.ok) {
      throw await upstreamError(response, model.provider);
    }
    if (!response.body) {
      throw new Error('Custom provider returned no response body for streaming.');
    }
    // Parse SSE frames from the response body. Until the first frame, the text is kept: a body that is a
    // plain JSON answer (MiniMax errors come as HTTP 200 JSON) is checked for `base_resp` at the end.
    const decoder = new TextDecoder();
    let buf = '';
    let plain = '';
    let sawFrame = false;
    for await (const raw of response.body as unknown as AsyncIterable<Uint8Array>) {
      const text = decoder.decode(raw, { stream: true });
      if (!sawFrame) plain += text;
      buf += text;
      const lines = buf.split('\n');
      // split() always returns ≥1 element so pop() never returns undefined.
      buf = lines.pop()!;
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        sawFrame = true;
        const data = line.slice(6).trim();
        if (data === '[DONE]') return;
        try {
          const chunk = JSON.parse(data) as StreamChunk;
          const baseError = minimaxBaseRespError(chunk, model.provider);
          if (baseError) throw baseError;
          yield chunk;
        } catch (err) {
          if (err instanceof Error && 'status' in err) throw err;
          // Skip malformed SSE frames.
        }
      }
    }
    // Flush any remaining buffer content.
    if (buf.startsWith('data: ')) {
      const data = buf.slice(6).trim();
      if (data && data !== '[DONE]') {
        try {
          const chunk = JSON.parse(data) as StreamChunk;
          const baseError = minimaxBaseRespError(chunk, model.provider);
          if (baseError) throw baseError;
          yield chunk;
        } catch (err) {
          if (err instanceof Error && 'status' in err) throw err;
        }
      }
    }
    if (!sawFrame) {
      try {
        const body = JSON.parse(plain) as unknown;
        const baseError = minimaxBaseRespError(body, model.provider);
        if (baseError) throw baseError;
        if (body && typeof body === 'object' && Array.isArray((body as { choices?: unknown }).choices)) yield body as StreamChunk;
      } catch (err) {
        if (err instanceof Error && 'status' in err) throw err;
      }
    }
  }

  async messages(request: MessagesRequest, model: ModelConfig, opts?: CallOptions): Promise<MessagesResponse> {
    // ponytail: messages() uses the SDK — it converts Anthropic→OpenAI format anyway,
    // so SDK normalization is harmless here; reasoning_content issue is OpenAI-format only.
    if (!model.endpoint) {
      throw new Error(`Custom provider model "${model.id}" has no endpoint configured.`);
    }
    const client = new OpenAI({ apiKey: model.apiKey ?? 'custom', baseURL: model.endpoint, timeout: model.timeout ?? 60000, maxRetries: 0 });
    const upstreamModel = this.getUpstreamModelId(model);
    const { messages, system } = anthropicToOpenAIMessages(request);
    const openAIMessages = system
      ? [{ role: 'system' as const, content: system }, ...messages]
      : messages;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const { stream: _stream, ...rest } = request as any;
    // Same compat seam as chatCompletion (reasoning restore / fallback / one retry, ROUT-1057), which this path bypasses.
    const { request: body, thinkingDisabled } = normalizeForModelDetailed({ ...rest, messages: openAIMessages, model: upstreamModel, stream: false }, model);
    const pb = getCompatProfile(model.provider, model.endpoint)?.reasoningPassback;
    if (thinkingDisabled) opts?.onCompat?.({ kind: 'thinking-disabled', reason: 'missing_reasoning', modelId: model.id });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    let response: any;
    try {
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
      response = await client.chat.completions.create(body as any);
    } catch (err) {
      if (!pb?.disableWith || thinkingDisabled || !isReasoningRejected(err)) throw err;
      opts?.onCompat?.({ kind: 'thinking-disabled', reason: 'upstream_400_retry', modelId: model.id });
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
      response = await client.chat.completions.create(disableThinking(body as unknown as Record<string, unknown>, pb) as any);
    }
    const baseError = minimaxBaseRespError(response, model.provider);
    if (baseError) throw baseError;
    if (pb?.field) captureResponse(response, pb.field);
    return openAIToAnthropicResponse(response, upstreamModel);
  }
}
