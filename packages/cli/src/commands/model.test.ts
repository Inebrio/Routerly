import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

const { mockApi } = vi.hoisted(() => ({
  mockApi: vi.fn(),
}));

vi.mock('../api.js', () => ({
  api: mockApi,
  ApiError: class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
      this.name = 'ApiError';
    }
  },
}));

vi.mock('../store.js', () => ({
  getCurrentAccount: vi.fn().mockResolvedValue({
    alias: 'test',
    serverUrl: 'http://localhost:3000',
    email: 'test@example.com',
    token: 'jwt-test',
    expiresAt: Date.now() + 3_600_000,
  }),
}));

import { makeModelCommand, parseCapabilitiesOpt } from './model.js';
import { ApiError } from '../api.js';

// ── helpers ───────────────────────────────────────────────────────────────────

function makeCmd() {
  const cmd = makeModelCommand();
  cmd.exitOverride();
  return cmd;
}

async function run(...args: string[]): Promise<{ out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const logSpy   = vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.map(String).join(' ')); });
  const errSpy   = vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.map(String).join(' ')); });
  const exitSpy  = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('process.exit'); }) as never);
  try {
    await makeCmd().parseAsync(['node', 'model', ...args]);
  } catch {
    // swallow commander exits and process.exit throws
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
    exitSpy.mockRestore();
  }
  return { out, err };
}

afterEach(() => {
  vi.clearAllMocks();
});

// ── fixtures ──────────────────────────────────────────────────────────────────

const baseModel = {
  id: 'gpt-4o',
  name: 'gpt-4o',
  provider: 'openai',
  endpoint: 'https://api.openai.com/v1',
  cost: { inputPerMillion: 5, outputPerMillion: 15 },
};

const _fullModel = {
  ...baseModel,
  contextWindow: 128_000,
  capabilities: { vision: true, tools: true, streaming: false },
  cost: {
    inputPerMillion: 5,
    outputPerMillion: 15,
    cachePerMillion: 0.5,
    cacheWritePerMillion: 1,
  },
  catalogDefaults: { inputPerMillion: 5, outputPerMillion: 15 },
  fieldOverrides: { inputPerMillion: true, outputPerMillion: false },
};

const catalogFixture = [
  { id: 'gpt-4o', provider: 'openai', name: 'GPT-4o', contextWindow: 128000, modalities: ['text', 'vision'], pricing: { inputPer1kTokens: 0.005, outputPer1kTokens: 0.015 }, isConfigured: false },
  { id: 'gpt-4o-mini', provider: 'openai', name: 'GPT-4o Mini', contextWindow: 128000, modalities: ['text', 'vision'], pricing: { inputPer1kTokens: 0.00015, outputPer1kTokens: 0.0006 }, isConfigured: true },
  { id: 'claude-sonnet-4-5', provider: 'anthropic', name: 'Claude Sonnet 4.5', contextWindow: 200000, modalities: ['text', 'vision'], pricing: { inputPer1kTokens: 0.003, outputPer1kTokens: 0.015 }, isConfigured: false },
  { id: 'llama3', provider: 'ollama', name: 'Llama 3', contextWindow: 8192, modalities: ['text'], pricing: { inputPer1kTokens: 0, outputPer1kTokens: 0 }, local: true, isConfigured: false },
];

// ── model list ────────────────────────────────────────────────────────────────

describe('routerly model list', () => {
  it('prints a table of models', async () => {
    mockApi.mockResolvedValue([baseModel]);
    const { out } = await run('list');
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/models');
    expect(out.join('\n')).toContain('gpt-4o');
    expect(out.join('\n')).toContain('openai');
  });

  it('prints - instead of $undefined for models without pricing', async () => {
    mockApi.mockResolvedValue([{ ...baseModel, cost: {} }]);
    const { out } = await run('list');
    expect(out.join('\n')).not.toContain('undefined');
  });

  it('prints empty message when no models', async () => {
    mockApi.mockResolvedValue([]);
    const { out } = await run('list');
    expect(out.join(' ')).toContain('No models registered yet');
  });

  it('shows catalog label for model with catalogDefaults', async () => {
    mockApi.mockResolvedValue([{ ...baseModel, catalogDefaults: { inputPerMillion: 5 } }]);
    const { out } = await run('list');
    expect(out.join('\n')).toContain('catalog');
  });

  it('shows partial override label when fieldOverrides has a truthy value', async () => {
    mockApi.mockResolvedValue([{
      ...baseModel,
      catalogDefaults: { inputPerMillion: 5 },
      fieldOverrides: { inputPerMillion: true },
    }]);
    const { out } = await run('list');
    expect(out.join('\n')).toContain('partial override');
  });

  it('exits 1 on API error', async () => {
    mockApi.mockRejectedValue(new Error('network error'));
    const { err } = await run('list');
    expect(err.join(' ')).toContain('network error');
  });

  it('shows the owning connection id when the model has a matching instance', async () => {
    mockApi.mockImplementation((method: string, path: string) => {
      if (path === '/api/models') return Promise.resolve([baseModel]);
      if (path === '/api/instances') return Promise.resolve([{ id: 'gpt-4o', connectionId: 'conn-123', upstreamModelId: 'gpt-4o', cost: baseModel.cost, contextWindow: 128000 }]);
      return Promise.reject(new Error(`unexpected path ${path}`));
    });
    const { out } = await run('list');
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/instances');
    expect(out.join('\n')).toContain('conn-123');
  });

  it('shows a blank connection column when the model has no matching instance', async () => {
    mockApi.mockImplementation((method: string, path: string) => {
      if (path === '/api/models') return Promise.resolve([baseModel]);
      if (path === '/api/instances') return Promise.resolve([]);
      return Promise.reject(new Error(`unexpected path ${path}`));
    });
    const { out } = await run('list');
    expect(out.join('\n')).toContain('Connection ID');
  });

  it('degrades gracefully when /api/instances is forbidden (no connections:read)', async () => {
    mockApi.mockImplementation((method: string, path: string) => {
      if (path === '/api/models') return Promise.resolve([baseModel]);
      if (path === '/api/instances') return Promise.reject(new ApiError(403, 'Forbidden'));
      return Promise.reject(new Error(`unexpected path ${path}`));
    });
    const { out, err } = await run('list');
    expect(out.join('\n')).toContain('gpt-4o');
    expect(err.join(' ')).toBe('');
  });
});

describe('routerly model list filters and --json (ROUT-437)', () => {
  const models = [
    { ...baseModel, id: 'openai/gpt-4o-mini', enabled: false },
    { ...baseModel, id: 'openai/gpt-4.1-nano', enabled: true },
    { ...baseModel, id: 'other/x', enabled: true },
  ];
  const instances = [
    { id: 'openai/gpt-4o-mini', connectionId: 'c1', enabled: false, isNew: true, source: 'catalog' },
    { id: 'openai/gpt-4.1-nano', connectionId: 'c1', enabled: true, source: 'catalog', unavailable: 'removed' },
    { id: 'other/x', connectionId: 'c2' },
  ];
  afterEach(() => { models.length = 3; instances.length = 3; });
  beforeEach(() => {
    mockApi.mockImplementation((_m: string, path: string) => {
      if (path === '/api/models' || path.startsWith('/api/models?status=')) return Promise.resolve(models);
      if (path === '/api/instances') return Promise.resolve(instances);
      if (path === '/api/connections') return Promise.resolve([{ id: 'c1', label: 'openai' }, { id: 'c2', label: 'other' }]);
      return Promise.reject(new Error(`unexpected path ${path}`));
    });
  });

  it('--connection --json lists only that connection with availability fields', async () => {
    const { out } = await run('list', '--connection', 'openai', '--json');
    const list = JSON.parse(out.join('\n'));
    expect(list.map((m: { id: string }) => m.id)).toEqual(['openai/gpt-4o-mini', 'openai/gpt-4.1-nano']);
    expect(list[0]).toMatchObject({ enabled: false, isNew: true, source: 'catalog', connectionId: 'c1', status: 'new' });
    expect(list[1]).toMatchObject({ unavailable: 'removed', status: 'unavailable (removed)' });
    expect(list[0]).not.toHaveProperty('limits');
  });

  it('adds the kind of each model and a reason for the new unavailable states (ROUT-862)', async () => {
    models.push({ ...baseModel, id: 'openai/gpt-realtime', enabled: false });
    instances.push({ id: 'openai/gpt-realtime', connectionId: 'c1', enabled: false, isNew: false, source: 'catalog', unavailable: 'unsupported_kind' } as never);
    const { out } = await run('list', '--connection', 'openai', '--json');
    const list = JSON.parse(out.join('\n'));
    expect(list[0]).toMatchObject({ kind: 'chat' });
    expect(list[2]).toMatchObject({ kind: 'realtime', status: 'unavailable (kind no router can use)' });
  });

  it('--status asks the service to filter, with its states', async () => {
    for (const status of ['enabled', 'connection_disabled', 'orphan']) {
      await run('list', '--status', status);
      expect(mockApi).toHaveBeenCalledWith('GET', `/api/models?status=${status}`);
    }
  });

  it('says the connection of a model is disabled', async () => {
    models.push({ ...baseModel, id: 'off/m', connectionEnabled: false } as never);
    const list = JSON.parse((await run('list', '--json')).out.join('\n'));
    expect(list.find((m: { id: string }) => m.id === 'off/m').status).toBe('connection disabled');
  });

  it('rejects an unknown --status', async () => {
    const { err } = await run('list', '--status', 'bogus');
    expect(err.join(' ')).toContain('--status must be one of');
  });

  it('prints a filter message when nothing matches', async () => {
    mockApi.mockResolvedValue([]);
    const { out } = await run('list', '--status', 'new');
    expect(out.join(' ')).toContain('No models match the filter');
  });
});

// ── model show ────────────────────────────────────────────────────────────────

describe('routerly model show', () => {
  it('prints detail view for a model', async () => {
    mockApi.mockResolvedValue([baseModel]);
    const { out } = await run('show', 'gpt-4o');
    expect(out.join('\n')).toContain('gpt-4o');
    expect(out.join('\n')).toContain('openai');
    expect(out.join('\n')).toContain('Pricing');
  });

  it('prints session/days limit windows and catalog limits with their source', async () => {
    mockApi.mockResolvedValue([{ ...baseModel, limits: [{ metric: 'requests', windowType: 'session', sessionHours: 5, value: 40 }] }]);
    expect((await run('show', 'gpt-4o')).out.join('\n')).toContain('requests session 5h ≤ 40');
    mockApi.mockResolvedValue([{ ...baseModel, catalogDefaults: { limits: [{ metric: 'requests', windowType: 'period', period: 'day', value: 9, reference: 'https://x.test/limits' }] } }]);
    const out = (await run('show', 'gpt-4o')).out.join('\n');
    expect(out).toContain('from catalog');
    expect(out).toContain('requests day ≤ 9 (https://x.test/limits)');
  });

  it('prints the catalog source of each capability value, or "not declared"', async () => {
    const caps = { tools: true, vision: true };
    mockApi.mockResolvedValue([{ ...baseModel, capabilities: caps, catalogDefaults: { capabilities: caps, capabilitySources: { tools: 'https://docs.example/tools' } } }]);
    const { out } = await run('show', 'gpt-4o');
    expect(out.join('\n')).toMatch(/tools source\s+https:\/\/docs\.example\/tools/);
    expect(out.join('\n')).toMatch(/vision source\s+not declared/);
  });

  it('prints no catalog source when capabilities are overridden', async () => {
    const caps = { tools: true };
    mockApi.mockResolvedValue([{ ...baseModel, capabilities: caps, fieldOverrides: { capabilities: true }, catalogDefaults: { capabilities: caps, capabilitySources: { tools: 'https://docs.example/tools' } } }]);
    const { out } = await run('show', 'gpt-4o');
    expect(out.join('\n')).not.toMatch(/source/);
  });

  it('lists the routers that use the model', async () => {
    mockApi.mockImplementation(async (_m: string, url: string) =>
      url === '/api/routers' ? [{ id: 'r1', name: 'r437', models: [{ modelId: 'gpt-4o' }] }, { id: 'r2', name: 'other', models: [] }] : [baseModel]);
    const { out } = await run('show', 'gpt-4o');
    expect(out.join('\n')).toMatch(/Used by routers\s+r437/);
    mockApi.mockReset();
  });

  it('outputs JSON with --json flag', async () => {
    mockApi.mockResolvedValue([baseModel]);
    const { out } = await run('show', 'gpt-4o', '--json');
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed.id).toBe('gpt-4o');
    expect(parsed.provider).toBe('openai');
  });

  it('--json carries verifiedCapabilities and verifiedAt from the API (ROUT-723)', async () => {
    mockApi.mockResolvedValue([{ ...baseModel, verifiedCapabilities: { streaming: true }, verifiedAt: '2026-11-01T10:00:00.000Z' }]);
    const { out } = await run('show', 'gpt-4o', '--json');
    const parsed = JSON.parse(out.join('\n'));
    expect(parsed.verifiedCapabilities).toEqual({ streaming: true });
    expect(parsed.verifiedAt).toBe('2026-11-01T10:00:00.000Z');
  });

  it('exits 1 when model not found', async () => {
    mockApi.mockResolvedValue([baseModel]);
    const { err } = await run('show', 'nonexistent');
    expect(err.join(' ')).toContain('not found');
  });

  it('exits 1 on API error', async () => {
    mockApi.mockRejectedValue(new Error('boom'));
    const { err } = await run('show', 'gpt-4o');
    expect(err.join(' ')).toContain('boom');
  });

  it('shows contextWindow when present', async () => {
    mockApi.mockResolvedValue([{ ...baseModel, contextWindow: 128000 }]);
    const { out } = await run('show', 'gpt-4o');
    expect(out.join('\n')).toContain('128');
  });

  it('shows capabilities when present', async () => {
    mockApi.mockResolvedValue([{ ...baseModel, capabilities: { vision: true, functionCalling: false } }]);
    const { out } = await run('show', 'gpt-4o');
    expect(out.join('\n')).toContain('vision');
    expect(out.join('\n')).toContain('!tools');
  });

  it('does not crash when capabilities object has no truthy values', async () => {
    mockApi.mockResolvedValue([{ ...baseModel, capabilities: { vision: false } }]);
    const { out } = await run('show', 'gpt-4o');
    expect(out.join('\n')).toContain('gpt-4o');
  });

  it('shows cache pricing when present', async () => {
    mockApi.mockResolvedValue([{
      ...baseModel,
      cost: { inputPerMillion: 5, outputPerMillion: 15, cachePerMillion: 0.5, cacheWritePerMillion: 1 },
    }]);
    const { out } = await run('show', 'gpt-4o');
    expect(out.join('\n')).toContain('Cache read');
    expect(out.join('\n')).toContain('Cache write');
  });

  it('shows overridden fields with catalog default dollar values for pricing fields', async () => {
    mockApi.mockResolvedValue([{
      ...baseModel,
      catalogDefaults: { inputPerMillion: 5, outputPerMillion: 15 },
      fieldOverrides: { inputPerMillion: true, outputPerMillion: true },
    }]);
    const { out } = await run('show', 'gpt-4o');
    expect(out.join('\n')).toContain('Override');
    expect(out.join('\n')).toContain('catalog default');
    expect(out.join('\n')).toContain('$5');
  });

  it('shows override without a catalog default value when catalogDefaults lacks the field', async () => {
    mockApi.mockResolvedValue([{
      ...baseModel,
      catalogDefaults: {},
      fieldOverrides: { inputPerMillion: true },
    }]);
    const { out } = await run('show', 'gpt-4o');
    expect(out.join('\n')).toContain('Override');
  });

  it('shows non-pricing overridden field (e.g. contextWindow) as plain string', async () => {
    mockApi.mockResolvedValue([{
      ...baseModel,
      catalogDefaults: { contextWindow: 128000 },
      fieldOverrides: { contextWindow: true },
    }]);
    const { out } = await run('show', 'gpt-4o');
    expect(out.join('\n')).toContain('Override');
    expect(out.join('\n')).toContain('128000');
  });

  it('shows auto-synced label when catalogDefaults present but no overrides', async () => {
    mockApi.mockResolvedValue([{
      ...baseModel,
      catalogDefaults: { inputPerMillion: 5 },
      fieldOverrides: {},
    }]);
    const { out } = await run('show', 'gpt-4o');
    expect(out.join('\n')).toContain('auto-synced');
  });

  it('shows no catalog tracking when neither catalogDefaults nor fieldOverrides present', async () => {
    mockApi.mockResolvedValue([baseModel]);
    const { out } = await run('show', 'gpt-4o');
    expect(out.join('\n')).toContain('no catalog tracking');
  });
});

// ── model add ─────────────────────────────────────────────────────────────────

describe('routerly model add', () => {
  it('registers a model with minimal flags', async () => {
    mockApi.mockResolvedValue(baseModel);
    const { out } = await run('add', '--id', 'gpt-4o', '--provider', 'openai');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/models', expect.objectContaining({ id: 'gpt-4o', provider: 'openai' }));
    expect(out.join(' ')).toContain('registered');
  });

  it('uses preset pricing when id matches known preset', async () => {
    mockApi.mockResolvedValue(baseModel);
    const { out } = await run('add', '--id', 'gpt-4o', '--provider', 'openai');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    const cost = body as { inputPerMillion: number; outputPerMillion: number };
    expect(cost.inputPerMillion).toBe(5);
    expect(cost.outputPerMillion).toBe(15);
    expect(out.join(' ')).toContain('pricing from preset');
  });

  it('does not show preset note for unknown model id', async () => {
    mockApi.mockResolvedValue({});
    const { out } = await run('add', '--id', 'my-custom-model', '--provider', 'custom', '--input-price', '1', '--output-price', '3');
    expect(out.join(' ')).not.toContain('preset');
  });

  it('add --price-untracked sends cost: null, even for a known preset id', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'omniroute/auto', '--provider', 'omniroute', '--price-untracked');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    expect(body['cost']).toBeNull();
    expect(body['inputPerMillion']).toBeUndefined();
  });

  it('add --price-untracked with --output-price is refused with a clear error', async () => {
    const { err } = await run('add', '--id', 'x', '--provider', 'omniroute', '--price-untracked', '--output-price', '2');
    expect(err.join(' ')).toContain('--price-untracked cannot be combined');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('list and show print "untracked" for a model without cost, $0 for a free one', async () => {
    const { cost: _c, ...noCost } = baseModel as Record<string, unknown>;
    mockApi.mockResolvedValue([{ ...noCost, id: 'omniroute/auto' }, { ...baseModel, id: 'llama', cost: { inputPerMillion: 0, outputPerMillion: 0 } }]);
    const { out } = await run('list');
    const text = out.join('\n');
    expect(text).toContain('untracked');
    expect(text).toContain('$0');
  });

  it('uses explicit --input-price and --output-price over preset', async () => {
    mockApi.mockResolvedValue(baseModel);
    await run('add', '--id', 'gpt-4o', '--provider', 'openai', '--input-price', '2.5', '--output-price', '10');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    const cost = body as { inputPerMillion: number; outputPerMillion: number };
    expect(cost.inputPerMillion).toBe(2.5);
    expect(cost.outputPerMillion).toBe(10);
  });

  it('add with provider typesafe and no --endpoint uses the shared provider list endpoint (ROUT-299)', async () => {
    mockApi.mockResolvedValue(baseModel);
    await run('add', '--id', 'jev-latest', '--provider', 'typesafe');
    expect((mockApi.mock.calls[0]![2] as { endpoint?: string }).endpoint).toBe('https://api.typesafe.ai/v1');
  });

  it('add sends --cache-price and --cache-write-price as flat fields', async () => {
    mockApi.mockResolvedValue(baseModel);
    await run('add', '--id', 'claude-x', '--provider', 'anthropic', '--input-price', '2', '--output-price', '10', '--cache-price', '0.2', '--cache-write-price', '2.5');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    expect(body['cachePerMillion']).toBe(0.2);
    expect(body['cacheWritePerMillion']).toBe(2.5);
  });

  it('sends flat price fields (no nested cost) and keeps 0 as a valid price', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'ollama/q', '--provider', 'ollama', '--input-price', '0', '--output-price', '0');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    expect(body['cost']).toBeUndefined();
    expect(body['inputPerMillion']).toBe(0);
    expect(body['outputPerMillion']).toBe(0);
  });

  it('leaves prices unset (not 0) when no flag and no preset', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'my-custom-model', '--provider', 'custom');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    expect('inputPerMillion' in body).toBe(false);
    expect('outputPerMillion' in body).toBe(false);
  });

  it('uses provider default endpoint for openai', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'gpt-4o', '--provider', 'openai');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    expect(body['endpoint']).toBe('https://api.openai.com/v1');
  });

  it('uses provider default endpoint for anthropic', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'claude-3-opus', '--provider', 'anthropic', '--api-key', 'sk-ant');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    expect(body['endpoint']).toBe('https://api.anthropic.com');
  });

  it('uses provider default endpoint for anthropic-oauth', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'claude-model', '--provider', 'anthropic-oauth');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    expect(body['endpoint']).toBe('https://api.anthropic.com');
  });

  it('uses provider default endpoint for gemini', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'gemini-pro', '--provider', 'gemini');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    expect(body['endpoint']).toContain('googleapis.com');
  });

  it('uses provider default endpoint for ollama', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'llama3', '--provider', 'ollama', '--input-price', '0', '--output-price', '0');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    expect(body['endpoint']).toContain('11434');
  });

  it('uses custom --endpoint when provided', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'my-model', '--provider', 'custom', '--endpoint', 'https://custom.example.com/v1');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    expect(body['endpoint']).toBe('https://custom.example.com/v1');
  });

  it('sends --api-key when provided', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'gpt-4o', '--provider', 'openai', '--api-key', 'sk-test-key');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    expect(body['apiKey']).toBe('sk-test-key');
  });

  it('adds daily budget as a limit', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'gpt-4o', '--provider', 'openai', '--daily-budget', '10');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    const limits = body['limits'] as Array<{ period: string; value: number }>;
    expect(limits).toEqual(expect.arrayContaining([expect.objectContaining({ period: 'daily', value: 10 })]));
  });

  it('adds monthly budget as a limit', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'gpt-4o', '--provider', 'openai', '--monthly-budget', '100');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    const limits = body['limits'] as Array<{ period: string; value: number }>;
    expect(limits).toEqual(expect.arrayContaining([expect.objectContaining({ period: 'monthly', value: 100 })]));
  });

  it('adds both daily and monthly budgets together', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'gpt-4o', '--provider', 'openai', '--daily-budget', '10', '--monthly-budget', '100');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    const limits = body['limits'] as unknown[];
    expect(limits).toHaveLength(2);
  });

  it('parses --limits-json and includes in body', async () => {
    mockApi.mockResolvedValue({});
    const limitsJson = JSON.stringify([{ metric: 'calls', windowType: 'rolling', rollingAmount: 1, rollingUnit: 'minute', value: 60 }]);
    await run('add', '--id', 'gpt-4o', '--provider', 'openai', '--limits-json', limitsJson);
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    expect(body['limits']).toHaveLength(1);
  });

  it('exits 1 when --limits-json is invalid JSON', async () => {
    const { err } = await run('add', '--id', 'gpt-4o', '--provider', 'openai', '--limits-json', 'not-json');
    expect(err.join(' ')).toContain('invalid JSON');
  });

  it('parses --pricing-tiers-json and attaches to cost', async () => {
    mockApi.mockResolvedValue({});
    const tiers = JSON.stringify([{ metric: 'context_tokens', above: 200000, inputPerMillion: 7.5, outputPerMillion: 22.5 }]);
    await run('add', '--id', 'gpt-4o', '--provider', 'openai', '--pricing-tiers-json', tiers);
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    const cost = body as { pricingTiers?: unknown[] };
    expect(cost.pricingTiers).toHaveLength(1);
  });

  it('exits 1 when --pricing-tiers-json is invalid JSON', async () => {
    const { err } = await run('add', '--id', 'gpt-4o', '--provider', 'openai', '--pricing-tiers-json', '{bad}');
    expect(err.join(' ')).toContain('invalid JSON');
  });

  it('exits 1 with 409 conflict error', async () => {
    mockApi.mockRejectedValue(new ApiError(409, 'Conflict'));
    const { err } = await run('add', '--id', 'gpt-4o', '--provider', 'openai');
    expect(err.join(' ')).toContain('already exists');
  });

  it('exits 1 with generic error', async () => {
    mockApi.mockRejectedValue(new Error('server error'));
    const { err } = await run('add', '--id', 'gpt-4o', '--provider', 'openai');
    expect(err.join(' ')).toContain('server error');
  });

  it('sends azure fields when provided', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'my-azure-model', '--provider', 'azure-openai', '--azure-resource', 'my-resource', '--azure-deployment', 'dep-123', '--azure-api-version', '2024-05-01');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    expect(body['azureResourceName']).toBe('my-resource');
    expect(body['azureDeploymentId']).toBe('dep-123');
    expect(body['azureApiVersion']).toBe('2024-05-01');
  });

  it('sends aws fields when provided', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'my-bedrock', '--provider', 'bedrock', '--aws-region', 'us-east-1', '--aws-key-id', 'AKID', '--aws-secret', 'secret');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    expect(body['awsRegion']).toBe('us-east-1');
    expect(body['awsAccessKeyId']).toBe('AKID');
    expect(body['awsSecretAccessKey']).toBe('secret');
  });

  it('sends vertex fields when provided', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'my-vertex', '--provider', 'vertex', '--vertex-project', 'my-gcp', '--vertex-location', 'us-central1');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    expect(body['vertexProjectId']).toBe('my-gcp');
    expect(body['vertexLocation']).toBe('us-central1');
  });

  it('exits 1 when SA key file cannot be read', async () => {
    const { err } = await run('add', '--id', 'v', '--provider', 'vertex', '--vertex-sa-key', '/nonexistent/path.json');
    expect(err.join(' ')).toContain('Cannot read service account key file');
  });

  it('sends cf-clearance when provided', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'chatgpt-web', '--provider', 'openai', '--cf-clearance', 'cf-token-123');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    expect(body['cfClearance']).toBe('cf-token-123');
  });

  it('does not include limits key when neither budget nor limits-json provided', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'my-model', '--provider', 'custom');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    expect(body).not.toHaveProperty('limits');
  });

  it('does not include cost.pricingTiers when pricingTiersJson not provided', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'my-model', '--provider', 'custom');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    const cost = body as { pricingTiers?: unknown };
    expect(cost.pricingTiers).toBeUndefined();
  });

  it('binds to an existing connection via --connection, sending no credentials', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'gpt-4o', '--provider', 'openai', '--connection', 'conn-abc123', '--api-key', 'sk-should-be-dropped');
    const body = mockApi.mock.calls.find(c => c[0] === 'POST')![2] as Record<string, unknown>;
    expect(body['connectionId']).toBe('conn-abc123');
    expect(body).not.toHaveProperty('apiKey');
    expect(body).not.toHaveProperty('endpoint');
  });

  it('resolves --connection by label to the connection id', async () => {
    mockApi.mockImplementation((m: string, path: string) =>
      Promise.resolve(path === '/api/connections' ? [{ id: 'conn-abc123', label: 'dev-openai' }] : {}));
    await run('add', '--id', 'gpt-4o', '--provider', 'openai', '--connection', 'dev-openai');
    const post = mockApi.mock.calls.find(c => c[0] === 'POST')!;
    expect((post[2] as Record<string, unknown>)['connectionId']).toBe('conn-abc123');
  });

  it('accepts --connection as an id when connections are listed', async () => {
    mockApi.mockImplementation((m: string, path: string) =>
      Promise.resolve(path === '/api/connections' ? [{ id: 'conn-abc123', label: 'dev-openai' }] : {}));
    await run('add', '--id', 'gpt-4o', '--provider', 'openai', '--connection', 'conn-abc123');
    const post = mockApi.mock.calls.find(c => c[0] === 'POST')!;
    expect((post[2] as Record<string, unknown>)['connectionId']).toBe('conn-abc123');
  });

  it('errors naming the connection and does not POST when it is unknown', async () => {
    mockApi.mockImplementation((m: string, path: string) =>
      Promise.resolve(path === '/api/connections' ? [{ id: 'conn-abc123', label: 'dev-openai' }] : {}));
    const { err } = await run('add', '--id', 'gpt-4o', '--provider', 'openai', '--connection', 'nope');
    expect(err.join('\n')).toContain('Error: Connection "nope" not found. Run `routerly connections list`');
    expect(mockApi.mock.calls.some(c => c[0] === 'POST')).toBe(false);
  });

  it('sends --connection unchanged when connections cannot be listed', async () => {
    mockApi.mockImplementation((m: string, path: string) =>
      path === '/api/connections' ? Promise.reject(new ApiError(403, 'Forbidden')) : Promise.resolve({}));
    await run('add', '--id', 'gpt-4o', '--provider', 'openai', '--connection', 'raw-id');
    const post = mockApi.mock.calls.find(c => c[0] === 'POST')!;
    expect((post[2] as Record<string, unknown>)['connectionId']).toBe('raw-id');
  });

  it('creates a dedicated connection from inline --api-key when --connection is not given', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'gpt-4o', '--provider', 'openai', '--api-key', 'sk-test-key');
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    expect(body).not.toHaveProperty('connectionId');
    expect(body['apiKey']).toBe('sk-test-key');
    expect(body['endpoint']).toBe('https://api.openai.com/v1');
  });

  it('skips reading the vertex SA key file when --connection is given', async () => {
    mockApi.mockResolvedValue({});
    await run('add', '--id', 'v', '--provider', 'vertex', '--connection', 'conn-vertex', '--vertex-sa-key', '/nonexistent/path.json');
    const body = mockApi.mock.calls.find(c => c[0] === 'POST')![2] as Record<string, unknown>;
    expect(body['connectionId']).toBe('conn-vertex');
    expect(body).not.toHaveProperty('vertexServiceAccountKey');
  });

  it('reads SA key file content when vertex-sa-key is a real file', async () => {
    const { writeFile, unlink, mkdtemp } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const os = await import('node:os');
    const dir = await mkdtemp(join(os.tmpdir(), 'model-test-'));
    const keyPath = join(dir, 'sa.json');
    const keyContent = JSON.stringify({ type: 'service_account', project_id: 'my-gcp' });
    await writeFile(keyPath, keyContent);

    mockApi.mockResolvedValue({});
    await run('add', '--id', 'v', '--provider', 'vertex', '--vertex-sa-key', keyPath);
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    expect(body['vertexServiceAccountKey']).toBe(keyContent);

    await unlink(keyPath);
  });
});

// ── model remove ──────────────────────────────────────────────────────────────

describe('routerly model remove', () => {
  it('removes a model by id', async () => {
    mockApi.mockResolvedValue(undefined);
    const { out } = await run('remove', 'gpt-4o');
    expect(mockApi).toHaveBeenCalledWith('DELETE', '/api/models/gpt-4o');
    expect(out.join(' ')).toContain('removed');
  });

  it('URL-encodes the model id in the path', async () => {
    mockApi.mockResolvedValue(undefined);
    await run('remove', 'model/with spaces');
    expect(mockApi).toHaveBeenCalledWith('DELETE', '/api/models/model%2Fwith%20spaces');
  });

  it('exits 1 with 404 error', async () => {
    mockApi.mockRejectedValue(new ApiError(404, 'Not Found'));
    const { err } = await run('remove', 'nonexistent');
    expect(err.join(' ')).toContain('not found');
  });

  it('exits 1 with generic error', async () => {
    mockApi.mockRejectedValue(new Error('server error'));
    const { err } = await run('remove', 'gpt-4o');
    expect(err.join(' ')).toContain('server error');
  });

  it('a model in use: lists where and asks for --cascade (ROUT-862)', async () => {
    mockApi.mockImplementation(async (method: string) => {
      if (method === 'DELETE') throw new ApiError(409, 'in use');
      return { usages: [{ modelId: 'openai/a', type: 'router', id: 'r1', name: 'Assistente clienti' }, { modelId: 'openai/a', type: 'profile', id: 'p1', name: 'Economico' }] };
    });
    const { err } = await run('remove', 'openai/a');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/models/usages', { ids: ['openai/a'] });
    const text = err.join('\n');
    expect(text).toContain('router "Assistente clienti"');
    expect(text).toContain('profile "Economico"');
    expect(text).toContain('--cascade');
  });

  it('--cascade deletes a single model through the cascade parameter', async () => {
    mockApi.mockResolvedValue(undefined);
    await run('remove', 'openai/a', '--cascade');
    expect(mockApi).toHaveBeenCalledWith('DELETE', '/api/models/openai%2Fa?cascade=true');
  });

  it('several ids go in one all-or-nothing call and print what was detached', async () => {
    mockApi.mockResolvedValue({ deleted: ['a', 'b'], detached: [{ modelId: 'a', type: 'router', id: 'r1', name: 'R1' }] });
    const { out } = await run('remove', 'a', 'b', '--cascade');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/models/delete', { ids: ['a', 'b'], cascade: true });
    expect(out.join('\n')).toContain('removed a from router "R1"');
    expect(out.join('\n')).toContain('2 models removed');
  });
});

// ── model edit ────────────────────────────────────────────────────────────────

describe('routerly model --capabilities', () => {
  it('accepts the call-setting capabilities reasoningEffort and verbosity', async () => {
    mockApi.mockResolvedValue(baseModel);
    await run('add', '--id', 'x', '--provider', 'custom', '--capabilities', 'reasoningEffort,verbosity=false');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/models', expect.objectContaining({ capabilities: { reasoningEffort: true, verbosity: false } }));
  });

  it('add sends parsed capabilities (bare key = true)', async () => {
    mockApi.mockResolvedValue(baseModel);
    await run('add', '--id', 'x', '--provider', 'openai', '--capabilities', 'tools,vision=false,streaming');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/models', expect.objectContaining({ capabilities: { tools: true, vision: false, streaming: true } }));
  });

  it('accepts the legacy functionCalling alias and normalizes it to tools', async () => {
    mockApi.mockResolvedValue(baseModel);
    await run('add', '--id', 'x', '--provider', 'openai', '--capabilities', 'functionCalling,vision=false');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/models', expect.objectContaining({ capabilities: { tools: true, vision: false } }));
    mockApi.mockReset();
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce(baseModel);
    await run('edit', 'gpt-4o', '--capabilities', 'functionCalling=false');
    expect((mockApi.mock.calls.at(-1)![2] as Record<string, unknown>).capabilities).toEqual({ tools: false });
  });

  it('edit sends {} for an empty value (clear) and omits the field otherwise', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce(baseModel);
    await run('edit', 'gpt-4o', '--capabilities', '');
    expect((mockApi.mock.calls.at(-1)![2] as Record<string, unknown>).capabilities).toEqual({});
    mockApi.mockReset();
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce(baseModel);
    await run('edit', 'gpt-4o', '--input-price', '3');
    expect(mockApi.mock.calls.at(-1)![2]).not.toHaveProperty('capabilities');
  });

  it('rejects unknown keys and non-boolean values', async () => {
    for (const bad of ['teleport', 'tools=maybe']) {
      mockApi.mockReset();
      const { err } = await run('add', '--id', 'x', '--provider', 'openai', '--capabilities', bad);
      expect(err.join(' ')).toContain('--capabilities');
    }
  });

  it('list shows a Capabilities column and show --json normalizes functionCalling', async () => {
    mockApi.mockResolvedValue([{ ...baseModel, capabilities: { functionCalling: false, vision: true } }]);
    const { out } = await run('show', 'gpt-4o', '--json');
    expect(JSON.parse(out.join('\n')).capabilities).toEqual({ tools: false, vision: true });
  });
});

describe('routerly model edit', () => {
  it('updates a model successfully', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce(baseModel);
    const { out } = await run('edit', 'gpt-4o', '--input-price', '3.0');
    expect(mockApi).toHaveBeenCalledWith('PUT', `/api/models/${encodeURIComponent('gpt-4o')}`, expect.any(Object));
    expect(out.join(' ')).toContain('updated');
  });

  it('shows original id in success message when no --new-id', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce(baseModel);
    const { out } = await run('edit', 'gpt-4o', '--api-key', 'sk-new');
    expect(out.join(' ')).toContain('gpt-4o');
    expect(out.join(' ')).toContain('updated');
  });

  it('shows new id in success message when --new-id provided', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    const { out } = await run('edit', 'gpt-4o', '--new-id', 'gpt-4o-v2');
    expect(out.join(' ')).toContain('gpt-4o-v2');
  });

  it('exits 1 when model not found in list', async () => {
    mockApi.mockResolvedValueOnce([baseModel]);
    const { err } = await run('edit', 'nonexistent');
    expect(err.join(' ')).toContain('not found');
  });

  it('exits 1 on API error fetching models', async () => {
    mockApi.mockRejectedValueOnce(new Error('fetch error'));
    const { err } = await run('edit', 'gpt-4o');
    expect(err.join(' ')).toContain('fetch error');
  });

  it('exits 1 with 404 on PUT', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockRejectedValueOnce(new ApiError(404, 'Not Found'));
    const { err } = await run('edit', 'gpt-4o', '--input-price', '3');
    expect(err.join(' ')).toContain('not found');
  });

  it('exits 1 with 409 on PUT (id conflict)', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockRejectedValueOnce(new ApiError(409, 'Conflict'));
    const { err } = await run('edit', 'gpt-4o', '--new-id', 'existing-model');
    expect(err.join(' ')).toContain('already exists');
  });

  it('exits 1 with generic error on PUT', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockRejectedValueOnce(new Error('server down'));
    const { err } = await run('edit', 'gpt-4o', '--input-price', '3');
    expect(err.join(' ')).toContain('server down');
  });

  it('preserves existing input/output price when not provided', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--api-key', 'sk-new');
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    const cost = putBody as { inputPerMillion: number; outputPerMillion: number };
    expect(cost.inputPerMillion).toBe(5);
    expect(cost.outputPerMillion).toBe(15);
  });

  it('sends updated input price when --input-price provided', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--input-price', '2.5');
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    const cost = putBody as { inputPerMillion: number };
    expect(cost.inputPerMillion).toBe(2.5);
  });

  it('sends flat prices and resends existing limits on edit', async () => {
    const limits = [{ metric: 'cost', windowType: 'period', period: 'monthly', value: 200 }];
    mockApi.mockResolvedValueOnce([{ ...baseModel, limits }]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--input-price', '3');
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    expect(putBody['cost']).toBeUndefined();
    expect(putBody['inputPerMillion']).toBe(3);
    expect(putBody['outputPerMillion']).toBe(15);
    expect(putBody['limits']).toEqual(limits);
  });

  it('edit --price-untracked sends cost: null and no price fields', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--price-untracked');
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    expect(putBody['cost']).toBeNull();
    expect(putBody['inputPerMillion']).toBeUndefined();
    expect(putBody['outputPerMillion']).toBeUndefined();
  });

  it('edit --price-untracked with --input-price is refused before any request', async () => {
    const { err } = await run('edit', 'gpt-4o', '--price-untracked', '--input-price', '1');
    expect(err.join(' ')).toContain('--price-untracked cannot be combined');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('sends cache price when --cache-price provided', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--cache-price', '0.5');
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    const cost = putBody as { cachePerMillion?: number };
    expect(cost.cachePerMillion).toBe(0.5);
  });

  it('edit sends cacheWritePerMillion with --cache-write-price', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--cache-write-price', '2.5');
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    expect(putBody['cacheWritePerMillion']).toBe(2.5);
  });

  it('edit does not resend the stored cacheWritePerMillion when the flag is absent', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseModel, cost: { inputPerMillion: 5, outputPerMillion: 15, cacheWritePerMillion: 6 } }]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--input-price', '4');
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    expect(putBody['cacheWritePerMillion']).toBeUndefined();
  });

  it('--cache-write-price "" resets cacheWritePerMillion to the catalog value', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseModel, cost: { inputPerMillion: 5, outputPerMillion: 15, cacheWritePerMillion: 6 } }]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--cache-write-price', '');
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    expect(putBody['cacheWritePerMillion']).toBeUndefined();
    expect((putBody['fieldOverrides'] as Record<string, boolean>)['cacheWritePerMillion']).toBe(false);
  });

  it('--cache-price "" resets cachePerMillion to the catalog value', async () => {
    mockApi.mockResolvedValueOnce([{
      ...baseModel,
      cost: { inputPerMillion: 5, outputPerMillion: 15, cachePerMillion: 0.5 },
    }]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--cache-price', '');
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    expect(putBody['cachePerMillion']).toBeUndefined();
    expect((putBody['fieldOverrides'] as Record<string, boolean>)['cachePerMillion']).toBe(false);
  });

  it('does not resend the cache price when not provided (the service keeps it)', async () => {
    mockApi.mockResolvedValueOnce([{
      ...baseModel,
      cost: { inputPerMillion: 5, outputPerMillion: 15, cachePerMillion: 0.5 },
    }]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--output-price', '20');
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    const cost = putBody as { cachePerMillion?: number };
    expect(cost.cachePerMillion).toBeUndefined();
  });

  it('sends context window when --context-window provided', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--context-window', '200000');
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    expect(putBody['contextWindow']).toBe(200000);
  });

  it('sends provider when --provider provided', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--provider', 'anthropic');
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    expect(putBody['provider']).toBe('anthropic');
  });

  it('preserves existing provider when not provided', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--api-key', 'sk-new');
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    expect(putBody['provider']).toBe('openai');
  });

  it('sends endpoint when --endpoint provided', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--endpoint', 'https://new.example.com/v1');
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    expect(putBody['endpoint']).toBe('https://new.example.com/v1');
  });

  it('sends new-id in body when --new-id provided', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--new-id', 'gpt-4o-v2');
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    expect(putBody['id']).toBe('gpt-4o-v2');
  });

  it('sends api key in body when --api-key provided', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--api-key', 'sk-new-key');
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    expect(putBody['apiKey']).toBe('sk-new-key');
  });

  it('parses --limits-json and includes in body', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    const limitsJson = JSON.stringify([{ metric: 'cost', windowType: 'period', period: 'monthly', value: 200 }]);
    await run('edit', 'gpt-4o', '--limits-json', limitsJson);
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    expect(putBody['limits']).toHaveLength(1);
  });

  it('exits 1 when --limits-json is invalid JSON', async () => {
    mockApi.mockResolvedValueOnce([baseModel]);
    const { err } = await run('edit', 'gpt-4o', '--limits-json', '{invalid}');
    expect(err.join(' ')).toContain('invalid JSON');
  });

  it('parses --pricing-tiers-json and includes in cost', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    const tiers = JSON.stringify([{ metric: 'context_tokens', above: 100000, inputPerMillion: 7.5, outputPerMillion: 22.5 }]);
    await run('edit', 'gpt-4o', '--pricing-tiers-json', tiers);
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    const cost = putBody as { pricingTiers?: unknown[] };
    expect(cost.pricingTiers).toHaveLength(1);
  });

  it('exits 1 when --pricing-tiers-json is invalid JSON', async () => {
    mockApi.mockResolvedValueOnce([baseModel]);
    const { err } = await run('edit', 'gpt-4o', '--pricing-tiers-json', 'bad');
    expect(err.join(' ')).toContain('invalid JSON');
  });

  it('preserves existing pricingTiers when not provided', async () => {
    const existingTiers = [{ metric: 'context_tokens', above: 200000, inputPerMillion: 7.5, outputPerMillion: 22.5 }];
    mockApi.mockResolvedValueOnce([{
      ...baseModel,
      cost: { inputPerMillion: 5, outputPerMillion: 15, pricingTiers: existingTiers },
    }]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--api-key', 'sk-new');
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    const cost = putBody as { pricingTiers?: unknown[] };
    expect(cost.pricingTiers).toHaveLength(1);
  });

  it('sends undefined limits when not provided (no limits key)', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--api-key', 'sk-new');
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    expect(putBody).not.toHaveProperty('limits');
  });

  it('keeps prices unset when existing.cost is missing', async () => {
    const noCostModel = { id: 'gpt-4o', name: 'gpt-4o', provider: 'openai', endpoint: 'https://api.openai.com/v1' };
    mockApi.mockResolvedValueOnce([noCostModel]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--api-key', 'sk-new');
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    expect('inputPerMillion' in putBody).toBe(false);
    expect('outputPerMillion' in putBody).toBe(false);
  });

  it('URL-encodes the model id in the PUT path', async () => {
    const encodedModel = { ...baseModel, id: 'model/v2', endpoint: 'https://api.openai.com/v1' };
    mockApi.mockResolvedValueOnce([encodedModel]).mockResolvedValueOnce({});
    await run('edit', 'model/v2', '--api-key', 'sk-new');
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/models/model%2Fv2', expect.any(Object));
  });
});

// ── model edit --interactive (promptLimits + promptPricingTiers) ──────────────

describe('routerly model edit --interactive', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('runs promptLimits and promptPricingTiers via wizard (done immediately)', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn().mockResolvedValue({ action: 'done' })
          // promptLimits: action = done
          .mockResolvedValueOnce({ action: 'done' })
          // promptPricingTiers: action = done
          .mockResolvedValueOnce({ action: 'done' }),
      },
    }));
    await makeCmd().parseAsync(['node', 'model', 'edit', 'gpt-4o', '--interactive']);
    expect(mockApi).toHaveBeenCalledWith('PUT', expect.stringContaining('gpt-4o'), expect.any(Object));
    vi.doUnmock('inquirer');
  });

  it('promptLimits: add period limit then done', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn().mockResolvedValue({ action: 'done' })
          // promptLimits: action = add
          .mockResolvedValueOnce({ action: 'add' })
          // metric + windowType
          .mockResolvedValueOnce({ metric: 'cost', windowType: 'period' })
          // period
          .mockResolvedValueOnce({ period: 'monthly' })
          // value
          .mockResolvedValueOnce({ value: '100' })
          // action = done
          .mockResolvedValueOnce({ action: 'done' })
          // promptPricingTiers: action = done
          .mockResolvedValueOnce({ action: 'done' }),
      },
    }));
    await makeCmd().parseAsync(['node', 'model', 'edit', 'gpt-4o', '--interactive']);
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    const limits = putBody['limits'] as Array<{ period: string; value: number }>;
    expect(limits).toEqual(expect.arrayContaining([expect.objectContaining({ period: 'monthly', value: 100 })]));
    vi.doUnmock('inquirer');
  });

  it('promptLimits: add rolling limit then done', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn().mockResolvedValue({ action: 'done' })
          // add
          .mockResolvedValueOnce({ action: 'add' })
          // metric + windowType = rolling
          .mockResolvedValueOnce({ metric: 'calls', windowType: 'rolling' })
          // rollingAmount + rollingUnit + value
          .mockResolvedValueOnce({ rollingAmount: '1', rollingUnit: 'minute', value: '60' })
          // done
          .mockResolvedValueOnce({ action: 'done' })
          // pricing tiers done
          .mockResolvedValueOnce({ action: 'done' }),
      },
    }));
    await makeCmd().parseAsync(['node', 'model', 'edit', 'gpt-4o', '--interactive']);
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    const limits = putBody['limits'] as Array<{ rollingUnit: string; value: number }>;
    expect(limits).toEqual(expect.arrayContaining([expect.objectContaining({ rollingUnit: 'minute', value: 60 })]));
    vi.doUnmock('inquirer');
  });

  it('promptLimits: add then remove limit then done', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn().mockResolvedValue({ action: 'done' })
          // add
          .mockResolvedValueOnce({ action: 'add' })
          // metric + windowType = period
          .mockResolvedValueOnce({ metric: 'cost', windowType: 'period' })
          // period
          .mockResolvedValueOnce({ period: 'daily' })
          // value
          .mockResolvedValueOnce({ value: '50' })
          // remove
          .mockResolvedValueOnce({ action: 'remove' })
          // which to remove
          .mockResolvedValueOnce({ idx: 0 })
          // done
          .mockResolvedValueOnce({ action: 'done' })
          // pricing tiers done
          .mockResolvedValueOnce({ action: 'done' }),
      },
    }));
    await makeCmd().parseAsync(['node', 'model', 'edit', 'gpt-4o', '--interactive']);
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    const limits = putBody['limits'] as unknown[];
    expect(limits).toHaveLength(0);
    vi.doUnmock('inquirer');
  });

  it('promptLimits: remove choices label uses rolling branch (line 36)', async () => {
    // Add a rolling limit, then remove it — the choices map hits the rolling branch for the label
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn().mockResolvedValue({ action: 'done' })
          // add rolling limit
          .mockResolvedValueOnce({ action: 'add' })
          .mockResolvedValueOnce({ metric: 'calls', windowType: 'rolling' })
          .mockResolvedValueOnce({ rollingAmount: '5', rollingUnit: 'minute', value: '100' })
          // remove it (choices mapping hits rolling branch)
          .mockResolvedValueOnce({ action: 'remove' })
          .mockResolvedValueOnce({ idx: 0 })
          // done
          .mockResolvedValueOnce({ action: 'done' })
          // pricing tiers done
          .mockResolvedValueOnce({ action: 'done' }),
      },
    }));
    await makeCmd().parseAsync(['node', 'model', 'edit', 'gpt-4o', '--interactive']);
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    const limits = putBody['limits'] as unknown[];
    expect(limits).toHaveLength(0);
    vi.doUnmock('inquirer');
  });

  it('promptPricingTiers: add tier then done', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn().mockResolvedValue({ action: 'done' })
          // limits done
          .mockResolvedValueOnce({ action: 'done' })
          // tiers: add
          .mockResolvedValueOnce({ action: 'add' })
          // tier details
          .mockResolvedValueOnce({ metric: 'context_tokens', above: '200000', inputPerMillion: '7.5', outputPerMillion: '22.5' })
          // done
          .mockResolvedValueOnce({ action: 'done' }),
      },
    }));
    await makeCmd().parseAsync(['node', 'model', 'edit', 'gpt-4o', '--interactive']);
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    const cost = putBody as { pricingTiers?: unknown[] };
    expect(cost.pricingTiers).toHaveLength(1);
    vi.doUnmock('inquirer');
  });

  it('promptPricingTiers: add then remove tier then done', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn().mockResolvedValue({ action: 'done' })
          // limits done
          .mockResolvedValueOnce({ action: 'done' })
          // tiers: add
          .mockResolvedValueOnce({ action: 'add' })
          // tier details
          .mockResolvedValueOnce({ metric: 'context_tokens', above: '100000', inputPerMillion: '6', outputPerMillion: '18' })
          // remove
          .mockResolvedValueOnce({ action: 'remove' })
          // which to remove
          .mockResolvedValueOnce({ idx: 0 })
          // done
          .mockResolvedValueOnce({ action: 'done' }),
      },
    }));
    await makeCmd().parseAsync(['node', 'model', 'edit', 'gpt-4o', '--interactive']);
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    const cost = putBody as { pricingTiers?: unknown[] };
    // empty array → pricingTiers key omitted because tiers.length is 0
    expect(cost.pricingTiers).toBeUndefined();
    vi.doUnmock('inquirer');
  });
});

// ── model schedule / edit --pricing-schedule-json (ROUT-1326) ─────────────────

describe('routerly model schedule and price windows (ROUT-1326)', () => {
  const night = { label: 'night', from: '22:00', to: '24:00', timezone: 'Europe/Rome', inputPerMillion: 0.1, outputPerMillion: 0.4 }
  const withWindows = { ...baseModel, cost: { ...baseModel.cost, pricingSchedule: [night] }, currentPrice: { inputPerMillion: 0.1, outputPerMillion: 0.4, cachePerMillion: 0.01, window: 'night', nextChangeAt: '2026-12-10T00:00:00.000Z', next: { at: '2026-12-10T00:00:00.000Z', inputPerMillion: 5, outputPerMillion: 15, cachePerMillion: 2.5 } } }

  it('edit --pricing-schedule-json sends the windows and keeps the base price', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    const { err } = await run('edit', 'gpt-4o', '--pricing-schedule-json', JSON.stringify([night]));
    expect(err).toEqual([]);
    expect(mockApi.mock.calls[1]![2]).toMatchObject({ inputPerMillion: 5, outputPerMillion: 15, pricingSchedule: [night] });
  });

  it('edit --pricing-schedule-json [] removes the windows', async () => {
    mockApi.mockResolvedValueOnce([withWindows]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--pricing-schedule-json', '[]');
    expect(mockApi.mock.calls[1]![2]).toMatchObject({ pricingSchedule: [] });
  });

  it('edit without the flag does not send pricingSchedule (the service keeps the windows)', async () => {
    mockApi.mockResolvedValueOnce([withWindows]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--api-key', 'sk-new');
    expect(mockApi.mock.calls[1]![2]).not.toHaveProperty('pricingSchedule');
  });

  it('exits 1 on invalid JSON or a non-array', async () => {
    mockApi.mockResolvedValueOnce([baseModel]);
    expect((await run('edit', 'gpt-4o', '--pricing-schedule-json', '{bad}')).err.join(' ')).toContain('invalid JSON');
    mockApi.mockResolvedValueOnce([baseModel]);
    expect((await run('edit', 'gpt-4o', '--pricing-schedule-json', '{"a":1}')).err.join(' ')).toContain('must be a JSON array');
  });

  it('shows the API error as it is', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockRejectedValueOnce(new ApiError(400, 'timezone: not an IANA timezone'));
    const { err } = await run('edit', 'gpt-4o', '--pricing-schedule-json', JSON.stringify([{ ...night, timezone: 'Mars/Base' }]));
    expect(err.join(' ')).toContain('timezone: not an IANA timezone');
  });

  it('--reset pricingSchedule un-pins it and does not resend it', async () => {
    mockApi.mockResolvedValueOnce([{ ...withWindows, fieldOverrides: { pricingSchedule: true } }]).mockResolvedValueOnce({});
    await run('edit', 'gpt-4o', '--reset', 'pricingSchedule');
    const body = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    expect(body['fieldOverrides']).toEqual({ pricingSchedule: false });
    expect(body).not.toHaveProperty('pricingSchedule');
  });

  it('--price-untracked conflicts with --pricing-schedule-json', async () => {
    const { err } = await run('edit', 'gpt-4o', '--price-untracked', '--pricing-schedule-json', '[]');
    expect(err.join(' ')).toContain('--pricing-schedule-json');
  });

  it('schedule shows windows, the current price and the next change', async () => {
    mockApi.mockResolvedValueOnce([withWindows]);
    const { out } = await run('schedule', 'gpt-4o');
    const text = out.join('\n');
    expect(text).toContain('night');
    expect(text).toContain('Europe/Rome');
    expect(text).toContain('Current price: $0.1 in / $0.4 out per 1M / $0.01 cache (window: night)');
    expect(text).toContain('Next change: 2026-12-10T00:00:00.000Z');
    expect(text).toContain('Next price: $5 in / $15 out per 1M / $2.5 cache (base price)');
  });

  it('schedule: no windows, --json, untracked price and unknown model', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseModel, currentPrice: { inputPerMillion: 5, outputPerMillion: 15 } }]);
    expect((await run('schedule', 'gpt-4o')).out.join('\n')).toContain('No price windows');
    mockApi.mockResolvedValueOnce([withWindows]);
    expect(JSON.parse((await run('schedule', 'gpt-4o', '--json')).out.join('\n'))).toMatchObject({ id: 'gpt-4o', pricingSchedule: [night], currentPrice: { window: 'night' } });
    mockApi.mockResolvedValueOnce([{ id: 'x', provider: 'openai' }]);
    expect((await run('schedule', 'x')).out.join('\n')).toContain('No price tracked');
    mockApi.mockResolvedValueOnce([baseModel]);
    expect((await run('schedule', 'nope')).err.join(' ')).toContain('not found');
  });

  it('edit --interactive adds a window', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn().mockResolvedValue({ action: 'done' })
          .mockResolvedValueOnce({ action: 'done' }) // limits
          .mockResolvedValueOnce({ action: 'done' }) // tiers
          .mockResolvedValueOnce({ action: 'add' })
          .mockResolvedValueOnce({ label: 'night', days: 'mon, tue', from: '22:00', to: '24:00', timezone: 'Europe/Rome', inputPerMillion: '0.1', outputPerMillion: '0.4', cachePerMillion: '' }),
      },
    }));
    await makeCmd().parseAsync(['node', 'model', 'edit', 'gpt-4o', '--interactive']);
    expect(mockApi.mock.calls[1]![2]).toMatchObject({ pricingSchedule: [{ label: 'night', days: ['mon', 'tue'], from: '22:00', to: '24:00', timezone: 'Europe/Rome', inputPerMillion: 0.1, outputPerMillion: 0.4 }] });
    vi.doUnmock('inquirer');
  });
});

// ── model add --interactive ───────────────────────────────────────────────────

describe('routerly model add --interactive', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('runs promptLimits and promptPricingTiers (both done immediately)', async () => {
    mockApi.mockResolvedValue({});
    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          // limits done
          .mockResolvedValueOnce({ action: 'done' })
          // tiers done
          .mockResolvedValueOnce({ action: 'done' }),
      },
    }));
    await makeCmd().parseAsync(['node', 'model', 'add', '--id', 'gpt-4o', '--provider', 'openai', '--interactive']);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/models', expect.any(Object));
    vi.doUnmock('inquirer');
  });

  it('promptLimits: add period limit then done', async () => {
    mockApi.mockResolvedValue({});
    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ action: 'add' })
          .mockResolvedValueOnce({ metric: 'cost', windowType: 'period' })
          .mockResolvedValueOnce({ period: 'weekly' })
          .mockResolvedValueOnce({ value: '20' })
          .mockResolvedValueOnce({ action: 'done' })
          .mockResolvedValueOnce({ action: 'done' }),
      },
    }));
    await makeCmd().parseAsync(['node', 'model', 'add', '--id', 'gpt-4o', '--provider', 'openai', '--interactive']);
    const body = mockApi.mock.calls[0]![2] as Record<string, unknown>;
    const limits = body['limits'] as Array<{ period: string; value: number }>;
    expect(limits).toHaveLength(1);
    expect(limits[0]!.period).toBe('weekly');
    vi.doUnmock('inquirer');
  });

  it('promptLimits validate: rejects non-number value for period limit', async () => {
    mockApi.mockResolvedValue({});
    let capturedValidate: ((v: string) => boolean | string) | undefined;
    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ action: 'add' })
          .mockResolvedValueOnce({ metric: 'cost', windowType: 'period' })
          .mockResolvedValueOnce({ period: 'monthly' })
          .mockImplementationOnce(async (qs: Array<{ validate?: (v: string) => boolean | string }>) => {
            capturedValidate = qs[0]?.validate;
            return { value: '100' };
          })
          .mockResolvedValueOnce({ action: 'done' })
          .mockResolvedValueOnce({ action: 'done' }),
      },
    }));
    await makeCmd().parseAsync(['node', 'model', 'add', '--id', 'gpt-4o', '--provider', 'openai', '--interactive']);
    expect(capturedValidate).toBeDefined();
    expect(capturedValidate!('abc')).not.toBe(true);
    expect(capturedValidate!('50')).toBe(true);
    vi.doUnmock('inquirer');
  });

  it('promptLimits validate: rejects non-integer for rollingAmount', async () => {
    mockApi.mockResolvedValue({});
    let capturedValidate: ((v: string) => boolean | string) | undefined;
    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ action: 'add' })
          .mockResolvedValueOnce({ metric: 'calls', windowType: 'rolling' })
          .mockImplementationOnce(async (qs: Array<{ validate?: (v: string) => boolean | string }>) => {
            capturedValidate = qs[0]?.validate;
            return { rollingAmount: '1', rollingUnit: 'hour', value: '100' };
          })
          .mockResolvedValueOnce({ action: 'done' })
          .mockResolvedValueOnce({ action: 'done' }),
      },
    }));
    await makeCmd().parseAsync(['node', 'model', 'add', '--id', 'gpt-4o', '--provider', 'openai', '--interactive']);
    expect(capturedValidate).toBeDefined();
    expect(capturedValidate!('not-int')).not.toBe(true);
    expect(capturedValidate!('5')).toBe(true);
    vi.doUnmock('inquirer');
  });

  it('promptPricingTiers validate: rejects non-number for above', async () => {
    mockApi.mockResolvedValue({});
    let capturedValidate: ((v: string) => boolean | string) | undefined;
    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          // limits done
          .mockResolvedValueOnce({ action: 'done' })
          // tiers: add
          .mockResolvedValueOnce({ action: 'add' })
          // tier details — capture validate on 'above'
          .mockImplementationOnce(async (qs: Array<{ name: string; validate?: (v: string) => boolean | string }>) => {
            const aboveQ = qs.find(q => q.name === 'above');
            capturedValidate = aboveQ?.validate;
            return { metric: 'context_tokens', above: '200000', inputPerMillion: '7', outputPerMillion: '20' };
          })
          // done
          .mockResolvedValueOnce({ action: 'done' }),
      },
    }));
    await makeCmd().parseAsync(['node', 'model', 'add', '--id', 'gpt-4o', '--provider', 'openai', '--interactive']);
    expect(capturedValidate).toBeDefined();
    expect(capturedValidate!('bad')).not.toBe(true);
    expect(capturedValidate!('200000')).toBe(true);
    vi.doUnmock('inquirer');
  });

  it('promptPricingTiers validate: covers inputPerMillion and outputPerMillion validates', async () => {
    mockApi.mockResolvedValue({});
    const capturedValidates: Array<{ name: string; fn: (v: string) => boolean | string }> = [];
    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          // limits done
          .mockResolvedValueOnce({ action: 'done' })
          // tiers: add
          .mockResolvedValueOnce({ action: 'add' })
          // capture all validates in tier details prompt
          .mockImplementationOnce(async (qs: Array<{ name: string; validate?: (v: string) => boolean | string }>) => {
            for (const q of qs) {
              if (q.validate) capturedValidates.push({ name: q.name, fn: q.validate });
            }
            return { metric: 'context_tokens', above: '100000', inputPerMillion: '6', outputPerMillion: '18' };
          })
          // done
          .mockResolvedValueOnce({ action: 'done' }),
      },
    }));
    await makeCmd().parseAsync(['node', 'model', 'add', '--id', 'gpt-4o', '--provider', 'openai', '--interactive']);
    // 3 validates: above, inputPerMillion, outputPerMillion
    expect(capturedValidates.length).toBe(3);
    const inputV = capturedValidates.find(v => v.name === 'inputPerMillion')!;
    const outputV = capturedValidates.find(v => v.name === 'outputPerMillion')!;
    expect(inputV.fn('bad')).not.toBe(true);
    expect(inputV.fn('6.5')).toBe(true);
    expect(outputV.fn('not-num')).not.toBe(true);
    expect(outputV.fn('18')).toBe(true);
    vi.doUnmock('inquirer');
  });

  it('promptLimits validate: rolling value validate (line 60) — rejects non-number', async () => {
    mockApi.mockResolvedValue({});
    const capturedValidates: Array<{ fn: (v: string) => boolean | string }> = [];
    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ action: 'add' })
          .mockResolvedValueOnce({ metric: 'cost', windowType: 'rolling' })
          // rolling prompt: rollingAmount (validate: isNaN(parseInt)), rollingUnit (list, no validate), value (validate: isNaN(parseFloat))
          .mockImplementationOnce(async (qs: Array<{ validate?: (v: string) => boolean | string }>) => {
            for (const q of qs) if (q.validate) capturedValidates.push({ fn: q.validate });
            return { rollingAmount: '1', rollingUnit: 'day', value: '50' };
          })
          .mockResolvedValueOnce({ action: 'done' })
          .mockResolvedValueOnce({ action: 'done' }),
      },
    }));
    await makeCmd().parseAsync(['node', 'model', 'add', '--id', 'gpt-4o', '--provider', 'openai', '--interactive']);
    // 2 validates: rollingAmount + value
    expect(capturedValidates.length).toBe(2);
    const valueValidate = capturedValidates[1]!;
    expect(valueValidate.fn('abc')).not.toBe(true);
    expect(valueValidate.fn('50.5')).toBe(true);
    vi.doUnmock('inquirer');
  });
});

// ── model discover ────────────────────────────────────────────────────────────

describe('routerly model discover', () => {
  it('prints a table of all catalog models', async () => {
    mockApi.mockResolvedValue(catalogFixture);
    const { out } = await run('discover');
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/models/catalog');
    expect(out.join('\n')).toContain('gpt-4o');
    expect(out.join('\n')).toContain('openai');
    expect(out.join('\n')).toContain('anthropic');
  });

  it('marks configured models with a star', async () => {
    mockApi.mockResolvedValue(catalogFixture);
    const { out } = await run('discover');
    expect(out.join('\n')).toContain('★');
  });

  it('filters by --provider', async () => {
    mockApi.mockResolvedValue(catalogFixture);
    const { out } = await run('discover', '--provider', 'anthropic');
    expect(out.join('\n')).toContain('claude-sonnet-4-5');
    expect(out.join('\n')).not.toContain('gpt-4o');
  });

  it('filter is case-insensitive', async () => {
    mockApi.mockResolvedValue(catalogFixture);
    const { out } = await run('discover', '--provider', 'ANTHROPIC');
    expect(out.join('\n')).toContain('claude-sonnet-4-5');
    expect(out.join('\n')).not.toContain('gpt-4o');
  });

  it('outputs JSON with --json flag', async () => {
    mockApi.mockResolvedValue(catalogFixture);
    const { out } = await run('discover', '--json');
    const parsed = JSON.parse(out.join('\n')) as unknown[];
    expect(Array.isArray(parsed)).toBe(true);
  });

  it('shows free/local label for ollama models', async () => {
    mockApi.mockResolvedValue(catalogFixture);
    const { out } = await run('discover');
    expect(out.join('\n')).toContain('free/local');
  });

  it('labels a zero-priced model free/local even without explicit local flag', async () => {
    mockApi.mockResolvedValue([{
      id: 'free-model', provider: 'custom', name: 'Free', contextWindow: 8192,
      modalities: ['text'], pricing: { inputPer1kTokens: 0, outputPer1kTokens: 0 }, isConfigured: false,
    }]);
    const { out } = await run('discover');
    expect(out.join('\n')).toContain('free/local');
  });

  it('shows dollar price for paid models', async () => {
    mockApi.mockResolvedValue([{
      id: 'gpt-4o', provider: 'openai', name: 'GPT-4o', contextWindow: 128000,
      modalities: ['text'], pricing: { inputPer1kTokens: 0.005, outputPer1kTokens: 0.015 }, isConfigured: false,
    }]);
    const { out } = await run('discover');
    expect(out.join('\n')).toContain('$0.005');
  });

  it('prints fallback message when catalog returns 404', async () => {
    mockApi.mockRejectedValue(new ApiError(404, 'Not Found'));
    const { out } = await run('discover');
    expect(out.join(' ')).toContain('not available');
  });

  it('exits 1 on non-404 error', async () => {
    mockApi.mockRejectedValue(new Error('boom'));
    const { err } = await run('discover');
    expect(err.join(' ')).toContain('boom');
  });

  it('prints no-models message when filter yields no results', async () => {
    mockApi.mockResolvedValue(catalogFixture);
    const { out } = await run('discover', '--provider', 'nonexistent');
    expect(out.join(' ')).toContain('No models found');
  });

  it('formats large contextWindow as M', async () => {
    mockApi.mockResolvedValue([{
      id: 'gemini-1.5', provider: 'google', name: 'Gemini 1.5', contextWindow: 2_000_000,
      modalities: ['text'], pricing: { inputPer1kTokens: 0.001, outputPer1kTokens: 0.002 }, isConfigured: false,
    }]);
    const { out } = await run('discover');
    expect(out.join('\n')).toMatch(/\dM/);
  });

  it('formats contextWindow below 1M as k', async () => {
    mockApi.mockResolvedValue([{
      id: 'small-model', provider: 'ollama', name: 'Small', contextWindow: 8192,
      modalities: ['text'], pricing: { inputPer1kTokens: 0, outputPer1kTokens: 0 }, local: true, isConfigured: false,
    }]);
    const { out } = await run('discover');
    expect(out.join('\n')).toMatch(/\dk/);
  });

  it('prints count footer', async () => {
    mockApi.mockResolvedValue(catalogFixture);
    const { out } = await run('discover');
    expect(out.join('\n')).toContain('models shown');
  });

  it('uses singular "model" for a single result', async () => {
    mockApi.mockResolvedValue([catalogFixture[0]]);
    const { out } = await run('discover');
    // singular: "1 model shown"
    expect(out.join('\n')).toMatch(/1 model shown/);
  });
});

// ── model enable / disable / edit --reset (ROUT-437) ──────────────────────────

describe('routerly model enable/disable', () => {
  const instances = [
    { id: 'openai/a', connectionId: 'c1', isNew: true, enabled: false },
    { id: 'openai/b', connectionId: 'c1', enabled: false },
    { id: 'other/x', connectionId: 'c2', isNew: true, enabled: false },
  ];

  it('enables explicit ids via POST /api/models/state', async () => {
    mockApi.mockResolvedValueOnce({ models: [] });
    const { out } = await run('enable', 'openai/a', 'openai/b');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/models/state', { ids: ['openai/a', 'openai/b'], enabled: true });
    expect(out.join(' ')).toContain('2 models enabled');
  });

  it('--connection --new targets only new models of that connection (label resolved)', async () => {
    mockApi
      .mockResolvedValueOnce([{ id: 'c1', label: 'openai' }, { id: 'c2', label: 'other' }])
      .mockResolvedValueOnce(instances)
      .mockResolvedValueOnce({ models: [] });
    await run('enable', '--connection', 'openai', '--new');
    expect(mockApi).toHaveBeenLastCalledWith('POST', '/api/models/state', { ids: ['openai/a'], enabled: true });
  });

  it('--new skips a new model the provider does not offer (ROUT-862)', async () => {
    mockApi
      .mockResolvedValueOnce([{ id: 'c1', label: 'openai' }])
      .mockResolvedValueOnce([...instances, { id: 'openai/gone', connectionId: 'c1', isNew: true, enabled: false, unavailable: 'not_offered' }])
      .mockResolvedValueOnce({ models: [] });
    await run('enable', '--connection', 'openai', '--new');
    expect(mockApi).toHaveBeenLastCalledWith('POST', '/api/models/state', { ids: ['openai/a'], enabled: true });
  });

  it('disable --connection targets every model of the connection', async () => {
    mockApi
      .mockResolvedValueOnce([{ id: 'c1', label: 'openai' }])
      .mockResolvedValueOnce(instances)
      .mockResolvedValueOnce({ models: [] });
    await run('disable', '--connection', 'c1');
    expect(mockApi).toHaveBeenLastCalledWith('POST', '/api/models/state', { ids: ['openai/a', 'openai/b'], enabled: false });
  });

  it('--new without --connection exits 1', async () => {
    const { err } = await run('enable', '--new');
    expect(err.join(' ')).toContain('--new needs --connection');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('no ids and no --connection exits 1', async () => {
    const { err } = await run('enable');
    expect(err.join(' ')).toContain('Give model ids');
  });

  it('prints an API error to stderr', async () => {
    mockApi.mockRejectedValueOnce(new ApiError(404, 'Unknown model(s): zz'));
    const { err } = await run('disable', 'zz');
    expect(err.join(' ')).toContain('404');
  });

  it('--json output parses', async () => {
    mockApi.mockResolvedValueOnce({ models: [] });
    const { out } = await run('enable', 'openai/a', '--json');
    expect(JSON.parse(out.join('\n'))).toEqual({ ids: ['openai/a'], enabled: true });
  });
});

describe('routerly model edit --reset', () => {
  it('un-pins the given fields and keeps other pins', async () => {
    const pinned = { ...baseModel, fieldOverrides: { inputPerMillion: true, contextWindow: true } };
    mockApi.mockResolvedValueOnce([pinned]).mockResolvedValueOnce(pinned);
    await run('edit', 'gpt-4o', '--reset', 'inputPerMillion');
    const body = mockApi.mock.calls[1]![2] as { fieldOverrides: Record<string, boolean> };
    expect(body.fieldOverrides).toEqual({ inputPerMillion: false, contextWindow: true });
  });

  it('does not resend the existing value of a reset field', async () => {
    const pinned = { ...baseModel, cost: { inputPerMillion: 9.99, outputPerMillion: 1 }, fieldOverrides: { inputPerMillion: true } };
    mockApi.mockResolvedValueOnce([pinned]).mockResolvedValueOnce(pinned);
    await run('edit', 'gpt-4o', '--reset', 'inputPerMillion');
    const body = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    expect(body).not.toHaveProperty('inputPerMillion');
    expect(body.outputPerMillion).toBe(1);
  });

  it('rejects an unknown field before any call', async () => {
    const { err } = await run('edit', 'gpt-4o', '--reset', 'bogus');
    expect(err.join(' ')).toContain('unknown field "bogus"');
    expect(mockApi).not.toHaveBeenCalled();
  });
});

describe('model conformance', () => {
  const result = (status: 'conformant' | 'limited') => ({
    verifiedAt: '2026-11-11T10:00:00.000Z', status, verified: {},
    cases: [{ id: 'basic-chat', status: 'pass', durationMs: 5 }, { id: 'tool-call', status: status === 'limited' ? 'fail' : 'pass', detail: '400 bad schema', durationMs: 7 }],
  });

  it('POSTs the run and prints the table', async () => {
    mockApi.mockResolvedValueOnce(result('conformant'));
    const { out } = await run('conformance', 'gpt-4o');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/models/gpt-4o/conformance');
    expect(out.join('\n')).toContain('basic-chat');
  });

  it('--json prints parseable JSON and exits 1 when limited', async () => {
    mockApi.mockResolvedValueOnce(result('limited'));
    const { out } = await run('conformance', 'gpt-4o', '--json');
    expect(JSON.parse(out.join('\n')).status).toBe('limited');
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
  });

  it('reports API errors on stderr', async () => {
    mockApi.mockRejectedValueOnce(new ApiError(403, 'Forbidden'));
    const { err } = await run('conformance', 'gpt-4o');
    expect(err.join('\n')).toContain('Forbidden');
  });

  it('list shows unverified for a model without a result and the date for one with', async () => {
    mockApi.mockResolvedValueOnce([
      { id: 'a', provider: 'openai', endpoint: '', cost: {} },
      { id: 'b', provider: 'openai', endpoint: '', cost: {}, conformance: result('limited') },
    ]).mockResolvedValueOnce([]);
    const { out } = await run('list');
    const text = out.join('\n');
    expect(text).toContain('unverified');
    expect(text).toContain('limited 2026-11-11');
  });
});

describe('model limits (ROUT-683)', () => {
  it('prints remaining quota, reset time and source', async () => {
    mockApi.mockResolvedValueOnce([{ metric: 'calls', window: 'session 5h', value: 10, current: 4, remaining: 6, resetsAt: '2026-01-01T14:00:00.000Z', source: 'estimated' }]);
    const { out } = await run('limits', 'claude');
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/models/claude/limits');
    const text = out.join('\n');
    expect(text).toContain('session 5h');
    expect(text).toContain('2026-01-01T14:00:00.000Z');
    expect(text).toContain('estimated');
  });

  it('distinguishes provider data from estimates and shows the catalog reference', async () => {
    mockApi.mockResolvedValueOnce([
      { metric: 'calls', window: 'session 5h (unified-5h)', value: 100, current: 42, remaining: 58, resetsAt: '2026-01-01T14:00:00.000Z', source: 'provider', scope: 'global' },
      { metric: 'provider_units', window: 'monthly', value: 300, current: 20, remaining: 280, source: 'estimated', reference: 'https://docs.example/plans' },
    ]);
    const { out } = await run('limits', 'claude');
    const text = out.join('\n');
    expect(text).toContain('provider');
    expect(text).toContain('estimated');
    expect(text).toContain('https://docs.example/plans');
  });

  it('wizard: provider_units session limit asks units, sharing and provider window', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn().mockResolvedValue({ action: 'done' })
          .mockResolvedValueOnce({ action: 'add' })
          .mockResolvedValueOnce({ metric: 'provider_units', windowType: 'session' })
          .mockResolvedValueOnce({ sessionHours: '5', value: '45' })
          .mockResolvedValueOnce({ unitsPerCall: '2', global: true, providerWindow: 'unified-5h' })
          .mockResolvedValueOnce({ providerMaxPercent: '' })
          .mockResolvedValueOnce({ action: 'done' })
          .mockResolvedValueOnce({ action: 'done' }),
      },
    }));
    await makeCmd().parseAsync(['node', 'model', 'edit', 'gpt-4o', '--interactive']);
    const putBody = mockApi.mock.calls[1]![2] as Record<string, unknown>;
    expect(putBody['limits']).toEqual(expect.arrayContaining([{ metric: 'provider_units', windowType: 'session', sessionHours: 5, value: 45, unitsPerCall: 2, scope: 'global', providerWindow: 'unified-5h' }]));
    vi.doUnmock('inquirer');
  });
});

describe('model limits: origin and staleness (ROUT-1397)', () => {
  const row = { metric: 'calls', window: 'session 5h', value: 100, current: 42, remaining: 58 };

  it('names where the value came from, and says when it is stale', async () => {
    mockApi.mockResolvedValueOnce([
      { ...row, source: 'provider', quotaSource: 'header' },
      { ...row, source: 'estimated', quotaSource: 'measured', stale: true },
    ]);
    const text = (await run('limits', 'claude')).out.join('\n');
    expect(text).toContain('header');
    expect(text).toContain('measured (stale)');
    expect(text).not.toContain('estimated');
  });
});

describe('model limits: providerMaxPercent (ROUT-1378)', () => {
  const limit = { metric: 'calls', windowType: 'session', sessionHours: 5, value: 100, providerWindow: 'unified-5h', providerMaxPercent: 90 };

  it('wizard asks the ceiling after the provider window', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn().mockResolvedValue({ action: 'done' })
          .mockResolvedValueOnce({ action: 'add' })
          .mockResolvedValueOnce({ metric: 'calls', windowType: 'session' })
          .mockResolvedValueOnce({ sessionHours: '5', value: '100' })
          .mockResolvedValueOnce({ global: false, providerWindow: 'unified-5h' })
          .mockResolvedValueOnce({ providerMaxPercent: '90' }),
      },
    }));
    await makeCmd().parseAsync(['node', 'model', 'edit', 'gpt-4o', '--interactive']);
    expect((mockApi.mock.calls[1]![2] as Record<string, unknown>)['limits']).toEqual(expect.arrayContaining([limit]));
    vi.doUnmock('inquirer');
  });

  it('--limits-json sends the field unchanged', async () => {
    mockApi.mockResolvedValueOnce([baseModel]).mockResolvedValueOnce({});
    await makeCmd().parseAsync(['node', 'model', 'edit', 'gpt-4o', '--limits-json', JSON.stringify([limit])]);
    expect((mockApi.mock.calls[1]![2] as Record<string, unknown>)['limits']).toEqual([limit]);
  });

  it('show prints where the limit stops', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseModel, limits: [limit] }]);
    const { out } = await run('show', 'gpt-4o');
    expect(out.join('\n')).toContain('stop at 90% of unified-5h');
  });
});

describe('model test (ROUT-244, ROUT-862)', () => {
  afterEach(() => { process.exitCode = undefined; });

  it('POSTs the bulk probe and prints ok with latency', async () => {
    mockApi.mockResolvedValueOnce({ results: [{ id: 'typesafe/jev-latest', ok: true, latencyMs: 364 }] });
    const { out } = await run('test', 'typesafe/jev-latest');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/models/test', { ids: ['typesafe/jev-latest'] });
    expect(out.join('\n')).toContain('ok (364 ms)');
  });

  it('prints a readable reason first and the raw provider text only as detail; exits 1 on failure', async () => {
    mockApi.mockResolvedValueOnce({ results: [{ id: 'openai/x', ok: false, latencyMs: 80, code: 'auth_failed', detail: 'TypeSafe 401: invalid api key' }] });
    const { out } = await run('test', 'openai/x');
    expect(out.join('\n')).toMatch(/refused the credentials \(TypeSafe 401/);
    expect(process.exitCode).toBe(1);
  });

  it('a not-testable kind is reported with its kind and is not a failure', async () => {
    mockApi.mockResolvedValueOnce({ results: [{ id: 'openai/gpt-realtime', ok: false, latencyMs: 0, code: 'not_testable', kind: 'realtime' }] });
    const { out } = await run('test', 'openai/gpt-realtime');
    expect(out.join('\n')).toContain('openai/gpt-realtime [realtime]: not testable');
    expect(process.exitCode).toBeUndefined();
  });

  it('prints what the test disabled and the connection whose every model answered 404, and puts both in --json', async () => {
    mockApi.mockResolvedValueOnce({ results: [{ id: 'openai/gone', ok: false, latencyMs: 80, code: 'model_not_offered', missing: true }], marked: ['openai/gone'], endpointSuspect: ['omni'] });
    const { out } = await run('test', 'openai/gone');
    expect(out.join('\n')).toContain('Disabled by the test (unavailable): openai/gone');
    expect(out.join('\n')).toContain('Every model of "omni" answers 404');
    mockApi.mockResolvedValueOnce({ results: [], marked: ['openai/gone'], endpointSuspect: [] });
    const j = await run('test', 'openai/gone', '--json');
    expect(JSON.parse(j.out.join('\n'))).toMatchObject({ marked: ['openai/gone'], endpointSuspect: [] });
  });

  it('--connection tests every instance of the connection that is not unavailable, in one call', async () => {
    mockApi
      .mockResolvedValueOnce([{ id: 'c1', label: 'openai' }])
      .mockResolvedValueOnce([
        { id: 'openai/a', connectionId: 'c1' },
        { id: 'openai/gone', connectionId: 'c1', unavailable: 'not_offered' },
        { id: 'other/b', connectionId: 'c2' },
      ])
      .mockResolvedValueOnce({ results: [{ id: 'openai/a', ok: true, latencyMs: 10 }] });
    const { out } = await run('test', '--connection', 'openai');
    expect(mockApi).toHaveBeenLastCalledWith('POST', '/api/models/test', { ids: ['openai/a'] });
    expect(out.join('\n')).toContain('openai/a: ok');
  });

  it('requires ids or --connection', async () => {
    const { err } = await run('test');
    expect(err.join('\n')).toContain('Give model ids or --connection');
  });

  it('show tells that a decision model is not a chat model and shares text with the provider', async () => {
    mockApi.mockResolvedValueOnce([{ id: 'typesafe/jev-latest', name: 'jev', provider: 'typesafe', endpoint: 'https://api.typesafe.ai/v1', cost: {}, capabilities: { decision: true } }]);
    mockApi.mockResolvedValue([]);
    const { out } = await run('show', 'typesafe/jev-latest');
    expect(out.join('\n')).toMatch(/Kind\s+decision model/);
  });
});

describe('routerly model --capabilities decision (ROUT-1105)', () => {
  it('declares a chat model as decision model and clears it with decision=false', () => {
    expect(parseCapabilitiesOpt('decision')).toEqual({ decision: true });
    expect(parseCapabilitiesOpt('json,decision=false')).toEqual({ json: true, decision: false });
  });
});

describe('routerly model --kind (ROUT-1106)', () => {
  const emb = { ...baseModel, id: 'text-embedding-3-small', kind: 'embedding', capabilities: { embedding: true } };
  const dec = { ...baseModel, id: 'judge', kind: 'decision', capabilities: { decision: true } };

  it('model add --kind sends kind and prints the kind the service answered', async () => {
    mockApi.mockResolvedValue({ ...baseModel, id: 'my-vectors', kind: 'embedding' });
    const { out } = await run('add', '--id', 'my-vectors', '--provider', 'custom', '--endpoint', 'https://x.test/v1', '--kind', 'embedding');
    const post = mockApi.mock.calls.find(c => c[0] === 'POST' && c[1] === '/api/models');
    expect(post?.[2]).toMatchObject({ id: 'my-vectors', kind: 'embedding' });
    expect(out.join('\n')).toContain('Kind: embedding');
  });

  it('model add without --kind sends no kind', async () => {
    mockApi.mockResolvedValue({ ...baseModel });
    await run('add', '--id', 'gpt-4o', '--provider', 'openai', '--api-key', 'k');
    const post = mockApi.mock.calls.find(c => c[0] === 'POST' && c[1] === '/api/models');
    expect(post?.[2]).not.toHaveProperty('kind');
  });

  it('model add --kind refuses a value outside chat, embedding, decision before calling the API', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await run('add', '--id', 'x', '--provider', 'openai', '--kind', 'image');
    const written = stderr.mock.calls.map(c => String(c[0])).join('');
    stderr.mockRestore();
    expect(mockApi).not.toHaveBeenCalledWith('POST', '/api/models', expect.anything());
    expect(written).toMatch(/chat, embedding, decision/);
  });

  it('model edit --kind sends kind and prints the in-use warning', async () => {
    mockApi.mockImplementation(async (method: string) => method === 'GET' ? [baseModel] : { ...baseModel, kind: 'embedding', warnings: [{ code: 'kind_changed_in_use', message: 'The model is used by: Main' }] });
    const { out } = await run('edit', 'gpt-4o', '--kind', 'embedding');
    const put = mockApi.mock.calls.find(c => c[0] === 'PUT');
    expect(put?.[2]).toMatchObject({ kind: 'embedding' });
    expect(out.join('\n')).toContain('used by: Main');
  });

  it('model list --kind filters on the kind the service answers; the Type column shows it', async () => {
    mockApi.mockImplementation(async (_m: string, url: string) => url === '/api/models' ? [baseModel, emb, dec] : []);
    const { out } = await run('list', '--kind', 'embedding');
    const text = out.join('\n');
    expect(text).toContain('text-embedding-3-small');
    expect(text).not.toContain('judge');
    expect(text).not.toMatch(/gpt-4o\s/);
    expect(text).toContain('Type');
  });

  it('model show prints a Kind line for every kind', async () => {
    mockApi.mockResolvedValue([emb]);
    expect((await run('show', 'text-embedding-3-small')).out.join('\n')).toMatch(/Kind\s+embedding model/);
    mockApi.mockResolvedValue([{ ...baseModel, kind: 'chat' }]);
    expect((await run('show', 'gpt-4o')).out.join('\n')).toMatch(/Kind\s+chat model/);
  });

  it('model discover shows the Type of each catalog entry', async () => {
    mockApi.mockResolvedValue([{ ...catalogFixture[0], kind: 'chat' }, { id: 'text-embedding-3-small', provider: 'openai', name: 'e', contextWindow: 8191, pricing: null, isConfigured: false, kind: 'embedding' }]);
    const text = (await run('discover')).out.join('\n');
    expect(text).toContain('Type');
    expect(text).toMatch(/text-embedding-3-small.*embedding/);
  });
});

describe('model reasoning (ROUT-1327)', () => {
  const eff = (o: object = {}) => ({ supported: true, levels: ['low', 'medium', 'high'], origin: 'detected', default: false, defaultLevel: null, defaultOrigin: 'unset', storedIgnored: false, ...o });
  const m = (e: object, caps?: object) => ({ ...baseModel, id: 'ollama/q', capabilities: caps, effective: eff(e) });
  const puts = () => mockApi.mock.calls.filter(c => c[0] === 'PUT');

  it('show prints support, levels, default and origins', async () => {
    mockApi.mockResolvedValue([m({ default: true, defaultLevel: 'high', defaultOrigin: 'manual' })]);
    const { out } = await run('show', 'ollama/q');
    const t = out.join('\n');
    expect(t).toContain('supported');
    expect(t).toContain('low, medium, high');
    expect(t).toMatch(/on, level high.*manual/);
  });

  it('list shows not detected when unknown', async () => {
    mockApi.mockResolvedValue([m({ supported: null, levels: null, origin: 'unset' })]);
    const { out } = await run('list');
    expect(out.join('\n')).toContain('not detected');
  });

  it('edit --thinking-level keeps other capabilities and the on/off state', async () => {
    mockApi.mockImplementation(async (method: string) => method === 'GET' ? [m({}, { vision: true })] : {});
    await run('edit', 'ollama/q', '--thinking-level', 'high');
    expect(puts()[0]![2].capabilities).toEqual({ vision: true, thinking: false, thinkingLevel: 'high' });
  });

  it('edit --thinking on is refused when the model does not reason', async () => {
    mockApi.mockImplementation(async (method: string) => method === 'GET' ? [m({ supported: false, levels: null })] : {});
    const { err } = await run('edit', 'ollama/q', '--thinking', 'on');
    expect(err.join('\n')).toContain('does not reason');
    expect(puts()).toHaveLength(0);
  });

  it('edit refuses a level the model does not offer', async () => {
    mockApi.mockImplementation(async (method: string) => method === 'GET' ? [m({ levels: ['low'] })] : {});
    const { err } = await run('edit', 'ollama/q', '--thinking-level', 'high');
    expect(err.join('\n')).toContain('not offered');
  });

  it('detect posts and prints; 403 is readable', async () => {
    mockApi.mockResolvedValueOnce({ changed: true, detected: {}, effective: eff() });
    const ok = await run('detect', 'ollama/q');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/models/ollama%2Fq/detect');
    expect(ok.out.join('\n')).toContain('supported');
    const { ApiError } = await import('../api.js');
    mockApi.mockRejectedValueOnce(new ApiError(403, 'Forbidden'));
    const bad = await run('detect', 'ollama/q');
    expect(bad.err.join('\n')).toContain('model:write');
  });
});

// ── subscription models (ROUT-1147) ───────────────────────────────────────────

describe('subscription models', () => {
  const sub = { ...baseModel, id: 'anthropic-oauth/sonnet', provider: 'anthropic-oauth', billing: 'subscription', cost: { inputPerMillion: 0, outputPerMillion: 0 } };

  it('list says subscription, never $0; a free local model keeps $0', async () => {
    mockApi.mockResolvedValue([sub, { ...baseModel, id: 'llama3', provider: 'ollama', cost: { inputPerMillion: 0, outputPerMillion: 0 } }]);
    const lines = (await run('list')).out.join('\n').split('\n');
    const subRow = lines.find(l => l.includes('anthropic-oauth/sonnet'))!;
    expect(subRow).toContain('subscription');
    expect(subRow).not.toContain('$0');
    expect(lines.find(l => l.includes('llama3'))).toContain('$0');
  });

  it('show says subscription and that calls are not billed per token', async () => {
    mockApi.mockResolvedValue([sub]);
    const text = (await run('show', sub.id)).out.join('\n');
    expect(text).toContain('subscription');
    expect(text).toContain('Calls are not billed per token (included in subscription)');
    expect(text).not.toContain('$0');
  });

  it('discover shows subscription in both price cells', async () => {
    mockApi.mockResolvedValue([{ ...catalogFixture[0]!, id: 'sub-model', billing: 'subscription', pricing: { inputPer1kTokens: 0, outputPer1kTokens: 0 } }]);
    const row = (await run('discover')).out.join('\n').split('\n').find(l => l.includes('sub-model'))!;
    expect(row.match(/subscription/g)).toHaveLength(2);
    expect(row).not.toContain('free/local');
  });

  it('a role without model:read gets the same refusal as before', async () => {
    mockApi.mockRejectedValue(new ApiError(403, 'Forbidden: missing permission model:read'));
    expect((await run('list')).err.join('\n')).toContain('model:read');
  });
});
