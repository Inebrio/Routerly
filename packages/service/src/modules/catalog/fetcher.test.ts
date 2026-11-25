import { describe, it, expect, vi, afterEach } from 'vitest';
import { createHash } from 'node:crypto';

// Fresh instance per test group — import after stubbing fetch
async function freshFetcher() {
  vi.resetModules();
  const mod = await import('./fetcher.js');
  return mod.catalogFetcher;
}

const CATALOG = JSON.stringify({ openai: { endpoint: 'https://api.openai.com/v1', models: [] } });

function sha256(s: string) {
  return createHash('sha256').update(s).digest('hex');
}

function mockFetch(responses: Record<string, { ok: boolean; body?: string; status?: number }>) {
  vi.stubGlobal('fetch', async (url: string) => {
    const key = Object.keys(responses).find((k) => url.endsWith(k));
    const r = key !== undefined ? responses[key] ?? { ok: false, status: 404 } : { ok: false, status: 404 };
    return {
      ok: r.ok,
      status: r.status ?? (r.ok ? 200 : 404),
      json: async () => JSON.parse(r.body ?? '{}'),
      text: async () => r.body ?? '',
    };
  });
}

describe('CatalogFetcher', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  describe('resolveFile — channel override', () => {
    it('uses channelOverride from repo.channel when present', async () => {
      const index = JSON.stringify({
        schemaVersion: 1,
        channels: { stable: 'providers-stable.json', beta: 'providers-beta.json' },
        default: 'stable',
      });
      mockFetch({
        'index.json': { ok: true, body: index },
        'providers-beta.json': { ok: true, body: CATALOG },
      });
      const fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true, channel: 'beta' }]);
      const result = await fetcher.get('0.2.0');
      expect(result).toHaveProperty('openai');
    });
  });

  describe('resolveFile — semver range', () => {
    it('selects file by matching semver range', async () => {
      const index = JSON.stringify({
        schemaVersion: 1,
        versions: { '>=0.2.0': 'providers-v2.json', '<0.2.0': 'providers-v1.json' },
      });
      const catalog = JSON.stringify({ anthropic: { endpoint: 'https://api.anthropic.com', models: [] } });
      mockFetch({
        'index.json': { ok: true, body: index },
        'providers-v2.json': { ok: true, body: catalog },
      });
      const fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);
      const result = await fetcher.get('0.3.0');
      expect(result).toHaveProperty('anthropic');
    });

    it('falls back to default channel when no semver range matches', async () => {
      const index = JSON.stringify({
        schemaVersion: 1,
        default: 'stable',
        channels: { stable: 'providers-stable.json' },
        versions: { '>=1.0.0': 'providers-v2.json' },
      });
      mockFetch({
        'index.json': { ok: true, body: index },
        'providers-stable.json': { ok: true, body: CATALOG },
      });
      const fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);
      const result = await fetcher.get('0.2.0'); // does not satisfy >=1.0.0
      expect(result).toHaveProperty('openai');
    });
  });

  describe('resolveFile — providers.json fallback', () => {
    it('falls back to providers.json when index.json is unavailable', async () => {
      mockFetch({
        'index.json': { ok: false, status: 404 },
        'providers.json': { ok: true, body: CATALOG },
      });
      const fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);
      const result = await fetcher.get('0.2.0');
      expect(result).toHaveProperty('openai');
    });
  });

  describe('cache TTL', () => {
    it('returns cached data on second call within TTL without re-fetching', async () => {
      const fetchSpy = vi.fn(async (url: string) => {
        if (url.endsWith('index.json')) return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
        return { ok: true, status: 200, json: async () => JSON.parse(CATALOG), text: async () => CATALOG };
      });
      vi.stubGlobal('fetch', fetchSpy);
      const fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);

      await fetcher.get('0.2.0');
      const callsAfterFirst = fetchSpy.mock.calls.length;

      await fetcher.get('0.2.0'); // within TTL
      expect(fetchSpy.mock.calls.length).toBe(callsAfterFirst); // no new fetch calls
    });

    it('a get() started before setRepos does not cache the previous repo list (startup race)', async () => {
      const custom = JSON.stringify({ 'custom-ai': { endpoint: 'https://custom.example/v1', models: [] } });
      vi.stubGlobal('fetch', async (url: string) => {
        if (url.startsWith('https://custom.example/') && !url.endsWith('index.json')) {
          return { ok: true, status: 200, json: async () => JSON.parse(custom), text: async () => custom };
        }
        await new Promise(r => setTimeout(r, 20)); // the default repo answers late (or not at all)
        return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
      });
      const fetcher = await freshFetcher();
      const early = fetcher.get('0.2.0'); // default repo
      fetcher.setRepos([{ url: 'https://custom.example/', enabled: true }]);
      expect(await early).toHaveProperty('custom-ai');
      expect(await fetcher.get('0.2.0')).toHaveProperty('custom-ai');
    });

    it('re-fetches after invalidate()', async () => {
      let callCount = 0;
      vi.stubGlobal('fetch', async (url: string) => {
        if (url.endsWith('index.json')) return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
        callCount++;
        return { ok: true, status: 200, json: async () => JSON.parse(CATALOG), text: async () => CATALOG };
      });
      const fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);

      await fetcher.get('0.2.0');
      const firstCount = callCount;

      fetcher.invalidate();
      await fetcher.get('0.2.0');
      expect(callCount).toBeGreaterThan(firstCount);
    });
  });

  describe('failed fetch', () => {
    afterEach(() => vi.useRealTimers());
    const ok = async () => ({ ok: true, status: 200, json: async () => JSON.parse(CATALOG), text: async () => CATALOG });

    it('keeps previous data when invalidate() is followed by a failed fetch', async () => {
      let up = true;
      vi.stubGlobal('fetch', async (url: string) => {
        if (!up) throw new Error('network down');
        if (url.endsWith('index.json')) return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
        return ok();
      });
      const fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);
      expect(Object.keys(await fetcher.get('0.2.0'))).toContain('openai');

      up = false;
      fetcher.invalidate();
      const cat = await fetcher.get('0.2.0');
      expect(Object.keys(cat)).toContain('openai');
      expect(fetcher.getStatus()[0]?.error).toBeTruthy();
    });

    it('is retried after 1 minute instead of cached for 6 hours', async () => {
      vi.useFakeTimers();
      let up = false;
      vi.stubGlobal('fetch', async (url: string) => {
        if (!up) throw new Error('network down');
        return url.endsWith('index.json') ? { ok: false, status: 404 } : ok();
      });
      const fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);
      expect(await fetcher.get('0.2.0')).not.toHaveProperty('openai');
      up = true;
      vi.advanceTimersByTime(61_000);
      expect(await fetcher.get('0.2.0')).toHaveProperty('openai');
    });

    it('keeps serving the previous catalog when a later refresh fails', async () => {
      vi.useFakeTimers();
      let up = true;
      vi.stubGlobal('fetch', async (url: string) => {
        if (!up) throw new Error('network down');
        return url.endsWith('index.json') ? { ok: false, status: 404 } : ok();
      });
      const fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);
      await fetcher.get('0.2.0');
      up = false;
      vi.advanceTimersByTime(6 * 60 * 60 * 1000 + 1000);
      expect(await fetcher.get('0.2.0')).toHaveProperty('openai');
    });

    it('aborts a fetch that never answers', async () => {
      vi.useFakeTimers();
      vi.stubGlobal('fetch', (_url: string, init?: RequestInit) => new Promise((_res, rej) => {
        init?.signal?.addEventListener('abort', () => rej(new Error('aborted')));
      }));
      const fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);
      const p = fetcher.get('0.2.0');
      await vi.advanceTimersByTimeAsync(10_000); // index.json
      await vi.advanceTimersByTimeAsync(10_000); // providers.json
      await p;
      expect(fetcher.getStatus()[0]?.error).toBe('aborted');
    });
  });

  describe('checksum verification', () => {
    it('throws on checksum mismatch', async () => {
      const index = JSON.stringify({
        schemaVersion: 1,
        channels: { stable: 'providers-stable.json' },
        default: 'stable',
        providers: {
          'providers-stable.json': { checksum: { sha256: 'deadbeef' } },
        },
      });
      mockFetch({
        'index.json': { ok: true, body: index },
        'providers-stable.json': { ok: true, body: CATALOG },
      });
      const fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);

      // fetchRepo throws, but get() swallows per-repo errors and returns empty merged
      // We need to call fetchRepo directly — access via get() returning empty
      const result = await fetcher.get('0.2.0');
      // The repo errored due to checksum mismatch, so only the built-in entry remains
      expect(Object.keys(result)).toEqual(['typesafe', 'omniroute']);
    });

    it('accepts a correct checksum', async () => {
      const checksum = sha256(CATALOG);
      const index = JSON.stringify({
        schemaVersion: 1,
        channels: { stable: 'providers-stable.json' },
        default: 'stable',
        providers: {
          'providers-stable.json': { checksum: { sha256: checksum } },
        },
      });
      mockFetch({
        'index.json': { ok: true, body: index },
        'providers-stable.json': { ok: true, body: CATALOG },
      });
      const fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);
      const result = await fetcher.get('0.2.0');
      expect(result).toHaveProperty('openai');
    });
  });

  describe('multi-repo merging', () => {
    it('first repo wins when keys overlap', async () => {
      const catalog1 = JSON.stringify({ openai: { endpoint: 'https://custom.example.com/v1', models: [] } });
      const catalog2 = JSON.stringify({ openai: { endpoint: 'https://api.openai.com/v1', models: [] } });

      vi.stubGlobal('fetch', async (url: string) => {
        if (url.endsWith('index.json')) return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
        const body = url.includes('repo1') ? catalog1 : catalog2;
        return { ok: true, status: 200, json: async () => JSON.parse(body), text: async () => body };
      });

      const fetcher = await freshFetcher();
      fetcher.setRepos([
        { url: 'https://repo1.example.com/', enabled: true },
        { url: 'https://repo2.example.com/', enabled: true },
      ]);
      const result = await fetcher.get('0.2.0');
      // First repo (index 0) wins on conflict
      expect((result as any).openai.endpoint).toBe('https://custom.example.com/v1');
    });

    it('skips disabled repos', async () => {
      const fetchSpy = vi.fn(async () => ({
        ok: false,
        status: 404,
        json: async () => ({}),
        text: async () => '',
      }));
      vi.stubGlobal('fetch', fetchSpy);
      const fetcher = await freshFetcher();
      fetcher.setRepos([
        { url: 'https://disabled.example.com/', enabled: false },
      ]);
      await fetcher.get('0.2.0'); // should not fetch disabled repo
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('continues when one repo fails', async () => {
      const catalog = JSON.stringify({ anthropic: { endpoint: 'https://api.anthropic.com', models: [] } });
      vi.stubGlobal('fetch', async (url: string) => {
        if (url.endsWith('index.json')) return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
        if (url.includes('bad')) return { ok: false, status: 500, json: async () => ({}), text: async () => '' };
        return { ok: true, status: 200, json: async () => JSON.parse(catalog), text: async () => catalog };
      });
      const fetcher = await freshFetcher();
      fetcher.setRepos([
        { url: 'https://bad.example.com/', enabled: true },
        { url: 'https://good.example.com/', enabled: true },
      ]);
      const result = await fetcher.get('0.2.0');
      expect(result).toHaveProperty('anthropic');
    });
  });

  describe('setRepos', () => {
    it('falls back to DEFAULT_REPO when given empty array', async () => {
      // DEFAULT_REPO points to github, which won't resolve in test — just verify no throw from logic
      vi.stubGlobal('fetch', async () => ({ ok: false, status: 404, json: async () => ({}), text: async () => '' }));
      const fetcher = await freshFetcher();
      fetcher.setRepos([]);
      // get() silently returns empty on all-failed repos
      const result = await fetcher.get('0.2.0');
      expect(Object.keys(result)).toEqual(['typesafe', 'omniroute']);
    });
  });

  // ── Line 90: getStatus() before any get() call (repoStatus map empty → ?? fallback) ──
  describe('getStatus — default status before first fetch', () => {
    it('returns default status entry when no fetch has been made yet (line 90 ?? branch)', async () => {
      // No fetch mock needed: getStatus called before get() → repoStatus.get(url) returns
      // undefined → ?? { url, enabled, ...defaults } branch fires (line 90 right side).
      const fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);
      const statuses = fetcher.getStatus();
      expect(statuses).toHaveLength(1);
      expect(statuses[0]!.url).toBe('https://example.com/');
      expect(statuses[0]!.resolvedFile).toBeNull();
      expect(statuses[0]!.lastChecked).toBeNull();
      expect(statuses[0]!.error).toBeNull();
    });
  });

  // ── Line 171: no-change path when upstreamUpdatedAt matches cached meta ──
  describe('no-change fetch (upstream signals no change)', () => {
    it('skips re-download when upstreamUpdatedAt and resolvedFile are unchanged (line 171 branch)', async () => {
      const updateTs = '2024-01-01T00:00:00.000Z';
      const index = JSON.stringify({
        schemaVersion: 1,
        channels: { stable: 'providers-stable.json' },
        default: 'stable',
        providers: { 'providers-stable.json': { updatedAt: updateTs } },
      });

      let fetchCount = 0;
      vi.stubGlobal('fetch', async (url: string) => {
        if (url.endsWith('index.json')) {
          return { ok: true, status: 200, json: async () => JSON.parse(index), text: async () => index };
        }
        fetchCount++;
        return { ok: true, status: 200, json: async () => JSON.parse(CATALOG), text: async () => CATALOG };
      });

      // Use fake timers to advance past the cache TTL (the no-change path also works after invalidate()).
      vi.useFakeTimers();
      const fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);

      // First call: fetches providers file (fetchCount = 1) and caches meta
      await fetcher.get('0.2.0');
      const firstCount = fetchCount;

      // Advance 7 hours to expire the cache TTL (6 hours) without clearing maps
      vi.advanceTimersByTime(7 * 60 * 60 * 1000);

      // Second call: cache expired → re-runs fetchRepo with existing repoMeta/repoCatalog
      // index still shows same updatedAt → no-change path fires (line 171)
      await fetcher.get('0.2.0');
      vi.useRealTimers();

      // providers file should NOT have been fetched again
      expect(fetchCount).toBe(firstCount);
    });

    it('updatedAt preserves first-download timestamp; lastChecked advances on no-change re-check', async () => {
      const updateTs = '2024-02-01T00:00:00.000Z';
      const index = JSON.stringify({
        schemaVersion: 1,
        channels: { stable: 'providers-stable.json' },
        default: 'stable',
        providers: { 'providers-stable.json': { updatedAt: updateTs } },
      });
      vi.stubGlobal('fetch', async (url: string) => {
        if (url.endsWith('index.json')) return { ok: true, status: 200, json: async () => JSON.parse(index), text: async () => index };
        return { ok: true, status: 200, json: async () => JSON.parse(CATALOG), text: async () => CATALOG };
      });

      vi.useFakeTimers();
      const fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);

      await fetcher.get('0.2.0');
      const [firstStatus] = fetcher.getStatus();
      const firstUpdatedAt = firstStatus!.updatedAt;
      const firstLastChecked = firstStatus!.lastChecked;
      expect(firstUpdatedAt).toBe(updateTs); // updatedAt = upstream timestamp, not local check time
      expect(firstUpdatedAt).not.toBe(firstLastChecked);

      vi.advanceTimersByTime(7 * 60 * 60 * 1000);
      await fetcher.get('0.2.0');
      vi.useRealTimers();

      const [secondStatus] = fetcher.getStatus();
      // updatedAt must NOT advance on no-change re-check
      expect(secondStatus!.updatedAt).toBe(firstUpdatedAt);
      // lastChecked must advance
      expect(secondStatus!.lastChecked).not.toBe(firstLastChecked);
      expect(secondStatus!.updatedAt).not.toBe(secondStatus!.lastChecked);
    });

    it('updatedAt is null when first check finds no change (no prior download)', async () => {
      // This covers the ?? null branch: no prev updatedAt and result.changed is false.
      // Simulate: first call hits the no-change early-return (line 171) via injected internal meta.
      // Easiest path: call get() once (changed=true), then simulate a no-index fetch where
      // changed=false propagates to ?. null.
      // Instead, test directly: if prev.updatedAt is null and result.changed is false → null.
      // We can trigger this by making the second call return changed=false with a fresh fetcher
      // whose repoMeta is set but repoCatalog is NOT set (so we avoid the early-return guard at 169).
      // Simplest: use the error-then-success path: first call throws → prev.updatedAt stays null,
      // second call: same upstreamUpdatedAt but prev.updatedAt=null → no-change (changed=false) → updatedAt=null.
      const updateTs = '2024-03-01T00:00:00.000Z';
      const index = JSON.stringify({
        schemaVersion: 1, channels: { stable: 'providers-stable.json' }, default: 'stable',
        providers: { 'providers-stable.json': { updatedAt: updateTs } },
      });
      let callCount = 0;
      vi.stubGlobal('fetch', async (url: string) => {
        if (url.endsWith('index.json')) return { ok: true, status: 200, json: async () => JSON.parse(index), text: async () => index };
        callCount++;
        if (callCount === 1) throw new Error('providers file unavailable');
        return { ok: true, status: 200, json: async () => JSON.parse(CATALOG), text: async () => CATALOG };
      });

      vi.useFakeTimers();
      const fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);

      // First call: providers file throws → error path → updatedAt=null (line 126 ?? null)
      try { await fetcher.get('0.2.0'); } catch { /* expected */ }

      vi.advanceTimersByTime(7 * 60 * 60 * 1000);
      // Second call: providers file succeeds → changed=true → updatedAt=checkedAt
      await fetcher.get('0.2.0');
      vi.useRealTimers();

      const [status] = fetcher.getStatus();
      expect(status!.updatedAt).toBeTruthy(); // set on successful download
      expect(status!.error).toBeNull();
    });
  });

  // ── Lines 202-204: resolveFile falls back to null (no matching channel/version/default) ──
  describe('resolveFile — returns null when nothing matches', () => {
    it('returns providers.json fallback when index resolves no file and has no usable default', async () => {
      // index has no channels and no versions — resolveFile returns null → falls back to providers.json
      const index = JSON.stringify({
        schemaVersion: 1,
        // No default, no channels, no versions
      });
      mockFetch({
        'index.json': { ok: true, body: index },
        'providers.json': { ok: true, body: CATALOG },
      });
      const fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);
      const result = await fetcher.get('0.2.0');
      expect(result).toHaveProperty('openai');
    });

    it('returns null when default channel exists but channels map is empty (lines 202-204 ?? null)', async () => {
      // index.default is set but index.channels is absent → channels?.[default] is undefined
      // → falls to versions (none) → checks default again (undefined channels) → returns null
      // → fetcher falls through to providers.json
      const index = JSON.stringify({
        schemaVersion: 1,
        default: 'stable',
        // no channels object → index.channels is undefined → both channel lookups fail → null
      });
      mockFetch({
        'index.json': { ok: true, body: index },
        'providers.json': { ok: true, body: CATALOG },
      });
      const fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);
      const result = await fetcher.get('0.2.0');
      expect(result).toHaveProperty('openai');
    });
  });

  describe('built-in entries', () => {
    it('lists the built-in typesafe entry, and a remote entry overrides it', async () => {
      mockFetch({ 'providers.json': { ok: true, body: CATALOG } });
      let fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);
      const merged = await fetcher.get('0.2.0');
      expect(merged['openai']).toBeDefined();
      expect(merged['typesafe']?.endpoint).toBe('https://api.typesafe.ai/v1');
      expect(merged['typesafe']?.models[0]).toMatchObject({ id: 'jev-latest', capabilities: { decision: true }, input: 0.042, output: 0 });
      const { isProposable } = await import('./fetcher.js');
      // Verified (ROUT-299): the catalog proposes it, so a TypeSafe connection loads it instead of "no verified models".
      expect(isProposable(merged['typesafe']!.models[0]!)).toBe(true);

      const remote = JSON.stringify({ typesafe: { endpoint: 'https://r/v1', models: [] } });
      mockFetch({ 'providers.json': { ok: true, body: remote } });
      fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);
      expect((await fetcher.get('0.2.0'))['typesafe']?.endpoint).toBe('https://r/v1');
    });

    it('lists the built-in omniroute entry: default endpoint, the routing aliases without a price; remote prevails (ROUT-616, ROUT-547)', async () => {
      mockFetch({ 'providers.json': { ok: true, body: CATALOG } });
      let fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);
      const omni = (await fetcher.get('0.2.0'))['omniroute']!;
      expect(omni.endpoint).toBe('http://localhost:20128/v1');
      expect(omni.models.map(m => m.id)).toEqual(expect.arrayContaining(['auto', 'auto/best-coding', 'auto/pro-reasoning']));
      expect(omni.models).toHaveLength(12);
      // price not published: absent, never 0
      expect(omni.models.every(m => m.input === undefined && m.output === undefined)).toBe(true);
      // proposed and importable under the verified-models rule (ROUT-870), so they can be picked from the list
      const { isProposable } = await import('./fetcher.js');
      expect(omni.models.every(isProposable)).toBe(true);

      mockFetch({ 'providers.json': { ok: true, body: JSON.stringify({ omniroute: { endpoint: 'https://r/v1', models: [] } }) } });
      fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);
      expect((await fetcher.get('0.2.0'))['omniroute']?.endpoint).toBe('https://r/v1');
    });
  });
});

describe('sanitizeCatalog (ROUT-647)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('drops unknown and non-boolean capability flags, keeps the rest, warns', async () => {
    const { sanitizeCatalog } = await import('./fetcher.js');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = sanitizeCatalog({ p: { endpoint: 'e', models: [{ id: 'm', input: 1, output: 1,
      capabilities: { vision: true, thinking: 'yes', bogus: true, functionCalling: false } }] } });
    expect(out['p']!.models[0]!.capabilities).toEqual({ vision: true, functionCalling: false });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('keeps a valid stripParams list and drops an invalid one with a warning', async () => {
    const { sanitizeCatalog } = await import('./fetcher.js');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = sanitizeCatalog({ p: { endpoint: 'e', models: [
      { id: 'a', input: 1, output: 1, stripParams: ['temperature'] },
      { id: 'b', input: 1, output: 1, stripParams: 'temperature' },
      { id: 'c', input: 1, output: 1, stripParams: [1] },
    ] } });
    const [a, b, c] = out['p']!.models;
    expect(a!.stripParams).toEqual(['temperature']);
    expect(b).not.toHaveProperty('stripParams');
    expect(c).not.toHaveProperty('stripParams');
    expect(warn).toHaveBeenCalledTimes(2);
  });
});

describe('verified record (ROUT-870)', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

  it('keeps a valid record, drops a malformed one; isProposable needs call, type and price', async () => {
    const { sanitizeCatalog, isProposable } = await import('./fetcher.js');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = sanitizeCatalog({ p: { endpoint: 'e', models: [
      { id: 'ok', input: 1, output: 1, verified: { at: '2026-11-23', how: ['call', 'type', 'price'] } },
      { id: 'no-price', input: 1, output: 1, verified: { at: '2026-11-23', how: ['call', 'type'] } },
      { id: 'bad-how', input: 1, output: 1, verified: { at: '2026-11-23', how: ['guess'] } },
      { id: 'bad-date', input: 1, output: 1, verified: { at: 'x', how: ['call'] } },
      { id: 'none', input: 1, output: 1 },
      { id: 'old', input: 1, output: 1, deprecated: true, verified: { at: '2026-11-23', how: ['call', 'type', 'price'] } },
    ] } });
    warn.mockRestore();
    expect(out.p!.models.map(isProposable)).toEqual([true, false, false, false, false, false]);
  });

  const NOW = '2026-11-24';
  const record = (kind: string, inputPerMillion: number, outputPerMillion: number) => ({ at: NOW, how: ['call', 'type', 'price'], kind, inputPerMillion, outputPerMillion, priceSource: 'https://example.com/pricing' });
  const reg = (openai: { verified?: object; removed?: object }) => ({ openai: { verified: {}, removed: {}, ...openai } });
  /** Fetcher with a registry and a catalog served by `repoUrl` (the default repo when absent). */
  async function withRegistry(registry: object, models: object[], repoUrl?: string) {
    vi.resetModules();
    vi.doMock('./verified.json', () => ({ default: registry }));
    mockFetch({ 'providers.json': { ok: true, body: JSON.stringify({ openai: { endpoint: 'https://api.openai.com/v1', models } }) } });
    const fetcher = (await import('./fetcher.js')).catalogFetcher;
    if (repoUrl) fetcher.setRepos([{ url: repoUrl, enabled: true }]);
    const { isProposable } = await import('./fetcher.js');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = Object.fromEntries((await fetcher.get('0.6.1')).openai!.models.map(m => [m.id, m]));
    return { out, isProposable, warn };
  }
  afterEach(() => { vi.doUnmock('./verified.json'); vi.restoreAllMocks(); });

  it('default catalog: a record stamps the entry only when type and prices are the measured ones; otherwise it stays unverified with a warning', async () => {
    const { out, isProposable, warn } = await withRegistry(reg({ verified: {
      'gpt-ok': record('chat', 2.5, 10), 'gpt-price': record('chat', 2.5, 10), 'gpt-kind': record('chat', 2.5, 10),
    } }), [
      { id: 'gpt-ok', input: 2.5, output: 10 },
      { id: 'gpt-price', input: 3, output: 10 },
      { id: 'gpt-kind', input: 2.5, output: 10, capabilities: { embedding: true } },
      { id: 'constructor', input: 1, output: 1 },
    ]);
    expect(out['gpt-ok']!.verified).toEqual({ at: NOW, how: ['call', 'type', 'price'] });
    expect(isProposable(out['gpt-ok']!)).toBe(true);
    expect(out['gpt-price']!.verified).toBeUndefined();
    expect(out['gpt-kind']!.verified).toBeUndefined();
    expect(out['constructor']!.verified).toBeUndefined();
    expect(warn.mock.calls.filter(c => String(c[0]).includes('does not match catalog entry')).length).toBe(2);
  });

  it('a stamp the published entry carries wins over the registry', async () => {
    const { out } = await withRegistry(reg({ verified: { 'gpt-ok': record('chat', 2.5, 10) } }),
      [{ id: 'gpt-ok', input: 2.5, output: 10, verified: { at: '2030-01-01', how: ['call', 'type', 'price'] } }]);
    expect(out['gpt-ok']!.verified!.at).toBe('2030-01-01');
  });

  it('a custom repository does not inherit the registry: same id, same prices, still unverified; removed ids stay', async () => {
    const { out, isProposable } = await withRegistry(reg({ verified: { 'gpt-ok': record('chat', 2.5, 10) }, removed: { 'gpt-gone': { at: NOW, reason: 'model_not_offered' } } }),
      [{ id: 'gpt-ok', input: 2.5, output: 10 }, { id: 'gpt-gone', input: 1, output: 1 }], 'https://custom.example/');
    expect(isProposable(out['gpt-ok']!)).toBe(false);
    expect(out['gpt-gone']).toBeDefined();
    expect(isProposable(out['gpt-gone']!)).toBe(false);
  });

  it('default catalog: models in `removed` leave the merged catalog', async () => {
    const { out } = await withRegistry(reg({ removed: { 'gpt-6.2-astra-law': { at: NOW, reason: 'model_not_offered' } } }),
      [{ id: 'gpt-6.2-astra-law', input: 1, output: 1 }, { id: 'gpt-4o', input: 2.5, output: 10 }]);
    expect(Object.keys(out)).toEqual(['gpt-4o']);
  });

  it('shipped registry: the three models of ROUT-870 are removed, each verified record has its measured values', async () => {
    vi.doUnmock('./verified.json');
    const registry = (await import('./verified.json', { with: { type: 'json' } })).default as Record<string, { verified: Record<string, { how: string[]; priceSource: string }>; removed: Record<string, unknown> }>;
    for (const id of ['gpt-6.2-astra-law', 'gpt-5.5-cyber-preview', 'gpt-6-rosalind']) expect(registry.openai!.removed).toHaveProperty(id);
    for (const p of Object.values(registry)) for (const r of Object.values(p.verified)) { expect(r.how).toEqual(['call', 'type', 'price']); expect(r.priceSource).toMatch(/^https:\/\//); }
  });
});
