import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { makeCatalogCommand } from './catalog.js';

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

import { api } from '../api.js';

const mockApi = vi.mocked(api);

afterEach(() => vi.clearAllMocks());

// ── repos list ────────────────────────────────────────────────────────────────

describe('catalog repos list', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('prints table with repos', async () => {
    mockApi.mockResolvedValueOnce({ providerRepos: [
      { url: 'https://example.com/repo', channel: 'stable', enabled: true },
    ]});
    const cmd = makeCatalogCommand();
    await cmd.parseAsync(['node', 'routerly', 'repos', 'list']);
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/settings');
    expect(console.log).toHaveBeenCalled();
  });

  it('renders empty string for channel when channel is absent', async () => {
    // Covers the r.channel ?? '' branch (line 39) — repo has no channel field
    mockApi.mockResolvedValueOnce({ providerRepos: [
      { url: 'https://example.com/no-channel', enabled: false },
    ]});
    const cmd = makeCatalogCommand();
    await cmd.parseAsync(['node', 'routerly', 'repos', 'list']);
    expect(console.log).toHaveBeenCalled();
  });

  it('prints message when empty', async () => {
    mockApi.mockResolvedValueOnce({ providerRepos: [] });
    const cmd = makeCatalogCommand();
    await cmd.parseAsync(['node', 'routerly', 'repos', 'list']);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('No catalog repositories'));
  });

  it('handles missing providerRepos key', async () => {
    mockApi.mockResolvedValueOnce({});
    const cmd = makeCatalogCommand();
    await cmd.parseAsync(['node', 'routerly', 'repos', 'list']);
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('No catalog repositories'));
  });

  it('outputs JSON with --json flag', async () => {
    const repos = [{ url: 'https://example.com/repo', enabled: true }];
    mockApi.mockResolvedValueOnce({ providerRepos: repos });
    const cmd = makeCatalogCommand();
    await cmd.parseAsync(['node', 'routerly', 'repos', 'list', '--json']);
    expect(console.log).toHaveBeenCalledWith(JSON.stringify(repos, null, 2));
  });

  it('exits 1 on API error', async () => {
    mockApi.mockRejectedValueOnce(new Error('Network error'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const cmd = makeCatalogCommand();
    await expect(cmd.parseAsync(['node', 'routerly', 'repos', 'list'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});

// ── repos add ─────────────────────────────────────────────────────────────────

describe('catalog repos add', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('rejects a non-http(s) URL without calling the API (ROUT-442)', async () => {
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
    const cmd = makeCatalogCommand();
    await expect(cmd.parseAsync(['node', 'routerly', 'repos', 'add', 'ftp://x/'])).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
    expect(mockApi).not.toHaveBeenCalled();
    exit.mockRestore();
  });

  it('adds a new repo', async () => {
    mockApi
      .mockResolvedValueOnce({ providerRepos: [] })   // GET
      .mockResolvedValueOnce({});                      // PUT
    const cmd = makeCatalogCommand();
    await cmd.parseAsync(['node', 'routerly', 'repos', 'add', 'https://example.com/repo']);
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/settings', {
      providerRepos: [{ url: 'https://example.com/repo', enabled: true }],
    });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Added: https://example.com/repo'));
  });

  it('adds with --channel', async () => {
    mockApi
      .mockResolvedValueOnce({ providerRepos: [] })
      .mockResolvedValueOnce({});
    const cmd = makeCatalogCommand();
    await cmd.parseAsync(['node', 'routerly', 'repos', 'add', 'https://example.com/repo', '--channel', 'stable']);
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/settings', {
      providerRepos: [{ url: 'https://example.com/repo', channel: 'stable', enabled: true }],
    });
  });

  it('exits 1 if URL already exists', async () => {
    mockApi.mockResolvedValueOnce({ providerRepos: [{ url: 'https://example.com/repo', enabled: true }] });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const cmd = makeCatalogCommand();
    await expect(
      cmd.parseAsync(['node', 'routerly', 'repos', 'add', 'https://example.com/repo'])
    ).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('already exists'));
  });
});

// ── repos remove ──────────────────────────────────────────────────────────────

describe('catalog repos remove', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('removes existing repo', async () => {
    mockApi
      .mockResolvedValueOnce({ providerRepos: [{ url: 'https://example.com/repo', enabled: true }] })
      .mockResolvedValueOnce({});
    const cmd = makeCatalogCommand();
    await cmd.parseAsync(['node', 'routerly', 'repos', 'remove', 'https://example.com/repo']);
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/settings', { providerRepos: [] });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Removed'));
  });

  it('exits 1 when URL not found', async () => {
    mockApi.mockResolvedValueOnce({ providerRepos: [] });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const cmd = makeCatalogCommand();
    await expect(
      cmd.parseAsync(['node', 'routerly', 'repos', 'remove', 'https://missing.com/repo'])
    ).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('not found'));
  });
});

// ── repos enable / disable ────────────────────────────────────────────────────

describe('catalog repos enable', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('sets enabled=true', async () => {
    mockApi
      .mockResolvedValueOnce({ providerRepos: [{ url: 'https://example.com/repo', enabled: false }] })
      .mockResolvedValueOnce({});
    const cmd = makeCatalogCommand();
    await cmd.parseAsync(['node', 'routerly', 'repos', 'enable', 'https://example.com/repo']);
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/settings', {
      providerRepos: [{ url: 'https://example.com/repo', enabled: true }],
    });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Enabled'));
  });

  it('exits 1 when URL not found', async () => {
    mockApi.mockResolvedValueOnce({ providerRepos: [] });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const cmd = makeCatalogCommand();
    await expect(
      cmd.parseAsync(['node', 'routerly', 'repos', 'enable', 'https://missing.com'])
    ).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});

describe('catalog repos disable', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('sets enabled=false', async () => {
    mockApi
      .mockResolvedValueOnce({ providerRepos: [{ url: 'https://example.com/repo', enabled: true }] })
      .mockResolvedValueOnce({});
    const cmd = makeCatalogCommand();
    await cmd.parseAsync(['node', 'routerly', 'repos', 'disable', 'https://example.com/repo']);
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/settings', {
      providerRepos: [{ url: 'https://example.com/repo', enabled: false }],
    });
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Disabled'));
  });

  it('exits 1 when URL not found', async () => {
    mockApi.mockResolvedValueOnce({ providerRepos: [] });
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const cmd = makeCatalogCommand();
    await expect(
      cmd.parseAsync(['node', 'routerly', 'repos', 'disable', 'https://missing.com'])
    ).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});

// ── refresh ───────────────────────────────────────────────────────────────────

describe('catalog refresh', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('POSTs to /api/catalog/refresh and prints success', async () => {
    mockApi.mockResolvedValueOnce({ ok: true });
    const cmd = makeCatalogCommand();
    await cmd.parseAsync(['node', 'routerly', 'refresh']);
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/catalog/refresh');
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Catalog cache refreshed'));
  });

  const status = [
    { url: 'https://a.example/', enabled: true, resolvedFile: 'v1.json', updatedAt: null, lastChecked: '2026-11-18T10:00:00Z', error: null },
    { url: 'https://b.example/', enabled: true, resolvedFile: null, updatedAt: null, lastChecked: '2026-11-18T10:00:00Z', error: 'HTTP 404' },
  ];

  it('prints one line per repository with its state (ROUT-633)', async () => {
    mockApi.mockResolvedValueOnce(status);
    await makeCatalogCommand().parseAsync(['node', 'routerly', 'refresh']);
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/a\.example.*ok/));
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/b\.example.*error: HTTP 404/));
  });

  it('--json prints the repository status as returned by the API (ROUT-633)', async () => {
    mockApi.mockResolvedValueOnce(status);
    await makeCatalogCommand().parseAsync(['node', 'routerly', 'refresh', '--json']);
    expect(JSON.parse(vi.mocked(console.log).mock.calls[0]![0] as string)).toEqual(status);
  });

  it('status shows URL, state and last check of each repository, with no model count (ROUT-938)', async () => {
    mockApi.mockResolvedValueOnce([{ ...status[0], lastChecked: '2026-11-24T10:00:00.000Z' }]);
    await makeCatalogCommand().parseAsync(['node', 'routerly', 'status']);
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/catalog/status');
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/a\.example.*checked 2026-11-24T10:00:00\.000Z$/));
    expect(vi.mocked(console.log).mock.calls.flat().join('\n')).not.toMatch(/verified/i);
  });

  it('status shows "N models" of a read repository, singular for one (ROUT-953)', async () => {
    mockApi.mockResolvedValueOnce([
      { ...status[0], totalModels: 12 },
      { ...status[0], url: 'https://c.example/', totalModels: 1 },
    ]);
    await makeCatalogCommand().parseAsync(['node', 'routerly', 'status']);
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/a\.example\/  ok  12 models  checked/));
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/c\.example\/  ok  1 model  checked/));
  });

  it('refresh shows "N models" too, and nothing when the repository has no count (ROUT-953)', async () => {
    mockApi.mockResolvedValueOnce([{ ...status[0], totalModels: 3 }, { ...status[1], error: 'HTTP 404' }]);
    await makeCatalogCommand().parseAsync(['node', 'routerly', 'refresh']);
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/a\.example\/  ok  3 models$/));
    expect(console.log).toHaveBeenCalledWith(expect.stringMatching(/b\.example\/  error: HTTP 404$/));
  });

  it('exits 1 on API error', async () => {
    mockApi.mockRejectedValueOnce(new Error('Connection refused'));
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    const cmd = makeCatalogCommand();
    await expect(cmd.parseAsync(['node', 'routerly', 'refresh'])).rejects.toThrow('exit');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});

// ── repos probe / edit / move ─────────────────────────────────────────────────

describe('catalog repos probe/edit/move', () => {
  const A = { url: 'https://a.example/', enabled: true, channel: 'stable' };
  const B = { url: 'https://b.example/', enabled: false };
  const C = { url: 'https://c.example/', enabled: true };
  let exit: ReturnType<typeof vi.spyOn>;
  const run = (...a: string[]) => makeCatalogCommand().parseAsync(['node', 'routerly', 'repos', ...a]);
  const put = () => mockApi.mock.calls.find(c => c[0] === 'PUT')?.[2] as { providerRepos: { url: string }[] } | undefined;

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);
  });
  afterEach(() => exit.mockRestore());

  it('probe ok', async () => {
    mockApi.mockResolvedValueOnce({ ok: true });
    await run('probe', 'https://a.example/');
    expect(mockApi).toHaveBeenCalledWith('GET', '/api/catalog/probe?url=' + encodeURIComponent('https://a.example/'));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('ok'));
  });

  it('probe failure exits 1', async () => {
    mockApi.mockResolvedValueOnce({ ok: false, error: 'HTTP 404' });
    await expect(run('probe', 'https://a.example/')).rejects.toThrow('exit');
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('error: HTTP 404'));
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('probe --json prints the causes of the failure (ROUT-831)', async () => {
    mockApi.mockResolvedValueOnce({ ok: false, error: 'index.json: HTTP 500', errorCauses: [{ code: 'http_error', file: 'index.json', status: 500 }] });
    await expect(run('probe', 'https://a.example/', '--json')).rejects.toThrow('exit');
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"errorCauses"'));
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining('"code": "http_error"'));
  });

  it('probe rejects non-http url without calling the API', async () => {
    await expect(run('probe', 'ftp://x')).rejects.toThrow('exit');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('edit changes url and keeps position/enabled', async () => {
    mockApi.mockResolvedValueOnce({ providerRepos: [{ ...A }, { ...B }] }).mockResolvedValueOnce({});
    await run('edit', 'https://a.example/', '--url', 'https://n.example/');
    expect(put()?.providerRepos).toEqual([{ url: 'https://n.example/', enabled: true, channel: 'stable' }, B]);
  });

  it('edit --clear-channel removes channel', async () => {
    mockApi.mockResolvedValueOnce({ providerRepos: [{ ...A }] }).mockResolvedValueOnce({});
    await run('edit', 'https://a.example/', '--clear-channel');
    expect(put()?.providerRepos).toEqual([{ url: 'https://a.example/', enabled: true }]);
  });

  it('edit errors: nothing to change, duplicate, not found, bad url', async () => {
    await expect(run('edit', 'https://a.example/')).rejects.toThrow('exit');
    await expect(run('edit', 'https://a.example/', '--url', 'nope')).rejects.toThrow('exit');
    mockApi.mockResolvedValueOnce({ providerRepos: [{ ...A }, { ...B }] });
    await expect(run('edit', 'https://a.example/', '--url', 'https://b.example/')).rejects.toThrow('exit');
    mockApi.mockResolvedValueOnce({ providerRepos: [{ ...A }] });
    await expect(run('edit', 'https://zzz/', '--channel', 'x')).rejects.toThrow('exit');
    expect(put()).toBeUndefined();
  });

  it.each([
    [['--to', '3'], 'https://a.example/', ['b', 'c', 'a']],
    [['--last'], 'https://a.example/', ['b', 'c', 'a']],
    [['--first'], 'https://c.example/', ['c', 'a', 'b']],
    [['--up'], 'https://c.example/', ['a', 'c', 'b']],
    [['--down'], 'https://a.example/', ['b', 'a', 'c']],
  ])('move %j', async (flags, url, order) => {
    mockApi.mockResolvedValueOnce({ providerRepos: [{ ...A }, { ...B }, { ...C }] }).mockResolvedValueOnce({});
    await run('move', url, ...flags);
    expect(put()?.providerRepos.map(r => r.url[8])).toEqual(order);
  });

  it('move to same position still calls the service (permission enforced server-side)', async () => {
    mockApi.mockResolvedValueOnce({ providerRepos: [{ ...A }, { ...B }] }).mockResolvedValueOnce({});
    await run('move', 'https://a.example/', '--up');
    expect(put()?.providerRepos.map(r => r.url[8])).toEqual(['a', 'b']);
  });

  it('move with a refused write (viewer) exits 1 even when position is unchanged', async () => {
    mockApi.mockResolvedValueOnce({ providerRepos: [{ ...A }, { ...B }] }).mockRejectedValueOnce(new Error('Required permission: settings:write'));
    await expect(run('move', 'https://a.example/', '--first')).rejects.toThrow('exit');
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('move errors: no/many flags, bad position, not found', async () => {
    await expect(run('move', 'https://a.example/')).rejects.toThrow('exit');
    await expect(run('move', 'https://a.example/', '--up', '--down')).rejects.toThrow('exit');
    mockApi.mockResolvedValueOnce({ providerRepos: [{ ...A }] });
    await expect(run('move', 'https://a.example/', '--to', '5')).rejects.toThrow('exit');
    mockApi.mockResolvedValueOnce({ providerRepos: [{ ...A }] });
    await expect(run('move', 'https://zzz/', '--first')).rejects.toThrow('exit');
    expect(put()).toBeUndefined();
  });
});
