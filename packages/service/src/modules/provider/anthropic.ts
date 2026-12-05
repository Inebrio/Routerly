import Anthropic from '@anthropic-ai/sdk';
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ModelConfig,
  StreamChunk,
  MessagesRequest,
  MessagesResponse,
} from '@routerly/shared';
import { callSettingSupport } from '@routerly/shared';
import type { ProviderAdapter } from './types.js';
import { stripJsonFence, JsonFenceStripper, JSON_MODE_INSTRUCTION, closeObjects } from './json-fence.js';
import { forwardableResponseHeaders, developerAsSystem, type CallOptions } from './passthrough.js';

/** Models that still take `thinking.type: 'enabled'` + budget_tokens: Claude 3.x and 4.0-4.5. */
const LEGACY_THINKING_MODEL = /claude-(3|(opus|sonnet|haiku)-4(?!-[6-9]))/;

/** OpenAI `reasoning_effort` → Anthropic `output_config.effort`; undefined when there is no equivalent or the model rejects it. */
function clientEffort(value: unknown, model: ModelConfig): 'low' | 'medium' | 'high' | undefined {
  const effort = value === 'minimal' ? 'low' : value;
  if (effort !== 'low' && effort !== 'medium' && effort !== 'high') return undefined;
  return callSettingSupport('effort', model).supported ? effort : undefined;
}

export class AnthropicAdapter implements ProviderAdapter {
  /** Last change to the upstream body before it is sent (chat, stream, messages). Subclasses adjust per upstream. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  protected finalizeParams(_params: any): void {}

  protected getClient(model: ModelConfig): Anthropic {
    const apiKey = model.apiKey ?? '';
    return new Anthropic({
      apiKey,
      baseURL: model.endpoint || 'https://api.anthropic.com',
      timeout: model.timeout ?? 60000,
      maxRetries: 0, // retry/failover is Routerly's job (resilience + candidate loop); SDK retries multiplied the timeout x3
    });
  }

  // Helper to extract the actual upstream model string
  private getUpstreamModelId(model: ModelConfig): string {
    if (model.upstreamModelId) return model.upstreamModelId;
    // If the ID contains a slash (e.g., 'anthropic/claude-opus'), take the part after the slash
    if (model.id.includes('/')) {
      return model.id.split('/').slice(1).join('/');
    }
    return model.id;
  }

  /**
   * Converts an OpenAI-format message array to Anthropic-compatible messages.
   *
   * Key differences:
   *  - role:'tool'  → role:'user' with [{type:'tool_result', tool_use_id, content}]
   *  - role:'assistant' with tool_calls → content blocks of type 'tool_use'
   *  - Consecutive tool_result blocks are merged into a single user message (Anthropic requirement)
   *  - Array content (content parts) is mapped block-by-block preserving cache_control
   */

  /**
   * Converts an OpenAI content value (string or content-part array) to Anthropic content blocks.
   * Preserves `cache_control` on each block so prompt caching works end-to-end.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  private convertContent(content: string | any[]): string | any[] {
    if (typeof content === 'string') return content;
    return content.map((part) => {
      // cache_control and other extra fields are spread in as-is
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
      const { type, text, image_url, ...rest } = part as any;
      if (type === 'image_url' && image_url?.url) {
        const url: string = image_url.url;
        if (url.startsWith('data:')) {
          // data URI → base64
          const [header, data] = url.split(',', 2);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
          const media_type = (header ?? '').replace('data:', '').replace(';base64', '') as any;
          return { type: 'image', source: { type: 'base64', media_type, data }, ...rest };
        }
        return { type: 'image', source: { type: 'url', url }, ...rest };
      }
      // Default: text block (preserves cache_control and any other extra fields)
      return { type: 'text', text: text ?? '', ...rest };
    });
  }

  /**
   * Converts an OpenAI system message content to Anthropic system format.
   * Supports both plain strings and content-part arrays (for cache_control).
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  private convertSystem(content: string | any[]): string | any[] {
    if (typeof content === 'string') return content;
    // Map to Anthropic text blocks, preserving cache_control
    return content.map((part) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
      const { type: _type, text, ...rest } = part as any;
      return { type: 'text', text: text ?? '', ...rest };
    });
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  private convertMessages(messages: import('@routerly/shared').Message[]): any[] {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const result: any[] = [];

    for (const m of messages) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
      const rawMessage = m as any;

      if (m.role === 'tool') {
        // OpenAI tool result → Anthropic tool_result content block inside a user turn
        const toolResultBlock = {
          type: 'tool_result',
          tool_use_id: m.tool_call_id ?? '',
          content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
        };
        // Merge with preceding user message if it already contains tool_result blocks
        const last = result[result.length - 1];
        if (last && last.role === 'user' && Array.isArray(last.content)) {
          last.content.push(toolResultBlock);
        } else {
          result.push({ role: 'user', content: [toolResultBlock] });
        }
      } else if (m.role === 'assistant' && rawMessage.tool_calls?.length) {
        // OpenAI assistant tool_calls → Anthropic tool_use content blocks
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
        const content: any[] = [];
        if (m.content) {
          content.push({ type: 'text', text: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) });
        }
        for (const tc of rawMessage.tool_calls) {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
          let input: any = {};
          try { input = JSON.parse(tc.function?.arguments ?? '{}'); } catch { /* ignore */ }
          content.push({ type: 'tool_use', id: tc.id, name: tc.function?.name ?? '', input });
        }
        result.push({ role: 'assistant', content });
      } else {
        result.push({
          role: m.role as 'user' | 'assistant',
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
          content: this.convertContent(m.content as string | any[]),
        });
      }
    }

    return result;
  }

  /**
   * OpenAI tool definitions → Anthropic `tools`.
   * The inverse (Anthropic → OpenAI) lives in messages-compat for the /v1/messages lane.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  private convertTools(tools: unknown): any[] | undefined {
    if (!Array.isArray(tools) || tools.length === 0) return undefined;
    return tools.map((raw) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
      const tool = raw as any;
      const fn = tool.function ?? tool;
      return {
        name: fn.name,
        ...(fn.description ? { description: fn.description } : {}),
        input_schema: fn.parameters ?? { type: 'object', properties: {} },
      };
    });
  }

  /** OpenAI tool_choice → Anthropic tool_choice. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  private convertToolChoice(choice: unknown): any | undefined {
    if (choice === undefined || choice === null) return undefined;
    if (choice === 'auto') return { type: 'auto' };
    if (choice === 'required') return { type: 'any' };
    if (choice === 'none') return { type: 'none' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const named = choice as any;
    if (named?.type === 'function' && named.function?.name) return { type: 'tool', name: named.function.name };
    return undefined;
  }

  /**
   * Automatic prompt caching for requests converted from chat/Responses (ROUT-678): breakpoints on the
   * stable prefix (last tool, last system block, last message block). A client that already sent its
   * own cache_control keeps full control. Anthropic ignores breakpoints below the model's minimum size.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  private applyPromptCaching(params: any): void {
    const hasMark = (v: unknown): boolean => JSON.stringify(v ?? null).includes('"cache_control"');
    if (hasMark(params.system) || hasMark(params.tools) || hasMark(params.messages)) return;
    const cc = { type: 'ephemeral' };
    if (Array.isArray(params.tools) && params.tools.length) params.tools[params.tools.length - 1].cache_control = cc;
    if (typeof params.system === 'string' && params.system) params.system = [{ type: 'text', text: params.system, cache_control: cc }];
    else if (Array.isArray(params.system) && params.system.length) params.system[params.system.length - 1].cache_control = cc;
    // Every text goes out as a block, not only the marked one: the marker moves on at the next turn,
    // and the message that carried it must keep the same bytes (ROUT-1068).
    for (const m of params.messages ?? []) {
      if (typeof m.content === 'string' && m.content) m.content = [{ type: 'text', text: m.content }];
    }
    const last = params.messages?.[params.messages.length - 1];
    if (Array.isArray(last?.content) && last.content.length) {
      const block = last.content[last.content.length - 1];
      if (block.type !== 'thinking' && block.type !== 'redacted_thinking') block.cache_control = cc;
    }
  }

  /** Adds `tools`/`tool_choice` to an Anthropic request when the client sent them. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  private applyTools(params: any, request: ChatCompletionRequest): void {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const tools = this.convertTools((request as any).tools);
    if (!tools) return;
    params.tools = tools;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const toolChoice = this.convertToolChoice((request as any).tool_choice);
    if (toolChoice) params.tool_choice = toolChoice;
  }

  /**
   * OpenAI `response_format: {type:'json_object'}` has no Anthropic equivalent: structured outputs
   * need a schema and prefill is rejected by recent models. The portable form is a system
   * instruction, otherwise the model wraps the JSON in a markdown fence.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  private applyJsonMode(params: any, request: ChatCompletionRequest): void {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const rf = (request as any).response_format;
    if (rf?.type === 'json_schema' && rf.json_schema?.schema) {
      // native structured output; applyThinkingAndEffort merges `effort` into the same object
      params.output_config = { format: { type: 'json_schema', schema: closeObjects(rf.json_schema.schema) } };
      return;
    }
    if (rf?.type !== 'json_object') return;
    const text = JSON_MODE_INSTRUCTION;
    if (params.system === undefined) params.system = text;
    else if (typeof params.system === 'string') params.system = `${params.system}\n\n${text}`;
    else params.system = [...params.system, { type: 'text', text }];
  }

  /** In JSON mode the model may still wrap its answer in one markdown fence: drop it. */
  private jsonModeText(request: ChatCompletionRequest, text: string): string {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    return (request as any).response_format?.type === 'json_object' ? stripJsonFence(text) : text;
  }

  /** Anthropic stop_reason → OpenAI finish_reason. */
  private finishReason(stopReason: string | null | undefined): 'stop' | 'length' | 'tool_calls' | 'content_filter' {
    if (stopReason === 'refusal') return 'content_filter';
    if (stopReason === 'tool_use') return 'tool_calls';
    if (stopReason === 'max_tokens') return 'length';
    return 'stop';
  }

  /**
   * Extended thinking (requires min 16k max_tokens per Anthropic spec) and the router's
   * `output_config.effort`. When the router chose the output cap, the 16k floor would silently
   * override it: keep the cap, clamp `budget_tokens` below it, and omit thinking when the cap
   * is under the documented 1024 minimum budget.
   */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  private applyThinkingAndEffort(params: any, model: ModelConfig, opts?: CallOptions, request?: ChatCompletionRequest): void {
    const cs = opts?.callSettings;
    // Router-chosen effort wins; otherwise translate the OpenAI client's own `reasoning_effort`
    // (never sent to a model whose API rejects `output_config.effort`).
    const effort = cs?.effort ?? clientEffort(request?.reasoning_effort, model);
    if (effort) params.output_config = { ...params.output_config, effort };
    if (model.capabilities?.thinking !== true) return;
    const max = params.max_tokens as number;
    // Claude 4.6+ and 5.x reject budget_tokens (or deprecate it): adaptive is the supported form.
    const adaptive = !LEGACY_THINKING_MODEL.test(this.getUpstreamModelId(model));
    if (cs?.maxOutputTokens === undefined) {
      params.thinking = adaptive ? { type: 'adaptive' } : { type: 'enabled', budget_tokens: 10000 };
      if (max < 16000) params.max_tokens = 16000;
    } else if (adaptive) {
      params.thinking = { type: 'adaptive' };
    } else if (max > 1024) {
      params.thinking = { type: 'enabled', budget_tokens: Math.min(10000, max - 1) };
    }
  }

  async chatCompletion(
    request: ChatCompletionRequest,
    model: ModelConfig,
    opts?: CallOptions,
  ): Promise<ChatCompletionResponse> {
    const client = this.getClient(model);

    // Convert OpenAI message format to Anthropic format
    const messages = developerAsSystem(request.messages);
    const systemMessage = messages.find((m) => m.role === 'system');
    const nonSystemMessages = messages.filter((m) => m.role !== 'system');

    const upstreamModel = this.getUpstreamModelId(model);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const params: any = {
      model: upstreamModel,
      max_tokens: request.max_completion_tokens ?? request.max_tokens ?? 4096,
      messages: this.convertMessages(nonSystemMessages),
    };
    if (systemMessage?.content) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
      params.system = this.convertSystem(systemMessage.content as string | any[]);
    }
    this.applyTools(params, request);
    this.applyJsonMode(params, request);

    this.applyThinkingAndEffort(params, model, opts, request);
    this.applyPromptCaching(params);
    this.finalizeParams(params);

    const { data: response, response: raw } = await client.messages.create(params, opts?.signal ? { signal: opts.signal } : undefined).withResponse();
    opts?.onResponseHeaders?.(forwardableResponseHeaders(raw.headers as unknown as Headers));

    // Convert Anthropic response to OpenAI format
    const textContent = response.content.find((b) => b.type === 'text');
    const toolCalls = response.content
      .filter((b): b is Extract<typeof b, { type: 'tool_use' }> => b.type === 'tool_use')
      .map((block) => ({
        id: block.id,
        type: 'function' as const,
        function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) },
      }));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const cacheRead = (response.usage as any).cache_read_input_tokens ?? 0;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const cacheCreation = (response.usage as any).cache_creation_input_tokens ?? 0;
    const totalInputTokens = response.usage.input_tokens + cacheRead + cacheCreation;
    return {
      id: response.id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: response.model,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: this.jsonModeText(request, textContent?.type === 'text' ? textContent.text : ''),
            ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
          },
          finish_reason: this.finishReason(response.stop_reason),
        },
      ],
      usage: {
        prompt_tokens: totalInputTokens,
        completion_tokens: response.usage.output_tokens,
        total_tokens: totalInputTokens + response.usage.output_tokens,
        ...(cacheRead > 0 || cacheCreation > 0 ? {
          prompt_tokens_details: {
            ...(cacheRead > 0 ? { cached_tokens: cacheRead } : {}),
            ...(cacheCreation > 0 ? { cache_creation_tokens: cacheCreation } : {}),
          }
        } : {}),
      },
    };
  }

  async *streamCompletion(
    request: ChatCompletionRequest,
    model: ModelConfig,
    opts?: CallOptions,
  ): AsyncIterable<StreamChunk> {
    const client = this.getClient(model);
    const upstreamModel = this.getUpstreamModelId(model);

    const messages = developerAsSystem(request.messages);
    const systemMessage = messages.find((m) => m.role === 'system');
    const nonSystemMessages = messages.filter((m) => m.role !== 'system');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const params: any = {
      model: upstreamModel,
      max_tokens: request.max_completion_tokens ?? request.max_tokens ?? 4096,
      messages: this.convertMessages(nonSystemMessages),
      stream: true,
    };
    if (systemMessage?.content) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
      params.system = this.convertSystem(systemMessage.content as string | any[]);
    }
    this.applyTools(params, request);
    this.applyJsonMode(params, request);

    this.applyThinkingAndEffort(params, model, opts, request);
    this.applyPromptCaching(params);
    this.finalizeParams(params);

    const { data, response: raw } = await (client.messages.create(params, opts?.signal ? { signal: opts.signal } : undefined) as unknown as { withResponse(): Promise<{ data: unknown; response: Response }> }).withResponse();
    opts?.onResponseHeaders?.(forwardableResponseHeaders(raw.headers));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const stream = data as AsyncIterable<any>;

    let id = `chatcmpl-${Math.random().toString(36).substring(2, 10)}`;
    const created = Math.floor(Date.now() / 1000);
    let responseModel = upstreamModel;
    let inputTokens = 0;
    let cacheReadTokens = 0;
    let cacheCreationTokens = 0;

    // Track which content block index is which type (thinking vs text vs tool_use)
    const blockTypes = new Map<number, 'thinking' | 'text' | 'tool_use'>();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const fenceStripper = (request as any).response_format?.type === 'json_object' ? new JsonFenceStripper() : null;
    const textChunk = (content: string) => ({
      id,
      object: 'chat.completion.chunk',
      created,
      model: responseModel,
      choices: [{ index: 0, delta: { content }, finish_reason: null }],
    } as unknown as StreamChunk);
    // Anthropic numbers every content block; OpenAI numbers tool calls only, so
    // tool_use blocks get their own counter.
    const toolSlots = new Map<number, number>();
    let toolCount = 0;

    for await (const event of stream) {
      if (event.type === 'message_start') {
        id = event.message.id;
        responseModel = event.message.model ?? upstreamModel;
        inputTokens = event.message.usage.input_tokens;
        cacheReadTokens = event.message.usage.cache_read_input_tokens ?? 0;
        cacheCreationTokens = event.message.usage.cache_creation_input_tokens ?? 0;
        yield {
          id,
          object: 'chat.completion.chunk',
          created,
          model: responseModel,
          choices: [
            {
              index: 0,
              delta: { role: 'assistant', content: '' },
              finish_reason: null,
            },
          ],
        } as unknown as StreamChunk;
      } else if (event.type === 'content_block_start') {
        // Register block type so we know how to handle its deltas
        const blockType = event.content_block?.type;
        if (blockType === 'tool_use') {
          const slot = toolCount++;
          blockTypes.set(event.index as number, 'tool_use');
          toolSlots.set(event.index as number, slot);
          yield {
            id,
            object: 'chat.completion.chunk',
            created,
            model: responseModel,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{
                    index: slot,
                    id: event.content_block.id,
                    type: 'function',
                    function: { name: event.content_block.name, arguments: '' },
                  }],
                },
                finish_reason: null,
              },
            ],
          } as unknown as StreamChunk;
        } else {
          blockTypes.set(event.index as number, blockType === 'thinking' ? 'thinking' : 'text');
        }
      } else if (event.type === 'content_block_delta') {
        const blockType = blockTypes.get(event.index as number) ?? 'text';

        if (blockType === 'thinking' && event.delta.type === 'thinking_delta') {
          // Thinking chunk — use custom field `thinking` on the delta
          yield {
            id,
            object: 'chat.completion.chunk',
            created,
            model: responseModel,
            choices: [
              {
                index: 0,
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
                delta: { thinking: event.delta.thinking } as any,
                finish_reason: null,
              },
            ],
          } as unknown as StreamChunk;
        } else if (blockType === 'tool_use' && event.delta.type === 'input_json_delta') {
          yield {
            id,
            object: 'chat.completion.chunk',
            created,
            model: responseModel,
            choices: [
              {
                index: 0,
                delta: {
                  tool_calls: [{
                    index: toolSlots.get(event.index as number) ?? 0,
                    function: { arguments: event.delta.partial_json ?? '' },
                  }],
                },
                finish_reason: null,
              },
            ],
          } as unknown as StreamChunk;
        } else if (blockType === 'text' && event.delta.type === 'text_delta') {
          const text: string = fenceStripper ? fenceStripper.push(event.delta.text) : event.delta.text;
          if (text !== '' || !fenceStripper) yield textChunk(text);
        }
      } else if (event.type === 'message_delta') {
        const tail = fenceStripper?.end();
        if (tail) yield textChunk(tail);
        const outputTokens = event.usage?.output_tokens ?? 0;
        const totalInputTokens = inputTokens + cacheReadTokens + cacheCreationTokens;
        const finish_reason = event.delta.stop_reason ? this.finishReason(event.delta.stop_reason) : null;

        yield {
          id,
          object: 'chat.completion.chunk',
          created,
          model: responseModel,
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason,
            },
          ],
          usage: {
            prompt_tokens: totalInputTokens,
            completion_tokens: outputTokens,
            total_tokens: totalInputTokens + outputTokens,
            ...(cacheReadTokens > 0 || cacheCreationTokens > 0 ? {
              prompt_tokens_details: {
                ...(cacheReadTokens > 0 ? { cached_tokens: cacheReadTokens } : {}),
                ...(cacheCreationTokens > 0 ? { cache_creation_tokens: cacheCreationTokens } : {}),
              }
            } : {}),
          },
        } as unknown as StreamChunk;
      }
    }
  }

  async messages(request: MessagesRequest, model: ModelConfig): Promise<MessagesResponse> {
    const client = this.getClient(model);
    const upstreamModel = this.getUpstreamModelId(model);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const { model: _m, stream: _s, ...rest } = request as any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const params: any = { ...rest, model: upstreamModel, stream: false };
    this.finalizeParams(params);
    const response = await client.messages.create(params);
    return response as unknown as MessagesResponse;
  }

  async *messagesStream(request: MessagesRequest, model: ModelConfig): AsyncGenerator<string> {
    const client = this.getClient(model);
    const upstreamModel = this.getUpstreamModelId(model);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const { model: _m, stream: _s, ...rest } = request as any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const params: any = { ...rest, model: upstreamModel, stream: true };
    this.finalizeParams(params);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const stream = await client.messages.create(params) as unknown as AsyncIterable<any>;
    for await (const event of stream) {
      yield `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    }
  }
}
