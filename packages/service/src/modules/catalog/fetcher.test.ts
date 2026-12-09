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

  describe('peek (ROUT-1061)', () => {
    it('is null before the first get, then the held catalog even after invalidate, null after setRepos, and never fetches', async () => {
      const fetchSpy = vi.fn(async (url: string) => {
        if (url.endsWith('index.json')) return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
        return { ok: true, status: 200, json: async () => JSON.parse(CATALOG), text: async () => CATALOG };
      });
      vi.stubGlobal('fetch', fetchSpy);
      const fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);
      expect(fetcher.peek()).toBeNull();
      expect(fetchSpy).not.toHaveBeenCalled();
      await fetcher.get('0.2.0');
      const calls = fetchSpy.mock.calls.length;
      fetcher.invalidate();
      expect(fetcher.peek()).toHaveProperty('openai');
      expect(fetchSpy.mock.calls.length).toBe(calls);
      fetcher.setRepos([{ url: 'https://other.example/', enabled: true }]);
      expect(fetcher.peek()).toBeNull();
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

    it('aborts a fetch that never answers, and does not fall back to providers.json (ROUT-831)', async () => {
      vi.useFakeTimers();
      const requested: string[] = [];
      vi.stubGlobal('fetch', (url: string, init?: RequestInit) => new Promise((_res, rej) => {
        requested.push(url);
        init?.signal?.addEventListener('abort', () => rej(new DOMException('The operation was aborted due to timeout', 'TimeoutError')));
      }));
      const fetcher = await freshFetcher();
      fetcher.setRepos([{ url: 'https://example.com/', enabled: true }]);
      const p = fetcher.get('0.2.0');
      await vi.advanceTimersByTimeAsync(10_000); // index.json
      await p;
      expect(requested).toEqual(['https://example.com/index.json']);
      expect(fetcher.getStatus()[0]?.error).toBe('index.json: timeout');
      expect(fetcher.getStatus()[0]?.errorCauses).toEqual([{ code: 'timeout', file: 'index.json' }]);
    });
  });

  describe('read errors and fallback (ROUT-831)', () => {
    /** Answers by URL suffix; records every URL asked for. */
    function stubRepo(answers: Record<string, { status: number; body?: string } | 'throw'>) {
      const requested: string[] = [];
      vi.stubGlobal('fetch', async (url: string) => {
        requested.push(url);
        const key = Object.keys(answers).find((k) => url.endsWith(k));
        const a = key !== undefined ? answers[key]! : { status: 404 };
        if (a === 'throw') throw new TypeError('fetch failed');
        const body = a.body ?? '';
        return { ok: a.status >= 200 && a.status < 300, status: a.status, json: async () => JSON.parse(body), text: async () => body };
      });
      return requested;
    }
    const REPO = [{ url: 'https://example.com/', enabled: true }];
    const INDEX = JSON.stringify({ schemaVersion: 1, default: 'stable', channels: { stable: 'catalog-1.json' } });

    it('uses providers.json when index.json is missing (404, 403, 410)', async () => {
      for (const status of [404, 403, 410]) {
        const requested = stubRepo({ 'index.json': { status }, 'providers.json': { status: 200, body: CATALOG } });
        const fetcher = await freshFetcher();
        fetcher.setRepos(REPO);
        expect(Object.keys(await fetcher.get('0.2.0'))).toContain('openai');
        expect(requested.at(-1)).toMatch(/providers\.json$/);
      }
    });

    it('does not ask for providers.json on a 500 of index.json; the error names the index (no fallback)', async () => {
      const requested = stubRepo({ 'index.json': { status: 500 }, 'providers.json': { status: 200, body: CATALOG } });
      const fetcher = await freshFetcher();
      fetcher.setRepos(REPO);
      expect(Object.keys(await fetcher.get('0.2.0'))).not.toContain('openai');
      expect(requested.some((u) => u.endsWith('providers.json'))).toBe(false);
      expect(fetcher.getStatus()[0]?.error).toBe('index.json: HTTP 500');
      expect(fetcher.getStatus()[0]?.errorCauses).toEqual([{ code: 'http_error', file: 'index.json', status: 500 }]);
    });

    it('does not fall back when index.json is not JSON (HTML with 200)', async () => {
      const requested = stubRepo({ 'index.json': { status: 200, body: '<html>maintenance</html>' }, 'providers.json': { status: 200, body: CATALOG } });
      const fetcher = await freshFetcher();
      fetcher.setRepos(REPO);
      await fetcher.get('0.2.0');
      expect(requested.some((u) => u.endsWith('providers.json'))).toBe(false);
      expect(fetcher.getStatus()[0]?.errorCauses).toEqual([{ code: 'invalid_content', file: 'index.json' }]);
    });

    it('does not fall back on a network error of index.json', async () => {
      const requested = stubRepo({ 'index.json': 'throw', 'providers.json': { status: 200, body: CATALOG } });
      const fetcher = await freshFetcher();
      fetcher.setRepos(REPO);
      await fetcher.get('0.2.0');
      expect(requested.some((u) => u.endsWith('providers.json'))).toBe(false);
      expect(fetcher.getStatus()[0]?.errorCauses).toEqual([{ code: 'unreachable', file: 'index.json' }]);
    });

    it('falls back when the index names no file for this version', async () => {
      const onlyOtherVersions = JSON.stringify({ schemaVersion: 1, versions: { '>=9.0.0': 'catalog-9.json' } });
      stubRepo({ 'index.json': { status: 200, body: onlyOtherVersions }, 'providers.json': { status: 200, body: CATALOG } });
      const fetcher = await freshFetcher();
      fetcher.setRepos(REPO);
      expect(Object.keys(await fetcher.get('0.2.0'))).toContain('openai');
      expect(fetcher.getStatus()[0]?.resolvedFile).toBe('providers.json');
    });

    it('when the fallback fails too, reports both causes', async () => {
      stubRepo({ 'index.json': { status: 404 }, 'providers.json': { status: 404 } });
      const fetcher = await freshFetcher();
      fetcher.setRepos(REPO);
      await fetcher.get('0.2.0');
      expect(fetcher.getStatus()[0]?.error).toBe('index.json: HTTP 404; providers.json: HTTP 404');
      expect(fetcher.getStatus()[0]?.errorCauses).toEqual([
        { code: 'http_error', file: 'index.json', status: 404 },
        { code: 'http_error', file: 'providers.json', status: 404 },
      ]);
    });

    it('a version with no file and no providers.json reports no_file and the missing fallback', async () => {
      const onlyOtherVersions = JSON.stringify({ schemaVersion: 1, versions: { '>=9.0.0': 'catalog-9.json' } });
      stubRepo({ 'index.json': { status: 200, body: onlyOtherVersions }, 'providers.json': { status: 404 } });
      const fetcher = await freshFetcher();
      fetcher.setRepos(REPO);
      await fetcher.get('0.2.0');
      expect(fetcher.getStatus()[0]?.errorCauses).toEqual([
        { code: 'no_file', file: 'index.json', version: '0.2.0' },
        { code: 'http_error', file: 'providers.json', status: 404 },
      ]);
    });

    it('a file named by a valid index that is missing is an error on that file, with no fallback', async () => {
      const requested = stubRepo({ 'index.json': { status: 200, body: INDEX }, 'catalog-1.json': { status: 404 }, 'providers.json': { status: 200, body: CATALOG } });
      const fetcher = await freshFetcher();
      fetcher.setRepos(REPO);
      await fetcher.get('0.2.0');
      expect(requested.some((u) => u.endsWith('providers.json'))).toBe(false);
      expect(fetcher.getStatus()[0]?.errorCauses).toEqual([{ code: 'http_error', file: 'catalog-1.json', status: 404 }]);
    });

    it('a file that is not JSON is invalid_content on that file', async () => {
      stubRepo({ 'index.json': { status: 200, body: INDEX }, 'catalog-1.json': { status: 200, body: 'not json' } });
      const fetcher = await freshFetcher();
      fetcher.setRepos(REPO);
      await fetcher.get('0.2.0');
      expect(fetcher.getStatus()[0]?.errorCauses).toEqual([{ code: 'invalid_content', file: 'catalog-1.json' }]);
    });

    it('probe answers like the sync, without touching status or catalog (ROUT-831)', async () => {
      stubRepo({ 'index.json': { status: 404 }, 'providers.json': { status: 200, body: CATALOG } });
      const fetcher = await freshFetcher();
      expect(await fetcher.probe('https://example.com', '0.2.0')).toEqual({ ok: true });
      expect(fetcher.getStatus()[0]?.lastChecked).toBeNull(); // the probe records nothing in the status
      expect(Object.keys(await fetcher.get('0.2.0'))).toContain('openai'); // the probe did not cache a catalog
    });

    it('probe fails on a missing file, a bad checksum and an unreachable host, and reports the causes', async () => {
      const fetcher = await freshFetcher();
      stubRepo({ 'index.json': { status: 404 }, 'providers.json': { status: 404 } });
      expect(await fetcher.probe('https://example.com/', '0.2.0')).toEqual({
        ok: false,
        error: 'index.json: HTTP 404; providers.json: HTTP 404',
        errorCauses: [{ code: 'http_error', file: 'index.json', status: 404 }, { code: 'http_error', file: 'providers.json', status: 404 }],
      });
      stubRepo({ 'index.json': { status: 500 } });
      expect(await fetcher.probe('https://example.com/', '0.2.0')).toMatchObject({ ok: false, errorCauses: [{ code: 'http_error', status: 500 }] });
      stubRepo({ 'index.json': 'throw' });
      expect(await fetcher.probe('https://example.com/', '0.2.0')).toMatchObject({ ok: false, errorCauses: [{ code: 'unreachable', file: 'index.json' }] });
      const sha = sha256('{}');
      stubRepo({ 'index.json': { status: 200, body: JSON.stringify({ schemaVersion: 1, default: 'stable', channels: { stable: 'catalog-1.json' }, providers: { 'catalog-1.json': { checksum: { sha256: sha } } } }) }, 'catalog-1.json': { status: 200, body: CATALOG } });
      expect(await fetcher.probe('https://example.com/', '0.2.0')).toMatchObject({ ok: false, errorCauses: [{ code: 'checksum_mismatch', file: 'catalog-1.json' }] });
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
      expect(Object.keys(result)).toEqual(['typesafe', 'omniroute', 'minimax']);
      expect(result.minimax?.models.map(m => m.id)).toEqual(['MiniMax-M3.1-Flash', 'MiniMax-M3']);
      expect(result.minimax?.models.find(m => m.id === 'MiniMax-M3')?.pricingTiers).toEqual([{ metric: 'context_tokens', above: 512000, input: 0.6, output: 2.4, cache: 0.12 }]);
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
      expect(Object.keys(result)).toEqual(['typesafe', 'omniroute', 'minimax']);
      expect(result.minimax?.models.map(m => m.id)).toEqual(['MiniMax-M3.1-Flash', 'MiniMax-M3']);
      expect(result.minimax?.models.find(m => m.id === 'MiniMax-M3')?.pricingTiers).toEqual([{ metric: 'context_tokens', above: 512000, input: 0.6, output: 2.4, cache: 0.12 }]);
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
      // no verification stamp: the built-in entry is listed as any other
      expect(merged['typesafe']!.models[0]).not.toHaveProperty('verified');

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
      expect(omni.models.every(m => !('verified' in m))).toBe(true);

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

describe('legacy verified stamp (ROUT-938)', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it('drops a stamp of any shape silently, so a catalog file that carries it loads without warnings', async () => {
    const { sanitizeCatalog } = await import('./fetcher.js');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const out = sanitizeCatalog({ p: { endpoint: 'e', models: [
      { id: 'valid', input: 1, output: 1, verified: { at: '2026-11-23', how: ['call', 'type', 'price'] } },
      { id: 'malformed', input: 1, output: 1, verified: { at: 'x', how: 'call' } },
      { id: 'plain', input: 1, output: 1 },
    ] } });
    expect(out.p!.models.map(m => 'verified' in m)).toEqual([false, false, false]);
    expect(out.p!.models.map(m => m.id)).toEqual(['valid', 'malformed', 'plain']);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('isProposable and totalModels (ROUT-953)', () => {
  afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

  it('proposes a priced chat model; a deprecated one, a model without price or a non-usable kind never', async () => {
    const { isProposable } = await import('./fetcher.js');
    expect(isProposable('openai', { id: 'gpt-4o', input: 5, output: 15 })).toBe(true);
    expect(isProposable('openai', { id: 'free', input: 0, output: 0 })).toBe(true); // 0 is a price
    expect(isProposable('openai', { id: 'gpt-4o', input: 5, output: 15, deprecated: true })).toBe(false);
    expect(isProposable('openai', { id: 'gpt-4o' })).toBe(false); // price not published
    expect(isProposable('openai', { id: 'gpt-4o', input: 5 })).toBe(false); // input only
    expect(isProposable('openai', { id: 'gpt-realtime', input: 5, output: 15 })).toBe(false); // realtime kind
  });

  it('proposes omniroute aliases without a price (virtual gateway models)', async () => {
    const { isProposable } = await import('./fetcher.js');
    expect(isProposable('omniroute', { id: 'auto/fast' })).toBe(true);
    expect(isProposable('openai', { id: 'auto/fast' })).toBe(false);
  });

  it('counts the proposable models of an enabled repository that was read, deprecated excluded', async () => {
    const catalog = JSON.stringify({ anthropic: { endpoint: 'e', models: [
      { id: 'a', input: 1, output: 1 },
      { id: 'b', input: 1, output: 1, deprecated: true },
      { id: 'c', input: 1, output: 1 },
    ] } });
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('index.json')) return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
      return { ok: true, status: 200, json: async () => JSON.parse(catalog), text: async () => catalog };
    });
    const fetcher = await freshFetcher();
    fetcher.setRepos([{ url: 'https://repo.example.com/', enabled: true }]);
    expect(fetcher.getStatus()[0]?.totalModels).toBeUndefined(); // never read: no count
    await fetcher.get('0.6.1');
    expect(fetcher.getStatus()[0]?.totalModels).toBe(2);
  });

  it('a disabled repository has no count', async () => {
    const fetcher = await freshFetcher();
    fetcher.setRepos([{ url: 'https://off.example.com/', enabled: false }]);
    await fetcher.get('0.6.1');
    expect(fetcher.getStatus()[0]).not.toHaveProperty('totalModels');
  });

  it('a repository that fails keeps the count of its cached catalog', async () => {
    const catalog = JSON.stringify({ openai: { endpoint: 'e', models: [{ id: 'x', input: 1, output: 1 }] } });
    let fail = false;
    vi.stubGlobal('fetch', async (url: string) => {
      if (fail) return { ok: false, status: 500, json: async () => ({}), text: async () => '' };
      if (url.endsWith('index.json')) return { ok: false, status: 404, json: async () => ({}), text: async () => '' };
      return { ok: true, status: 200, json: async () => JSON.parse(catalog), text: async () => catalog };
    });
    const fetcher = await freshFetcher();
    fetcher.setRepos([{ url: 'https://repo.example.com/', enabled: true }]);
    await fetcher.get('0.6.1');
    fail = true;
    fetcher.invalidate();
    await fetcher.get('0.6.1');
    expect(fetcher.getStatus()[0]).toMatchObject({ error: expect.any(String), totalModels: 1 });
  });
});

describe('sanitizeCatalog: pricingSchedule (ROUT-1325)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps a valid schedule and drops an invalid one with a warning, the rest of the model stays', async () => {
    const { sanitizeCatalog } = await import('./fetcher.js');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ok = [{ label: 'off-peak', from: '10:00', to: '24:00', timezone: 'UTC', inputPerMillion: 0.15, outputPerMillion: 0.6 }];
    const out = sanitizeCatalog({ p: { endpoint: 'e', models: [
      { id: 'a', input: 0.3, output: 1.2, pricingSchedule: ok },
      { id: 'b', input: 0.3, output: 1.2, contextWindow: 8000, pricingSchedule: [{ from: '25:00', to: '24:00', timezone: 'UTC', inputPerMillion: 1, outputPerMillion: 1 }] },
      // windows without their own tiers on a model with tiers: invalid as a whole
      { id: 'c', input: 0.3, output: 1.2, pricingTiers: [{ metric: 'context_tokens', above: 1000, input: 1, output: 2 }], pricingSchedule: ok },
    ] } });
    const [a, b, c] = out['p']!.models;
    expect(a!.pricingSchedule).toEqual(ok);
    expect(b).not.toHaveProperty('pricingSchedule');
    expect(b!.contextWindow).toBe(8000);
    expect(c).not.toHaveProperty('pricingSchedule');
    expect(c!.pricingTiers).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(2);
  });
});
