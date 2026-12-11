import { createHash } from 'node:crypto';
import semver from 'semver';
import { CAPABILITY_KEYS, isUsableKind, modelKind, providersConf, validatePricingSchedule } from '@routerly/shared';
import type { CatalogErrorCause, ModelCapabilities, PriceWindow, ProviderRepo } from '@routerly/shared';

interface IndexJson {
  schemaVersion: number;
  default?: string;
  channels?: Record<string, string>;
  versions?: Record<string, string>; // keys are semver ranges
  providers?: Record<string, {
    createdAt?: string;
    updatedAt?: string;
    checksum?: { sha256?: string };
  }>;
}

export type ProviderCatalog = Record<string, {
  endpoint: string;
  models: Array<{
    id: string;
    /** Absent = price not published (ROUT-547): imported as "price not tracked", never as 0. */
    input?: number;
    output?: number;
    cache?: number;
    cacheWrite?: number;
    contextWindow?: number;
    notes?: string;
    deprecated?: boolean;
    capabilities?: ModelCapabilities;
    /** Body parameters the model rejects (catalog SCHEMA.md); removed before forwarding. */
    stripParams?: string[];
    /** URL of the page documenting each capability value. */
    capabilitySources?: Partial<Record<string, string>>;
    pricingTiers?: Array<{
      metric: string;
      above: number;
      input: number;
      output: number;
      cache?: number;
    }>;
    /** Time-of-day prices (ROUT-1325), in the model's own shape (`inputPerMillion`...): copied as they are. */
    pricingSchedule?: PriceWindow[];
    /** Known usage limits (same shape as a model Limit) with the mandatory `source` of the value. */
    limits?: Array<Record<string, unknown> & { source?: string }>;
  }>;
}>;

const OMNIROUTE_ALIASES = [
  'auto', 'auto/best-chat', 'auto/best-coding', 'auto/best-coding-fast', 'auto/best-fast', 'auto/best-reasoning',
  'auto/coding', 'auto/fast', 'auto/pro-chat', 'auto/pro-coding', 'auto/pro-fast', 'auto/pro-reasoning',
];

// ponytail: built-in because released services reject a provider they do not know, so the shared remote
// catalog must not list it yet; move to Routerly-Providers once every supported release knows `typesafe`.
// Remote entries override it. Price from https://docs.typesafe.ai/models ($0.042 per million input
// tokens, output tokens free; `jev-latest` points to jev-1.14.0, 64k context per request).
const BUILTIN_CATALOG: ProviderCatalog = {
  typesafe: {
    endpoint: providersConf.typesafe.endpoint,
    models: [{
      id: 'jev-latest', input: 0.042, output: 0, contextWindow: 64000,
      notes: 'Jev decision model (alias of the latest stable release). Output tokens are free.',
      capabilities: { decision: true },
    }],
  },
  // OmniRoute (ROUT-616, ROUT-547): endpoint from the shared providers.json. The models are the stable routing
  // aliases of OmniRoute (verified on a live 3.8.54): virtual, so no price and no context window. Specific
  // upstream ids (`ds/...`) depend on the user's OmniRoute and are typed by hand. The remote catalog lists them too, only
  // in the files of 0.6.1 and later (ROUT-876): this copy serves installations without network or on the old file.
  omniroute: {
    endpoint: providersConf.omniroute.endpoint,
    models: OMNIROUTE_ALIASES.map(id => ({ id, notes: 'OmniRoute routing alias: virtual model, price not published.' })),
  },
  // MiniMax (ROUT-975): prices and window from platform.minimax.io (USD per 1M tokens). M3 costs more above 512k input tokens.
  minimax: {
    endpoint: providersConf.minimax.endpoint,
    models: [
      { id: 'MiniMax-M3.1-Flash', input: 0.15, output: 0.6, cache: 0.015, contextWindow: 1000000, notes: 'MiniMax M3.1 Flash: text, image and video input, tool calls.' },
      {
        id: 'MiniMax-M3', input: 0.3, output: 1.2, cache: 0.06, contextWindow: 1000000, notes: 'MiniMax M3: text, image and video input, tool calls.',
        pricingTiers: [{ metric: 'context_tokens', above: 512000, input: 0.6, output: 2.4, cache: 0.12 }],
      },
    ],
  },
};

const KNOWN_FLAGS: ReadonlySet<string> = new Set([...CAPABILITY_KEYS, 'functionCalling']);

/**
 * Trust boundary of the remote catalog: keeps only boolean flags the product knows in `capabilities`
 * and a non-empty string list in `stripParams`; anything else is dropped with a warning.
 */
export function sanitizeCatalog(raw: unknown): ProviderCatalog {
  const catalog = raw as ProviderCatalog;
  for (const [provider, entry] of Object.entries(catalog ?? {})) {
    for (const m of entry?.models ?? []) {
      const where = `[catalog] ${provider}/${m?.id}`;
      const caps = m.capabilities as unknown;
      if (caps !== undefined) {
        if (typeof caps !== 'object' || caps === null || Array.isArray(caps)) {
          console.warn(`${where}: capabilities ignored (not an object)`);
          delete m.capabilities;
        } else {
          const kept: Record<string, boolean> = {};
          for (const [k, v] of Object.entries(caps)) {
            if (KNOWN_FLAGS.has(k) && typeof v === 'boolean') kept[k] = v;
            else console.warn(`${where}: capability "${k}" dropped (${KNOWN_FLAGS.has(k) ? 'not a boolean' : 'unknown flag'})`);
          }
          m.capabilities = kept as ModelCapabilities;
        }
      }
      // Legacy `verified` stamps (ROUT-870, removed in ROUT-938): dropped silently, whatever their shape, so the
      // field never reaches a response (GET /api/providers returns this catalog as it is).
      delete (m as { verified?: unknown }).verified;
      const sp = m.stripParams as unknown;
      if (sp !== undefined) {
        const ok = Array.isArray(sp) && sp.length > 0 && sp.every(x => typeof x === 'string' && x.trim() !== '');
        if (ok) m.stripParams = (sp as string[]).map(x => x.trim());
        else { console.warn(`${where}: stripParams ignored (expected a non-empty list of names)`); delete m.stripParams; }
      }
      if (m.pricingSchedule !== undefined) {
        const issues = validatePricingSchedule({
          inputPerMillion: m.input, outputPerMillion: m.output, pricingTiers: m.pricingTiers as never, pricingSchedule: m.pricingSchedule,
        } as never);
        if (issues.length) { console.warn(`${where}: pricingSchedule ignored (${issues[0]!.message})`); delete m.pricingSchedule; }
      }
    }
  }
  return catalog;
}

const DEFAULT_REPO: ProviderRepo = {
  url: 'https://raw.githubusercontent.com/Inebrio/Routerly-Providers/main/',
  enabled: true,
};

const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const RETRY_TTL_MS = 60 * 1000; // a failed repo is retried after 1 minute, not after 6 hours
const FETCH_TIMEOUT_MS = 10 * 1000;

/** A failed read of a repository; `causes` lists each file that failed, in the order they were tried. */
export class CatalogFetchError extends Error {
  constructor(readonly causes: CatalogErrorCause[]) {
    super(causes.map(describeCause).join('; '));
    this.name = 'CatalogFetchError';
  }
}

/** English text of one cause; the dashboard translates the code instead. */
function describeCause(c: CatalogErrorCause): string {
  switch (c.code) {
    case 'http_error': return `${c.file}: HTTP ${c.status}`;
    case 'timeout': return `${c.file}: timeout`;
    case 'unreachable': return `${c.file}: unreachable`;
    case 'invalid_content': return `${c.file}: invalid JSON`;
    case 'checksum_mismatch': return `${c.file}: checksum mismatch`;
    case 'no_file': return `${c.file}: no file for version ${c.version}`;
  }
}

/** Index answers that mean "no index here": only then is providers.json tried. */
const MISSING_INDEX_STATUS: ReadonlySet<number> = new Set([404, 403, 410]);

/**
 * The one definition of "proposed by the catalog" (sync, catalog routes, import, count): not deprecated, with
 * an official input and output price (0 is a price: subscriptions, free models), and a kind a router can serve.
 * Two exceptions stay without a published price: omniroute's `auto/*` aliases (virtual gateway models) and
 * github-copilot, whose models are those of the account's subscription (cost not tracked, ROUT-655).
 */
export const isProposable = (providerId: string, m: { id: string; deprecated?: boolean; input?: number; output?: number; capabilities?: ModelCapabilities }): boolean => {
  if (m.deprecated) return false;
  // Subscription providers: the account's models carry no per-token price (usage counts against the plan).
  const priced = providerId === 'omniroute' || providerId === 'github-copilot' || providerId === 'openai-oauth' || (m.input !== undefined && m.output !== undefined);
  return priced && isUsableKind(modelKind({ id: m.id, capabilities: m.capabilities }));
};

/** Number of proposable models of one catalog, the count shown as "N models". */
export const countProposable = (catalog: ProviderCatalog): number =>
  Object.entries(catalog).reduce((n, [providerId, entry]) => n + entry.models.filter(m => isProposable(providerId, m)).length, 0);

export interface RepoStatus {
  url: string;
  enabled: boolean;
  resolvedFile: string | null;
  updatedAt: string | null;
  lastChecked: string | null;
  error: string | null;
  /** Proposable models of the last catalog read of this repository; absent when disabled or never read. */
  totalModels?: number;
  /** Why the last read failed, when it did (the dashboard translates these). */
  errorCauses?: CatalogErrorCause[];
}

interface RepoMeta {
  upstreamUpdatedAt: string | null;
  resolvedFile: string;
}

interface FetchResult {
  catalog: ProviderCatalog | null; // null = no change, use cached
  resolvedFile: string;
  changed: boolean;
  upstreamMeta: RepoMeta | null;
}

/** Fetch one file of a repository; any failure is a `CatalogFetchError` with the cause. */
async function download(url: string, file: string): Promise<string> {
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (err) {
    throw new CatalogFetchError([{ code: isTimeout(err) ? 'timeout' : 'unreachable', file }]);
  }
  if (!res.ok) throw new CatalogFetchError([{ code: 'http_error', file, status: res.status }]);
  try {
    return await res.text();
  } catch (err) {
    throw new CatalogFetchError([{ code: isTimeout(err) ? 'timeout' : 'unreachable', file }]);
  }
}

function isTimeout(err: unknown): boolean {
  const name = (err as { name?: string })?.name;
  return name === 'TimeoutError' || name === 'AbortError';
}

function parseJson(text: string, file: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new CatalogFetchError([{ code: 'invalid_content', file }]);
  }
}

class CatalogFetcher {
  private cache: { data: ProviderCatalog; expiresAt: number; checkedAt: string } | null = null;
  private repos: ProviderRepo[] = [DEFAULT_REPO];
  private repoStatus: Map<string, RepoStatus> = new Map();
  private repoMeta: Map<string, RepoMeta> = new Map();
  private repoCatalog: Map<string, ProviderCatalog> = new Map();
  // Last merged catalog, kept across `invalidate` for the readers that must not wait for the network (`peek`).
  private last: ProviderCatalog | null = null;

  // Bumped by setRepos: a get() still fetching the previous repo list must not cache its result
  // (at startup the default repo fetch could otherwise pin the configured repos out of the cache).
  private generation = 0;

  setRepos(repos: ProviderRepo[]): void {
    this.generation++;
    this.repos = repos.length ? repos : [DEFAULT_REPO];
    this.cache = null;
    this.repoStatus.clear();
    this.repoMeta.clear();
    this.repoCatalog.clear();
    this.last = null;
  }

  // Drops only the TTL cache: the next get() re-checks upstream, but repoCatalog/repoMeta stay so a failed
  // fetch (offline GitHub) still serves the previous data instead of the built-in only.
  invalidate(): void {
    this.cache = null;
  }

  getStatus(): RepoStatus[] {
    return this.repos.map(r => {
      const status = this.repoStatus.get(r.url) ?? {
        url: r.url,
        enabled: r.enabled,
        resolvedFile: null,
        updatedAt: null,
        lastChecked: null,
        error: null,
      };
      const cat = r.enabled ? this.repoCatalog.get(r.url) : undefined;
      return cat ? { ...status, totalModels: countProposable(cat) } : status;
    });
  }

  /** The catalog already in memory, possibly stale; null before the first `get`. Never fetches: safe on the request path. */
  peek(): ProviderCatalog | null {
    return this.last;
  }

  async get(routerlyVersion: string): Promise<ProviderCatalog> {
    const now = Date.now();
    if (this.cache && now < this.cache.expiresAt) return this.cache.data;
    const generation = this.generation;

    const checkedAt = new Date().toISOString();
    let failed = false;

    for (const repo of this.repos) {
      if (!repo.enabled) {
        this.repoStatus.set(repo.url, { url: repo.url, enabled: false, resolvedFile: null, updatedAt: null, lastChecked: checkedAt, error: null });
        this.repoCatalog.delete(repo.url);
        continue;
      }
      try {
        const prev = this.repoStatus.get(repo.url);
        const result = await this.fetchRepo(repo, routerlyVersion, this.repoMeta.get(repo.url) ?? null);
        if (result.changed && result.catalog) {
          this.repoCatalog.set(repo.url, result.catalog);
          if (result.upstreamMeta) this.repoMeta.set(repo.url, result.upstreamMeta);
        }
        this.repoStatus.set(repo.url, {
          url: repo.url, enabled: true, resolvedFile: result.resolvedFile,
          updatedAt: result.changed ? (result.upstreamMeta?.upstreamUpdatedAt ?? checkedAt) : (prev?.updatedAt ?? null),
          lastChecked: checkedAt, error: null,
        });
      } catch (err) {
        failed = true;
        const prev = this.repoStatus.get(repo.url);
        const failure: RepoStatus = {
          url: repo.url, enabled: true, resolvedFile: prev?.resolvedFile ?? null, updatedAt: prev?.updatedAt ?? null, lastChecked: checkedAt,
          error: (err as Error).message,
        };
        if (err instanceof CatalogFetchError) failure.errorCauses = err.causes;
        this.repoStatus.set(repo.url, failure);
      }
    }

    // First repo in the list wins on conflict: apply from last to first so earlier rows override
    const merged: ProviderCatalog = { ...BUILTIN_CATALOG };
    for (const repo of [...this.repos].reverse()) {
      const cat = this.repoCatalog.get(repo.url);
      if (cat && repo.enabled) Object.assign(merged, cat);
    }
    if (generation !== this.generation) return this.get(routerlyVersion);
    this.cache = { data: merged, expiresAt: now + (failed ? RETRY_TTL_MS : CACHE_TTL_MS), checkedAt };
    this.last = merged;
    return merged;
  }

  /**
   * Read of one repository: the index, then the file it names. The fallback to `providers.json` runs only when the
   * index is missing (404, 403, 410) or has no file for this version; any other failure of the index is an error.
   * Used by the sync and by the probe (`probe`), so both give the same answer.
   */
  private async fetchRepo(repo: ProviderRepo, routerlyVersion: string, prevMeta: RepoMeta | null): Promise<FetchResult> {
    const base = repo.url.endsWith('/') ? repo.url : repo.url + '/';

    let filePath: string | null = null;
    let indexCause: CatalogErrorCause | null = null;
    let checksumExpected: string | null = null;
    let upstreamUpdatedAt: string | null = null;

    try {
      const parsed = parseJson(await download(base + 'index.json', 'index.json'), 'index.json');
      if (!parsed || typeof parsed !== 'object') throw new CatalogFetchError([{ code: 'invalid_content', file: 'index.json' }]);
      const index = parsed as IndexJson;
      filePath = this.resolveFile(index, routerlyVersion, repo.channel);
      if (filePath) {
        const meta = index.providers?.[filePath];
        checksumExpected = meta?.checksum?.sha256 ?? null;
        upstreamUpdatedAt = meta?.updatedAt ?? null;
      } else {
        indexCause = { code: 'no_file', file: 'index.json', version: routerlyVersion };
      }
    } catch (err) {
      if (!(err instanceof CatalogFetchError) || err.causes.length !== 1) throw err;
      const cause = err.causes[0]!;
      if (cause.code !== 'http_error' || !MISSING_INDEX_STATUS.has(cause.status ?? 0)) throw err;
      indexCause = cause;
    }

    // Skip download if upstream signals no change
    if (
      filePath && upstreamUpdatedAt &&
      prevMeta?.upstreamUpdatedAt === upstreamUpdatedAt &&
      prevMeta?.resolvedFile === filePath &&
      this.repoCatalog.has(repo.url)
    ) {
      return { catalog: null, resolvedFile: filePath, changed: false, upstreamMeta: null };
    }

    if (filePath) {
      const text = await download(base + filePath, filePath);
      return this.loaded(text, filePath, checksumExpected, upstreamUpdatedAt);
    }

    // Fallback: the index is missing or names no file. Both causes are reported when providers.json fails too.
    try {
      const text = await download(base + 'providers.json', 'providers.json');
      return this.loaded(text, 'providers.json', null, null);
    } catch (err) {
      const causes = err instanceof CatalogFetchError ? err.causes : [];
      throw new CatalogFetchError([indexCause!, ...causes]);
    }
  }

  private loaded(text: string, filePath: string, checksumExpected: string | null, upstreamUpdatedAt: string | null): FetchResult {
    if (checksumExpected) {
      const actual = createHash('sha256').update(text).digest('hex');
      if (actual !== checksumExpected) throw new CatalogFetchError([{ code: 'checksum_mismatch', file: filePath }]);
    }
    let catalog: ProviderCatalog;
    try {
      catalog = sanitizeCatalog(parseJson(text, filePath) as ProviderCatalog);
    } catch (err) {
      if (err instanceof CatalogFetchError) throw err;
      throw new CatalogFetchError([{ code: 'invalid_content', file: filePath }]);
    }
    return {
      catalog,
      resolvedFile: filePath,
      changed: true,
      upstreamMeta: { upstreamUpdatedAt, resolvedFile: filePath },
    };
  }

  /**
   * Check that a repository URL serves a catalog the sync can read. Does not touch the cache, the status or the
   * catalog of the repositories in use.
   */
  async probe(url: string, routerlyVersion: string): Promise<{ ok: true } | { ok: false; error: string; errorCauses: CatalogErrorCause[] }> {
    try {
      await this.fetchRepo({ url, enabled: true }, routerlyVersion, null);
      return { ok: true };
    } catch (err) {
      if (err instanceof CatalogFetchError) return { ok: false, error: err.message, errorCauses: err.causes };
      throw err;
    }
  }

  private resolveFile(index: IndexJson, routerlyVersion: string, channelOverride?: string): string | null {
    const ch = channelOverride ?? index.default;
    if (ch && index.channels?.[ch]) return index.channels[ch] ?? null;

    for (const [range, file] of Object.entries(index.versions ?? {})) {
      if (semver.satisfies(routerlyVersion, range)) return file;
    }

    if (index.default && index.channels?.[index.default]) return index.channels[index.default] ?? null;

    return null;
  }
}

export const catalogFetcher = new CatalogFetcher();
