import { describe, it, expect } from 'vitest';
import type { ChatCompletionResponse, StreamChunk } from '@routerly/shared';
import {
  responsesToChatRequest,
  responsesToolsToChat,
  responsesToolChoiceToChat,
  chatToResponsesObject,
  openAIChunksToResponsesSSE,
  createResponsesEventMapper,
} from './responses-compat.js';

/** Collects the generator output and parses each frame into { event, data }. */
async function collect(gen: AsyncGenerator<string>): Promise<Array<{ event: string; data: any }>> {
  const raw: string[] = [];
  for await (const line of gen) raw.push(line);
  return raw.map((frame) => {
    const [eventLine, dataLine] = frame.trimEnd().split('\n');
    return { event: eventLine!.replace('event: ', ''), data: JSON.parse(dataLine!.replace('data: ', '')) };
  });
}

function chunk(delta: StreamChunk['choices'][0]['delta'], finish: StreamChunk['choices'][0]['finish_reason'] = null): StreamChunk {
  return { id: 'chatcmpl-1', object: 'chat.completion.chunk', created: 1, model: 'gpt-test', choices: [{ index: 0, delta, finish_reason: finish }] };
}

async function* stream(...chunks: StreamChunk[]): AsyncGenerator<StreamChunk> {
  for (const c of chunks) yield c;
}

describe('responsesToChatRequest', () => {
  it('asks for stream usage only when streaming', () => {
    expect(responsesToChatRequest({ model: 'm', input: 'x', stream: true }).stream_options).toEqual({ include_usage: true });
    expect(responsesToChatRequest({ model: 'm', input: 'x' }).stream_options).toBeUndefined();
  });

  it('maps a plain string input to a user message', () => {
    const chat = responsesToChatRequest({ model: 'm', input: 'hello' });
    expect(chat.messages).toEqual([{ role: 'user', content: 'hello' }]);
    expect(chat.stream).toBe(false);
  });

  it('turns instructions into the leading system message', () => {
    const chat = responsesToChatRequest({ model: 'm', instructions: 'be terse', input: 'hi' });
    expect(chat.messages[0]).toEqual({ role: 'system', content: 'be terse' });
    expect(chat.messages[1]).toEqual({ role: 'user', content: 'hi' });
  });

  it('collapses text-only parts to a string and maps images to image_url', () => {
    const chat = responsesToChatRequest({
      model: 'm',
      input: [
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'look' }] },
        { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'and' }, { type: 'input_image', image_url: 'data:image/png;base64,AAA' }] },
      ],
    });
    expect(chat.messages[0]).toEqual({ role: 'user', content: 'look' });
    expect(chat.messages[1]!.content).toEqual([
      { type: 'text', text: 'and' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
    ]);
  });

  it('accepts a bare { role, content } item without an explicit type', () => {
    const chat = responsesToChatRequest({ model: 'm', input: [{ role: 'user', content: 'plain' }] });
    expect(chat.messages).toEqual([{ role: 'user', content: 'plain' }]);
  });

  it('attaches a function_call to the assistant turn it follows', () => {
    const chat = responsesToChatRequest({
      model: 'm',
      input: [
        { type: 'message', role: 'user', content: 'weather?' },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'checking' }] },
        { type: 'function_call', call_id: 'call_1', name: 'get_weather', arguments: '{"city":"Rome"}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'sunny' },
      ],
    });
    expect(chat.messages).toEqual([
      { role: 'user', content: 'weather?' },
      { role: 'assistant', content: 'checking', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Rome"}' } }] },
      { role: 'tool', tool_call_id: 'call_1', content: 'sunny' },
    ]);
  });

  it('opens an assistant turn when a function_call has no message before it', () => {
    const chat = responsesToChatRequest({
      model: 'm',
      input: [{ type: 'function_call', call_id: 'c1', name: 'f', arguments: '{}' }],
    });
    expect(chat.messages[0]).toMatchObject({ role: 'assistant', content: null });
    expect(chat.messages[0]!.tool_calls).toHaveLength(1);
  });

  it('drops item types with no chat equivalent instead of failing', () => {
    const chat = responsesToChatRequest({
      model: 'm',
      input: [{ type: 'reasoning', summary: [] }, { type: 'message', role: 'user', content: 'hi' }],
    });
    expect(chat.messages).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('forwards parallel_tool_calls only when tools are present', () => {
    const tool = { type: 'function', name: 'f', parameters: {} };
    const without = responsesToChatRequest({ model: 'm', input: 'hi', parallel_tool_calls: false });
    expect(without.parallel_tool_calls).toBeUndefined();
    const withTools = responsesToChatRequest({ model: 'm', input: 'hi', parallel_tool_calls: false, tools: [tool] } as any);
    expect(withTools.parallel_tool_calls).toBe(false);
  });

  it('maps max_output_tokens to max_tokens, not the other way round', () => {
    const chat = responsesToChatRequest({ model: 'm', input: 'hi', max_output_tokens: 128 });
    expect(chat.max_tokens).toBe(128);
    expect(chat.max_output_tokens).toBeUndefined();
  });

  it('carries the structured-output schema over from text.format', () => {
    const format = { type: 'json_schema', name: 'x', schema: { type: 'object' } };
    const chat = responsesToChatRequest({ model: 'm', input: 'hi', text: { format } });
    expect(chat.response_format).toEqual(format);
  });

  it('does not set response_format for plain text output', () => {
    const chat = responsesToChatRequest({ model: 'm', input: 'hi', text: { format: { type: 'text' } } });
    expect(chat.response_format).toBeUndefined();
  });
});

describe('responsesToolsToChat / responsesToolChoiceToChat', () => {
  it('nests the flat Responses tool under `function`', () => {
    expect(responsesToolsToChat([{ type: 'function', name: 'f', description: 'd', parameters: { type: 'object' } }])).toEqual([
      { type: 'function', function: { name: 'f', description: 'd', parameters: { type: 'object' } } },
    ]);
  });

  it('ignores hosted tools that have no chat equivalent', () => {
    expect(responsesToolsToChat([{ type: 'web_search' }])).toBeUndefined();
  });

  it('passes string tool_choice through and nests the named form', () => {
    expect(responsesToolChoiceToChat('required')).toBe('required');
    expect(responsesToolChoiceToChat({ type: 'function', name: 'f' })).toEqual({ type: 'function', function: { name: 'f' } });
  });
});

describe('chatToResponsesObject', () => {
  const base: ChatCompletionResponse = {
    id: 'chatcmpl-9', object: 'chat.completion', created: 100, model: 'gpt-test',
    choices: [{ index: 0, message: { role: 'assistant', content: 'hello world' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
  };

  it('emits a message output item and the Responses usage block', () => {
    const out = chatToResponsesObject(base, 'requested', 'tid') as any;
    expect(out.object).toBe('response');
    expect(out.id).toBe('resp_tid');
    expect(out.status).toBe('completed');
    expect(out.model).toBe('gpt-test');
    expect(out.output).toEqual([
      { id: 'msg_tid', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', annotations: [], logprobs: [], text: 'hello world' }] },
    ]);
    expect(out.usage).toEqual({
      input_tokens: 12, input_tokens_details: { cached_tokens: 0 },
      output_tokens: 3, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 15,
    });
  });

  it('emits one function_call item per tool call', () => {
    const out = chatToResponsesObject({
      ...base,
      choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: 'call_a', type: 'function', function: { name: 'f', arguments: '{"x":1}' } }] }, finish_reason: 'tool_calls' }],
    }, 'requested', 'tid') as any;
    expect(out.output).toEqual([
      { id: 'fc_tid_0', type: 'function_call', status: 'completed', arguments: '{"x":1}', call_id: 'call_a', name: 'f' },
    ]);
    expect(out.status).toBe('completed');
  });

  it('reports a truncated answer as incomplete', () => {
    const out = chatToResponsesObject({ ...base, choices: [{ ...base.choices[0]!, finish_reason: 'length' }] }, 'requested', 'tid') as any;
    expect(out.status).toBe('incomplete');
    expect(out.incomplete_details).toEqual({ reason: 'max_output_tokens' });
  });

  it('falls back to the requested model when the provider sends none', () => {
    const out = chatToResponsesObject({ ...base, model: '' }, 'requested', 'tid') as any;
    expect(out.model).toBe('requested');
  });
});

describe('openAIChunksToResponsesSSE', () => {
  it('reports the final usage chunk in response.completed', async () => {
    const usageChunk = { ...chunk({}), choices: [], usage: { prompt_tokens: 9, completion_tokens: 11, total_tokens: 20 } } as unknown as StreamChunk;
    const frames = await collect(openAIChunksToResponsesSSE(stream(chunk({ content: 'hi' }), chunk({}, 'stop'), usageChunk), 'r1', 'm'));
    const usage = frames.at(-1)!.data.response.usage;
    expect(usage).toMatchObject({ input_tokens: 9, output_tokens: 11, total_tokens: 20 });
  });

  it('frames text as message → content_part → deltas → completed, with no [DONE]', async () => {
    const frames = await collect(openAIChunksToResponsesSSE(
      stream(chunk({ content: 'hello' }), chunk({ content: ' world' }, 'stop')),
      'tid', 'requested',
    ));
    expect(frames.map((f) => f.event)).toEqual([
      'response.created',
      'response.in_progress',
      'response.output_item.added',
      'response.content_part.added',
      'response.output_text.delta',
      'response.output_text.delta',
      'response.output_text.done',
      'response.content_part.done',
      'response.output_item.done',
      'response.completed',
    ]);
    // The `event:` name and the payload `type` always agree, as on the real API.
    expect(frames.every((f) => f.event === f.data.type)).toBe(true);
    // sequence_number is monotonic from 0.
    expect(frames.map((f) => f.data.sequence_number)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(frames.at(-2)!.data.item.content[0].text).toBe('hello world');
    const completed = frames.at(-1)!.data.response;
    expect(completed.status).toBe('completed');
    expect(completed.output[0].content[0].text).toBe('hello world');
  });

  it('frames a tool call as a function_call item with argument deltas', async () => {
    const frames = await collect(openAIChunksToResponsesSSE(
      stream(
        chunk({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'get_weather', arguments: '' } }] }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: '"Rome"}' } }] }, 'tool_calls'),
      ),
      'tid', 'requested',
    ));
    expect(frames.map((f) => f.event)).toEqual([
      'response.created',
      'response.in_progress',
      'response.output_item.added',
      'response.function_call_arguments.delta',
      'response.function_call_arguments.delta',
      'response.function_call_arguments.done',
      'response.output_item.done',
      'response.completed',
    ]);
    const added = frames[2]!.data.item;
    expect(added).toMatchObject({ type: 'function_call', call_id: 'call_a', name: 'get_weather', arguments: '' });
    expect(frames[5]!.data.arguments).toBe('{"city":"Rome"}');
    expect(frames.at(-1)!.data.response.output).toEqual([
      { id: added.id, type: 'function_call', status: 'completed', arguments: '{"city":"Rome"}', call_id: 'call_a', name: 'get_weather' },
    ]);
  });

  it('closes the text item before opening a tool item', async () => {
    const frames = await collect(openAIChunksToResponsesSSE(
      stream(
        chunk({ content: 'thinking' }),
        chunk({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'f', arguments: '{}' } }] }, 'tool_calls'),
      ),
      'tid', 'requested',
    ));
    const events = frames.map((f) => f.event);
    expect(events.indexOf('response.output_item.done')).toBeLessThan(events.lastIndexOf('response.output_item.added'));
    const output = frames.at(-1)!.data.response.output;
    expect(output.map((i: any) => i.type)).toEqual(['message', 'function_call']);
    expect(output[0].content[0].text).toBe('thinking');
  });

  it('reports a truncated stream as incomplete', async () => {
    const frames = await collect(openAIChunksToResponsesSSE(stream(chunk({ content: 'cut' }, 'length')), 'tid', 'requested'));
    const completed = frames.at(-1)!.data.response;
    expect(completed.status).toBe('incomplete');
    expect(completed.incomplete_details).toEqual({ reason: 'max_output_tokens' });
  });

  it('still emits a well-formed empty response for an empty upstream stream', async () => {
    const frames = await collect(openAIChunksToResponsesSSE(stream(), 'tid', 'requested'));
    expect(frames.map((f) => f.event)).toEqual(['response.created', 'response.in_progress', 'response.completed']);
    expect(frames.at(-1)!.data.response.output).toEqual([]);
    expect(frames.at(-1)!.data.response.model).toBe('requested');
  });

  it('carries usage through from the final chunk', async () => {
    const withUsage = { ...chunk({}, 'stop'), usage: { prompt_tokens: 7, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 4 } } } as StreamChunk;
    const frames = await collect(openAIChunksToResponsesSSE(stream(chunk({ content: 'x' }), withUsage), 'tid', 'requested'));
    expect(frames.at(-1)!.data.response.usage).toEqual({
      input_tokens: 7, input_tokens_details: { cached_tokens: 4 },
      output_tokens: 2, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 9,
    });
  });
});

describe('additional_tools / custom tools (Codex)', () => {
  const additional = {
    type: 'additional_tools',
    role: 'developer',
    tools: [{
      type: 'namespace',
      name: 'functions',
      tools: [
        { type: 'custom', name: 'apply_patch', description: 'Patch files', format: { type: 'grammar', syntax: 'lark', definition: 'start: x' } },
        { type: 'function', name: 'shell', description: 'run', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
      ],
    }],
  };
  const body = { model: 'm', input: [additional, { type: 'message', role: 'user', content: 'hi' }] };

  it('declares additional_tools (namespace, custom + function) as chat tools and drops the item', () => {
    const req = responsesToChatRequest(body);
    expect(req.messages).toEqual([{ role: 'user', content: 'hi' }]);
    const tools = req.tools as Array<{ function: { name: string; description: string; parameters: unknown } }>;
    expect(tools.map((t) => t.function.name)).toEqual(['apply_patch', 'shell']);
    expect(tools[0]!.function.parameters).toMatchObject({ required: ['input'] });
    expect(tools[0]!.function.description).toContain('start: x');
  });

  it('maps custom_tool_call(_output) history to tool_calls and tool messages', () => {
    const req = responsesToChatRequest({
      ...body,
      input: [...body.input, { type: 'custom_tool_call', call_id: 'c1', name: 'apply_patch', input: 'PATCH' }, { type: 'custom_tool_call_output', call_id: 'c1', output: 'ok' }],
    });
    expect(req.messages[1]).toMatchObject({ role: 'assistant', tool_calls: [{ id: 'c1', function: { name: 'apply_patch', arguments: '{"input":"PATCH"}' } }] });
    expect(req.messages[2]).toEqual({ role: 'tool', tool_call_id: 'c1', content: 'ok' });
  });

  it('returns calls of custom tools as custom_tool_call and namespaced ones with their namespace', () => {
    const resp = chatToResponsesObject({
      id: 'x', object: 'chat.completion', created: 1, model: 'm',
      choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'apply_patch', arguments: '{"input":"PATCH"}' } },
        { id: 'c2', type: 'function', function: { name: 'shell', arguments: '{"cmd":"ls"}' } },
      ] } }],
    } as ChatCompletionResponse, 'm', 'f', body);
    expect(resp.output).toMatchObject([
      { type: 'custom_tool_call', call_id: 'c1', name: 'apply_patch', input: 'PATCH' },
      { type: 'function_call', call_id: 'c2', name: 'shell', namespace: 'functions', arguments: '{"cmd":"ls"}' },
    ]);
  });

  it('streams a custom tool call as custom_tool_call_input events', async () => {
    const frames = await collect(openAIChunksToResponsesSSE(
      stream(
        chunk({ tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'apply_patch', arguments: '{"inp' } }] }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: 'ut":"PATCH"}' } }] }, 'tool_calls'),
      ),
      'tid', 'm', body,
    ));
    expect(frames.map((f) => f.event)).toContain('response.custom_tool_call_input.done');
    expect(frames.at(-1)!.data.response.output[0]).toMatchObject({ type: 'custom_tool_call', input: 'PATCH' });
  });
});

describe('createResponsesEventMapper tool-call count (ROUT-1102)', () => {
  const chunk = (delta: unknown) => ({ id: 'x', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta, finish_reason: null }] }) as unknown as StreamChunk;
  it('counts the function calls of the stream, 0 for text only', () => {
    const text = createResponsesEventMapper(chunk, t => t, 'fail');
    text.handle('response.output_text.delta', { delta: 'hi' });
    expect(text.toolCalls()).toBe(0);
    const tools = createResponsesEventMapper(chunk, t => t, 'fail');
    tools.handle('response.output_item.added', { item: { type: 'function_call', id: 'a', name: 'f' } });
    tools.handle('response.output_item.added', { item: { type: 'message', id: 'b' } });
    tools.handle('response.output_item.added', { item: { type: 'function_call', id: 'c', name: 'g' } });
    expect(tools.toolCalls()).toBe(2);
    expect(tools.sawTool()).toBe(true);
  });
});

describe('reasoning as a reasoning item (ROUT-1334)', () => {
  const on = { reasoning: true };
  const resp = (message: Record<string, unknown>, finish = 'stop') =>
    ({ id: 'c', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: finish }] }) as unknown as ChatCompletionResponse;
  const d = (x: Record<string, unknown>) => x as StreamChunk['choices'][0]['delta'];

  it('non stream: reasoning item before the message', () => {
    const r = chatToResponsesObject(resp({ content: 'Hi', reasoning: 'why' }), 'm', 'tr1', undefined, on) as any;
    expect(r.output).toEqual([
      { id: 'rs_rtr_tr1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'why' }] },
      expect.objectContaining({ type: 'message', content: [expect.objectContaining({ text: 'Hi' })] }),
    ]);
  });

  it('non stream: reasoning only gives no message, never the reasoning as text', () => {
    const r = chatToResponsesObject(resp({ content: '', thinking: 'why' }, 'length'), 'm', 'tr1', undefined, on) as any;
    expect(r.output.map((i: any) => i.type)).toEqual(['reasoning']);
    expect(r.status).toBe('incomplete');
  });

  it('non stream: reasoning then function call', () => {
    const r = chatToResponsesObject(resp({ content: null, reasoning_content: 'plan', tool_calls: [{ id: 'k', type: 'function', function: { name: 'f', arguments: '{}' } }] }, 'tool_calls'), 'm', 'tr1', undefined, on) as any;
    expect(r.output.map((i: any) => i.type)).toEqual(['reasoning', 'function_call']);
  });

  it('without the option the output is unchanged', () => {
    const r = chatToResponsesObject(resp({ content: 'Hi', reasoning: 'why' }), 'm', 'tr1') as any;
    expect(r.output.map((i: any) => i.type)).toEqual(['message']);
  });

  it('stream: reasoning item events, then the message, output_index progressive', async () => {
    const events = await collect(openAIChunksToResponsesSSE(stream(
      chunk(d({ reasoning: 'a' })), chunk(d({ thinking: 'b' })), chunk(d({ content: 'Hi' }), 'stop'),
    ), 'tr1', 'm', undefined, on));
    const names = events.map(e => e.event);
    expect(names).toEqual([
      'response.created', 'response.in_progress',
      'response.output_item.added', 'response.reasoning_summary_part.added',
      'response.reasoning_summary_text.delta', 'response.reasoning_summary_text.delta',
      'response.reasoning_summary_text.done', 'response.reasoning_summary_part.done', 'response.output_item.done',
      'response.output_item.added', 'response.content_part.added', 'response.output_text.delta',
      'response.output_text.done', 'response.content_part.done', 'response.output_item.done',
      'response.completed',
    ]);
    expect(events[2]!.data).toMatchObject({ item: { id: 'rs_rtr_tr1_0', type: 'reasoning', summary: [] }, output_index: 0 });
    expect(events[6]!.data).toMatchObject({ item_id: 'rs_rtr_tr1_0', text: 'ab', summary_index: 0 });
    expect(events[9]!.data.output_index).toBe(1);
    const completed = events.at(-1)!.data.response;
    expect(completed.output.map((i: any) => i.type)).toEqual(['reasoning', 'message']);
    expect(completed.output[0].summary[0].text).toBe('ab');
  });

  it('stream: reasoning and content in one chunk, then a tool call', async () => {
    const events = await collect(openAIChunksToResponsesSSE(stream(
      chunk(d({ reasoning_content: 'a', content: 'x' })),
      chunk(d({ tool_calls: [{ index: 0, id: 'k', type: 'function', function: { name: 'f', arguments: '{}' } }] }), 'tool_calls'),
    ), 'tr1', 'm', undefined, on));
    expect(events.at(-1)!.data.response.output.map((i: any) => i.type)).toEqual(['reasoning', 'message', 'function_call']);
  });

  it('stream: ends while reasoning, the item is closed and no message is made up', async () => {
    const events = await collect(openAIChunksToResponsesSSE(stream(chunk(d({ reasoning: 'a' }), 'length')), 'tr1', 'm', undefined, on));
    expect(events.at(-1)!.data.response.output.map((i: any) => i.type)).toEqual(['reasoning']);
    expect(events.filter(e => e.event === 'response.output_item.done')).toHaveLength(1);
  });

  it('stream: without the option reasoning is dropped as today', async () => {
    const events = await collect(openAIChunksToResponsesSSE(stream(chunk(d({ reasoning: 'a' })), chunk(d({ content: 'Hi' }), 'stop')), 'tr1', 'm'));
    expect(events.some(e => e.event.includes('reasoning'))).toBe(false);
  });

  it('the next turn drops an rs_rtr_ item the client sends back', () => {
    const chat = responsesToChatRequest({ model: 'm', input: [
      { role: 'user', content: 'q' },
      { id: 'rs_rtr_tr1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'secret plan' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hi' }] },
      { role: 'user', content: 'again' },
    ] } as never);
    expect(JSON.stringify(chat.messages)).not.toContain('secret plan');
    expect(chat.messages).toHaveLength(3);
  });
});
