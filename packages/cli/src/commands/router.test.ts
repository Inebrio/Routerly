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

import { makeRouterCommand } from './router.js';
import { ApiError } from '../api.js';
import type { GuardrailRule } from '@routerly/shared';

afterEach(() => vi.clearAllMocks());

function makeCmd() {
  const cmd = makeRouterCommand();
  cmd.exitOverride();
  return cmd;
}

const baseRouter = {
  id: 'proj-1',
  name: 'my-api',
  models: [],
  timeoutMs: 5000,
  autoRouting: true,
  tokens: [],
  members: [],
  policies: [],
};

// ─── rulesSummary (via guardrails show) ──────────────────────────────────────

describe('guardrails show', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('renders rule detail for regex rule with block:true (no block badge — invariant)', async () => {
    const router = {
      ...baseRouter,
      guardrails: {
        rules: [{ type: 'regex' as const, target: 'request' as const, config: { patterns: ['bad'] }, block: true }],
      },
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api']);
    const out = lines.join('\n');
    // block/log badges removed from rulesSummary (they are invariants for judged rules)
    expect(out).not.toContain('[block]');
    expect(out).not.toContain('[log]');
    expect(out).toContain('pattern(s)');
    expect(out).toContain('request');
  });

  it('renders rule detail for regex rule with log:true only (no log badge — invariant)', async () => {
    const router = {
      ...baseRouter,
      guardrails: {
        rules: [{ type: 'regex' as const, target: 'request' as const, config: { patterns: ['maybe'] }, log: true }],
      },
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api']);
    const out = lines.join('\n');
    // block/log badges removed (invariants)
    expect(out).not.toContain('[log]');
    expect(out).not.toContain('[block]');
    expect(out).toContain('pattern(s)');
  });

  it('renders rule detail for topic rule with block+log (no block+log badge — invariant)', async () => {
    const router = {
      ...baseRouter,
      guardrails: {
        rules: [{
          type: 'topic' as const, target: 'request' as const,
          config: { modelId: 'gpt-4', allowedTopics: 'coding', threshold: 0.5 },
          block: true, log: true,
        }],
      },
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api']);
    const out = lines.join('\n');
    // block/log badges removed (invariants); judge model detail is shown instead
    expect(out).not.toContain('[block+log]');
    expect(out).toContain('gpt-4');
  });

  it('renders rule detail for moderation rule (no judge-response badge — invariant)', async () => {
    const router = {
      ...baseRouter,
      guardrails: {
        rules: [{
          type: 'moderation' as const, target: 'request' as const,
          config: { modelId: 'gpt-4', threshold: 0.5 },
          block: true, useJudgeResponse: true,
        }],
      },
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api']);
    const out = lines.join('\n');
    // judge-response badge removed (invariant); judge model detail is shown
    expect(out).not.toContain('[judge-response]');
    expect(out).toContain('gpt-4');
  });

  it('shows no badge when neither block nor log', async () => {
    const router = {
      ...baseRouter,
      guardrails: {
        rules: [{
          type: 'semantic' as const, target: 'both' as const,
          config: { embeddingModelId: 'text-embed-3', examples: ['hack'], threshold: 0.82 },
        }],
      },
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api']);
    const out = lines.join('\n');
    expect(out).not.toContain('[block]');
    expect(out).not.toContain('[log]');
    expect(out).not.toContain('[judge-response]');
  });

  it('outputs raw JSON with --json', async () => {
    const guardrails = { rules: [] };
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--json']);
    expect(JSON.parse(lines.join('\n'))).toEqual(guardrails);
  });

  it('shows empty state when no rules', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [] } }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api']);
    expect(lines.join('\n')).toContain('No rules configured');
  });
});

// ─── guardrails update ────────────────────────────────────────────────────────

describe('guardrails update', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('detectInjection is preserved as passthrough in PATCH when value exists in config', async () => {
    // --detect-injection flag was removed; value from existing config is spread into the PATCH body
    const rules: GuardrailRule[] = [
      { type: 'regex', target: 'request', config: { patterns: ['x'] }, block: true },
    ];
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { detectInjection: true, rules } }])
           .mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--remove-rule', '0']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    const payload = patchCall![2] as { guardrails: Record<string, unknown> };
    expect(payload.guardrails.detectInjection).toBe(true);
  });

  it('does not accept --detect-injection flag (flag was removed)', async () => {
    await expect(makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--detect-injection'])).rejects.toThrow();
  });

  it('--remove-rule removes the rule at the given index', async () => {
    const rules: GuardrailRule[] = [
      { type: 'regex', target: 'request', config: { patterns: ['a'] }, block: true },
      { type: 'regex', target: 'response', config: { patterns: ['b'] }, log: true },
    ];
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules } }])
           .mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--remove-rule', '0']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    const payload = patchCall![2] as { guardrails: { rules: GuardrailRule[] } };
    expect(payload.guardrails.rules).toHaveLength(1);
    expect((payload.guardrails.rules[0]!.config as { patterns: string[] }).patterns).toEqual(['b']);
  });

  it('--rule N --request-rounds first sets the field; every clears it (ROUT-1416)', async () => {
    const mk = (extra: object): GuardrailRule[] => [{ type: 'regex', target: 'both', config: { patterns: ['a'] }, block: true, ...extra }];
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: mk({}) } }]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--rule', '0', '--request-rounds', 'first']);
    let payload = mockApi.mock.calls.find(c => c[0] === 'PATCH')![2] as { guardrails: { rules: GuardrailRule[] } };
    expect(payload.guardrails.rules[0]!.requestRounds).toBe('first');
    mockApi.mockClear();
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: mk({ requestRounds: 'first' }) } }]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--rule', '0', '--request-rounds', 'every']);
    payload = mockApi.mock.calls.find(c => c[0] === 'PATCH')![2] as { guardrails: { rules: GuardrailRule[] } };
    expect(payload.guardrails.rules[0]).not.toHaveProperty('requestRounds');
  });

  it('--request-rounds help says when a round is skipped (RLY-608)', () => {
    const guardrails = makeCmd().commands.find(c => c.name() === 'guardrails')!;
    const help = guardrails.options.find(o => o.long === '--request-rounds')!.description;
    expect(help).toContain('only when the server already judged that conversation');
    expect(help).toContain('no effect on passthrough routers');
  });

  it.each([
    [['--rule', '0', '--request-rounds', 'never']],
    [['--request-rounds', 'first']],
    [['--rule', '3', '--request-rounds', 'first']],
  ])('--request-rounds rejects bad input %j and writes nothing', async (args) => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [{ type: 'regex', target: 'request', config: { patterns: ['a'] } }] } }]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', ...args])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mockApi.mock.calls.some(c => c[0] === 'PATCH')).toBe(false);
  });

  const scoped = () => ({ ...baseRouter, guardrails: { rules: [
    { type: 'regex' as const, target: 'request' as const, config: { patterns: ['a'] } },
    { type: 'regex' as const, target: 'response' as const, config: { patterns: ['b'] } },
  ] } });
  const run = (...args: string[]) => makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', ...args]);
  const patched = () => (mockApi.mock.calls.find(c => c[0] === 'PATCH')![2] as { guardrails: { injectionScope?: string; rules: GuardrailRule[] } }).guardrails;

  it('sets both scopes in one write and warns that injection is off (RLY-644)', async () => {
    mockApi.mockResolvedValueOnce([scoped()]).mockResolvedValueOnce(undefined);
    await run('--rule', '0', '--request-scope', 'conversation', '--injection-scope', 'user');
    expect(patched().injectionScope).toBe('user');
    expect(patched().rules[0]!.requestScope).toBe('conversation');
    expect(patched()).not.toHaveProperty('detectInjection');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('injection detection is off'));
  });

  it.each([
    [['--injection-scope', 'all']],
    [['--rule', '0', '--request-scope', 'all']],
    [['--request-scope', 'user']],
    [['--rule', '0']],
    [['--rule', '5', '--request-scope', 'user']],
    [['--rule', '1', '--request-scope', 'user']],
    [['--rule', '0', '--request-scope', 'user', '--remove-rule', '1']],
  ])('refuses %j and writes nothing (RLY-644)', async (args) => {
    mockApi.mockResolvedValueOnce([scoped()]);
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(run(...args)).rejects.toThrow('exit');
    expect(mockApi.mock.calls.some(c => c[0] === 'PATCH')).toBe(false);
  });

  it('exits 1 with the message of a 403 (RLY-644)', async () => {
    mockApi.mockResolvedValueOnce([scoped()]).mockRejectedValueOnce(new ApiError(403, 'Missing permission router:write'));
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(run('--injection-scope', 'user')).rejects.toThrow('exit');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('router:write'));
  });

  it('show says what injection detection and each request rule read (RLY-644)', async () => {
    mockApi.mockResolvedValueOnce([scoped()]);
    await run();
    const out = vi.mocked(console.log).mock.calls.map(c => String(c[0])).join('\n');
    expect(out).toContain('Injection detection: off (reads: new)');
    expect(out).toContain('1 pattern(s) [reads: new]');
  });

  it('--remove-rule out of bounds exits 1', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [] } }]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--remove-rule', '5'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('no longer accepts --action flag', async () => {
    // Commander raises an error on unknown options when exitOverride() is active
    await expect(makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--action', 'block'])).rejects.toThrow();
  });

  it('payload has no action or fallbackMessage fields', async () => {
    const rules: GuardrailRule[] = [
      { type: 'regex', target: 'request', config: { patterns: ['test'] }, block: true },
    ];
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules } }])
           .mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--remove-rule', '0']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    const payload = patchCall![2] as { guardrails: Record<string, unknown> };
    expect(payload.guardrails).not.toHaveProperty('action');
    expect(payload.guardrails).not.toHaveProperty('fallbackMessage');
  });
});

// ─── pii list ─────────────────────────────────────────────────────────────────

describe('pii list', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('shows table with policies', async () => {
    const router = {
      ...baseRouter,
      // ponytail: name field omitted — PiiPolicy.name was removed; table has no Name column
      pii: { policies: [{ enabled: true, target: 'both' as const, entities: ['EMAIL', 'PHONE'] }] },
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'pii', 'list', 'my-api']);
    const out = lines.join('\n');
    // Table columns: #, Enabled, Target, Entities, Patterns, Buffer — no Name column
    expect(out).toContain('both');
    expect(out).toContain('EMAIL');
    expect(out).not.toContain('Name');
  });

  it('reversible shows - for target and buffer; redact/request shows - buffer (ROUT-810)', async () => {
    const router = { ...baseRouter, pii: { policies: [
      { enabled: true, mode: 'reversible' as const, target: 'request' as const, entities: ['EMAIL'] },
      { enabled: true, target: 'request' as const, entities: ['PHONE'] },
      { enabled: true, target: 'both' as const, entities: ['IBAN'] },
    ] } };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'pii', 'list', 'my-api']);
    // Colour codes depend on the terminal (NO_COLOR, FORCE_COLOR): match the plain text.
    const plain = (t: string) => t.replace(/\x1b\[[0-9;]*m/g, '');
    const rows = plain(lines.join('\n')).split('\n');
    const row = (e: string) => rows.find(r => r.includes(e))!;
    expect(row('EMAIL')).not.toContain('request');
    expect(row('EMAIL')).toMatch(/reversible │ -\s+│.*│\s+-\s+│$/);
    expect(row('PHONE')).toContain('request');
    expect(row('PHONE')).not.toContain('30');
    expect(row('IBAN')).toContain('30');
  });

  it('outputs raw JSON with --json', async () => {
    const pii = { policies: [{ enabled: true, target: 'request' as const }] };
    mockApi.mockResolvedValueOnce([{ ...baseRouter, pii }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'pii', 'list', 'my-api', '--json']);
    expect(JSON.parse(lines.join('\n'))).toEqual(pii);
  });

  it('shows empty state when no policies', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'pii', 'list', 'my-api']);
    expect(lines.join('\n')).toContain('No PII policies');
  });
});

// ─── pii add ─────────────────────────────────────────────────────────────────

describe('pii add', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('adds a new policy and patches the API with correct shape', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, pii: { policies: [] } }])
           .mockResolvedValueOnce(undefined);

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          // wizard: target / entities / customPatterns (no name prompt)
          .mockResolvedValueOnce({ target: 'both', entities: 'EMAIL,PHONE', customPatterns: '' })
          .mockResolvedValueOnce({ outputBufferSize: '50' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'pii', 'add', 'my-api']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    expect(patchCall).toBeDefined();
    const payload = patchCall![2] as { pii: { policies: Array<{ target: string; entities: string[]; outputBufferSize: number }> } };
    expect(payload.pii.policies).toHaveLength(1);
    // name field no longer set — PiiPolicy.name was removed
    expect(payload.pii.policies[0]).not.toHaveProperty('name');
    expect(payload.pii.policies[0]!.target).toBe('both');
    expect(payload.pii.policies[0]!.entities).toEqual(['EMAIL', 'PHONE']);
    expect(payload.pii.policies[0]!.outputBufferSize).toBe(50);
    vi.doUnmock('inquirer');
  });

  it('skips outputBufferSize field when using default (30)', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, pii: { policies: [] } }])
           .mockResolvedValueOnce(undefined);

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          // no name prompt
          .mockResolvedValueOnce({ target: 'response', entities: 'CREDIT_CARD', customPatterns: '' })
          .mockResolvedValueOnce({ outputBufferSize: '30' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'pii', 'add', 'my-api']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    const payload = patchCall![2] as { pii: { policies: Array<Record<string, unknown>> } };
    expect(payload.pii.policies[0]).not.toHaveProperty('outputBufferSize');
    vi.doUnmock('inquirer');
  });

  it('adding a second policy appends it without error (no duplicate-name check)', async () => {
    // Duplicate-name check was removed with PiiPolicy.name. Adding always appends.
    mockApi.mockResolvedValueOnce([{
      ...baseRouter,
      pii: { policies: [{ enabled: true, target: 'request' as const }] },
    }]).mockResolvedValueOnce(undefined);

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn().mockResolvedValueOnce({ target: 'request', entities: '', customPatterns: '' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'pii', 'add', 'my-api']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    expect(patchCall).toBeDefined();
    const payload = patchCall![2] as { pii: { policies: unknown[] } };
    // existing policy + new one = 2
    expect(payload.pii.policies).toHaveLength(2);
    vi.doUnmock('inquirer');
  });

  it('exits 1 on ApiError', async () => {
    // ApiError at GET (resolveRouter) — wizard never runs
    mockApi.mockRejectedValueOnce(new (await import('../api.js')).ApiError(500, 'server error'));

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'pii', 'add', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('server error'));
  });

  it('outputBufferSize validate: rejects out-of-range, accepts valid', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, pii: { policies: [] } }])
           .mockResolvedValueOnce(undefined);

    // Capture the prompt config so we can call validate directly
    let capturedValidate: ((v: string) => boolean | string) | undefined;
    const promptSpy = vi.fn()
      // no name prompt; first call: target/entities/customPatterns
      .mockImplementationOnce(async () => ({ target: 'response', entities: '', customPatterns: '' }))
      .mockImplementationOnce(async (questions: Array<{ validate?: (v: string) => boolean | string; [k: string]: unknown }>) => {
        capturedValidate = questions[0]?.validate;
        return { outputBufferSize: '50' };
      });

    vi.doMock('inquirer', () => ({ default: { prompt: promptSpy } }));

    await makeCmd().parseAsync(['node', 'router', 'pii', 'add', 'my-api']);

    expect(capturedValidate).toBeDefined();
    // Out-of-range: below min
    expect(capturedValidate!('5')).toBe('Must be a number between 10 and 500');
    // Out-of-range: above max
    expect(capturedValidate!('1000')).toBe('Must be a number between 10 and 500');
    // Not a number
    expect(capturedValidate!('abc')).toBe('Must be a number between 10 and 500');
    // Valid: lower bound
    expect(capturedValidate!('10')).toBe(true);
    // Valid: upper bound
    expect(capturedValidate!('500')).toBe(true);
    // Valid: mid-range
    expect(capturedValidate!('30')).toBe(true);

    vi.doUnmock('inquirer');
  });
});

// ─── rulesSummary fallback suffix ─────────────────────────────────────────────

describe('rulesSummary fallback suffix', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('renders (+2 fallback) for a topic rule with 2 fallbacks', async () => {
    const router = {
      ...baseRouter,
      guardrails: {
        rules: [{
          type: 'topic' as const, target: 'request' as const,
          config: { modelId: 'gpt-4', allowedTopics: 'coding', threshold: 0.5, fallbackModelIds: ['m2', 'm3'] },
        }],
      },
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api']);
    expect(lines.join('\n')).toContain('(+2 fallback)');
  });

  it('renders (+1 fallback) for a moderation rule with 1 fallback', async () => {
    const router = {
      ...baseRouter,
      guardrails: {
        rules: [{
          type: 'moderation' as const, target: 'both' as const,
          config: { modelId: 'gpt-4', threshold: 0.5, fallbackModelIds: ['gpt-3.5'] },
        }],
      },
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api']);
    expect(lines.join('\n')).toContain('(+1 fallback)');
  });

  it('renders (+2 fallback) for a semantic rule with 2 fallbacks', async () => {
    const router = {
      ...baseRouter,
      guardrails: {
        rules: [{
          type: 'semantic' as const, target: 'request' as const,
          config: { embeddingModelId: 'embed-1', examples: ['hack'], threshold: 0.82, fallbackModelIds: ['embed-2', 'embed-3'] },
        }],
      },
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api']);
    expect(lines.join('\n')).toContain('(+2 fallback)');
  });

  it('renders no fallback suffix when fallbackModelIds is absent', async () => {
    const router = {
      ...baseRouter,
      guardrails: {
        rules: [{
          type: 'topic' as const, target: 'request' as const,
          config: { modelId: 'gpt-4', allowedTopics: 'coding', threshold: 0.5 },
        }],
      },
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api']);
    expect(lines.join('\n')).not.toContain('fallback');
  });
});

// ─── runAddRuleWizard fallbackModelIds ────────────────────────────────────────

describe('runAddRuleWizard fallbackModelIds', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('topic rule: comma-separated input yields fallbackModelIds with primary filtered, order preserved', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [] } }])
           .mockResolvedValueOnce(undefined);

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          // type
          .mockResolvedValueOnce({ type: 'topic' })
          // scope checkbox (topic/moderation now uses checkbox, not list; no block/log prompts)
          .mockResolvedValueOnce({ scope: ['request'] })
          // allowedTopics (separate prompt)
          .mockResolvedValueOnce({ allowedTopics: 'coding' })
          // judge params + fallback in one call (modelId, threshold, fallbackModelIds)
          .mockResolvedValueOnce({ modelId: 'm1primary', threshold: '0.5', fallbackModelIds: 'm2, m3, m1primary' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--add-rule']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    const payload = patchCall![2] as { guardrails: { rules: GuardrailRule[] } };
    const cfg = payload.guardrails.rules[0]!.config as { fallbackModelIds?: string[] };
    expect(cfg.fallbackModelIds).toEqual(['m2', 'm3']);
    vi.doUnmock('inquirer');
  });

  it('topic rule: empty fallback input yields no fallbackModelIds key', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [] } }])
           .mockResolvedValueOnce(undefined);

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ type: 'topic' })
          .mockResolvedValueOnce({ scope: ['request'] })
          .mockResolvedValueOnce({ allowedTopics: 'coding' })
          .mockResolvedValueOnce({ modelId: 'gpt-4', threshold: '0.5', fallbackModelIds: '' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--add-rule']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    const payload = patchCall![2] as { guardrails: { rules: GuardrailRule[] } };
    expect(payload.guardrails.rules[0]!.config).not.toHaveProperty('fallbackModelIds');
    vi.doUnmock('inquirer');
  });

  it('moderation rule: carries fallbackModelIds', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [] } }])
           .mockResolvedValueOnce(undefined);

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ type: 'moderation' })
          // scope checkbox (no block/log prompts)
          .mockResolvedValueOnce({ scope: ['request'] })
          // systemPrompt now required for moderation
          .mockResolvedValueOnce({ systemPrompt: 'block harmful content' })
          // judge params + fallback in one call
          .mockResolvedValueOnce({ modelId: 'mod-primary', threshold: '0.5', fallbackModelIds: 'mod-b, mod-c' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--add-rule']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    const payload = patchCall![2] as { guardrails: { rules: GuardrailRule[] } };
    const cfg = payload.guardrails.rules[0]!.config as { fallbackModelIds?: string[] };
    expect(cfg.fallbackModelIds).toEqual(['mod-b', 'mod-c']);
    vi.doUnmock('inquirer');
  });

  it('semantic rule: carries fallbackModelIds', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [] } }])
           .mockResolvedValueOnce(undefined);

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ type: 'semantic' })
          // semantic still uses list prompt for target (not checkbox)
          .mockResolvedValueOnce({ target: 'request' })
          // embeddingModelId, examples, threshold (one call)
          .mockResolvedValueOnce({ embeddingModelId: 'embed-primary', examples: 'hack the system', threshold: '0.82' })
          // fallback (separate call)
          .mockResolvedValueOnce({ fallbackModelIds: 'embed-2, embed-3' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--add-rule']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    const payload = patchCall![2] as { guardrails: { rules: GuardrailRule[] } };
    const cfg = payload.guardrails.rules[0]!.config as { fallbackModelIds?: string[] };
    expect(cfg.fallbackModelIds).toEqual(['embed-2', 'embed-3']);
    vi.doUnmock('inquirer');
  });
});

describe('runAddRuleWizard request scope', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  async function addRuleWithScope(requestScope: string): Promise<GuardrailRule> {
    mockApi.mockClear();
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [] } }])
           .mockResolvedValueOnce(undefined);
    const prompt = vi.fn()
      .mockResolvedValueOnce({ type: 'regex' })
      .mockResolvedValueOnce({ target: 'request' })
      .mockResolvedValueOnce({ patterns: 'secret' })
      .mockResolvedValueOnce({ requestScope });
    vi.doMock('inquirer', () => ({ default: { prompt } }));

    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--add-rule']);
    vi.doUnmock('inquirer');

    expect(prompt).toHaveBeenCalledTimes(4);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    return (patchCall![2] as { guardrails: { rules: GuardrailRule[] } }).guardrails.rules[0]!;
  }

  it('conversation is saved on the rule', async () => {
    expect((await addRuleWithScope('conversation')).requestScope).toBe('conversation');
  });

  it('new (the default) leaves the field out', async () => {
    expect(await addRuleWithScope('new')).not.toHaveProperty('requestScope');
  });
});

// ─── pii remove ──────────────────────────────────────────────────────────────

describe('pii remove', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('removes policy at index 0, leaving the remaining policy', async () => {
    // pii remove is now index-based (0-based), matching the # column in pii list
    const router = {
      ...baseRouter,
      pii: {
        policies: [
          { enabled: true, target: 'both' as const },
          { enabled: true, target: 'request' as const },
        ],
      },
    };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'pii', 'remove', 'my-api', '0']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    expect(patchCall).toBeDefined();
    const payload = patchCall![2] as { pii: { policies: Array<{ target: string }> } };
    expect(payload.pii.policies).toHaveLength(1);
    expect(payload.pii.policies[0]!.target).toBe('request');
  });

  it('exits 1 for out-of-range index', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, pii: { policies: [{ enabled: true, target: 'both' as const }] } }]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'pii', 'remove', 'my-api', '5'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Invalid index'));
  });

  it('exits 1 for non-numeric index', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, pii: { policies: [{ enabled: true, target: 'both' as const }] } }]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'pii', 'remove', 'my-api', 'foo'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Invalid index'));
  });

  it('exits 1 on ApiError when index is valid', async () => {
    // GET succeeds, PATCH throws
    mockApi.mockResolvedValueOnce([{ ...baseRouter, pii: { policies: [{ enabled: true, target: 'both' as const }] } }])
           .mockRejectedValueOnce(new (await import('../api.js')).ApiError(500, 'server error'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'pii', 'remove', 'my-api', '0'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('server error'));
  });
});

// ─── router list ──────────────────────────────────────────────────────────────

describe('router list', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('shows table with routers', async () => {
    const routers = [
      { ...baseRouter, id: 'aaaa-bbbb-cccc-1234', tokens: [{ id: 't1' }], members: [{ userId: 'u1', role: 'editor' }] },
    ];
    mockApi.mockResolvedValueOnce(routers);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'list']);
    const out = lines.join('\n');
    expect(out).toContain('my-api');
    expect(out).toContain('5s');
  });

  it('--json prints a parseable array, also when empty', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'list', '--json']);
    expect(JSON.parse(lines.join('\n'))).toEqual([baseRouter]);
    mockApi.mockResolvedValueOnce([]);
    lines.length = 0;
    await makeCmd().parseAsync(['node', 'router', 'list', '--json']);
    expect(JSON.parse(lines.join('\n'))).toEqual([]);
  });

  it('shows empty state when no routers', async () => {
    mockApi.mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'list']);
    expect(lines.join('\n')).toContain('No routers yet');
  });

  it('exits 1 on error', async () => {
    mockApi.mockRejectedValueOnce(new Error('network fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'list'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('network fail'));
  });
});

describe('router auxiliary requests (ROUT-1220)', () => {
  const PUT = `/api/routers/${baseRouter.id}`;
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it.each([
    [['--auxiliary-requests', 'client'], { enabled: true, serveWith: 'client-model' }],
    [['--auxiliary-requests', 'models', '--auxiliary-model', 'a/1', '--auxiliary-model', 'b/2'], { enabled: true, serveWith: 'models', modelIds: ['a/1', 'b/2'] }],
  ])('edit %j sends the setting, the model order is the reserve order', async (args, body) => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', ...args]);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', PUT, expect.objectContaining({ auxiliaryRequests: body }));
  });

  it('edit off removes it, and an edit without the option leaves it alone', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--auxiliary-requests', 'off']);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', PUT, expect.objectContaining({ auxiliaryRequests: null }));
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--name', 'Renamed']);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', PUT, expect.not.objectContaining({ auxiliaryRequests: expect.anything() }));
  });

  it('create sends the setting', async () => {
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await makeCmd().parseAsync(['node', 'router', 'create', '--name', 'my-api', '--auxiliary-requests', 'models', '--auxiliary-model', 'a/1']);
    expect(mockApi.mock.calls.find(c => c[0] === 'POST')![2]).toMatchObject({ auxiliaryRequests: { enabled: true, serveWith: 'models', modelIds: ['a/1'] } });
  });

  it.each([
    [['edit', 'my-api', '--auxiliary-requests', 'models'], 'needs at least one --auxiliary-model'],
    [['edit', 'my-api', '--auxiliary-model', 'a/1'], 'needs --auxiliary-requests models'],
    [['edit', 'my-api', '--auxiliary-requests', 'client', '--auxiliary-model', 'a/1'], 'only used with'],
    [['edit', 'my-api', '--auxiliary-requests', 'sometimes'], 'use off, client or models'],
    [['create', '--name', 'x', '--kind', 'passthrough', '--auxiliary-requests', 'client'], 'kind router only'],
  ])('%j is refused locally before any request', async (args, text) => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => errors.push(a.join(' ')));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    mockApi.mockResolvedValue([baseRouter]);
    mockApi.mockClear();
    await expect(makeCmd().parseAsync(['node', 'router', ...args])).rejects.toThrow();
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errors.join('\n')).toContain(text);
    expect(mockApi.mock.calls.some(c => c[0] === 'PUT' || c[0] === 'POST')).toBe(false);
  });

  it('shows the server error with its field when the API refuses', async () => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => errors.push(a.join(' ')));
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new ApiError(400, 'auxiliaryRequests.modelIds[0]: not a chat model'));
    await expect(makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--auxiliary-requests', 'models', '--auxiliary-model', 'emb/1'])).rejects.toThrow();
    expect(errors.join('\n')).toContain('auxiliaryRequests.modelIds[0]');
  });

  it.each([
    [undefined, 'Auxiliary requests: off'],
    [{ enabled: false }, 'Auxiliary requests: off'],
    [{ enabled: true, serveWith: 'client-model' }, 'Auxiliary requests: served with the model the client asked for'],
    [{ enabled: true, serveWith: 'models', modelIds: ['a/1', 'b/2'] }, 'Auxiliary requests: dedicated models: a/1 > b/2'],
  ])('show prints %j', async (cfg, line) => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, ...(cfg ? { auxiliaryRequests: cfg } : {}) }]).mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    expect(lines.join('\n').replace(/\u001b\[[0-9;]*m/g, '')).toContain(line);
  });

  it('show does not print it for an orchestrator', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, kind: 'orchestrator', candidates: [] }]).mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    expect(lines.join('\n')).not.toContain('Auxiliary requests');
  });
});

// ─── router show ──────────────────────────────────────────────────────────────

describe('router show', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it.each([
    [{ keepModelInToolLoop: true }, 'Same model during tool use: on (every tool step of a task goes to the same model, on all protocols)'],
    [{ keepModelInToolLoop: false }, 'Same model during tool use: off (every tool step is routed again)'],
  ])('shows the tool loop switch %j (ROUT-1075)', async (state, line) => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, ...state }]).mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    expect(lines.join('\n').replace(/\u001b\[[0-9;]*m/g, '')).toContain(line);
  });

  it.each([
    [{ forwardUnreadableRequests: true }, 'Forward unreadable requests: yes'],
    [{}, 'Forward unreadable requests: no'],
  ])('shows whether unreadable requests are forwarded %j (RLY-702)', async (state, line) => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, ...state }]).mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    expect(lines.join('\n').replace(/\u001b\[[0-9;]*m/g, '')).toContain(line);
  });

  it.each([
    [{ reasoningOutput: 'hide' }, 'Reasoning output: hide (the reasoning is kept out of chat answers; the trace keeps it)'],
    [{ reasoningOutput: 'standard' }, "Reasoning output: standard (the model's reasoning goes back in each endpoint's standard field)"],
    [{}, "Reasoning output: default (the provider's answer goes out as is; set with router edit --reasoning-output)"],
  ])('shows the reasoning output %j (ROUT-1340)', async (state, line) => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, ...state }]).mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    expect(lines.join('\n').replace(/\u001b\[[0-9;]*m/g, '')).toContain(line);
  });

  it('does not show the tool loop switch for an orchestrator (ROUT-1075)', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, kind: 'orchestrator', candidates: [] }]).mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    expect(lines.join('\n')).not.toContain('Same model during tool use');
  });

  it('shows the inhibit switches as on when stored, whatever the deprecated aliases say (ROUT-1149)', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, inhibitCacheRewrites: true, inhibitCostlierModels: true, allowCacheRewrites: false, allowCostlierModels: false }]).mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('on (optimizers and compactor keep the cached prefix as sent; lift with router edit --no-inhibit-cache-rewrites)');
    expect(out).toContain('on (the requested model is a price ceiling; lift with router edit --no-inhibit-costlier-models)');
  });

  /** `router show` against a server that answers the cache settings with `cache` (an Error = refused). */
  async function showWith(router: Record<string, unknown>, cache: unknown, ...flags: string[]) {
    mockApi.mockImplementation(async (_m: string, path: string) => {
      if (path === '/api/routers') return [router];
      if (path.endsWith('/cache-settings')) { if (cache instanceof Error) throw cache; return cache; }
      return [];
    });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api', ...flags]);
    mockApi.mockReset();
    return lines.join('\n').replace(/\u001b\[[0-9;]*m/g, '');
  }
  const cacheSettings = {
    inhibitCacheRewrites: true,
    inhibitCostlierModels: false,
    models: [{ modelId: 'a', hasPromptCache: true }, { modelId: 'b', hasPromptCache: false }, { modelId: 'c', hasPromptCache: null }],
    optimizers: { mode: 'protected', steps: [{ id: 'ccr', cacheSafety: 'moves-prefix', skipped: true }, { id: 'rtk', cacheSafety: 'tail-only', skipped: false }] },
    compactor: { mode: 'always', waitsForLimit: true, triggerPercent: 90 },
  };

  it('shows the risk, the models with prompt cache and what is skipped for it (ROUT-1070)', async () => {
    const out = await showWith({ ...baseRouter, inhibitCacheRewrites: true }, cacheSettings);
    expect(out).toContain('Cache risk: rewriting a cached prefix makes the provider write the whole context again, at 1.25x the input price');
    expect(out).toContain('Models with prompt cache: 1 of 3, 1 not configured');
    expect(out).toContain('Skipped to keep the cache: ccr (optimizer step)');
    expect(out).not.toContain('rtk (optimizer step)');
    expect(out).toContain('Compactor held back for the cache: runs only over 90% of the context window on models with prompt cache');
  });

  it('says nothing about skips when nothing is skipped, and no model line without models (ROUT-1070)', async () => {
    const out = await showWith(baseRouter, { inhibitCacheRewrites: false, inhibitCostlierModels: false, models: [], compactor: { mode: 'if-needed', waitsForLimit: false } });
    expect(out).toContain('Cache risk:');
    expect(out).not.toContain('Skipped to keep the cache');
    expect(out).not.toContain('held back for the cache');
    expect(out).not.toContain('Models with prompt cache');
  });

  it('keeps showing the router when the cache details cannot be read (ROUT-1070)', async () => {
    const out = await showWith(baseRouter, new Error('Not Found'));
    expect(out).toContain('Cache details unavailable: Not Found');
    expect(out).toContain('Target models');
  });

  it('--json adds cacheSettings, and omits it when it cannot be read (ROUT-1070)', async () => {
    expect(JSON.parse(await showWith(baseRouter, cacheSettings, '--json')).cacheSettings).toEqual(cacheSettings);
    const failed = JSON.parse(await showWith(baseRouter, new Error('x'), '--json'));
    expect(failed.id).toBe(baseRouter.id);
    expect(failed).not.toHaveProperty('cacheSettings');
  });

  it('says that the price ceiling has no effect on an orchestrator (ROUT-1070)', async () => {
    const out = await showWith({ ...baseRouter, kind: 'orchestrator', candidates: [], inhibitCostlierModels: true }, { ...cacheSettings, models: [] });
    expect(out).toContain('Inhibit costlier models: on (no effect on a router of kind orchestrator)');
  });

  it('shows router details with members and tokens', async () => {
    const router = {
      ...baseRouter,
      routingModelId: 'gpt-4',
      fallbackRoutingModelIds: ['gpt-3.5'],
      policies: [{ type: 'health' as const, enabled: true }],
      models: [{ modelId: 'openai/gpt-4', prompt: 'Use for complex tasks' }],
      tokens: [{ id: 't1', tokenSnippet: 'abc123', createdAt: '2024-01-01T00:00:00Z', labels: ['prod'], models: [{ modelId: 'gpt-4', limits: [{ metric: 'cost' as const, windowType: 'period' as const, period: 'hourly' as const, value: 10 }] }] }],
      members: [{ userId: 'u1', role: 'editor' }],
    };
    mockApi.mockResolvedValueOnce([router])
           .mockResolvedValueOnce([{ id: 'u1', email: 'alice@example.com' }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('my-api');
    expect(out).toContain('gpt-4');
    expect(out).toContain('alice@example.com');
    expect(out).toContain('prod');
    expect(out).toContain('health');
    expect(out).toContain('never used'); // RLY-634
    // ROUT-864: plain wording, off by default
    expect(out).toContain('Same model during tool use:');
    // ROUT-1149: both inhibit switches are shown, off when absent
    expect(out).toContain('Inhibit cache rewrites: ');
    expect(out).toContain('off (a cached prefix may be rewritten; inhibit with router edit --inhibit-cache-rewrites)');
    expect(out).toContain('Inhibit costlier models: ');
    expect(out).toContain('off (a costlier model may be served; inhibit with router edit --inhibit-costlier-models)');
    expect(out).toContain('off (every tool step is routed again)');
    expect(out).toContain('Optimizers: ');
    expect(out).toContain('off (no optimizer runs; change with router edit --optimizers)');
  });

  it('viewer without user:read: 403 on /api/users degrades to ids, exit 0 (ROUT-801)', async () => {
    const { ApiError } = await import('../api.js');
    const router = { ...baseRouter, members: [{ userId: 'u1234567890', role: 'editor' }] };
    mockApi.mockResolvedValueOnce([router]).mockRejectedValueOnce(new ApiError(403, 'Required permission: user:read'));
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('my-api');
    expect(out).toContain('u1234567');
    expect(out).toContain('emails not readable');
  });

  it('member list: 403 on /api/users degrades to ids (ROUT-801)', async () => {
    const { ApiError } = await import('../api.js');
    const router = { ...baseRouter, members: [{ userId: 'u1234567890', role: 'viewer' }] };
    mockApi.mockResolvedValueOnce([router]).mockRejectedValueOnce(new ApiError(403, 'x'));
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'member', 'list', 'my-api']);
    expect(lines.join('\n')).toContain('emails not readable');
  });

  it('non-403 error on /api/users stays an error (ROUT-801)', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    mockApi.mockResolvedValueOnce([{ ...baseRouter, members: [{ userId: 'u1', role: 'editor' }] }]).mockRejectedValueOnce(new Error('boom'));
    await expect(makeCmd().parseAsync(['node', 'router', 'show', 'my-api'])).rejects.toThrow('exit');
    exit.mockRestore();
  });

  it('warns on a low timeout with a local provider model', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, timeoutMs: 2000, models: [{ modelId: 'ollama/llama3' }] }]).mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    expect(lines.join('\n')).toContain('Upstream provider error');
  });

  it('no local-timeout warning with a cloud model or high timeout', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, timeoutMs: 30000, models: [{ modelId: 'ollama/llama3' }] }]).mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    expect(lines.join('\n')).not.toContain('Upstream provider error');
  });

  it('shows empty states for no models/tokens/members', async () => {
    mockApi.mockResolvedValueOnce([baseRouter])
           .mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('(none)');
  });

  it('shows unknown userId as gray snippet when user not found in list', async () => {
    const router = {
      ...baseRouter,
      members: [{ userId: 'unknown-user-id', role: 'viewer' }],
    };
    mockApi.mockResolvedValueOnce([router])
           .mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    const out = lines.join('\n');
    // resolveUserEmail returns a gray snippet when user not found
    expect(out).toContain('unknown-');
  });

  it('shows model with long prompt truncated', async () => {
    const router = {
      ...baseRouter,
      models: [{ modelId: 'openai/gpt-4', prompt: 'A'.repeat(80) }],
    };
    mockApi.mockResolvedValueOnce([router])
           .mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('…');
  });

  it('exits 1 when router not found', async () => {
    mockApi.mockResolvedValueOnce([]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'show', 'no-such-router'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('exits 1 on ApiError', async () => {
    mockApi.mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'show', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('shows no-routing-model and no-fallbacks states', async () => {
    mockApi.mockResolvedValueOnce([baseRouter])
           .mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('(not set)');
    expect(out).toContain('(none');
  });

  it('lists candidates by name and order (priority), with no weight or raw id shown', async () => {
    const orchestrator = { ...baseRouter, kind: 'orchestrator' as const, candidates: [{ routerId: 'r-1', name: 'r-1-name' }, { routerId: 'r-2', name: 'r-2-name' }] };
    mockApi.mockResolvedValueOnce([orchestrator])
           .mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('Candidates');
    expect(out).toContain('r-1-name');
    expect(out).toContain('r-2-name');
    expect(out).not.toContain('weight');
    expect(out).not.toContain('r-1)');
  });

  it('skips the Candidates section for a plain router', async () => {
    mockApi.mockResolvedValueOnce([baseRouter])
           .mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).not.toContain('Candidates');
  });

  it('prints the effective security pipeline from the service (ROUT-697)', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, securityProfileId: null }])
           .mockResolvedValueOnce([]).mockResolvedValueOnce(undefined) /* cache settings */
           .mockResolvedValueOnce({ pipeline: { kind: 'none', label: 'None' }, guardrails: { rules: [] }, pii: { policies: [] } });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/security/preview', { routerId: baseRouter.id });
    expect(out).toMatch(/Profile:\s+none \(no profile\)/);
    expect(out).toMatch(/Guardrails:\s+\(none\)/);
    expect(out).toMatch(/PII:\s+\(none\)/);
  });

  it('lists the rules of the profile the router runs (ROUT-697)', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, securityProfileId: 'sec-1' }])
           .mockResolvedValueOnce([]).mockResolvedValueOnce(undefined) /* cache settings */
           .mockResolvedValueOnce({
             pipeline: { kind: 'profile', profileId: 'sec-1', label: 'Strict' },
             guardrails: { rules: [{ type: 'regex', target: 'input', block: true }, { type: 'topic', target: 'both', enabled: false }] },
             pii: { policies: [{ target: 'input' }, { target: 'both', mode: 'reversible' }] },
           });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('Strict (sec-1)');
    expect(out).toContain('regex (input, blocking), topic (both, disabled)');
    expect(out).toContain('redaction (input), reversible masking');
    expect(out).not.toContain('reversible masking (both)');
  });

  it('security section says not readable when the preview fails', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce([]).mockResolvedValueOnce(undefined) /* cache settings */.mockRejectedValueOnce(new Error('forbidden'));
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    expect(lines.join('\n')).toContain('(not readable)');
  });

  it('--json round-trips kind and candidates', async () => {
    const orchestrator = { ...baseRouter, kind: 'orchestrator' as const, candidates: [{ routerId: 'r-1', name: 'r-1-name' }] };
    mockApi.mockResolvedValueOnce([orchestrator]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api', '--json']);
    const parsed = JSON.parse(lines.join('\n'));
    expect(parsed.kind).toBe('orchestrator');
    expect(parsed.candidates).toEqual([{ routerId: 'r-1', name: 'r-1-name' }]);
  });
});

// ─── router create ────────────────────────────────────────────────────────────

describe('router create', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('create notes the local-model timeout advice when the timeout is low, not when it is high', async () => {
    for (const [t, expected] of [['2000', true], ['30000', false]] as const) {
      mockApi.mockResolvedValueOnce({ ...baseRouter, token: 'sk-rt-abc123' });
      const lines: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
      await makeCmd().parseAsync(['node', 'router', 'create', '--name', 'my-api', '--timeout', t]);
      expect(lines.join('\n').includes('Upstream provider error')).toBe(expected);
    }
  });

  it('creates router with defaults and shows token', async () => {
    const resp = { ...baseRouter, token: 'sk-rt-abc123' };
    mockApi.mockResolvedValueOnce(resp);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'create', '--name', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('my-api');
    expect(out).toContain('sk-rt-abc123');
    const postCall = mockApi.mock.calls.find(c => c[0] === 'POST');
    expect(postCall![2]).toMatchObject({ name: 'my-api', timeoutMs: 30000, autoRouting: true });
  });

  it('creates router with routing model and custom timeout', async () => {
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await makeCmd().parseAsync(['node', 'router', 'create', '--name', 'my-api', '--timeout', '10000', '--routing-model', 'gpt-4']);
    const postCall = mockApi.mock.calls.find(c => c[0] === 'POST');
    expect(postCall![2]).toMatchObject({ timeoutMs: 10000, routingModelId: 'gpt-4' });
  });

  it('creates router with auto-routing disabled', async () => {
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await makeCmd().parseAsync(['node', 'router', 'create', '--name', 'my-api', '--no-auto-routing']);
    const postCall = mockApi.mock.calls.find(c => c[0] === 'POST');
    expect(postCall![2]).toMatchObject({ autoRouting: false });
  });

  it('shows next steps even when no token in response', async () => {
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'create', '--name', 'my-api']);
    expect(lines.join('\n')).toContain('Next steps');
  });

  it('exits 1 on 409 conflict, printing the real server message', async () => {
    mockApi.mockRejectedValueOnce(new (await import('../api.js')).ApiError(409, 'A router named "Test" already exists'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'create', '--name', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('A router named "Test" already exists'));
  });

  it('exits 1 on non-ApiError', async () => {
    mockApi.mockRejectedValueOnce(new Error('network fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'create', '--name', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('network fail'));
  });

  it('exits 1 on other ApiError', async () => {
    mockApi.mockRejectedValueOnce(new (await import('../api.js')).ApiError(500, 'server error'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'create', '--name', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('server error'));
  });

  it('creates an orchestrator with --kind and a single --candidate', async () => {
    mockApi.mockResolvedValueOnce({ ...baseRouter, kind: 'orchestrator', candidates: [{ routerId: 'r-1', name: 'r-1-name' }] });
    await makeCmd().parseAsync(['node', 'router', 'create', '--name', 'my-api', '--kind', 'orchestrator', '--candidate', 'r-1']);
    const postCall = mockApi.mock.calls.find(c => c[0] === 'POST');
    expect(postCall![2]).toMatchObject({ kind: 'orchestrator', candidates: [{ routerId: 'r-1' }] });
  });

  it('accumulates repeatable --candidate into multiple entries, order of repetition preserved (AC9)', async () => {
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await makeCmd().parseAsync(['node', 'router', 'create', '--name', 'my-api', '--kind', 'orchestrator', '--candidate', 'r-2', '--candidate', 'r-1']);
    const postCall = mockApi.mock.calls.find(c => c[0] === 'POST');
    expect(postCall![2]).toMatchObject({
      candidates: [{ routerId: 'r-2' }, { routerId: 'r-1' }],
    });
  });

  it('does not send kind/candidates when --kind and --candidate are omitted', async () => {
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await makeCmd().parseAsync(['node', 'router', 'create', '--name', 'my-api']);
    const postCall = mockApi.mock.calls.find(c => c[0] === 'POST');
    expect(postCall![2]).not.toHaveProperty('kind');
    expect(postCall![2]).not.toHaveProperty('candidates');
  });

  it('exits 1 on invalid --kind value', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'create', '--name', 'my-api', '--kind', 'bogus'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('--kind must be one of'));
  });

  it('exits 1 on legacy --candidate <routerId>:<weight> syntax, naming the replacement (AC8)', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'create', '--name', 'my-api', '--kind', 'orchestrator', '--candidate', 'r-1:2'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('--candidate <routerId>'));
  });

  it('exits 1 when old and new --candidate syntax are mixed in the same invocation (EC3)', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync([
      'node', 'router', 'create', '--name', 'my-api', '--kind', 'orchestrator',
      '--candidate', 'r-1', '--candidate', 'r-2:3',
    ])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('--candidate <routerId>'));
    // whole command fails — no partial parse, POST never sent
    expect(mockApi.mock.calls.find(c => c[0] === 'POST')).toBeUndefined();
  });

  it('surfaces the server EC2 error on stderr when an orchestrator has no candidates', async () => {
    mockApi.mockRejectedValueOnce(new (await import('../api.js')).ApiError(400, 'An orchestrator needs at least one candidate router'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'create', '--name', 'my-api', '--kind', 'orchestrator'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('An orchestrator needs at least one candidate router'));
  });

  it('attaches a period limit to the matching --candidate via --candidate-limit', async () => {
    mockApi.mockResolvedValueOnce({ ...baseRouter, kind: 'orchestrator' });
    await makeCmd().parseAsync([
      'node', 'router', 'create', '--name', 'my-api', '--kind', 'orchestrator',
      '--candidate', 'r-1', '--candidate', 'r-2',
      '--candidate-limit', 'r-1:cost:period:daily:50',
    ]);
    const postCall = mockApi.mock.calls.find(c => c[0] === 'POST');
    expect(postCall![2]).toMatchObject({
      candidates: [
        { routerId: 'r-1', limits: [{ metric: 'cost', windowType: 'period', period: 'daily', value: 50 }] },
        { routerId: 'r-2' },
      ],
    });
  });

  it('attaches a rolling limit to the matching --candidate via --candidate-limit', async () => {
    mockApi.mockResolvedValueOnce({ ...baseRouter, kind: 'orchestrator' });
    await makeCmd().parseAsync([
      'node', 'router', 'create', '--name', 'my-api', '--kind', 'orchestrator',
      '--candidate', 'r-1',
      '--candidate-limit', 'r-1:calls:rolling:1:day:100',
    ]);
    const postCall = mockApi.mock.calls.find(c => c[0] === 'POST');
    expect(postCall![2]).toMatchObject({
      candidates: [
        { routerId: 'r-1', limits: [{ metric: 'calls', windowType: 'rolling', rollingAmount: 1, rollingUnit: 'day', value: 100 }] },
      ],
    });
  });

  it('exits 1 when --candidate-limit is given without --candidate', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync([
      'node', 'router', 'create', '--name', 'my-api', '--kind', 'orchestrator',
      '--candidate-limit', 'r-1:cost:period:daily:50',
    ])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('--candidate-limit requires at least one --candidate'));
  });

  it('exits 1 when --candidate-limit references a router ID not in --candidate', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync([
      'node', 'router', 'create', '--name', 'my-api', '--kind', 'orchestrator',
      '--candidate', 'r-1', '--candidate-limit', 'r-2:cost:period:daily:50',
    ])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('references router ID "r-2"'));
  });

  it('exits 1 on malformed --candidate-limit spec', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync([
      'node', 'router', 'create', '--name', 'my-api', '--kind', 'orchestrator',
      '--candidate', 'r-1', '--candidate-limit', 'r-1:cost:bogus',
    ])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Invalid limit spec'));
  });
});

// ─── router edit ──────────────────────────────────────────────────────────────

describe('router edit', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('exits 1 when no flags provided', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'edit', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('at least --name, --timeout, --trace-content, --moderation-fallback, --quota-priority, --quota-last-resort, --quota-alert / --no-quota-alert, --quota-alert-tokens, --alert-quota-tokens-per-hour, --alert-cache-writes-per-message, --keep-model-in-tool-loop, --reasoning-output, --auxiliary-requests, --optimizers / --no-optimizers, --security / --no-security, --forward-unreadable / --no-forward-unreadable, --inhibit-cache-rewrites / --no-inhibit-cache-rewrites, --inhibit-costlier-models / --no-inhibit-costlier-models or --candidate'));
  });

  it('sets and clears quotaPriority, and refuses both flags together (ROUT-573)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--quota-priority']);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.objectContaining({ quotaPriority: true }));
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--no-quota-priority']);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.objectContaining({ quotaPriority: false }));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--quota-priority', '--no-quota-priority'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('sets and clears quotaLastResort, and refuses both flags together (ROUT-1059)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--quota-last-resort']);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.objectContaining({ quotaLastResort: true }));
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--no-quota-last-resort']);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.objectContaining({ quotaLastResort: false }));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--quota-last-resort', '--no-quota-last-resort'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('create sends quotaLastResort only when the flag is given (the server default is true)', async () => {
    mockApi.mockResolvedValueOnce({ id: 'new', name: 'N', token: 't' });
    await makeCmd().parseAsync(['node', 'router', 'create', '--name', 'N']);
    expect(mockApi.mock.calls[0]![2]).not.toHaveProperty('quotaLastResort');
    mockApi.mockResolvedValueOnce({ id: 'new', name: 'N', token: 't' });
    await makeCmd().parseAsync(['node', 'router', 'create', '--name', 'N', '--no-quota-last-resort']);
    expect(mockApi.mock.calls[1]![2]).toMatchObject({ quotaLastResort: false });
  });

  it('writes forwardUnreadableRequests, warns while security is off, and refuses both flags together (RLY-702)', async () => {
    const edit = async (router: object, ...flags: string[]) => {
      mockApi.mockReset();
      vi.mocked(console.error).mockClear();
      mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
      await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', ...flags]);
    };
    await edit(baseRouter, '--forward-unreadable');
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.objectContaining({ forwardUnreadableRequests: true }));
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('security is off'));
    await edit({ ...baseRouter, securityEnabled: true }, '--forward-unreadable');
    expect(console.error).not.toHaveBeenCalledWith(expect.stringContaining('security is off'));
    await edit(baseRouter, '--no-forward-unreadable');
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.objectContaining({ forwardUnreadableRequests: false }));
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(edit(baseRouter, '--forward-unreadable', '--no-forward-unreadable')).rejects.toThrow('exit');
  });

  it('create sends forwardUnreadableRequests only when the flag is given (RLY-702)', async () => {
    mockApi.mockReset();
    vi.mocked(console.error).mockClear();
    mockApi.mockResolvedValueOnce({ id: 'new', name: 'N', token: 't' });
    await makeCmd().parseAsync(['node', 'router', 'create', '--name', 'N']);
    expect(mockApi.mock.calls[0]![2]).not.toHaveProperty('forwardUnreadableRequests');
    mockApi.mockResolvedValueOnce({ id: 'new', name: 'N', token: 't' });
    await makeCmd().parseAsync(['node', 'router', 'create', '--name', 'N', '--forward-unreadable']);
    expect(mockApi.mock.calls[1]![2]).toMatchObject({ forwardUnreadableRequests: true });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('security is off'));
  });

  it('sets the quota token alert, merging the flags with the saved one (ROUT-1062)', async () => {
    const edit = async (router: object, ...flags: string[]) => {
      mockApi.mockReset();
      mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
      await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', ...flags]);
      return (mockApi.mock.calls[1]![2] as { quotaConsumptionAlert?: unknown }).quotaConsumptionAlert;
    };
    const saved = { ...baseRouter, quotaConsumptionAlert: { tokensPerHour: 500, enabled: true } };
    expect(await edit(baseRouter, '--quota-alert', '--quota-alert-tokens', '1000')).toEqual({ tokensPerHour: 1000, enabled: true });
    expect(await edit(baseRouter, '--quota-alert-tokens', '1000')).toEqual({ tokensPerHour: 1000, enabled: false });
    expect(await edit(saved, '--no-quota-alert')).toEqual({ tokensPerHour: 500, enabled: false });
    expect(await edit(saved, '--quota-alert-tokens', '900')).toEqual({ tokensPerHour: 900, enabled: true });
    expect(await edit(baseRouter, '--no-quota-alert')).toBeNull();
    expect(await edit(saved, '--name', 'x')).toBeUndefined();
  });

  it.each([
    [['--quota-alert'], 'needs a threshold'],
    [['--quota-alert-tokens', '0'], 'at least 1'],
    [['--quota-alert-tokens', '1.5'], 'at least 1'],
    [['--quota-alert', '--no-quota-alert'], 'cannot be used together'],
  ])('refuses %j and writes nothing (ROUT-1062)', async (flags, message) => {
    mockApi.mockReset();
    mockApi.mockResolvedValue([baseRouter]);
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', ...flags])).rejects.toThrow('exit');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(mockApi.mock.calls.filter(c => c[0] === 'PUT')).toHaveLength(0);
  });

  it('create sends the quota token alert only when asked; show prints it (ROUT-1062)', async () => {
    mockApi.mockReset();
    mockApi.mockResolvedValue({ id: 'new', name: 'N', token: 't' });
    await makeCmd().parseAsync(['node', 'router', 'create', '--name', 'N']);
    expect(mockApi.mock.calls[0]![2]).not.toHaveProperty('quotaConsumptionAlert');
    await makeCmd().parseAsync(['node', 'router', 'create', '--name', 'N', '--quota-alert', '--quota-alert-tokens', '10']);
    expect(mockApi.mock.calls[1]![2]).toMatchObject({ quotaConsumptionAlert: { tokensPerHour: 10, enabled: true } });
    mockApi.mockReset();
    mockApi.mockImplementation(async (_m: string, url: string) => (url === '/api/routers' ? [{ ...baseRouter, quotaConsumptionAlert: { tokensPerHour: 10 } }] : []));
    vi.mocked(console.log).mockClear();
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    const out = vi.mocked(console.log).mock.calls.map(c => c.join(' ')).join('\n');
    expect(out).toContain('off (threshold 10 tokens per hour)');
  });

  it('sets the consumption alerts, off keeps the saved threshold, the other alert is kept (ROUT-1275)', async () => {
    const edit = async (router: object, ...flags: string[]) => {
      mockApi.mockReset();
      mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
      await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', ...flags]);
      return (mockApi.mock.calls[1]![2] as { usageAlerts?: unknown }).usageAlerts;
    };
    const saved = { ...baseRouter, usageAlerts: { quotaRate: { enabled: true, maxTokensPerHour: 500 }, cacheWrites: { enabled: true, maxTokensPerMessage: 40 } } };
    expect(await edit(baseRouter, '--alert-quota-tokens-per-hour', '1000')).toEqual({ quotaRate: { enabled: true, maxTokensPerHour: 1000 } });
    expect(await edit(saved, '--alert-quota-tokens-per-hour', 'off')).toEqual({ quotaRate: { enabled: false, maxTokensPerHour: 500 }, cacheWrites: { enabled: true, maxTokensPerMessage: 40 } });
    expect(await edit(saved, '--alert-cache-writes-per-message', '60', '--alert-quota-tokens-per-hour', '700')).toEqual({ quotaRate: { enabled: true, maxTokensPerHour: 700 }, cacheWrites: { enabled: true, maxTokensPerMessage: 60 } });
    expect(await edit(baseRouter, '--alert-cache-writes-per-message', 'off')).toEqual({});
    expect(await edit(saved, '--name', 'x')).toBeUndefined();
  });

  it.each([
    [['--alert-quota-tokens-per-hour', '0'], '--alert-quota-tokens-per-hour must be a whole number of at least 1, or off'],
    [['--alert-quota-tokens-per-hour', '1.5'], '--alert-quota-tokens-per-hour must be a whole number of at least 1, or off'],
    [['--alert-cache-writes-per-message', '-3'], '--alert-cache-writes-per-message must be a whole number of at least 1, or off'],
    [['--alert-cache-writes-per-message', 'x'], '--alert-cache-writes-per-message must be a whole number of at least 1, or off'],
  ])('refuses %j without any call (ROUT-1275)', async (flags, message) => {
    mockApi.mockReset();
    mockApi.mockResolvedValue([baseRouter]);
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', ...flags])).rejects.toThrow('exit');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(mockApi).not.toHaveBeenCalled();
    await expect(makeCmd().parseAsync(['node', 'router', 'create', '--name', 'N', ...flags])).rejects.toThrow('exit');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('refuses the alerts on a router of another kind, and prints the 403 of a viewer (ROUT-1275)', async () => {
    mockApi.mockReset();
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'create', '--name', 'P', '--kind', 'passthrough', '--alert-quota-tokens-per-hour', '5'])).rejects.toThrow('exit');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Consumption alerts apply to routers of kind router only'));
    expect(mockApi).not.toHaveBeenCalled();
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new ApiError(403, 'Required permission: router:write'));
    await expect(makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--alert-quota-tokens-per-hour', '5'])).rejects.toThrow('exit');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('router:write'));
  });

  it('create sends the consumption alerts only when asked; show prints them (ROUT-1275)', async () => {
    mockApi.mockReset();
    mockApi.mockResolvedValue({ id: 'new', name: 'N', token: 't' });
    await makeCmd().parseAsync(['node', 'router', 'create', '--name', 'N']);
    expect(mockApi.mock.calls[0]![2]).not.toHaveProperty('usageAlerts');
    await makeCmd().parseAsync(['node', 'router', 'create', '--name', 'N', '--alert-quota-tokens-per-hour', '200000', '--alert-cache-writes-per-message', 'off']);
    expect(mockApi.mock.calls[1]![2]).toMatchObject({ usageAlerts: { quotaRate: { enabled: true, maxTokensPerHour: 200000 } } });
    expect((mockApi.mock.calls[1]![2] as { usageAlerts: object }).usageAlerts).not.toHaveProperty('cacheWrites');
    const show = async (router: object) => {
      mockApi.mockReset();
      mockApi.mockImplementation(async (_m: string, url: string) => (url === '/api/routers' ? [router] : []));
      vi.mocked(console.log).mockClear();
      await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
      return vi.mocked(console.log).mock.calls.map(c => c.join(' ')).join('\n');
    };
    expect(await show({ ...baseRouter, usageAlerts: { quotaRate: { enabled: true, maxTokensPerHour: 200000 }, cacheWrites: { enabled: false, maxTokensPerMessage: 40 } } }))
      .toContain('Consumption alerts: quota per hour > 200,000 tokens (on) · cache writes per message > 40 tokens (off)');
    expect(await show(baseRouter)).toContain('Consumption alerts: none');
  });

  it('turns the optimizers switch on and off, and refuses both flags together (ROUT-923)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--optimizers']);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.objectContaining({ optimizersEnabled: true }));
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--no-optimizers']);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.objectContaining({ optimizersEnabled: false }));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--optimizers', '--no-optimizers'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  // ROUT-924: the security switch; turning it off from on is confirmed before anything is written.
  describe('security switch', () => {
    const onRouter = { ...baseRouter, securityEnabled: true };
    const preview = { pipeline: { kind: 'custom', label: 'Custom' }, guardrails: { rules: [] }, pii: { policies: [] }, active: { rules: 2, piiPolicies: 1 } };
    const putCalls = () => mockApi.mock.calls.filter(c => c[0] === 'PUT');
    const setTty = (value: boolean | undefined) => Object.defineProperty(process.stdin, 'isTTY', { value, configurable: true });
    const savedTty = process.stdin.isTTY;
    afterEach(() => { setTty(savedTty); vi.doUnmock('inquirer'); });

    it('--security turns the switch on with no confirmation', async () => {
      mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
      await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--security']);
      expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.objectContaining({ securityEnabled: true }));
      expect(mockApi).not.toHaveBeenCalledWith('POST', '/api/security/preview', expect.anything());
    });

    it('--no-security on a router that is off: no question, the flag only, no confirmation sent', async () => {
      mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
      await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--no-security']);
      const [, , body] = putCalls()[0]!;
      expect(body).toEqual(expect.objectContaining({ securityEnabled: false }));
      expect(body).not.toHaveProperty('confirmDisableSecurity');
    });

    it('--no-security --yes on a router that is on: shows what stops, sends the confirmation', async () => {
      mockApi.mockResolvedValueOnce([onRouter]).mockResolvedValueOnce(preview).mockResolvedValueOnce(undefined);
      await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--no-security', '--yes']);
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('stops 2 rule(s) and 1 PII policy'));
      expect(mockApi).toHaveBeenCalledWith('POST', '/api/security/preview', { routerId: baseRouter.id });
      expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.objectContaining({ securityEnabled: false, confirmDisableSecurity: true }));
    });

    it('without a terminal and without --yes: exits 1 and writes nothing', async () => {
      setTty(false);
      mockApi.mockResolvedValueOnce([onRouter]).mockResolvedValueOnce(preview);
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
      await expect(makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--no-security', '--name', 'renamed'])).rejects.toThrow('exit');
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(putCalls()).toHaveLength(0);
    });

    it('a refused confirmation prints Cancelled and writes nothing, not even the other options', async () => {
      setTty(true);
      vi.doMock('inquirer', () => ({ default: { prompt: vi.fn().mockResolvedValueOnce({ ok: false }) } }));
      mockApi.mockResolvedValueOnce([onRouter]).mockResolvedValueOnce(preview);
      await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--no-security', '--name', 'renamed']);
      expect(console.log).toHaveBeenCalledWith('Cancelled.');
      expect(putCalls()).toHaveLength(0);
    });

    it('--security and --no-security together are refused', async () => {
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
      await expect(makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--security', '--no-security'])).rejects.toThrow('exit');
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });

  it('turns trace content capture on and back off', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--trace-content']);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.objectContaining({ traceContent: true }));

    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--no-trace-content']);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.objectContaining({ traceContent: false }));
  });

  it('turns tool-loop model keeping on and off, and leaves it untouched otherwise (ROUT-764)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--keep-model-in-tool-loop']);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.objectContaining({ keepModelInToolLoop: true }));
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--no-keep-model-in-tool-loop']);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.objectContaining({ keepModelInToolLoop: false }));
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--name', 'Renamed']);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.not.objectContaining({ keepModelInToolLoop: expect.anything() }));
  });

  it.each([
    ['standard', 'standard'],
    ['hide', 'hide'],
    ['default', null],
  ])('router edit --reasoning-output %s sends %j (ROUT-1340)', async (value, sent) => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--reasoning-output', value]);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.objectContaining({ reasoningOutput: sent }));
  });

  it('router edit --reasoning-output refuses another value before any call, and leaves the field out otherwise (ROUT-1340)', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockApi.mockClear();
    await expect(makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--reasoning-output', 'off'])).rejects.toThrow('exit');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Invalid --reasoning-output "off": use standard, hide or default'));
    expect(mockApi).not.toHaveBeenCalled();
    exit.mockRestore();
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--name', 'Renamed']);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.not.objectContaining({ reasoningOutput: expect.anything() }));
  });

  it.each([
    ['--inhibit-cache-rewrites', { inhibitCacheRewrites: true }],
    ['--no-inhibit-cache-rewrites', { inhibitCacheRewrites: false }],
    ['--inhibit-costlier-models', { inhibitCostlierModels: true }],
    ['--no-inhibit-costlier-models', { inhibitCostlierModels: false }],
  ])('edit %s sends the inhibition (ROUT-1070)', async (flag, sent) => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', flag]);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.objectContaining(sent));
  });

  it('edit and create send no inhibition without a flag (ROUT-1070)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--name', 'Renamed']);
    mockApi.mockResolvedValueOnce({ id: 'n' });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await makeCmd().parseAsync(['node', 'router', 'create', '--name', 'N']);
    for (const c of mockApi.mock.calls.filter((c) => c[0] !== 'GET')) {
      expect(c[2]).not.toHaveProperty('inhibitCacheRewrites');
      expect(c[2]).not.toHaveProperty('inhibitCostlierModels');
    }
  });

  it('create sends the inhibitions (ROUT-1070)', async () => {
    mockApi.mockResolvedValueOnce({ id: 'n' });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await makeCmd().parseAsync(['node', 'router', 'create', '--name', 'N', '--inhibit-cache-rewrites', '--no-inhibit-costlier-models']);
    expect(mockApi).toHaveBeenLastCalledWith('POST', '/api/routers', expect.objectContaining({ inhibitCacheRewrites: true, inhibitCostlierModels: false }));
  });

  it.each([
    [['edit', 'my-api'], '--inhibit-cache-rewrites', '--no-inhibit-cache-rewrites'],
    [['edit', 'my-api'], '--inhibit-costlier-models', '--no-inhibit-costlier-models'],
    [['create', '--name', 'N'], '--inhibit-cache-rewrites', '--no-inhibit-cache-rewrites'],
    [['create', '--name', 'N'], '--inhibit-costlier-models', '--no-inhibit-costlier-models'],
  ])('%j refuses %s with %s, without a request (ROUT-1070)', async (cmd, on, off) => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(makeCmd().parseAsync(['node', 'router', ...cmd, on, off])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('no longer knows the allow flags (ROUT-1070)', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await expect(makeCmd().commands.find((c) => c.name() === 'edit')!.exitOverride().parseAsync(['node', 'edit', 'my-api', '--allow-cache-rewrites'])).rejects.toThrow('unknown option');
  });

  it.each([
    ['edit', ['edit', 'my-api', '--inhibit-cache-rewrites'], 'optimizers:manage'],
    ['create', ['create', '--name', 'N', '--inhibit-costlier-models'], 'router:write'],
  ])('%s without the permission says which one is missing (ROUT-1070)', async (verb, args, permission) => {
    const { ApiError } = await import('../api.js');
    const denied = new ApiError(403, `Required permission: ${permission}`);
    if (verb === 'edit') mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(denied);
    else mockApi.mockRejectedValueOnce(denied);
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => errors.push(a.join(' ')));
    await expect(makeCmd().parseAsync(['node', 'router', ...args])).rejects.toThrow('exit');
    expect(errors.join('\n')).toContain(`Required permission: ${permission}`);
  });

  it('turns moderation fallback on and back off, and leaves it untouched otherwise', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--moderation-fallback']);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.objectContaining({ moderationFallback: true }));

    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--no-moderation-fallback']);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.objectContaining({ moderationFallback: false }));

    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--name', 'Renamed']);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.not.objectContaining({ moderationFallback: expect.anything() }));
  });

  it('leaves trace content untouched when neither flag is given', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--name', 'Renamed']);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.not.objectContaining({ traceContent: expect.anything() }));
  });

  it('sets the notification channel override resolving name or id', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce([{ id: 'c1', name: 'hook' }]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--notification-channel', 'hook']);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.objectContaining({ notifications: { channels: ['c1'] } }));
  });

  it('clears the notification channel override', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--no-notification-channels']);
    expect(mockApi).toHaveBeenLastCalledWith('PUT', `/api/routers/${baseRouter.id}`, expect.objectContaining({ notifications: null }));
  });

  it('exits 1 on an unknown notification channel', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce([]);
    await expect(makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--notification-channel', 'nope'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('not found'));
  });

  it('updates router name', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--name', 'new-name']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    expect(putCall![2]).toMatchObject({ name: 'new-name' });
    expect(lines.join('\n')).toContain('updated');
  });

  it('edit warns on a low timeout with a local model', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, models: [{ modelId: 'ollama/llama3' }] }]).mockResolvedValueOnce(undefined);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--timeout', '2000']);
    expect(lines.join('\n')).toContain('Upstream provider error');
  });

  it('updates router timeout', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--timeout', '10000']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    expect(putCall![2]).toMatchObject({ timeoutMs: 10000 });
  });

  it('exits 1 on 409 conflict, printing the real server message', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new (await import('../api.js')).ApiError(409, 'A router named "new-name" already exists'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--name', 'new-name'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('A router named "new-name" already exists'));
  });

  it('exits 1 on non-ApiError', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new Error('network fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--name', 'x'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('network fail'));
  });

  it('exits 1 on other ApiError', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new (await import('../api.js')).ApiError(500, 'server error'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--name', 'x'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('server error'));
  });

  it('replaces the whole candidates array when --candidate is given, order of repetition preserved (AC9)', async () => {
    const orchestrator = { ...baseRouter, kind: 'orchestrator' as const, candidates: [{ routerId: 'old-1', name: 'old' }] };
    mockApi.mockResolvedValueOnce([orchestrator]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--candidate', 'new-2', '--candidate', 'new-1']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    expect(putCall![2]).toMatchObject({
      candidates: [{ routerId: 'new-2' }, { routerId: 'new-1' }],
    });
  });

  it('does not touch candidates when --candidate is omitted', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--name', 'renamed']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    expect(putCall![2]).not.toHaveProperty('candidates');
  });

  it('exits 1 on legacy --candidate <routerId>:<weight> syntax, naming the replacement (AC8)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'edit', 'my-api', '--candidate', 'r-1:5'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('--candidate <routerId>'));
  });

  it('exits 1 when old and new --candidate syntax are mixed on edit (EC3)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync([
      'node', 'router', 'edit', 'my-api', '--candidate', 'r-1', '--candidate', 'r-2:3',
    ])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('--candidate <routerId>'));
    expect(mockApi.mock.calls.find(c => c[0] === 'PUT')).toBeUndefined();
  });

  it('attaches a limit to the matching --candidate via --candidate-limit', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync([
      'node', 'router', 'edit', 'my-api',
      '--candidate', 'new-1', '--candidate', 'new-2',
      '--candidate-limit', 'new-1:cost:period:daily:50',
    ]);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    expect(putCall![2]).toMatchObject({
      candidates: [
        { routerId: 'new-1', limits: [{ metric: 'cost', windowType: 'period', period: 'daily', value: 50 }] },
        { routerId: 'new-2' },
      ],
    });
  });

  it('exits 1 when --candidate-limit is given without --candidate on edit', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync([
      'node', 'router', 'edit', 'my-api', '--candidate-limit', 'r-1:cost:period:daily:50',
    ])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('--candidate-limit requires --candidate'));
  });
});

// ─── router remove ────────────────────────────────────────────────────────────

describe('router remove', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('removes a router', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'remove', 'my-api']);
    const delCall = mockApi.mock.calls.find(c => c[0] === 'DELETE');
    expect(delCall).toBeDefined();
    expect(lines.join('\n')).toContain('removed');
  });

  it('exits 1 when router not found', async () => {
    mockApi.mockResolvedValueOnce([]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'remove', 'no-such'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('exits 1 on ApiError', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'remove', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });

  it('exits 1 on non-ApiError', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new Error('network fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'remove', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('network fail'));
  });
});

// ─── routing show ──────────────────────────────────────────────────────────────

describe('routing show', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('shows routing config with policies', async () => {
    const router = {
      ...baseRouter,
      routingModelId: 'gpt-4',
      fallbackRoutingModelIds: ['gpt-3.5'],
      policies: [{ type: 'health' as const, enabled: true, config: { param: 1 } }],
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('gpt-4');
    expect(out).toContain('gpt-3.5');
    expect(out).toContain('health');
  });

  it('prints routing warnings in routing show and carries them in --json (ROUT-1113)', async () => {
    const w = { code: 'targets_single_subscription', providerId: 'p', connectionId: 'c', targetModelIds: ['t1'], suggestedModelIds: ['r1'] };
    mockApi.mockResolvedValue([{ ...baseRouter, routingWarnings: [w] }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'show', 'my-api']);
    expect(lines.join('\n')).toContain('Suggested reserve: r1.');
    lines.length = 0;
    await makeCmd().parseAsync(['node', 'router', 'routing', 'show', 'my-api', '--json']);
    expect(JSON.parse(lines.join('\n')).routingWarnings).toEqual([w]);
    lines.length = 0;
    mockApi.mockResolvedValue([baseRouter]);
    await makeCmd().parseAsync(['node', 'router', 'routing', 'show', 'my-api']);
    expect(lines.join('\n')).not.toContain('warning:');
  });

  it('shows no-policies state', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('No routing policies');
  });

  it('shows no-routing-model and empty-fallbacks', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, autoRouting: false }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('(not set)');
    expect(out).toContain('(none)');
    expect(out).toContain('disabled');
  });

  it('exits 1 on error', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new Error('fail'));
    // resolveRouter is first, but routing show only calls resolveRouter then displays
    // Simulate not-found
    mockApi.mockReset();
    mockApi.mockResolvedValueOnce([]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'routing', 'show', 'no-such'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('exits 1 on non-ApiError from resolveRouter', async () => {
    mockApi.mockRejectedValueOnce(new Error('network fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'routing', 'show', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('network fail'));
  });
});

// ─── routing update ────────────────────────────────────────────────────────────

describe('routing update', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('enables auto-routing and sets routing model', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'routing', 'update', 'my-api', '--routing-model', 'gpt-4', '--auto-routing']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    expect(putCall![2]).toMatchObject({ autoRouting: true, routingModelId: 'gpt-4' });
  });

  it('writes reserves and timeout on the llm policy of the router, not on its default', async () => {
    const policy = { id: 'p1', type: 'llm', enabled: true, config: { routingModelId: 'm' } };
    mockApi.mockResolvedValueOnce([{ ...baseRouter, policies: [policy] }]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'routing', 'update', 'my-api', '--fallback-models', 'a,b', '--routing-timeout-ms', '3000']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    expect(putCall![2]).toMatchObject({ policies: [{ type: 'llm', config: { routingModelId: 'm', fallbackModelIds: ['a', 'b'], timeoutMs: 3000 } }] });
  });

  it('disables auto-routing', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, autoRouting: true }]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'routing', 'update', 'my-api', '--no-auto-routing']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    expect(putCall![2]).toMatchObject({ autoRouting: false });
  });

  it('sets fallback routing models', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'routing', 'update', 'my-api', '--fallback-models', 'gpt-3.5,gpt-4o-mini']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    expect(putCall![2]).toMatchObject({ fallbackRoutingModelIds: ['gpt-3.5', 'gpt-4o-mini'] });
  });

  it('exits 1 on ApiError', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'routing', 'update', 'my-api', '--auto-routing'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });

  it('exits 1 on non-ApiError', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new Error('network fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'routing', 'update', 'my-api', '--auto-routing'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('network fail'));
  });
});

// ─── ranking algorithm (ROUT-298) ──────────────────────────────────────────────

describe('ranking algorithm (ROUT-298)', () => {
  const policies = [{ type: 'health' as const, enabled: true }, { type: 'llm' as const, enabled: false, config: { model: 'openai/gpt-4.1-nano', temperature: 0.2 } }];
  const effectiveRouting = { routingProfile: { id: 'prof-1', label: 'Fast', version: 1, builtin: false }, optimizerProfile: null, policies, policiesSource: 'profile' as const, rankingAlgorithm: 'default' as const };
  const boundRouter = { ...baseRouter, routingProfileId: 'prof-1', rankingAlgorithm: 'default' as const, effectiveRouting };
  const routingProfile = { policies };

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('routing show --json reports the router-sourced algorithm without fetching profiles', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'show', 'my-api', '--json']);
    expect(JSON.parse(lines.join('\n'))).toEqual({
      routerId: 'proj-1',
      routingProfileId: null,
      rankingAlgorithm: 'default',
      rankingSource: 'router',
      policies: [],
      effectiveRouting: { routingProfile: null, optimizerProfile: null, policies: [], policiesSource: 'router', rankingAlgorithm: 'default' },
    });
    expect(mockApi).toHaveBeenCalledTimes(1);
  });

  it('router show lists routing and optimizer profile and the effective policies (ROUT-685)', async () => {
    const router = { ...boundRouter, effectiveRouting: { ...effectiveRouting, optimizerProfile: { id: 'opt-1', label: 'Lean', version: 3, builtin: false } } };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('Fast (prof-1, v1)');
    expect(out).toContain('Lean (opt-1, v3)');
    expect(out).toContain('from the routing profile');
    expect(out).toContain('health (enabled)');
    expect(out).toContain('llm (disabled) model=openai/gpt-4.1-nano, temperature=0.2');
    expect(out).not.toContain('none enabled');
    expect(mockApi.mock.calls.some(c => String(c[1]).startsWith('/api/profiles'))).toBe(false);
  });

  it('router show says when the bound profile no longer exists (ROUT-685)', async () => {
    const router = { ...baseRouter, routingProfileId: 'gone', effectiveRouting: { routingProfile: null, optimizerProfile: null, policies, policiesSource: 'router' as const, rankingAlgorithm: 'default' as const, unresolvedProfileId: 'gone' } };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    expect(lines.join('\n')).toContain('gone');
    expect(lines.join('\n')).toContain('not found');
  });

  it('router show keeps showing the own policies of a router without profile (ROUT-685)', async () => {
    const own = [{ type: 'cheapest' as const, enabled: true }];
    mockApi.mockResolvedValueOnce([{ ...baseRouter, policies: own, effectiveRouting: { routingProfile: null, optimizerProfile: null, policies: own, policiesSource: 'router', rankingAlgorithm: 'default' } }]).mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    expect(lines.join('\n')).toContain('cheapest (enabled)');
    expect(lines.join('\n')).toContain('from the router');
    expect(lines.join('\n')).not.toContain('Routing profile');
  });

  it('routing policy list shows the bound profile and its policies (ROUT-674)', async () => {
    mockApi.mockResolvedValueOnce([boundRouter]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'list', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('Fast (prof-1, v1)');
    expect(out).toContain('health');
    expect(out).not.toContain('No routing policies');
  });

  it('routing policy list names an empty profile and an unreadable one (ROUT-674)', async () => {
    mockApi.mockResolvedValueOnce([{ ...boundRouter, effectiveRouting: { ...effectiveRouting, policies: [] } }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'list', 'my-api']);
    expect(lines.join('\n')).toContain('Routing profile Fast has no policies.');
    lines.length = 0;
    mockApi.mockResolvedValueOnce([{ ...baseRouter, routingProfileId: 'prof-1', effectiveRouting: { ...effectiveRouting, routingProfile: null, unresolvedProfileId: 'prof-1' } }]);
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'list', 'my-api']);
    expect(lines.join('\n')).toContain('not found');
  });

  it('routing policy enable/disable/reorder warn when a profile is bound (ROUT-674)', async () => {
    const err: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => err.push(a.join(' ')));
    const withPolicy = { ...boundRouter, policies: [{ type: 'health' as const, enabled: true }] };
    for (const args of [['enable', 'my-api', 'health'], ['disable', 'my-api', 'health'], ['reorder', 'my-api', 'health']]) {
      mockApi.mockResolvedValueOnce([withPolicy]).mockResolvedValueOnce(undefined);
      await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', ...args]);
    }
    expect(err.filter(l => l.includes('router uses routing profile "Fast" (prof-1)'))).toHaveLength(3);
  });

  it('routing policy enable does not warn without a profile (ROUT-674)', async () => {
    const err: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => err.push(a.join(' ')));
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'health']);
    expect(err).toHaveLength(0);
  });

  it('routing show prints the bound profile and its policies (ROUT-685)', async () => {
    mockApi.mockResolvedValueOnce([boundRouter]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('Fast (prof-1, v1)');
    expect(out).toContain('health');
    expect(out).not.toContain('No routing policies');
  });

  it('routing show --json reports the profile-sourced algorithm and policies', async () => {
    mockApi.mockResolvedValueOnce([boundRouter]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'show', 'my-api', '--json']);
    expect(mockApi).toHaveBeenCalledTimes(1);
    expect(JSON.parse(lines.join('\n'))).toMatchObject({
      routerId: 'proj-1',
      routingProfileId: 'prof-1',
      rankingAlgorithm: 'default',
      rankingSource: 'profile',
      policies: routingProfile.policies,
    });
  });

  it('routing show prints the ranking algorithm line', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'show', 'my-api']);
    expect(lines.join('\n')).toMatch(/Ranking algorithm:\s+default.*\(router\)/);
  });

  it('routing show names the bound profile as the source', async () => {
    mockApi.mockResolvedValueOnce([boundRouter]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'show', 'my-api']);
    expect(lines.join('\n')).toContain('(profile Fast)');
  });

  it('routing update --ranking-algorithm sends the field in the PUT body', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'routing', 'update', 'my-api', '--ranking-algorithm', 'default']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    expect(putCall![2]).toMatchObject({ rankingAlgorithm: 'default' });
  });

  it('routing update without --ranking-algorithm omits the field', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'routing', 'update', 'my-api', '--auto-routing']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    expect(putCall![2]).not.toHaveProperty('rankingAlgorithm');
  });

  it('routing update warns on stderr when a bound profile decides the algorithm', async () => {
    mockApi.mockResolvedValueOnce([boundRouter]).mockResolvedValueOnce(undefined);
    const errs: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => errs.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'update', 'my-api', '--ranking-algorithm', 'default']);
    expect(errs.join('\n')).toContain('router uses profile "Fast"');
    expect(mockApi.mock.calls.some(c => c[0] === 'PUT')).toBe(true);
  });

  it('routing update sends the decision model, reserves and timeout (ROUT-299)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'routing', 'update', 'my-api', '--ranking-algorithm', 'decision-model', '--ranking-model', 'jev', '--ranking-fallback-models', 'jev2, jev3', '--ranking-timeout-ms', '4000']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    expect(putCall![2]).toMatchObject({ rankingAlgorithm: 'decision-model', rankingDecision: { model: 'jev', fallbackModelIds: ['jev2', 'jev3'], timeoutMs: 4000 } });
  });

  it('routing update: reserves alone keep the stored decision model', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, rankingDecision: { model: 'jev' } }]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'routing', 'update', 'my-api', '--ranking-fallback-models', 'jev2']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    expect(putCall![2]).toMatchObject({ rankingDecision: { model: 'jev', fallbackModelIds: ['jev2'] } });
  });

  it('routing show --json and text carry the decision model', async () => {
    const eff = { routingProfile: null, optimizerProfile: null, policies: [], policiesSource: 'router' as const, rankingAlgorithm: 'decision-model' as const, rankingDecision: { model: 'jev', fallbackModelIds: ['jev2'] } };
    mockApi.mockResolvedValueOnce([{ ...baseRouter, effectiveRouting: eff }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'show', 'my-api', '--json']);
    expect(JSON.parse(lines.join('\n'))).toMatchObject({ rankingAlgorithm: 'decision-model', rankingDecision: { model: 'jev' } });
  });

  it('routing show text prints the decision model and its confidence threshold', async () => {
    const eff = { routingProfile: null, optimizerProfile: null, policies: [], policiesSource: 'router' as const, rankingAlgorithm: 'decision-model' as const, rankingDecision: { model: 'jev', minConfidence: 0.3 } };
    mockApi.mockResolvedValueOnce([{ ...baseRouter, effectiveRouting: eff }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'show', 'my-api']);
    expect(lines.join('\n')).toMatch(/jev.*min confidence 0\.3/);
  });

  it.each(['passthrough', 'orchestrator'] as const)('routing show reads the decision model of a %s (no effectiveRouting from the service)', async (kind) => {
    mockApi.mockResolvedValue([{ ...baseRouter, kind, rankingAlgorithm: 'decision-model', rankingDecision: { model: 'jev-latest' } }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'show', 'my-api', '--json']);
    expect(JSON.parse(lines.join('\n'))).toMatchObject({ rankingAlgorithm: 'decision-model', rankingDecision: { model: 'jev-latest' } });
    lines.length = 0;
    await makeCmd().parseAsync(['node', 'router', 'routing', 'show', 'my-api']);
    expect(lines.join('\n')).toMatch(/Decision model:\s+jev-latest/);
    expect(lines.join('\n')).not.toContain('the default algorithm ranks');
  });

  it('router show prints the decision model on its own line, without double parentheses', async () => {
    mockApi.mockResolvedValue([{ ...baseRouter, kind: 'passthrough', rankingAlgorithm: 'decision-model' }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).toMatch(/Ranking:\s+decision-model\n/);
    expect(out).toMatch(/Decision model:\s+\(not set: the default algorithm ranks\)/);
    expect(out).not.toContain('((');
  });

  it('routing update sends the confidence threshold and keeps the stored model', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, rankingDecision: { model: 'jev', fallbackModelIds: ['jev2'] } }]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'routing', 'update', 'my-api', '--ranking-min-confidence', '0.3']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    expect(putCall![2]).toMatchObject({ rankingDecision: { model: 'jev', fallbackModelIds: ['jev2'], minConfidence: 0.3 } });
  });

  it('routing update rejects a confidence threshold outside 0..1 without writing', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, rankingDecision: { model: 'jev' } }]);
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(makeCmd().parseAsync(['node', 'router', 'routing', 'update', 'my-api', '--ranking-min-confidence', '2'])).rejects.toThrow();
    expect(mockApi.mock.calls.some(c => c[0] === 'PUT')).toBe(false);
  });

  it('routing update rejects an unknown algorithm without calling the API', async () => {
    await expect(
      makeCmd().parseAsync(['node', 'router', 'routing', 'update', 'my-api', '--ranking-algorithm', 'jev']),
    ).rejects.toThrow();
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('routing update exits 1 with the message on a 403', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(
      makeCmd().parseAsync(['node', 'router', 'routing', 'update', 'my-api', '--ranking-algorithm', 'default']),
    ).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });

  it('router show prints the Ranking line', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    expect(lines.join('\n')).toMatch(/Ranking:\s+default/);
  });
});

// ─── routing policy ────────────────────────────────────────────────────────────

describe('routing policy list', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('shows policies table', async () => {
    const router = {
      ...baseRouter,
      policies: [
        { type: 'health' as const, enabled: true },
        { type: 'cheapest' as const, enabled: false, config: { param: 1 } },
      ],
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'list', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('health');
    expect(out).toContain('cheapest');
  });

  it('shows empty state when no policies', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'list', 'my-api']);
    expect(lines.join('\n')).toContain('No routing policies');
  });

  it('exits 1 on error', async () => {
    mockApi.mockResolvedValueOnce([]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'list', 'no-such'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('exits 1 on non-ApiError', async () => {
    mockApi.mockRejectedValueOnce(new Error('network fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'list', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('network fail'));
  });
});

describe('routing policy enable', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('adds a new policy when not present', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'health']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { policies: Array<{ type: string; enabled: boolean }> };
    expect(body.policies).toHaveLength(1);
    expect(body.policies[0]).toMatchObject({ type: 'health', enabled: true });
    expect(lines.join('\n')).toContain('enabled');
  });

  it('llm: sends memoryCacheTtl in the config as given (ROUT-1409)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    const config = { memory: true, memoryCacheTtl: '1h' };
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'llm', '--config', JSON.stringify(config)]);
    const body = mockApi.mock.calls.find(c => c[0] === 'PUT')![2] as { policies: unknown[] };
    expect(body.policies).toContainEqual({ type: 'llm', enabled: true, config });
  });

  it('decision: sends the config as given and the help lists the type with an example (ROUT-894)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    const config = { mode: 'models', model: 'typesafe/jev-latest' };
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'decision', '--config', JSON.stringify(config)]);
    const body = mockApi.mock.calls.find(c => c[0] === 'PUT')![2] as { policies: unknown[] };
    expect(body.policies).toContainEqual({ type: 'decision', enabled: true, config });

    let help = '';
    const enable = makeCmd().commands.find(c => c.name() === 'routing')!.commands.find(c => c.name() === 'policy')!.commands.find(c => c.name() === 'enable')!;
    enable.configureOutput({ writeOut: (s: string) => { help += s; } }).outputHelp();
    expect(help).toContain('quota-first, quota-reserve, decision');
    expect(help).toContain(`policy enable my-api decision --config '{"mode":"models"`);
  });

  it('rejects an unknown policy type before calling the API (ROUT-553)', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(
      makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'nonexistent']),
    ).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('window-pacing: a valid --config is sent (ROUT-572)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'window-pacing', '--config', '{"kinds":["session","weekly"],"gain":2}']);
    const body = mockApi.mock.calls.find(c => c[0] === 'PUT')![2] as { policies: Array<{ type: string; config: unknown }> };
    expect(body.policies[0]).toMatchObject({ type: 'window-pacing', config: { kinds: ['session', 'weekly'], gain: 2 } });
  });

  it('window-pacing: an invalid --config prints the same text as the API and exits 1 without saving (ROUT-572)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    const errs: string[] = [];
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const errSpy = vi.spyOn(console, 'error').mockImplementation((...a) => { errs.push(a.join(' ')); });
    await expect(
      makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'window-pacing', '--config', '{"gain":-1,"gian":1}']),
    ).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mockApi.mock.calls.some(c => c[0] === 'PUT')).toBe(false);
    expect(errs.join('\n')).toContain('config.gain: gain must be between 0.1 and 10');
    expect(errs.join('\n')).toContain('config.gian: unknown setting "gian"');
    exitSpy.mockRestore(); errSpy.mockRestore();
  });

  it('quota-throttle: a valid --config is sent as given (ROUT-1374)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'quota-throttle', '--config', '{"dayCap":80,"weeklyCap":90}']);
    const body = mockApi.mock.calls.find(c => c[0] === 'PUT')![2] as { policies: Array<{ type: string; config: unknown }> };
    expect(body.policies[0]).toMatchObject({ type: 'quota-throttle', enabled: true, config: { dayCap: 80, weeklyCap: 90 } });
  });

  it('quota-throttle: an invalid --config prints the same text as the API and exits 1 without saving (ROUT-1374)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    const errs: string[] = [];
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const errSpy = vi.spyOn(console, 'error').mockImplementation((...a) => { errs.push(a.join(' ')); });
    await expect(
      makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'quota-throttle', '--config', '{"dayCap":101,"cap":1}']),
    ).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mockApi.mock.calls.some(c => c[0] === 'PUT')).toBe(false);
    expect(errs.join('\n')).toContain('Error: Invalid policy config: config.cap: unknown setting "cap"; config.dayCap: dayCap must be between 0 and 100');
    expect(errs.join('\n')).toContain('config.cap: unknown setting "cap"');
    exitSpy.mockRestore(); errSpy.mockRestore();
  });

  it('quota-throttle: a 403 from the API (no router:write) prints the message and exits 1 (ROUT-1374)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new ApiError(403, 'Required permission: router:write'));
    const errs: string[] = [];
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const errSpy = vi.spyOn(console, 'error').mockImplementation((...a) => { errs.push(a.join(' ')); });
    await expect(
      makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'quota-throttle', '--config', '{"dayCap":80}']),
    ).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errs.join('\n')).toContain('Required permission: router:write');
    exitSpy.mockRestore(); errSpy.mockRestore();
  });

  it('inertia: mode always and savings are sent, an unknown mode prints the same text as the API and exits 1 (ROUT-1214)', async () => {
    for (const mode of ['always', 'savings']) {
      mockApi.mockReset();
      mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
      await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'inertia', '--config', JSON.stringify({ mode })]);
      const body = mockApi.mock.calls.find(c => c[0] === 'PUT')![2] as { policies: Array<{ type: string; config: unknown }> };
      expect(body.policies[0]).toMatchObject({ type: 'inertia', config: { mode } });
    }
    mockApi.mockReset();
    mockApi.mockResolvedValueOnce([baseRouter]);
    const errs: string[] = [];
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const errSpy = vi.spyOn(console, 'error').mockImplementation((...a) => { errs.push(a.join(' ')); });
    await expect(
      makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'inertia', '--config', '{"mode":"bogus"}']),
    ).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mockApi.mock.calls.some(c => c[0] === 'PUT')).toBe(false);
    expect(errs.join('\n')).toContain('config.mode: mode must be one of always, savings');
    exitSpy.mockRestore(); errSpy.mockRestore();
  });

  it('inertia: missing mode (new config or re-enable of a stored entry) exits 1 per field with no PUT (ROUT-1271)', async () => {
    const stored = { ...baseRouter, policies: [{ type: 'inertia', enabled: false, config: { ttlMinutes: 5 } }] };
    for (const [router, extra] of [[baseRouter, ['--config', '{"ttlMinutes":5}']], [stored, []]] as const) {
      mockApi.mockReset();
      mockApi.mockResolvedValueOnce([router]);
      const errs: string[] = [];
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
      const errSpy = vi.spyOn(console, 'error').mockImplementation((...a) => { errs.push(a.join(' ')); });
      await expect(makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'inertia', ...extra])).rejects.toThrow('exit');
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(mockApi.mock.calls.some(c => c[0] === 'PUT')).toBe(false);
      expect(errs.join('\n')).toContain('config.mode: mode is required when the policy is enabled');
      exitSpy.mockRestore(); errSpy.mockRestore();
    }
  });

  it('inertia: valid ttlMinutes, fullStrengthTokens and expectedCalls are sent; each out of range exits 1 with its field and no PUT (ROUT-1262)', async () => {
    const valid = { mode: 'savings', ttlMinutes: 30, fullStrengthTokens: 200000, expectedCalls: 4 };
    mockApi.mockReset();
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'inertia', '--config', JSON.stringify(valid)]);
    const body = mockApi.mock.calls.find(c => c[0] === 'PUT')![2] as { policies: Array<{ type: string; config: unknown }> };
    expect(body.policies[0]).toMatchObject({ type: 'inertia', config: valid });
    for (const [config, text] of [
      [{ ttlMinutes: 0 }, 'config.ttlMinutes: ttlMinutes must be between 1 and 60'],
      [{ fullStrengthTokens: 999 }, 'config.fullStrengthTokens: fullStrengthTokens must be between 1000 and 1000000'],
      [{ expectedCalls: 101 }, 'config.expectedCalls: expectedCalls must be between 1 and 100'],
    ] as const) {
      mockApi.mockReset();
      mockApi.mockResolvedValueOnce([baseRouter]);
      const errs: string[] = [];
      const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
      const errSpy = vi.spyOn(console, 'error').mockImplementation((...a) => { errs.push(a.join(' ')); });
      await expect(
        makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'inertia', '--config', JSON.stringify(config)]),
      ).rejects.toThrow('exit');
      expect(exitSpy).toHaveBeenCalledWith(1);
      expect(mockApi.mock.calls.some(c => c[0] === 'PUT')).toBe(false);
      expect(errs.join('\n')).toContain(text);
      exitSpy.mockRestore(); errSpy.mockRestore();
    }
  });

  it('enables existing disabled policy', async () => {
    const router = { ...baseRouter, policies: [{ type: 'health' as const, enabled: false }] };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'health']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { policies: Array<{ type: string; enabled: boolean }> };
    expect(body.policies[0]).toMatchObject({ type: 'health', enabled: true });
  });

  it('enables policy with --config and updates existing config', async () => {
    const router = { ...baseRouter, policies: [{ type: 'llm' as const, enabled: true, config: { old: 1 } }] };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'llm', '--config', '{"memoryCount":3}']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { policies: Array<{ type: string; config: unknown }> };
    expect(body.policies[0]!.config).toEqual({ memoryCount: 3 });
  });

  it('exits 1 on invalid JSON in --config', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'health', '--config', 'not-json'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Invalid JSON'));
  });

  it('exits 1 on ApiError', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'health'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });

  it('exits 1 on non-ApiError', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new Error('fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'health'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fail'));
  });
});

describe('routing policy disable', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('disables an existing policy', async () => {
    const router = { ...baseRouter, policies: [{ type: 'health' as const, enabled: true }] };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'disable', 'my-api', 'health']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { policies: Array<{ type: string; enabled: boolean }> };
    expect(body.policies[0]).toMatchObject({ enabled: false });
    expect(lines.join('\n')).toContain('disabled');
  });

  it('shows warning when policy not configured', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'disable', 'my-api', 'health']);
    expect(lines.join('\n')).toContain('not configured');
  });

  it('exits 1 on ApiError', async () => {
    const router = { ...baseRouter, policies: [{ type: 'health' as const, enabled: true }] };
    mockApi.mockResolvedValueOnce([router]).mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'disable', 'my-api', 'health'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });

  it('exits 1 on non-ApiError', async () => {
    const router = { ...baseRouter, policies: [{ type: 'health' as const, enabled: true }] };
    mockApi.mockResolvedValueOnce([router]).mockRejectedValueOnce(new Error('fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'disable', 'my-api', 'health'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fail'));
  });
});

describe('routing policy reorder', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('reorders policies per given order, appends unmentioned', async () => {
    const router = {
      ...baseRouter,
      policies: [
        { type: 'cheapest' as const, enabled: true },
        { type: 'health' as const, enabled: true },
        { type: 'context' as const, enabled: false },
      ],
    };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'reorder', 'my-api', 'health,cheapest']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { policies: Array<{ type: string }> };
    expect(body.policies[0]!.type).toBe('health');
    expect(body.policies[1]!.type).toBe('cheapest');
    // context not in order list → appended
    expect(body.policies[2]!.type).toBe('context');
    expect(lines.join('\n')).toContain('reordered');
  });

  it('exits 1 on ApiError', async () => {
    const router = { ...baseRouter, policies: [{ type: 'health' as const, enabled: true }] };
    mockApi.mockResolvedValueOnce([router]).mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'reorder', 'my-api', 'health'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });

  it('exits 1 on non-ApiError', async () => {
    const router = { ...baseRouter, policies: [{ type: 'health' as const, enabled: true }] };
    mockApi.mockResolvedValueOnce([router]).mockRejectedValueOnce(new Error('fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'reorder', 'my-api', 'health'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fail'));
  });
});

// ─── model subcommands ─────────────────────────────────────────────────────────

describe('model add of a model that cannot receive traffic (ROUT-897)', () => {
  it('exits 1 and prints the service sentence, no raw JSON', async () => {
    const message = 'Model "openai/off" cannot be selected: it is disabled. Enable it in Models (routerly model enable openai/off) or choose another model.';
    mockApi.mockImplementation(async (method: string) => {
      if (method === 'PUT') throw Object.assign(new Error(message), { status: 400, code: 'model_not_selectable' });
      return [{ ...baseRouter, models: [{ modelId: 'openai/ok' }] }];
    });
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const lines: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'model', 'add', 'my-api', 'openai/off']);
    expect(exit).toHaveBeenCalledWith(1);
    expect(lines.join('\n')).toContain('Model "openai/off" cannot be selected: it is disabled.');
    expect(lines.join('\n')).not.toContain('{');
    mockApi.mockReset();
  });

  it('shows the connection state of a target', async () => {
    mockApi.mockImplementation(async (_m: string, url: string) =>
      url === '/api/models' ? [{ id: 'off/m', connectionEnabled: false }] : [{ ...baseRouter, models: [{ modelId: 'off/m' }] }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'model', 'list', 'my-api']);
    expect(lines.join('\n')).toContain('connection disabled');
    mockApi.mockReset();
  });
});

describe('model list status', () => {
  it('shows Unavailable for a router model the catalog dropped', async () => {
    mockApi.mockImplementation(async (_m: string, url: string) =>
      url === '/api/models'
        ? [{ id: 'openai/gone', unavailable: 'removed', enabled: false }, { id: 'openai/ok' }]
        : [{ ...baseRouter, models: [{ modelId: 'openai/gone' }, { modelId: 'openai/ok' }] }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'model', 'list', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('unavailable (removed)');
    expect(out).toContain('enabled');
    mockApi.mockReset();
  });
});

describe('model list type', () => {
  it('marks embedding models (ROUT-834)', async () => {
    mockApi.mockImplementation(async (_m: string, url: string) =>
      url === '/api/models'
        ? [{ id: 'llama/emb', capabilities: { embedding: true } }, { id: 'openai/ok' }]
        : [{ ...baseRouter, models: [{ modelId: 'llama/emb' }, { modelId: 'openai/ok' }] }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'model', 'list', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('Type');
    expect(out).toContain('embedding');
    expect(out).toContain('chat');
    mockApi.mockReset();
  });
});

describe('model list', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('shows models table with prompt truncated at 60 chars', async () => {
    const router = {
      ...baseRouter,
      models: [
        { modelId: 'openai/gpt-4', prompt: 'A'.repeat(80) },
        { modelId: 'openai/gpt-3.5' },
      ],
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'model', 'list', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('openai/gpt-4');
    expect(out).toContain('…');
  });

  it('numbers the models in their saved order', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, models: [{ modelId: 'openai/gpt-3.5' }, { modelId: 'openai/gpt-4' }] }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'model', 'list', 'my-api']);
    const rows = lines.join('\n').split('\n');
    expect(rows.findIndex(r => r.includes('openai/gpt-3.5'))).toBeLessThan(rows.findIndex(r => r.includes('openai/gpt-4')));
    expect(rows.find(r => r.includes('openai/gpt-3.5'))).toMatch(/1/);
    expect(rows.find(r => r.includes('openai/gpt-4'))).toMatch(/2/);
  });

  it('shows empty state when no models', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'model', 'list', 'my-api']);
    expect(lines.join('\n')).toContain('No models configured');
  });

  it('renders the pass-through entry with a distinct label, not a bare modelId', async () => {
    const router = {
      ...baseRouter,
      kind: 'passthrough' as const,
      models: [{ modelId: '__passthrough__' }, { modelId: 'openai/gpt-4' }],
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'model', 'list', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('pass-through');
    expect(out).toContain('__passthrough__');
    expect(out).toContain('openai/gpt-4');
  });

  it('exits 1 on error', async () => {
    mockApi.mockResolvedValueOnce([]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'model', 'list', 'no-such'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('exits 1 on non-ApiError', async () => {
    mockApi.mockRejectedValueOnce(new Error('fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'model', 'list', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fail'));
  });
});

describe('model add', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('adds model without prompt', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'model', 'add', 'my-api', 'openai/gpt-4']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { models: Array<{ modelId: string; prompt?: string }> };
    expect(body.models).toHaveLength(1);
    expect(body.models[0]).toEqual({ modelId: 'openai/gpt-4' });
    expect(lines.join('\n')).toContain('added');
  });

  it.each([
    ['says that a passthrough with no token needs one', 'passthrough', [], true],
    ['says nothing when the passthrough has a token', 'passthrough', [{ id: 't1' }], false],
    ['says nothing for another kind', 'router', [], false],
  ])('%s (RLY-634)', async (_label, kind, tokens, warned) => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, kind }]).mockResolvedValueOnce({ tokens });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'model', 'add', 'my-api', 'openai/gpt-4']);
    const out = lines.join('\n');
    if (warned) expect(out).toContain('This router has no token of its own: to call it directly on /v1, run routerly router token create my-api.');
    else expect(out).not.toContain('no token of its own');
  });

  it('warns when adding a local model to a router with a low timeout', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, timeoutMs: 2000 }]).mockResolvedValueOnce(undefined);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'model', 'add', 'my-api', 'ollama/llama3']);
    expect(lines.join('\n')).toContain('Upstream provider error');
  });

  it('no timeout warning when adding a cloud model', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, timeoutMs: 2000 }]).mockResolvedValueOnce(undefined);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'model', 'add', 'my-api', 'openai/gpt-4']);
    expect(lines.join('\n')).not.toContain('Upstream provider error');
  });

  it('adds model with prompt', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'model', 'add', 'my-api', 'openai/gpt-4', '--prompt', 'Use for fast tasks']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { models: Array<{ modelId: string; prompt?: string }> };
    expect(body.models[0]).toEqual({ modelId: 'openai/gpt-4', prompt: 'Use for fast tasks' });
  });

  it('shows warning when model already in router', async () => {
    const router = { ...baseRouter, models: [{ modelId: 'openai/gpt-4' }] };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'model', 'add', 'my-api', 'openai/gpt-4']);
    expect(lines.join('\n')).toContain('already in router');
  });

  it('rejects adding the pass-through entry, no network call', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'model', 'add', 'my-api', '__passthrough__'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('cannot be added manually'));
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('exits 1 on ApiError', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'model', 'add', 'my-api', 'openai/gpt-4'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });

  it('exits 1 on non-ApiError', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new Error('fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'model', 'add', 'my-api', 'openai/gpt-4'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fail'));
  });
});

describe('model remove', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('removes model from router', async () => {
    const router = { ...baseRouter, models: [{ modelId: 'openai/gpt-4' }, { modelId: 'openai/gpt-3.5' }] };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'model', 'remove', 'my-api', 'openai/gpt-4']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { models: Array<{ modelId: string }> };
    expect(body.models).toHaveLength(1);
    expect(body.models[0]!.modelId).toBe('openai/gpt-3.5');
    expect(lines.join('\n')).toContain('removed');
  });

  it('exits 1 when model not in router', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'model', 'remove', 'my-api', 'openai/gpt-4'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('not in router'));
  });

  it('rejects removing the pass-through entry, no network call', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'model', 'remove', 'my-api', '__passthrough__'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('cannot be removed'));
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('exits 1 on ApiError', async () => {
    const router = { ...baseRouter, models: [{ modelId: 'openai/gpt-4' }] };
    mockApi.mockResolvedValueOnce([router]).mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'model', 'remove', 'my-api', 'openai/gpt-4'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });

  it('exits 1 on non-ApiError', async () => {
    const router = { ...baseRouter, models: [{ modelId: 'openai/gpt-4' }] };
    mockApi.mockResolvedValueOnce([router]).mockRejectedValueOnce(new Error('fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'model', 'remove', 'my-api', 'openai/gpt-4'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fail'));
  });
});

describe('model set-prompt', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('sets prompt on a model', async () => {
    const router = { ...baseRouter, models: [{ modelId: 'openai/gpt-4' }] };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'model', 'set-prompt', 'my-api', 'openai/gpt-4', '--prompt', 'Use for complex tasks']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { models: Array<{ modelId: string; prompt?: string }> };
    expect(body.models[0]).toEqual({ modelId: 'openai/gpt-4', prompt: 'Use for complex tasks' });
    expect(lines.join('\n')).toContain('Prompt updated');
  });

  it('clears prompt when empty string provided', async () => {
    const router = { ...baseRouter, models: [{ modelId: 'openai/gpt-4', prompt: 'old' }] };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'model', 'set-prompt', 'my-api', 'openai/gpt-4', '--prompt', '']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { models: Array<{ modelId: string; prompt?: string }> };
    expect(body.models[0]).toEqual({ modelId: 'openai/gpt-4' });
    expect(body.models[0]).not.toHaveProperty('prompt');
  });

  it('exits 1 when model not in router', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'model', 'set-prompt', 'my-api', 'openai/gpt-4', '--prompt', 'x'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('not in router'));
  });

  it('rejects setting a prompt on the pass-through entry, no network call', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'model', 'set-prompt', 'my-api', '__passthrough__', '--prompt', 'x'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('no prompt'));
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('exits 1 on ApiError', async () => {
    const router = { ...baseRouter, models: [{ modelId: 'openai/gpt-4' }] };
    mockApi.mockResolvedValueOnce([router]).mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'model', 'set-prompt', 'my-api', 'openai/gpt-4', '--prompt', 'x'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });

  it('exits 1 on non-ApiError', async () => {
    const router = { ...baseRouter, models: [{ modelId: 'openai/gpt-4' }] };
    mockApi.mockResolvedValueOnce([router]).mockRejectedValueOnce(new Error('fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'model', 'set-prompt', 'my-api', 'openai/gpt-4', '--prompt', 'x'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fail'));
  });
});

describe('model reorder', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('reorders models per given order, appends unmentioned', async () => {
    const router = {
      ...baseRouter,
      models: [{ modelId: 'openai/gpt-4' }, { modelId: 'openai/gpt-3.5' }, { modelId: 'anthropic/claude-opus-4-6' }],
    };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'model', 'reorder', 'my-api', 'openai/gpt-3.5,openai/gpt-4']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { models: Array<{ modelId: string }> };
    expect(body.models[0]!.modelId).toBe('openai/gpt-3.5');
    expect(body.models[1]!.modelId).toBe('openai/gpt-4');
    // not mentioned → appended, preserving relative order
    expect(body.models[2]!.modelId).toBe('anthropic/claude-opus-4-6');
    expect(lines.join('\n')).toContain('reordered');
  });

  it('refuses an unknown or repeated id with nothing written (ROUT-1116)', async () => {
    const router = {
      ...baseRouter,
      models: [{ modelId: 'openai/gpt-4' }, { modelId: 'openai/gpt-3.5' }],
    };
    mockApi.mockResolvedValueOnce([router]);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => errors.push(a.join(' ')));
    await expect(makeCmd().parseAsync(['node', 'router', 'model', 'reorder', 'my-api', 'openai/gpt-4,openai/typo,openai/gpt-4']))
      .rejects.toThrow('exit');
    expect(mockApi.mock.calls.some(c => c[0] === 'PUT')).toBe(false);
    expect(errors.join('\n')).toContain('openai/typo');
    expect(errors.join('\n')).toContain('repeated: openai/gpt-4');
  });

  it('show numbers the target models in routing order (ROUT-1116)', async () => {
    const router = {
      ...baseRouter,
      models: [{ modelId: 'openai/gpt-4' }, { modelId: 'anthropic/claude-opus-4-6' }],
    };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    const text = lines.join('\n');
    expect(text).toMatch(/1\. openai\/gpt-4/);
    expect(text).toMatch(/2\. anthropic\/claude-opus-4-6/);
  });

  it('accepts the pass-through entry anywhere in the order — first', async () => {
    const router = {
      ...baseRouter,
      kind: 'passthrough' as const,
      models: [{ modelId: '__passthrough__' }, { modelId: 'openai/gpt-4' }],
    };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'model', 'reorder', 'my-api', '__passthrough__,openai/gpt-4']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { models: Array<{ modelId: string }> };
    expect(body.models[0]!.modelId).toBe('__passthrough__');
    expect(body.models[1]!.modelId).toBe('openai/gpt-4');
  });

  it('accepts the pass-through entry anywhere in the order — last', async () => {
    const router = {
      ...baseRouter,
      kind: 'passthrough' as const,
      models: [{ modelId: '__passthrough__' }, { modelId: 'openai/gpt-4' }],
    };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'model', 'reorder', 'my-api', 'openai/gpt-4,__passthrough__']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { models: Array<{ modelId: string }> };
    expect(body.models[0]!.modelId).toBe('openai/gpt-4');
    expect(body.models[1]!.modelId).toBe('__passthrough__');
  });

  it('accepts the pass-through entry anywhere in the order — middle', async () => {
    const router = {
      ...baseRouter,
      kind: 'passthrough' as const,
      models: [{ modelId: '__passthrough__' }, { modelId: 'openai/gpt-4' }, { modelId: 'anthropic/claude-opus-4-6' }],
    };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'model', 'reorder', 'my-api', 'openai/gpt-4,__passthrough__,anthropic/claude-opus-4-6']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { models: Array<{ modelId: string }> };
    expect(body.models.map(m => m.modelId)).toEqual(['openai/gpt-4', '__passthrough__', 'anthropic/claude-opus-4-6']);
    // printed confirmation uses the same distinct label as `model list`
    expect(lines.join('\n')).toContain('pass-through');
  });

  it('exits 1 on ApiError', async () => {
    const router = { ...baseRouter, models: [{ modelId: 'openai/gpt-4' }] };
    mockApi.mockResolvedValueOnce([router]).mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'model', 'reorder', 'my-api', 'openai/gpt-4'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });

  it('exits 1 on non-ApiError', async () => {
    const router = { ...baseRouter, models: [{ modelId: 'openai/gpt-4' }] };
    mockApi.mockResolvedValueOnce([router]).mockRejectedValueOnce(new Error('fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'model', 'reorder', 'my-api', 'openai/gpt-4'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fail'));
  });
});

// ─── token subcommands ─────────────────────────────────────────────────────────

describe('token list', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('shows tokens table with labels, tags, and per-model limits', async () => {
    const router = {
      ...baseRouter,
      tokens: [
        {
          id: 'tok-1',
          tokenSnippet: 'abc123',
          createdAt: '2024-01-15T10:00:00Z',
          labels: ['prod', 'v2'],
          tags: { env: 'production', region: 'us-east' },
          models: [
            { modelId: 'gpt-4', limits: [{ metric: 'cost' as const, windowType: 'period' as const, period: 'hourly' as const, value: 10 }] },
          ],
        },
      ],
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'token', 'list', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('abc123');
    expect(out).toContain('prod');
    expect(out).toContain('env=production');
    expect(out).toContain('gpt-4');
  });

  it('shows the last use, or never (RLY-634)', async () => {
    const createdAt = '2024-01-15T10:00:00Z';
    mockApi.mockResolvedValueOnce([{ ...baseRouter, tokens: [
      { id: 'tok-1', tokenSnippet: 'used', createdAt, lastUsedAt: '2025-03-20T10:00:00Z' },
      { id: 'tok-2', tokenSnippet: 'fresh', createdAt },
    ] }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'token', 'list', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('Last used');
    expect(out).toContain('20/03/2025');
    expect(out).toContain('never');
  });

  it('shows token without labels/tags/limits', async () => {
    const router = {
      ...baseRouter,
      tokens: [{ id: 'tok-1', tokenSnippet: 'abc', createdAt: '2024-01-15T10:00:00Z' }],
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'token', 'list', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('abc');
  });

  it('shows empty state when no tokens', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'token', 'list', 'my-api']);
    expect(lines.join('\n')).toContain('No tokens');
  });

  it('exits 1 on error', async () => {
    mockApi.mockResolvedValueOnce([]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'token', 'list', 'no-such'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('exits 1 on non-ApiError', async () => {
    mockApi.mockRejectedValueOnce(new Error('fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'token', 'list', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fail'));
  });
});

describe('token create', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('creates token with no options', async () => {
    mockApi.mockResolvedValueOnce([baseRouter])
           .mockResolvedValueOnce({ token: 'sk-rt-abc', tokenInfo: { id: 'tok-1', tokenSnippet: 'abc', createdAt: '2024-01-01' } });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'token', 'create', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('sk-rt-abc');
    expect(out).toContain('tok-1');
    const postCall = mockApi.mock.calls.find(c => c[0] === 'POST');
    expect(postCall![2]).toEqual({});
  });

  it('sends the --token value, prints the token once, and shows the API code on refusal (ROUT-1314)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter])
           .mockResolvedValueOnce({ token: 'sk-rt-mine', tokenInfo: { id: 'tok-m', tokenSnippet: 'sk-rt-mi', createdAt: '2024-01-01' } });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'token', 'create', 'my-api', '--token', 'sk-rt-mine']);
    expect(mockApi.mock.calls.find(c => c[0] === 'POST')![2]).toEqual({ token: 'sk-rt-mine' });
    expect(lines.filter((l) => l.includes('sk-rt-mine'))).toHaveLength(1);

    const { ApiError } = await import('../api.js');
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new ApiError(400, 'The token must be at least 32 characters after sk-rt-', 'token_too_short'));
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => errors.push(a.join(' ')));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'token', 'create', 'my-api', '--token', 'sk-rt-x'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(errors.join('\n')).toContain('token_too_short: The token must be')
    await expect(makeCmd().parseAsync(['node', 'router', 'token', 'create', 'my-api', '--token', 'a', '--token-stdin'])).rejects.toThrow('exit');
    expect(errors.join('\n')).toContain('cannot be used together');
  });

  it('creates token with labels', async () => {
    mockApi.mockResolvedValueOnce([baseRouter])
           .mockResolvedValueOnce({ token: 'sk-rt-xyz', tokenInfo: { id: 'tok-2', tokenSnippet: 'xyz', createdAt: '2024-01-01' } });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'token', 'create', 'my-api', '--labels', 'dev,staging']);
    const out = lines.join('\n');
    expect(out).toContain('dev');
    expect(out).toContain('staging');
    const postCall = mockApi.mock.calls.find(c => c[0] === 'POST');
    expect(postCall![2]).toMatchObject({ labels: ['dev', 'staging'] });
  });

  it('creates token with scopes', async () => {
    mockApi.mockResolvedValueOnce([baseRouter])
           .mockResolvedValueOnce({ token: 'sk-rt-scp', tokenInfo: { id: 'tok-s', tokenSnippet: 'scp', createdAt: '2024-01-01' } });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'token', 'create', 'my-api', '--scopes', 'mcp,mcp:write']);
    const out = lines.join('\n');
    expect(out).toContain('mcp');
    expect(out).toContain('mcp:write');
    const postCall = mockApi.mock.calls.find(c => c[0] === 'POST');
    expect(postCall![2]).toMatchObject({ scopes: ['mcp', 'mcp:write'] });
  });

  it('creates token with tags', async () => {
    mockApi.mockResolvedValueOnce([baseRouter])
           .mockResolvedValueOnce({ token: 'sk-rt-xyz', tokenInfo: { id: 'tok-3', tokenSnippet: 'xyz', createdAt: '2024-01-01' } });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'token', 'create', 'my-api', '--tag', 'env=prod', '--tag', 'region=us']);
    const out = lines.join('\n');
    expect(out).toContain('env=prod');
    const postCall = mockApi.mock.calls.find(c => c[0] === 'POST');
    expect(postCall![2]).toMatchObject({ tags: { env: 'prod', region: 'us' } });
  });

  it('creates token with tag without value (key only)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter])
           .mockResolvedValueOnce({ token: 'sk-rt-xyz', tokenInfo: { id: 'tok-4', tokenSnippet: 'xyz', createdAt: '2024-01-01' } });
    await makeCmd().parseAsync(['node', 'router', 'token', 'create', 'my-api', '--tag', 'mykey']);
    const postCall = mockApi.mock.calls.find(c => c[0] === 'POST');
    expect(postCall![2]).toMatchObject({ tags: { mykey: '' } });
  });

  it('exits 1 on ApiError', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'token', 'create', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });

  it('exits 1 on non-ApiError', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new Error('fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'token', 'create', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fail'));
  });
});

describe('token edit', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  const tokenWithLimits = {
    id: 'tok-1',
    tokenSnippet: 'abc',
    createdAt: '2024-01-01',
    labels: ['dev'],
    tags: { env: 'dev' },
    models: [
      {
        modelId: 'openai/gpt-4',
        limits: [
          { metric: 'cost' as const, windowType: 'period' as const, period: 'hourly' as const, value: 10 },
          { metric: 'calls' as const, windowType: 'rolling' as const, rollingAmount: 1, rollingUnit: 'day' as const, value: 100 },
        ],
      },
    ],
  };

  it('adds a period limit to existing token', async () => {
    const router = { ...baseRouter, tokens: [{ ...tokenWithLimits, models: [] }] };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'token', 'edit', 'my-api', 'tok-1', '--add-limit', 'openai/gpt-4:cost:period:hourly:10']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { models: Array<{ modelId: string; limits?: unknown[] }> };
    expect(body.models[0]!.modelId).toBe('openai/gpt-4');
    expect(body.models[0]!.limits).toHaveLength(1);
    expect(lines.join('\n')).toContain('updated');
  });

  it('sets limitsMode on a model, keeping a mode-only entry', async () => {
    const router = { ...baseRouter, tokens: [{ ...tokenWithLimits, models: [] }] };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'token', 'edit', 'my-api', 'tok-1', '--limits-mode', 'openai/gpt-4:disable']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { models: Array<{ modelId: string; limitsMode?: string }> };
    expect(body.models).toEqual([{ modelId: 'openai/gpt-4', limitsMode: 'disable' }]);
  });

  it('rejects an invalid --limits-mode', async () => {
    const router = { ...baseRouter, tokens: [{ ...tokenWithLimits }] };
    mockApi.mockResolvedValueOnce([router]);
    await expect(makeCmd().parseAsync(['node', 'router', 'token', 'edit', 'my-api', 'tok-1', '--limits-mode', 'openai/gpt-4:bogus'])).rejects.toThrow('exit');
  });

  it('adds a rolling limit to existing token', async () => {
    const router = { ...baseRouter, tokens: [{ ...tokenWithLimits, models: [] }] };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'token', 'edit', 'my-api', 'tok-1', '--add-limit', 'openai/gpt-4:calls:rolling:1:day:100']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { models: Array<{ modelId: string; limits?: unknown[] }> };
    expect(body.models[0]!.limits).toHaveLength(1);
  });

  it('removes a limit from existing token', async () => {
    const router = { ...baseRouter, tokens: [tokenWithLimits] };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'token', 'edit', 'my-api', 'tok-1', '--remove-limit', 'openai/gpt-4:cost:period']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { models: Array<{ modelId: string; limits?: unknown[] }> };
    // cost:period removed, rolling:calls remains; but filter removes entries with 0 limits
    // After removing cost, rolling remains → model entry stays
    const model = body.models.find(m => m.modelId === 'openai/gpt-4');
    expect(model).toBeDefined();
    expect(model!.limits).toHaveLength(1);
  });

  it('removes model entry when last limit removed', async () => {
    const router = {
      ...baseRouter,
      tokens: [{
        ...tokenWithLimits,
        models: [{ modelId: 'openai/gpt-4', limits: [{ metric: 'cost' as const, windowType: 'period' as const, period: 'hourly' as const, value: 10 }] }],
      }],
    };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'token', 'edit', 'my-api', 'tok-1', '--remove-limit', 'openai/gpt-4:cost:period']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { models: unknown[] };
    expect(body.models).toHaveLength(0);
  });

  it('updates labels', async () => {
    const router = { ...baseRouter, tokens: [tokenWithLimits] };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'token', 'edit', 'my-api', 'tok-1', '--labels', 'prod,v2']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { labels: string[] };
    expect(body.labels).toEqual(['prod', 'v2']);
  });

  it('updates tags', async () => {
    const router = { ...baseRouter, tokens: [tokenWithLimits] };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'token', 'edit', 'my-api', 'tok-1', '--tag', 'env=prod']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { tags: Record<string, string> };
    expect(body.tags).toEqual({ env: 'prod' });
  });

  it('updates scopes', async () => {
    const router = { ...baseRouter, tokens: [tokenWithLimits] };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'token', 'edit', 'my-api', 'tok-1', '--scopes', 'mcp,mcp:write']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { scopes: string[] };
    expect(body.scopes).toEqual(['mcp', 'mcp:write']);
  });

  it('preserves existing scopes when --scopes omitted', async () => {
    const router = { ...baseRouter, tokens: [{ ...tokenWithLimits, scopes: ['mcp'] }] };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'token', 'edit', 'my-api', 'tok-1', '--labels', 'prod']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { scopes: string[] };
    expect(body.scopes).toEqual(['mcp']);
  });

  it('exits 1 when token not found', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'token', 'edit', 'my-api', 'tok-999', '--labels', 'x'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('not found'));
  });

  it('exits 1 on invalid limit spec (too few parts)', async () => {
    const router = { ...baseRouter, tokens: [{ id: 'tok-1', tokenSnippet: 'abc', createdAt: '2024-01-01' }] };
    mockApi.mockResolvedValueOnce([router]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'token', 'edit', 'my-api', 'tok-1', '--add-limit', 'gpt-4:cost'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Invalid limit spec'));
  });

  it('exits 1 on unknown windowType in limit spec', async () => {
    const router = { ...baseRouter, tokens: [{ id: 'tok-1', tokenSnippet: 'abc', createdAt: '2024-01-01' }] };
    mockApi.mockResolvedValueOnce([router]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'token', 'edit', 'my-api', 'tok-1', '--add-limit', 'gpt-4:cost:unknown:hourly:10'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Unknown windowType'));
  });

  it('exits 1 on ApiError', async () => {
    const router = { ...baseRouter, tokens: [{ id: 'tok-1', tokenSnippet: 'abc', createdAt: '2024-01-01' }] };
    mockApi.mockResolvedValueOnce([router]).mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'token', 'edit', 'my-api', 'tok-1', '--labels', 'x'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });

  it('exits 1 on non-ApiError', async () => {
    const router = { ...baseRouter, tokens: [{ id: 'tok-1', tokenSnippet: 'abc', createdAt: '2024-01-01' }] };
    mockApi.mockResolvedValueOnce([router]).mockRejectedValueOnce(new Error('fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'token', 'edit', 'my-api', 'tok-1', '--labels', 'x'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fail'));
  });
});

describe('token remove', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('removes a token', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(undefined);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'token', 'remove', 'my-api', 'tok-1']);
    const delCall = mockApi.mock.calls.find(c => c[0] === 'DELETE');
    expect(delCall).toBeDefined();
    expect(lines.join('\n')).toContain('removed');
  });

  it('exits 1 on 404', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new (await import('../api.js')).ApiError(404, 'not found'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'token', 'remove', 'my-api', 'tok-1'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('not found'));
  });

  it('exits 1 on other ApiError', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new (await import('../api.js')).ApiError(500, 'server error'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'token', 'remove', 'my-api', 'tok-1'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('server error'));
  });

  it('exits 1 on non-ApiError', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new Error('fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'token', 'remove', 'my-api', 'tok-1'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fail'));
  });
});

// ─── member subcommands ────────────────────────────────────────────────────────

describe('member list', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('shows members table with email resolved', async () => {
    const router = { ...baseRouter, members: [{ userId: 'u1', role: 'editor' }] };
    mockApi.mockResolvedValueOnce([router])
           .mockResolvedValueOnce([{ id: 'u1', email: 'alice@example.com' }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'member', 'list', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('alice@example.com');
    expect(out).toContain('editor');
    expect(out).toContain('assigned');
  });

  it('shows creator origin (ROUT-781)', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, members: [{ userId: 'u1', role: 'admin', origin: 'creator' }] }])
           .mockResolvedValueOnce([{ id: 'u1', email: 'alice@example.com' }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'member', 'list', 'my-api']);
    expect(lines.join('\n')).toContain('creator');
  });

  it('shows empty state when no members', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'member', 'list', 'my-api']);
    expect(lines.join('\n')).toContain('No members');
  });

  it('exits 1 on error', async () => {
    mockApi.mockResolvedValueOnce([]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'member', 'list', 'no-such'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('exits 1 on non-ApiError', async () => {
    mockApi.mockRejectedValueOnce(new Error('fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'member', 'list', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fail'));
  });
});

describe('member add', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('adds a member', async () => {
    mockApi.mockResolvedValueOnce([baseRouter])                       // resolveRouter
           .mockResolvedValueOnce([{ id: 'u1', email: 'alice@example.com' }])  // resolveUserId (GET /api/users)
           .mockResolvedValueOnce(undefined);                          // POST members
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'member', 'add', 'my-api', '--email', 'alice@example.com', '--role', 'editor']);
    expect(lines.join('\n')).toContain('added');
    const postCall = mockApi.mock.calls.find(c => c[0] === 'POST');
    expect(postCall![2]).toMatchObject({ userId: 'u1', role: 'editor' });
  });

  it('exits 1 when user not found', async () => {
    mockApi.mockResolvedValueOnce([baseRouter])
           .mockResolvedValueOnce([]);  // no users
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'member', 'add', 'my-api', '--email', 'nobody@example.com', '--role', 'editor'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('not found'));
  });

  it('exits 1 on 409 (already a member)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter])
           .mockResolvedValueOnce([{ id: 'u1', email: 'alice@example.com' }])
           .mockRejectedValueOnce(new (await import('../api.js')).ApiError(409, 'conflict'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'member', 'add', 'my-api', '--email', 'alice@example.com', '--role', 'editor'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('already a member'));
  });

  it('exits 1 on non-ApiError', async () => {
    mockApi.mockResolvedValueOnce([baseRouter])
           .mockResolvedValueOnce([{ id: 'u1', email: 'alice@example.com' }])
           .mockRejectedValueOnce(new Error('fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'member', 'add', 'my-api', '--email', 'alice@example.com', '--role', 'editor'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fail'));
  });

  it('exits 1 on other ApiError', async () => {
    mockApi.mockResolvedValueOnce([baseRouter])
           .mockResolvedValueOnce([{ id: 'u1', email: 'alice@example.com' }])
           .mockRejectedValueOnce(new (await import('../api.js')).ApiError(500, 'server error'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'member', 'add', 'my-api', '--email', 'alice@example.com', '--role', 'editor'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('server error'));
  });
});

describe('member set-role', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('updates member role', async () => {
    mockApi.mockResolvedValueOnce([baseRouter])
           .mockResolvedValueOnce([{ id: 'u1', email: 'alice@example.com' }])
           .mockResolvedValueOnce(undefined);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'member', 'set-role', 'my-api', '--email', 'alice@example.com', '--role', 'admin']);
    expect(lines.join('\n')).toContain('admin');
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT' && c[1].includes('/members/'));
    expect(putCall![2]).toMatchObject({ role: 'admin' });
  });

  it('exits 1 on ApiError', async () => {
    mockApi.mockResolvedValueOnce([baseRouter])
           .mockResolvedValueOnce([{ id: 'u1', email: 'alice@example.com' }])
           .mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'member', 'set-role', 'my-api', '--email', 'alice@example.com', '--role', 'admin'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });

  it('exits 1 on non-ApiError', async () => {
    mockApi.mockResolvedValueOnce([baseRouter])
           .mockResolvedValueOnce([{ id: 'u1', email: 'alice@example.com' }])
           .mockRejectedValueOnce(new Error('fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'member', 'set-role', 'my-api', '--email', 'alice@example.com', '--role', 'admin'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fail'));
  });
});

describe('member remove', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('removes a member', async () => {
    mockApi.mockResolvedValueOnce([baseRouter])
           .mockResolvedValueOnce([{ id: 'u1', email: 'alice@example.com' }])
           .mockResolvedValueOnce(undefined);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'member', 'remove', 'my-api', '--email', 'alice@example.com']);
    expect(lines.join('\n')).toContain('removed');
    const delCall = mockApi.mock.calls.find(c => c[0] === 'DELETE' && c[1].includes('/members/'));
    expect(delCall).toBeDefined();
  });

  it('exits 1 on 404', async () => {
    mockApi.mockResolvedValueOnce([baseRouter])
           .mockResolvedValueOnce([{ id: 'u1', email: 'alice@example.com' }])
           .mockRejectedValueOnce(new (await import('../api.js')).ApiError(404, 'not found'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'member', 'remove', 'my-api', '--email', 'alice@example.com'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('not a member'));
  });

  it('exits 1 on other ApiError', async () => {
    mockApi.mockResolvedValueOnce([baseRouter])
           .mockResolvedValueOnce([{ id: 'u1', email: 'alice@example.com' }])
           .mockRejectedValueOnce(new (await import('../api.js')).ApiError(500, 'server error'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'member', 'remove', 'my-api', '--email', 'alice@example.com'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('server error'));
  });

  it('exits 1 on non-ApiError', async () => {
    mockApi.mockResolvedValueOnce([baseRouter])
           .mockResolvedValueOnce([{ id: 'u1', email: 'alice@example.com' }])
           .mockRejectedValueOnce(new Error('fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'member', 'remove', 'my-api', '--email', 'alice@example.com'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fail'));
  });
});

// ─── runAddRuleWizard: regex and inject-only branches ─────────────────────────

describe('runAddRuleWizard additional branches', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('regex rule: creates rule with patterns and target', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [] } }])
           .mockResolvedValueOnce(undefined);

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ type: 'regex' })
          // regex uses list prompt for target
          .mockResolvedValueOnce({ target: 'both' })
          // patterns
          .mockResolvedValueOnce({ patterns: 'bad-word, offensive' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--add-rule']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    const payload = patchCall![2] as { guardrails: { rules: GuardrailRule[] } };
    expect(payload.guardrails.rules[0]!.type).toBe('regex');
    expect(payload.guardrails.rules[0]!.target).toBe('both');
    const config = payload.guardrails.rules[0]!.config as { patterns: string[] };
    expect(config.patterns).toEqual(['bad-word', 'offensive']);
    vi.doUnmock('inquirer');
  });

  it('topic rule inject-only: creates rule with no target, inject=true, no block/log', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [] } }])
           .mockResolvedValueOnce(undefined);

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ type: 'topic' })
          // scope: inject only (no request/response)
          .mockResolvedValueOnce({ scope: ['inject'] })
          // allowedTopics only (no judge params since injectOnly)
          .mockResolvedValueOnce({ allowedTopics: 'coding only' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--add-rule']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    const payload = patchCall![2] as { guardrails: { rules: GuardrailRule[] } };
    const rule = payload.guardrails.rules[0]!;
    expect(rule.type).toBe('topic');
    expect(rule.target).toBeUndefined();
    expect(rule.inject).toBe(true);
    expect(rule.block).toBeUndefined();
    expect(rule.log).toBeUndefined();
    vi.doUnmock('inquirer');
  });

  it('moderation inject-only: creates rule with no target, inject=true, no judge params', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [] } }])
           .mockResolvedValueOnce(undefined);

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ type: 'moderation' })
          // scope: inject only
          .mockResolvedValueOnce({ scope: ['inject'] })
          // systemPrompt required even in inject-only
          .mockResolvedValueOnce({ systemPrompt: 'block harmful content' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--add-rule']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    const payload = patchCall![2] as { guardrails: { rules: GuardrailRule[] } };
    const rule = payload.guardrails.rules[0]!;
    expect(rule.type).toBe('moderation');
    expect(rule.target).toBeUndefined();
    expect(rule.inject).toBe(true);
    expect(rule.block).toBeUndefined();
    vi.doUnmock('inquirer');
  });

  it('topic rule with request+response+inject: target=both, inject=true, block=true, useJudgeResponse=true', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [] } }])
           .mockResolvedValueOnce(undefined);

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ type: 'topic' })
          // all three checked
          .mockResolvedValueOnce({ scope: ['request', 'inject', 'response'] })
          .mockResolvedValueOnce({ allowedTopics: 'coding' })
          .mockResolvedValueOnce({ modelId: 'gpt-4', threshold: '0.5', fallbackModelIds: '' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--add-rule']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    const payload = patchCall![2] as { guardrails: { rules: GuardrailRule[] } };
    const rule = payload.guardrails.rules[0]!;
    expect(rule.target).toBe('both');
    expect(rule.inject).toBe(true);
    expect(rule.block).toBe(true);
    expect(rule.log).toBe(true);
    expect(rule.useJudgeResponse).toBe(true);
    vi.doUnmock('inquirer');
  });

  it('moderation rule with inject+response: inject=true, target=response, block=true', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [] } }])
           .mockResolvedValueOnce(undefined);

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ type: 'moderation' })
          .mockResolvedValueOnce({ scope: ['inject', 'response'] })
          .mockResolvedValueOnce({ systemPrompt: 'block harmful' })
          .mockResolvedValueOnce({ modelId: 'gpt-4', threshold: '0.5', fallbackModelIds: '' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--add-rule']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    const payload = patchCall![2] as { guardrails: { rules: GuardrailRule[] } };
    const rule = payload.guardrails.rules[0]!;
    expect(rule.target).toBe('response');
    expect(rule.inject).toBe(true);
    expect(rule.block).toBe(true);
    vi.doUnmock('inquirer');
  });

  it('topic rule with request only: target=request, no inject', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [] } }])
           .mockResolvedValueOnce(undefined);

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ type: 'topic' })
          .mockResolvedValueOnce({ scope: ['request'] })
          .mockResolvedValueOnce({ allowedTopics: 'coding' })
          .mockResolvedValueOnce({ modelId: 'gpt-4', threshold: '0.5', fallbackModelIds: '' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--add-rule']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    const payload = patchCall![2] as { guardrails: { rules: GuardrailRule[] } };
    const rule = payload.guardrails.rules[0]!;
    expect(rule.target).toBe('request');
    expect(rule.inject).toBeUndefined();
    vi.doUnmock('inquirer');
  });

  it('topic rule with response only: target=response', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [] } }])
           .mockResolvedValueOnce(undefined);

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ type: 'topic' })
          .mockResolvedValueOnce({ scope: ['response'] })
          .mockResolvedValueOnce({ allowedTopics: 'coding' })
          .mockResolvedValueOnce({ modelId: 'gpt-4', threshold: '0.5', fallbackModelIds: '' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--add-rule']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    const payload = patchCall![2] as { guardrails: { rules: GuardrailRule[] } };
    const rule = payload.guardrails.rules[0]!;
    expect(rule.target).toBe('response');
    vi.doUnmock('inquirer');
  });

  it('guardrails show: inject-only moderation shows "inject" target column', async () => {
    const router = {
      ...baseRouter,
      guardrails: {
        rules: [{
          type: 'moderation' as const,
          inject: true,
          config: {},
        }],
      },
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('inject');
    expect(out).toContain('[inject]');
  });

  it('guardrails show: inject+moderation with modelId shows model in summary', async () => {
    const router = {
      ...baseRouter,
      guardrails: {
        rules: [{
          type: 'moderation' as const,
          target: 'request' as const,
          inject: true,
          config: { modelId: 'gpt-4', threshold: 0.5 },
        }],
      },
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('gpt-4');
    expect(out).toContain('[inject]');
  });

  it('guardrails update: non-ApiError shows error message', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [{ type: 'regex' as const, target: 'request' as const, config: { patterns: ['x'] } }] } }])
           .mockRejectedValueOnce(new Error('fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--remove-rule', '0'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fail'));
  });

  it('pii list: non-ApiError shows error message', async () => {
    mockApi.mockRejectedValueOnce(new Error('fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'pii', 'list', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fail'));
  });

  it('pii add: ApiError shows error message', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, pii: { policies: [] } }])
           .mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden'));

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ target: 'request', entities: '', customPatterns: '' }),
      },
    }));

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'pii', 'add', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
    vi.doUnmock('inquirer');
  });

  it('pii remove: non-ApiError shows error message', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, pii: { policies: [{ enabled: true, target: 'both' as const }] } }])
           .mockRejectedValueOnce(new Error('fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'pii', 'remove', 'my-api', '0'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fail'));
  });
});

// ─── pii add: response/both triggers outputBufferSize prompt ─────────────────

describe('pii add outputBufferSize for response/both targets', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('prompts outputBufferSize when target=response', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, pii: { policies: [] } }])
           .mockResolvedValueOnce(undefined);

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ target: 'response', entities: '', customPatterns: '' })
          .mockResolvedValueOnce({ outputBufferSize: '100' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'pii', 'add', 'my-api']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    const payload = patchCall![2] as { pii: { policies: Array<{ outputBufferSize?: number }> } };
    expect(payload.pii.policies[0]!.outputBufferSize).toBe(100);
    vi.doUnmock('inquirer');
  });

  it('prompts outputBufferSize when target=both', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, pii: { policies: [] } }])
           .mockResolvedValueOnce(undefined);

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ target: 'both', entities: 'EMAIL', customPatterns: '' })
          .mockResolvedValueOnce({ outputBufferSize: '50' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'pii', 'add', 'my-api']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    const payload = patchCall![2] as { pii: { policies: Array<{ outputBufferSize?: number }> } };
    expect(payload.pii.policies[0]!.outputBufferSize).toBe(50);
    vi.doUnmock('inquirer');
  });

  it('pii add with customPatterns sets them on policy', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, pii: { policies: [] } }])
           .mockResolvedValueOnce(undefined);

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ target: 'request', entities: '', customPatterns: 'SSN-\\d+, ID-\\d+' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'pii', 'add', 'my-api']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    const payload = patchCall![2] as { pii: { policies: Array<{ customPatterns?: string[] }> } };
    expect(payload.pii.policies[0]!.customPatterns).toEqual(['SSN-\\d+', 'ID-\\d+']);
    vi.doUnmock('inquirer');
  });
});

// ─── validate callback coverage ───────────────────────────────────────────────
// Capture and invoke the validate functions inside inquirer.prompt configs
// to cover the uncovered function/branch lines (879, 884, and related).

describe('runAddRuleWizard validate callbacks', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('scope checkbox validate: accepts non-empty selection, rejects empty', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [] } }])
           .mockResolvedValueOnce(undefined);

    let capturedScopeValidate: ((v: readonly string[]) => boolean | string) | undefined;

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ type: 'topic' })
          .mockImplementationOnce(async (questions: Array<{ validate?: (v: readonly string[]) => boolean | string }>) => {
            capturedScopeValidate = questions[0]?.validate;
            return { scope: ['request'] };
          })
          .mockResolvedValueOnce({ allowedTopics: 'coding' })
          .mockResolvedValueOnce({ modelId: 'gpt-4', threshold: '0.5', fallbackModelIds: '' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--add-rule']);

    expect(capturedScopeValidate).toBeDefined();
    expect(capturedScopeValidate!([])).toBe('Select at least one');
    expect(capturedScopeValidate!(['request'])).toBe(true);

    vi.doUnmock('inquirer');
  });

  it('regex patterns validate: accepts non-empty, rejects empty', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [] } }])
           .mockResolvedValueOnce(undefined);

    let capturedPatternsValidate: ((v: string) => boolean | string) | undefined;

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ type: 'regex' })
          .mockResolvedValueOnce({ target: 'request' })
          .mockImplementationOnce(async (questions: Array<{ validate?: (v: string) => boolean | string }>) => {
            capturedPatternsValidate = questions[0]?.validate;
            return { patterns: 'bad-word' };
          }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--add-rule']);

    expect(capturedPatternsValidate).toBeDefined();
    expect(capturedPatternsValidate!('')).toBe('At least one pattern required');
    expect(capturedPatternsValidate!('   ')).toBe('At least one pattern required');
    expect(capturedPatternsValidate!('pattern')).toBe(true);

    vi.doUnmock('inquirer');
  });

  it('semantic embeddingModelId/examples validates: accepts non-empty, rejects empty', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [] } }])
           .mockResolvedValueOnce(undefined);

    let capturedEmbedValidate: ((v: string) => boolean | string) | undefined;
    let capturedExamplesValidate: ((v: string) => boolean | string) | undefined;

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ type: 'semantic' })
          .mockResolvedValueOnce({ target: 'request' })
          .mockImplementationOnce(async (questions: Array<{ validate?: (v: string) => boolean | string }>) => {
            capturedEmbedValidate = questions[0]?.validate;
            capturedExamplesValidate = questions[1]?.validate;
            return { embeddingModelId: 'embed-1', examples: 'hack', threshold: '0.82' };
          })
          .mockResolvedValueOnce({ fallbackModelIds: '' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--add-rule']);

    expect(capturedEmbedValidate).toBeDefined();
    expect(capturedEmbedValidate!('')).toBe('Required');
    expect(capturedEmbedValidate!('embed-model')).toBe(true);
    expect(capturedExamplesValidate).toBeDefined();
    expect(capturedExamplesValidate!('')).toBe('At least one example required');
    expect(capturedExamplesValidate!('  ')).toBe('At least one example required');
    expect(capturedExamplesValidate!('example')).toBe(true);

    vi.doUnmock('inquirer');
  });

  it('topic allowedTopics validate: accepts non-empty, rejects empty', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [] } }])
           .mockResolvedValueOnce(undefined);

    let capturedTopicValidate: ((v: string) => boolean | string) | undefined;

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ type: 'topic' })
          .mockResolvedValueOnce({ scope: ['request'] })
          .mockImplementationOnce(async (questions: Array<{ validate?: (v: string) => boolean | string }>) => {
            capturedTopicValidate = questions[0]?.validate;
            return { allowedTopics: 'coding' };
          })
          .mockResolvedValueOnce({ modelId: 'gpt-4', threshold: '0.5', fallbackModelIds: '' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--add-rule']);

    expect(capturedTopicValidate).toBeDefined();
    expect(capturedTopicValidate!('')).toBe('Required');
    expect(capturedTopicValidate!('  ')).toBe('Required');
    expect(capturedTopicValidate!('coding')).toBe(true);

    vi.doUnmock('inquirer');
  });

  it('topic modelId validate: accepts non-empty, rejects empty', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [] } }])
           .mockResolvedValueOnce(undefined);

    let capturedModelIdValidate: ((v: string) => boolean | string) | undefined;

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ type: 'topic' })
          .mockResolvedValueOnce({ scope: ['request'] })
          .mockResolvedValueOnce({ allowedTopics: 'coding' })
          .mockImplementationOnce(async (questions: Array<{ validate?: (v: string) => boolean | string }>) => {
            capturedModelIdValidate = questions[0]?.validate;
            return { modelId: 'gpt-4', threshold: '0.5', fallbackModelIds: '' };
          }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--add-rule']);

    expect(capturedModelIdValidate).toBeDefined();
    expect(capturedModelIdValidate!('')).toBe('Required');
    expect(capturedModelIdValidate!('  ')).toBe('Required');
    expect(capturedModelIdValidate!('gpt-4')).toBe(true);

    vi.doUnmock('inquirer');
  });

  it('moderation systemPrompt validate: accepts non-empty, rejects empty (line 879)', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [] } }])
           .mockResolvedValueOnce(undefined);

    let capturedSystemPromptValidate: ((v: string) => boolean | string) | undefined;

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ type: 'moderation' })
          .mockResolvedValueOnce({ scope: ['request'] })
          .mockImplementationOnce(async (questions: Array<{ validate?: (v: string) => boolean | string }>) => {
            capturedSystemPromptValidate = questions[0]?.validate;
            return { systemPrompt: 'block harmful' };
          })
          .mockResolvedValueOnce({ modelId: 'gpt-4', threshold: '0.5', fallbackModelIds: '' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--add-rule']);

    expect(capturedSystemPromptValidate).toBeDefined();
    expect(capturedSystemPromptValidate!('')).toBe('Required');
    expect(capturedSystemPromptValidate!('  ')).toBe('Required');
    expect(capturedSystemPromptValidate!('block harmful')).toBe(true);

    vi.doUnmock('inquirer');
  });

  it('moderation judged modelId validate: accepts non-empty, rejects empty (line 884)', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [] } }])
           .mockResolvedValueOnce(undefined);

    let capturedModJudgeValidate: ((v: string) => boolean | string) | undefined;

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ type: 'moderation' })
          .mockResolvedValueOnce({ scope: ['request'] })
          .mockResolvedValueOnce({ systemPrompt: 'block harmful' })
          .mockImplementationOnce(async (questions: Array<{ validate?: (v: string) => boolean | string }>) => {
            capturedModJudgeValidate = questions[0]?.validate;
            return { modelId: 'gpt-4', threshold: '0.5', fallbackModelIds: '' };
          }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--add-rule']);

    expect(capturedModJudgeValidate).toBeDefined();
    expect(capturedModJudgeValidate!('')).toBe('Required');
    expect(capturedModJudgeValidate!('  ')).toBe('Required');
    expect(capturedModJudgeValidate!('gpt-4')).toBe(true);

    vi.doUnmock('inquirer');
  });
});

// ─── guardrails ApiError branch (line 1201) ───────────────────────────────────

describe('guardrails update ApiError branch', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('exits 1 on ApiError in guardrails patch (else branch line 1201)', async () => {
    mockApi
      .mockResolvedValueOnce([{ ...baseRouter, guardrails: { rules: [{ type: 'regex' as const, target: 'request' as const, config: { patterns: ['x'] } }] } }])
      .mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden guardrails'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api', '--remove-rule', '0'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden guardrails'));
  });
});

// ─── branch coverage: ?? and ternary defaults ─────────────────────────────────
// Cover the ?: and ?? right-side/false branches not hit by other tests.

describe('branch coverage extras', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  // router list: tokens/members absent → ?? [] right side
  it('router list: router without tokens/members/timeoutMs uses defaults', async () => {
    const router = { id: 'proj-1', name: 'my-api', models: [] };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'list']);
    const out = lines.join('\n');
    expect(out).toContain('my-api');
    expect(out).toContain('30s'); // timeoutMs ?? DEFAULT_ROUTER_TIMEOUT_MS
  });

  // routing show: policies absent → ?? [] right side; routing show without fallbackRoutingModelIds
  it('routing show: router without policies/fallbackRoutingModelIds uses defaults', async () => {
    const router = { id: 'proj-1', name: 'my-api', models: [], timeoutMs: 5000, autoRouting: false };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('No routing policies');
    expect(out).toContain('(none)'); // fallbacks empty
    expect(out).toContain('disabled'); // autoRouting false
  });

  // routing show: policy without config shows gray dash; disabled policy shows gray dash
  it('routing show: disabled policy without config shows both gray branches', async () => {
    const router = {
      id: 'proj-1', name: 'my-api', models: [], timeoutMs: 5000, autoRouting: true,
      fallbackRoutingModelIds: ['gpt-3.5'],
      policies: [{ type: 'cheapest' as const, enabled: false }],
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('cheapest');
  });

  // routing policy list: disabled policy without config
  it('routing policy list: disabled policy without config covers both ternary branches', async () => {
    const router = {
      ...baseRouter,
      policies: [
        { type: 'health' as const, enabled: false },
        { type: 'cheapest' as const, enabled: true, config: { x: 1 } },
      ],
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'list', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('health');
    expect(out).toContain('cheapest');
  });

  // routing update: router without fallbackRoutingModelIds (the ?? branch)
  it('routing update: router without fallbackRoutingModelIds uses undefined', async () => {
    const router = { id: 'proj-1', name: 'my-api', models: [], timeoutMs: 5000, autoRouting: true, policies: [] };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'routing', 'update', 'my-api', '--auto-routing']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    expect(putCall![2]).toMatchObject({ autoRouting: true });
  });

  // routing policy enable/disable: router without policies ?? []
  it('routing policy enable: router without policies field uses []', async () => {
    const router = { id: 'proj-1', name: 'my-api', models: [], timeoutMs: 5000, autoRouting: true };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'health']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { policies: Array<{ type: string }> };
    expect(body.policies).toHaveLength(1);
    expect(body.policies[0]!.type).toBe('health');
  });

  // routing policy disable: router without policies ?? []
  it('routing policy disable: router without policies field (not configured branch)', async () => {
    const router = { id: 'proj-1', name: 'my-api', models: [], timeoutMs: 5000, autoRouting: true };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'disable', 'my-api', 'health']);
    expect(lines.join('\n')).toContain('not configured');
  });

  // routing policy reorder: router without policies ?? []
  it('routing policy reorder: router without policies field uses []', async () => {
    const router = { id: 'proj-1', name: 'my-api', models: [], timeoutMs: 5000, autoRouting: true };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'reorder', 'my-api', 'health']);
    expect(lines.join('\n')).toContain('reordered');
  });

  // token list: tokens absent → ?? []
  it('token list: router without tokens field uses ?? []', async () => {
    const router = { id: 'proj-1', name: 'my-api', models: [], timeoutMs: 5000, autoRouting: true };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'token', 'list', 'my-api']);
    expect(lines.join('\n')).toContain('No tokens');
  });

  // member list: members absent → ?? []
  it('member list: router without members field uses ?? []', async () => {
    const router = { id: 'proj-1', name: 'my-api', models: [], timeoutMs: 5000, autoRouting: true };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'member', 'list', 'my-api']);
    expect(lines.join('\n')).toContain('No members');
  });

  // router show: without tokens and members
  it('router show: router without tokens/members/policies/routingModelId uses defaults', async () => {
    const router = { id: 'proj-1', name: 'my-api', models: [], timeoutMs: 5000, autoRouting: false };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('(none)'); // no tokens, members
    expect(out).toContain('disabled'); // autoRouting false
    expect(out).toContain('(not set)'); // no routingModelId
  });

  // rulesSummary: semantic with no threshold (uses ?? 0.82)
  it('guardrails show: semantic rule without threshold uses default 0.82', async () => {
    const router = {
      ...baseRouter,
      guardrails: {
        rules: [{
          type: 'semantic' as const, target: 'request' as const,
          config: { embeddingModelId: 'embed-1', examples: ['hack'] },
        }],
      },
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api']);
    expect(lines.join('\n')).toContain('0.82');
  });

  // rulesSummary: topic without modelId (inject-only, shows "topics: ...")
  it('guardrails show: topic rule without modelId shows allowedTopics', async () => {
    const router = {
      ...baseRouter,
      guardrails: {
        rules: [{
          type: 'topic' as const,
          inject: true,
          config: { allowedTopics: 'coding only, no politics' },
        }],
      },
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api']);
    expect(lines.join('\n')).toContain('topics:');
  });

  // rulesSummary: topic without threshold (uses ?? 0.5)
  it('guardrails show: topic rule without threshold uses default 0.5', async () => {
    const router = {
      ...baseRouter,
      guardrails: {
        rules: [{
          type: 'topic' as const, target: 'request' as const,
          config: { modelId: 'gpt-4', allowedTopics: 'coding' },
        }],
      },
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api']);
    expect(lines.join('\n')).toContain('0.5');
  });

  // rulesSummary: moderation without modelId (inject-only, shows "inject-only")
  it('guardrails show: moderation rule without modelId shows inject-only', async () => {
    const router = {
      ...baseRouter,
      guardrails: {
        rules: [{
          type: 'moderation' as const,
          config: {},
        }],
      },
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api']);
    expect(lines.join('\n')).toContain('inject-only');
  });

  // rulesSummary: moderation without threshold (uses ?? 0.5)
  it('guardrails show: moderation rule without threshold uses default 0.5', async () => {
    const router = {
      ...baseRouter,
      guardrails: {
        rules: [{
          type: 'moderation' as const, target: 'request' as const,
          config: { modelId: 'gpt-4' },
        }],
      },
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api']);
    expect(lines.join('\n')).toContain('0.5');
  });

  // guardrails show: router without guardrails uses ?? { rules: [] }
  it('guardrails show: router without guardrails field shows empty state', async () => {
    const router = { id: 'proj-1', name: 'my-api', models: [], timeoutMs: 5000, autoRouting: true };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'guardrails', 'my-api']);
    expect(lines.join('\n')).toContain('No rules configured');
  });

  // pii list: policy with enabled:false (dim branch), no entities, has customPatterns, has outputBufferSize
  it('pii list: disabled policy with customPatterns and outputBufferSize covers all ternary branches', async () => {
    const router = {
      ...baseRouter,
      pii: {
        policies: [
          { enabled: false, target: 'both' as const, customPatterns: ['\\d+'], outputBufferSize: 100 },
        ],
      },
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'pii', 'list', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('both');
    expect(out).toContain('1'); // customPatterns.length
    expect(out).toContain('100'); // outputBufferSize
  });

  // pii list: router without pii field → ?? { policies: [] }
  it('pii list: router without pii field shows empty state', async () => {
    const router = { id: 'proj-1', name: 'my-api', models: [], timeoutMs: 5000, autoRouting: true };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'pii', 'list', 'my-api']);
    expect(lines.join('\n')).toContain('No PII policies');
  });

  // pii add: router without pii field → ?? { policies: [] }
  it('pii add: router without pii field initializes with empty policies', async () => {
    const router = { id: 'proj-1', name: 'my-api', models: [], timeoutMs: 5000, autoRouting: true };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ target: 'request', entities: '', customPatterns: '' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'pii', 'add', 'my-api']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    const payload = patchCall![2] as { pii: { policies: unknown[] } };
    expect(payload.pii.policies).toHaveLength(1);
    vi.doUnmock('inquirer');
  });

  // pii add: non-ApiError in PATCH → line 1293 true branch
  it('pii add: non-ApiError in PATCH shows error message (non-ApiError catch branch)', async () => {
    const router = { id: 'proj-1', name: 'my-api', models: [], timeoutMs: 5000, autoRouting: true };
    mockApi.mockResolvedValueOnce([router]).mockRejectedValueOnce(new Error('patch failed'));

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ target: 'request', entities: '', customPatterns: '' }),
      },
    }));

    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'pii', 'add', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('patch failed'));
    vi.doUnmock('inquirer');
  });

  // pii remove: router without pii field → ?? { policies: [] } → empty → invalid index
  it('pii remove: router without pii field uses empty policies, invalid index exits 1', async () => {
    const router = { id: 'proj-1', name: 'my-api', models: [], timeoutMs: 5000, autoRouting: true };
    mockApi.mockResolvedValueOnce([router]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'pii', 'remove', 'my-api', '0'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Invalid index'));
  });

  // router show: disabled autoRouting branch
  it('router show: disabled autoRouting shows yellow disabled', async () => {
    const router = {
      ...baseRouter,
      autoRouting: false,
      policies: [{ type: 'health' as const, enabled: true }],
    };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('disabled'); // autoRouting false branch
    expect(out).toContain('health'); // enabled policy listed
  });

  // ── ApiError catch branches in commands that have if (!(err instanceof ApiError)) without else ──

  // routing show catch: ApiError → no message logged, just exits
  it('routing show: exits 1 and prints the ApiError', async () => {
    mockApi.mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'routing', 'show', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });

  // routing policy list catch: ApiError (false branch of if)
  it('routing policy list: exits 1 and prints the ApiError', async () => {
    mockApi.mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'list', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });

  // model list catch: ApiError (false branch of if)
  it('model list: exits 1 and prints the ApiError', async () => {
    mockApi.mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'model', 'list', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });

  // token list catch: ApiError (false branch of if)
  it('token list: exits 1 and prints the ApiError', async () => {
    mockApi.mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'token', 'list', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });

  // member list catch: ApiError (false branch of if)
  it('member list: exits 1 and prints the ApiError', async () => {
    mockApi.mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'member', 'list', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });

  // pii list catch: ApiError (false branch of if at line 1245)
  it('pii list: exits 1 and prints the ApiError', async () => {
    mockApi.mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'pii', 'list', 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });

  // routing policy enable: new policy with --config (line 226 true branch)
  it('routing policy enable: new policy with --config sets config on new policy', async () => {
    const router = { id: 'proj-1', name: 'my-api', models: [], timeoutMs: 5000, autoRouting: true, policies: [] };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'enable', 'my-api', 'llm', '--config', '{"memoryCount":3}']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { policies: Array<{ type: string; config: unknown }> };
    expect(body.policies[0]).toMatchObject({ type: 'llm', enabled: true, config: { memoryCount: 3 } });
  });

  // routing policy list: router without policies field → ?? []
  it('routing policy list: router without policies field uses ?? []', async () => {
    const router = { id: 'proj-1', name: 'my-api', models: [], timeoutMs: 5000, autoRouting: true };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'policy', 'list', 'my-api']);
    expect(lines.join('\n')).toContain('No routing policies');
  });

  // model list: model with short prompt (< 60 chars) → uses m.prompt as-is
  it('model list: model with short prompt shows it as-is without truncation', async () => {
    const router = {
      ...baseRouter,
      models: [
        { modelId: 'openai/gpt-4', prompt: 'Short prompt' },
        { modelId: 'openai/gpt-3.5' },
      ],
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'model', 'list', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('Short prompt');
  });

  // token list: token with models without limits (limits?.length ?? 0)
  it('token list: token models without limits array shows (0)', async () => {
    const router = {
      ...baseRouter,
      tokens: [{
        id: 'tok-1',
        tokenSnippet: 'abc',
        createdAt: '2024-01-01T00:00:00Z',
        models: [{ modelId: 'gpt-4' }], // no limits array
      }],
    };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'token', 'list', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('gpt-4(0)');
  });

  // token edit: add limit to entry that already exists but has no limits array (covers line 553 true branch)
  it('token edit: addLimit to existing model entry without limits array initializes it', async () => {
    const router = {
      ...baseRouter,
      tokens: [{
        id: 'tok-1',
        tokenSnippet: 'abc',
        createdAt: '2024-01-01',
        models: [{ modelId: 'openai/gpt-4' }], // entry exists but no limits
      }],
    };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'token', 'edit', 'my-api', 'tok-1', '--add-limit', 'openai/gpt-4:cost:period:hourly:10']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { models: Array<{ modelId: string; limits?: unknown[] }> };
    expect(body.models[0]!.limits).toHaveLength(1);
  });

  // token edit: removeLimit for a model that exists but has no limits (entry?.limits is falsy)
  it('token edit: removeLimit for model without limits is a no-op', async () => {
    const router = {
      ...baseRouter,
      tokens: [{
        id: 'tok-1',
        tokenSnippet: 'abc',
        createdAt: '2024-01-01',
        models: [{ modelId: 'openai/gpt-4' }], // no limits
      }],
    };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'token', 'edit', 'my-api', 'tok-1', '--remove-limit', 'openai/gpt-4:cost:period']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { models: unknown[] };
    // model entry without limits gets filtered out by the models.filter
    expect(body.models).toHaveLength(0);
  });

  // token edit: without --tag flag uses token.tags (line 576 false branch)
  it('token edit: without --tag uses existing token.tags', async () => {
    const router = {
      ...baseRouter,
      tokens: [{
        id: 'tok-1',
        tokenSnippet: 'abc',
        createdAt: '2024-01-01',
        tags: { env: 'prod' },
      }],
    };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'token', 'edit', 'my-api', 'tok-1', '--labels', 'v1']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { tags: Record<string, string> };
    expect(body.tags).toEqual({ env: 'prod' });
  });

  // token edit: token with no labels and no tags (undefined labels/tags passthroughs)
  it('token edit: token without labels or tags uses undefined (no spread)', async () => {
    const router = {
      ...baseRouter,
      tokens: [{ id: 'tok-1', tokenSnippet: 'abc', createdAt: '2024-01-01' }],
    };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'token', 'edit', 'my-api', 'tok-1', '--labels', 'v1']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as Record<string, unknown>;
    expect(body.labels).toEqual(['v1']);
    // no tags key since token.tags is undefined
    expect(body).not.toHaveProperty('tags');
  });

  // router show: model without prompt shows empty string
  it('router show: model without prompt shows no prompt in output', async () => {
    const router = {
      ...baseRouter,
      models: [
        { modelId: 'openai/gpt-4', prompt: 'A'.repeat(60) }, // exactly 60: no truncation
        { modelId: 'openai/gpt-3.5' },                        // no prompt → ''
      ],
    };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('openai/gpt-3.5'); // no prompt model shown
    expect(out).toContain('openai/gpt-4'); // prompt model shown
  });

  // router show: token without labels and without model overrides (empty string branches)
  it('router show: token without labels or model overrides shows no decoration', async () => {
    const router = {
      ...baseRouter,
      tokens: [{ id: 'tok-1', tokenSnippet: 'abc123', createdAt: '2024-01-01T00:00:00Z' }],
    };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('abc123');
  });

  // router show: timeoutMs absent falls back to DEFAULT_ROUTER_TIMEOUT_MS
  it('router show: router without timeoutMs uses the default', async () => {
    const router = { id: 'proj-1', name: 'my-api', models: [], autoRouting: true };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('30s');
  });

  it('router show: timeoutMs 0 prints "off"', async () => {
    const router = { id: 'proj-1', name: 'my-api', models: [], autoRouting: true, timeoutMs: 0 };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'show', 'my-api']);
    expect(lines.join('\n')).toContain('off');
  });

  it('router create: --timeout 0 is sent as 0, not replaced by the default', async () => {
    mockApi.mockResolvedValueOnce({ id: 'proj-1', name: 'my-api', token: 'sk-rt-x' });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await makeCmd().parseAsync(['node', 'router', 'create', '--name', 'my-api', '--timeout', '0']);
    const postCall = mockApi.mock.calls.find(c => c[0] === 'POST');
    expect(postCall![2]).toMatchObject({ timeoutMs: 0 });
  });

  it('router create: a negative --timeout is refused', async () => {
    const errs: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => errs.push(a.join(' ')));
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(makeCmd().parseAsync(['node', 'router', 'create', '--name', 'my-api', '--timeout', '-1']))
      .rejects.toThrow('exit');
    expect(errs.join('\n')).toContain('non-negative integer');
    exit.mockRestore();
  });

  // pii list: router pii without policies key → ?? []
  it('pii list: pii object without policies key uses ?? []', async () => {
    const router = { ...baseRouter, pii: {} };
    mockApi.mockResolvedValueOnce([router]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'pii', 'list', 'my-api']);
    expect(lines.join('\n')).toContain('No PII policies');
  });

  // pii add: pii object without policies key → ?? []
  it('pii add: pii object without policies key uses ?? []', async () => {
    const router = { ...baseRouter, pii: {} };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);

    vi.doMock('inquirer', () => ({
      default: {
        prompt: vi.fn()
          .mockResolvedValueOnce({ target: 'request', entities: '', customPatterns: '' }),
      },
    }));

    await makeCmd().parseAsync(['node', 'router', 'pii', 'add', 'my-api']);
    const patchCall = mockApi.mock.calls.find(c => c[0] === 'PATCH');
    const payload = patchCall![2] as { pii: { policies: unknown[] } };
    expect(payload.pii.policies).toHaveLength(1);
    vi.doUnmock('inquirer');
  });

  // pii remove: router without pii field → pii ?? {policies:[]} → policies ?? []
  it('pii remove: pii without policies key uses ?? []', async () => {
    const router = { ...baseRouter, pii: {} };
    mockApi.mockResolvedValueOnce([router]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'pii', 'remove', 'my-api', '0'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Invalid index'));
  });

  // model set-prompt: opts.prompt truthy → includes prompt (already tested elsewhere, but line 416 check)
  // This verifies the FALSE branch: opts.prompt is empty string → { modelId } without prompt
  it('model set-prompt: empty prompt string uses { modelId } without prompt property (line 416 false)', async () => {
    const router = { ...baseRouter, models: [{ modelId: 'openai/gpt-4', prompt: 'old' }] };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'model', 'set-prompt', 'my-api', 'openai/gpt-4', '--prompt', '']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { models: Array<{ modelId: string; prompt?: string }> };
    expect(body.models[0]).not.toHaveProperty('prompt');
  });

  // model set-prompt: multiple models — only target is updated, others pass through (line 416 false branch = m unchanged)
  it('model set-prompt: non-target models pass through unchanged (line 416 false branch)', async () => {
    const router = {
      ...baseRouter,
      models: [
        { modelId: 'openai/gpt-4', prompt: 'old' },
        { modelId: 'openai/gpt-3.5' },
      ],
    };
    mockApi.mockResolvedValueOnce([router]).mockResolvedValueOnce(undefined);
    await makeCmd().parseAsync(['node', 'router', 'model', 'set-prompt', 'my-api', 'openai/gpt-4', '--prompt', 'new']);
    const putCall = mockApi.mock.calls.find(c => c[0] === 'PUT');
    const body = putCall![2] as { models: Array<{ modelId: string; prompt?: string }> };
    expect(body.models).toHaveLength(2);
    expect(body.models[0]).toEqual({ modelId: 'openai/gpt-4', prompt: 'new' });
    expect(body.models[1]).toEqual({ modelId: 'openai/gpt-3.5' }); // unchanged
  });

  // token edit: router without tokens field → ?? [] for the find (line 540 right side)
  it('token edit: router without tokens field uses ?? [] and exits 1 token not found', async () => {
    // router has no tokens property at all
    const router = { id: 'proj-1', name: 'my-api', models: [], timeoutMs: 5000, autoRouting: true };
    mockApi.mockResolvedValueOnce([router]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', 'token', 'edit', 'my-api', 'tok-1', '--labels', 'x'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('not found'));
  });

  // ROUT-407: ApiError on /api/users must not fail silently (403 now degrades, ROUT-801; other statuses stay errors)
  it.each([['show'], ['member', 'list']])('router %s prints the API error when GET /api/users is 500', async (...sub) => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, members: [{ userId: 'u1', role: 'editor' }] }])
           .mockRejectedValueOnce(new (await import('../api.js')).ApiError(500, 'Internal failure'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'router', ...sub.flat(), 'my-api'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Internal failure'));
  });
});

// ─── router call-config ──────────────────────────────────────────────────────

describe('router call-config', () => {
  const cc = { enabled: true, policies: [{ type: 'tokens', enabled: true }], tiers: { low: { effort: 'low', maxOutputTokens: 512 } } };
  let out: string[];
  let err: string[];
  let exitSpy: ReturnType<typeof vi.spyOn>;
  const run = (...args: string[]) => makeCmd().parseAsync(['node', 'router', 'call-config', ...args]);
  const putBody = () => mockApi.mock.calls.find(c => c[0] === 'PUT')![2] as Record<string, unknown>;

  beforeEach(() => {
    out = [];
    err = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.join(' ')); });
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
  });
  afterEach(() => exitSpy.mockRestore());

  it('show --json prints the router config with source "router"', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: cc }]);
    await run('show', 'my-api', '--json');
    expect(JSON.parse(out.join('\n'))).toEqual({ source: 'router', callConfig: cc });
  });

  it('show --json prints callConfig null when none is set', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    await run('show', 'my-api', '--json');
    expect(JSON.parse(out.join('\n'))).toEqual({ source: 'router', callConfig: null });
  });

  it('show reports the bound routing profile config as the one in force', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, routingProfileId: 'p1', callConfig: { enabled: false, tiers: {} } }]);
    mockApi.mockResolvedValueOnce([{ id: 'p1', kind: 'routing', callConfig: cc }]);
    await run('show', 'my-api', '--json');
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/profiles?kind=routing');
    expect(JSON.parse(out.join('\n'))).toEqual({ source: 'profile', profileId: 'p1', callConfig: cc });
  });

  it('show table prints source, enabled and tier settings', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: cc }]);
    await run('show', 'my-api');
    const text = out.join('\n');
    expect(text).toContain('effort=low');
    expect(text).toContain('max-output-tokens=512');
    expect(text).toContain('2000');
  });

  it('show warns on an incoherent configuration (low tier with effort high)', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: { enabled: true, tiers: { low: { effort: 'high' } } } }]);
    await run('show', 'my-api');
    expect(out.join('\n')).toContain('Tier low asks for effort high');
  });

  it('set prints the same non-blocking warning after saving', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--enable', '--tier', 'low', '--effort', 'high');
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/routers/proj-1', expect.anything());
    expect(out.join('\n')).toContain('Warning:');
  });

  it('set --policies saves the ordered list (llm model ids with ":" and "/", timeout, switched-off entry)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--policies', 'llm=ollama/qwen3:4b@5000,-decision=ts/dec,tokens');
    expect((putBody().callConfig as { policies: unknown }).policies).toEqual([
      { type: 'llm', enabled: true, config: { model: 'ollama/qwen3:4b', timeoutMs: 5000 } },
      { type: 'decision', enabled: false, config: { model: 'ts/dec' } },
      { type: 'tokens', enabled: true },
    ]);
  });

  it('set --policies llm=a>b>c@ms saves the reserves in order', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--policies', 'llm=ollama/qwen3:4b>openai/mini>openai/nano@8000,tokens');
    expect((putBody().callConfig as { policies: unknown }).policies).toEqual([
      { type: 'llm', enabled: true, config: { model: 'ollama/qwen3:4b', fallbackModelIds: ['openai/mini', 'openai/nano'], timeoutMs: 8000 } },
      { type: 'tokens', enabled: true },
    ]);
  });

  it('set --policies default is refused (no default policy any more), none saves an empty list (ROUT-306)', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: cc }]);
    await expect(run('set', 'my-api', '--policies', 'default')).rejects.toThrow();
    expect(err.join('\n')).toContain('no default policy any more');
    expect(mockApi).not.toHaveBeenCalledWith('PUT', expect.anything(), expect.anything());
    mockApi.mockReset();
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: cc }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--policies', 'none');
    expect((putBody().callConfig as { policies: unknown }).policies).toEqual([]);
    expect(out.join('\n')).toContain('no policy is enabled');
  });

  it('set on an enabled config saved without policies sends [] (never the API 400) and warns', async () => {
    const { policies: _p, ...noPolicies } = cc;
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: noPolicies }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--thresholds', '3000,20000');
    expect((putBody().callConfig as { policies: unknown }).policies).toEqual([]);
    expect(out.join('\n')).toContain('--policies tokens');
  });

  it('set --policies rejects an unknown policy without calling the service', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    await expect(run('set', 'my-api', '--policies', 'magic')).rejects.toThrow();
    expect(mockApi).not.toHaveBeenCalledWith('PUT', expect.anything(), expect.anything());
  });

  it('show prints the policies in order, marking the switched-off ones; no policy = "(none on)" with the warning', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: cc }]);
    await run('show', 'my-api');
    expect(out.join('\n')).toMatch(/Policies:\s+tokens/);
    expect(out.join('\n')).not.toContain('(default)');
    out.length = 0;
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: { ...cc, policies: undefined } }]);
    await run('show', 'my-api');
    expect(out.join('\n')).toMatch(/Policies:\s+\(none on\)/);
    expect(out.join('\n')).toContain('no policy is enabled');
    out.length = 0;
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: { ...cc, policies: [{ type: 'llm', enabled: false, config: { model: 'a/b' } }, { type: 'tokens', enabled: true }] } }]);
    await run('show', 'my-api');
    expect(out.join('\n')).toMatch(/llm=a\/b.*\(off\).*>.*tokens/);
  });

  it('preview says which tier a request of N tokens falls in and how it is called', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: { enabled: true, policies: [{ type: 'tokens', enabled: true }], tiers: { low: { effort: 'low' }, medium: { effort: 'medium', maxOutputTokens: 2048 } } } }]);
    await run('preview', 'my-api', '--tokens', '100', '--tools');
    expect(out.join('\n')).toContain('is tier medium');
    expect(out.join('\n')).toContain('max-output-tokens=2048');
  });

  it('set --policy-mode puts llm in values mode and back to tier, show marks it (ROUT-841 v3)', async () => {
    const withLlm = { ...cc, policies: [{ type: 'llm', enabled: true, config: { model: 'a/b' } }, { type: 'tokens', enabled: true }] };
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: withLlm }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--policy-mode', 'llm=values');
    const saved = (putBody().callConfig as { policies: unknown[] }).policies;
    expect(saved[0]).toEqual({ type: 'llm', enabled: true, config: { model: 'a/b', mode: 'values' } });
    mockApi.mockReset();
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: { ...withLlm, policies: saved } }]);
    await run('show', 'my-api');
    expect(out.join('\n')).toMatch(/llm=a\/b \(values\)/);
    mockApi.mockReset();
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: { ...withLlm, policies: saved } }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--policy-mode', 'llm=tier');
    expect((putBody().callConfig as { policies: unknown[] }).policies[0]).toEqual({ type: 'llm', enabled: true, config: { model: 'a/b' } });
  });

  it('set --policy-mode refuses tokens, unknown modes and policies not in the list', async () => {
    for (const bad of ['tokens=values', 'llm=fast', 'decision=values']) {
      mockApi.mockReset();
      mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: cc }]);
      await expect(run('set', 'my-api', '--policy-mode', bad)).rejects.toThrow();
      expect(mockApi).not.toHaveBeenCalledWith('PUT', expect.anything(), expect.anything());
    }
  });

  it('set output thresholds merges them with the input ones; none removes them', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: { ...cc, thresholds: { mediumFromTokens: 100, highFromTokens: 200 } } }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--medium-from-output-tokens', '4000', '--high-from-output-tokens', '16000');
    expect((putBody().callConfig as { thresholds: unknown }).thresholds).toEqual({ mediumFromTokens: 100, highFromTokens: 200, mediumFromOutputTokens: 4000, highFromOutputTokens: 16000 });
    mockApi.mockReset();
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: { ...cc, thresholds: { highFromOutputTokens: 16000 } } }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--high-from-output-tokens', 'none');
    expect(putBody().callConfig).not.toHaveProperty('thresholds');
    mockApi.mockReset();
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: cc }]);
    await expect(run('set', 'my-api', '--high-from-output-tokens', '-5')).rejects.toThrow();
  });

  it('preview --output-tokens uses the output thresholds', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: { ...cc, thresholds: { highFromOutputTokens: 16000 } } }]);
    await run('preview', 'my-api', '--tokens', '100', '--output-tokens', '20000');
    expect(out.join('\n')).toContain('asking for 20000 output tokens is tier high');
  });

  it('preview without a policy on or with the config off: says so, no tier; --json gives reason (ROUT-306)', async () => {
    for (const [callConfig, reason, text] of [
      [{ ...cc, policies: [] }, 'no_policy', 'No policy is enabled: the request is sent unchanged.'],
      [{ ...cc, policies: undefined }, 'no_policy', 'No policy is enabled'],
      [{ ...cc, enabled: false }, 'off', 'OFF'],
    ] as const) {
      out.length = 0;
      mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig }]);
      await run('preview', 'my-api', '--tokens', '100');
      expect(out.join('\n')).toContain(text);
      expect(out.join('\n')).not.toContain('is tier');
      out.length = 0;
      mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig }]);
      await run('preview', 'my-api', '--tokens', '100', '--json');
      expect(JSON.parse(out.join('\n'))).toEqual({ reason, tier: null, applied: null });
    }
    out.length = 0;
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: cc }]);
    await run('preview', 'my-api', '--tokens', '100', '--json');
    expect(JSON.parse(out.join('\n'))).toEqual({ reason: null, tier: 'low', applied: cc.tiers.low });
  });

  it('preview rejects a non numeric --tokens', async () => {
    await expect(run('preview', 'my-api', '--tokens', 'abc')).rejects.toThrow();
  });

  it('set merges one tier setting into the stored config and PUTs it', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: cc }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--tier', 'high', '--effort', 'high', '--verbosity', 'low');
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/routers/proj-1', expect.anything());
    expect(putBody()).toEqual({
      name: 'my-api', models: [],
      callConfig: { enabled: true, policies: cc.policies, tiers: { low: cc.tiers.low, high: { effort: 'high', verbosity: 'low' } } },
    });
  });

  it('set starts from a disabled empty config and honours --enable, --client-values and --thresholds', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--enable', '--tier', 'medium', '--max-output-tokens', '1024', '--client-values', 'effort=override, verbosity=keep', '--thresholds', '3000,20000');
    expect(putBody().callConfig).toEqual({
      enabled: true,
      policies: [],
      tiers: { medium: { maxOutputTokens: 1024 } },
      clientValues: { effort: 'override', verbosity: 'keep' },
      thresholds: { mediumFromTokens: 3000, highFromTokens: 20000 },
      fixedEffortPerTask: true,
    });
  });

  it('set --enable on a router without call settings saves fixed effort on and says so (first enable, ROUT-1253)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--enable');
    expect(putBody().callConfig).toEqual({ enabled: true, policies: [], tiers: {}, fixedEffortPerTask: true });
    const text = out.join('\n');
    expect(text).toContain('Fixed effort per task: on (set on first enable; turn off with --fixed-effort off)');
    expect(text).toContain('No tier sets an effort');
  });

  it('set --enable with --fixed-effort off on a new config saves it off', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--enable', '--fixed-effort', 'off');
    expect(putBody().callConfig).toEqual({ enabled: true, policies: [], tiers: {}, fixedEffortPerTask: false });
    expect(out.join('\n')).toContain('Fixed effort per task: off');
  });

  it('set --enable on an existing config without the field keeps it off (absence is off)', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: { ...cc, enabled: false } }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--enable');
    expect(putBody().callConfig).not.toHaveProperty('fixedEffortPerTask');
    expect(out.join('\n')).not.toContain('Fixed effort per task');
  });

  it('set --fixed-effort on|off changes only the field of the saved config', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: cc }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--fixed-effort', 'on');
    expect(putBody().callConfig).toEqual({ ...cc, fixedEffortPerTask: true });
    expect(out.join('\n')).toContain('Fixed effort per task: on');
    expect(out.join('\n')).not.toContain('No tier sets an effort');
    mockApi.mockClear();
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: { ...cc, fixedEffortPerTask: true } }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--fixed-effort', 'off');
    expect(putBody().callConfig).toEqual({ ...cc, fixedEffortPerTask: false });
  });

  it('set --fixed-effort on a router without call configuration and without --enable/--from-file exits 1, nothing written', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    await expect(run('set', 'my-api', '--fixed-effort', 'on')).rejects.toThrow('exit');
    expect(err.join('\n')).toContain('This router has no call configuration: add --enable or --from-file.');
    expect(mockApi.mock.calls.some(c => c[0] === 'PUT')).toBe(false);
  });

  it('set --fixed-effort on a config that is off saves it and says it does not apply yet', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: { ...cc, enabled: false } }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--fixed-effort', 'on');
    expect(putBody().callConfig).toMatchObject({ enabled: false, fixedEffortPerTask: true });
    expect(out.join('\n')).toContain('Saved; the call configuration is off, so it does not apply yet.');
  });

  it('set --from-file on a router without config: a file that names the field is kept as is, one that does not gets the first-enable value', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'cc-'));
    writeFileSync(join(dir, 'off.json'), JSON.stringify({ enabled: true, tiers: {}, fixedEffortPerTask: false }));
    writeFileSync(join(dir, 'plain.json'), JSON.stringify({ enabled: true, tiers: {} }));
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--from-file', join(dir, 'off.json'));
    expect(putBody().callConfig).toEqual({ enabled: true, policies: [], tiers: {}, fixedEffortPerTask: false });
    mockApi.mockClear();
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--from-file', join(dir, 'plain.json'));
    expect(putBody().callConfig).toMatchObject({ fixedEffortPerTask: true });
  });

  it('set --enable --json on a new config prints only the saved router', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockResolvedValueOnce({ ...baseRouter, callConfig: { enabled: true, policies: [], tiers: {}, fixedEffortPerTask: true } });
    await run('set', 'my-api', '--enable', '--json');
    expect(JSON.parse(out.join('\n')).callConfig.fixedEffortPerTask).toBe(true);
  });

  it('show prints the fixed effort state, off when absent', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: cc }]);
    await run('show', 'my-api');
    expect(out.join('\n')).toMatch(/Fixed effort:\s+off/);
    out = [];
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: { ...cc, fixedEffortPerTask: true } }]);
    await run('show', 'my-api');
    expect(out.join('\n')).toMatch(/Fixed effort:\s+on/);
  });

  it('set --fixed-effort exits 1 on 403 (viewer)', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: cc }]);
    mockApi.mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'Forbidden'));
    await expect(run('set', 'my-api', '--fixed-effort', 'on')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('Forbidden');
  });

  it('set unset removes a setting and drops an empty tier', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: cc }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--tier', 'low', '--effort', 'unset', '--max-output-tokens', 'unset', '--disable');
    expect(putBody().callConfig).toEqual({ enabled: false, policies: cc.policies, tiers: {} });
  });

  it('set --from-file replaces the whole config', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const file = join(mkdtempSync(join(tmpdir(), 'cc-')), 'cc.json');
    writeFileSync(file, JSON.stringify({ enabled: true, tiers: { high: { effort: 'high' } } }));
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: cc }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--from-file', file);
    expect(putBody().callConfig).toEqual({ enabled: true, policies: [], tiers: { high: { effort: 'high' } } });
  });

  it('set warns on stderr when a routing profile is bound, still saves', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, routingProfileId: 'p1' }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--enable');
    expect(err.join('\n')).toContain('routing profile "p1"');
    expect(mockApi).toHaveBeenCalledWith('PUT', expect.any(String), expect.anything());
  });

  it('set --json prints the saved router as parseable JSON', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockResolvedValueOnce({ ...baseRouter, callConfig: cc });
    await run('set', 'my-api', '--enable', '--json');
    expect(JSON.parse(out.join('\n'))).toEqual({ ...baseRouter, callConfig: cc });
  });

  it.each([
    [['--tier', 'high'], '--tier needs'],
    [['--effort', 'low'], 'need --tier'],
    [['--tier', 'ultra', '--effort', 'low'], '--tier must be one of'],
    [['--tier', 'low', '--effort', 'max'], '--effort must be one of'],
    [['--tier', 'low', '--max-output-tokens', '8'], '--max-output-tokens must be'],
    [['--tier', 'low', '--max-output-tokens', 'abc'], '--max-output-tokens must be'],
    [['--client-values', 'effort=maybe'], '--client-values entries'],
    [['--client-values', 'temperature=keep'], '--client-values entries'],
    [['--thresholds', '5000,1000'], '--thresholds must be'],
    [['--thresholds', '5000'], '--thresholds must be'],
    [['--enable', '--disable'], 'mutually exclusive'],
    [['--fixed-effort', 'maybe'], '--fixed-effort must be on or off'],
    [[], 'nothing to set'],
  ])('set %j exits 1 with a message on stderr, without calling the API write', async (args, msg) => {
    mockApi.mockResolvedValue([baseRouter]);
    await expect(run('set', 'my-api', ...args)).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain(msg);
    expect(mockApi.mock.calls.some(c => c[0] === 'PUT')).toBe(false);
  });

  it('set exits 1 on an unreadable --from-file', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    await expect(run('set', 'my-api', '--from-file', '/nonexistent/cc.json')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('ENOENT');
  });

  it('set exits 1 and prints the service message on 400', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockRejectedValueOnce(new (await import('../api.js')).ApiError(400, 'Invalid callConfig: thresholds: bad'));
    await expect(run('set', 'my-api', '--enable')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('Invalid callConfig');
  });

  it('set exits 1 on 403', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'Forbidden'));
    await expect(run('set', 'my-api', '--enable')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('Forbidden');
    expect(out).toEqual([]);
  });

  it('clear PUTs callConfig null', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: cc }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('clear', 'my-api');
    expect(putBody()).toEqual({ name: 'my-api', models: [], callConfig: null });
    expect(out.join('\n')).toContain('cleared');
  });

  it('clear --json prints the saved router', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, callConfig: cc }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('clear', 'my-api', '--json');
    expect(JSON.parse(out.join('\n'))).toEqual(baseRouter);
  });

  it('clear exits 1 on 403', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'Forbidden'));
    await expect(run('clear', 'my-api')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('exits 1 when the router is not found', async () => {
    mockApi.mockResolvedValueOnce([]);
    await expect(run('show', 'nope')).rejects.toThrow('exit');
    expect(err.join('\n')).toContain('not found');
  });
});

// ─── passthrough exceptions ──────────────────────────────────────────────────

describe('router passthrough exception', () => {
  const ptRouter = {
    ...baseRouter,
    name: 'pt',
    kind: 'passthrough' as const,
    models: [{ modelId: '__passthrough__' }, { modelId: 'openai/x' }],
  };
  const rules = [{ id: 'exc_aaa1', match: 'gpt-4o', targetModelId: 'openai/x' }];

  function capture() {
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    return out;
  }
  // Tests that fail before the first API call leave their queued responses behind.
  afterEach(() => { mockApi.mockReset(); });
  const run = (...args: string[]) => makeCmd().parseAsync(['node', 'router', 'passthrough', 'exception', ...args]);
  const exitThrows = () => vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);

  it('list prints a # | Match | Target table', async () => {
    const out = capture();
    mockApi.mockResolvedValueOnce([{ ...ptRouter, exceptions: rules }]);
    await run('list', 'pt');
    const text = out.join('\n');
    expect(text).toContain('Match');
    expect(text).toContain('gpt-4o');
    expect(text).toContain('openai/x');
  });

  it('list prints the empty state', async () => {
    const out = capture();
    mockApi.mockResolvedValueOnce([ptRouter]);
    await run('list', 'pt');
    expect(out.join('\n')).toContain("No exceptions: every request follows the router's model list.");
  });

  it('list --json prints the array, [] when empty', async () => {
    const out = capture();
    mockApi.mockResolvedValueOnce([{ ...ptRouter, exceptions: rules }]).mockResolvedValueOnce([ptRouter]);
    await run('list', 'pt', '--json');
    await run('list', 'pt', '--json');
    expect(JSON.parse(out[0]!)).toEqual(rules);
    expect(JSON.parse(out[1]!)).toEqual([]);
  });

  it('add appends the rule with PUT { name, models, exceptions }; --json prints the saved array', async () => {
    const out = capture();
    const sent = [...rules, { match: 'claude-*', targetModelId: 'openai/x' }];
    const saved = [...rules, { id: 'exc_bbb2', match: 'claude-*', targetModelId: 'openai/x' }];
    mockApi.mockResolvedValueOnce([{ ...ptRouter, exceptions: rules }]).mockResolvedValueOnce({ ...ptRouter, exceptions: saved });
    await run('add', 'pt', '--match', 'claude-*', '--target', 'openai/x', '--json');
    const put = mockApi.mock.calls.find(c => c[0] === 'PUT')!;
    expect(put[1]).toBe('/api/routers/proj-1');
    expect(put[2]).toEqual({ name: 'pt', models: ptRouter.models, exceptions: sent });
    expect(JSON.parse(out.join('\n'))).toEqual(saved);
  });

  it('add --position puts the new rule first and prints its id', async () => {
    const out = capture();
    const saved = [{ id: 'exc_new', match: 'a', targetModelId: 'openai/x' }, ...rules];
    mockApi.mockResolvedValueOnce([{ ...ptRouter, exceptions: rules }]).mockResolvedValueOnce({ ...ptRouter, exceptions: saved });
    await run('add', 'pt', '--match', 'a', '--target', 'openai/x', '--position', '1');
    const put = mockApi.mock.calls.find(c => c[0] === 'PUT')!;
    expect((put[2] as { exceptions: { match: string }[] }).exceptions.map(e => e.match)).toEqual(['a', 'gpt-4o']);
    expect(out.join('\n')).toContain('exc_new');
  });

  it('add exits 1 for an out-of-range --position', async () => {
    capture();
    exitThrows();
    mockApi.mockResolvedValueOnce([{ ...ptRouter, exceptions: rules }]);
    await expect(run('add', 'pt', '--match', 'a', '--target', 'openai/x', '--position', '5')).rejects.toThrow('exit');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Invalid --position'));
    expect(mockApi.mock.calls.some(c => c[0] === 'PUT')).toBe(false);
  });

  it('add exits 1 on a router that is not passthrough, without calling PUT', async () => {
    capture();
    exitThrows();
    mockApi.mockResolvedValueOnce([{ ...baseRouter, models: [{ modelId: 'openai/x' }] }]);
    await expect(run('add', 'my-api', '--match', 'a', '--target', 'openai/x')).rejects.toThrow('exit');
    expect(process.exit).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('only supported on passthrough routers'));
    expect(mockApi.mock.calls.some(c => c[0] === 'PUT')).toBe(false);
  });

  it.each(['foreign/model', '__passthrough__'])('add exits 1 for target "%s" that is not a real model of the router', async (target) => {
    capture();
    exitThrows();
    mockApi.mockResolvedValueOnce([ptRouter]);
    await expect(run('add', 'pt', '--match', 'a', '--target', target)).rejects.toThrow('exit');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('is not a model of router'));
    expect(mockApi.mock.calls.some(c => c[0] === 'PUT')).toBe(false);
  });

  it('add surfaces a server error (viewer 403) on stderr with exit 1', async () => {
    capture();
    exitThrows();
    mockApi.mockResolvedValueOnce([ptRouter]).mockRejectedValueOnce(new Error('Forbidden'));
    await expect(run('add', 'pt', '--match', 'a', '--target', 'openai/x')).rejects.toThrow('exit');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Forbidden'));
    expect(process.exit).toHaveBeenCalledWith(1);
  });

  const two = [...rules, { id: 'exc_bbb2', match: 'b', targetModelId: 'openai/x' }];

  it('remove drops the rule by id (or unique prefix) and PUTs the rest', async () => {
    capture();
    mockApi.mockResolvedValueOnce([{ ...ptRouter, exceptions: two }]).mockResolvedValueOnce({ ...ptRouter, exceptions: [two[1]] });
    await run('remove', 'pt', 'exc_aaa');
    const put = mockApi.mock.calls.find(c => c[0] === 'PUT')!;
    expect((put[2] as { exceptions: unknown[] }).exceptions).toEqual([two[1]]);
  });

  it('remove --json prints [] when the last rule goes', async () => {
    const out = capture();
    mockApi.mockResolvedValueOnce([{ ...ptRouter, exceptions: rules }]).mockResolvedValueOnce(ptRouter);
    await run('remove', 'pt', 'exc_aaa1', '--json');
    expect(JSON.parse(out.join('\n'))).toEqual([]);
  });

  it.each(['exc_zzz', '0', ''])('remove exits 1 for unknown id "%s"', async (id) => {
    capture();
    exitThrows();
    mockApi.mockResolvedValueOnce([{ ...ptRouter, exceptions: rules }]);
    await expect(run('remove', 'pt', id)).rejects.toThrow('exit');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('No exception with id'));
    expect(mockApi.mock.calls.some(c => c[0] === 'PUT')).toBe(false);
  });

  it('--json: an error is a parseable { error, code } object on stdout, exit 1, no PUT', async () => {
    const out = capture();
    exitThrows();
    mockApi.mockResolvedValueOnce([{ ...ptRouter, exceptions: rules }]);
    await expect(run('remove', 'pt', 'exc_nope', '--json')).rejects.toThrow('exit');
    expect(JSON.parse(out.join('\n'))).toEqual({ error: expect.stringContaining('No exception with id "exc_nope"'), code: 'exception_not_found' });
    expect(console.error).not.toHaveBeenCalled();
    expect(mockApi.mock.calls.some(c => c[0] === 'PUT')).toBe(false);
  });

  it('--json: a service error keeps its machine code', async () => {
    const out = capture();
    exitThrows();
    mockApi.mockResolvedValueOnce([{ ...ptRouter, exceptions: rules }]).mockRejectedValueOnce(new (await import('../api.js')).ApiError(422, 'Duplicate match', 'exception_duplicate_match'));
    await expect(run('add', 'pt', '--match', 'x', '--target', 'openai/x', '--json')).rejects.toThrow('exit');
    expect(JSON.parse(out.join('\n'))).toEqual({ error: 'Duplicate match', code: 'exception_duplicate_match' });
  });

  it('remove exits 1 for an ambiguous prefix', async () => {
    capture();
    exitThrows();
    mockApi.mockResolvedValueOnce([{ ...ptRouter, exceptions: [rules[0], { ...two[1], id: 'exc_aaa9' }] }]);
    await expect(run('remove', 'pt', 'exc_aaa')).rejects.toThrow('exit');
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('matches 2 exceptions'));
  });

  it('move --to reorders by id and PUTs the new order', async () => {
    capture();
    mockApi.mockResolvedValueOnce([{ ...ptRouter, exceptions: two }]).mockResolvedValueOnce({ ...ptRouter, exceptions: [two[1], two[0]] });
    await run('move', 'pt', 'exc_bbb2', '--to', '1');
    const put = mockApi.mock.calls.find(c => c[0] === 'PUT')!;
    expect((put[2] as { exceptions: { id: string }[] }).exceptions.map(e => e.id)).toEqual(['exc_bbb2', 'exc_aaa1']);
  });

  it('move --before places the rule right before another', async () => {
    capture();
    const three = [...two, { id: 'exc_ccc3', match: 'c', targetModelId: 'openai/x' }];
    mockApi.mockResolvedValueOnce([{ ...ptRouter, exceptions: three }]).mockResolvedValueOnce({ ...ptRouter, exceptions: three });
    await run('move', 'pt', 'exc_ccc3', '--before', 'exc_bbb2');
    const put = mockApi.mock.calls.find(c => c[0] === 'PUT')!;
    expect((put[2] as { exceptions: { id: string }[] }).exceptions.map(e => e.id)).toEqual(['exc_aaa1', 'exc_ccc3', 'exc_bbb2']);
  });

  it.each([[[]], [['--to', '1', '--before', 'exc_aaa1']], [['--to', '9']]])('move exits 1 for bad options %j', async (opts) => {
    capture();
    exitThrows();
    mockApi.mockResolvedValueOnce([{ ...ptRouter, exceptions: two }]);
    await expect(run('move', 'pt', 'exc_bbb2', ...opts)).rejects.toThrow('exit');
    expect(mockApi.mock.calls.some(c => c[0] === 'PUT')).toBe(false);
  });
});

// ─── router compactor ────────────────────────────────────────────────────────

describe('router compactor', () => {
  const comp = {
    enabled: true, mode: 'if-needed',
    targetPercent: 70,
    policies: [{ id: 'clear-tool-results', enabled: true, keep: 5 }, { id: 'condense', enabled: false }],
  };
  let out: string[];
  let err: string[];
  let exitSpy: ReturnType<typeof vi.spyOn>;
  const run = (...args: string[]) => makeCmd().parseAsync(['node', 'router', 'compactor', ...args]);
  const putBody = () => mockApi.mock.calls.find(c => c[0] === 'PUT')![2] as Record<string, unknown>;

  beforeEach(() => {
    out = [];
    err = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.join(' ')); });
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
  });
  afterEach(() => exitSpy.mockRestore());

  it('show --json prints the stored compactor', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, compactor: comp }]);
    await run('show', 'my-api', '--json');
    expect(JSON.parse(out.join('\n'))).toEqual({ compactor: comp });
  });

  it('show --json prints compactor null when none is set', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    await run('show', 'my-api', '--json');
    expect(JSON.parse(out.join('\n'))).toEqual({ compactor: null });
  });

  it('show without a compactor prints the default line', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    await run('show', 'my-api');
    expect(out.join('\n')).toContain('Compactor not configured (mode never, context check on)');
  });

  it.each([
    [{ mode: 'always' }, true, 'compacts only over 90% of the context window'],
    [{ mode: 'over-threshold', targetPercent: 95 }, true, 'compacts only over 95% of the context window'],
    [{ mode: 'if-needed' }, true, 'mode if-needed already waits for the context limit'],
    [{ mode: 'always' }, undefined, 'rewrites allowed: a compaction drops the cached prefix'],
  ])('show says what a compaction does to the prompt cache (%o, inhibited %s)', async (over, inhibitCacheRewrites, line) => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, compactor: { ...comp, ...over }, ...(inhibitCacheRewrites ? { inhibitCacheRewrites } : {}) }]);
    await run('show', 'my-api');
    expect(out.join('\n')).toContain(line);
  });

  it('show says nothing about the prompt cache while the mode is never', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, compactor: { ...comp, mode: 'never' }, inhibitCacheRewrites: true }]);
    await run('show', 'my-api');
    expect(out.join('\n')).not.toContain('Prompt cache');
  });

  it('show prints mode, target and the ordered policies', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, compactor: comp }]);
    await run('show', 'my-api');
    const text = out.join('\n');
    expect(text).toContain('if-needed');
    expect(text).toContain('70%');
    expect(text).not.toContain('Classes');
    expect(text).toContain('(recoverable)');
    expect(text.indexOf('clear-tool-results')).toBeLessThan(text.indexOf('condense'));
    expect(text).toContain('keep=5');
  });

  it('show prints the summary reserves in order', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, compactor: { ...comp, summaryModelId: 'm1', summaryFallbackModelIds: ['m2', 'm3'] } }]);
    await run('show', 'my-api');
    const text = out.join('\n');
    expect(text).toContain('Summary reserves:');
    expect(text).toContain('m2, m3');
  });

  it('set starts from mode never and no policies, then applies the options', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--mode', 'always', '--target', '60', '--context-check', 'off', '--summary-model', 'openai/gpt-4o-mini', '--enable', 'condense', '--enable', 'truncate-oldest');
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/routers/proj-1', expect.anything());
    expect(putBody()).toEqual({
      name: 'my-api', models: [],
      compactor: {
        enabled: false, mode: 'always', targetPercent: 60, contextCheck: false,
        summaryModelId: 'openai/gpt-4o-mini',
        policies: [{ id: 'condense', enabled: true }, { id: 'truncate-oldest', enabled: true }],
      },
    });
  });

  it('set merges onto the stored config: enable existing, disable adds, keep sets', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, compactor: comp }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--enable', 'condense', '--disable', 'truncate-oldest', '--keep', 'condense=2');
    expect(putBody().compactor).toEqual({
      enabled: true, mode: 'if-needed', targetPercent: 70,
      policies: [{ id: 'clear-tool-results', enabled: true, keep: 5 }, { id: 'condense', enabled: true, keep: 2 }, { id: 'truncate-oldest', enabled: false }],
    });
  });

  it('set --order puts the listed ids first and keeps the rest in relative order', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, compactor: { enabled: true, mode: 'if-needed', policies: [{ id: 'clear-tool-results', enabled: true }, { id: 'condense', enabled: true }, { id: 'truncate-oldest', enabled: true }] } }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--order', 'truncate-oldest,condense');
    expect((putBody().compactor as { policies: { id: string }[] }).policies.map(p => p.id)).toEqual(['truncate-oldest', 'condense', 'clear-tool-results']);
  });

  it('set --order can use a policy added by --enable in the same call', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, compactor: comp }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--enable', 'truncate-oldest', '--order', 'truncate-oldest');
    expect((putBody().compactor as { policies: { id: string }[] }).policies.map(p => p.id)).toEqual(['truncate-oldest', 'clear-tool-results', 'condense']);
  });

  it('set --json prints the stored compactor returned by the PUT', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockResolvedValueOnce({ ...baseRouter, compactor: comp });
    await run('set', 'my-api', '--mode', 'if-needed', '--json');
    expect(JSON.parse(out.join('\n'))).toEqual({ compactor: comp });
  });

  it('set accepts --summary-model without llm-summary enabled (the API decides)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--summary-model', 'm1');
    expect((putBody().compactor as { summaryModelId: string }).summaryModelId).toBe('m1');
  });

  it('set --summary-fallback stores the ordered reserve list', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--summary-model', 'm1', '--summary-fallback', 'm2,m3');
    expect((putBody().compactor as { summaryFallbackModelIds: string[] }).summaryFallbackModelIds).toEqual(['m2', 'm3']);
  });

  it('set --summary-fallback with an empty string clears the reserves', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, compactor: { ...comp, summaryFallbackModelIds: ['m2'] } }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--summary-fallback', '');
    expect((putBody().compactor as { summaryFallbackModelIds: string[] }).summaryFallbackModelIds).toEqual([]);
  });

  it('set --summary-fallback repeating the summary model exits 1 without writing', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, compactor: { ...comp, summaryModelId: 'm1' } }]);
    await expect(run('set', 'my-api', '--summary-fallback', 'm2,m1')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('repeats the summary model');
    expect(mockApi.mock.calls.some(c => c[0] === 'PUT')).toBe(false);
    expect(out).toEqual([]);
  });

  it.each([
    [['--mode', 'sometimes'], '--mode must be one of: never, if-needed, over-threshold, always'],
    [['--target', '5'], '--target must be an integer from 10 to 100'],
    [['--target', '101'], '--target must be an integer from 10 to 100'],
    [['--target', 'abc'], '--target must be an integer from 10 to 100'],
    [['--context-check', 'maybe'], '--context-check must be on or off'],
    [['--enable', 'shrink'], 'clear-tool-results, condense, llm-summary, truncate-oldest'],
    [['--disable', 'shrink'], 'clear-tool-results, condense, llm-summary, truncate-oldest'],
    [['--order', 'condense,shrink'], 'clear-tool-results, condense, llm-summary, truncate-oldest'],
    [['--order', 'condense,condense'], 'twice'],
    [['--summary-fallback', 'm1,m1'], 'lists a model twice'],
    [['--order', 'llm-summary'], 'not in the list'],
    [['--keep', 'condense'], '--keep entries must look like'],
    [['--keep', 'condense=-1'], '--keep entries must look like'],
    [['--keep', 'condense=x'], '--keep entries must look like'],
    [['--keep', 'llm-summary=2'], 'not in the list'],
    [[], 'nothing to set'],
  ])('set %j exits 1 with a message on stderr, without writing', async (args, msg) => {
    mockApi.mockResolvedValue([{ ...baseRouter, compactor: comp }]);
    await expect(run('set', 'my-api', ...args)).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain(msg);
    expect(mockApi.mock.calls.some(c => c[0] === 'PUT')).toBe(false);
    expect(out).toEqual([]);
  });

  it('set exits 1 and prints the service message on 400', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockRejectedValueOnce(new (await import('../api.js')).ApiError(400, 'Invalid compactor config: summaryModelId "x" is not a known model'));
    await expect(run('set', 'my-api', '--summary-model', 'x', '--enable', 'llm-summary')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('not a known model');
  });

  it('set exits 1 on 403 with the API message on stderr and nothing on stdout', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'Forbidden: Required permission: optimizers:manage'));
    await expect(run('set', 'my-api', '--mode', 'always')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('optimizers:manage');
    expect(out).toEqual([]);
  });

  it('enable PUTs the saved block with enabled true, only the flag changed', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, compactor: { ...comp, enabled: false } }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('enable', 'my-api');
    expect(putBody()).toEqual({ name: 'my-api', models: [], compactor: { ...comp, enabled: true } });
    expect(out.join('\n')).toContain('Compactor enabled for "my-api"');
  });

  it('disable PUTs the saved block with enabled false, configuration kept', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, compactor: comp }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('disable', 'my-api');
    expect(putBody()).toEqual({ name: 'my-api', models: [], compactor: { ...comp, enabled: false } });
    expect(out.join('\n')).toContain('Compactor disabled for "my-api"');
  });

  it('enable on a router without a compactor exits 1 and sends nothing', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    await expect(run('enable', 'my-api')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('run "routerly router compactor set my-api" first');
    expect(mockApi.mock.calls.some(c => c[0] === 'PUT')).toBe(false);
  });

  it('enable warns when nothing would be compacted (mode never)', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, compactor: { ...comp, enabled: false, mode: 'never' } }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('enable', 'my-api');
    expect(out.join('\n')).toContain('nothing is compacted yet');
  });

  it('disable --json prints the stored compactor with enabled false', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, compactor: comp }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter, compactor: { ...comp, enabled: false } });
    await run('disable', 'my-api', '--json');
    expect(JSON.parse(out.join('\n'))).toMatchObject({ compactor: { enabled: false } });
  });

  it('show prints the state first', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, compactor: { ...comp, enabled: false } }]);
    await run('show', 'my-api');
    expect(out.join('\n')).toMatch(/State:\s+off/);
  });

  it('set on a router without a compactor saves it off and says how to turn it on', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--mode', 'always');
    expect(putBody()).toMatchObject({ compactor: { enabled: false, mode: 'always' } });
    expect(out.join('\n')).toContain('routerly router compactor enable my-api');
  });

  it('set keeps the stored on/off state', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, compactor: { ...comp, enabled: false } }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--mode', 'always');
    expect(putBody()).toMatchObject({ compactor: { enabled: false, mode: 'always' } });
  });

  it('clear PUTs compactor null', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, compactor: comp }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('clear', 'my-api');
    expect(putBody()).toEqual({ name: 'my-api', models: [], compactor: null });
    expect(out.join('\n')).toContain('cleared');
  });

  it('clear --json prints compactor null', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, compactor: comp }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('clear', 'my-api', '--json');
    expect(JSON.parse(out.join('\n'))).toEqual({ compactor: null });
  });

  it('clear exits 1 on 403', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockRejectedValueOnce(new (await import('../api.js')).ApiError(403, 'Forbidden'));
    await expect(run('clear', 'my-api')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('Forbidden');
  });

  it('exits 1 for an unknown router', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    await expect(run('show', 'nope')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('nope');
  });
});

// ─── pii add --mode reversible (ROUT-565) ────────────────────────────────────
describe('pii add --mode', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('--mode reversible stores mode, skips the target and buffer prompts', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, pii: { policies: [] } }]).mockResolvedValueOnce(undefined);
    const prompt = vi.fn().mockResolvedValueOnce({ entities: 'EMAIL', customPatterns: '' });
    vi.doMock('inquirer', () => ({ default: { prompt } }));
    await makeCmd().parseAsync(['node', 'router', 'pii', 'add', 'my-api', '--mode', 'reversible']);
    const patch = mockApi.mock.calls.find((c) => c[0] === 'PATCH');
    const policy = (patch![2] as { pii: { policies: Array<{ mode?: string; target?: string }> } }).pii.policies[0]!;
    expect(policy).toMatchObject({ mode: 'reversible', target: 'request' });
    // No target question: reversible always masks the request and restores the answer.
    expect((prompt.mock.calls[0]![0] as Array<{ name: string }>).map((q) => q.name)).toEqual(['entities', 'customPatterns']);
    vi.doUnmock('inquirer');
  });

  it('rejects an unknown --mode without calling the API', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    await expect(makeCmd().parseAsync(['node', 'router', 'pii', 'add', 'my-api', '--mode', 'nope'])).rejects.toThrow('exit');
    expect(mockApi.mock.calls.find((c) => c[0] === 'PATCH')).toBeUndefined();
    exit.mockRestore();
  });
});

// ─── router rewrite (ROUT-562) ───────────────────────────────────────────────

describe('router rewrite', () => {
  const rw = { enabled: true, modelId: 'ollama/llama3', intensity: 'light', maxExtraCostUsd: 0.01 };
  let out: string[];
  let exitSpy: ReturnType<typeof vi.spyOn>;
  const run = (...args: string[]) => makeCmd().parseAsync(['node', 'router', 'rewrite', ...args]);
  const putBody = () => mockApi.mock.calls.find(c => c[0] === 'PUT')![2] as Record<string, unknown>;

  beforeEach(() => {
    out = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
  });
  afterEach(() => exitSpy.mockRestore());

  it('show --json prints the stored rewrite, or null', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, rewrite: rw }]);
    await run('show', 'my-api', '--json');
    expect(JSON.parse(out.join('\n'))).toEqual({ rewrite: rw });
    out.length = 0;
    mockApi.mockResolvedValueOnce([baseRouter]);
    await run('show', 'my-api', '--json');
    expect(JSON.parse(out.join('\n'))).toEqual({ rewrite: null });
  });

  it('show prints the effective values, defaults included, and the off state when absent', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, rewrite: rw }]);
    await run('show', 'my-api');
    const text = out.join('\n');
    expect(text).toContain('ollama/llama3');
    expect(text).toContain('30000 ms');
    expect(text).toContain('$0.01 per rewrite');
    out.length = 0;
    mockApi.mockResolvedValueOnce([baseRouter]);
    await run('show', 'my-api');
    expect(out.join('\n')).toContain('Rewrite not configured');
  });

  it('set starts from disabled and applies the options', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--enable', '--model', 'ollama/llama3', '--intensity', 'strong', '--timeout', '20000', '--max-cost', '0.02', '--stream-max-chars', '5000');
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/routers/proj-1', expect.anything());
    expect(putBody()).toEqual({
      name: 'my-api', models: [],
      rewrite: { enabled: true, modelId: 'ollama/llama3', intensity: 'strong', timeoutMs: 20000, maxExtraCostUsd: 0.02, streamBufferMaxChars: 5000 },
    });
  });

  it('set merges onto the stored config and --disable keeps the rest', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, rewrite: rw }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--disable');
    expect(putBody().rewrite).toEqual({ ...rw, enabled: false });
  });

  it('set refuses enabling without a model, bad numbers and a bad intensity before any request', async () => {
    for (const args of [['--enable'], ['--intensity', 'extreme'], ['--timeout', '0'], ['--max-cost', 'abc'], ['--enable', '--disable']]) {
      mockApi.mockReset();
      mockApi.mockResolvedValueOnce([baseRouter]);
      await expect(run('set', 'my-api', ...args)).rejects.toThrow('exit');
      expect(mockApi.mock.calls.some(c => c[0] === 'PUT')).toBe(false);
    }
  });

  it('set --fallback-models stores the ordered reserves, shows them, and refuses duplicates or the main model', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, rewrite: rw }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--fallback-models', 'openai/gpt-4o, local/b');
    expect(putBody().rewrite).toEqual({ ...rw, fallbackModelIds: ['openai/gpt-4o', 'local/b'] });
    mockApi.mockReset();
    mockApi.mockResolvedValueOnce([{ ...baseRouter, rewrite: { ...rw, fallbackModelIds: ['openai/gpt-4o', 'local/b'] } }]);
    await run('show', 'my-api');
    expect(out.join('\n')).toContain('openai/gpt-4o > local/b');
    for (const v of ['a,a', 'ollama/llama3']) {
      mockApi.mockReset();
      mockApi.mockResolvedValueOnce([{ ...baseRouter, rewrite: rw }]);
      await expect(run('set', 'my-api', '--fallback-models', v)).rejects.toThrow('exit');
      expect(mockApi.mock.calls.some(c => c[0] === 'PUT')).toBe(false);
    }
    mockApi.mockReset();
    mockApi.mockResolvedValueOnce([{ ...baseRouter, rewrite: { ...rw, fallbackModelIds: ['x'] } }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('set', 'my-api', '--fallback-models', '');
    expect(putBody().rewrite).toEqual(rw);
  });

  it('set with no options fails', async () => {
    await expect(run('set', 'my-api')).rejects.toThrow('exit');
  });

  it('clear sends rewrite null', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, rewrite: rw }]);
    mockApi.mockResolvedValueOnce({ ...baseRouter });
    await run('clear', 'my-api');
    expect(putBody()).toEqual({ name: 'my-api', models: [], rewrite: null });
  });
});

describe('router writes do not send the policies they do not change (ROUT-1270)', () => {
  // A router saved before inertia required a mode: sending its list back would be refused on an untouched policy.
  const legacy = { ...baseRouter, models: [{ modelId: 'openai/a' }, { modelId: 'openai/b' }], policies: [{ type: 'inertia' as const, enabled: true, config: { ttlMinutes: 10 } }] };
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it.each([
    [['add', 'my-api', 'openai/c']],
    [['remove', 'my-api', 'openai/a']],
    [['set-prompt', 'my-api', 'openai/a', '--prompt', 'fast']],
    [['reorder', 'my-api', 'openai/b,openai/a']],
    [['edit', 'my-api', '--name', 'Renamed']],
    [['edit', 'my-api', '--timeout', '30000']],
    [['routing', 'update', 'my-api', '--auto-routing']],
    [['routing', 'update', 'my-api', '--ranking-algorithm', 'default']],
  ])('%j: the PUT body has no policies', async (args) => {
    mockApi.mockReset();
    mockApi.mockImplementation(async (method: string, url: string) => (method === 'PUT' ? {} : url === '/api/models' ? [] : [legacy]));
    await makeCmd().parseAsync(['node', 'router', ...(args[0] === 'edit' || args[0] === 'routing' ? [] : ['model']), ...args]);
    const put = mockApi.mock.calls.find(c => c[0] === 'PUT')!;
    expect(put[2]).not.toHaveProperty('policies');
    expect(put[2]).toHaveProperty('models');
    mockApi.mockReset();
  });

  it('routing update that changes the llm policy sends the list it changed', async () => {
    const withLlm = { ...legacy, policies: [...legacy.policies, { type: 'llm' as const, enabled: true, config: {} }] };
    mockApi.mockReset();
    mockApi.mockImplementation(async (method: string) => (method === 'PUT' ? {} : [withLlm]));
    await makeCmd().parseAsync(['node', 'router', 'routing', 'update', 'my-api', '--routing-model', 'openai/a']);
    const put = mockApi.mock.calls.find(c => c[0] === 'PUT')!;
    expect((put[2] as { policies: unknown[] }).policies[1]).toEqual({ type: 'llm', enabled: true, config: { routingModelId: 'openai/a' } });
    mockApi.mockReset();
  });
});

// ─── router clone (ROUT-1343) ────────────────────────────────────────────────

describe('router clone', () => {
  let exit: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('posts to the clone route with an explicit issueToken and prints the token once', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce({ ...baseRouter, id: 'p2', name: 'copy', kind: 'orchestrator', token: 'sk-rt-new' });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'clone', 'my-api', '--name', 'copy']);
    expect(mockApi).toHaveBeenLastCalledWith('POST', '/api/routers/proj-1/clone', { issueToken: true, name: 'copy' });
    const out = lines.join('\n');
    expect(out).toContain('p2');
    expect(out).toContain('orchestrator');
    expect(out).toContain('sk-rt-new');
  });

  it('omits the name by default and prints JSON with --json', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce({ ...baseRouter, id: 'p2', token: 'sk-rt-new' });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'clone', 'proj-1', '--json']);
    expect(mockApi).toHaveBeenLastCalledWith('POST', '/api/routers/proj-1/clone', { issueToken: true });
    expect(JSON.parse(lines.join('\n'))).toMatchObject({ id: 'p2', token: 'sk-rt-new' });
  });

  it('says no token when the route issues none (passthrough)', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce({ ...baseRouter, id: 'p2', kind: 'passthrough' });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'router', 'clone', 'my-api']);
    expect(lines.join('\n')).toContain('No token issued');
  });

  it.each([[403, 'Required permission: router:write'], [409, 'Router name "x" already in use']])('shows the %i message and exits 1', async (status, msg) => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new ApiError(status, msg));
    const err: string[] = [];
    vi.mocked(console.error).mockImplementation((...a) => { err.push(a.join(' ')); });
    await expect(makeCmd().parseAsync(['node', 'router', 'clone', 'my-api'])).rejects.toThrow('exit');
    expect(err.join('\n')).toContain(msg);
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe('token --user (ROUT-1365)', () => {
  const withToken = (extra: object = {}) => ({ ...baseRouter, tokens: [{ id: 't1', tokenSnippet: 'abc', createdAt: '2024-01-01', revision: 'rev1', ...extra }] });
  const run = (...args: string[]) => makeCmd().parseAsync(['node', 'router', 'token', ...args]);
  const sent = (method: string) => mockApi.mock.calls.find(c => c[0] === method)?.[2];
  let lines: string[];

  beforeEach(() => {
    lines = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { lines.push(a.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...a) => { lines.push(a.join(' ')); });
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    mockApi.mockReset();
    mockApi.mockImplementation(async (method: string, path: string) => {
      if (path === '/api/users') return [{ id: 'u-1', email: 'ann@x.io' }];
      if (method === 'GET') return [withToken({ userId: 'u-1' })];
      return { token: 'sk-rt-abc', tokenInfo: { id: 't2', tokenSnippet: 'abc' } };
    });
  });

  it('create assigns the user by email or id', async () => {
    await run('create', 'my-api', '--user', 'ann@x.io');
    expect(sent('POST')).toEqual({ userId: 'u-1' });
    mockApi.mockClear();
    await run('create', 'my-api', '--user', 'u-9');
    expect(sent('POST')).toEqual({ userId: 'u-9' });
  });
  it('edit sends only the user and the revision, null with --clear-user', async () => {
    await run('edit', 'my-api', 't1', '--user', 'ann@x.io');
    expect(sent('PUT')).toEqual({ userId: 'u-1', revision: 'rev1' });
    mockApi.mockClear();
    await run('edit', 'my-api', 't1', '--clear-user');
    expect(sent('PUT')).toEqual({ userId: null, revision: 'rev1' });
  });
  it('edit rejects --user with --clear-user', async () => {
    await expect(run('edit', 'my-api', 't1', '--user', 'u', '--clear-user')).rejects.toThrow('exit');
    expect(sent('PUT')).toBeUndefined();
  });
  it('shows the 403 message of the contract', async () => {
    mockApi.mockImplementation(async (method: string) => {
      if (method === 'GET') return [withToken()];
      throw new ApiError(403, 'Required permission: token:write');
    });
    await expect(run('edit', 'my-api', 't1', '--user', 'u-1')).rejects.toThrow('exit');
    expect(lines.join('\n')).toContain('Error: Required permission: token:write');
  });
  it('list shows the assigned user', async () => {
    await run('list', 'my-api');
    expect(lines.join('\n')).toContain('ann@x.io');
  });
});
