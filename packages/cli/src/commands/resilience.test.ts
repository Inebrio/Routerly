import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

vi.mock('../api.js', () => ({
  api: vi.fn(),
  ApiError: class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
      this.name = 'ApiError';
    }
  },
}));

import { api, ApiError } from '../api.js';
import { makeResilienceCommand } from './resilience.js';

const mockApi = vi.mocked(api);

afterEach(() => vi.clearAllMocks());

const sampleSnapshot = {
  entries: [
    {
      key: { level: 'connection', id: 'openai' },
      state: 'closed',
      failureCount: 0,
    },
    {
      key: { level: 'connection', id: 'conn-1' },
      state: 'open',
      lastFault: 'rate-limit',
      failureCount: 5,
      openedAt: 1_700_000_000_000,
      cooldownUntil: 1_700_000_060_000,
    },
    {
      key: { level: 'model', id: 'gpt-4' },
      state: 'half-open',
      lastFault: 'server',
      failureCount: 3,
      openedAt: 1_700_000_000_000,
      lockoutUntil: 1_700_000_300_000,
    },
  ],
  generatedAt: 1_700_000_100_000,
};

describe('resilience command', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  describe('status', () => {
    it('--json prints the raw snapshot', async () => {
      mockApi.mockResolvedValue(sampleSnapshot);
      await makeResilienceCommand().parseAsync(['status', '--json'], { from: 'user' });
      expect(mockApi).toHaveBeenCalledWith('GET', '/api/resilience');
      const output = (console.log as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).join('\n');
      const parsed = JSON.parse(output);
      expect(parsed.entries).toHaveLength(3);
      expect(parsed.generatedAt).toBe(1_700_000_100_000);
    });

    it('(no --json) renders a per-level table', async () => {
      mockApi.mockResolvedValue(sampleSnapshot);
      await makeResilienceCommand().parseAsync(['status'], { from: 'user' });
      const output = (console.log as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).join('\n');
      expect(output).toContain('connection');
      expect(output).toContain('Last fault'); // ROUT-921: sentence case headers
      expect(output).toContain('Cooldown until');
      expect(output).toContain('Lockout until');
      expect(output).toContain('openai');
      expect(output).toContain('connection');
      expect(output).toContain('conn-1');
      expect(output).toContain('model');
      expect(output).toContain('gpt-4');
      expect(output).toContain('rate-limit');
      expect(output).toContain('3 entries');
    });

    it('(no --json) shows the pause reason, window and term source when the entry names them (ROUT-1200)', async () => {
      mockApi.mockResolvedValue({
        entries: [
          { key: { level: 'connection', id: 'anthropic' }, state: 'open', lastFault: 'rate-limit', failureCount: 1, cooldownUntil: 1_700_000_060_000, reason: 'provider-limit', window: 'unified-5h', origin: 'provider' },
          { key: { level: 'model', id: 'gpt-4' }, state: 'half-open', lastFault: 'server', failureCount: 3, lockoutUntil: 1_700_000_300_000 },
        ],
        generatedAt: 1_700_000_100_000,
      });
      await makeResilienceCommand().parseAsync(['status'], { from: 'user' });
      const output = (console.log as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).join('\n');
      expect(output).toContain('Reason');
      expect(output).toContain('Window');
      expect(output).toContain('Term source');
      expect(output).toContain('provider-limit');
      expect(output).toContain('unified-5h');
      expect(output).toContain('provider');
      // An entry without a provider limit shows a dash: absent stays absent (L12).
      expect(output).toContain('-');
    });

    it('uses the fallback color for an unrecognised state (no crash)', async () => {
      mockApi.mockResolvedValue({
        entries: [{ key: { level: 'connection', id: 'openai' }, state: 'unknown', failureCount: 0 }],
        generatedAt: 1_700_000_100_000,
      });
      await makeResilienceCommand().parseAsync(['status'], { from: 'user' });
      const output = (console.log as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).join('\n');
      expect(output).toContain('openai');
    });

    it('shows empty message when there are no entries', async () => {
      mockApi.mockResolvedValue({ entries: [], generatedAt: 1_700_000_100_000 });
      await makeResilienceCommand().parseAsync(['status'], { from: 'user' });
      const output = (console.log as ReturnType<typeof vi.fn>).mock.calls.map((c) => c[0]).join('\n');
      expect(output).toContain('No resilience entries recorded yet.');
    });

    it('surfaces an ApiError to stderr and exits 1', async () => {
      mockApi.mockRejectedValue(new ApiError(403, 'forbidden'));
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      await makeResilienceCommand().parseAsync(['status'], { from: 'user' });
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('API error 403: forbidden'));
      expect(exit).toHaveBeenCalledWith(1);
    });

    it('--include-models sends includeModels and lists the resumed models (ROUT-1277)', async () => {
      mockApi.mockResolvedValue({ ok: true, modelIds: ['opus', 'sonnet'] });
      await makeResilienceCommand().parseAsync(['reset', '--level', 'connection', '--id', 'c1', '--include-models'], { from: 'user' });
      expect(mockApi).toHaveBeenCalledWith('POST', '/api/resilience/reset', { level: 'connection', id: 'c1', includeModels: true });
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Model pauses ended: opus, sonnet'));
    });

    it('--include-models without --level connection is refused before any call', async () => {
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
      await expect(makeResilienceCommand().parseAsync(['reset', '--level', 'model', '--id', 'm', '--include-models'], { from: 'user' })).rejects.toThrow('exit');
      expect(mockApi).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('--include-models'));
      expect(exit).toHaveBeenCalledWith(1);
    });

    it('surfaces a generic error to stderr and exits 1', async () => {
      mockApi.mockRejectedValue(new Error('service unreachable'));
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      await makeResilienceCommand().parseAsync(['status'], { from: 'user' });
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('service unreachable'));
      expect(exit).toHaveBeenCalledWith(1);
    });
  });

  describe('reset', () => {
    it('with no flags resets everything', async () => {
      mockApi.mockResolvedValue({ ok: true });
      await makeResilienceCommand().parseAsync(['reset'], { from: 'user' });
      expect(mockApi).toHaveBeenCalledWith('POST', '/api/resilience/reset', {});
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Reset all resilience state.'));
    });

    it('with --level and --id resets a single key', async () => {
      mockApi.mockResolvedValue({ ok: true });
      await makeResilienceCommand().parseAsync(['reset', '--level', 'connection', '--id', 'openai'], { from: 'user' });
      expect(mockApi).toHaveBeenCalledWith('POST', '/api/resilience/reset', { level: 'connection', id: 'openai' });
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Reset resilience state for connection "openai".'));
    });

    it('surfaces a 400 ApiError (partial level/id) to stderr and exits 1', async () => {
      mockApi.mockRejectedValue(new ApiError(400, 'level and id must both be provided or both omitted'));
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      await makeResilienceCommand().parseAsync(['reset', '--level', 'connection'], { from: 'user' });
      expect(mockApi).toHaveBeenCalledWith('POST', '/api/resilience/reset', { level: 'connection' });
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('API error 400'));
      expect(exit).toHaveBeenCalledWith(1);
    });

    it('surfaces a generic error to stderr and exits 1', async () => {
      mockApi.mockRejectedValue(new Error('service unreachable'));
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      await makeResilienceCommand().parseAsync(['reset'], { from: 'user' });
      expect(console.error).toHaveBeenCalledWith(expect.stringContaining('service unreachable'));
      expect(exit).toHaveBeenCalledWith(1);
    });
  });
});
