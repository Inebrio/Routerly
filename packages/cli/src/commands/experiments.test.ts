import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

const { mockApi } = vi.hoisted(() => ({
  mockApi: vi.fn(),
}));

vi.mock('../api.js', () => ({
  api: mockApi,
  ApiError: class ApiError extends Error {
    status: number;
    code: string | undefined;
    constructor(status: number, message: string, code?: string) {
      super(message);
      this.status = status;
      this.code = code;
      this.name = 'ApiError';
    }
  },
}));

vi.mock('../store.js', () => ({
  getCurrentAccount: vi.fn().mockResolvedValue({
    alias: 'test',
    serverUrl: 'http://localhost:3000',
    email: 'admin@example.com',
    token: 'jwt-test',
    expiresAt: Date.now() + 3_600_000,
  }),
}));

import { makeExperimentsCommand } from './experiments.js';
import { STICKY_KEYS } from '@routerly/shared';
import type { ExperimentConfig, ExperimentMetrics, RouterConfig } from '@routerly/shared';

afterEach(() => vi.clearAllMocks());

function makeCmd() {
  const cmd = makeExperimentsCommand();
  cmd.exitOverride();
  return cmd;
}

/** Collects everything the command printed, so a whole table can be asserted at once. */
function capture(): string[] {
  const lines: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
  return lines;
}

function expectExit(): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
}

const routers: RouterConfig[] = [
  { id: 'p-cheap', name: 'cheap-api', models: [], timeoutMs: 2000, autoRouting: true, tokens: [], members: [], policies: [] },
  { id: 'p-premium', name: 'premium-api', models: [], timeoutMs: 2000, autoRouting: true, tokens: [], members: [], policies: [] },
];

const experiment: ExperimentConfig = {
  id: 'exp-1',
  name: 'Cheap vs premium',
  description: 'Which arm answers well enough',
  rotation: 'sticky',
  stickyKey: 'end-user',
  variants: [
    { id: 'v-a', routerId: 'p-cheap', name: 'Cheap' },
    { id: 'v-b', routerId: 'p-premium' },
  ],
  tokens: [
    { id: 't-1', token: '', tokenSnippet: 'sk-rt-abcd', createdAt: '2026-07-01T10:00:00.000Z', lastUsedAt: '2026-07-20T10:00:00.000Z' },
  ],
  judge: { enabled: true, modelId: 'gpt-4o', criteria: ['Answers the question asked'], sampleRate: 0.2 },
  createdAt: '2026-07-01T10:00:00.000Z',
};

const metrics: ExperimentMetrics = {
  experimentId: 'exp-1',
  minSamplesPerVariant: 30,
  totalCalls: 120,
  uncountedRecords: 7,
  subscriptionCalls: 0,
  subscriptionOnly: false,
  ready: true,
  variants: [
    { variantId: 'v-a', routerId: 'p-cheap', name: 'Cheap', calls: 60, errors: 0, errorRate: 0, cost: 0.6, avgCostPerCall: 0.01, subscriptionCalls: 0, subscriptionOnly: false, inputTokens: 100, outputTokens: 200, avgLatencyMs: 900, p95LatencyMs: 1400, judgedCalls: 10, avgScore: 6.4, enoughSamples: true },
    { variantId: 'v-b', routerId: 'p-premium', name: 'Premium', calls: 60, errors: 3, errorRate: 0.05, cost: 3, avgCostPerCall: 0.05, subscriptionCalls: 0, subscriptionOnly: false, inputTokens: 100, outputTokens: 220, avgLatencyMs: 1500, p95LatencyMs: 2600, judgedCalls: 10, avgScore: 8.2, enoughSamples: true },
  ],
};

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

// ─── experiments list ──────────────────────────────────────────────────────

describe('experiments list', () => {
  it('prints one row per experiment with its rotation', async () => {
    mockApi.mockResolvedValueOnce([experiment]);
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'list']);
    const out = lines.join('\n');
    expect(out).toContain('Cheap vs premium');
    expect(out).toContain('Sticky per session');
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/experiments');
  });

  it('lists raw JSON with --json', async () => {
    mockApi.mockResolvedValueOnce([experiment]);
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'list', '--json']);
    expect(JSON.parse(lines.join('\n'))[0].id).toBe('exp-1');
  });

  it('shows the empty state', async () => {
    mockApi.mockResolvedValueOnce([]);
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'list']);
    expect(lines.join('\n')).toContain('No experiments found');
  });

  it('exits 1 on a non-ApiError', async () => {
    mockApi.mockRejectedValueOnce(new Error('network fail'));
    const exitSpy = expectExit();
    await expect(makeCmd().parseAsync(['node', 'experiments', 'list'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('network fail'));
  });
});

// ─── experiments show ──────────────────────────────────────────────────────

describe('experiments show', () => {
  it('prints the configuration, the variants and the tokens', async () => {
    mockApi.mockResolvedValueOnce(experiment).mockResolvedValueOnce(routers);
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'show', 'exp-1']);
    const out = lines.join('\n');
    expect(mockApi).toHaveBeenNthCalledWith(1, 'GET', '/api/experiments/exp-1');
    expect(out).toContain('Cheap vs premium');
    expect(out).toContain('Sticky per session, on end user');
    expect(out).toContain('gpt-4o, 20% of calls');
    expect(out).toContain('Answers the question asked');
    expect(out).toContain('v-a');
    expect(out).toContain('premium-api');
    expect(out).toContain('sk-rt-abcd');
  });

  it('flags a variant whose router was deleted', async () => {
    mockApi.mockResolvedValueOnce(experiment).mockResolvedValueOnce([routers[0]!]);
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'show', 'exp-1']);
    expect(lines.join('\n')).toContain('p-premium (deleted)');
  });

  it('outputs raw JSON with --json', async () => {
    mockApi.mockResolvedValueOnce(experiment);
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'show', 'exp-1', '--json']);
    expect(JSON.parse(lines.join('\n'))).toEqual(experiment);
  });
});

// ─── experiments create ────────────────────────────────────────────────────

describe('experiments create', () => {
  it('resolves the variant routers by name and prints the token once', async () => {
    mockApi.mockResolvedValueOnce(routers).mockResolvedValueOnce({ ...experiment, token: 'sk-rt-plaintext' });
    const lines = capture();
    await makeCmd().parseAsync([
      'node', 'experiments', 'create', '--name', 'Cheap vs premium',
      '--variant', 'cheap-api:Cheap', '--variant', 'premium-api',
    ]);
    expect(mockApi).toHaveBeenNthCalledWith(1, 'GET', '/api/routers');
    expect(mockApi).toHaveBeenNthCalledWith(2, 'POST', '/api/experiments', {
      name: 'Cheap vs premium',
      variants: [{ routerId: 'p-cheap', name: 'Cheap' }, { routerId: 'p-premium' }],
    });
    const out = lines.join('\n');
    expect(out).toContain('sk-rt-plaintext');
  });

  it('reads the weight off the variant spec', async () => {
    mockApi.mockResolvedValueOnce(routers).mockResolvedValueOnce({ ...experiment, token: 'x' });
    await makeCmd().parseAsync([
      'node', 'experiments', 'create', '--name', 'Split', '--rotation', 'weighted',
      '--variant', 'cheap-api=80', '--variant', 'premium-api:Premium=20',
    ]);
    expect(mockApi).toHaveBeenNthCalledWith(2, 'POST', '/api/experiments', {
      name: 'Split',
      rotation: 'weighted',
      variants: [{ routerId: 'p-cheap', weight: 80 }, { routerId: 'p-premium', name: 'Premium', weight: 20 }],
    });
  });

  it('sends the judge sample rate as a fraction', async () => {
    mockApi.mockResolvedValueOnce(routers).mockResolvedValueOnce({ ...experiment, token: 'x' });
    await makeCmd().parseAsync([
      'node', 'experiments', 'create', '--name', 'Judged', '--variant', 'cheap-api', '--variant', 'premium-api',
      '--judge-model', 'gpt-4o', '--criteria', 'Stays factual', '--criteria', 'Keeps the format', '--sample-rate', '20',
    ]);
    const [, , body] = mockApi.mock.calls[1] as [string, string, { judge: unknown }];
    expect(body.judge).toEqual({ enabled: true, modelId: 'gpt-4o', criteria: ['Stays factual', 'Keeps the format'], sampleRate: 0.2 });
  });

  it('defaults the judge to every call when no rate is given', async () => {
    mockApi.mockResolvedValueOnce(routers).mockResolvedValueOnce({ ...experiment, token: 'x' });
    await makeCmd().parseAsync(['node', 'experiments', 'create', '--name', 'Judged', '--variant', 'cheap-api', '--judge-model', 'gpt-4o']);
    const [, , body] = mockApi.mock.calls[1] as [string, string, { judge: { sampleRate: number } }];
    expect(body.judge.sampleRate).toBe(1);
  });

  it('rejects judge flags without a judge model', async () => {
    const exitSpy = expectExit();
    await expect(makeCmd().parseAsync(['node', 'experiments', 'create', '--name', 'X', '--sample-rate', '20'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('--criteria and --sample-rate need --judge-model'));
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('rejects an unknown router before creating anything', async () => {
    mockApi.mockResolvedValueOnce(routers);
    const exitSpy = expectExit();
    await expect(makeCmd().parseAsync(['node', 'experiments', 'create', '--name', 'X', '--variant', 'ghost'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Router "ghost" not found'));
    expect(mockApi).toHaveBeenCalledTimes(1);
  });

  it('rejects a negative weight', async () => {
    const exitSpy = expectExit();
    await expect(makeCmd().parseAsync(['node', 'experiments', 'create', '--name', 'X', '--variant', 'cheap-api=-1'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Invalid weight'));
  });

  it('rejects an unknown rotation', async () => {
    const exitSpy = expectExit();
    await expect(makeCmd().parseAsync(['node', 'experiments', 'create', '--name', 'X', '--rotation', 'nope'])).rejects.toThrow('exit');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Unknown --rotation "nope"'));
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it.each([
    [['--variant', ':label'], 'Invalid --variant'],
    [['--variant', 'cheap-api=abc'], 'Invalid weight'],
    [['--sticky-key', 'nope'], 'Unknown --sticky-key'],
    [['--min-samples', '1.5'], 'Expected a whole number'],
    [['--min-samples', '0'], 'Invalid --min-samples'],
  ])('rejects invalid flags %j', async (flags, msg) => {
    const exitSpy = expectExit();
    await expect(makeCmd().parseAsync(['node', 'experiments', 'create', '--name', 'X', ...flags])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(msg));
  });

  it('sends description, sticky key and min samples', async () => {
    mockApi.mockResolvedValueOnce({ ...experiment, token: 'x' });
    await makeCmd().parseAsync([
      'node', 'experiments', 'create', '--name', 'X', '--description', 'd', '--sticky-key', STICKY_KEYS[0], '--min-samples', '5',
    ]);
    const [, , body] = mockApi.mock.calls[0] as [string, string, Record<string, unknown>];
    expect(body).toMatchObject({ description: 'd', stickyKey: STICKY_KEYS[0], minSamplesPerVariant: 5 });
  });

  it('outputs raw JSON with --json', async () => {
    mockApi.mockResolvedValueOnce({ ...experiment, token: 'sk-rt-plaintext' });
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'create', '--name', 'X', '--json']);
    expect(JSON.parse(lines.join('\n')).token).toBe('sk-rt-plaintext');
  });
});

// ─── experiments update ────────────────────────────────────────────────────

describe('experiments update', () => {
  it('sends only the fields that were given', async () => {
    mockApi.mockResolvedValueOnce(experiment);
    await makeCmd().parseAsync(['node', 'experiments', 'update', 'exp-1', '--name', 'New name', '--min-samples', '50']);
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/experiments/exp-1', { name: 'New name', minSamplesPerVariant: 50 });
  });

  it('disables the judge without losing its configuration', async () => {
    mockApi.mockResolvedValueOnce(experiment).mockResolvedValueOnce({ ...experiment, judge: { ...experiment.judge!, enabled: false } });
    await makeCmd().parseAsync(['node', 'experiments', 'update', 'exp-1', '--no-judge']);
    expect(mockApi).toHaveBeenNthCalledWith(1, 'GET', '/api/experiments/exp-1');
    expect(mockApi).toHaveBeenNthCalledWith(2, 'PATCH', '/api/experiments/exp-1', {
      judge: { enabled: false, modelId: 'gpt-4o', criteria: ['Answers the question asked'], sampleRate: 0.2 },
    });
  });

  it('refuses to disable a judge that was never configured', async () => {
    mockApi.mockResolvedValueOnce({ ...experiment, judge: undefined });
    const exitSpy = expectExit();
    await expect(makeCmd().parseAsync(['node', 'experiments', 'update', 'exp-1', '--no-judge'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('no judge to disable'));
  });

  it('rejects --no-judge together with --judge-model', async () => {
    const exitSpy = expectExit();
    await expect(makeCmd().parseAsync(['node', 'experiments', 'update', 'exp-1', '--no-judge', '--judge-model', 'gpt-4o'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('refuses an update with no fields', async () => {
    const exitSpy = expectExit();
    await expect(makeCmd().parseAsync(['node', 'experiments', 'update', 'exp-1'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('nothing to update'));
    expect(mockApi).not.toHaveBeenCalled();
  });
});

// ─── experiments clone ─────────────────────────────────────────────────────

describe('experiments clone', () => {
  it('accepts `experiment` as an alias of the experiments group', () => {
    expect(makeCmd().aliases()).toContain('experiment');
  });

  it('`experiment clone <id>` posts to the clone route', async () => {
    mockApi.mockResolvedValueOnce({ ...experiment, id: 'exp-2', token: 'sk-rt-fresh' });
    await makeCmd().parseAsync(['node', 'experiments', 'clone', 'exp-1']);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/experiments/exp-1/clone', { issueToken: true });
  });

  it('posts to the clone route asking for a token and prints it once', async () => {
    mockApi.mockResolvedValueOnce({ ...experiment, id: 'exp-2', name: 'Copy', token: 'sk-rt-fresh' });
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'clone', 'exp-1', '--name', 'Copy']);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/experiments/exp-1/clone', { issueToken: true, name: 'Copy' });
    const out = lines.join('\n');
    expect(out).toContain('Copy');
    expect(out).toContain('exp-2');
    expect(out).toContain('sk-rt-fresh');
  });

  it('omits the name by default and prints JSON on request', async () => {
    mockApi.mockResolvedValueOnce({ ...experiment, id: 'exp-2', token: 'sk-rt-fresh' });
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'clone', 'exp-1', '--json']);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/experiments/exp-1/clone', { issueToken: true });
    expect(JSON.parse(lines.join('\n')).id).toBe('exp-2');
  });

  it('fails with the API message on a taken name', async () => {
    const { ApiError } = await import('../api.js');
    mockApi.mockRejectedValueOnce(new ApiError(409, 'An experiment named "x" already exists', 'experiment_name_taken'));
    const exitSpy = expectExit();
    await expect(makeCmd().parseAsync(['node', 'experiments', 'clone', 'exp-1', '--name', 'x'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});

// ─── experiments delete ────────────────────────────────────────────────────

describe('experiments delete', () => {
  it('deletes an experiment', async () => {
    mockApi.mockResolvedValueOnce(undefined);
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'delete', 'exp-1']);
    expect(mockApi).toHaveBeenCalledWith('DELETE', '/api/experiments/exp-1');
    expect(lines.join('\n')).toContain('deleted');
  });
});

// ─── experiments metrics ───────────────────────────────────────────────────

describe('experiments metrics', () => {
  it('adds the first answer token to the TTFT cell when it differs (ROUT-1331)', async () => {
    const [a, ...rest] = metrics.variants;
    mockApi.mockResolvedValueOnce({ ...metrics, variants: [{ ...a, avgTtftMs: 240, avgAnswerTtftMs: 910 }, ...rest] });
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'metrics', 'exp-1']);
    expect(lines.join('\n')).toContain('240 ms (answer 910 ms)');
  });

  it('prints one row per variant', async () => {
    mockApi.mockResolvedValueOnce(metrics);
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'metrics', 'exp-1']);
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/experiments/exp-1/metrics');
    const out = lines.join('\n');
    expect(out).toContain('120 calls measured');
    expect(out).toContain('Cheap');
    expect(out).toContain('$0.60');
    expect(out).toContain('3 (5.0%)');
    expect(out).toContain('900 ms');
    expect(out).toContain('6.4 / 10 (10)');
  });

  it('says subscription for a variant included in a subscription, never $0 (ROUT-1147)', async () => {
    mockApi.mockResolvedValueOnce({ ...metrics, variants: [{ ...metrics.variants[0]!, cost: 0, avgCostPerCall: 0, subscriptionCalls: 60, subscriptionOnly: true }, metrics.variants[1]!] });
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'metrics', 'exp-1']);
    const out = lines.join('\n');
    expect(out).toContain('subscription');
    expect(out).toContain('$3.00');
    expect(out).not.toContain('$0.00');
  });

  it('warns that the judge score ignores the window, and only when there is one', async () => {
    mockApi.mockResolvedValueOnce(metrics);
    let lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'metrics', 'exp-1']);
    expect(lines.join('\n')).toContain('running average over the whole experiment');

    const unjudged = { ...metrics, variants: metrics.variants.map(v => ({ ...v, judgedCalls: 0, avgScore: undefined })) };
    mockApi.mockResolvedValueOnce(unjudged);
    lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'metrics', 'exp-1']);
    expect(lines.join('\n')).not.toContain('running average over the whole experiment');
  });

  it('turns --days into an ISO window', async () => {
    mockApi.mockResolvedValueOnce(metrics);
    await makeCmd().parseAsync(['node', 'experiments', 'metrics', 'exp-1', '--days', '7']);
    const [, path] = mockApi.mock.calls[0] as [string, string];
    const from = new URL(`http://x${path}`).searchParams.get('from')!;
    expect(Date.now() - new Date(from).getTime()).toBeCloseTo(7 * 86_400_000, -4);
  });

  it('passes an explicit window through', async () => {
    mockApi.mockResolvedValueOnce(metrics);
    await makeCmd().parseAsync(['node', 'experiments', 'metrics', 'exp-1', '--from', '2026-08-01T00:00:00Z', '--to', '2026-08-02T00:00:00Z']);
    const [, path] = mockApi.mock.calls[0] as [string, string];
    expect(path).toContain('from=2026-08-01T00%3A00%3A00.000Z');
    expect(path).toContain('to=2026-08-02T00%3A00%3A00.000Z');
  });

  it('leaves a bare day untouched, so the service reads it as the whole day', async () => {
    mockApi.mockResolvedValueOnce(metrics);
    await makeCmd().parseAsync(['node', 'experiments', 'metrics', 'exp-1', '--from', '2026-08-01', '--to', '2026-08-01']);
    const [, path] = mockApi.mock.calls[0] as [string, string];
    expect(path).toContain('from=2026-08-01&to=2026-08-01');
  });

  it('rejects a date it cannot read', async () => {
    const exitSpy = expectExit();
    await expect(makeCmd().parseAsync(['node', 'experiments', 'metrics', 'exp-1', '--from', 'yesterday'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Expected an ISO 8601 date'));
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('flags a comparison that is not conclusive yet', async () => {
    mockApi.mockResolvedValueOnce({
      ...metrics, ready: false,
      variants: [{ ...metrics.variants[0]!, calls: 4, enoughSamples: false }, metrics.variants[1]!],
    });
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'metrics', 'exp-1']);
    const out = lines.join('\n');
    expect(out).toContain('low sample');
    expect(out).toContain('at least 30 calls');
  });

  it('shows the empty state before any call lands', async () => {
    mockApi.mockResolvedValueOnce({ ...metrics, totalCalls: 0, variants: [] });
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'metrics', 'exp-1']);
    const out = lines.join('\n');
    expect(out).toContain('No completion calls measured in this window');
    expect(out).toContain('7 records of this experiment were not counted');
  });

  it('explains an experiment never used, without the uncounted line', async () => {
    mockApi.mockResolvedValueOnce({ ...metrics, totalCalls: 0, uncountedRecords: 0, ready: false,
      variants: metrics.variants.map(v => ({ ...v, calls: 0, errors: 0, enoughSamples: false })) });
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'metrics', 'exp-1']);
    const out = lines.join('\n');
    expect(out).toContain('calls made with a router token, even one of its variants, are not');
    expect(out).toContain('Point a client at the experiment token');
    expect(out).not.toContain('not counted');
  });

  it('uses the singular for a single uncounted record (embeddings only)', async () => {
    mockApi.mockResolvedValueOnce({ ...metrics, totalCalls: 0, uncountedRecords: 1, variants: [] });
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'metrics', 'exp-1']);
    const out = lines.join('\n');
    expect(out).toContain('1 record of this experiment was not counted');
    expect(out).not.toContain('Point a client');
  });

  it('prints dashes, not zeros, for a variant with no call, and no uncounted line', async () => {
    const idle = { ...metrics.variants[1]!, calls: 0, errors: 0, errorRate: 0, cost: 0, avgCostPerCall: 0, inputTokens: 0, outputTokens: 0, avgLatencyMs: 0, p95LatencyMs: 0, judgedCalls: 0, avgScore: undefined, enoughSamples: false };
    mockApi.mockResolvedValueOnce({ ...metrics, totalCalls: 60, ready: false, variants: [metrics.variants[0]!, idle] });
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'metrics', 'exp-1']);
    const out = lines.join('\n');
    const row = out.split('\n').find(l => l.includes('Premium'))!;
    // eslint-disable-next-line no-control-regex
    const cells = row.replace(/\x1b\[[0-9;]*m/g, '').split('│').map(c => c.trim()).filter(Boolean);
    expect(cells.slice(1, 3)).toEqual(['0', '0']);
    expect(cells.slice(3, 9)).toEqual(['-', '-', '-', '-', '-', '-']);
    expect(out).not.toContain('not counted');
  });

  it('prints the API object as is with --json, even with no call', async () => {
    const empty = { ...metrics, totalCalls: 0, uncountedRecords: 3, variants: [] };
    mockApi.mockResolvedValueOnce(empty);
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'metrics', 'exp-1', '--json']);
    expect(JSON.parse(lines.join('\n'))).toEqual(empty);
  });

  it('exits non-zero on 403 without experiments:read', async () => {
    const { ApiError } = await import('../api.js');
    mockApi.mockRejectedValueOnce(new ApiError(403, 'Forbidden'));
    const exitSpy = expectExit();
    await expect(makeCmd().parseAsync(['node', 'experiments', 'metrics', 'exp-1'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('outputs raw JSON with --json', async () => {
    mockApi.mockResolvedValueOnce(metrics);
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'metrics', 'exp-1', '--json']);
    expect(JSON.parse(lines.join('\n'))).toEqual(metrics);
  });
});

// ─── experiments token ─────────────────────────────────────────────────────

describe('experiments token', () => {
  it('lists the tokens with their snippet and usage dates', async () => {
    mockApi.mockResolvedValueOnce(experiment);
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'token', 'list', 'exp-1']);
    expect(lines.join('\n')).toContain('sk-rt-abcd');
  });

  it('says when a token has never been used', async () => {
    mockApi.mockResolvedValueOnce({ ...experiment, tokens: [{ ...experiment.tokens[0]!, lastUsedAt: undefined }] });
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'token', 'list', 'exp-1']);
    expect(lines.join('\n')).toContain('never');
  });

  it('shows the empty state with no tokens', async () => {
    mockApi.mockResolvedValueOnce({ ...experiment, tokens: [] });
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'token', 'list', 'exp-1']);
    expect(lines.join('\n')).toContain('No tokens on this experiment');
  });

  it('creates a token and prints it once', async () => {
    mockApi.mockResolvedValueOnce({ token: 'sk-rt-new', tokenInfo: { id: 't-2', tokenSnippet: 'sk-rt-new1', createdAt: '2026-08-01T10:00:00.000Z' } });
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'token', 'create', 'exp-1']);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/experiments/exp-1/tokens', {});
    expect(lines.join('\n')).toContain('sk-rt-new');
  });

  it('sends the --token value and prints the created token once (ROUT-1314)', async () => {
    mockApi.mockResolvedValueOnce({ token: 'sk-rt-mine', tokenInfo: { id: 't-3', tokenSnippet: 'sk-rt-mi', createdAt: '2026-08-01T10:00:00.000Z' } });
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'token', 'create', 'exp-1', '--token', 'sk-rt-mine']);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/experiments/exp-1/tokens', { token: 'sk-rt-mine' });
    expect(lines.filter((l) => l.includes('sk-rt-mine'))).toHaveLength(1);
  });

  it('shows the API code and exits 1 on a refused value; refuses --token with --token-stdin (ROUT-1314)', async () => {
    const { ApiError } = await import('../api.js');
    mockApi.mockRejectedValueOnce(new (ApiError as any)(409, 'This token is already in use', 'token_taken'));
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => errors.push(a.join(' ')));
    const exit = expectExit();
    await expect(makeCmd().parseAsync(['node', 'experiments', 'token', 'create', 'exp-1', '--token', 'sk-rt-x'])).rejects.toThrow('exit');
    expect(errors.join('\n')).toContain('token_taken: This token is already in use');
    expect(exit).toHaveBeenCalledWith(1);
    mockApi.mockClear();
    await expect(makeCmd().parseAsync(['node', 'experiments', 'token', 'create', 'exp-1', '--token', 'a', '--token-stdin'])).rejects.toThrow('exit');
    expect(errors.join('\n')).toContain('cannot be used together');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('revokes a token', async () => {
    mockApi.mockResolvedValueOnce(undefined);
    const lines = capture();
    await makeCmd().parseAsync(['node', 'experiments', 'token', 'revoke', 'exp-1', 't-1']);
    expect(mockApi).toHaveBeenCalledWith('DELETE', '/api/experiments/exp-1/tokens/t-1');
    expect(lines.join('\n')).toContain('revoked');
  });

  it('exits 1 when the token is gone', async () => {
    const { ApiError } = await import('../api.js');
    mockApi.mockRejectedValueOnce(new ApiError(404, 'Token not found'));
    const exitSpy = expectExit();
    await expect(makeCmd().parseAsync(['node', 'experiments', 'token', 'revoke', 'exp-1', 'ghost'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Token not found'));
  });
});

describe('experiments token --user (ROUT-1365)', () => {
  const run = (...args: string[]) => makeCmd().parseAsync(['token', ...args], { from: 'user' });
  const sent = (method: string) => mockApi.mock.calls.find(c => c[0] === method);

  beforeEach(() => {
    mockApi.mockReset();
    mockApi.mockImplementation(async (method: string, path: string) => {
      if (path === '/api/users') return [{ id: 'u-1', email: 'ann@x.io' }];
      if (method === 'GET') return { ...experiment, tokens: [{ id: 't1', tokenSnippet: 'abc', createdAt: '2024-01-01', userId: 'u-1' }] };
      return { token: 'sk', tokenInfo: { id: 't2' } };
    });
  });

  it('create and edit assign the user; --clear-user removes it', async () => {
    capture();
    await run('create', 'exp-1', '--user', 'ann@x.io');
    expect(sent('POST')![2]).toEqual({ userId: 'u-1' });
    await run('edit', 'exp-1', 't1', '--user', 'u-9');
    expect(sent('PUT')).toEqual(['PUT', '/api/experiments/exp-1/tokens/t1', { userId: 'u-9' }]);
    mockApi.mockClear();
    await run('edit', 'exp-1', 't1', '--clear-user');
    expect(sent('PUT')![2]).toEqual({ userId: null });
  });
  it('edit needs exactly one of --user and --clear-user', async () => {
    expectExit();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(run('edit', 'exp-1', 't1')).rejects.toThrow('exit');
    await expect(run('edit', 'exp-1', 't1', '--user', 'u', '--clear-user')).rejects.toThrow('exit');
    expect(sent('PUT')).toBeUndefined();
  });
  it('list shows the assigned user', async () => {
    const out = capture();
    await run('list', 'exp-1');
    expect(out.join('\n')).toContain('ann@x.io');
  });
});
