import { describe, it, expect, vi, afterEach } from 'vitest';
import { generateKeyPairSync } from 'node:crypto';
import type { ModelConfig } from '@routerly/shared';

// ── Mock OpenAI SDK ───────────────────────────────────────────────────────────

const mockCreate = vi.fn();
const mockConstructorArgs: Record<string, unknown>[] = [];

vi.mock('openai', () => {
  function MockOpenAI(opts: Record<string, unknown>) {
    mockConstructorArgs.push(opts);
    return { chat: { completions: { create: mockCreate } } };
  }
  MockOpenAI.prototype = {};
  return { default: MockOpenAI };
});

afterEach(() => {
  vi.clearAllMocks();
  mockConstructorArgs.length = 0;
});

// ── Fixtures ──────────────────────────────────────────────────────────────────

const baseModel: ModelConfig = {
  id: 'vertex/gemini-1.5-pro',
  name: 'Vertex Gemini',
  provider: 'vertex',
  endpoint: '',
  cost: { inputPerMillion: 0.35, outputPerMillion: 1.05 },
  apiKey: 'fake-access-token',
  vertexProjectId: 'my-project',
  vertexLocation: 'us-central1',
};

const chatResponse = {
  id: 'chatcmpl-vertex',
  object: 'chat.completion',
  created: 1234567890,
  model: 'gemini-1.5-pro',
  choices: [{ index: 0, message: { role: 'assistant', content: 'Hello from Vertex' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
};

// RSA key for service account tests — generated once, reused across all SA tests.
// Different client_email values per test prevent tokenCache collisions.
const { privateKey: TEST_RSA_KEY } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function makeSAKey(email: string): string {
  return JSON.stringify({ client_email: email, private_key: TEST_RSA_KEY });
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('VertexAdapter — base URL construction', () => {
  it('builds correct Vertex AI OpenAI-compatible base URL', async () => {
    mockCreate.mockResolvedValueOnce(chatResponse);
    const { VertexAdapter } = await import('./vertex.js');
    await new VertexAdapter().chatCompletion(
      { messages: [{ role: 'user' as const, content: 'Hello' }] } as any,
      baseModel,
    );

    const { baseURL } = mockConstructorArgs[0]!;
    expect(baseURL).toBe(
      'https://us-central1-aiplatform.googleapis.com/v1beta1/projects/my-project/locations/us-central1/endpoints/openapi',
    );
  });

  it('uses custom vertexLocation in URL', async () => {
    mockCreate.mockResolvedValueOnce(chatResponse);
    const { VertexAdapter } = await import('./vertex.js');
    await new VertexAdapter().chatCompletion(
      { messages: [{ role: 'user' as const, content: 'Hello' }] } as any,
      { ...baseModel, vertexLocation: 'europe-west4' },
    );

    const { baseURL } = mockConstructorArgs[0]!;
    expect(baseURL as string).toContain('europe-west4-aiplatform.googleapis.com');
    expect(baseURL as string).toContain('/locations/europe-west4/');
  });

  it('defaults to us-central1 when vertexLocation is not set', async () => {
    mockCreate.mockResolvedValueOnce(chatResponse);
    const { VertexAdapter } = await import('./vertex.js');
    const { vertexLocation: _, ...noLocation } = baseModel as any;
    await new VertexAdapter().chatCompletion(
      { messages: [{ role: 'user' as const, content: 'Hello' }] } as any,
      noLocation,
    );

    expect(mockConstructorArgs[0]!.baseURL as string).toContain('us-central1-aiplatform.googleapis.com');
  });
});

describe('VertexAdapter — authentication', () => {
  it('uses apiKey directly when no service account key is set', async () => {
    mockCreate.mockResolvedValueOnce(chatResponse);
    const { VertexAdapter } = await import('./vertex.js');
    await new VertexAdapter().chatCompletion(
      { messages: [{ role: 'user' as const, content: 'Hello' }] } as any,
      baseModel,
    );

    const args = mockConstructorArgs[0]!;
    expect(args.apiKey).toBe('fake-access-token');
    expect((args.defaultHeaders as Record<string, string>)['Authorization']).toBe('Bearer fake-access-token');
  });

  it('exchanges service account JWT for access token', async () => {
    const saKey = makeSAKey('exchange@test.iam.gserviceaccount.com');
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: 'exchanged-token-xyz' }),
    }) as any;
    mockCreate.mockResolvedValueOnce(chatResponse);

    const { VertexAdapter } = await import('./vertex.js');
    await new VertexAdapter().chatCompletion(
      { messages: [{ role: 'user' as const, content: 'Hello' }] } as any,
      { ...baseModel, vertexServiceAccountKey: saKey },
    );

    expect(global.fetch).toHaveBeenCalledWith(
      'https://oauth2.googleapis.com/token',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(mockConstructorArgs[0]!.apiKey).toBe('exchanged-token-xyz');
    expect((mockConstructorArgs[0]!.defaultHeaders as Record<string, string>)['Authorization']).toBe('Bearer exchanged-token-xyz');
  });

  it('caches access token — fetch called only once across two requests', async () => {
    const saKey = makeSAKey('cached@test.iam.gserviceaccount.com');
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ access_token: 'cached-token-abc' }),
    }) as any;
    mockCreate.mockResolvedValue(chatResponse);

    const { VertexAdapter } = await import('./vertex.js');
    const adapter = new VertexAdapter();
    const model = { ...baseModel, vertexServiceAccountKey: saKey };
    await adapter.chatCompletion({ messages: [{ role: 'user' as const, content: 'First' }] } as any, model);
    await adapter.chatCompletion({ messages: [{ role: 'user' as const, content: 'Second' }] } as any, model);

    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('throws on token exchange failure', async () => {
    const saKey = makeSAKey('fail@test.iam.gserviceaccount.com');
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 401,
      headers: new Headers(),
      text: async () => '{"error":"invalid_grant","error_description":"Invalid grant: account not found"}',
    }) as any;

    const { VertexAdapter } = await import('./vertex.js');
    const err = await new VertexAdapter().chatCompletion(
      { messages: [{ role: 'user' as const, content: 'Hello' }] } as any,
      { ...baseModel, vertexServiceAccountKey: saKey },
    ).then(() => undefined, (e: unknown) => e as { status: number; error: unknown });
    if (!err) throw new Error('expected token exchange failure');
    expect(err).toMatchObject({ status: 401, error: { error: 'invalid_grant' } });
    // The Google text reaches the client instead of the "no error body" fallback.
    const { upstreamErrorBody } = await import('../../lib/protocol-errors.js');
    expect(upstreamErrorBody('openai', err.status, err.error)).toMatchObject({ error: { message: 'Invalid grant: account not found', code: 'invalid_grant' } });
    expect(upstreamErrorBody('anthropic', err.status, err.error)).toMatchObject({ error: { message: 'Invalid grant: account not found' } });
  });
});

describe('VertexAdapter — chatCompletion', () => {
  it('strips provider prefix from model ID', async () => {
    let capturedModel = '';
    mockCreate.mockImplementationOnce(async (opts: { model: string }) => {
      capturedModel = opts.model;
      return chatResponse;
    });
    const { VertexAdapter } = await import('./vertex.js');
    await new VertexAdapter().chatCompletion(
      { messages: [{ role: 'user' as const, content: 'Hi' }] } as any,
      baseModel,
    );
    expect(capturedModel).toBe('gemini-1.5-pro');
  });

  it('handles model ID without prefix', async () => {
    let capturedModel = '';
    mockCreate.mockImplementationOnce(async (opts: { model: string }) => {
      capturedModel = opts.model;
      return chatResponse;
    });
    const { VertexAdapter } = await import('./vertex.js');
    await new VertexAdapter().chatCompletion(
      { messages: [{ role: 'user' as const, content: 'Hi' }] } as any,
      { ...baseModel, id: 'gemini-2.0-flash' },
    );
    expect(capturedModel).toBe('gemini-2.0-flash');
  });

  it('forces stream: false regardless of request value', async () => {
    let capturedStream: unknown;
    mockCreate.mockImplementationOnce(async (opts: { stream: unknown }) => {
      capturedStream = opts.stream;
      return chatResponse;
    });
    const { VertexAdapter } = await import('./vertex.js');
    await new VertexAdapter().chatCompletion(
      { messages: [{ role: 'user' as const, content: 'Hi' }], stream: true } as any,
      baseModel,
    );
    expect(capturedStream).toBe(false);
  });

  it('returns full chat completion response', async () => {
    mockCreate.mockResolvedValueOnce(chatResponse);
    const { VertexAdapter } = await import('./vertex.js');
    const resp = await new VertexAdapter().chatCompletion(
      { messages: [{ role: 'user' as const, content: 'Hello' }] } as any,
      baseModel,
    );
    expect(resp.choices[0]!.message.content).toBe('Hello from Vertex');
    expect(resp.object).toBe('chat.completion');
    expect(resp.usage?.prompt_tokens).toBe(10);
  });
});

describe('VertexAdapter — streamCompletion', () => {
  it('yields chunks from the provider', async () => {
    const chunks = [
      { id: 'c1', choices: [{ delta: { content: 'Hel' } }] },
      { id: 'c2', choices: [{ delta: { content: 'lo' } }] },
    ];
    async function* fakeStream() { yield* chunks; }
    mockCreate.mockResolvedValueOnce(fakeStream());

    const { VertexAdapter } = await import('./vertex.js');
    const result: unknown[] = [];
    for await (const chunk of new VertexAdapter().streamCompletion(
      { messages: [{ role: 'user' as const, content: 'Hello' }] } as any,
      baseModel,
    )) {
      result.push(chunk);
    }
    expect(result).toHaveLength(2);
    expect((result[0] as any).choices[0].delta.content).toBe('Hel');
    expect((result[1] as any).choices[0].delta.content).toBe('lo');
  });

  it('strips provider prefix in stream mode', async () => {
    let capturedModel = '';
    async function* fakeStream() { /* drain */ }
    mockCreate.mockImplementationOnce(async (opts: { model: string }) => {
      capturedModel = opts.model;
      return fakeStream();
    });
    const { VertexAdapter } = await import('./vertex.js');
    for await (const _ of new VertexAdapter().streamCompletion(
      { messages: [{ role: 'user' as const, content: 'Hi' }] } as any,
      baseModel,
    )) { /* drain */ }
    expect(capturedModel).toBe('gemini-1.5-pro');
  });

  it('uses model id directly when no slash (line 96 false branch)', async () => {
    let capturedModel = '';
    async function* fakeStream() { /* drain */ }
    mockCreate.mockImplementationOnce(async (opts: { model: string }) => {
      capturedModel = opts.model;
      return fakeStream();
    });
    const { VertexAdapter } = await import('./vertex.js');
    const noSlashModel = { ...baseModel, id: 'gemini-2.0-flash' }; // no slash
    for await (const _ of new VertexAdapter().streamCompletion(
      { messages: [{ role: 'user' as const, content: 'Hi' }] } as any,
      noSlashModel,
    )) { /* drain */ }
    expect(capturedModel).toBe('gemini-2.0-flash');
  });
});

describe('VertexAdapter — getClient', () => {
  it('throws with informative message (override forces use of chatCompletion/streamCompletion)', async () => {
    const { VertexAdapter } = await import('./vertex.js');
    expect(() => (new VertexAdapter() as any).getClient(baseModel)).toThrow(
      'VertexAdapter: use chatCompletion/streamCompletion directly',
    );
  });
});

describe('VertexAdapter — buildClient fallback branches (lines 67-68)', () => {
  it('uses empty string when apiKey is undefined and no saKey (line 67 ?? branch)', async () => {
    mockCreate.mockResolvedValueOnce({ ...chatResponse, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] });
    const { VertexAdapter } = await import('./vertex.js');
    // No vertexServiceAccountKey, no apiKey → saKey='' (falsy) → token = (model.apiKey ?? '') = ''
    // No vertexProjectId → project = '' (covers line 68 ?? '' branch)
    const minimalModel = { ...baseModel, apiKey: undefined, vertexProjectId: undefined, vertexServiceAccountKey: undefined };
    await new VertexAdapter().chatCompletion(
      { messages: [{ role: 'user' as const, content: 'hi' }] } as any,
      minimalModel,
    );
    expect(mockCreate).toHaveBeenCalled();
    const ctorArgs = mockConstructorArgs[0]!;
    expect(ctorArgs['apiKey']).toBe('');
  });
});

describe('VertexAdapter — messages', () => {
  it('converts Anthropic messages and returns MessagesResponse', async () => {
    mockCreate.mockResolvedValueOnce(chatResponse);
    const { VertexAdapter } = await import('./vertex.js');

    const result = await new VertexAdapter().messages(
      {
        model: 'gemini-1.5-pro',
        messages: [{ role: 'user', content: 'Hello' }],
        max_tokens: 100,
      } as any,
      baseModel,
    );

    expect(mockCreate).toHaveBeenCalledOnce();
    expect(result).toHaveProperty('type', 'message');
    expect(result.content[0]).toMatchObject({ type: 'text' });
  });

  it('prepends system message when present', async () => {
    mockCreate.mockResolvedValueOnce(chatResponse);
    const { VertexAdapter } = await import('./vertex.js');

    await new VertexAdapter().messages(
      {
        model: 'gemini-1.5-pro',
        messages: [{ role: 'user', content: 'Hi' }],
        system: 'You are helpful.',
        max_tokens: 50,
      } as any,
      baseModel,
    );

    const calledWith = mockCreate.mock.calls[0]?.[0] as { messages: { role: string }[] };
    expect(calledWith.messages[0]?.role).toBe('system');
  });

  it('passes messages directly when no system prompt', async () => {
    mockCreate.mockResolvedValueOnce(chatResponse);
    const { VertexAdapter } = await import('./vertex.js');

    await new VertexAdapter().messages(
      {
        model: 'gemini-1.5-pro',
        messages: [{ role: 'user', content: 'Hello' }],
        max_tokens: 100,
      } as any,
      { ...baseModel, id: 'gemini-2.0-flash' }, // no slash prefix — exercises the no-slash branch
    );

    const calledWith = mockCreate.mock.calls[0]?.[0] as { messages: { role: string }[]; model: string };
    expect(calledWith.messages[0]?.role).toBe('user');
    expect(calledWith.model).toBe('gemini-2.0-flash');
  });
});

describe('VertexAdapter — token exchange error fallback', () => {
  it('uses statusText when resp.text() throws', async () => {
    const { generateKeyPairSync } = await import('node:crypto');
    const { privateKey: key } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const saKey = JSON.stringify({ client_email: 'fallback@test.iam.gserviceaccount.com', private_key: key });
    global.fetch = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error', headers: new Headers(),
      text: async () => { throw new Error('text failed'); },
    }) as any;

    const { VertexAdapter } = await import('./vertex.js');
    await expect(
      new VertexAdapter().chatCompletion(
        { messages: [{ role: 'user' as const, content: 'Hi' }] } as any,
        { ...baseModel, vertexServiceAccountKey: saKey },
      ),
    ).rejects.toThrow('vertex returned 500');
  });
});

describe('VertexAdapter — error unwrapping (ROUT-489)', () => {
  it('passes the Gemini error unwrapper as the SDK fetch', async () => {
    const { unwrapGeminiError } = await import('./gemini.js');
    mockCreate.mockResolvedValue(chatResponse);
    const { VertexAdapter } = await import('./vertex.js');
    await new VertexAdapter().chatCompletion({ model: 'x', messages: [] } as never, baseModel);
    expect(mockConstructorArgs[0]?.fetch).toBe(unwrapGeminiError);
  });
});

describe('explainTlsError (ROUT-634)', () => {
  it('names a TLS cause and the CA fix', async () => {
    const { explainTlsError } = await import('./vertex.js');
    const e = Object.assign(new Error('fetch failed'), { cause: { code: 'SELF_SIGNED_CERT_IN_CHAIN' } });
    expect(explainTlsError(e)).toMatch(/SELF_SIGNED_CERT_IN_CHAIN.*NODE_EXTRA_CA_CERTS/);
  });
  it('keeps other errors readable', async () => {
    const { explainTlsError } = await import('./vertex.js');
    expect(explainTlsError(new Error('fetch failed'))).toBe('Vertex token exchange failed: fetch failed');
  });
});
