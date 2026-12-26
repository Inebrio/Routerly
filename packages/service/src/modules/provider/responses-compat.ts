/**
 * Single translator between the OpenAI Responses wire format and the
 * OpenAI-compatible chat-completions wire format.
 *
 * `/v1/responses` is a different protocol from `/v1/chat/completions`, not a
 * renamed field or two: the request carries typed `input` items instead of chat
 * messages, the response is a `response` object with an `output` item list, and
 * the stream is a typed event sequence (`event:` framed, no `[DONE]` sentinel).
 * Routerly routes on the chat-completions shape internally, so this module maps
 * both directions and every processor in between stays unchanged.
 *
 * Shapes verified against api.openai.com/v1/responses (2026-08-02), not memory.
 *
 * Client side (a client speaks Responses to Routerly):
 * responsesToChatRequest      — ResponsesRequest → ChatCompletionRequest
 * chatToResponsesObject       — OpenAI chat completion → response object
 * openAIChunksToResponsesSSE  — OpenAI stream chunks → Responses SSE event lines
 * emptyResponsesSSE           — a well-formed, empty Responses stream (block path)
 *
 * Upstream side (Routerly speaks Responses to a provider: openai fallback and openai-oauth):
 *
 * chatToResponsesPayload      — chat request → `/v1/responses` body, null when it cannot be expressed
 * responsesEventsToChatChunks — Responses stream events → OpenAI stream chunks
 * chunksToChatResponse        — OpenAI stream chunks → chat completion (non-streaming callers)
 */

import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ChoiceDelta,
  Message,
  StreamChoice,
  StreamChunk,
  ToolCall,
  ToolDefinition,
  UsageInfo,
} from '@routerly/shared';
import { promptTokensDetails, readCacheUsage } from '../../lib/cache-usage.js';
import { reasoningOf } from './compat/reasoning-output.js';

/** A single item of the Responses `input` list. Free-form: the API keeps adding item types. */
export type ResponsesInputItem = Record<string, unknown>;

export interface ResponsesRequest {
  model: string;
  input?: string | ResponsesInputItem[];
  instructions?: string | null;
  stream?: boolean;
  tools?: Array<Record<string, unknown>>;
  tool_choice?: unknown;
  max_output_tokens?: number;
  temperature?: number;
  top_p?: number;
  parallel_tool_calls?: boolean;
  text?: { format?: Record<string, unknown> };
  previous_response_id?: string | null;
  metadata?: Record<string, string> | null;
  store?: boolean;
  user?: string;
  [key: string]: unknown;
}

/** Renders a Responses content part list as the chat-completions equivalent. */
function partsToChat(content: unknown): string | Message['content'] {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = content.map((raw) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const part = raw as Record<string, any>;
    if (part?.type === 'input_image') {
      // Responses carries the URL flat, chat nests it under `image_url.url`.
      const url = typeof part.image_url === 'string' ? part.image_url : (part.image_url?.url ?? '');
      return { type: 'image_url' as const, image_url: { url } };
    }
    return { type: 'text' as const, text: typeof part?.text === 'string' ? part.text : '' };
  });
  // Text-only content collapses to a plain string: some OpenAI-compatible servers
  // reject the parts array for text-only messages (same rule as messages-compat).
  return parts.every((p) => p.type === 'text')
    ? parts.map((p) => (p as { text: string }).text).join('')
    : (parts as Message['content']);
}

interface FlatTool {
  tool: Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  namespace?: string;
}

/**
 * Every callable tool of a Responses request, namespaces flattened. Newer Codex
 * clients declare tools as a leading `additional_tools` input item instead of
 * (or besides) the top-level `tools` field: both are read, first name wins.
 */
function collectTools(body: { tools?: unknown; input?: unknown }): FlatTool[] {
  const out: FlatTool[] = [];
  const seen = new Set<string>();
  const walk = (list: unknown, namespace?: string): void => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
      const tool = raw as Record<string, any>;
      if (tool?.type === 'namespace') walk(tool.tools, typeof tool.name === 'string' ? tool.name : namespace);
      else if ((tool?.type === 'function' || tool?.type === 'custom') && typeof tool.name === 'string' && !seen.has(tool.name)) {
        seen.add(tool.name);
        out.push({ tool, ...(namespace ? { namespace } : {}) });
      }
      // hosted tools (web_search, file_search) have no chat equivalent
    }
  };
  walk(body.tools);
  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if ((item as Record<string, unknown>)?.type === 'additional_tools') walk((item as Record<string, unknown>).tools);
    }
  }
  return out;
}

/** Names of `custom` (free-form input) tools and the namespace each tool lives in. */
function toolIndex(req: ResponsesRequest | undefined): { custom: Set<string>; namespace: Map<string, string> } {
  const custom = new Set<string>();
  const namespace = new Map<string, string>();
  for (const { tool, namespace: ns } of req ? collectTools(req) : []) {
    if (tool.type === 'custom') custom.add(tool.name);
    if (ns) namespace.set(tool.name, ns);
  }
  return { custom, namespace };
}

/**
 * Responses tool definitions (flat `name`) → chat tool definitions (nested under `function`).
 * A `custom` tool takes one free-form string, which chat can only carry as a function
 * with a single `input` parameter; the grammar, if any, goes in the description.
 */
export function responsesToolsToChat(tools: unknown, input?: unknown): ToolDefinition[] | undefined {
  const flat = collectTools({ tools, input });
  if (flat.length === 0) return undefined;
  return flat.map(({ tool }) => {
    if (tool.type === 'custom') {
      const def = typeof tool.format?.definition === 'string' ? `\n\nInput format (${tool.format.syntax ?? 'text'}):\n${tool.format.definition}` : '';
      return {
        type: 'function' as const,
        function: {
          name: tool.name,
          description: `${tool.description ?? ''}${def}`.trim(),
          parameters: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] },
        },
      };
    }
    return {
      type: 'function' as const,
      function: {
        name: tool.name ?? '',
        ...(tool.description ? { description: tool.description as string } : {}),
        parameters: (tool.parameters as Record<string, unknown> | undefined) ?? { type: 'object', properties: {} },
      },
    };
  });
}

/** Responses tool_choice → chat tool_choice. Responses names the function flat. */
export function responsesToolChoiceToChat(choice: unknown): unknown {
  if (typeof choice === 'string') return choice; // auto | none | required
  if (choice && typeof choice === 'object') {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const raw = choice as Record<string, any>;
    if (raw.type === 'function' && raw.name) return { type: 'function', function: { name: raw.name } };
  }
  return undefined;
}

/**
 * Converts a Responses request into the chat-completions request Routerly routes on.
 *
 * Item mapping:
 *   message              → chat message (parts converted, `output_text` included)
 *   function_call        → `tool_calls` on the preceding assistant message, or a new one
 *   function_call_output → `role: 'tool'` message carrying `tool_call_id`
 *   custom_tool_call(_output) → same, the free-form string wrapped as `{"input": …}`
 *   additional_tools     → not a message: its tools are declared like `tools`
 *
 * `instructions` becomes the leading system message, which is what every
 * OpenAI-compatible provider expects.
 */
export function responsesToChatRequest(body: ResponsesRequest): ChatCompletionRequest {
  const messages: Message[] = [];
  if (typeof body.instructions === 'string' && body.instructions) {
    messages.push({ role: 'system', content: body.instructions });
  }

  const input = body.input;
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const raw of input) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
      const item = raw as Record<string, any>;
      const type = item?.type;

      if (type === 'function_call' || type === 'custom_tool_call') {
        const call: ToolCall = {
          id: String(item.call_id ?? item.id ?? ''),
          type: 'function',
          function: {
            name: item.name ?? '',
            arguments: type === 'custom_tool_call' ? JSON.stringify({ input: String(item.input ?? '') }) : (item.arguments ?? '{}'),
          },
        };
        const last = messages[messages.length - 1];
        // Chat requires tool calls to hang off an assistant message; attach to the one
        // this call follows, otherwise open a content-less assistant turn for it.
        if (last?.role === 'assistant') (last.tool_calls ??= []).push(call);
        else messages.push({ role: 'assistant', content: null, tool_calls: [call] });
        continue;
      }

      if (type === 'function_call_output' || type === 'custom_tool_call_output') {
        messages.push({
          role: 'tool',
          tool_call_id: String(item.call_id ?? ''),
          content: typeof item.output === 'string' ? item.output : JSON.stringify(item.output ?? ''),
        });
        continue;
      }

      // `type` is optional on message items: a bare { role, content } is valid input.
      if (type === 'message' || (type === undefined && item?.role)) {
        const role = (item.role ?? 'user') as Message['role'];
        messages.push({ role, content: partsToChat(item.content) as Message['content'] });
        continue;
      }
      // Unknown item type (reasoning, hosted tool call, …): no chat equivalent, drop it.
    }
  }

  const tools = responsesToolsToChat(body.tools, body.input);
  const toolChoice = responsesToolChoiceToChat(body.tool_choice);
  const format = body.text?.format;

  return {
    model: body.model,
    messages,
    stream: body.stream === true,
    // Chat streams carry usage only on request; the Responses stream must end with real usage.
    ...(body.stream === true ? { stream_options: { include_usage: true } } : {}),
    ...(body.max_output_tokens != null ? { max_tokens: body.max_output_tokens } : {}),
    ...(body.temperature != null ? { temperature: body.temperature } : {}),
    ...(body.top_p != null ? { top_p: body.top_p } : {}),
    // OpenAI chat rejects `parallel_tool_calls` without `tools` (400); Codex sends it tool-less.
    ...(tools && body.parallel_tool_calls != null ? { parallel_tool_calls: body.parallel_tool_calls } : {}),
    ...(body.user ? { user: body.user } : {}),
    ...(tools ? { tools } : {}),
    ...(tools && toolChoice ? { tool_choice: toolChoice } : {}),
    // Responses nests the structured-output schema under `text.format`; chat calls it
    // `response_format` and the payload underneath is identical.
    ...(format && format.type !== 'text' ? { response_format: format } : {}),
  };
}

/** Responses reports `status`/`incomplete_details` where chat reports `finish_reason`. */
function statusFor(finish: string | null | undefined): { status: string; incomplete: unknown } {
  if (finish === 'length') return { status: 'incomplete', incomplete: { reason: 'max_output_tokens' } };
  if (finish === 'content_filter') return { status: 'incomplete', incomplete: { reason: 'content_filter' } };
  return { status: 'completed', incomplete: null };
}

interface ResponsesUsageSource {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number };
  completion_tokens_details?: { reasoning_tokens?: number };
}

function usageBlock(usage: ResponsesUsageSource | undefined): Record<string, unknown> {
  const input = usage?.prompt_tokens ?? 0;
  const output = usage?.completion_tokens ?? 0;
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: usage?.prompt_tokens_details?.cached_tokens ?? 0 },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: usage?.completion_tokens_details?.reasoning_tokens ?? 0 },
    total_tokens: input + output,
  };
}

/**
 * The invariant scaffolding every `response` object carries, in progress or completed.
 *
 * The API echoes the request settings back on the response, so `req` is threaded
 * through: a client reading `response.tools` or `response.max_output_tokens` must
 * see what it sent, not a default.
 */
function responseEnvelope(
  id: string,
  model: string,
  createdAt: number,
  req?: ResponsesRequest,
): Record<string, unknown> {
  return {
    id,
    object: 'response',
    created_at: createdAt,
    error: null,
    instructions: req?.instructions ?? null,
    max_output_tokens: req?.max_output_tokens ?? null,
    model,
    parallel_tool_calls: req?.parallel_tool_calls ?? true,
    previous_response_id: null,
    store: req?.store ?? false,
    temperature: req?.temperature ?? null,
    text: { format: req?.text?.format ?? { type: 'text' } },
    tool_choice: req?.tool_choice ?? 'auto',
    tools: req?.tools ?? [],
    top_p: req?.top_p ?? null,
    truncation: 'disabled',
    user: req?.user ?? null,
    metadata: req?.metadata ?? {},
  };
}

/** Builds an `output` message item holding assistant text. */
function messageItem(id: string, text: string): Record<string, unknown> {
  return {
    id,
    type: 'message',
    status: 'completed',
    content: [{ type: 'output_text', annotations: [], logprobs: [], text }],
    role: 'assistant',
  };
}

/**
 * Builds an `output` reasoning item (ROUT-1334). The `rs_rtr_` prefix marks it as gateway-made: a client that
 * sends it back is safe, since `responsesToChatRequest` drops every reasoning item.
 */
function reasoningItem(id: string, text: string): Record<string, unknown> {
  return { id, type: 'reasoning', summary: [{ type: 'summary_text', text }] };
}

/** `reasoning`: give the model's reasoning back as a `reasoning` item (router `reasoningOutput: 'standard'`). */
export interface ResponsesConvertOptions { reasoning?: boolean }

/** Builds an `output` function_call item. */
function functionCallItem(
  id: string,
  callId: string,
  name: string,
  args: string,
  tools?: ReturnType<typeof toolIndex>,
): Record<string, unknown> {
  if (tools?.custom.has(name)) {
    let input = args;
    try {
      const parsed = JSON.parse(args) as { input?: unknown };
      input = typeof parsed?.input === 'string' ? parsed.input : args;
    } catch { /* model sent raw text: pass it through */ }
    return { id, type: 'custom_tool_call', status: 'completed', call_id: callId, name, input };
  }
  const namespace = tools?.namespace.get(name);
  return { id, type: 'function_call', status: 'completed', arguments: args, call_id: callId, name, ...(namespace ? { namespace } : {}) };
}

/**
 * Converts an OpenAI chat completion into a Responses `response` object.
 *
 * Text and every tool call become separate `output` items, which is how the
 * Responses SDKs read an answer back (`output_text` is derived from them).
 */
export function chatToResponsesObject(
  response: ChatCompletionResponse | undefined,
  requestedModel: string,
  fallbackId: string,
  req?: ResponsesRequest,
  opts?: ResponsesConvertOptions,
): Record<string, unknown> {
  const choice = response?.choices?.[0];
  const text = typeof choice?.message?.content === 'string' ? choice.message.content : '';
  const toolCalls: ToolCall[] = Array.isArray(choice?.message?.tool_calls) ? choice.message.tool_calls : [];
  const id = `resp_${fallbackId}`;
  const tools = toolIndex(req);

  const output: Array<Record<string, unknown>> = [];
  const reasoning = opts?.reasoning ? reasoningOf(choice?.message) : '';
  if (reasoning) output.push(reasoningItem(`rs_rtr_${fallbackId}`, reasoning));
  if (text) output.push(messageItem(`msg_${fallbackId}`, text));
  toolCalls.forEach((call, i) => {
    output.push(functionCallItem(
      `fc_${fallbackId}_${i}`,
      call.id || `call_${fallbackId}_${i}`,
      call.function?.name ?? '',
      call.function?.arguments ?? '{}',
      tools,
    ));
  });

  const { status, incomplete } = statusFor(choice?.finish_reason);
  return {
    ...responseEnvelope(id, response?.model || requestedModel, response?.created ?? Math.floor(Date.now() / 1000), req),
    status,
    incomplete_details: incomplete,
    output,
    usage: usageBlock(response?.usage),
  };
}

/**
 * Converts OpenAI stream chunks into Responses SSE event lines.
 *
 * Every event is `event:`-framed and numbered with a monotonic `sequence_number`;
 * the stream ends on `response.completed` with NO `[DONE]` sentinel, exactly as
 * api.openai.com does. Text opens a `message` item wrapping one `output_text`
 * content part; each tool call is its own `function_call` item.
 */
export async function* openAIChunksToResponsesSSE(
  chunks: AsyncIterable<StreamChunk>,
  respId: string,
  requestedModel: string,
  req?: ResponsesRequest,
  opts?: ResponsesConvertOptions,
): AsyncGenerator<string> {
  const id = `resp_${respId}`;
  const tools = toolIndex(req);
  const createdAt = Math.floor(Date.now() / 1000);
  let seq = 0;
  const sse = (type: string, data: Record<string, unknown>): string =>
    `event: ${type}\ndata: ${JSON.stringify({ type, ...data, sequence_number: seq++ })}\n\n`;

  let model = requestedModel;
  let started = false;
  let outputIndex = 0;
  const done: Array<Record<string, unknown>> = [];
  let open:
    | { kind: 'text'; itemId: string; index: number; text: string }
    | { kind: 'reasoning'; itemId: string; index: number; text: string }
    | { kind: 'tool'; itemId: string; index: number; slot: number; callId: string; name: string; args: string }
    | null = null;
  let usage: ResponsesUsageSource | undefined;
  let finish: string | null = null;

  const envelope = (extra: Record<string, unknown>): Record<string, unknown> => ({
    ...responseEnvelope(id, model, createdAt, req),
    ...extra,
  });

  const closeOpen = function* (): Generator<string> {
    if (open === null) return;
    if (open.kind === 'reasoning') {
      const part = { type: 'summary_text', text: open.text };
      const item = reasoningItem(open.itemId, open.text);
      yield sse('response.reasoning_summary_text.done', { item_id: open.itemId, output_index: open.index, summary_index: 0, text: open.text });
      yield sse('response.reasoning_summary_part.done', { item_id: open.itemId, output_index: open.index, summary_index: 0, part });
      yield sse('response.output_item.done', { item, output_index: open.index });
      done.push(item);
    } else if (open.kind === 'text') {
      const item = messageItem(open.itemId, open.text);
      yield sse('response.output_text.done', { content_index: 0, item_id: open.itemId, logprobs: [], output_index: open.index, text: open.text });
      yield sse('response.content_part.done', { content_index: 0, item_id: open.itemId, output_index: open.index, part: { type: 'output_text', annotations: [], logprobs: [], text: open.text } });
      yield sse('response.output_item.done', { item, output_index: open.index });
      done.push(item);
    } else {
      const item = functionCallItem(open.itemId, open.callId, open.name, open.args, tools);
      if (item.type === 'custom_tool_call') {
        // Chat streams the free-form input as JSON arguments; it is unwrapped once complete.
        yield sse('response.custom_tool_call_input.delta', { delta: item.input, item_id: open.itemId, output_index: open.index });
        yield sse('response.custom_tool_call_input.done', { input: item.input, item_id: open.itemId, output_index: open.index });
      } else {
        yield sse('response.function_call_arguments.done', { arguments: open.args, item_id: open.itemId, output_index: open.index });
      }
      yield sse('response.output_item.done', { item, output_index: open.index });
      done.push(item);
    }
    open = null;
  };

  for await (const chunk of chunks) {
    const chunkAny = chunk as StreamChunk & { usage?: ResponsesUsageSource };
    if (chunk.model) model = chunk.model;
    if (chunkAny.usage) usage = chunkAny.usage;

    if (!started) {
      started = true;
      yield sse('response.created', { response: envelope({ status: 'in_progress', incomplete_details: null, output: [], usage: null }) });
      yield sse('response.in_progress', { response: envelope({ status: 'in_progress', incomplete_details: null, output: [], usage: null }) });
    }

    const delta = chunk.choices?.[0]?.delta;
    const reasoning = opts?.reasoning ? reasoningOf(delta) : '';
    if (reasoning) {
      if (open?.kind !== 'reasoning') {
        yield* closeOpen();
        const itemId = `rs_rtr_${respId}_${outputIndex}`;
        open = { kind: 'reasoning', itemId, index: outputIndex, text: '' };
        yield sse('response.output_item.added', { item: { id: itemId, type: 'reasoning', summary: [] }, output_index: outputIndex });
        yield sse('response.reasoning_summary_part.added', { item_id: itemId, output_index: outputIndex, summary_index: 0, part: { type: 'summary_text', text: '' } });
        outputIndex++;
      }
      open.text += reasoning;
      yield sse('response.reasoning_summary_text.delta', { item_id: open.itemId, output_index: open.index, summary_index: 0, delta: reasoning });
    }
    const text = delta?.content;
    if (text) {
      if (open?.kind !== 'text') {
        yield* closeOpen();
        const itemId = `msg_${respId}_${outputIndex}`;
        open = { kind: 'text', itemId, index: outputIndex, text: '' };
        yield sse('response.output_item.added', { item: { id: itemId, type: 'message', status: 'in_progress', content: [], role: 'assistant' }, output_index: outputIndex });
        yield sse('response.content_part.added', { content_index: 0, item_id: itemId, output_index: outputIndex, part: { type: 'output_text', annotations: [], logprobs: [], text: '' } });
        outputIndex++;
      }
      open.text += text;
      yield sse('response.output_text.delta', { content_index: 0, delta: text, item_id: open.itemId, logprobs: [], output_index: open.index });
    }

    for (const call of delta?.tool_calls ?? []) {
      const slot = call.index ?? 0;
      if (open?.kind !== 'tool' || open.slot !== slot) {
        yield* closeOpen();
        const itemId = `fc_${respId}_${outputIndex}`;
        const callId: string = call.id || `call_${respId}_${slot}`;
        open = { kind: 'tool', itemId, index: outputIndex, slot, callId, name: call.function?.name ?? '', args: '' };
        const isCustom = tools.custom.has(open.name);
        const ns = tools.namespace.get(open.name);
        yield sse('response.output_item.added', {
          item: isCustom
            ? { id: itemId, type: 'custom_tool_call', status: 'in_progress', call_id: callId, name: open.name, input: '' }
            : { id: itemId, type: 'function_call', status: 'in_progress', arguments: '', call_id: callId, name: open.name, ...(ns ? { namespace: ns } : {}) },
          output_index: outputIndex,
        });
        outputIndex++;
      } else if (call.function?.name && !open.name) {
        open.name = call.function.name;
      }
      const args = call.function?.arguments;
      if (args) {
        open.args += args;
        if (!tools.custom.has(open.name)) yield sse('response.function_call_arguments.delta', { delta: args, item_id: open.itemId, output_index: open.index });
      }
    }

    const chunkFinish = chunk.choices?.[0]?.finish_reason;
    if (chunkFinish) finish = chunkFinish;
  }

  if (!started) {
    // Empty upstream stream: still open and close a well-formed response.
    yield sse('response.created', { response: envelope({ status: 'in_progress', incomplete_details: null, output: [], usage: null }) });
    yield sse('response.in_progress', { response: envelope({ status: 'in_progress', incomplete_details: null, output: [], usage: null }) });
  }
  yield* closeOpen();

  const { status, incomplete } = statusFor(finish);
  yield sse('response.completed', {
    response: envelope({ status, incomplete_details: incomplete, output: done, usage: usageBlock(usage) }),
  });
}

/** A complete, empty Responses stream. Used by the block paths, which have no chunks to convert. */
export async function* emptyResponsesSSE(respId: string, model: string): AsyncGenerator<string> {
  yield* openAIChunksToResponsesSSE((async function* () {})(), respId, model);
}

// ─── Upstream side: Routerly calls a Responses API ──────────────────────────

/** Renders chat message content (plain string or OpenAI part list) as text. */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((p) => (typeof (p as { text?: unknown })?.text === 'string' ? (p as { text: string }).text : ''))
    .filter(Boolean)
    .join('');
}

/** One chat content part as a Responses input part; null when the Responses API has no equivalent. */
function inputPart(raw: unknown, role: string): Record<string, unknown> | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped client payload
  const part = raw as Record<string, any>;
  if (part?.type === 'text' && typeof part.text === 'string') {
    return { type: role === 'assistant' ? 'output_text' : 'input_text', text: part.text };
  }
  if (part?.type === 'refusal' && role === 'assistant') return { type: 'refusal', refusal: String(part.refusal ?? '') };
  if (role === 'assistant') return null;
  if (part?.type === 'image_url' && part.image_url?.url) {
    return { type: 'input_image', image_url: part.image_url.url, detail: part.image_url.detail ?? 'auto' };
  }
  if (part?.type === 'file' && part.file) return { type: 'input_file', ...part.file };
  return null;
}

/**
 * Chat-completions messages → Responses `input` items.
 *
 * Verified against the live Codex endpoint:
 *   assistant `tool_calls` message → 400 "Invalid type for 'input[1].content'"
 *   assistant part `input_text`    → 400 "Supported values are: 'output_text'"
 * So: user parts become `input_text`/`input_image`, assistant parts `output_text`,
 * tool calls and their results become their own top-level items.
 *
 * `strict` (public API): system messages stay in `input`, and a message or part with no
 * equivalent returns null instead of being degraded. Without it (Codex backend) system
 * messages are skipped, the caller sends the first one as `instructions`.
 */
export function toResponsesInput(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped client payload
  messages: Array<Record<string, any>>,
  opts: { strict: true },
): ResponsesInputItem[] | null;
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped client payload
export function toResponsesInput(messages: Array<Record<string, any>>): ResponsesInputItem[];
export function toResponsesInput(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped client payload
  messages: Array<Record<string, any>>,
  opts?: { strict: true },
): ResponsesInputItem[] | null {
  const strict = opts?.strict === true;
  const items: ResponsesInputItem[] = [];
  for (const m of messages) {
    const role = m.role as string;
    if (role === 'system' && !strict) continue;
    if (strict && (!['system', 'developer', 'user', 'assistant', 'tool'].includes(role) || m.function_call || m.audio)) return null;
    if (role === 'tool') {
      let output: unknown = contentText(m.content);
      if (strict && Array.isArray(m.content) && m.content.some((p: { type?: string }) => p?.type !== 'text')) {
        const parts = (m.content as unknown[]).map((p) => inputPart(p, 'user'));
        if (parts.includes(null)) return null;
        output = parts;
      }
      items.push({ type: 'function_call_output', call_id: String(m.tool_call_id ?? ''), output });
      continue;
    }
    const content = m.content;
    if (Array.isArray(content)) {
      const parts = content.map((p) => {
        if (strict) return inputPart(p, role);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped client payload
        const part = p as any;
        if (part?.type === 'image_url') return { type: 'input_image', image_url: part.image_url?.url ?? '' };
        return {
          type: role === 'assistant' ? 'output_text' : 'input_text',
          text: typeof part?.text === 'string' ? part.text : '',
        };
      });
      if (parts.includes(null)) return null;
      if (parts.length > 0) items.push({ type: 'message', role, content: parts });
    } else if (typeof content === 'string' && content) {
      items.push({ type: 'message', role, content });
    }
    if (strict && typeof m.refusal === 'string' && m.refusal) {
      items.push({ type: 'message', role, content: [{ type: 'refusal', refusal: m.refusal }] });
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped client payload
    for (const call of (m.tool_calls as Array<Record<string, any>> | undefined) ?? []) {
      if (strict && call?.type !== undefined && call.type !== 'function') return null;
      items.push({
        type: 'function_call',
        call_id: String(call?.id ?? ''),
        name: call?.function?.name ?? '',
        arguments: call?.function?.arguments ?? '{}',
      });
    }
  }
  return items;
}

/**
 * Chat tool definitions → Responses tools (flat `name`, not nested under `function`).
 * `strict` is off unless `keepStrict` and the client asked for it: client schemas
 * (Claude Code ships 25 of them) are not strict-mode compliant, and Responses defaults it on.
 */
export function toResponsesTools(tools: unknown, keepStrict = false): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  return tools.map((t) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped client payload
    const raw = t as any;
    const fn = raw?.function ?? raw ?? {};
    return {
      type: 'function',
      name: fn.name ?? '',
      description: fn.description ?? '',
      parameters: fn.parameters ?? { type: 'object', properties: {} },
      strict: keepStrict && fn.strict === true,
    };
  });
}

/** Chat tool_choice → Responses tool_choice (`{ type: 'function', name }`, no nesting). */
export function toResponsesToolChoice(choice: unknown): unknown {
  if (typeof choice === 'string') return choice;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped client payload
  const c = choice as any;
  if (c?.type === 'function') return { type: 'function', name: c.function?.name ?? c.name ?? '' };
  if (c?.type === 'allowed_tools' && Array.isArray(c.allowed_tools?.tools)) {
    return {
      type: 'allowed_tools',
      mode: c.allowed_tools.mode ?? 'auto',
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped client payload
      tools: c.allowed_tools.tools.map((t: any) => ({ type: 'function', name: t?.function?.name ?? t?.name ?? '' })),
    };
  }
  return undefined;
}

/** Chat parameters the Responses API takes under the same name. */
const SAME_NAME = ['parallel_tool_calls', 'temperature', 'top_p', 'user', 'metadata', 'service_tier', 'prompt_cache_key', 'prompt_cache_retention', 'safety_identifier', 'store'];
/** Translated one by one below; `stream*` is decided by the caller, `seed` has no equivalent and is only a best-effort hint. */
const TRANSLATED = ['model', 'messages', 'tools', 'tool_choice', 'max_tokens', 'max_completion_tokens', 'verbosity', 'response_format', 'reasoning_effort', 'reasoning', 'reasoning_summary', 'stream', 'stream_options', 'seed'];
/** Parameters with no Responses equivalent that change nothing at these values. */
const NEUTRAL: Record<string, (v: unknown) => boolean> = {
  n: (v) => v === 1,
  presence_penalty: (v) => v === 0,
  frequency_penalty: (v) => v === 0,
  logprobs: (v) => v === false,
  stop: (v) => Array.isArray(v) && v.length === 0,
  logit_bias: (v) => typeof v === 'object' && Object.keys(v as object).length === 0,
  modalities: (v) => Array.isArray(v) && v.every((m) => m === 'text'),
};

function toTextFormat(format: unknown): Record<string, unknown> | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped client payload
  const f = format as Record<string, any>;
  if (f?.type === 'text' || f?.type === 'json_object') return { type: f.type };
  if (f?.type === 'json_schema' && f.json_schema) return { type: 'json_schema', ...f.json_schema };
  return null;
}

/**
 * A chat-completions request as the body of a `/v1/responses` call.
 * Returns null when something the client asked for cannot be expressed there:
 * nothing is dropped silently, the caller keeps the chat path and its error.
 */
export function chatToResponsesPayload(body: Record<string, unknown>): Record<string, unknown> | null {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined || value === null || TRANSLATED.includes(key)) continue;
    if (SAME_NAME.includes(key)) out[key] = value;
    else if (!NEUTRAL[key]?.(value)) return null;
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped client payload
  const b = body as Record<string, any>;
  const input = toResponsesInput(Array.isArray(b.messages) ? b.messages : [], { strict: true });
  if (input === null) return null;

  if (Array.isArray(b.tools) && b.tools.some((t: { type?: string }) => t?.type !== 'function')) return null;
  const tools = toResponsesTools(b.tools, true);
  let toolChoice: unknown;
  if (tools && b.tool_choice != null) {
    toolChoice = toResponsesToolChoice(b.tool_choice);
    if (toolChoice === undefined) return null;
  }

  const text: Record<string, unknown> = {};
  if (b.verbosity != null) text.verbosity = b.verbosity;
  if (b.response_format != null) {
    const format = toTextFormat(b.response_format);
    if (!format) return null;
    text.format = format;
  }

  const effort = b.reasoning_effort ?? b.reasoning?.effort;
  const summary = b.reasoning_summary ?? b.reasoning?.summary;
  const reasoning = { ...(effort != null ? { effort } : {}), ...(summary != null ? { summary } : {}) };
  const cap = b.max_completion_tokens ?? b.max_tokens;

  return {
    store: false,
    ...out,
    model: b.model,
    input,
    ...(tools ? { tools } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    ...(cap != null ? { max_output_tokens: cap } : {}),
    ...(Object.keys(text).length ? { text } : {}),
    ...(Object.keys(reasoning).length ? { reasoning } : {}),
  };
}

type ChunkFactory = (delta: ChoiceDelta, finish?: StreamChoice['finish_reason'], usage?: UsageInfo) => StreamChunk;

/**
 * Maps the text and function-call events of one Responses stream onto chat chunks.
 * Throws on `response.failed` / `error`. How the stream ends (usage, finish reason)
 * is up to the caller.
 */
export function createResponsesEventMapper(
  chunk: ChunkFactory,
  transformText: (text: string) => string,
  failureMessage: string,
): { handle: (type: string, data: unknown) => StreamChunk[]; sawTool: () => boolean; toolCalls: () => number } {
  // Responses streams one item per output; `slotByItem` maps its id onto the
  // tool_call index OpenAI chunks are keyed by.
  const slotByItem = new Map<string, number>();
  const streamedArgs = new Set<string>();
  let nextSlot = 0;

  const handle = (type: string, raw: unknown): StreamChunk[] => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const data = raw as Record<string, any>;
    switch (type) {
      case 'response.output_text.delta': {
        const text = typeof data.delta === 'string' ? data.delta : '';
        if (!text) return [];
        const content = transformText(text);
        return content ? [chunk({ content })] : [];
      }
      case 'response.output_item.added': {
        const item = data.item ?? {};
        if (item.type !== 'function_call') return [];
        const slot = nextSlot++;
        slotByItem.set(String(item.id ?? ''), slot);
        return [chunk({
          tool_calls: [{
            index: slot,
            id: String(item.call_id ?? item.id ?? ''),
            type: 'function',
            function: { name: item.name ?? '', arguments: '' },
          }],
        })];
      }
      case 'response.function_call_arguments.delta': {
        const itemId = String(data.item_id ?? '');
        const args = typeof data.delta === 'string' ? data.delta : '';
        if (!args) return [];
        streamedArgs.add(itemId);
        return [chunk({ tool_calls: [{ index: slotByItem.get(itemId) ?? 0, function: { arguments: args } }] })];
      }
      case 'response.output_item.done': {
        // Fallback for a call whose arguments never arrived as deltas.
        const item = data.item ?? {};
        const itemId = String(item.id ?? '');
        if (item.type !== 'function_call' || streamedArgs.has(itemId)) return [];
        const args = typeof item.arguments === 'string' ? item.arguments : '';
        if (!args) return [];
        return [chunk({ tool_calls: [{ index: slotByItem.get(itemId) ?? 0, function: { arguments: args } }] })];
      }
      case 'response.failed':
      case 'error': {
        const error = data.response?.error ?? data.error ?? data;
        const err = new Error(String(error.message ?? data.message ?? failureMessage)) as Error & { status?: number; code?: string };
        if (typeof error.code === 'string') {
          err.code = error.code;
          if (error.code === 'rate_limit_exceeded') err.status = 429;
          if (error.code === 'server_error') err.status = 500;
        }
        throw err;
      }
      default:
        return [];
    }
  };

  return { handle, sawTool: () => nextSlot > 0, toolCalls: () => nextSlot };
}

/**
 * Events of a public `/v1/responses` stream → chat chunks; returns false when `signal` cut it short. The first chunk goes out with
 * the first output item (reasoning included), so time-to-first-token is measured as on chat.
 * Usage rides on the closing chunk, or on its own `choices: []` chunk when the client asked
 * for `include_usage`, as chat completions does.
 */
export async function* responsesEventsToChatChunks(
  events: AsyncIterable<unknown>,
  model: string,
  includeUsage: boolean,
  signal?: AbortSignal,
): AsyncGenerator<StreamChunk, boolean> {
  let id = `chatcmpl-${Date.now()}`;
  let upstreamModel = model;
  const created = Math.floor(Date.now() / 1000);
  const chunk: ChunkFactory = (delta, finish = null, usage) => ({
    id,
    object: 'chat.completion.chunk',
    created,
    model: upstreamModel,
    choices: [{ index: 0, delta, finish_reason: finish }],
    ...(usage ? { usage } : {}),
  }) as StreamChunk;
  const mapper = createResponsesEventMapper(chunk, (t) => t, 'responses stream failed');
  let started = false;

  for await (const raw of events) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const event = raw as Record<string, any>;
    if (event.type === 'response.created') {
      if (event.response?.id) id = `chatcmpl-${event.response.id}`;
      if (event.response?.model) upstreamModel = event.response.model;
      continue;
    }
    if (!started && event.type === 'response.output_item.added') {
      started = true;
      yield chunk({ role: 'assistant', content: '' });
    }
    if (event.type === 'response.refusal.delta') {
      if (event.delta) yield chunk({ refusal: String(event.delta) } as ChoiceDelta);
      continue;
    }
    if (event.type === 'response.completed' || event.type === 'response.incomplete') {
      const finish: StreamChoice['finish_reason'] = event.type === 'response.incomplete'
        ? (event.response?.incomplete_details?.reason === 'content_filter' ? 'content_filter' : 'length')
        : (mapper.sawTool() ? 'tool_calls' : 'stop');
      const u = event.response?.usage;
      const usage: UsageInfo | undefined = u ? {
        prompt_tokens: u.input_tokens ?? 0,
        completion_tokens: u.output_tokens ?? 0,
        total_tokens: u.total_tokens ?? (u.input_tokens ?? 0) + (u.output_tokens ?? 0),
        ...promptTokensDetails(readCacheUsage(u)),
        completion_tokens_details: { reasoning_tokens: u.output_tokens_details?.reasoning_tokens ?? 0 },
      } : undefined;
      yield chunk({}, finish, includeUsage ? undefined : usage);
      if (includeUsage && usage) yield { ...chunk({}, null, usage), choices: [] };
      return true;
    }
    yield* mapper.handle(String(event.type), event);
  }
  // The SDK ends an aborted stream quietly, as on chat completions: the caller left, nothing failed upstream.
  if (signal?.aborted) return false;
  throw new Error('responses stream ended without a result');
}

/** Collapses a chunk stream into a single chat completion, for non-streaming callers. */
export async function chunksToChatResponse(
  chunks: AsyncIterable<StreamChunk>,
  modelId: string,
): Promise<ChatCompletionResponse> {
  let id = '';
  let upstreamModel = '';
  let content = '';
  let refusal = '';
  let finish: string | null = null;
  let usage: UsageInfo = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  const calls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> = [];

  for await (const c of chunks) {
    id ||= c.id;
    upstreamModel ||= c.model;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- usage is not part of the chunk type
    const u = (c as any).usage;
    if (u) {
      usage = {
        prompt_tokens: u.prompt_tokens ?? 0,
        completion_tokens: u.completion_tokens ?? 0,
        total_tokens: (u.prompt_tokens ?? 0) + (u.completion_tokens ?? 0),
        ...(u.prompt_tokens_details ? { prompt_tokens_details: u.prompt_tokens_details } : {}),
        ...(u.completion_tokens_details ? { completion_tokens_details: u.completion_tokens_details } : {}),
      };
    }
    const choice = c.choices?.[0];
    if (choice?.delta?.content) content += choice.delta.content;
    refusal += (choice?.delta as { refusal?: string } | undefined)?.refusal ?? '';
    for (const call of choice?.delta?.tool_calls ?? []) {
      const slot = (calls[call.index] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
      if (call.id) slot.id = call.id;
      if (call.function?.name) slot.function.name = call.function.name;
      if (call.function?.arguments) slot.function.arguments += call.function.arguments;
    }
    if (choice?.finish_reason) finish = choice.finish_reason;
  }

  return {
    id: id || `chatcmpl-${Date.now()}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    // Same value the stream reports (upstream id), the given id only when no chunk carried one.
    model: upstreamModel || modelId,
    choices: [{
      index: 0,
      message: { role: 'assistant', content: content || null, ...(refusal ? { refusal } : {}), ...(calls.length ? { tool_calls: calls } : {}) },
      finish_reason: (finish ?? 'stop'),
    }],
    usage,
  } as ChatCompletionResponse;
}

// ─── Text visitor ────────────────────────────────────────────────────────────

/** One string inside a Responses item, readable and rewritable in place. */
export interface TextSlot {
  get(): string;
  set(value: string): void;
}

/**
 * Every text of a list of Responses `input` or `output` items (RLY-636). Translating may drop an
 * item type it does not know; checking may not: the first unknown item or part is returned, and the
 * caller treats the whole list as unreadable. Images, files, audio and encrypted blobs are not text.
 */
export function collectResponsesText(items: unknown[]): { slots: TextSlot[]; unknown?: string } {
  const slots: TextSlot[] = [];
  let unknown: string | undefined;
  const take = (holder: Record<string, unknown>, key: string): void => {
    const value = holder[key];
    if (value === undefined || value === null) return;
    if (typeof value !== 'string') { unknown ??= `${key}:${typeof value}`; return; }
    slots.push({ get: () => holder[key] as string, set: (v) => { holder[key] = v; } });
  };
  const parts = (holder: Record<string, unknown>, key: string): void => {
    const value = holder[key];
    if (!Array.isArray(value)) return take(holder, key);
    for (const part of value as Array<Record<string, unknown> | null>) {
      switch (part?.['type']) {
        case 'input_text': case 'output_text': case 'text': case 'summary_text': case 'reasoning_text':
          take(part, 'text'); break;
        case 'refusal': take(part, 'refusal'); break;
        case 'input_image': case 'input_file': case 'input_audio': break;
        default: unknown ??= String(part?.['type'] ?? 'part');
      }
    }
  };
  for (const raw of items) {
    if (!raw || typeof raw !== 'object') { unknown ??= typeof raw; continue; }
    const item = raw as Record<string, unknown>;
    switch (item['type']) {
      case undefined:
        if (typeof item['role'] === 'string') parts(item, 'content');
        else unknown ??= 'item';
        break;
      case 'message': parts(item, 'content'); break;
      case 'function_call': take(item, 'arguments'); break;
      case 'custom_tool_call': take(item, 'input'); break;
      case 'function_call_output': case 'custom_tool_call_output': parts(item, 'output'); break;
      case 'reasoning':
        parts(item, 'summary');
        parts(item, 'content');
        break;
      case 'compaction': case 'compaction_summary': break; // encrypted: declared as not inspected
      default: unknown ??= String(item['type']);
    }
  }
  return unknown === undefined ? { slots } : { slots, unknown };
}
