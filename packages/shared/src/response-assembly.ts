// ─── Recomposition of a model answer (ROUT-892) ───────────────────────────────
//
// A streamed answer arrives as many small events: OpenAI `chat.completion.chunk`
// objects, or Anthropic `message_start` / `content_block_delta` / ... events.
// This module folds them back into the one object a non-streaming call would have
// returned, so that every surface shows the same readable answer. It is pure: the
// events passed in are never modified. Nothing is invented: a field the stream
// never carried (usage, finish reason) stays absent or null.

export interface AssembledResponse {
  /** The recomposed answer (`chat.completion` or Anthropic `message`); absent when no answer data was received. */
  response?: Record<string, unknown>;
  /** True when the answer says how it ended (every choice has a finish reason, or the message a stop reason). */
  complete: boolean;
  /** Message of an error reported inside the stream; what was received before it is kept. */
  error?: string;
}

export interface ResponseAssembler {
  /** Feed one parsed event: a stream chunk, a stream event, or a whole non-streaming body. */
  push(event: unknown): void;
  /** The answer as received so far. */
  result(): AssembledResponse;
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const copy = <T>(v: T): T => (v === undefined ? v : structuredClone(v));
/** Placeholder values some providers send on their first chunk (empty id, created 0). */
const isBlank = (v: unknown): boolean => v === undefined || v === null || v === '' || v === 0;

/** Delta fields that are one text split into pieces. */
/** Delta/message fields that carry reasoning text: `thinking` (Ollama native, Anthropic-shaped), `reasoning` (Ollama /v1), `reasoning_content` (DeepSeek and compatibles). The one list every reader uses (ROUT-1330). */
export const REASONING_FIELDS = ['thinking', 'reasoning', 'reasoning_content'] as const;
const TEXT_FIELDS = new Set<string>(['content', 'refusal', ...REASONING_FIELDS]);

/** The reasoning text of a delta or message, whichever field carries it; '' when none. */
export function reasoningTextOf(part: unknown): string {
  if (!isObj(part)) return '';
  let text = '';
  for (const f of REASONING_FIELDS) if (typeof part[f] === 'string') text += part[f] as string;
  return text;
}

interface ToolCallState { id?: unknown; type?: unknown; fn: Obj; extra: Obj }

interface ChoiceState {
  message: Obj;
  toolCalls: Map<number, ToolCallState>;
  functionCall?: Obj;
  finishReason: unknown;
  extra: Obj;
}

function errorText(error: unknown, fallback: unknown): string {
  if (typeof error === 'string') return error;
  if (isObj(error) && typeof error['message'] === 'string') return error['message'];
  if (typeof fallback === 'string') return fallback;
  return JSON.stringify(error ?? null);
}

/** `arguments` stays a string, as in the API; the name is sent once (repeats are ignored). */
function mergeFunction(into: Obj, delta: unknown): void {
  if (!isObj(delta)) return;
  for (const [k, v] of Object.entries(delta)) {
    if (k === 'arguments' && typeof v === 'string') into[k] = `${(into[k] as string | undefined) ?? ''}${v}`;
    else if (isBlank(into[k]) && v !== undefined) into[k] = copy(v);
  }
}

function mergeToolCalls(choice: ChoiceState, deltas: unknown[]): void {
  for (const d of deltas) {
    if (!isObj(d)) continue;
    let index = typeof d['index'] === 'number' ? d['index'] : undefined;
    if (index === undefined) {
      // No index: a new id starts a new call, anything else continues the last one.
      const last = [...choice.toolCalls.keys()].pop();
      const isNew = last === undefined || (!isBlank(d['id']) && choice.toolCalls.get(last)!.id !== d['id']);
      index = isNew ? choice.toolCalls.size : last!;
    }
    let call = choice.toolCalls.get(index);
    if (!call) {
      call = { fn: {}, extra: {} };
      choice.toolCalls.set(index, call);
    }
    for (const [k, v] of Object.entries(d)) {
      if (k === 'index') continue;
      if (k === 'function') mergeFunction(call.fn, v);
      else if (k === 'id' || k === 'type') { if (isBlank(call[k])) call[k] = v; }
      else if (v !== null && v !== undefined) call.extra[k] = copy(v);
    }
  }
}

function mergeDelta(choice: ChoiceState, delta: Obj): void {
  const message = choice.message;
  for (const [k, v] of Object.entries(delta)) {
    if (v === undefined || v === null) continue;
    if (k === 'role') message['role'] = v;
    else if (k === 'tool_calls' && Array.isArray(v)) mergeToolCalls(choice, v);
    else if (k === 'function_call') mergeFunction((choice.functionCall ??= {}), v);
    else if (TEXT_FIELDS.has(k) && typeof v === 'string') message[k] = `${(message[k] as string | undefined) ?? ''}${v}`;
    else if (Array.isArray(v)) message[k] = [...((message[k] as unknown[] | undefined) ?? []), ...copy(v)];
    else message[k] = copy(v);
  }
}

/** `logprobs` arrives as one slice per chunk: its lists are joined. */
function mergeLogprobs(into: unknown, next: Obj): Obj {
  const out: Obj = isObj(into) ? into : {};
  for (const [k, v] of Object.entries(next)) {
    if (Array.isArray(v)) out[k] = [...((out[k] as unknown[] | undefined) ?? []), ...copy(v)];
    else if (v !== null || out[k] === undefined) out[k] = copy(v);
  }
  return out;
}

interface BlockState { block: Obj; json?: string }

/** Tool input: the object the JSON pieces add up to, or the raw text when it was cut before the end. */
function toolInput(json: string): unknown {
  try { return JSON.parse(json) as unknown; } catch { return json; }
}

export function createResponseAssembler(): ResponseAssembler {
  let body: Obj | undefined;
  let error: string | undefined;

  // OpenAI chunks
  let openai = false;
  const head: Obj = {};
  const choices = new Map<number, ChoiceState>();
  let usage: Obj | undefined;

  // Anthropic events
  let message: Obj | undefined;
  const blocks = new Map<number, BlockState>();
  let stopped = false;

  function pushChunk(event: Obj): void {
    openai = true;
    for (const [k, v] of Object.entries(event)) {
      if (k === 'choices' || k === 'usage' || k === 'object') continue;
      if (v !== undefined && isBlank(head[k])) head[k] = copy(v);
    }
    if (isObj(event['usage'])) usage = { ...usage, ...copy(event['usage']) };
    const list = Array.isArray(event['choices']) ? event['choices'] : [];
    list.forEach((raw: unknown, position: number) => {
      if (!isObj(raw)) return;
      const index = typeof raw['index'] === 'number' ? raw['index'] : position;
      let choice = choices.get(index);
      if (!choice) {
        choice = { message: { role: 'assistant' }, toolCalls: new Map(), finishReason: null, extra: {} };
        choices.set(index, choice);
      }
      for (const [k, v] of Object.entries(raw)) {
        if (k === 'index') continue;
        if (k === 'delta' || k === 'message') { if (isObj(v)) mergeDelta(choice, v); }
        else if (k === 'finish_reason') { if (v) choice.finishReason = v; }
        else if (k === 'logprobs' && isObj(v)) choice.extra[k] = mergeLogprobs(choice.extra[k], v);
        else if (v !== undefined && (v !== null || choice.extra[k] === undefined)) choice.extra[k] = copy(v);
      }
    });
  }

  function blockAt(index: number, type: string): BlockState {
    let state = blocks.get(index);
    if (!state) {
      // A delta without its start event: the block is built from the delta alone.
      state = { block: { type } };
      blocks.set(index, state);
    }
    return state;
  }

  function mergeMessageUsage(next: unknown): void {
    if (!message || !isObj(next)) return;
    const known = Object.fromEntries(Object.entries(next).filter(([, v]) => v !== null && v !== undefined));
    message['usage'] = { ...(message['usage'] as Obj | undefined), ...copy(known) };
  }

  /** The message being built, with the fields every Anthropic answer has even when its start event was lost. */
  function startMessage(): Obj {
    message ??= {};
    message['type'] ??= 'message';
    message['role'] ??= 'assistant';
    message['content'] ??= [];
    if (!('stop_reason' in message)) message['stop_reason'] = null;
    return message;
  }

  function pushAnthropic(type: string, event: Obj): void {
    const index = typeof event['index'] === 'number' ? event['index'] : 0;
    const delta = isObj(event['delta']) ? event['delta'] : undefined;
    if (type === 'message_start') {
      if (!isObj(event['message'])) return;
      // The keys keep the order the provider sent them in.
      message = { ...message, ...copy(event['message']), content: [] };
      startMessage();
    } else if (type === 'content_block_start') {
      if (!isObj(event['content_block'])) return;
      startMessage();
      blocks.set(index, { block: copy(event['content_block']) });
    } else if (type === 'content_block_delta') {
      if (!delta) return;
      startMessage();
      const append = (blockType: string, field: string): void => {
        if (typeof delta[field] !== 'string') return;
        const { block } = blockAt(index, blockType);
        block[field] = `${(block[field] as string | undefined) ?? ''}${delta[field] as string}`;
      };
      if (delta['type'] === 'text_delta') append('text', 'text');
      else if (delta['type'] === 'thinking_delta') append('thinking', 'thinking');
      else if (delta['type'] === 'signature_delta') append('thinking', 'signature');
      else if (delta['type'] === 'input_json_delta' && typeof delta['partial_json'] === 'string') {
        const state = blockAt(index, 'tool_use');
        state.json = `${state.json ?? ''}${delta['partial_json']}`;
      } else if (delta['type'] === 'citations_delta') {
        const { block } = blockAt(index, 'text');
        block['citations'] = [...((block['citations'] as unknown[] | undefined) ?? []), copy(delta['citation'])];
      }
    } else if (type === 'message_delta') {
      const target = startMessage();
      if (delta) Object.assign(target, copy(delta));
      mergeMessageUsage(event['usage']);
    } else if (type === 'message_stop') {
      stopped = true;
    }
  }

  return {
    push(event: unknown): void {
      if (!isObj(event)) return;
      const type = typeof event['type'] === 'string' ? event['type'] : undefined;
      if (type === 'error' || (event['error'] !== undefined && event['error'] !== null)) {
        error = errorText(event['error'], event['message']);
        return;
      }
      const list = event['choices'];
      const isWholeCompletion = event['object'] !== 'chat.completion.chunk' && Array.isArray(list)
        && list.some((c) => isObj(c) && isObj(c['message']));
      if (isWholeCompletion || (type === 'message' && Array.isArray(event['content']))) {
        body = copy(event);
        return;
      }
      if (Array.isArray(list) || (type === undefined && isObj(event['usage']))) pushChunk(event);
      else if (type) pushAnthropic(type, event);
    },

    result(): AssembledResponse {
      const failure = error !== undefined ? { error } : {};
      if (body) return { response: copy(body), complete: true, ...failure };
      if (openai) {
        const assembled = [...choices.entries()].sort(([a], [b]) => a - b).map(([index, c]) => {
          const toolCalls = [...c.toolCalls.entries()].sort(([a], [b]) => a - b).map(([, t]) => ({
            ...(t.id !== undefined ? { id: t.id } : {}),
            type: t.type ?? 'function',
            ...t.extra,
            function: { ...t.fn },
          }));
          const { role, content, ...rest } = c.message;
          return {
            index,
            message: {
              role,
              // As in a non-streaming answer: no text next to a tool call is null, an empty answer is "".
              content: content ?? (toolCalls.length > 0 || c.functionCall ? null : ''),
              ...rest,
              ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
              ...(c.functionCall ? { function_call: { ...c.functionCall } } : {}),
            },
            finish_reason: c.finishReason,
            ...c.extra,
          };
        });
        const { id, created, model, ...others } = head;
        const response = copy({
          ...(id !== undefined ? { id } : {}),
          object: 'chat.completion',
          ...(created !== undefined ? { created } : {}),
          ...(model !== undefined ? { model } : {}),
          ...others,
          choices: assembled,
          ...(usage ? { usage } : {}),
        }) as Obj;
        return { response, complete: assembled.length > 0 && assembled.every((c) => Boolean(c.finish_reason)), ...failure };
      }
      if (message) {
        const content = [...blocks.entries()].sort(([a], [b]) => a - b)
          .map(([, s]) => (s.json !== undefined && s.json !== '' ? { ...s.block, input: toolInput(s.json) } : s.block));
        return { response: copy({ ...message, content }), complete: stopped || Boolean(message['stop_reason']), ...failure };
      }
      return { complete: false, ...failure };
    },
  };
}

/** One stream event as received, with its arrival time in ms from the start of the request. */
export interface ReceivedStreamChunk { at: number; data: string }

/** Chunks a trace snapshot keeps; past it they are only counted (a long answer has one per token). */
export const TRACE_CHUNK_LIMIT = 1000;

/** Records the events of a stream as they pass, for the trace's view of the chunks (ROUT-892). */
export function createChunkRecorder(startedAt: number, limit = TRACE_CHUNK_LIMIT) {
  const chunks: ReceivedStreamChunk[] = [];
  let total = 0;
  return {
    push(data: string): void {
      total++;
      if (chunks.length < limit) chunks.push({ at: Date.now() - startedAt, data });
    },
    /** `chunksTotal` only when some were not kept. */
    content(): { chunks: ReceivedStreamChunk[]; chunksTotal?: number } {
      return { chunks, ...(total > chunks.length ? { chunksTotal: total } : {}) };
    },
  };
}
