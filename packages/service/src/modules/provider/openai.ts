import OpenAI from 'openai';
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ModelConfig,
  StreamChunk,
  MessagesRequest,
  MessagesResponse,
} from '@routerly/shared';
import { usesCompletionTokens, isReasoningModel } from '@routerly/shared';
import type { ProviderAdapter } from './types.js';
import { forwardableResponseHeaders, type CallOptions } from './passthrough.js';
import { anthropicToOpenAIMessages, openAIToAnthropicResponse } from './messages-compat.js';
import { getCompatProfile } from './descriptor.js';
import { chatToResponsesPayload, chunksToChatResponse, responsesEventsToChatChunks } from './responses-compat.js';

// Ids the upstream rejected max_tokens for: learned from a 400 `unsupported_parameter`, so aliases no family rule covers
// work from the second call on (and on the first, thanks to the one retry).
const COMPLETION_TOKENS_LEARNED = new Set<string>();

// Function-tool calls chat completions refused and `/v1/responses` then served (ROUT-998), keyed by endpoint and
// upstream model. Kept apart by whether an effort is asked: a model can take tools on chat without one only.
const RESPONSES_LEARNED = { effort: new Set<string>(), bare: new Set<string>() };

interface ResponsesRoute {
  key: string;
  learned: Set<string>;
  payload: Record<string, unknown>;
  /** The `reasoning_effort` on the chat body is Routerly's own (ROUT-1127), not what the client or router asked. */
  ownDefault: boolean;
}

/** Whether a chat error is the provider saying this call belongs on `/v1/responses`. */
function pointsToResponses(err: unknown, ownDefault: boolean): boolean {
  const e = err as { status?: number; param?: string; message?: string };
  if (e?.status !== 400) return false;
  return !!e.message?.includes('/v1/responses') || (ownDefault && e.param === 'reasoning_effort');
}

export class OpenAIAdapter implements ProviderAdapter {
  protected getClient(model: ModelConfig): OpenAI {
    const apiKey = model.apiKey ?? '';
    return new OpenAI({
      apiKey,
      baseURL: model.endpoint || 'https://api.openai.com/v1',
      timeout: model.timeout ?? 60000,
      maxRetries: 0, // retry/failover is Routerly's job (resilience + candidate loop); SDK retries multiplied the timeout x3
    });
  }

  // Helper to extract the actual upstream model string
  private getUpstreamModelId(model: ModelConfig): string {
    if (model.upstreamModelId) return model.upstreamModelId;
    // If the ID contains a slash (e.g., 'openai/gpt-4o'), take the part after the slash
    if (model.id.includes('/')) {
      return model.id.split('/').slice(1).join('/');
    }
    // Otherwise fallback to ID or name
    return model.id;
  }

  // Family rules live in @routerly/shared (openai-models). Only models that reject max_tokens (o-series, gpt-5 and later) get max_completion_tokens;
  // every other model receives the client's body untouched (wire transparency).
  private normalizeTokenLimit(req: ChatCompletionRequest, upstreamModel: string): Omit<ChatCompletionRequest, 'max_tokens'> | ChatCompletionRequest {
    if (!usesCompletionTokens(upstreamModel) && !COMPLETION_TOKENS_LEARNED.has(upstreamModel)) return req;
    const { max_tokens, max_completion_tokens, ...rest } = req;
    const resolved = max_completion_tokens ?? max_tokens;
    return resolved != null ? { ...rest, max_completion_tokens: resolved } : rest;
  }

  /** One call; a 400 `unsupported_parameter` on `max_tokens` is retried once with `max_completion_tokens`, and remembered. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private async create(client: OpenAI, body: Record<string, any>, upstreamModel: string, opts?: CallOptions): Promise<{ data: any; response: Response }> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const send = (b: Record<string, any>) => (client.chat.completions.create(b as any, this.requestOptions(opts)) as any).withResponse();
    try {
      return await send(body);
    } catch (err) {
      const e = err as { status?: number; code?: string; param?: string };
      if (e?.status !== 400 || e.code !== 'unsupported_parameter' || e.param !== 'max_tokens' || body.max_tokens == null) throw err;
      COMPLETION_TOKENS_LEARNED.add(upstreamModel);
      const { max_tokens, ...rest } = body;
      return send({ ...rest, max_completion_tokens: max_tokens });
    }
  }

  // Strip the SDK's identity headers so only the client's own reach the provider.
  private static readonly SDK_HEADERS = [
    'user-agent', 'x-stainless-lang', 'x-stainless-package-version', 'x-stainless-os',
    'x-stainless-arch', 'x-stainless-runtime', 'x-stainless-runtime-version',
    'x-stainless-retry-count', 'x-stainless-timeout',
  ];

  protected requestOptions(opts?: CallOptions): { headers: Record<string, string | null>; signal?: AbortSignal } {
    const headers: Record<string, string | null> = Object.fromEntries(OpenAIAdapter.SDK_HEADERS.map((h) => [h, null]));
    return { headers: { ...headers, ...opts?.headers }, ...(opts?.signal ? { signal: opts.signal } : {}) };
  }

  // o-series (o1, o3, o4-mini, …) and gpt-5 reasoning models support reasoning_effort;
  // gpt-5-chat* (non-reasoning) and older GPT models reject it.
  // Strip reasoning-model-only params when forwarding to non-o-series models.
  // The model's declared capabilities.reasoningEffort wins over the built-in id list (true = forward, false = strip);
  // undeclared keeps the id-based default, so existing configs behave as before.
  // `none` set by the tools-effort rule (ROUT-1127) is kept even when the model is declared without an effort: it is what makes the call work.
  private normalizeForModel(req: ChatCompletionRequest, upstreamModel: string, model?: ModelConfig, keepNone = false): Record<string, unknown> {
    const { input: _input, ...normalized } = this.normalizeTokenLimit(req, upstreamModel) as Record<string, unknown>;
    // Parameters the catalog says this model rejects (e.g. temperature on gpt-5-mini).
    for (const p of model?.catalogDefaults?.stripParams ?? []) delete normalized[p];
    if (!(model?.capabilities?.reasoningEffort ?? isReasoningModel(upstreamModel))) {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { reasoning_effort, reasoning_summary, ...safe } = normalized;
      return keepNone && reasoning_effort === 'none' && !model?.catalogDefaults?.stripParams?.includes('reasoning_effort') ? { ...safe, reasoning_effort } : safe;
    }
    return normalized;
  }

  // Router-chosen effort / verbosity, written after normalizeForModel so it cannot strip them.
  private withCallSettings<T extends Record<string, unknown>>(body: T, opts?: CallOptions): T {
    const cs = opts?.callSettings;
    if (!cs) return body;
    return {
      ...body,
      // Effort is reasoning: a call whose reasoning was turned off by a compat rule (ROUT-1057) gets none back.
      ...(cs.effort && !opts?.thinkingDisabled ? { reasoning_effort: cs.effort } : {}),
      ...(cs.verbosity ? { verbosity: cs.verbosity } : {}),
    };
  }

  /**
   * The chat body to send and, for a provider whose profile allows it, the `/v1/responses` call to fall back to.
   * The effort of a call with tools was already decided by the compat seam (`opts.effortAdjusted`, ROUT-1127).
   */
  private prepare(request: ChatCompletionRequest, upstreamModel: string, model: ModelConfig, opts?: CallOptions): { body: Record<string, unknown>; route?: ResponsesRoute } {
    const adj = opts?.effortAdjusted;
    const body = this.withCallSettings(this.normalizeForModel(request, upstreamModel, model, adj?.sent === 'none'), opts);
    const profile = getCompatProfile(model.provider, model.endpoint);
    const tools = Array.isArray(body.tools) ? (body.tools as Array<{ type?: string }>) : [];
    if (!profile?.responsesFallback || !tools.some((t) => t?.type === 'function')) return { body };

    const effort = body.reasoning_effort ?? (body.reasoning as { effort?: unknown } | undefined)?.effort;
    // Routerly's own `none` (the model takes no effort with tools): the fallback asks for what was requested, not for the `none`.
    const ownDefault = adj?.sent === 'none' && effort === 'none';
    // `none` chosen by the client or router stays on chat: the provider's answer to it is theirs to see.
    if (!ownDefault && effort === 'none') return { body };
    const asked = ownDefault ? { ...body, reasoning_effort: adj?.requested } : body;
    const payload = chatToResponsesPayload({ ...asked, model: upstreamModel });
    if (!payload) return { body };
    const learned = (ownDefault ? adj?.requested : effort) === undefined ? RESPONSES_LEARNED.bare : RESPONSES_LEARNED.effort;
    return { body, route: { key: `${model.endpoint ?? ''}|${upstreamModel}`, learned, payload, ownDefault } };
  }

  /** `/v1/responses` as a chat chunk stream. Always streamed upstream; the model is remembered once an answer completes. */
  private async responses(client: OpenAI, route: ResponsesRoute, includeUsage: boolean, opts?: CallOptions): Promise<AsyncIterable<StreamChunk>> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the payload is built from an untyped client body
    const call = client.responses.create({ ...route.payload, stream: true } as any, this.requestOptions(opts)) as any;
    const { data, response } = await call.withResponse();
    opts?.onResponseHeaders?.(forwardableResponseHeaders(response.headers));
    const chunks = responsesEventsToChatChunks(data, String(route.payload.model), includeUsage, opts?.signal);
    return (async function* () {
      if (yield* chunks) route.learned.add(route.key);
    })();
  }

  /**
   * Runs `chat`, or `responses` for a call known to belong there. A chat 400 pointing to `/v1/responses` is retried
   * there once; an endpoint without that route (404) keeps the original error.
   */
  private async withResponsesFallback<T>(route: ResponsesRoute | undefined, chat: () => Promise<T>, responses: (r: ResponsesRoute) => Promise<T>): Promise<T> {
    if (route?.learned.has(route.key)) return responses(route);
    try {
      return await chat();
    } catch (err) {
      if (!route || !pointsToResponses(err, route.ownDefault)) throw err;
      try {
        return await responses(route);
      } catch (retryErr) {
        throw (retryErr as { status?: number })?.status === 404 ? err : retryErr;
      }
    }
  }

  async chatCompletion(
    request: ChatCompletionRequest,
    model: ModelConfig,
    opts?: CallOptions,
  ): Promise<ChatCompletionResponse> {
    const client = this.getClient(model);

    // Override the requested model with the actual selected candidate model ID
    const upstreamModel = this.getUpstreamModelId(model);
    const { body: rest, route } = this.prepare(request, upstreamModel, model, opts);

    // `stream` is forwarded exactly as the client sent it (absent stays absent).
    const { stream: _s, ...body } = rest;
    const sent = request.stream === false ? { ...body, stream: false } : body;

    return this.withResponsesFallback<ChatCompletionResponse>(
      route,
      async () => {
        const { data, response } = await this.create(client, { ...sent, model: upstreamModel }, upstreamModel, opts);
        opts?.onResponseHeaders?.(forwardableResponseHeaders(response.headers));
        return data as unknown as ChatCompletionResponse;
      },
      async (r) => {
        // The upstream call streams, so the SDK timeout stops at the headers: bound the whole answer here.
        const timeout = AbortSignal.timeout(model.timeout ?? 60000);
        const signal = opts?.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
        // The upstream content type is an event stream; this caller gets a JSON object.
        const onResponseHeaders = (h: Record<string, string>) => {
          const { 'content-type': _type, ...rest } = h;
          opts?.onResponseHeaders?.(rest);
        };
        try {
          const answer = await chunksToChatResponse(await this.responses(client, r, false, { ...opts, signal, onResponseHeaders }), upstreamModel);
          // The SDK ends an aborted stream quietly; never hand out a truncated answer.
          signal.throwIfAborted();
          return answer;
        } catch (err) {
          if (timeout.aborted) throw Object.assign(new Error('Request timed out.'), { name: 'TimeoutError' });
          throw err;
        }
      },
    );
  }

  async *streamCompletion(
    request: ChatCompletionRequest,
    model: ModelConfig,
    opts?: CallOptions,
  ): AsyncIterable<StreamChunk> {
    const client = this.getClient(model);
    const upstreamModel = this.getUpstreamModelId(model);
    const { body, route } = this.prepare(request, upstreamModel, model, opts);
    const includeUsage = (request.stream_options as { include_usage?: boolean } | undefined)?.include_usage === true;

    const stream = await this.withResponsesFallback<AsyncIterable<StreamChunk>>(
      route,
      async () => {
        const { data, response } = await this.create(client, { ...body, model: upstreamModel, stream: true }, upstreamModel, opts);
        opts?.onResponseHeaders?.(forwardableResponseHeaders(response.headers));
        return data as AsyncIterable<StreamChunk>;
      },
      (r) => this.responses(client, r, includeUsage, opts),
    );
    yield* stream;
  }

  /** Extra per-request options of the Anthropic-shaped call (none for plain OpenAI). */
  protected messagesOptions(_request: MessagesRequest): { headers: Record<string, string> } | undefined {
    return undefined;
  }

  async messages(request: MessagesRequest, model: ModelConfig): Promise<MessagesResponse> {
    const client = this.getClient(model);
    const upstreamModel = this.getUpstreamModelId(model);
    const { messages, system } = anthropicToOpenAIMessages(request);
    const openAIMessages = system
      ? [{ role: 'system' as const, content: system }, ...messages]
      : messages;
    const normalized = this.normalizeForModel(
      { messages: openAIMessages, max_tokens: request.max_tokens } as unknown as ChatCompletionRequest,
      upstreamModel,
      model,
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const response: any = await client.chat.completions.create({
      ...normalized,
      model: upstreamModel,
      stream: false,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    } as any, this.messagesOptions(request));
    return openAIToAnthropicResponse(response, upstreamModel);
  }
}
