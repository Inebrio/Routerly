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
import type { CallOptions } from './passthrough.js';
import { anthropicToOpenAIMessages, openAIToAnthropicResponse } from './messages-compat.js';

/**
 * Ollama adapter — uses the OpenAI-compatible endpoint exposed by Ollama.
 * API key optional (required by Ollama Cloud, ollama-cloud provider). Default endpoint: http://localhost:11434/v1
 */
export class OllamaAdapter implements ProviderAdapter {
  private getClient(model: ModelConfig): OpenAI {
    const baseURL = model.endpoint || 'http://localhost:11434/v1';
    // Ollama Cloud (and any authenticated proxy) needs the connection key as Bearer; local Ollama ignores it.
    return new OpenAI({ apiKey: model.apiKey || 'ollama', baseURL, timeout: model.timeout ?? 60000, maxRetries: 0 });
  }

  private getUpstreamModelId(model: ModelConfig): string {
    if (model.upstreamModelId) return model.upstreamModelId;
    if (model.id.includes('/')) {
      return model.id.split('/').slice(1).join('/');
    }
    return model.id;
  }

  // Ollama's OpenAI-compat endpoint uses max_tokens (maps to num_predict).
  // It does NOT recognize max_completion_tokens, so we normalize here.
  // Also, Qwen3 and other thinking-capable models on Ollama generate reasoning tokens by default. The /v1 endpoint
  // ignores `think` (ROUT-1017, verified on qwen3.5:9b): only `reasoning_effort: "none"` turns it off there.
  private normalizeRequest(req: ChatCompletionRequest, model: ModelConfig): Record<string, unknown> {
    const { stream: _stream, max_completion_tokens, max_tokens, ...rest } = req;
    const resolved = max_tokens ?? max_completion_tokens;
    const thinkingEnabled = model.capabilities?.thinking === true;
    return {
      ...rest,
      ...(resolved != null ? { max_tokens: resolved } : {}),
      // Disable built-in thinking unless explicitly enabled via model capability (local Ollama only: the cloud
      // endpoint does not document `think`).
      ...(!thinkingEnabled && model.provider === 'ollama' ? { think: false, ...('reasoning_effort' in rest ? {} : { reasoning_effort: 'none' }) } : {}),
    };
  }

  async chatCompletion(
    request: ChatCompletionRequest,
    model: ModelConfig,
    opts?: CallOptions,
  ): Promise<ChatCompletionResponse> {
    const client = this.getClient(model);
    const normalized = this.normalizeRequest(request, model);
    const upstreamModel = this.getUpstreamModelId(model);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const response = await client.chat.completions.create({ ...normalized, model: upstreamModel, stream: false } as any, opts?.signal ? { signal: opts.signal } : undefined) as any;
    // Some Qwen3 variants on Ollama (thinking models) put all content in `message.thinking`
    // even when think:false is requested, leaving `message.content` empty.
    // Fall back to thinking content so callers always receive a non-empty response.
    const thinkingEnabled = model.capabilities?.thinking === true;
    if (!thinkingEnabled && model.provider === 'ollama') {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
      const msg = response?.choices?.[0]?.message as any;
      // /v1 names the field `reasoning`; the native API names it `thinking`.
      const thought = msg?.thinking ?? msg?.reasoning;
      if (msg && !msg.content && thought) {
        msg.content = thought;
        delete msg.thinking;
        delete msg.reasoning;
      }
    }
    return response as unknown as ChatCompletionResponse;
  }

  async *streamCompletion(
    request: ChatCompletionRequest,
    model: ModelConfig,
  ): AsyncIterable<StreamChunk> {
    const client = this.getClient(model);
    const normalized = this.normalizeRequest(request, model);
    const upstreamModel = this.getUpstreamModelId(model);
    const thinkingEnabled = model.capabilities?.thinking === true;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stream: any = await client.chat.completions.create({ ...normalized, model: upstreamModel, stream: true } as any);
    for await (const chunk of stream) {
      // Same fallback as chatCompletion: remap delta.thinking → delta.content when
      // think:false was requested but the model still emits thinking-only chunks.
      if (!thinkingEnabled && model.provider === 'ollama') {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
        const delta = (chunk as any)?.choices?.[0]?.delta as any;
        const thought = delta?.thinking ?? delta?.reasoning;
        if (thought && !delta.content) {
          const { thinking: _t, reasoning: _r, ...deltaRest } = delta;
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
          yield { ...(chunk as any), choices: [{ ...(chunk as any).choices[0], delta: { ...deltaRest, content: thought } }, ...(chunk as any).choices.slice(1)] } as unknown as StreamChunk;
          continue;
        }
      }
      yield chunk as unknown as StreamChunk;
    }
  }

  async messages(request: MessagesRequest, model: ModelConfig): Promise<MessagesResponse> {
    const client = this.getClient(model);
    const upstreamModel = this.getUpstreamModelId(model);
    const { messages, system } = anthropicToOpenAIMessages(request);
    const normalized = this.normalizeRequest(
      { messages, max_tokens: request.max_tokens } as unknown as ChatCompletionRequest,
      model,
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const response: any = await client.chat.completions.create({
      ...normalized,
      ...(system ? { messages: [{ role: 'system', content: system }, ...messages] } : {}),
      model: upstreamModel,
      stream: false,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    } as any);
    return openAIToAnthropicResponse(response, upstreamModel);
  }
}
