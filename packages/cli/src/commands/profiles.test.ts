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

import { makeProfilesCommand } from './profiles.js';
import type { OptimizerProfile, RoutingProfile, SecurityProfile } from '@routerly/shared';

afterEach(() => vi.clearAllMocks());

function makeCmd() {
  const cmd = makeProfilesCommand();
  cmd.exitOverride();
  return cmd;
}

const builtinProfile: RoutingProfile = {
  id: 'auto',
  kind: 'routing',
  version: 1,
  label: 'Auto',
  policies: [{ type: 'health', enabled: true }, { type: 'cheapest', enabled: false }],
  selector: 'argmax',
  fallbackStrategy: 'next-best',
  builtin: true,
};

const userProfile: RoutingProfile = {
  id: 'user-1',
  kind: 'routing',
  version: 1,
  label: 'My Custom',
  policies: [],
  selector: 'weighted-random',
  fallbackStrategy: 'abort',
  builtin: false,
  baseId: 'auto',
};

const optimizerProfile: OptimizerProfile = {
  id: 'optimizer-balanced',
  kind: 'optimizer',
  version: 1,
  label: 'Optimizer Balanced',
  builtin: true,
  optimizers: {
    steps: [
      { id: 'session-dedup', enabled: true },
      { id: 'headroom', enabled: true, threshold: 0.8 },
      { id: 'ccr', enabled: false },
    ],
  },
};

const securityProfile: SecurityProfile = {
  id: 'security-standard',
  kind: 'security',
  version: 1,
  label: 'Security Standard',
  builtin: true,
  guardrails: {
    detectInjection: true,
    rules: [{ type: 'regex', target: 'request', block: true, log: true, config: { patterns: ['secret'] } }],
  },
  pii: {
    policies: [{ entities: ['EMAIL'], target: 'both' }],
  },
};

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

// ─── guardrail scopes (RLY-644) ────────────────────────────────────────────

describe('profiles guardrail scopes', () => {
  const own: SecurityProfile = { ...securityProfile, id: 'mine', builtin: false, guardrails: { rules: securityProfile.guardrails.rules } };
  const run = (...args: string[]) => makeCmd().parseAsync(['node', 'profiles', ...args]);
  const logged = () => vi.mocked(console.log).mock.calls.map(c => String(c[0])).join('\n');

  beforeEach(() => {
    mockApi.mockReset();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('update sends the saved guardrails with only the scopes changed, and warns that injection is off', async () => {
    mockApi.mockResolvedValueOnce([own]).mockResolvedValueOnce(own);
    await run('update', 'mine', '--rule', '0', '--request-scope', 'conversation', '--injection-scope', 'user');
    const body = mockApi.mock.calls.find(c => c[0] === 'PATCH')![2] as { guardrails: SecurityProfile['guardrails'] };
    expect(body).toEqual({ guardrails: { injectionScope: 'user', rules: [{ ...own.guardrails.rules[0]!, requestScope: 'conversation' }] } });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('injection detection is off'));
  });

  it.each([
    [[own], ['--injection-scope', 'all']],
    [[own], ['--request-scope', 'user']],
    [[own], ['--rule', '4', '--request-scope', 'user']],
    [[builtinProfile], ['--injection-scope', 'user']],
  ])('update refuses bad input and writes nothing', async (profiles, args) => {
    mockApi.mockResolvedValueOnce(profiles);
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(run('update', profiles[0]!.id, ...args)).rejects.toThrow('exit');
    expect(mockApi.mock.calls.some(c => c[0] === 'PATCH')).toBe(false);
  });

  it('show names both scopes', async () => {
    mockApi.mockResolvedValueOnce([own]);
    await run('show', 'mine');
    expect(logged()).toContain('(injectionScope: new)');
    expect(logged()).toContain('[reads: new]');
  });
});

// ─── profiles list ─────────────────────────────────────────────────────────

describe('profiles list', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('prints one row per profile with its kind and summary', async () => {
    mockApi.mockResolvedValueOnce([builtinProfile, userProfile, optimizerProfile, securityProfile]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'list']);
    const out = lines.join('\n');
    expect(out).toContain('Auto');
    expect(out).toContain('My Custom');
    expect(out).toContain('routing');
    expect(out).toContain('optimizer');
    expect(out).toContain('security');
    expect(out).toContain('1 active policies, selector argmax, fallback next-best');
    expect(out).toContain('0 active policies, selector weighted-random');
    expect(out).toContain('2/3 steps enabled');
    expect(out).toContain('1 guardrail rules, 1 PII policies');
    expect(out).toContain('yes');
    expect(out).toContain('no');
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/profiles');
  });

  it('passes the kind filter as a query parameter', async () => {
    mockApi.mockResolvedValueOnce([optimizerProfile]);
    await makeCmd().parseAsync(['node', 'profiles', 'list', '--kind', 'optimizer']);
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/profiles?kind=optimizer');
  });

  it('rejects an unknown kind before calling the API', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'list', '--kind', 'nope'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Unknown kind "nope"'));
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('outputs valid JSON with --json', async () => {
    mockApi.mockResolvedValueOnce([builtinProfile, userProfile]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'list', '--json']);
    const parsed = JSON.parse(lines.join('\n'));
    expect(parsed).toEqual([builtinProfile, userProfile]);
  });

  it('shows empty state when no profiles', async () => {
    mockApi.mockResolvedValueOnce([]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'list']);
    expect(lines.join('\n')).toContain('No profiles found');
  });

  it('exits 1 on ApiError', async () => {
    const { ApiError } = await import('../api.js');
    mockApi.mockRejectedValueOnce(new ApiError(500, 'server error'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'list'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('server error'));
  });

  it('exits 1 on non-ApiError', async () => {
    mockApi.mockRejectedValueOnce(new Error('network fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'list'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('network fail'));
  });
});

// ─── profiles show ─────────────────────────────────────────────────────────

describe('profiles show', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('shows the selector and policies of a routing profile, without the fallback strategy', async () => {
    mockApi.mockResolvedValueOnce([builtinProfile, userProfile]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'show', 'auto']);
    const out = lines.join('\n');
    expect(out).toContain('Auto');
    expect(out).toContain('routing');
    expect(out).toContain('health (enabled)');
    expect(out).toContain('cheapest (disabled)');
    expect(out).toContain('selector:         argmax');
    expect(out).toContain('fallback strategy: next-best');
  });

  it('shows the ranking algorithm of a routing profile, defaulting when unset', async () => {
    mockApi.mockResolvedValueOnce([builtinProfile, { ...userProfile, rankingAlgorithm: 'default' }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'show', 'auto']);
    expect(lines.join('\n')).toContain('ranking algorithm: default');
  });

  it('shows the step pipeline for an optimizer profile', async () => {
    mockApi.mockResolvedValueOnce([optimizerProfile]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'show', 'optimizer-balanced']);
    const out = lines.join('\n');
    expect(out).toContain('session-dedup (enabled)');
    expect(out).toContain('headroom (enabled, threshold 0.8)');
    expect(out).toContain('ccr (disabled)');
  });

  it('shows guardrail rules and PII policies for a security profile', async () => {
    mockApi.mockResolvedValueOnce([securityProfile]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'show', 'security-standard']);
    const out = lines.join('\n');
    expect(out).toContain('detectInjection');
    expect(out).toContain('regex on request, block+log (enabled)');
    expect(out).toContain('EMAIL (redact, both, enabled)');
  });

  it('renders empty sections for a profile with nothing configured', async () => {
    const empty: SecurityProfile = {
      ...securityProfile, id: 'empty', guardrails: { rules: [] }, pii: { policies: [] },
    };
    mockApi.mockResolvedValueOnce([empty, { ...optimizerProfile, id: 'empty-opt', optimizers: { steps: [] } }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'show', 'empty']);
    expect(lines.join('\n')).toContain('(none)');
  });

  it('renders an empty optimizer pipeline and an empty routing policy list', async () => {
    mockApi
      .mockResolvedValueOnce([{ ...optimizerProfile, id: 'empty-opt', optimizers: { steps: [] } }])
      .mockResolvedValueOnce([userProfile]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'show', 'empty-opt']);
    await makeCmd().parseAsync(['node', 'profiles', 'show', 'user-1']);
    expect(lines.join('\n')).toContain('(none)');
  });

  it('shows baseId when present', async () => {
    mockApi.mockResolvedValueOnce([builtinProfile, userProfile]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'show', 'user-1']);
    const out = lines.join('\n');
    expect(out).toContain('baseId');
    expect(out).toContain('auto');
  });

  it('outputs valid JSON with --json', async () => {
    mockApi.mockResolvedValueOnce([builtinProfile]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'show', 'auto', '--json']);
    expect(JSON.parse(lines.join('\n'))).toEqual(builtinProfile);
  });

  it('unknown id -> stderr + exit 1', async () => {
    mockApi.mockResolvedValueOnce([builtinProfile]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'show', 'no-such-id'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('not found'));
  });

  it('exits 1 on ApiError', async () => {
    const { ApiError } = await import('../api.js');
    mockApi.mockRejectedValueOnce(new ApiError(403, 'forbidden'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'show', 'auto'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('forbidden'));
  });
});

// ─── profiles create ───────────────────────────────────────────────────────

describe('profiles create', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('creates an empty profile of the requested kind', async () => {
    mockApi.mockResolvedValueOnce({ ...userProfile, label: 'From scratch' });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'create', '--kind', 'routing', '--label', 'From scratch']);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/profiles', { kind: 'routing', label: 'From scratch' });
    expect(lines.join('\n')).toContain('Created routing profile "From scratch" -> user-1');
  });

  it('outputs valid JSON with --json', async () => {
    mockApi.mockResolvedValueOnce(securityProfile);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'create', '--kind', 'security', '--label', 'Sec', '--json']);
    expect(JSON.parse(lines.join('\n'))).toEqual(securityProfile);
  });

  it('rejects an unknown kind before calling the API', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'create', '--kind', 'nope', '--label', 'X'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('sends --ranking-algorithm for a routing profile', async () => {
    mockApi.mockResolvedValueOnce({ ...userProfile, rankingAlgorithm: 'default' });
    await makeCmd().parseAsync(['node', 'profiles', 'create', '--kind', 'routing', '--label', 'R', '--ranking-algorithm', 'default']);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/profiles', { kind: 'routing', label: 'R', rankingAlgorithm: 'default' });
  });

  it('rejects --ranking-algorithm on a non-routing kind before calling the API', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'create', '--kind', 'security', '--label', 'S', '--ranking-algorithm', 'default'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('only valid with --kind routing'));
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('sends --fallback-strategy for a routing profile and warns on abort', async () => {
    mockApi.mockResolvedValueOnce({ ...userProfile, fallbackStrategy: 'abort' });
    await makeCmd().parseAsync(['node', 'profiles', 'create', '--kind', 'routing', '--label', 'R', '--fallback-strategy', 'abort']);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/profiles', { kind: 'routing', label: 'R', fallbackStrategy: 'abort' });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('abort'));
  });

  it('rejects --fallback-strategy on a non-routing kind and unknown values', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'create', '--kind', 'security', '--label', 'S', '--fallback-strategy', 'abort'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    await expect(makeCmd().parseAsync(['node', 'profiles', 'create', '--kind', 'routing', '--label', 'R', '--fallback-strategy', 'nope'])).rejects.toThrow();
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('rejects an unknown --ranking-algorithm without calling the API', async () => {
    await expect(makeCmd().parseAsync(['node', 'profiles', 'create', '--kind', 'routing', '--label', 'R', '--ranking-algorithm', 'jev'])).rejects.toThrow();
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('errors when --label is missing (Commander required option)', async () => {
    await expect(makeCmd().parseAsync(['node', 'profiles', 'create', '--kind', 'routing'])).rejects.toThrow();
  });
});

// ─── profiles update ───────────────────────────────────────────────────────

describe('profiles update', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('PATCHes the ranking algorithm and prints the new version', async () => {
    mockApi.mockResolvedValueOnce({ ...userProfile, version: 2, rankingAlgorithm: 'default' });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'update', 'user-1', '--ranking-algorithm', 'default']);
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/profiles/user-1', { rankingAlgorithm: 'default' });
    expect(lines.join('\n')).toContain('Updated routing profile "My Custom" (version 2)');
  });

  it('PATCHes traceContent on and off (ROUT-439)', async () => {
    mockApi.mockResolvedValue({ ...userProfile, version: 2 });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await makeCmd().parseAsync(['node', 'profiles', 'update', 'user-1', '--trace-content']);
    expect(mockApi).toHaveBeenLastCalledWith('PATCH', '/api/profiles/user-1', { traceContent: true });
    await makeCmd().parseAsync(['node', 'profiles', 'update', 'user-1', '--no-trace-content']);
    expect(mockApi).toHaveBeenLastCalledWith('PATCH', '/api/profiles/user-1', { traceContent: false });
  });

  it('PATCHes the fallback strategy without a warning for non-abort values', async () => {
    mockApi.mockResolvedValueOnce({ ...userProfile, version: 2, fallbackStrategy: 'retry-after-cooldown' });
    await makeCmd().parseAsync(['node', 'profiles', 'update', 'user-1', '--fallback-strategy', 'retry-after-cooldown']);
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/profiles/user-1', { fallbackStrategy: 'retry-after-cooldown' });
    expect(console.error).not.toHaveBeenCalled();
  });

  it('sends label and algorithm together and prints parseable JSON with --json', async () => {
    const updated = { ...userProfile, version: 2, label: 'Renamed', rankingAlgorithm: 'default' };
    mockApi.mockResolvedValueOnce(updated);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'update', 'user-1', '--label', 'Renamed', '--ranking-algorithm', 'default', '--json']);
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/profiles/user-1', { label: 'Renamed', rankingAlgorithm: 'default' });
    expect(JSON.parse(lines.join('\n'))).toEqual(updated);
  });

  it('exits 1 when no option is given', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'update', 'user-1'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('provide --label, --ranking-algorithm, --selector, --fallback-strategy, --call-config, --clear-call-config, --fixed-effort, --privacy-requirements and/or --clear-privacy-requirements'));
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('rejects an unknown algorithm without calling the API', async () => {
    await expect(makeCmd().parseAsync(['node', 'profiles', 'update', 'user-1', '--ranking-algorithm', 'jev'])).rejects.toThrow();
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('exits 1 with the message on a built-in conflict', async () => {
    const { ApiError } = await import('../api.js');
    mockApi.mockRejectedValueOnce(new ApiError(409, 'immutable_builtin_profile'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'update', 'auto', '--ranking-algorithm', 'default'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('immutable_builtin_profile'));
  });
});

// ─── profiles policy (ROUT-1216) ───────────────────────────────────────────

describe('profiles policy', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('enables inertia mode always on a user profile and PATCHes the full policy list', async () => {
    mockApi
      .mockResolvedValueOnce([builtinProfile, userProfile])
      .mockResolvedValueOnce({ ...userProfile, version: 2, policies: [{ type: 'inertia', enabled: true, config: { mode: 'always' } }] });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'policy', 'enable', 'user-1', 'inertia', '--config', '{"mode":"always"}']);
    expect(mockApi).toHaveBeenLastCalledWith('PATCH', '/api/profiles/user-1', { policies: [{ type: 'inertia', enabled: true, config: { mode: 'always' } }] });
    expect(lines.join('\n')).toContain('Policy "inertia" enabled for profile "My Custom" (version 2)');
  });

  it('quota-throttle: a valid config is PATCHed as given (ROUT-1374)', async () => {
    mockApi.mockResolvedValueOnce([userProfile]).mockResolvedValueOnce({ ...userProfile, version: 2, policies: [] });
    await makeCmd().parseAsync(['node', 'profiles', 'policy', 'enable', 'user-1', 'quota-throttle', '--config', '{"dayCap":80,"weeklyCap":90}']);
    expect(mockApi).toHaveBeenLastCalledWith('PATCH', '/api/profiles/user-1', { policies: [{ type: 'quota-throttle', enabled: true, config: { dayCap: 80, weeklyCap: 90 } }] });
  });

  it('quota-throttle: an invalid config exits 1 with the per-field message and writes nothing (ROUT-1374)', async () => {
    mockApi.mockResolvedValueOnce([userProfile]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'policy', 'enable', 'user-1', 'quota-throttle', '--config', '{"soft":0.96}'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('config.soft: soft must be lower than hard'));
    expect(mockApi).toHaveBeenCalledTimes(1);
  });

  it('quota-throttle: a 403 (no profiles:manage) prints the API message and exits 1 (ROUT-1374)', async () => {
    const { ApiError } = await import('../api.js');
    mockApi.mockResolvedValueOnce([userProfile]).mockRejectedValueOnce(new ApiError(403, 'Required permission: profiles:manage'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'policy', 'enable', 'user-1', 'quota-throttle', '--config', '{"dayCap":80}'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Required permission: profiles:manage'));
  });

  it('switches on an existing disabled policy, keeping the others', async () => {
    const withPolicies: RoutingProfile = { ...userProfile, policies: [{ type: 'health', enabled: true }, { type: 'cheapest', enabled: false }] };
    mockApi
      .mockResolvedValueOnce([withPolicies])
      .mockResolvedValueOnce({ ...withPolicies, version: 2, policies: [{ type: 'health', enabled: true }, { type: 'cheapest', enabled: true }] });
    await makeCmd().parseAsync(['node', 'profiles', 'policy', 'enable', 'user-1', 'cheapest']);
    expect(mockApi).toHaveBeenLastCalledWith('PATCH', '/api/profiles/user-1', { policies: [{ type: 'health', enabled: true }, { type: 'cheapest', enabled: true }] });
  });

  it('refuses an invalid config with the per-field message and writes nothing', async () => {
    mockApi.mockResolvedValueOnce([userProfile]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'policy', 'enable', 'user-1', 'inertia', '--config', '{"mode":"bogus"}'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('config.mode: mode must be one of always, savings'));
    expect(mockApi).toHaveBeenCalledTimes(1);
  });

  it('refuses inertia without mode (ROUT-1271) and writes nothing', async () => {
    mockApi.mockResolvedValueOnce([userProfile]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'policy', 'enable', 'user-1', 'inertia', '--config', '{"ttlMinutes":5}'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('config.mode: mode is required when the policy is enabled'));
    expect(mockApi).toHaveBeenCalledTimes(1);
  });

  it('exits 1 on invalid JSON in --config', async () => {
    mockApi.mockResolvedValueOnce([userProfile]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'policy', 'enable', 'user-1', 'llm', '--config', 'not json'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Invalid JSON in --config'));
    expect(mockApi).toHaveBeenCalledTimes(1);
  });

  it('disables an existing policy and keeps its config', async () => {
    const withLlm: RoutingProfile = { ...userProfile, policies: [{ type: 'llm', enabled: true, config: { model: 't/a' } }] };
    mockApi
      .mockResolvedValueOnce([withLlm])
      .mockResolvedValueOnce({ ...withLlm, version: 2, policies: [{ type: 'llm', enabled: false, config: { model: 't/a' } }] });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'policy', 'disable', 'user-1', 'llm']);
    expect(mockApi).toHaveBeenLastCalledWith('PATCH', '/api/profiles/user-1', { policies: [{ type: 'llm', enabled: false, config: { model: 't/a' } }] });
    expect(lines.join('\n')).toContain('Policy "llm" disabled for profile "My Custom" (version 2)');
  });

  it('says so and writes nothing when the policy is not configured', async () => {
    mockApi.mockResolvedValueOnce([userProfile]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'policy', 'disable', 'user-1', 'health']);
    expect(lines.join('\n')).toContain('not configured');
    expect(mockApi).toHaveBeenCalledTimes(1);
  });

  it('exits 1 on an unknown profile without writing', async () => {
    mockApi.mockResolvedValueOnce([builtinProfile]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'policy', 'enable', 'ghost', 'health'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Profile "ghost" not found'));
    expect(mockApi).toHaveBeenCalledTimes(1);
  });

  it('refuses a built-in profile before writing', async () => {
    mockApi.mockResolvedValueOnce([builtinProfile, userProfile]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'policy', 'enable', 'auto', 'inertia', '--config', '{"mode":"always"}'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('built-in'));
    expect(mockApi).toHaveBeenCalledTimes(1);
  });

  it('refuses a profile of another kind', async () => {
    mockApi.mockResolvedValueOnce([optimizerProfile]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'policy', 'enable', 'optimizer-balanced', 'health'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('routing profiles only'));
    expect(mockApi).toHaveBeenCalledTimes(1);
  });

  it('rejects an unknown policy type without calling the API', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'policy', 'enable', 'user-1', 'bogus'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Unknown policy type "bogus"'));
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('shows the API message and exits 1 on 403', async () => {
    const { ApiError } = await import('../api.js');
    mockApi
      .mockResolvedValueOnce([userProfile])
      .mockRejectedValueOnce(new ApiError(403, 'Required permission: profiles:manage'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'policy', 'enable', 'user-1', 'health'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Required permission: profiles:manage'));
  });

  it('exits 1 on a non-ApiError', async () => {
    mockApi.mockRejectedValueOnce(new Error('fail'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'policy', 'enable', 'user-1', 'health'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('fail'));
  });
});

// ─── profiles clone ────────────────────────────────────────────────────────

describe('profiles clone', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('clones a profile and prints the kind it produced', async () => {
    mockApi.mockResolvedValueOnce(userProfile);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'clone', 'auto', '--label', 'My Custom']);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/profiles/clone', { baseId: 'auto', label: 'My Custom' });
    expect(lines.join('\n')).toContain('Cloned routing profile "auto" -> user-1');
  });

  it('clones an optimizer profile through the same endpoint', async () => {
    mockApi.mockResolvedValueOnce({ ...optimizerProfile, id: 'opt-clone', builtin: false, baseId: 'optimizer-balanced' });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'clone', 'optimizer-balanced', '--label', 'Mine']);
    expect(lines.join('\n')).toContain('Cloned optimizer profile');
  });

  it('outputs valid JSON with --json', async () => {
    mockApi.mockResolvedValueOnce(userProfile);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'clone', 'auto', '--label', 'My Custom', '--json']);
    expect(JSON.parse(lines.join('\n'))).toEqual(userProfile);
  });

  it('errors when --label is missing (Commander required option)', async () => {
    await expect(makeCmd().parseAsync(['node', 'profiles', 'clone', 'auto'])).rejects.toThrow();
  });

  it('exits 1 on ApiError', async () => {
    const { ApiError } = await import('../api.js');
    mockApi.mockRejectedValueOnce(new ApiError(400, 'unknown_base_profile: no-such'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'clone', 'no-such', '--label', 'X'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('unknown_base_profile'));
  });
});

// ─── profiles delete ───────────────────────────────────────────────────────

describe('profiles delete', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('deletes a user profile', async () => {
    mockApi.mockResolvedValueOnce(undefined);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'delete', 'user-1']);
    expect(mockApi).toHaveBeenCalledWith('DELETE', '/api/profiles/user-1');
    expect(lines.join('\n')).toContain('deleted');
  });

  it.each([
    ['code only', 'profile_in_use', undefined],
    ['sentence and code', 'This profile is in use', 'profile_in_use'],
  ])('explains a 409 profile_in_use (%s)', async (_, message, code) => {
    const { ApiError } = await import('../api.js');
    mockApi.mockRejectedValueOnce(new ApiError(409, message, code));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'delete', 'user-1'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('still assigned to a router'));
  });

  it('exits 1 when the profile is a built-in', async () => {
    const { ApiError } = await import('../api.js');
    mockApi.mockRejectedValueOnce(new ApiError(409, 'immutable_builtin_profile'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'delete', 'auto'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('immutable_builtin_profile'));
  });
});

// ─── profiles set ──────────────────────────────────────────────────────────

describe('profiles set', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('assigns the routing profile of the resolved router', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce({ ...baseRouter, routingProfileId: 'auto' });
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'set', 'my-api', 'routing', 'auto']);
    expect(mockApi).toHaveBeenNthCalledWith(1, 'GET', '/api/routers');
    expect(mockApi).toHaveBeenNthCalledWith(2, 'PUT', '/api/routers/proj-1/profiles', { routing: 'auto' });
    expect(lines.join('\n')).toContain('routing profile set to "auto"');
  });

  it('assigns an optimizer profile under its own key', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce({ ...baseRouter, optimizerProfileId: 'optimizer-balanced' });
    await makeCmd().parseAsync(['node', 'profiles', 'set', 'my-api', 'optimizer', 'optimizer-balanced']);
    expect(mockApi).toHaveBeenNthCalledWith(2, 'PUT', '/api/routers/proj-1/profiles', { optimizer: 'optimizer-balanced' });
  });

  it('--none sets profile mode with no profile', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(baseRouter);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'set', 'my-api', 'security', '--none']);
    expect(mockApi).toHaveBeenNthCalledWith(2, 'PUT', '/api/routers/proj-1/profiles', { security: null });
    expect(lines.join('\n')).toContain('security profile set to none');
  });

  it('--custom goes back to the inline config', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(baseRouter);
    await makeCmd().parseAsync(['node', 'profiles', 'set', 'my-api', 'optimizer', '--custom']);
    expect(mockApi).toHaveBeenNthCalledWith(2, 'PUT', '/api/routers/proj-1/profiles', { optimizer: { mode: 'custom' } });
  });

  // ROUT-900: a bound profile saved on a router whose switch is off acts only after the switch is on.
  it('warns on stderr when an optimizer profile is saved on a router with optimizers off', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(baseRouter);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => errors.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'set', 'my-api', 'optimizer', 'optimizer-balanced']);
    expect(errors.join('\n')).toContain('optimizers are off on "my-api": saved, but it acts only after: routerly router edit "my-api" --optimizers');
  });

  it('warns on stderr when a security profile is bound with --custom on a router with security off', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(baseRouter);
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => errors.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'set', 'my-api', 'security', '--custom']);
    expect(errors.join('\n')).toContain('security is off on "my-api"');
  });

  it('no warning when the switch is on, for --none, or for the routing kind', async () => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => errors.push(a.join(' ')));
    mockApi.mockResolvedValueOnce([{ ...baseRouter, securityEnabled: true }]).mockResolvedValueOnce(baseRouter);
    await makeCmd().parseAsync(['node', 'profiles', 'set', 'my-api', 'security', '--custom']);
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(baseRouter);
    await makeCmd().parseAsync(['node', 'profiles', 'set', 'my-api', 'security', '--none']);
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(baseRouter);
    await makeCmd().parseAsync(['node', 'profiles', 'set', 'my-api', 'routing', 'auto']);
    expect(errors).toEqual([]);
  });

  it('--json keeps stdout as pure JSON; the warning goes to stderr', async () => {
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(baseRouter);
    const logs: string[] = [];
    const errors: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => logs.push(a.join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...a) => errors.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'set', 'my-api', 'optimizer', 'optimizer-balanced', '--json']);
    expect(() => JSON.parse(logs.join('\n'))).not.toThrow();
    expect(errors.join('\n')).toContain('optimizers are off');
  });

  it.each([
    [['routing', 'auto', '--none'], 'exactly one'],
    [['optimizer', '--none', '--custom'], 'exactly one'],
    [['routing', '--none'], 'routing profile always applies'],
  ])('rejects %j', async (args, msg) => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'set', 'my-api', ...args])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(msg));
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('outputs valid JSON with --json', async () => {
    const updated = { ...baseRouter, routingProfileId: 'auto' };
    mockApi.mockResolvedValueOnce([baseRouter]).mockResolvedValueOnce(updated);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'set', 'my-api', 'routing', 'auto', '--json']);
    expect(JSON.parse(lines.join('\n'))).toEqual(updated);
  });

  it('rejects an unknown kind before resolving the router', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'set', 'my-api', 'nope', 'auto'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('Unknown kind "nope"'));
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('errors when neither profileId nor --none is given', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'set', 'my-api', 'routing'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('exactly one of a profileId'));
  });

  it('exits 1 when router not found', async () => {
    mockApi.mockResolvedValueOnce([]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'set', 'no-such', 'routing', 'auto'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('not found'));
  });

  // ROUT-937: the CLI has no rule of its own, the service refuses and its message is printed.
  it('exits 1 with the service message when a routing profile is assigned to an orchestrator', async () => {
    const { ApiError } = await import('../api.js');
    const message = 'A routing profile cannot be assigned to an orchestrator: it orders its candidate routers with its own routing policies and ranking algorithm.';
    mockApi.mockResolvedValueOnce([{ ...baseRouter, kind: 'orchestrator' }]).mockRejectedValueOnce(new ApiError(422, message));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'set', 'my-api', 'routing', 'auto'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(mockApi).toHaveBeenNthCalledWith(2, 'PUT', '/api/routers/proj-1/profiles', { routing: 'auto' });
  });

  it('--custom on an orchestrator goes through', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, kind: 'orchestrator' }]).mockResolvedValueOnce(baseRouter);
    await makeCmd().parseAsync(['node', 'profiles', 'set', 'my-api', 'routing', '--custom']);
    expect(mockApi).toHaveBeenNthCalledWith(2, 'PUT', '/api/routers/proj-1/profiles', { routing: { mode: 'custom' } });
  });

  it('exits 1 on ApiError from the assign call', async () => {
    const { ApiError } = await import('../api.js');
    mockApi.mockResolvedValueOnce([baseRouter]).mockRejectedValueOnce(new ApiError(404, 'profile_not_found'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'set', 'my-api', 'routing', 'bad-id'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('profile_not_found'));
  });
});

// ─── profiles get ──────────────────────────────────────────────────────────

describe('profiles get', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('shows none (profile mode, no profile) apart from custom and an id', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, optimizerProfileId: null, securityProfileId: 's1' }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'get', 'my-api', '--json']);
    expect(JSON.parse(lines.join('\n'))).toEqual({ routing: null, optimizer: 'none', security: 's1' });
  });

  it('prints one row per kind, custom when unbound', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, routingProfileId: 'auto' }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'get', 'my-api']);
    const out = lines.join('\n');
    expect(out).toContain('auto');
    expect(out).toContain('optimizer');
    expect(out).toContain('custom');
  });

  it('outputs the bindings as JSON with --json', async () => {
    mockApi.mockResolvedValueOnce([{ ...baseRouter, routingProfileId: 'auto', securityProfileId: 'security-strict' }]);
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => lines.push(a.join(' ')));
    await makeCmd().parseAsync(['node', 'profiles', 'get', 'my-api', '--json']);
    expect(JSON.parse(lines.join('\n'))).toEqual({ routing: 'auto', optimizer: null, security: 'security-strict' });
  });

  it('exits 1 when router not found', async () => {
    mockApi.mockResolvedValueOnce([]);
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(makeCmd().parseAsync(['node', 'profiles', 'get', 'no-such'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('not found'));
  });
});

// ─── call configuration ──────────────────────────────────────────────────────

describe('profiles call configuration', () => {
  const cc = { enabled: true, tiers: { low: { maxOutputTokens: 512 } } };
  let out: string[];
  let err: string[];
  let exitSpy: ReturnType<typeof vi.spyOn>;
  const run = (...args: string[]) => makeCmd().parseAsync(['node', 'profiles', ...args]);

  beforeEach(() => {
    out = [];
    err = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.join(' ')); });
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
  });
  afterEach(() => exitSpy.mockRestore());

  it('show prints the call configuration section of a routing profile', async () => {
    mockApi.mockResolvedValueOnce([{ ...userProfile, callConfig: cc }]);
    await run('show', 'user-1');
    const text = out.join('\n');
    expect(text).toContain('Call configuration');
    expect(text).toContain('max-output-tokens=512');
  });

  it('show says not configured when the profile has none', async () => {
    mockApi.mockResolvedValueOnce([userProfile]);
    await run('show', 'user-1');
    expect(out.join('\n')).toContain('not configured');
  });

  it('show --json passes callConfig through untouched', async () => {
    mockApi.mockResolvedValueOnce([{ ...userProfile, callConfig: cc }]);
    await run('show', 'user-1', '--json');
    expect(JSON.parse(out.join('\n')).callConfig).toEqual(cc);
  });

  it('create --call-config sends inline JSON; an enabled config that does not name fixed effort gets it on, said in the output', async () => {
    mockApi.mockResolvedValueOnce({ ...userProfile, callConfig: cc });
    await run('create', '--kind', 'routing', '--label', 'X', '--call-config', JSON.stringify(cc));
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/profiles', { kind: 'routing', label: 'X', callConfig: { ...cc, fixedEffortPerTask: true } });
    expect(out.join('\n')).toContain('Fixed effort per task: on (set on first enable; turn off with --fixed-effort off)');
  });

  it('create --call-config keeps an explicit fixedEffortPerTask and a disabled config as written', async () => {
    mockApi.mockResolvedValue(userProfile);
    await run('create', '--kind', 'routing', '--label', 'X', '--call-config', JSON.stringify({ ...cc, fixedEffortPerTask: false }));
    expect(mockApi).toHaveBeenLastCalledWith('POST', '/api/profiles', { kind: 'routing', label: 'X', callConfig: { ...cc, fixedEffortPerTask: false } });
    await run('create', '--kind', 'routing', '--label', 'X', '--call-config', JSON.stringify({ ...cc, enabled: false }));
    expect(mockApi).toHaveBeenLastCalledWith('POST', '/api/profiles', { kind: 'routing', label: 'X', callConfig: { ...cc, enabled: false } });
  });

  it('create --fixed-effort off applies to the --call-config JSON', async () => {
    mockApi.mockResolvedValueOnce(userProfile);
    await run('create', '--kind', 'routing', '--label', 'X', '--call-config', JSON.stringify(cc), '--fixed-effort', 'off');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/profiles', { kind: 'routing', label: 'X', callConfig: { ...cc, fixedEffortPerTask: false } });
  });

  it.each([
    [['--fixed-effort', 'on'], 'This profile has no call configuration: add --call-config.'],
    [['--call-config', '{}', '--fixed-effort', 'yes'], '--fixed-effort must be on or off'],
  ])('create %j exits 1 without calling the API', async (args, msg) => {
    await expect(run('create', '--kind', 'routing', '--label', 'X', ...args)).rejects.toThrow('exit');
    expect(err.join('\n')).toContain(msg);
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('create --fixed-effort exits 1 for a non-routing kind', async () => {
    await expect(run('create', '--kind', 'security', '--label', 'X', '--fixed-effort', 'on')).rejects.toThrow('exit');
    expect(err.join('\n')).toContain('routing profiles');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('update --fixed-effort on|off changes only the field of the saved config', async () => {
    mockApi.mockResolvedValueOnce([{ ...userProfile, callConfig: cc }]);
    mockApi.mockResolvedValueOnce({ ...userProfile, callConfig: { ...cc, fixedEffortPerTask: true } });
    await run('update', 'user-1', '--fixed-effort', 'on');
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/profiles/user-1', { callConfig: { ...cc, fixedEffortPerTask: true } });
    expect(out.join('\n')).toContain('Fixed effort per task: on');
    mockApi.mockClear();
    mockApi.mockResolvedValueOnce([{ ...userProfile, callConfig: { ...cc, fixedEffortPerTask: true } }]);
    mockApi.mockResolvedValueOnce(userProfile);
    await run('update', 'user-1', '--fixed-effort', 'off');
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/profiles/user-1', { callConfig: { ...cc, fixedEffortPerTask: false } });
  });

  it('update --fixed-effort on a saved config that is off saves it and says it does not apply yet', async () => {
    mockApi.mockResolvedValueOnce([{ ...userProfile, callConfig: { ...cc, enabled: false } }]);
    mockApi.mockResolvedValueOnce(userProfile);
    await run('update', 'user-1', '--fixed-effort', 'on');
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/profiles/user-1', { callConfig: { ...cc, enabled: false, fixedEffortPerTask: true } });
    expect(out.join('\n')).toContain('Saved; the call configuration is off, so it does not apply yet.');
  });

  it('update --call-config on a profile without config follows the first-enable rule; a JSON naming the field is not read against the saved one', async () => {
    mockApi.mockResolvedValueOnce([userProfile]);
    mockApi.mockResolvedValueOnce(userProfile);
    await run('update', 'user-1', '--call-config', JSON.stringify(cc));
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/profiles/user-1', { callConfig: { ...cc, fixedEffortPerTask: true } });
    expect(out.join('\n')).toContain('set on first enable');
    mockApi.mockClear();
    mockApi.mockResolvedValueOnce(userProfile);
    await run('update', 'user-1', '--call-config', JSON.stringify({ ...cc, fixedEffortPerTask: false }));
    expect(mockApi).toHaveBeenCalledTimes(1);
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/profiles/user-1', { callConfig: { ...cc, fixedEffortPerTask: false } });
  });

  it('update --fixed-effort exits 1 when the profile has no call configuration, or with --clear-call-config', async () => {
    mockApi.mockResolvedValueOnce([userProfile]);
    await expect(run('update', 'user-1', '--fixed-effort', 'on')).rejects.toThrow('exit');
    expect(err.join('\n')).toContain('has no call configuration');
    await expect(run('update', 'user-1', '--fixed-effort', 'on', '--clear-call-config')).rejects.toThrow('exit');
    expect(err.join('\n')).toContain('mutually exclusive');
    expect(mockApi.mock.calls.some(c => c[0] === 'PATCH')).toBe(false);
  });

  it('update --fixed-effort exits 1 on 403 (viewer)', async () => {
    const { ApiError } = await import('../api.js');
    mockApi.mockResolvedValueOnce([{ ...userProfile, callConfig: cc }]);
    mockApi.mockRejectedValueOnce(new ApiError(403, 'Forbidden'));
    await expect(run('update', 'user-1', '--fixed-effort', 'on')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('Forbidden');
  });

  it('show prints the fixed effort state', async () => {
    mockApi.mockResolvedValueOnce([{ ...userProfile, callConfig: { ...cc, fixedEffortPerTask: true } }]);
    await run('show', 'user-1');
    expect(out.join('\n')).toMatch(/Fixed effort:\s+on/);
  });

  it('create --call-config @file reads the file', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const file = join(mkdtempSync(join(tmpdir(), 'cc-')), 'cc.json');
    writeFileSync(file, JSON.stringify(cc));
    mockApi.mockResolvedValueOnce(userProfile);
    await run('create', '--kind', 'routing', '--label', 'X', '--call-config', `@${file}`, '--json');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/profiles', { kind: 'routing', label: 'X', callConfig: { ...cc, fixedEffortPerTask: true } });
    expect(JSON.parse(out.join('\n')).id).toBe('user-1');
  });

  it('create --call-config exits 1 on invalid JSON, without calling the API', async () => {
    await expect(run('create', '--kind', 'routing', '--label', 'X', '--call-config', '{nope')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('Invalid call configuration JSON');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('create --call-config exits 1 for a non-routing kind', async () => {
    await expect(run('create', '--kind', 'security', '--label', 'X', '--call-config', '{}')).rejects.toThrow('exit');
    expect(err.join('\n')).toContain('routing profiles');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('create --call-config exits 1 on 400 from the service', async () => {
    const { ApiError } = await import('../api.js');
    mockApi.mockRejectedValueOnce(new ApiError(400, 'tiers: unrecognized key'));
    await expect(run('create', '--kind', 'routing', '--label', 'X', '--call-config', '{"enabled":true,"tiers":{"x":{}}}')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('unrecognized key');
  });

  it('update --call-config PATCHes the profile (a profile that had a config: no first-enable value)', async () => {
    mockApi.mockResolvedValueOnce([{ ...userProfile, callConfig: { enabled: false, tiers: {} } }]);
    mockApi.mockResolvedValueOnce({ ...userProfile, callConfig: cc });
    await run('update', 'user-1', '--call-config', JSON.stringify(cc));
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/profiles/user-1', { callConfig: cc });
    expect(out.join('\n')).toContain('Updated');
  });

  it('update --clear-call-config sends null; --json is parseable', async () => {
    mockApi.mockResolvedValueOnce(userProfile);
    await run('update', 'user-1', '--clear-call-config', '--json');
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/profiles/user-1', { callConfig: null });
    expect(JSON.parse(out.join('\n')).id).toBe('user-1');
  });

  it('update with no option or both options exits 1', async () => {
    await expect(run('update', 'user-1')).rejects.toThrow('exit');
    await expect(run('update', 'user-1', '--call-config', '{}', '--clear-call-config')).rejects.toThrow('exit');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('update exits 1 on 403', async () => {
    const { ApiError } = await import('../api.js');
    mockApi.mockRejectedValueOnce(new ApiError(403, 'Forbidden'));
    await expect(run('update', 'user-1', '--clear-call-config')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('Forbidden');
  });
});

describe('profiles selector', () => {
  let out: string[];
  let err: string[];
  let exitSpy: ReturnType<typeof vi.spyOn>;
  const run = (...args: string[]) => makeCmd().parseAsync(['node', 'profiles', ...args]);

  beforeEach(() => {
    out = [];
    err = [];
    vi.spyOn(console, 'log').mockImplementation((...a) => { out.push(a.join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...a) => { err.push(a.join(' ')); });
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { err.push(String(chunk)); return true; });
  });
  afterEach(() => { exitSpy.mockRestore(); vi.restoreAllMocks(); });

  it('create --selector sends it in the body; --json stays parseable', async () => {
    mockApi.mockResolvedValueOnce(userProfile);
    await run('create', '--kind', 'routing', '--label', 'X', '--selector', 'weighted-random', '--json');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/profiles', { kind: 'routing', label: 'X', selector: 'weighted-random' });
    expect(JSON.parse(out.join('\n')).selector).toBe('weighted-random');
  });

  it('create --selector exits 1 for a non-routing kind, without calling the API', async () => {
    await expect(run('create', '--kind', 'security', '--label', 'X', '--selector', 'argmax')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('--selector only applies to routing profiles');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('update --selector PATCHes the profile', async () => {
    mockApi.mockResolvedValueOnce(userProfile);
    await run('update', 'user-1', '--selector', 'argmax');
    expect(mockApi).toHaveBeenCalledWith('PATCH', '/api/profiles/user-1', { selector: 'argmax' });
  });

  it.each(['cheapest', 'lowest-latency', 'round-robin', 'bogus'])('rejects --selector %s listing the valid values, no HTTP call', async (value) => {
    await expect(run('update', 'user-1', '--selector', value)).rejects.toThrow();
    expect(err.join('')).toContain(`argument '${value}' is invalid. Allowed choices are argmax, weighted-random.`);
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('update --selector exits 1 on 403 from the service', async () => {
    const { ApiError } = await import('../api.js');
    mockApi.mockRejectedValueOnce(new ApiError(403, 'Forbidden'));
    await expect(run('update', 'user-1', '--selector', 'argmax')).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(err.join('\n')).toContain('Forbidden');
  });
});
