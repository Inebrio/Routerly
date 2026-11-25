import { createHash } from 'node:crypto';
import semver from 'semver';
import { CAPABILITY_KEYS, CATALOG_VERIFICATION_KINDS, isVerifiedCatalogModel, modelKind, providersConf } from '@routerly/shared';
import type { ModelCapabilities, ModelKind, ProviderRepo } from '@routerly/shared';
import VERIFIED_REGISTRY from './verified.json' with { type: 'json' };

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
    /** Verification record (ROUT-870): only models with it are proposed and imported. */
    verified?: { at: string; how: string[] };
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
    /** Known usage limits (same shape as a model Limit) with the mandatory `source` of the value. */
    limits?: Array<Record<string, unknown> & { source?: string }>;
  }>;
}>;

const OMNIROUTE_ALIASES = [
  'auto', 'auto/best-chat', 'auto/best-coding', 'auto/best-coding-fast', 'auto/best-fast', 'auto/best-reasoning',
  'auto/coding', 'auto/fast', 'auto/pro-chat', 'auto/pro-coding', 'auto/pro-fast', 'auto/pro-reasoning',
];

// Verification of the aliases (ROUT-870 rule, ROUT-547): call = `auto` answered on a live OmniRoute 3.8.52 (16/11); type =
// chat completions; price = OmniRoute publishes none for a virtual alias, so "no price" is the checked price. Whether an
// alias answers depends on the combos configured in the user's OmniRoute: Test on the model tells (QUALITY-DEBT).
const OMNIROUTE_VERIFIED = { at: '2026-11-16', how: ['call', 'type', 'price'] };

// ponytail: built-in because released services reject a provider they do not know, so the shared remote
// catalog must not list it yet; move to Routerly-Providers once every supported release knows `typesafe`.
// Remote entries override it. Verified like the default catalog (ROUT-870), or the catalog would not propose it:
// real call (model test, type `decision`) and price of https://docs.typesafe.ai/models ($0.042 per million input
// tokens, output tokens free; `jev-latest` points to jev-1.14.0, 64k context per request).
const BUILTIN_CATALOG: ProviderCatalog = {
  typesafe: {
    endpoint: providersConf.typesafe.endpoint,
    models: [{
      id: 'jev-latest', input: 0.042, output: 0, contextWindow: 64000,
      notes: 'Jev decision model (alias of the latest stable release). Output tokens are free.',
      capabilities: { decision: true },
      verified: { at: '2026-11-25', how: ['call', 'type', 'price'] },
    }],
  },
  // OmniRoute (ROUT-616, ROUT-547): endpoint from the shared providers.json. The models are the stable routing
  // aliases of OmniRoute (verified on a live 3.8.54): virtual, so no price and no context window. Specific
  // upstream ids (`ds/...`) depend on the user's OmniRoute and are typed by hand. Same reason as typesafe for not
  // being in the remote catalog yet: 0.6.0 services do not know the provider (publication: ROUT-876).
  omniroute: {
    endpoint: providersConf.omniroute.endpoint,
    models: OMNIROUTE_ALIASES.map(id => ({ id, notes: 'OmniRoute routing alias: virtual model, price not published.', verified: OMNIROUTE_VERIFIED })),
  },
};

/** A model the catalog proposes and imports (see isVerifiedCatalogModel). Tracking of models already imported ignores this. */
export const isProposable = (m: ProviderCatalog[string]['models'][number]): boolean => isVerifiedCatalogModel(m);

/**
 * What a verification run measured for one model (ROUT-870). The stamp is valid only for these values:
 * it applies to a catalog entry of the same type and the same prices, never to anything else.
 */
export interface VerificationRecord {
  at: string;
  how: string[];
  kind: ModelKind;
  inputPerMillion: number;
  outputPerMillion: number;
  /** URL of the official price list the prices were read from. */
  priceSource: string;
}
export interface ProviderRegistry {
  verified: Record<string, VerificationRecord>;
  /** Models the provider no longer serves: 404 on a real call AND absent from the provider's own list. */
  removed: Record<string, { at: string; reason: string }>;
}
/** The default catalog's entry for a provider with the registry applied: removed models out, matching records stamped. */
function applyRegistry(provider: string, entry: ProviderCatalog[string], quiet = false): ProviderCatalog[string] {
  const reg = REGISTRY[provider];
  if (!reg || !Array.isArray(entry?.models)) return entry;
  // copy, never mutate the cached repo catalog
  return { ...entry, models: entry.models.flatMap(m => {
    if (m.verified) return [m]; // a stamp the published catalog carries wins over the registry
    if (Object.hasOwn(reg.removed, m.id)) return [];
    const rec = Object.hasOwn(reg.verified, m.id) ? reg.verified[m.id] : undefined;
    if (!rec) return [m];
    if (rec.kind !== modelKind(m) || rec.inputPerMillion !== m.input || rec.outputPerMillion !== m.output) {
      if (!quiet) console.warn(`[catalog] ${provider}/${m.id}: verification record does not match catalog entry (type or price changed), model stays unverified`);
      return [m];
    }
    return [{ ...m, verified: { at: rec.at, how: rec.how } }];
  }) };
}

/** Registry shipped with the product (written by `npm run verify:catalog -- --registry`): it describes only the default catalog. */
// ponytail: tied to the release until the published catalog carries the stamps (ROUT-884); then it is emptied.
const REGISTRY: Record<string, ProviderRegistry> = VERIFIED_REGISTRY as Record<string, ProviderRegistry>;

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
      const v = m.verified as unknown;
      if (v !== undefined) {
        const o = v as { at?: unknown; how?: unknown };
        const ok = typeof v === 'object' && v !== null && typeof o.at === 'string' && !Number.isNaN(Date.parse(o.at))
          && Array.isArray(o.how) && o.how.length > 0 && o.how.every(h => (CATALOG_VERIFICATION_KINDS as readonly string[]).includes(h as string));
        if (!ok) { console.warn(`${where}: verified ignored (expected {at: date, how: call|type|price[]})`); delete m.verified; }
      }
      const sp = m.stripParams as unknown;
      if (sp !== undefined) {
        const ok = Array.isArray(sp) && sp.length > 0 && sp.every(x => typeof x === 'string' && x.trim() !== '');
        if (ok) m.stripParams = (sp as string[]).map(x => x.trim());
        else { console.warn(`${where}: stripParams ignored (expected a non-empty list of names)`); delete m.stripParams; }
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

export interface RepoStatus {
  url: string;
  enabled: boolean;
  resolvedFile: string | null;
  updatedAt: string | null;
  lastChecked: string | null;
  error: string | null;
  /** Non-deprecated models of the repository and how many of them are verified; null `verifiedAt` = none. */
  totalModels?: number;
  verifiedModels?: number;
  verifiedAt?: string | null;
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

class CatalogFetcher {
  private cache: { data: ProviderCatalog; expiresAt: number; checkedAt: string } | null = null;
  private repos: ProviderRepo[] = [DEFAULT_REPO];
  private repoStatus: Map<string, RepoStatus> = new Map();
  private repoMeta: Map<string, RepoMeta> = new Map();
  private repoCatalog: Map<string, ProviderCatalog> = new Map();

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
  }

  // Drops only the TTL cache: the next get() re-checks upstream, but repoCatalog/repoMeta stay so a failed
  // fetch (offline GitHub) still serves the previous data instead of the built-in only.
  invalidate(): void {
    this.cache = null;
  }

  getStatus(): RepoStatus[] {
    return this.repos.map(r => this.repoStatus.get(r.url) ?? {
      url: r.url,
      enabled: r.enabled,
      resolvedFile: null,
      updatedAt: null,
      lastChecked: null,
      error: null,
    });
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
        this.repoStatus.set(repo.url, { url: repo.url, enabled: true, resolvedFile: prev?.resolvedFile ?? null, updatedAt: prev?.updatedAt ?? null, lastChecked: checkedAt, error: (err as Error).message });
      }
    }

    // First repo in the list wins on conflict: apply from last to first so earlier rows override
    const merged: ProviderCatalog = { ...BUILTIN_CATALOG };
    const fromDefault = new Set<string>(); // providers whose entry comes from the default catalog: the only one the registry describes
    for (const repo of [...this.repos].reverse()) {
      const cat = this.repoCatalog.get(repo.url);
      if (!cat || !repo.enabled) continue;
      Object.assign(merged, cat);
      for (const provider of Object.keys(cat)) {
        if (repo.url === DEFAULT_REPO.url) fromDefault.add(provider); else fromDefault.delete(provider);
      }
    }
    for (const [provider, entry] of Object.entries(merged)) {
      if (fromDefault.has(provider)) merged[provider] = applyRegistry(provider, entry);
    }
    // Per repo: how many of its models are proposable and when the latest was verified (Settings, `catalog status`).
    for (const repo of this.repos) {
      const cat = this.repoCatalog.get(repo.url);
      const st = this.repoStatus.get(repo.url);
      if (!cat || !repo.enabled || !st) continue;
      const models = Object.entries(cat).flatMap(([p, e]) => (repo.url === DEFAULT_REPO.url ? applyRegistry(p, e, true) : e)?.models ?? []).filter(m => !m.deprecated);
      const proposable = models.filter(isProposable);
      st.totalModels = models.length;
      st.verifiedModels = proposable.length;
      st.verifiedAt = proposable.map(m => m.verified!.at).sort().pop() ?? null;
    }
    if (generation !== this.generation) return this.get(routerlyVersion);
    this.cache = { data: merged, expiresAt: now + (failed ? RETRY_TTL_MS : CACHE_TTL_MS), checkedAt };
    return merged;
  }

  private async fetchRepo(repo: ProviderRepo, routerlyVersion: string, prevMeta: RepoMeta | null): Promise<FetchResult> {
    const base = repo.url.endsWith('/') ? repo.url : repo.url + '/';

    let filePath: string | null = null;
    let checksumExpected: string | null = null;
    let upstreamUpdatedAt: string | null = null;

    try {
      const indexRes = await fetch(base + 'index.json', { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (indexRes.ok) {
        const index = await indexRes.json() as IndexJson;
        filePath = this.resolveFile(index, routerlyVersion, repo.channel);
        if (filePath) {
          const meta = index.providers?.[filePath];
          checksumExpected = meta?.checksum?.sha256 ?? null;
          upstreamUpdatedAt = meta?.updatedAt ?? null;
        }
      }
    } catch {
      // index.json unavailable, fall through to direct file
    }

    if (!filePath) filePath = 'providers.json';

    // Skip download if upstream signals no change
    if (
      upstreamUpdatedAt &&
      prevMeta?.upstreamUpdatedAt === upstreamUpdatedAt &&
      prevMeta?.resolvedFile === filePath &&
      this.repoCatalog.has(repo.url)
    ) {
      return { catalog: null, resolvedFile: filePath, changed: false, upstreamMeta: null };
    }

    const fileRes = await fetch(base + filePath, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!fileRes.ok) throw new Error(`Failed to fetch ${base + filePath}: ${fileRes.status}`);

    const text = await fileRes.text();

    if (checksumExpected) {
      const actual = createHash('sha256').update(text).digest('hex');
      if (actual !== checksumExpected) {
        throw new Error(`Checksum mismatch for ${filePath}: expected ${checksumExpected}, got ${actual}`);
      }
    }

    return {
      catalog: sanitizeCatalog(JSON.parse(text)),
      resolvedFile: filePath,
      changed: true,
      upstreamMeta: { upstreamUpdatedAt, resolvedFile: filePath },
    };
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
