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

// Ids the upstream rejected max_tokens for: learned from a 400 `unsupported_parameter`, so aliases no family rule covers
// work from the second call on (and on the first, thanks to the one retry).
const COMPLETION_TOKENS_LEARNED = new Set<string>();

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
  private normalizeForModel(req: ChatCompletionRequest, upstreamModel: string, model?: ModelConfig): Record<string, unknown> {
    const { input: _input, ...normalized } = this.normalizeTokenLimit(req, upstreamModel) as Record<string, unknown>;
    // Parameters the catalog says this model rejects (e.g. temperature on gpt-5-mini).
    for (const p of model?.catalogDefaults?.stripParams ?? []) delete normalized[p];
    if (!(model?.capabilities?.reasoningEffort ?? isReasoningModel(upstreamModel))) {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      const { reasoning_effort, reasoning_summary, ...safe } = normalized;
      return safe;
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

  async chatCompletion(
    request: ChatCompletionRequest,
    model: ModelConfig,
    opts?: CallOptions,
  ): Promise<ChatCompletionResponse> {
    const client = this.getClient(model);

    // Override the requested model with the actual selected candidate model ID
    const upstreamModel = this.getUpstreamModelId(model);
    const rest = this.withCallSettings(this.normalizeForModel(request, upstreamModel, model), opts);

    // `stream` is forwarded exactly as the client sent it (absent stays absent).
    const { stream: _s, ...body } = rest;
    const sent = request.stream === false ? { ...body, stream: false } : body;
    const { data, response } = await this.create(client, { ...sent, model: upstreamModel }, upstreamModel, opts);
    opts?.onResponseHeaders?.(forwardableResponseHeaders(response.headers));

    return data as unknown as ChatCompletionResponse;
  }

  async *streamCompletion(
    request: ChatCompletionRequest,
    model: ModelConfig,
    opts?: CallOptions,
  ): AsyncIterable<StreamChunk> {
    const client = this.getClient(model);
    const upstreamModel = this.getUpstreamModelId(model);
    const rest = this.withCallSettings(this.normalizeForModel(request, upstreamModel, model), opts);

    const { data: stream, response } = await this.create(client, { ...rest, model: upstreamModel, stream: true }, upstreamModel, opts);
    opts?.onResponseHeaders?.(forwardableResponseHeaders(response.headers));
    for await (const chunk of stream) {
      yield chunk as unknown as StreamChunk;
    }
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
