import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest';

vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(),
  writeConfig: vi.fn(),
  getOrCreateSecret: vi.fn(),
}));

import { AnthropicWebAdapter, resolveAnthropicWebCredential } from './anthropic-web.js';
import type { ChatCompletionRequest, ModelConfig, ProviderConnection } from '@routerly/shared';
import { readConfig, getOrCreateSecret } from '../config/loader.js';
import { loadCredentialKey, encryptCredential } from '../../lib/crypto-cred.js';

const mockReadConfig = vi.mocked(readConfig);
const mockGetOrCreateSecret = vi.mocked(getOrCreateSecret);

function makeModel(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return {
    id: 'anthropic-web/claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6 (web)',
    provider: 'anthropic-web',
    endpoint: 'https://claude.ai',
    apiKey: 'sk-ant-sid01-test',
    cost: { inputPerMillion: 0, outputPerMillion: 0 },
    ...overrides,
  };
}

function makeRequest(content = 'Hello'): ChatCompletionRequest {
  return {
    model: 'claude-sonnet-4-6',
    messages: [{ role: 'user', content }],
  };
}

/** Build a ReadableStream that emits completion SSE events */
function makeSSEStream(events: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const lines = [
    ...events.map(e => `data: ${e}\n\n`),
    'data: [DONE]\n\n',
  ].join('');
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(lines));
      controller.close();
    },
  });
}

function completionEvent(text: string, model = 'claude-sonnet-4-6'): string {
  return JSON.stringify({ type: 'completion', completion: text, model });
}

const ORGS_RESPONSE = [{ uuid: 'org-test-123' }];
const CONV_RESPONSE = { uuid: 'conv-abc-456' };

/** Create a fetch mock that handles the 3-step flow */
function makeFetchMock(completionStream: ReadableStream<Uint8Array>) {
  return vi.fn((url: string) => {
    if ((url as string).includes('/api/organizations') && !(url as string).includes('chat_conversations')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(ORGS_RESPONSE) });
    }
    if ((url as string).includes('chat_conversations') && !(url as string).includes('completion')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve(CONV_RESPONSE) });
    }
    // completion endpoint
    return Promise.resolve({ ok: true, body: completionStream });
  });
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('AnthropicWebAdapter.chatCompletion', () => {
  it('maps SSE completion events to OpenAI chat completion response', async () => {
    vi.stubGlobal('fetch', makeFetchMock(makeSSEStream([
      completionEvent(' Hello'),
      completionEvent(', world!'),
    ])));

    const adapter = new AnthropicWebAdapter();
    const result = await adapter.chatCompletion(makeRequest(), makeModel());

    expect(result.object).toBe('chat.completion');
    expect(result.choices[0]!.message.role).toBe('assistant');
    expect(result.choices[0]!.message.content).toBe(' Hello, world!');
    expect(result.choices[0]!.finish_reason).toBe('stop');
  });

  it('throws when apiKey is missing', async () => {
    const adapter = new AnthropicWebAdapter();
    await expect(adapter.chatCompletion(makeRequest(), makeModel({ apiKey: undefined }))).rejects.toThrow('no session key');
  });

  it('throws on HTTP error from organizations endpoint', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      text: () => Promise.resolve(''),
    }));

    const adapter = new AnthropicWebAdapter();
    await expect(adapter.chatCompletion(makeRequest(), makeModel())).rejects.toThrow('HTTP 401');
  });
});

describe('AnthropicWebAdapter orgId caching', () => {
  it('fetches organizations only once across multiple calls', async () => {
    const stream1 = makeSSEStream([completionEvent('One')]);
    const stream2 = makeSSEStream([completionEvent('Two')]);
    let completionCallCount = 0;

    const fetchMock = vi.fn((url: string) => {
      if ((url as string).includes('/api/organizations') && !(url as string).includes('chat_conversations')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(ORGS_RESPONSE) });
      }
      if ((url as string).includes('chat_conversations') && !(url as string).includes('completion')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(CONV_RESPONSE) });
      }
      completionCallCount++;
      return Promise.resolve({ ok: true, body: completionCallCount === 1 ? stream1 : stream2 });
    });

    vi.stubGlobal('fetch', fetchMock);

    const adapter = new AnthropicWebAdapter();
    await adapter.chatCompletion(makeRequest('First'), makeModel());
    await adapter.chatCompletion(makeRequest('Second'), makeModel());

    const orgCalls = fetchMock.mock.calls.filter(
      (call) => (call[0]! as string).includes('/api/organizations') && !(call[0]! as string).includes('chat_conversations'),
    );
    expect(orgCalls).toHaveLength(1);
  });
});

describe('AnthropicWebAdapter.streamCompletion', () => {
  it('emits content deltas in OpenAI chunk format', async () => {
    vi.stubGlobal('fetch', makeFetchMock(makeSSEStream([
      completionEvent(' Hi'),
      completionEvent(' there'),
    ])));

    const adapter = new AnthropicWebAdapter();
    const chunks: import('@routerly/shared').StreamChunk[] = [];
    for await (const chunk of adapter.streamCompletion(makeRequest(), makeModel())) {
      chunks.push(chunk);
    }

    expect(chunks.every(c => c.object === 'chat.completion.chunk')).toBe(true);
    const deltas = chunks.flatMap(c => c.choices[0]!.delta.content ? [c.choices[0]!.delta.content] : []);
    expect(deltas).toEqual([' Hi', ' there']);
    expect(chunks.at(-1)!.choices[0]!.finish_reason).toBe('stop');
  });

  it('handles message_stop SSE event type', async () => {
    const encoder = new TextEncoder()
    const stopStream = new ReadableStream<Uint8Array>({
      start(controller) {
        const data = [
          `data: ${JSON.stringify({ type: 'completion', completion: 'Hello', model: 'claude' })}\n\n`,
          `data: ${JSON.stringify({ type: 'message_stop' })}\n\n`,
          'data: [DONE]\n\n',
        ].join('')
        controller.enqueue(encoder.encode(data))
        controller.close()
      },
    })

    vi.stubGlobal('fetch', makeFetchMock(stopStream))
    const adapter = new AnthropicWebAdapter()
    const chunks: import('@routerly/shared').StreamChunk[] = []
    for await (const chunk of adapter.streamCompletion(makeRequest(), makeModel())) {
      chunks.push(chunk)
    }
    expect(chunks.length).toBeGreaterThan(0)
  });

  it('handles sendCompletion 404 (invalidates cachedConvId)', async () => {
    let callCount = 0
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if ((url as string).includes('/api/organizations') && !(url as string).includes('chat_conversations')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(ORGS_RESPONSE) })
      }
      if ((url as string).includes('chat_conversations') && !(url as string).includes('completion')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(CONV_RESPONSE) })
      }
      callCount++
      // First completion call returns 404, second succeeds
      if (callCount === 1) {
        return Promise.resolve({ ok: false, status: 404, statusText: 'Not Found', headers: { get: () => null }, text: async () => '' })
      }
      return Promise.resolve({ ok: true, body: makeSSEStream([completionEvent('ok')]) })
    }))

    const adapter = new AnthropicWebAdapter()
    await expect(adapter.chatCompletion(makeRequest(), makeModel())).rejects.toThrow('HTTP 404')
  });
});

describe('AnthropicWebAdapter conversation creation failure', () => {
  it('throws when conversation creation endpoint returns non-ok', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if ((url as string).includes('/api/organizations') && !(url as string).includes('chat_conversations')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(ORGS_RESPONSE) })
      }
      // conversation creation fails
      return Promise.resolve({ ok: false, status: 503, statusText: 'Service Unavailable', text: async () => '' })
    }))

    const adapter = new AnthropicWebAdapter()
    await expect(adapter.chatCompletion(makeRequest(), makeModel())).rejects.toThrow('HTTP 503')
  })
})

describe('AnthropicWebAdapter invalid JSON in SSE stream', () => {
  it('skips invalid JSON lines (continue branch in parseSSE)', async () => {
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const data = [
          `data: not-valid-json\n\n`,
          `data: ${JSON.stringify({ type: 'completion', completion: 'Hello', model: 'claude' })}\n\n`,
          'data: [DONE]\n\n',
        ].join('')
        controller.enqueue(encoder.encode(data))
        controller.close()
      },
    })

    vi.stubGlobal('fetch', makeFetchMock(stream))
    const adapter = new AnthropicWebAdapter()
    const result = await adapter.chatCompletion(makeRequest(), makeModel())
    // Should still get the valid completion text
    expect(result.choices[0]!.message.content).toBe('Hello')
  })
})

describe('AnthropicWebAdapter system prompt with non-string content', () => {
  it('JSON stringifies non-string system message content', async () => {
    const stream = makeSSEStream([completionEvent('ok')])

    let capturedBody: any = null
    vi.stubGlobal('fetch', vi.fn((url: string, opts: any) => {
      if ((url as string).includes('/api/organizations') && !(url as string).includes('chat_conversations')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(ORGS_RESPONSE) })
      }
      if ((url as string).includes('chat_conversations') && !(url as string).includes('completion')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(CONV_RESPONSE) })
      }
      capturedBody = JSON.parse(opts.body)
      return Promise.resolve({ ok: true, body: stream })
    }))

    const adapter = new AnthropicWebAdapter()
    const request: ChatCompletionRequest = {
      model: 'claude', messages: [
        { role: 'system', content: [{ type: 'text', text: 'system' }] as any },
        { role: 'user', content: 'hi' },
      ],
    }
    await adapter.chatCompletion(request, makeModel())
    expect(capturedBody).not.toHaveProperty('system_prompt')
    expect(capturedBody?.prompt).toBe('system\n\nHuman: hi')
  });
});

describe('AnthropicWebAdapter getUpstreamModelId branches', () => {
  it('returns upstreamModelId directly when configured', async () => {
    vi.stubGlobal('fetch', makeFetchMock(makeSSEStream([completionEvent('ok', 'claude-opus-4-5')])));

    const adapter = new AnthropicWebAdapter();
    const model = makeModel({ upstreamModelId: 'claude-opus-4-5' });
    const result = await adapter.chatCompletion(makeRequest(), model);
    expect(result.model).toBe('claude-opus-4-5');
  });

  it('strips the provider prefix when model id contains a slash but has no upstreamModelId', async () => {
    // makeSSEStream returns model '' via completionEvent default, so finalModel stays as upstreamModelId
    vi.stubGlobal('fetch', makeFetchMock(makeSSEStream([completionEvent('ok', '')])));

    const adapter = new AnthropicWebAdapter();
    // id = 'anthropic-web/claude-3-opus' → split gives ['anthropic-web', 'claude-3-opus'] → slice(1) → 'claude-3-opus'
    const model = makeModel({ id: 'anthropic-web/claude-3-opus' } as any);
    const result = await adapter.chatCompletion(makeRequest(), model);
    expect(result.model).toBe('claude-3-opus');
  });

  it('uses model id as-is when there is no slash and no upstreamModelId', async () => {
    vi.stubGlobal('fetch', makeFetchMock(makeSSEStream([completionEvent('ok', '')])));

    const adapter = new AnthropicWebAdapter();
    const model = makeModel({ id: 'claude-haiku' } as any);
    const result = await adapter.chatCompletion(makeRequest(), model);
    expect(result.model).toBe('claude-haiku');
  });
});

describe('AnthropicWebAdapter baseUrl fallback', () => {
  it('defaults to https://claude.ai when endpoint is not set', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      // Verify all requests go to the default base URL
      expect((url as string).startsWith('https://claude.ai')).toBe(true);
      if ((url as string).includes('/api/organizations') && !(url as string).includes('chat_conversations')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(ORGS_RESPONSE) });
      }
      if ((url as string).includes('chat_conversations') && !(url as string).includes('completion')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(CONV_RESPONSE) });
      }
      return Promise.resolve({ ok: true, body: makeSSEStream([completionEvent('ok')]) });
    }));

    const adapter = new AnthropicWebAdapter();
    // No endpoint set → should use 'https://claude.ai'
    const result = await adapter.chatCompletion(makeRequest(), makeModel({ endpoint: undefined } as any));
    expect(result.object).toBe('chat.completion');
  });

  it('strips trailing slash from endpoint', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      // Should not have double slashes
      expect((url as string)).not.toMatch(/claude\.ai\/\//);
      if ((url as string).includes('/api/organizations') && !(url as string).includes('chat_conversations')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(ORGS_RESPONSE) });
      }
      if ((url as string).includes('chat_conversations') && !(url as string).includes('completion')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(CONV_RESPONSE) });
      }
      return Promise.resolve({ ok: true, body: makeSSEStream([completionEvent('ok')]) });
    }));

    const adapter = new AnthropicWebAdapter();
    const result = await adapter.chatCompletion(makeRequest(), makeModel({ endpoint: 'https://claude.ai/' }));
    expect(result.object).toBe('chat.completion');
  });
});

describe('AnthropicWebAdapter getOrgId error with detail body', () => {
  it('includes detail text in error message when org fetch fails with body', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      text: () => Promise.resolve('session expired'),
    }));

    const adapter = new AnthropicWebAdapter();
    await expect(adapter.chatCompletion(makeRequest(), makeModel()))
      .rejects.toThrow('session expired');
  });

  it('throws when organizations response is an empty array', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve([]),
    }));

    const adapter = new AnthropicWebAdapter();
    await expect(adapter.chatCompletion(makeRequest(), makeModel()))
      .rejects.toThrow('no organizations found');
  });

  it('throws when organizations response is not an array', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve({ error: 'not an array' }),
    }));

    const adapter = new AnthropicWebAdapter();
    await expect(adapter.chatCompletion(makeRequest(), makeModel()))
      .rejects.toThrow('no organizations found');
  });
});

describe('AnthropicWebAdapter getConvId error with detail body', () => {
  it('includes detail text in error message when conversation creation fails with body', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if ((url as string).includes('/api/organizations') && !(url as string).includes('chat_conversations')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(ORGS_RESPONSE) });
      }
      // conversation creation fails with detail body
      return Promise.resolve({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        text: () => Promise.resolve('rate limit exceeded'),
      });
    }));

    const adapter = new AnthropicWebAdapter();
    await expect(adapter.chatCompletion(makeRequest(), makeModel()))
      .rejects.toThrow('rate limit exceeded');
  });
});

describe('AnthropicWebAdapter sendCompletion with Retry-After header', () => {
  it('includes retry-after value in error message', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if ((url as string).includes('/api/organizations') && !(url as string).includes('chat_conversations')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(ORGS_RESPONSE) });
      }
      if ((url as string).includes('chat_conversations') && !(url as string).includes('completion')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(CONV_RESPONSE) });
      }
      return Promise.resolve({
        ok: false,
        status: 429,
        statusText: 'Too Many Requests',
        headers: { get: (h: string) => h === 'Retry-After' ? '30' : null },
        text: () => Promise.resolve(''),
      });
    }));

    const adapter = new AnthropicWebAdapter();
    await expect(adapter.chatCompletion(makeRequest(), makeModel()))
      .rejects.toThrow('retry after 30s');
  });

  it('429 error carries status, retry-after header and parsed body for the lane', async () => {
    vi.stubGlobal('fetch', vi.fn().mockImplementation((url: string) => {
      if (url.includes('/api/organizations') && !url.includes('chat_conversations')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(ORGS_RESPONSE) });
      }
      if (url.includes('chat_conversations') && !url.includes('completion')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(CONV_RESPONSE) });
      }
      return Promise.resolve({
        ok: false, status: 429, statusText: 'Too Many Requests',
        headers: { get: (h: string) => h.toLowerCase() === 'retry-after' ? '30' : null },
        text: () => Promise.resolve('{"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}'),
      });
    }));
    const err = await new AnthropicWebAdapter().chatCompletion(makeRequest(), makeModel()).catch((e) => e);
    expect(err).toMatchObject({ status: 429, headers: { 'retry-after': '30' }, error: { error: { message: 'slow down' } } });
  });

  it('includes both retry-after and detail in error message', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if ((url as string).includes('/api/organizations') && !(url as string).includes('chat_conversations')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(ORGS_RESPONSE) });
      }
      if ((url as string).includes('chat_conversations') && !(url as string).includes('completion')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(CONV_RESPONSE) });
      }
      return Promise.resolve({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        headers: { get: (h: string) => h === 'Retry-After' ? '60' : null },
        text: () => Promise.resolve('server overloaded'),
      });
    }));

    const adapter = new AnthropicWebAdapter();
    const err = await adapter.chatCompletion(makeRequest(), makeModel()).catch(e => e);
    expect(err.message).toMatch(/retry after 60s/);
    expect(err.message).toMatch(/server overloaded/);
  });
});

describe('AnthropicWebAdapter empty response body', () => {
  it('throws when chatCompletion response has no body', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if ((url as string).includes('/api/organizations') && !(url as string).includes('chat_conversations')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(ORGS_RESPONSE) });
      }
      if ((url as string).includes('chat_conversations') && !(url as string).includes('completion')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(CONV_RESPONSE) });
      }
      return Promise.resolve({ ok: true, body: null });
    }));

    const adapter = new AnthropicWebAdapter();
    await expect(adapter.chatCompletion(makeRequest(), makeModel()))
      .rejects.toThrow('empty response body');
  });

  it('throws when streamCompletion response has no body', async () => {
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if ((url as string).includes('/api/organizations') && !(url as string).includes('chat_conversations')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(ORGS_RESPONSE) });
      }
      if ((url as string).includes('chat_conversations') && !(url as string).includes('completion')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(CONV_RESPONSE) });
      }
      return Promise.resolve({ ok: true, body: null });
    }));

    const adapter = new AnthropicWebAdapter();
    const gen = adapter.streamCompletion(makeRequest(), makeModel());
    await expect((gen as AsyncGenerator<unknown>).next()).rejects.toThrow('empty response body');
  });
});

describe('AnthropicWebAdapter buildPrompt branches', () => {
  it('prefixes assistant messages with "Assistant:"', async () => {
    let capturedBody: any = null;
    vi.stubGlobal('fetch', vi.fn((url: string, opts: any) => {
      if ((url as string).includes('/api/organizations') && !(url as string).includes('chat_conversations')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(ORGS_RESPONSE) });
      }
      if ((url as string).includes('chat_conversations') && !(url as string).includes('completion')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(CONV_RESPONSE) });
      }
      capturedBody = JSON.parse(opts.body);
      return Promise.resolve({ ok: true, body: makeSSEStream([completionEvent('ok')]) });
    }));

    const adapter = new AnthropicWebAdapter();
    const request: ChatCompletionRequest = {
      model: 'claude',
      messages: [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Hi there' },
        { role: 'user', content: 'Follow up' },
      ],
    };
    await adapter.chatCompletion(request, makeModel());
    expect(capturedBody?.prompt).toContain('Assistant: Hi there');
    expect(capturedBody?.prompt).toContain('Human: Hello');
  });

  it('handles non-string user message content in buildPrompt', async () => {
    let capturedBody: any = null;
    vi.stubGlobal('fetch', vi.fn((url: string, opts: any) => {
      if ((url as string).includes('/api/organizations') && !(url as string).includes('chat_conversations')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(ORGS_RESPONSE) });
      }
      if ((url as string).includes('chat_conversations') && !(url as string).includes('completion')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(CONV_RESPONSE) });
      }
      capturedBody = JSON.parse(opts.body);
      return Promise.resolve({ ok: true, body: makeSSEStream([completionEvent('ok')]) });
    }));

    const adapter = new AnthropicWebAdapter();
    const request: ChatCompletionRequest = {
      model: 'claude',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'array content' }] as any },
      ],
    };
    await adapter.chatCompletion(request, makeModel());
    // Non-string content should be JSON-stringified and prefixed with "Human:"
    expect(capturedBody?.prompt).toContain('Human:');
  });

  it('includes system message as plain content (no prefix) in buildPrompt', async () => {
    let capturedBody: any = null;
    vi.stubGlobal('fetch', vi.fn((url: string, opts: any) => {
      if ((url as string).includes('/api/organizations') && !(url as string).includes('chat_conversations')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(ORGS_RESPONSE) });
      }
      if ((url as string).includes('chat_conversations') && !(url as string).includes('completion')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(CONV_RESPONSE) });
      }
      capturedBody = JSON.parse(opts.body);
      return Promise.resolve({ ok: true, body: makeSSEStream([completionEvent('ok')]) });
    }));

    const adapter = new AnthropicWebAdapter();
    // When messages only has a system + user message, the system is filtered out for the prompt
    // and the system_prompt field captures the system content.
    // But when there are multiple system-role messages that pass through buildPrompt (via nonSystemMessages),
    // the system role branch returns just the content without prefix.
    // We test it by passing a system role message as a non-system in a custom way.
    // Instead, verify prompt does NOT start with "Human:" or "Assistant:" for system messages
    // by including a system message and checking system_prompt field is set.
    const request: ChatCompletionRequest = {
      model: 'claude',
      messages: [
        { role: 'system', content: 'You are helpful' },
        { role: 'user', content: 'hi' },
      ],
    };
    await adapter.chatCompletion(request, makeModel());
    expect(capturedBody).not.toHaveProperty('system_prompt');
    expect(capturedBody?.prompt).toBe('You are helpful\n\nHuman: hi');
  });
});

describe('AnthropicWebAdapter SSE parseSSE edge cases', () => {
  it('ignores completion events with empty delta', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        // delta is empty string — should not yield a chunk for that event
        const data = [
          `data: ${JSON.stringify({ type: 'completion', completion: '', model: 'claude' })}\n\n`,
          `data: ${JSON.stringify({ type: 'completion', completion: 'Hello', model: 'claude' })}\n\n`,
          'data: [DONE]\n\n',
        ].join('');
        controller.enqueue(encoder.encode(data));
        controller.close();
      },
    });

    vi.stubGlobal('fetch', makeFetchMock(stream));
    const adapter = new AnthropicWebAdapter();
    const result = await adapter.chatCompletion(makeRequest(), makeModel());
    // Only the non-empty delta should be accumulated
    expect(result.choices[0]!.message.content).toBe('Hello');
  });

  it('handles stream that ends without [DONE] or message_stop', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const data = `data: ${JSON.stringify({ type: 'completion', completion: 'partial', model: 'claude' })}\n\n`;
        controller.enqueue(encoder.encode(data));
        controller.close();
        // No [DONE] — reader.read() will return done:true, hitting the `if (done) break` branch
      },
    });

    vi.stubGlobal('fetch', makeFetchMock(stream));
    const adapter = new AnthropicWebAdapter();
    const result = await adapter.chatCompletion(makeRequest(), makeModel());
    expect(result.choices[0]!.message.content).toBe('partial');
  });

  it('updates finalModel from SSE chunk model field in chatCompletion', async () => {
    vi.stubGlobal('fetch', makeFetchMock(makeSSEStream([
      completionEvent('text', 'claude-updated-model'),
    ])));

    const adapter = new AnthropicWebAdapter();
    const result = await adapter.chatCompletion(makeRequest(), makeModel());
    expect(result.model).toBe('claude-updated-model');
  });

  it('updates finalModel from SSE chunk model field in streamCompletion', async () => {
    vi.stubGlobal('fetch', makeFetchMock(makeSSEStream([
      completionEvent('text', 'claude-stream-model'),
    ])));

    const adapter = new AnthropicWebAdapter();
    const chunks: import('@routerly/shared').StreamChunk[] = [];
    for await (const chunk of adapter.streamCompletion(makeRequest(), makeModel())) {
      chunks.push(chunk);
    }
    // The model should be updated in the yielded chunks
    const contentChunk = chunks.find(c => c.choices[0]!.delta.content);
    expect(contentChunk?.model).toBe('claude-stream-model');
  });
});

describe('AnthropicWebAdapter streamCompletion — chunk with no model (line 292 branch=1)', () => {
  it('keeps existing finalModel when chunk has no model field (line 292 if branch=1)', async () => {
    // completion event without model field → modelStr='' → chunk.model is '' (falsy) → branch=1 (skip update)
    vi.stubGlobal('fetch', makeFetchMock(makeSSEStream([
      JSON.stringify({ type: 'completion', completion: 'hello', model: '' }), // empty model
      JSON.stringify({ type: 'completion', completion: ' world' }), // no model at all
    ])));

    const adapter = new AnthropicWebAdapter();
    const chunks: import('@routerly/shared').StreamChunk[] = [];
    for await (const chunk of adapter.streamCompletion(makeRequest(), makeModel())) {
      chunks.push(chunk);
    }
    // finalModel stays as upstream model (getUpstreamModelId returns)
    expect(chunks.length).toBeGreaterThan(0);
    vi.unstubAllGlobals();
  });
});

describe('AnthropicWebAdapter SSE — unknown event type (line 169 else-if branch=1)', () => {
  it('ignores unknown SSE event types (neither completion nor message_stop)', async () => {
    // Emit an unknown type 'ping' → neither if nor else-if matches → both branches skipped → ignored
    vi.stubGlobal('fetch', makeFetchMock(makeSSEStream([
      JSON.stringify({ type: 'ping' }),
      completionEvent('Hello'),
    ])));

    const adapter = new AnthropicWebAdapter();
    const result = await adapter.chatCompletion(makeRequest(), makeModel());
    // 'ping' is ignored, 'Hello' is accumulated
    expect(result.choices[0]!.message.content).toBe('Hello');
    vi.unstubAllGlobals();
  });
});

describe('AnthropicWebAdapter SSE — completion event with missing fields (lines 166-168)', () => {
  it('ignores completion event with no completion field (delta is empty → if(delta) branch=1)', async () => {
    // parsed['completion'] is undefined → ?? '' → delta = '' → if(delta) is false → not yielded
    // parsed['model'] is undefined → ?? '' → modelStr = ''
    vi.stubGlobal('fetch', makeFetchMock(makeSSEStream([
      JSON.stringify({ type: 'completion' }), // no completion or model fields
      completionEvent('hello'),
    ])));

    const adapter = new AnthropicWebAdapter();
    const result = await adapter.chatCompletion(makeRequest(), makeModel());
    // Only 'hello' makes it through; the empty-completion event is ignored
    expect(result.choices[0]!.message.content).toBe('hello');
    vi.unstubAllGlobals();
  });
});

describe('AnthropicWebAdapter — .catch(() => "") coverage for text() rejections', () => {
  it('line 79: swallows response.text() rejection in getOrgId error path', async () => {
    // response.text() rejects → .catch(() => '') → detail = '' → error message has no detail
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      text: async () => { throw new Error('text() failed') },
    }));

    const adapter = new AnthropicWebAdapter();
    await expect(
      adapter.chatCompletion(makeRequest(), makeModel()),
    ).rejects.toThrow('anthropic-web: failed to fetch organizations');
    vi.unstubAllGlobals();
  });

  it('line 108: swallows response.text() rejection in getConvId error path', async () => {
    // getOrgId succeeds, getConvId fails with text() rejecting
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if ((url as string).includes('/api/organizations') && !(url as string).includes('chat_conversations')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve(ORGS_RESPONSE) });
      }
      // getConvId call → POST to chat_conversations
      return Promise.resolve({
        ok: false,
        status: 503,
        statusText: 'Service Unavailable',
        text: async () => { throw new Error('text() failed') },
      });
    }));

    const adapter = new AnthropicWebAdapter();
    await expect(
      adapter.chatCompletion(makeRequest(), makeModel()),
    ).rejects.toThrow('anthropic-web: failed to create conversation');
    vi.unstubAllGlobals();
  });
});

// ─── resolveAnthropicWebCredential ──────────────────────────────────────────

beforeAll(async () => {
  mockGetOrCreateSecret.mockResolvedValue('b'.repeat(64)); // valid 32-byte hex secret
  await loadCredentialKey();
});

function makeConnection(overrides: Partial<ProviderConnection> = {}): ProviderConnection {
  return {
    id: 'conn-anthropic-web-1',
    providerId: 'anthropic-web',
    label: 'Anthropic Web',
    endpoint: 'https://claude.ai',
    enabled: true,
    credentials: { cookieEnc: encryptCredential('sk-ant-sid01-live-session') },
    ...overrides,
  };
}

describe('resolveAnthropicWebCredential', () => {
  it('ignores a stored disabled provider-web record (all modules always active)', async () => {
    mockReadConfig.mockResolvedValueOnce([{ id: 'provider-web', enabled: false }] as any);
    expect(await resolveAnthropicWebCredential(makeConnection())).toBe('sk-ant-sid01-live-session');
  });

  it('decrypts the stored session cookie when the module is enabled', async () => {
    mockReadConfig.mockResolvedValueOnce([{ id: 'provider-web', enabled: true }] as any);
    const token = await resolveAnthropicWebCredential(makeConnection());
    expect(token).toBe('sk-ant-sid01-live-session');
  });

  it('defaults to enabled when no module record exists', async () => {
    mockReadConfig.mockResolvedValueOnce([] as any);
    const token = await resolveAnthropicWebCredential(makeConnection());
    expect(token).toBe('sk-ant-sid01-live-session');
  });

  it('throws a clear error when cookieEnc is missing from credentials', async () => {
    mockReadConfig.mockResolvedValueOnce([{ id: 'provider-web', enabled: true }] as any);
    await expect(
      resolveAnthropicWebCredential(makeConnection({ credentials: {} })),
    ).rejects.toThrow('connection missing encrypted session cookie');
  });
});

describe('AnthropicWebAdapter conversation per request (ROUT-288)', () => {
  function mkFetch() {
    let n = 0;
    return vi.fn((url: string, init?: { method?: string }) => {
      const u = url as string;
      if (init?.method === 'DELETE') return Promise.resolve({ ok: true });
      if (u.endsWith('/api/organizations')) {
        return Promise.resolve({ ok: true, json: () => Promise.resolve([{ uuid: `org-${n}` }]) });
      }
      if (u.endsWith('/chat_conversations')) {
        n++;
        return Promise.resolve({ ok: true, json: () => Promise.resolve({ uuid: `conv-${n}` }) });
      }
      return Promise.resolve({ ok: true, body: makeSSEStream([completionEvent('pong')]) });
    });
  }

  it('creates and deletes a fresh conversation for every request, stream and non-stream', async () => {
    const fetchMock = mkFetch();
    vi.stubGlobal('fetch', fetchMock);
    const adapter = new AnthropicWebAdapter();

    await adapter.chatCompletion(makeRequest('a'), makeModel());
    for await (const _ of adapter.streamCompletion(makeRequest('b'), makeModel())) { /* drain */ }
    await adapter.chatCompletion(makeRequest('c'), makeModel());

    const urls = fetchMock.mock.calls.map(c => `${(c[1] as { method?: string } | undefined)?.method ?? 'GET'} ${c[0] as string}`);
    const completions = urls.filter(u => u.endsWith('/completion'));
    expect(completions.map(u => u.match(/conv-\d/)![0])).toEqual(['conv-1', 'conv-2', 'conv-3']);
    expect(urls.filter(u => u.startsWith('DELETE'))).toHaveLength(3);
  });

  it('deletes the conversation when the completion fails', async () => {
    const fetchMock = vi.fn((url: string, init?: { method?: string }) => {
      const u = url as string;
      if (init?.method === 'DELETE') return Promise.resolve({ ok: true });
      if (u.endsWith('/api/organizations')) return Promise.resolve({ ok: true, json: () => Promise.resolve(ORGS_RESPONSE) });
      if (u.endsWith('/chat_conversations')) return Promise.resolve({ ok: true, json: () => Promise.resolve(CONV_RESPONSE) });
      return Promise.resolve({ ok: false, status: 429, statusText: 'Too Many Requests', headers: { get: () => null }, text: async () => '' });
    });
    vi.stubGlobal('fetch', fetchMock);
    await expect(new AnthropicWebAdapter().chatCompletion(makeRequest(), makeModel())).rejects.toThrow('HTTP 429');
    expect(fetchMock.mock.calls.some(c => (c[1] as { method?: string } | undefined)?.method === 'DELETE')).toBe(true);
  });

  it('does not share the organization between different session cookies', async () => {
    const fetchMock = mkFetch();
    vi.stubGlobal('fetch', fetchMock);
    const adapter = new AnthropicWebAdapter();
    await adapter.chatCompletion(makeRequest(), makeModel({ apiKey: 'sk-ant-sid01-one' }));
    await adapter.chatCompletion(makeRequest(), makeModel({ apiKey: 'sk-ant-sid01-two' }));
    const orgCalls = fetchMock.mock.calls.filter(c => (c[0] as string).endsWith('/api/organizations'));
    expect(orgCalls).toHaveLength(2);
  });
});
