import { routerUsesModel, SESSION_ENDED_CODES } from '@routerly/shared';
import { apiErrorText } from './utils/apiErrorText';
import type { ApiErrorField, CatalogErrorCause, GuardrailScope, UpdateErrorCode, CacheSwitchSummary, CacheSwitchStat, UsageStorage } from '@routerly/shared';
import type { ModelKind, ModelUsage, ModelTestResult, QuotaWindowStatus, EffectiveQuotaWeights, CacheQuotaSummary, CatalogSyncSummary, CompactorCallStat, CompactorConfig, RewriteConfig, CallType, ConformanceResult, QuotaCost, ConnectionQuota, ConnectionPause, ProviderReadStatus, PrivacyMetadata, PrivacyRequirements, RouterPrivacyDiagnostics, PermissionCheckStatus, RankingAlgorithmId, TimelineGroup, TimelineEventKind, InFlightRequest, SpendGroupConfig, SpendLimitConfig, SpendLimitView, SpendGroupUsage, SpendGroupDashboard, EffectiveReasoning, ThinkingLevel } from '@routerly/shared';
export type { PermissionCheckStatus, UsageStorage } from '@routerly/shared';
import type { ConfigExportDocument, ConfigExportRequest, ConfigImportPreview, ConfigImportPreviewRequest, ConfigImportRequest, ConfigImportResult } from '@routerly/shared';
export type { PrivacyMetadata, PrivacyRequirements, PrivacyClaim, PrivacyReason, PrivacyClaimView, RouterPrivacyDiagnostics } from '@routerly/shared';

const BASE = '/api';

function authHeaders(): Record<string, string> {
  const token = localStorage.getItem('lr_token');
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Returns ms until token expiry, or 0 if unknown/expired. */
function msUntilExpiry(): number {
  const raw = localStorage.getItem('lr_expires_at');
  if (!raw) return 0;
  return Math.max(0, parseInt(raw, 10) - Date.now());
}

// With requireMfa on and no 2FA, App redirects to the Profile while in-flight page calls
// reject with 403 mfa_required; those rejections are expected, not page errors.
window.addEventListener('unhandledrejection', (e: PromiseRejectionEvent) => {
  const r = e.reason as ApiError | undefined;
  if (r?.status === 403 && r.code === 'mfa_required') e.preventDefault();
});

let refreshPromise: Promise<boolean> | null = null;

/** Attempts a silent refresh. Returns true if successful. Concurrent calls share one promise. */
function trySilentRefresh(): Promise<boolean> {
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    const refreshToken = localStorage.getItem('lr_refresh_token');
    if (!refreshToken) return false;
    try {
      const res = await fetch(`${BASE}/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken }),
      });
      if (!res.ok) {
        // A single sign-on session that is over, or a suspended account: the login page says which (ROUT-626).
        const code = ((await res.json().catch(() => null)) as { error?: string } | null)?.error;
        if (code === 'sso_reauth_required' || code === 'account_suspended') {
          try { sessionStorage.setItem('lr_sso_notice', code); } catch { /* storage unavailable */ }
        }
        return false;
      }
      const data = await res.json() as { token: string; refreshToken?: string };
      localStorage.setItem('lr_token', data.token);
      if (data.refreshToken) localStorage.setItem('lr_refresh_token', data.refreshToken);
      // Decode expiry from new token
      try {
        const payload = JSON.parse(atob(data.token.split('.')[0]!.replace(/-/g, '+').replace(/_/g, '/'))) as { exp?: number };
        if (payload.exp) localStorage.setItem('lr_expires_at', String(payload.exp * 1000));
      } catch { /* keep previous expiry */ }
      return true;
    } catch {
      return false;
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

/** fetch() that names the host and the cause instead of the browser's bare "Failed to fetch" / "fetch failed". */
async function fetchService(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    const cause = (err as { cause?: { message?: string } }).cause?.message ?? (err instanceof Error ? err.message : String(err));
    throw new Error(`Cannot reach the service at ${window.location.host} (${cause})`);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  // Proactive refresh: if token expires within 5 minutes, refresh before the call
  const FIVE_MIN = 5 * 60 * 1000;
  if (path !== '/auth/login' && path !== '/auth/refresh') {
    const remaining = msUntilExpiry();
    if (remaining > 0 && remaining < FIVE_MIN) {
      await trySilentRefresh();
    }
  }

  const res = await fetchService(`${BASE}${path}`, {
    ...init,
    headers: {
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
      ...authHeaders(),
      ...(init.headers as Record<string, string> ?? {}),
    },
  });

  if (res.status === 423) {
    const body = await res.clone().json().catch(() => null) as { message?: string } | null;
    const detail = body && { ...body, message: apiErrorText(body) ?? body.message };
    window.dispatchEvent(new CustomEvent('lr-permission-blocked', { detail }));
    // ROUT-553: if this ends in a bounce to the login page, say why instead of failing silently.
    try { sessionStorage.setItem('lr_login_notice', detail?.message ?? 'Unsafe permissions on a secrets file'); } catch { /* storage unavailable */ }
  }

  const signingIn = path === '/auth/login' || path === '/auth/sso/exchange' || path === '/auth/sso/login';
  if (!signingIn && await sessionEnded(res)) {
    // Try refresh once, then retry the original request
    const refreshed = await trySilentRefresh();
    if (refreshed) {
      const retry = await fetch(`${BASE}${path}`, {
        ...init,
        headers: {
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
          ...authHeaders(),
          ...(init.headers as Record<string, string> ?? {}),
        },
      });
      // The same question on the second answer: an expired token plus a wrong password is not a sign-out.
      if (!await sessionEnded(retry)) {
        // Process the retried response — fall through to normal handling below
        return processResponse<T>(retry, path);
      }
    }
    localStorage.removeItem('lr_token');
    localStorage.removeItem('lr_user');
    localStorage.removeItem('lr_refresh_token');
    localStorage.removeItem('lr_expires_at');
    if (window.location.pathname !== '/dashboard/login') {
      window.location.href = `/dashboard/login?to=${encodeURIComponent(window.location.pathname + window.location.search)}`;
    }
    throw new Error('Unauthorized');
  }

  return processResponse<T>(res, path);
}

/**
 * A 401 ends the session when its code says so, or when it has no readable code (a proxy in front, an older
 * service). Any other code is about a credential the user just typed, and stays on the page.
 */
async function sessionEnded(res: Response): Promise<boolean> {
  if (res.status !== 401) return false;
  const code = ((await res.clone().json().catch(() => null)) as { error?: unknown } | null)?.error;
  if (typeof code !== 'string' || !/^[a-z][a-z0-9_]*$/.test(code)) return true;
  return (SESSION_ENDED_CODES as readonly string[]).includes(code);
}

/** Thrown by request()/processResponse() on any non-2xx response. `status` lets
 * callers distinguish e.g. 404 (feature/module disabled) from other failures. */
export type ApiError = Error & { status?: number; code?: string; fields?: ApiErrorField[]; body?: unknown };

function httpError(message: string, status: number, code?: string, fields?: ApiError['fields']): ApiError {
  const err: ApiError = new Error(message);
  err.status = status;
  if (code) err.code = code;
  if (fields) err.fields = fields;
  return err;
}

async function processResponse<T>(res: Response, _path: string): Promise<T> {
  if (res.status === 204) return undefined as T;

  const text = await res.text();
  if (!text) {
    if (!res.ok) throw httpError(`HTTP ${res.status}`, res.status);
    return undefined as T;
  }

  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (_err) {
    console.error('Failed to parse API response as JSON:', text);
    throw new Error('Invalid JSON response from server');
  }

  if (!res.ok) {
    // Some routes answer with a machine code plus a sentence (`label_taken` +
    // "Label ... is already used"); the sentence is the one worth showing.
    // /api/usage and others wrap it: { error: { message } }.
    const body = data as { error?: string | { message?: string }; message?: string; fields?: ApiError['fields'] };
    const code = typeof body.error === 'string' ? body.error : undefined;
    const nested = typeof body.error === 'object' ? body.error?.message : undefined;
    // requireMfa: any refused call tells App to send the user to 2FA enrolment, also for
    // roles that cannot read the settings (ROUT-633).
    if (res.status === 403 && code === 'mfa_required') window.dispatchEvent(new CustomEvent('lr-mfa-required'));
    const fields = Array.isArray(body.fields) ? body.fields : undefined;
    const message = apiErrorText(data) ?? body.message ?? nested ?? code ?? `HTTP ${res.status}`;
    // The whole answer too: a failed import says what it applied and what it undid.
    throw Object.assign(httpError(message, res.status, code, fields), { body: data });
  }
  return data as T;
}

// ── Auth ──────────────────────────────────────────────────────────────────
export const login = (email: string, password: string) =>
  request<{ token: string; refreshToken?: string; user: { id: string; email: string; role: string; permissions: string[] }; requiresTotp?: boolean; userId?: string }>(
    '/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) }
  );

// ── Single sign-on (ROUT-626) ─────────────────────────────────────────────
export type { SsoProvider, SsoProviderView, SsoPublicProvider, SsoGroupMapping as SsoMapping, SsoTypeId } from '@routerly/shared';
import type { SsoDeviceRequest, SsoProviderView, SsoPublicProvider, SsoGroupMapping, SsoTestResult, SsoTypeId } from '@routerly/shared';
/** Body of create (with `id` and `type`) and update. A null value clears an optional field; `clientSecret` omitted keeps the stored one, '' removes it. */
export interface SsoProviderBody {
  id?: string; type?: SsoTypeId; label?: string; enabled?: boolean; params?: Record<string, string>; clientId?: string; clientSecret?: string;
  mappings?: SsoGroupMapping[]; defaultRoleId?: string | null; groupsClaim?: string | null; scopes?: string | null; sessionMaxHours?: number | null; deviceLogin?: boolean;
}
export type { SsoTestResult } from '@routerly/shared';
export const getSsoStatus = () => request<{ enabled: boolean; localLogin: 'enabled' | 'disabled'; providers: SsoPublicProvider[] }>('/auth/sso/config');
export const ssoExchange = (ticket: string) =>
  request<{ token: string; refreshToken?: string; user: { id: string; email: string; role: string; permissions: string[]; source?: string; ssoProviderId?: string; ssoProviderLabel?: string } }>(
    '/auth/sso/exchange', { method: 'POST', body: JSON.stringify({ ticket }) }
  );
/** Directory (LDAP) sign-in: user name and password, no redirect. Same answer as `ssoExchange`. */
export const ssoPasswordLogin = (provider: string, username: string, password: string) =>
  request<Awaited<ReturnType<typeof ssoExchange>>>('/auth/sso/login', { method: 'POST', body: JSON.stringify({ provider, username, password }) });
/** The command line sign-in behind a typed code (ROUT-827). */
export const ssoDeviceLookup = (userCode: string) => request<SsoDeviceRequest>('/auth/sso/device/lookup', { method: 'POST', body: JSON.stringify({ userCode }) });
export const getSsoProviders = () => request<SsoProviderView[]>('/sso/providers');
export const getSsoProvider = (id: string) => request<SsoProviderView>(`/sso/providers/${encodeURIComponent(id)}`);
export const createSsoProvider = (b: SsoProviderBody) => request<SsoProviderView>('/sso/providers', { method: 'POST', body: JSON.stringify(b) });
export const updateSsoProvider = (id: string, b: SsoProviderBody) => request<SsoProviderView>(`/sso/providers/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(b) });
export const deleteSsoProvider = (id: string) => request<void>(`/sso/providers/${encodeURIComponent(id)}`, { method: 'DELETE' });
/** Test a saved system (the result is stored) or, with a draft, a form that is not saved yet. */
export const testSsoProvider = (id: string) => request<SsoTestResult>(`/sso/providers/${encodeURIComponent(id)}/test`, { method: 'POST', body: '{}' });
export const testSsoDraft = (type: SsoTypeId, params: Record<string, string>, bind?: { clientId: string; clientSecret: string }) =>
  request<SsoTestResult>('/sso/providers/test', { method: 'POST', body: JSON.stringify({ type, params, ...bind }) });
export const getSsoRedirectUri = () => request<{ redirectUri: string; publicUrlWarning: boolean }>('/sso/redirect-uri');
export interface LocalLoginState { localLogin: 'enabled' | 'disabled'; canDisable: boolean; reason?: string; reasonField?: 'providers' | 'accounts' }
export const getLocalLogin = () => request<LocalLoginState>('/auth/local-login');
export const setLocalLogin = (localLogin: 'enabled' | 'disabled') => request<LocalLoginState>('/auth/local-login', { method: 'PUT', body: JSON.stringify({ localLogin }) });

// ── 2FA ───────────────────────────────────────────────────────────────────
export const verify2fa = (userId: string, token?: string, backupCode?: string) =>
  request<{ token: string; refreshToken?: string; user: { id: string; email: string; role: string; permissions: string[] } }>(
    '/auth/2fa/verify', { method: 'POST', body: JSON.stringify({ userId, token, backupCode }) }
  );

export const setup2fa = () =>
  request<{ secret: string; qrUrl: string; backupCodes: string[] }>(
    '/auth/2fa/setup', { method: 'POST' }
  );

export const confirm2fa = (token: string) =>
  request<{ ok: boolean }>('/auth/2fa/confirm', { method: 'POST', body: JSON.stringify({ token }) });

export const disable2fa = (token?: string, backupCode?: string) =>
  request<{ ok: boolean }>('/auth/2fa/disable', { method: 'POST', body: JSON.stringify({ token, backupCode }) });

export const regenerateBackupCodes = (token: string) =>
  request<{ backupCodes: string[] }>('/auth/2fa/backup-codes', { method: 'POST', body: JSON.stringify({ token }) });

export const reset2faForUser = (userId: string) =>
  request<{ ok: boolean }>(`/users/${userId}/2fa/reset`, { method: 'POST' });

// ── Setup ─────────────────────────────────────────────────────────────────
export const checkSetupStatus = () =>
  request<{ needsSetup: boolean }>('/setup/status');

export const setupFirstAdmin = (email: string, password: string) =>
  request<{ token: string; user: { id: string; email: string; role: string } }>(
    '/setup/first-admin', { method: 'POST', body: JSON.stringify({ email, password }) }
  );

// ── Models ────────────────────────────────────────────────────────────────
// ── Limits ───────────────────────────────────────────────────────────────────
export type LimitMetric = 'cost' | 'calls' | 'input_tokens' | 'output_tokens' | 'total_tokens' | 'provider_units';
export type LimitPeriod = 'hourly' | 'daily' | 'weekly' | 'monthly' | 'yearly';
export type RollingUnit = 'second' | 'minute' | 'hour' | 'day' | 'week' | 'month';
export type LimitsMode = 'replace' | 'extend' | 'disable';
export interface Limit {
  metric: LimitMetric;
  /** 'period': calendar-fixed (resets at midnight/Monday/1st…), 'rolling': sliding window */
  windowType: 'period' | 'rolling' | 'session' | 'days';
  /** 'session': hours from the first use; 'days': N-day periods counted from anchorDate */
  sessionHours?: number;
  periodDays?: number;
  anchorDate?: string;
  /** 'provider_units': units one call consumes (e.g. premium-request multiplier) */
  unitsPerCall?: number;
  /** 'global': counted across every router (provider quota) */
  scope?: 'router' | 'global';
  /** Provider-reported window to read real data from (e.g. unified-5h) */
  providerWindow?: string;
  /** With providerWindow: stop at this percentage of value */
  providerMaxPercent?: number;
  /** Source of the value (limits declared by the provider catalog) */
  reference?: string;
  period?: LimitPeriod;
  rollingAmount?: number;
  rollingUnit?: RollingUnit;
  value: number;
}

/** A time-of-day price (ROUT-1041): local clock times of an IANA timezone, shared by all windows of a model. */
export interface PriceWindow {
  label?: string;
  days?: Array<'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun'>;
  from: string;
  to: string;
  timezone: string;
  inputPerMillion: number;
  outputPerMillion: number;
  cachePerMillion?: number;
  cacheWritePerMillion?: number;
  pricingTiers?: PricingTier[];
}

/** What a call started now pays, as the service computes it; `next` is the price from `nextChangeAt` on. */
export interface CurrentPrice {
  inputPerMillion: number;
  outputPerMillion: number;
  /** Cache read price in force now; absent when the active price has none. */
  cachePerMillion?: number;
  window?: string;
  nextChangeAt?: string;
  next?: { at: string; inputPerMillion: number; outputPerMillion: number; cachePerMillion?: number; window?: string };
}

export interface PricingTier {
  metric: string;
  above: number;
  inputPerMillion: number;
  outputPerMillion: number;
  cachePerMillion?: number;
}

export interface ModelCapabilities {
  tools?: boolean;
  /** @deprecated legacy name of `tools` */
  functionCalling?: boolean;
  thinking?: boolean;
  vision?: boolean;
  json?: boolean;
  embedding?: boolean;
  /** Default reasoning level (Ollama models; ROUT-1044). */
  thinkingLevel?: ThinkingLevel;
  streaming?: boolean;
  audio?: boolean;
  /** Accepts a reasoning effort setting (call configuration). Absent = built-in default applies. */
  reasoningEffort?: boolean;
  /** Accepts a verbosity setting (call configuration). Absent = built-in default applies. */
  verbosity?: boolean;
  /** Decision model (forced by a decision provider, or declared on a chat model): answers questions, cannot serve chat. */
  decision?: boolean;
}

export interface Model {
  /** Spend limits naming this model, for a reader of spend limits; nothing is cascaded on delete. */
  affectedSpendLimits?: number;
  /** 'subscription' when the model is included in a subscription (set by the service; absent = pay per use). */
  billing?: 'subscription';
  id: string; name: string; provider: string; endpoint: string;
  /** Present when the model is bound to a connection (shared or dedicated). */
  connectionId?: string;
  /** False when the model's connection is disabled: it receives no traffic. */
  connectionEnabled?: boolean;
  upstreamModelId?: string;
  /** What the model is for, as the service serves it (ROUT-1106). Absent on an older service: the dashboard and the form derive it. */
  kind?: 'chat' | 'embedding' | 'decision';
  /** Absent = price not tracked (ROUT-547): not 0 (free). */
  cost?: { inputPerMillion: number; outputPerMillion: number; cachePerMillion?: number; cacheWritePerMillion?: number; pricingTiers?: PricingTier[]; pricingSchedule?: PriceWindow[] };
  /** Price a call started now pays (absent when the price is not tracked). */
  currentPrice?: CurrentPrice;
  contextWindow?: number;
  timeout?: number;
  limits?: Limit[];
  /** @deprecated use limits */ globalThresholds?: { daily?: number; weekly?: number; monthly?: number };
  /** `null` = not declared (what a PUT with `null` leaves). */
  capabilities?: ModelCapabilities | null;
  conformance?: ConformanceResult;
  /** What the model offers for reasoning and what it defaults to (ROUT-1324); present on every model, meaningful for Ollama. */
  effective?: EffectiveReasoning;
  fieldOverrides?: Partial<Record<string, boolean>>;
  /** The model's own privacy override and what it resolves to (own claim, else its connection's). */
  privacy?: PrivacyMetadata;
  effectivePrivacy?: PrivacyMetadata;
  catalogDefaults?: {
    inputPerMillion?: number;
    outputPerMillion?: number;
    cachePerMillion?: number;
    cacheWritePerMillion?: number;
    pricingTiers?: PricingTier[];
    pricingSchedule?: PriceWindow[];
    contextWindow?: number;
    capabilities?: ModelCapabilities;
    capabilitySources?: Partial<Record<string, string>>;
  };
  /** Absent/true = routable; false = disabled by the operator or not yet enabled. */
  enabled?: boolean;
  /** Created by catalog sync; absent = created by hand. */
  source?: 'catalog';
  /** Catalog-added and not yet acted on by an operator. */
  isNew?: boolean;
  /** Dropped or deprecated in the catalog (sync), or proven missing / of a kind no router can use (sync or a test: see `unavailableBy`). */
  unavailable?: 'removed' | 'deprecated' | 'not_offered' | 'unsupported_kind';
  /** Absent = the catalog sync set `unavailable`; 'test' = a model test proved it. */
  unavailableBy?: 'test';
  /** Connection no longer exists: cannot route, can only be removed. */
  orphan?: true;
}

export const getModels = () => request<Model[]>('/models');
/** Enable or disable several models in one call. */
export const setModelsEnabled = (ids: string[], enabled: boolean) =>
  request<{ models: Model[] }>('/models/state', { method: 'POST', body: JSON.stringify({ ids, enabled }) });

export interface CatalogEntry {
  /** 'subscription' when the model is included in a subscription (set by the service). */
  billing?: 'subscription';
  id: string;
  provider: string;
  name: string;
  contextWindow: number;
  /** Null = the catalog publishes no price (not tracked, not free). */
  pricing: { inputPer1kTokens: number; outputPer1kTokens: number } | null;
  local?: boolean;
  /** What the model is for; `embedding` and `decision` stay for older services. */
  kind?: 'chat' | 'embedding' | 'decision';
  embedding?: boolean;
  decision?: boolean;
  isConfigured: boolean;
}

/** Remaining quota of a model's limits (ROUT-683). source: 'estimated' = computed by Routerly, 'provider' = read from the provider. */
export interface LimitStatus { metric: LimitMetric; window: string; value: number; current: number; remaining: number; resetsAt?: string; source: 'estimated' | 'provider'; quotaSource?: 'provider' | 'header' | 'declared' | 'measured'; stale?: boolean; scope?: 'global'; reference?: string; /** The configured limit the row comes from. */ limit?: Limit }
export const getModelLimits = (id: string) => request<LimitStatus[]>(`/models/${encodeURIComponent(id)}/limits`);
export const getModelCatalog = () => request<CatalogEntry[]>('/models/catalog');
/** Catalog of one connection's provider; `present` = already on THAT connection. 422 `connection_without_catalog` when the provider has none. */
export type ConnectionCatalogEntry = Omit<CatalogEntry, 'isConfigured'> & { present: boolean };
export const getConnectionCatalog = (connectionId: string) =>
  request<ConnectionCatalogEntry[]>(`/connections/${encodeURIComponent(connectionId)}/catalog`);
/** Imports catalog models (upstream ids) into a connection. Partial: what cannot be imported comes back in `skipped`. */
export const importCatalogModels = (connectionId: string, models: string[], enabled = true, kind?: 'chat' | 'embedding' | 'decision') =>
  request<{ added: string[]; skipped: { upstreamModelId: string; reason: 'not_in_catalog' | 'already_present' | 'id_taken' }[] }>(
    `/connections/${encodeURIComponent(connectionId)}/models/import`, { method: 'POST', body: JSON.stringify({ models, enabled, ...(kind ? { kind } : {}) }) });

export type ProviderCatalog = Record<string, {
  endpoint: string;
  models: Array<{
    id: string;
    input: number;
    output: number;
    cache?: number;
    cacheWrite?: number;
    contextWindow?: number;
    notes?: string;
    deprecated?: boolean;
    capabilities?: { embedding?: boolean; decision?: boolean };
  }>;
}>;

export const getProviders = () => request<ProviderCatalog>('/providers');
export const refreshCatalog = () => request<RepoStatus[]>('/catalog/refresh', { method: 'POST' });
export const probeRepo = (url: string) => request<{ ok: boolean; error?: string; errorCauses?: CatalogErrorCause[] }>(`/catalog/probe?url=${encodeURIComponent(url)}`);

export interface RepoStatus {
  url: string;
  enabled: boolean;
  resolvedFile: string | null;
  updatedAt: string | null;
  lastChecked: string | null;
  error: string | null;
  /** Why the last read failed: translated by code in the dashboard, `error` is the English text for logs. */
  errorCauses?: CatalogErrorCause[];
  /** Proposable models of the last read; absent when disabled or never read. */
  totalModels?: number;
}
export const getCatalogStatus = () => request<RepoStatus[]>('/catalog/status');
export const createModel = (data: {
  id: string; name?: string; provider: string; endpoint?: string; apiKey?: string; cfClearance?: string;
  /** Bind to an existing (preconfigured) connection instead of submitting endpoint/apiKey. */
  connectionId?: string;
  cloneFrom?: string; upstreamModelId?: string;
  /** `cost: null` = price not tracked (then no price field); otherwise input and output together. */
  cost?: null;
  inputPerMillion?: number; outputPerMillion?: number;
  cachePerMillion?: number | null;
  cacheWritePerMillion?: number;
  contextWindow?: number;
  pricingTiers?: PricingTier[];
  limits?: Limit[];
  capabilities?: ModelCapabilities;
  /** The type of the model; create sends it always, an update only when changed. */
  kind?: 'chat' | 'embedding' | 'decision';
  fieldOverrides?: Partial<Record<string, boolean>>;
  privacy?: PrivacyMetadata | null;
}) => request<Model>('/models', { method: 'POST', body: JSON.stringify(data) });
export const updateModel = (id: string, data: {
  id?: string;
  name?: string; provider: string; endpoint?: string; apiKey?: string; cfClearance?: string;
  /** Bind to an existing (preconfigured) connection instead of submitting endpoint/apiKey. */
  connectionId?: string;
  upstreamModelId?: string;
  cost?: null;
  inputPerMillion?: number; outputPerMillion?: number;
  /** null removes the stored price (omitted keeps it) */
  cachePerMillion?: number | null;
  cacheWritePerMillion?: number;
  contextWindow?: number;
  pricingTiers?: PricingTier[];
  limits?: Limit[];
  capabilities?: ModelCapabilities;
  /** The type of the model; create sends it always, an update only when changed. */
  kind?: 'chat' | 'embedding' | 'decision';
  fieldOverrides?: Partial<Record<string, boolean>>;
  privacy?: PrivacyMetadata | null;
}) => request<Model>(`/models/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(data) });
/** Where the models are used (routers, profiles, experiments): shown before deleting them. */
export const getModelUsages = (ids: string[]) =>
  request<{ usages: ModelUsage[] }>('/models/usages', { method: 'POST', body: JSON.stringify({ ids }) }).then(r => r.usages);
/** All or nothing. `cascade` first removes the models from every router, profile and experiment that uses them. */
export const deleteModels = (ids: string[], cascade = false) =>
  request<{ deleted: string[]; detached: ModelUsage[] }>('/models/delete', { method: 'POST', body: JSON.stringify({ ids, cascade }) });
/** Runs the Ollama reasoning probe again for one model (400 not Ollama, 409 connection disabled, 502 no answer). */
export const detectModelReasoning = (id: string) =>
  request<{ changed: boolean; effective: EffectiveReasoning }>(`/models/${encodeURIComponent(id)}/detect`, { method: 'POST' });
export const runModelConformance = (id: string): Promise<ConformanceResult> =>
  request<ConformanceResult>(`/models/${encodeURIComponent(id)}/conformance`, { method: 'POST' });
/** Never rejects: callers show a spinner until this resolves. A transport failure is reported as an upstream error. */
const failedTest = (e: unknown): ModelTestResult => ({ ok: false, latencyMs: 0, code: 'upstream_error', detail: e instanceof Error ? e.message : String(e), error: e instanceof Error ? e.message : String(e) });
export const testModel = (id: string): Promise<ModelTestResult> =>
  request<ModelTestResult>(`/models/${encodeURIComponent(id)}/test`, { method: 'POST' }).catch(failedTest);
/** What a bulk test returns: one result per id, the ids a test disabled (404 naming the model, or a kind no router can use), and connections whose every model answered 404 (wrong endpoint: nothing was disabled). */
export interface TestModelsOutcome { results: (ModelTestResult & { id: string })[]; marked: string[]; endpointSuspect: string[] }
/** Tests several models (max 200), one result per id. */
export const testModels = (ids: string[]): Promise<TestModelsOutcome> =>
  request<TestModelsOutcome>('/models/test', { method: 'POST', body: JSON.stringify({ ids }) })
    .then(r => ({ results: r.results, marked: r.marked ?? [], endpointSuspect: r.endpointSuspect ?? [] }))
    .catch(e => ({ results: ids.map(id => ({ id, ...failedTest(e) })), marked: [], endpointSuspect: [] }));

export interface RoutingPolicy {
  type: 'context' | 'cheapest' | 'health' | 'performance' | 'llm' | 'capability' | 'rate-limit' | 'fairness' | 'budget-remaining' | 'window-pacing' | 'semantic-intent' | 'model-preference' | 'quota-first' | 'quota-reserve' | 'decision' | 'inertia' | 'quota-throttle';
  enabled: boolean;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
  config?: any;
}

import type {
  RouterConfig,
  RouterKind,
  RouterToken as SharedRouterToken,
  RouterMember as SharedRouterMember,
  RouterModelRef,
  CallConfig,
  AppliedCallConfig,
  RouterCacheSettings,
} from '@routerly/shared';
export type { RouterKind } from '@routerly/shared';

/** List/detail responses omit the raw token value: only creation returns it. */
export type RouterToken = Omit<SharedRouterToken, 'token'> & { revision: string };
/** Every response carries `revision`: the dashboard sends it back on each write (ROUT-1254). */
export type RouterMember = SharedRouterMember & { revision: string };

export type GuardrailRuleType = 'regex' | 'semantic' | 'topic' | 'moderation';
export type GuardrailTarget = 'request' | 'response' | 'both';

export interface RegexGuardConfig { patterns: string[]; }
export interface SemanticGuardConfig { embeddingModelId: string; fallbackModelIds?: string[]; examples: string[]; threshold?: number; }
export interface TopicGuardConfig { modelId?: string; fallbackModelIds?: string[]; allowedTopics: string; threshold?: number; }
export interface ModerationGuardConfig { modelId?: string; fallbackModelIds?: string[]; threshold?: number; systemPrompt?: string; }

export interface GuardrailRule {
  type: GuardrailRuleType;
  enabled?: boolean;
  /** Judge/scan scope. Required for regex/semantic; omit on topic/moderation for inject-only. */
  target?: GuardrailTarget;
  config: RegexGuardConfig | SemanticGuardConfig | TopicGuardConfig | ModerationGuardConfig;
  /** Stop the request/response when this rule triggers. */
  block?: boolean;
  /** Record the trigger in usage (monitor) even when it does not block. */
  log?: boolean;
  /** Static message returned to the client when this rule blocks. */
  blockMessage?: string;
  /** (topic/moderation only) Use the judge model's own explanation as the block response. */
  useJudgeResponse?: boolean;
  /**
   * (topic/moderation only) Inject the rule instruction into the request system prompt
   * (steer, no block). Independent of the judge; injection always applies to the request.
   */
  inject?: boolean;
  /** (request/both judge rules) 'every' (default when absent) or 'first': skip the rounds that only continue a tool-call turn. */
  requestRounds?: 'every' | 'first';
  /** Which text of a request the rule reads; `new` when absent. */
  requestScope?: GuardrailScope;
}

export interface GuardrailConfig {
  /** When true, run built-in prompt-injection detection on every request. */
  detectInjection?: boolean;
  /** Which text of a request the injection detection reads; `new` when absent. */
  injectionScope?: GuardrailScope;
  rules: GuardrailRule[];
}

export type PiiEntity = 'EMAIL' | 'PHONE' | 'CREDIT_CARD' | 'SSN' | 'IBAN';

export interface PiiPolicy {
  enabled?: boolean;
  entities?: PiiEntity[];
  customPatterns?: string[];
  /** Which side(s) to scrub: request input, model response, or both. */
  /** `redact` (default) or `reversible`: numbered placeholders restored in the answer (ROUT-565). */
  mode?: 'redact' | 'reversible';
  target: GuardrailTarget;
  /** Suffix buffer size (chars) for streaming response scrubbing. Only relevant when target includes response. */
  outputBufferSize?: number;
}

export interface PiiConfig {
  /** Policies merged per-direction at scrub time. */
  policies: PiiPolicy[];
}

/** An orchestrator candidate as the GET response resolves it: the server
 *  looks up `name` from the candidate router, nothing else of that router
 *  is ever included (AC7 opacity guarantee). */
export interface OrchestratorCandidate {
  routerId: string;
  name: string;
  /** Per-candidate usage limit overrides, scored the same way as a model's `limits`. */
  limits?: Limit[];
}

/** Local response shape: same fields as the shared RouterConfig, but tokens
 *  carry no raw token value (see RouterToken above), models/members/tokens
 *  are optional to match what list/detail responses actually send, and
 *  `candidates` is the name-resolved wire shape, not the stored one. */
export type Router = Omit<RouterConfig, 'models' | 'tokens' | 'members' | 'candidates'> & {
  /** Always in a response; sent back on every write so a stale page gets a 409 instead of overwriting (ROUT-1254). */
  revision: string;
  models: RouterModelRef[];
  tokens?: RouterToken[];
  members?: RouterMember[];
  token?: string;
  kind?: RouterKind;
  candidates?: OrchestratorCandidate[];
};

export const getRouters = () => request<Router[]>('/routers');
/** `routerUsesModel` on a list/detail response (only the raw token value differs from RouterConfig). */
export const routerReferencesModel = (r: Router, modelId: string) => routerUsesModel(r as unknown as RouterConfig, modelId);

/** Copy of a router made by the service (config only, new token shown once). The name is always sent explicitly. */
export const cloneRouter = (id: string, body: { name: string }) =>
  request<Router>(`/routers/${id}/clone`, { method: 'POST', body: JSON.stringify(body) });

export const createRouter = (data: {
  name: string;
  kind?: RouterKind;
  candidates?: { routerId: string; limits?: Limit[] }[];
  routingModelId?: string;
  autoRouting?: boolean;
  fallbackRoutingModelIds?: string[];
  policies?: RoutingPolicy[];
  rankingAlgorithm?: RankingAlgorithmId;
  models: { modelId: string; prompt?: string }[];
  timeoutMs?: number;
  privacyRequirements?: PrivacyRequirements | null;
  quotaLastResort?: boolean;
  /** Needs optimizers:manage on top of router:write (ROUT-1149). */
  inhibitCacheRewrites?: boolean;
  inhibitCostlierModels?: boolean;
}) => request<Router>('/routers', { method: 'POST', body: JSON.stringify(data) });

export const updateRouter = (id: string, data: {
  /** The revision the page read (`router.revision`, or the last write's response): a stale one is a 409 revision_conflict. */
  revision: string;
  name: string;
  kind?: RouterKind;
  candidates?: { routerId: string; limits?: Limit[] }[];
  routingModelId?: string;
  autoRouting?: boolean;
  fallbackRoutingModelIds?: string[];
  policies?: RoutingPolicy[];
  rankingAlgorithm?: RankingAlgorithmId;
  models: { modelId: string; prompt?: string }[];
  timeoutMs?: number;
  guardrails?: GuardrailConfig | null;
  pii?: PiiConfig | null;
  optimizers?: OptimizerConfig | null;
  /** The optimizers switch (ROUT-923): only `true` runs the pipeline. Needs optimizers:manage. */
  optimizersEnabled?: boolean;
  /** Security switch (ROUT-924): only `true` runs guardrails and PII. */
  securityEnabled?: boolean;
  /** Required with `securityEnabled: false` when security is on: the service refuses the switch-off otherwise (422). */
  confirmDisableSecurity?: boolean;
  /** With security on, forward unread what the checks cannot read (RLY-702). */
  forwardUnreadableRequests?: boolean;
  compactor?: CompactorConfig | null;
  rewrite?: RewriteConfig | null;
  notifications?: { channels: string[] } | null;
  traceContent?: boolean;
  moderationFallback?: boolean;
  quotaPriority?: boolean;
  quotaLastResort?: boolean;
  keepModelInToolLoop?: boolean;
  /** Reasoning given back to the client (ROUT-1336): 'standard' = the endpoint's standard field, 'hide' = kept out; absent = the provider's answer as is, null on a write clears it. */
  reasoningOutput?: 'standard' | 'hide' | null;
  /** Needs optimizers:manage; omit it from the body when the caller lacks that permission. Absent = keep the saved value. */
  inhibitCacheRewrites?: boolean;
  inhibitCostlierModels?: boolean;
  callConfig?: CallConfig;
  privacyRequirements?: PrivacyRequirements | null;
  exceptions?: { id?: string; match: string; targetModelId: string }[];
}) => request<Router>(`/routers/${id}`, { method: 'PUT', body: JSON.stringify(data) });
/** What the cache inhibitions of a router hold back (ROUT-1070). */
export const getRouterCacheSettings = (id: string) => request<RouterCacheSettings>(`/routers/${encodeURIComponent(id)}/cache-settings`);
export const getRouterPrivacy = (id: string) => request<RouterPrivacyDiagnostics>(`/routers/${encodeURIComponent(id)}/privacy`);
export const previewRouterPrivacy = (id: string, privacyRequirements: PrivacyRequirements | null) =>
  request<RouterPrivacyDiagnostics>(`/routers/${encodeURIComponent(id)}/privacy/preview`, { method: 'POST', body: JSON.stringify({ privacyRequirements }) });
export const deleteRouter = (id: string) => request<void>(`/routers/${id}`, { method: 'DELETE' });
/** `token` is a value typed by the user (ROUT-1313 rule); omitted, the service generates one. */
export const createRouterToken = (id: string, labels?: string[], tags?: Record<string, string>, scopes?: string[], token?: string, userId?: string) => request<{ token: string; tokenInfo: RouterToken }>(`/routers/${id}/tokens`, { method: 'POST', body: JSON.stringify({ labels, ...(tags ? { tags } : {}), ...(scopes ? { scopes } : {}), ...(token ? { token } : {}), ...(userId ? { userId } : {}) }) });
/** `revision` is the token's own (`token.revision`): a stale one is a 409 revision_conflict. */
export const updateRouterToken = (id: string, tokenId: string, revision: string, models?: Array<{ modelId: string; limitsMode?: LimitsMode; limits?: Limit[] }>, labels?: string[], tags?: Record<string, string>, scopes?: string[], userId?: string | null) => request<RouterToken>(`/routers/${id}/tokens/${tokenId}`, { method: 'PUT', body: JSON.stringify({ revision, models, labels, ...(tags !== undefined ? { tags } : {}), ...(scopes !== undefined ? { scopes } : {}), ...(userId !== undefined ? { userId } : {}) }) });
export const deleteRouterToken = (id: string, tokenId: string) => request<void>(`/routers/${id}/tokens/${tokenId}`, { method: 'DELETE' });

export const addRouterMember = (id: string, userId: string, role: string) => request<RouterMember>(`/routers/${id}/members`, { method: 'POST', body: JSON.stringify({ userId, role }) });
/** `revision` is the member's own (`member.revision`): a stale one is a 409 revision_conflict. */
export const updateRouterMember = (id: string, userId: string, role: string, revision: string) => request<RouterMember>(`/routers/${id}/members/${userId}`, { method: 'PUT', body: JSON.stringify({ role, revision }) });
export const removeRouterMember = (id: string, userId: string) => request<void>(`/routers/${id}/members/${userId}`, { method: 'DELETE' });

// ── Users ─────────────────────────────────────────────────────────────────
export interface User {
  id: string; email: string; roleId: string; routerIds: string[];
  permissions?: string[];
  totpEnabled?: boolean;
  /** `sso` = created and kept in sync by a sign-in system (role, routers and email follow the identity provider); `oidc` is the pre-migration value. */
  source?: 'local' | 'sso' | 'oidc';
  /** SSO accounts: the sign-in system they belong to (kept when the system is deleted). */
  ssoProviderId?: string;
  /** SSO login refused (no mapped group): every session answers 401 until the next successful SSO login. */
  suspendedAt?: string;
  /** Spend limits naming this user, for a reader of spend limits; nothing is cascaded on delete. */
  affectedSpendLimits?: number;
}

export const getUsers = () => request<User[]>('/users');
export const createUser = (data: { email: string; password: string; roleId?: string }) =>
  request<User>('/users', { method: 'POST', body: JSON.stringify(data) });
export const updateUser = (id: string, data: { email?: string; roleId?: string; newPassword?: string }) =>
  request<User>(`/users/${id}`, { method: 'PUT', body: JSON.stringify(data) });
export const deleteUser = (id: string) => request<void>(`/users/${id}`, { method: 'DELETE' });

// ── Roles ───────────────────────────────────────────────────────────────────────────────────
export const ALL_PERMISSIONS = [
  'router:read', 'router:write',
  'model:read', 'model:write',
  'user:read', 'user:write',
  'report:read',
  'settings:read', 'settings:write',
  'notification:write',
  'token:read', 'token:write',
  'role:write',
  'audit:read',
  'modules:read',
  'connections:read', 'connections:manage',
  'resilience:read', 'resilience:manage',
  'profiles:read', 'profiles:manage',
  'optimizers:read', 'optimizers:manage',
  'experiments:read', 'experiments:manage',
  'spend-groups:read', 'spend-groups:manage',
  'mcpgw:read', 'mcpgw:manage', 'mcpgw:use',
  'trace:capture', 'trace:read',
  'config:export', 'config:secrets', 'config:import',
] as const;
export type Permission = typeof ALL_PERMISSIONS[number];

export interface Role {
  id: string;
  name: string;
  permissions: Permission[];
  builtin: boolean;
}

export const getRoles = () => request<Role[]>('/roles');
export const createRole = (data: { id: string; name: string; permissions: Permission[] }) =>
  request<Role>('/roles', { method: 'POST', body: JSON.stringify(data) });
export const updateRole = (id: string, data: { name?: string; permissions?: Permission[] }) =>
  request<Role>(`/roles/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(data) });
export const deleteRole = (id: string) =>
  request<void>(`/roles/${encodeURIComponent(id)}`, { method: 'DELETE' });

// ── Modules ───────────────────────────────────────────────────────────────
export interface ModuleInfo {
  id: string;
  version: string;
  enabled: boolean;
  alwaysOn: boolean;
  dependsOn: string[];
}

export const getModules = () => request<ModuleInfo[]>('/modules');

// ── Usage Stats ───────────────────────────────────────────────────────────
export interface TraceEntry {
  panel: string;
  message: string;
  details: Record<string, unknown>;
  /** Stamped by the trace module: emitting module, pipeline phase, wall clock. */
  module?: string;
  phase?: string;
  at?: number;
  /** Prompts and answers. Present only for routers that opted in. */
  content?: Record<string, unknown>;
  /** Set on entries an orchestrator's candidate router published (ROUT-943). Absent = the router that was called. */
  router?: { id: string; name: string };
}

export interface UsageRecord {
  id: string; timestamp: string; routerId: string; modelId: string;
  inputTokens: number; /** Provider reported no token counts (ROUT-663). */ tokensUnknown?: true; outputTokens: number; /** Cache reads and writes; absent = not measured (ROUT-1135). */ cachedInputTokens?: number; cacheCreationInputTokens?: number; uncachedInputTokens?: number; taskId?: string; cost: number; latencyMs: number; ttftMs?: number; tokensPerSec?: number; outcome: string;
  /** HTTP status of the failed attempt; absent = unknown (ROUT-1098). */
  errorStatus?: number;
  /** Price per 1M tokens the call was billed at and the time-of-day window applied (absent = base price); absent on old records. */
  priceInput?: number; priceOutput?: number; priceWindow?: string;
  callType?: CallType;
  requestType?: RequestType;
  /** Kind of an accessory request (ROUT-1110); absent = work. */
  auxiliary?: AuxiliaryKind;
  errorMessage?: string;
  trace?: TraceEntry[];
  guardrailTriggered?: string;
  blockedBy?: string;
  piiRedacted?: string[];
  /** Router token the call authenticated with. Absent on records written before it was tracked. */
  tokenId?: string;
  /** Experiment the call was routed by; its token is read in the experiment (ROUT-1305). */
  experimentId?: string;
  sessionId?: string;
  endUserId?: string;
  tags?: Record<string, string>;
  /** Set when the call was diverted by a passthrough exception rule. */
  routedBy?: 'exception';
  /** Call configuration decision applied to this call (absent when none). */
  callConfig?: AppliedCallConfig;
  /** What the compactor did to this attempt. Absent on passthrough and on records written before the compactor. */
  compactor?: CompactorCallStat;
  /** Prompt-cache miss caused by a model change in this conversation (ROUT-1108). */
  cacheSwitch?: CacheSwitchStat;
  /** Subscription connection (ROUT-1102); absent on pay-per-use connections. */
  billing?: 'subscription';
  /** Quota windows the provider reported on this call (subscription connections only, when it sent them). */
  quota?: UsageQuotaReading[];
  /** Routing calls only: the kind of routing policy that made the call. */
  purpose?: RoutingPurpose;
  /** Routing calls with memory on: where the routing memory stood (ROUT-1301). */
  routingMemory?: RoutingMemoryStat;
  /** The provider's stop value for the answer, when the provider gave one. */
  stopReason?: string;
  /** Tool calls in the answer, when the provider gave the count. */
  toolCalls?: number;
  /** The call in words-ready numbers and codes, computed by the service when the record is read (ROUT-1103). */
  summary?: CallSummary;
}

import type { CallSummary, AuxiliaryKind, CacheTotals, QuotaConsumptionResponse, UsageByModelEntry, Integration, IntegrationTraces, IntegrationType, IntegrationTestResult, ProviderRepo, RequestType, RoutingMemoryStat, RoutingPurpose, SavingsSummary, UsageQuotaReading, UsageSeries, UsageAggregateResponse, UsageGroupBy } from '@routerly/shared';
export type { UsageByModelEntry, Integration, IntegrationTraces, IntegrationType, IntegrationTestResult, ProviderRepo, RequestType, SavingsSummary, UsageSeries };

export interface UsageStats {
  summary: Partial<CacheTotals> & {
    /** USD; null when no successful call in the window has a known cost (ROUT-778). Same for the per-caller costs. */
    totalCost: number | null;
    /** Successful calls with no known price, left out of totalCost. */
    unpricedCalls?: number;
    /** Successful calls with no known cost, whatever the cause, left out of totalCost (RLY-774, RLY-776). */
    unknownCostCalls?: number;
    /** Per call type, the same count for the completion, routing and guardrail cards (RLY-777). */
    completionUnknownCostCalls?: number; routingUnknownCostCalls?: number; guardrailUnknownCostCalls?: number;
    /** Calls whose provider reported no token counts (ROUT-663). */
    unknownTokenCalls?: number;
    totalCalls: number; successCalls: number; errorCalls: number;
    routingCalls: number; completionCalls: number; routingCost: number | null; completionCost: number | null;
    guardrailCalls?: number; guardrailCost?: number | null; blockedCalls?: number;
    /** Successful calls included in a subscription, and whether all of them are (ROUT-1338); absent on an older service. */
    subscriptionCalls?: number; subscriptionOnly?: boolean;
    routingSubscriptionCalls?: number; routingSubscriptionOnly?: boolean;
    guardrailSubscriptionCalls?: number; guardrailSubscriptionOnly?: boolean;
    completionSubscriptionCalls?: number; completionSubscriptionOnly?: boolean;
    /** Prompt-cache cost of model changes over the filtered window (ROUT-1108). */
    cacheSwitch?: CacheSwitchSummary;
    latencyMedianMs?: number; latencyP95Ms?: number;
    ttftMedianMs?: number; ttftP95Ms?: number; ttftSamples?: number;
    answerTtftMedianMs?: number; answerTtftP95Ms?: number; answerTtftSamples?: number;
  };
  byModel: Record<string, UsageByModelEntry>;
  /** Model ids with records in the window that no longer exist in the config. */
  deletedModelIds?: string[];
  /** Experiments with calls in the window that the configuration no longer has (ROUT-1021). */
  deletedExperimentIds?: string[];
  /** Calls per caller in the window, before the caller filter narrowed it (T210). */
  byCallType?: Record<string, number>;
  /** Calls per request type in the window, before the type filter narrowed it (T210). */
  byRequestType?: Record<string, number>;
  /** Records of accessory requests per kind in the window, before the type filters narrowed it (ROUT-1110). */
  byAuxiliary?: Partial<Record<AuxiliaryKind, number>>;
  timeline: [string, number | null][];
  records: Array<UsageRecord>;
  /** Requests still being served: no tokens or cost yet. */
  inFlight?: InFlightRequest[];
  pagination?: { page: number; pageSize: number; totalRecords: number; totalPages: number };
  /** Only present when the call asked for it with `savings: true`. */
  savings?: SavingsSummary;
  /** Only present when the call asked for it with `series: true`. */
  series?: UsageSeries;
  /** Only present when the call asked for it with `cacheQuota: true` (ROUT-1259). */
  cacheQuota?: CacheQuotaSummary;
}

export interface GetUsageOptions {
  /** The `cacheQuota` block: cache and quota measures of the same records (ROUT-1259). */
  cacheQuota?: boolean;
  period?: string;
  routerId?: string;
  from?: string;
  to?: string;
  page?: number;
  pageSize?: number;
  routerIds?: string[];
  modelIds?: string[];
  tokenIds?: string[];
  /** Experiments whose token the calls came in on (ROUT-1021). */
  experimentIds?: string[];
  callType?: string;
  requestType?: string;
  auxiliary?: string;
  outcome?: string;
  /** HTTP status of the failed attempt (e.g. `429`), or `unknown` for a failed call with no recorded status (ROUT-1098). */
  status?: string;
  sessionId?: string;
  endUserId?: string;
  /** Only calls that moved their conversation to another model (ROUT-1108). */
  cacheSwitch?: boolean;
  /** `key=value`, same syntax as the CLI `--tag`. Anything without both parts is ignored. */
  tag?: string;
  /** Ask the service for the counterfactual block. Costs a config read, so opt in. */
  savings?: boolean;
  /** Ask the service for the savings series over time. Same cost as `savings`, so opt in. */
  series?: boolean;
}

/** The filters of the Usage page as query parameters: one definition for /usage and /usage/aggregate. */
function setUsageFilters(params: URLSearchParams, opts?: GetUsageOptions): void {
  if (opts?.routerIds?.length) params.set('routerIds', opts.routerIds.join(','));
  if (opts?.modelIds?.length)   params.set('modelIds',   opts.modelIds.join(','));
  if (opts?.tokenIds?.length)   params.set('tokenIds',   opts.tokenIds.join(','));
  if (opts?.experimentIds?.length) params.set('experimentIds', opts.experimentIds.join(','));
  if (opts?.callType && opts.callType !== 'all') params.set('callType', opts.callType);
  if (opts?.requestType && opts.requestType !== 'all') params.set('requestType', opts.requestType);
  if (opts?.auxiliary && opts.auxiliary !== 'all') params.set('auxiliary', opts.auxiliary);
  if (opts?.outcome  && opts.outcome  !== 'all') params.set('outcome',  opts.outcome);
  if (opts?.status && opts.status !== 'all') params.set('status', opts.status);
  if (opts?.sessionId) params.set('sessionId', opts.sessionId);
  if (opts?.endUserId) params.set('endUserId', opts.endUserId);
  if (opts?.cacheSwitch) params.set('cacheSwitch', 'true');
  const eq = opts?.tag?.indexOf('=') ?? -1;
  if (opts?.tag && eq > 0 && eq < opts.tag.length - 1) params.set(`tag[${opts.tag.slice(0, eq)}]`, opts.tag.slice(eq + 1));
}

export const getUsage = (period = 'monthly', routerId?: string, from?: string, to?: string, page?: number, pageSize?: number, opts?: GetUsageOptions) => {
  const params = new URLSearchParams({ period });
  if (routerId) params.set('routerId', routerId);
  if (from) params.set('from', from);
  if (to)   params.set('to', to);
  if (page != null) params.set('page', String(page));
  if (pageSize != null) params.set('pageSize', String(pageSize));
  setUsageFilters(params, opts);
  if (opts?.savings) params.set('savings', '1');
  if (opts?.series) params.set('series', '1');
  if (opts?.cacheQuota) params.set('cacheQuota', '1');
  return request<UsageStats>(`/usage?${params.toString()}`);
};

/** Usage grouped by model, router token or router, optionally against the window just before (ROUT-1100). */
export const getUsageAggregate = (groupBy: UsageGroupBy, opts: GetUsageOptions & { compare?: boolean }) => {
  const params = new URLSearchParams({ groupBy, period: opts.from || opts.to ? 'custom' : 'all' });
  if (opts.from) params.set('from', opts.from);
  if (opts.to) params.set('to', opts.to);
  if (opts.compare) params.set('compare', 'previous');
  setUsageFilters(params, opts);
  return request<UsageAggregateResponse>(`/usage/aggregate?${params.toString()}`);
};

/** Token consumption on quota models (ROUT-1062), the same window and router/token filters as the Usage page. */
export const getQuotaConsumption = (opts: { from?: string; to?: string; routerIds?: string[]; tokenIds?: string[]; experimentIds?: string[] }) => {
  const params = new URLSearchParams({ period: opts.from || opts.to ? 'custom' : 'all' });
  if (opts.from) params.set('from', opts.from);
  if (opts.to) params.set('to', opts.to);
  if (opts.routerIds?.length) params.set('routerIds', opts.routerIds.join(','));
  if (opts.tokenIds?.length) params.set('tokenIds', opts.tokenIds.join(','));
  if (opts.experimentIds?.length) params.set('experimentIds', opts.experimentIds.join(','));
  return request<QuotaConsumptionResponse>(`/usage/quota-consumption?${params.toString()}`);
};

export interface TimelineFilters {
  from?: string;
  to?: string;
  routerIds?: string[];
  tokenIds?: string[];
  experimentIds?: string[];
  sessionId?: string;
  endUserId?: string;
  kind?: string;
  outcome?: string;
  /** HTTP status filter, as in the usage filters (ROUT-1098). */
  status?: string;
  modelIds?: string[];
  requestType?: string;
  auxiliary?: string;
  /** `'true'` keeps only the calls that moved their conversation to another model (ROUT-1108). */
  cacheSwitch?: string;
  /** `key=value`, as the Usage tag filter */
  tag?: string;
  page?: number;
  pageSize?: number;
}

export interface TimelineResponse {
  /** Requests still being served, newest first; empty past page 1 and under outcome/kind filters. */
  inFlight: InFlightRequest[];
  groups: TimelineGroup[];
  totals: { groups: number; /** Model requests only: MCP and proxy activity is not a request (ROUT-588). */ requests?: number; events: number; cost: number | null; unpricedCalls?: number; subscriptionCalls?: number; subscriptionOnly?: boolean; /** Successful calls without a provider token count (ROUT-663). */ unknownTokenCalls?: number; eventsByKind: Partial<Record<TimelineEventKind, number>> };
  pagination: { page: number; pageSize: number; totalRecords: number; totalPages: number };
}

/** Unified call timeline (ROUT-563). Empty and `all` filters are left out of the query. */
export const getTimeline = (f: TimelineFilters = {}) => {
  const params = new URLSearchParams({ period: f.from || f.to ? 'custom' : 'all' });
  const { tag, ...rest } = f;
  const eq = tag?.indexOf('=') ?? -1;
  if (tag && eq > 0 && eq < tag.length - 1) params.set(`tag[${tag.slice(0, eq)}]`, tag.slice(eq + 1));
  for (const [k, v] of Object.entries(rest)) {
    if (v == null || v === '' || v === 'all' || (Array.isArray(v) && v.length === 0)) continue;
    params.set(k, Array.isArray(v) ? v.join(',') : String(v));
  }
  return request<TimelineResponse>(`/timeline?${params.toString()}`);
};

export const getUsageRecord = (id: string) =>
  request<UsageRecord>(`/usage/${id}`);

/** One client request (all its calls) by trace id; its events say which call was the final one (ROUT-563). */
export const getTimelineGroup = (traceId: string) =>
  request<TimelineGroup>(`/timeline/${encodeURIComponent(traceId)}`);

export const getTrace = (id: string) =>
  request<{ trace: TraceEntry[]; open?: boolean }>(`/traces/${id}`);

/** Deletes captured prompt/response text from stored traces (needs trace:capture). */
export const deleteTraceContent = (filter: { routerId?: string; traceId?: string } = {}) => {
  const q = new URLSearchParams(filter as Record<string, string>).toString();
  return request<{ removed: number }>(`/traces/content${q ? `?${q}` : ''}`, { method: 'DELETE' });
};

export interface TraceStreamEvent {
  traceId: string;
  routerId?: string;
  correlationId?: string;
  topic: string;
  entry: TraceEntry;
}

/**
 * Live trace side channel. Resolves once the stream is open — the server has
 * subscribed by then, so a request fired afterwards loses no entry — and calls
 * `onEvent` for each one until the returned stop function runs.
 *
 * fetch, not EventSource: the bearer token has to travel in a header.
 */
export async function streamTraces(
  query: { correlationId?: string; routerId?: string; traceId?: string },
  onEvent: (event: TraceStreamEvent) => void,
): Promise<() => void> {
  const controller = new AbortController();
  const params = new URLSearchParams(Object.entries(query).filter(([, v]) => v) as [string, string][]);
  const stop = (): void => controller.abort();
  let res: Response;
  try {
    res = await fetch(`${BASE}/traces/stream?${params.toString()}`, {
      headers: authHeaders(),
      signal: controller.signal,
    });
  } catch {
    return stop; // no side channel: the stored trace is still fetched after the turn
  }
  if (!res.ok || !res.body) return stop;

  const reader = res.body.getReader();
  void (async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split('\n\n');
        buffer = frames.pop() ?? '';
        for (const frame of frames) {
          const line = frame.split('\n').find(l => l.startsWith('data: '));
          if (!line) continue; // keepalive comment
          try { onEvent(JSON.parse(line.slice(6)) as TraceStreamEvent); } catch { /* malformed frame */ }
        }
      }
    } catch { /* aborted or dropped */ }
  })();
  return stop;
}

// ── Provider Health ───────────────────────────────────────────────────────
export interface ProviderHealth {
  modelId: string;
  name: string;
  provider: string;
  status: 'healthy' | 'degraded' | 'unavailable' | 'cooldown' | 'nodata';
  errorRate: number;
  p95LatencyMs: number | null;
  requestsLastHour: number;
  lastSuccessAt: string | null;
  circuitState: ResilienceState;
  cooldownUntil: number | null;
  lockoutUntil: number | null;
  /** Requests with tools over five minutes; null = none (no data, not 0%) (ROUT-1128). */
  toolRequests: ToolRequestHealth | null;
}

export const getProviderHealth = () =>
  request<{ providers: ProviderHealth[] }>('/health/providers');


// ── Settings ──────────────────────────────────────────────────────────────
// Channel config types live in @routerly/shared — re-export for callers that import from api.ts
export type {
  EmailProvider,
  ChannelProvider,
  ChannelTargets,
  NotificationsConfig,
  NotificationChannel,
  DashboardChannelConfig,
  SmtpChannelConfig,
  SesChannelConfig,
  SendGridChannelConfig,
  AzureChannelConfig,
  GoogleChannelConfig,
  WebhookChannelConfig,
  SlackChannelConfig,
  TeamsChannelConfig,
  PagerDutyChannelConfig,
  DiscordChannelConfig,
  UsageRetentionConfig,
} from '@routerly/shared';

// backward-compat aliases
export type { SmtpChannelConfig as SmtpEmailConfig } from '@routerly/shared';
export type { SesChannelConfig as SesEmailConfig } from '@routerly/shared';
export type { SendGridChannelConfig as SendGridEmailConfig } from '@routerly/shared';
export type { AzureChannelConfig as AzureEmailConfig } from '@routerly/shared';
export type { GoogleChannelConfig as GoogleEmailConfig } from '@routerly/shared';
// ponytail: local imports for types used in interfaces defined below
import type { SmtpChannelConfig, SesChannelConfig, SendGridChannelConfig, AzureChannelConfig, GoogleChannelConfig, NotificationsConfig, UsageRetentionConfig } from '@routerly/shared';
export type EmailConfig = SmtpChannelConfig | SesChannelConfig | SendGridChannelConfig | AzureChannelConfig | GoogleChannelConfig;

export interface TelemetryConfig {
  enabled: boolean;
  installId: string;
  lastPingedVersion?: string;
}

export interface Settings {
  port: number;
  host: string;
  dashboardEnabled: boolean;
  logLevel: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
  /** Public base URL of the service — used in "How to connect" when dashboard runs on a different host. */
  publicUrl?: string;
  notifications?: NotificationsConfig;
  /** Distribution channel for updates: 'latest' | 'current' | 'next' | 'stable' | 'develop' | vX.Y.Z tag */
  channel?: string;
  /** Anonymous install metrics opt-in. Absent means the user has not been asked yet. */
  telemetry?: TelemetryConfig;
  /** When true, all users must have 2FA enabled to access the dashboard. */
  requireMfa?: boolean;
  /** Whether to expose the Prometheus-compatible /metrics endpoint (default true) */
  metricsEnabled?: boolean;
  /** Optional Bearer token required to access /metrics. Absent means no auth. */
  prometheusAuthToken?: string | undefined;
  /** Provider catalog repositories. */
  providerRepos?: ProviderRepo[];
  /** Non-loopback IPv4 addresses of the machine running the service — injected at runtime, not persisted. */
  localAddresses?: string[];
  /** URLs the service is actually reachable at, derived from the bind host — injected at runtime, not persisted. */
  listeningAddresses?: string[];
  /** Usage/billing history retention policy. Absent means no policy configured. */
  usageRetention?: UsageRetentionConfig;
  /** Instance-wide default dashboard language for users who haven't picked their own yet. Absent means English. */
  defaultLanguage?: string;
  /** Hours captured prompt/response text is kept in traces. Absent means 24. */
  traceContentRetentionHours?: number;
  /** The address this request reached the service on (x-forwarded-* honoured): the value to suggest for publicUrl. Not persisted. */
  detectedUrl?: string;
}

export const getSettings = () => request<Settings>('/settings');
/** `confirmDataLoss` answers the 422 `data_loss_unconfirmed` of a stricter retention (ROUT-1243). */
export const updateSettings = (data: Partial<Settings>, confirmDataLoss = false) =>
  request<Settings>('/settings', { method: 'PUT', body: JSON.stringify(confirmDataLoss ? { ...data, confirmDataLoss: true } : data) });

/** What the history files weigh and how the last cleanup went (`settings:read`, ROUT-1243). */
export const getUsageStorage = () => request<UsageStorage>('/usage/storage');

// ── System info ──────────────────────────────────────────────────────────────
export interface UpdateInfo {
  available: boolean;
  currentVersion: string;
  latestVersion: string;
  channel: string;
  releaseUrl?: string;
  checkedAt: string;
  status: 'ok' | 'disabled' | 'error' | 'no_channel';
  errorCode?: UpdateErrorCode;
  error?: string;
}

export interface SystemInfo {
  version: string;
  nodeVersion: string;
  platform: string;
  configDir: string;
  dataDir: string;
  uptimeSeconds: number;
  channel: string;
  rawChannel: string;
  isDocker: boolean;
  updateInfo: UpdateInfo | null;
  /** Effective bind address (ROUTERLY_PORT wins over settings.json); absent on older services. */
  host?: string;
  port?: number;
}

export const getSystemInfo = () => request<SystemInfo>('/system/info');

// ── Permission guard (RTR-04) ─────────────────────────────────────────────
export const getPermissionStatus = () => request<PermissionCheckStatus>('/system/permissions');
export const fixPermissions = () =>
  request<{ fixed: string[] }>('/system/permissions/fix', { method: 'POST', body: JSON.stringify({ confirm: true }) })
    .then(result => {
      // Multiple independent components poll permission status (App.tsx's
      // banner, PermissionGuardModal, SettingsPage's FilePermissionsSection).
      // A fix from any one of them must refresh all of them — mirrors the
      // 'lr-permission-blocked' event above.
      window.dispatchEvent(new CustomEvent('lr-permission-fixed'));
      return result;
    });

export const checkForUpdates = () => request<UpdateInfo>('/system/update-check');
export const triggerUpdate = () => request<{ message: string }>('/system/update', { method: 'POST' });

export interface AvailableReleases {
  channels: string[];
  versions: string[];
  /** Version each named channel currently points to; unresolved channels are omitted. */
  channelVersions?: Record<string, string>;
  /** Set when GitHub could not be queried: why the version list is empty. */
  errorCode?: UpdateErrorCode;
}
export const getAvailableReleases = () => request<AvailableReleases>('/system/releases');

export const testNotificationChannel = (channelId: string, to: string) =>
  request<{ ok: boolean; message: string; fixedSecure?: boolean }>('/notifications/test', {
    method: 'POST',
    body: JSON.stringify({ channelId, to }),
  });

// ── Notification channel CRUD ─────────────────────────────────────────────────

/**
 * A channel as returned by GET endpoints — secret fields are replaced with
 * '********' by the service, so they are typed optional here.
 */
export type RedactedChannel = Record<string, unknown> & {
  id: string;
  provider: string;
  name?: string;
  events?: string[];
  targets?: {
    roles?: string[];
    permissions?: string[];
    users?: string[];
  };
};

export const getNotificationChannels = () =>
  request<RedactedChannel[]>('/notifications/channels');

export const getNotificationChannel = (id: string) =>
  request<RedactedChannel>(`/notifications/channels/${id}`);

export const createNotificationChannel = (body: Record<string, unknown>) =>
  request<RedactedChannel>('/notifications/channels', {
    method: 'POST',
    body: JSON.stringify(body),
  });

export const updateNotificationChannel = (id: string, patch: Record<string, unknown>) =>
  request<RedactedChannel>(`/notifications/channels/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });

export const deleteNotificationChannel = (id: string) =>
  request<void>(`/notifications/channels/${id}`, { method: 'DELETE' });

export const testOpenAIOAuth = (authFilePath?: string, connectionId?: string) =>
  request<{ ok: boolean; accountId?: string; expiresAt?: string | null; error?: string }>(
    '/test/openai-oauth',
    { method: 'POST', body: JSON.stringify({ authFilePath, connectionId }) },
  );

export interface OpenAILogin {
  loginId: string;
  status: 'pending' | 'completed' | 'expired' | 'denied' | 'cancelled' | 'error';
  verificationUrl: string;
  userCode: string;
  expiresAt: string;
  interval: number;
  connectionId?: string;
  error?: string;
}

export const startOpenAILogin = (body: { label?: string | undefined; connectionId?: string | undefined }) =>
  request<OpenAILogin>('/oauth/openai/login', { method: 'POST', body: JSON.stringify(body) });

export const getOpenAILogin = (loginId: string) =>
  request<OpenAILogin>(`/oauth/openai/login/${encodeURIComponent(loginId)}`);

export const cancelOpenAILogin = (loginId: string) =>
  request<OpenAILogin>(`/oauth/openai/login/${encodeURIComponent(loginId)}`, { method: 'DELETE' });

// ── Profile (current user) ────────────────────────────────────────────────
export interface Me {
  id: string;
  email: string;
  roleId: string;
  permissions?: string[];
  language?: string;
  /** Instance default language (Settings › General), sent to every role. */
  defaultLanguage?: string;
}

// AuthProvider and LanguageProvider both ask for /me when a session is restored: share one request.
let meInFlight: Promise<Me> | undefined;
export const getMe = () => (meInFlight ??= request<Me>('/me').finally(() => { meInFlight = undefined; }));
export const updateMe = (data: { currentPassword: string; newPassword: string }) =>
  request<Me>('/me', { method: 'PUT', body: JSON.stringify(data) });
export const updateMyLanguage = (language: string) =>
  request<{ language: string }>('/me/language', { method: 'PATCH', body: JSON.stringify({ language }) });

// ── Notification inbox (#91) ───────────────────────────────────────────────
import type { NotificationCategory, NotificationIncidentEvent } from '@routerly/shared';
export type { NotificationCategory, NotificationIncidentEvent };

export interface InboxItem {
  id: string;
  event: string;
  severity: 'info' | 'warning' | 'critical';
  timestamp: string;
  details: Record<string, unknown>;
  read: boolean;
  /** Set when the event belongs to a traced request (T50). */
  traceId?: string;
  /** How many events the incident folded together; 1 for a plain notification. */
  eventCount?: number;
  /** The folded sequence, sent by the detail route only. */
  events?: NotificationIncidentEvent[];
}

export interface InboxPagination {
  page: number;
  pageSize: number;
  totalRecords: number;
  totalPages: number;
}

/** Flat-list fetch (NotificationBell, opt-in probe). */
export const getNotificationInbox = (opts: { limit?: number; unreadOnly?: boolean } = {}) => {
  const q = new URLSearchParams();
  if (opts.limit) q.set('limit', String(opts.limit));
  if (opts.unreadOnly) q.set('unreadOnly', 'true');
  const qs = q.toString();
  return request<{ items: InboxItem[]; unreadCount: number; enabled: boolean }>(`/notifications/inbox${qs ? `?${qs}` : ''}`);
};

/** Paginated fetch with filters (notifications table). */
export const getNotificationInboxPage = (opts: {
  page: number;
  pageSize: number;
  severity?: 'info' | 'warning' | 'critical';
  event?: string;
  category?: NotificationCategory;
  unreadOnly?: boolean;
  from?: string;
  to?: string;
}) => {
  const q = new URLSearchParams();
  q.set('page', String(opts.page));
  q.set('pageSize', String(opts.pageSize));
  if (opts.severity) q.set('severity', opts.severity);
  if (opts.event) q.set('event', opts.event);
  if (opts.category) q.set('category', opts.category);
  if (opts.unreadOnly) q.set('unreadOnly', 'true');
  if (opts.from) q.set('from', opts.from);
  if (opts.to) q.set('to', opts.to);
  return request<{ items: InboxItem[]; pagination: InboxPagination; unreadCount: number; enabled: boolean }>(
    `/notifications/inbox?${q.toString()}`,
  );
};

export const getNotificationInboxItem = (id: string) =>
  request<InboxItem>(`/notifications/inbox/${id}`);

export const markNotificationsRead = (body: { ids?: string[]; all?: boolean }) =>
  request<{ updated: number }>('/notifications/inbox/read', { method: 'POST', body: JSON.stringify(body) });

export const markNotificationsUnread = (body: { ids?: string[]; all?: boolean }) =>
  request<{ updated: number }>('/notifications/inbox/unread', { method: 'POST', body: JSON.stringify(body) });

export const deleteNotifications = (body: { ids?: string[]; all?: boolean }) =>
  request<{ deleted: number }>('/notifications/inbox/delete', { method: 'POST', body: JSON.stringify(body) });

// ── Playground presets (#99) ──────────────────────────────────────────────
export interface PlaygroundPreset {
  id: string;
  name: string;
  systemPrompt: string;
  messages?: Array<{ role: 'user' | 'assistant'; content: string }>;
}

export const getPlaygroundPresets = (routerId: string) =>
  request<PlaygroundPreset[]>(`/routers/${routerId}/playground-presets`);

export const createPlaygroundPreset = (routerId: string, data: { name: string; systemPrompt: string; messages?: Array<{ role: 'user' | 'assistant'; content: string }> }) =>
  request<PlaygroundPreset>(`/routers/${routerId}/playground-presets`, { method: 'POST', body: JSON.stringify(data) });

export const deletePlaygroundPreset = (routerId: string, presetId: string) =>
  request<void>(`/routers/${routerId}/playground-presets/${presetId}`, { method: 'DELETE' });

// ── Audit ─────────────────────────────────────────────────────────────────────

export interface AuditEntry {
  id: string;
  timestamp: string;
  userId: string;
  email: string;
  endpoint: string;
  action: string;
  result: 'success' | 'forbidden' | 'error';
  details?: Record<string, unknown>;
}

/** One entry as GET /api/audit/:id answers it: what an undo would restore and the entries that already undid it (ROUT-1234). */
export interface AuditEntryDetail extends AuditEntry {
  revert?: { fields: string[]; skipped: { field: string; reason: 'redacted' | 'not_revertible' }[]; requires: Permission[]; reason?: string; message?: string };
  revertedBy?: string[];
}

/** POST /api/audit/:id/revert (ROUT-1205): `changeId` is the new entry, absent when the save changed nothing. */
export interface AuditRevertResult { revertOf: string; changeId?: string; reverted: string[]; skipped: { field: string; reason: string }[] }

/** A field of a 409 `config_change_conflict`: what the undo expected and what is stored now (`*` = object removed). */
export interface ConfigConflict { field: string; expected: unknown; current: unknown }

export interface AuditPage {
  entries: AuditEntry[];
  pagination: { page: number; pageSize: number; totalRecords: number; totalPages: number };
}

// ── Integrations ──────────────────────────────────────────────────────────────

export const getIntegrations = () =>
  request<Integration[]>('/integrations');

export const getIntegration = (id: string) =>
  request<Integration>(`/integrations/${encodeURIComponent(id)}`);

export const createIntegration = (body: Record<string, unknown>) =>
  request<Integration>('/integrations', { method: 'POST', body: JSON.stringify(body) });

export const updateIntegration = (id: string, patch: Record<string, unknown>) =>
  request<Integration>(`/integrations/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });

export const deleteIntegration = (id: string) =>
  request<void>(`/integrations/${id}`, { method: 'DELETE' });

export const testIntegration = (id: string) =>
  request<IntegrationTestResult>(`/integrations/${id}/test`, { method: 'POST' });

export const getAuditLog = (params?: { userId?: string; action?: string; result?: string; from?: string; to?: string; withChanges?: boolean; page?: number; pageSize?: number }) => {
  const q = new URLSearchParams();
  if (params?.userId)                       q.set('userId', params.userId);
  if (params?.action)                       q.set('action', params.action);
  if (params?.result && params.result !== 'all') q.set('result', params.result);
  if (params?.withChanges)                  q.set('withChanges', 'true');
  if (params?.from)                         q.set('from', params.from);
  if (params?.to)                           q.set('to', params.to);
  if (params?.page)                         q.set('page', String(params.page));
  if (params?.pageSize)                     q.set('pageSize', String(params.pageSize));
  return request<AuditPage>(`/audit${q.size ? '?' + q : ''}`);
};

export const getAuditEntry = (id: string) => request<AuditEntryDetail>(`/audit/${encodeURIComponent(id)}`);

export const revertAuditEntry = (id: string, confirmDisableSecurity: boolean, confirmDataLoss = false) =>
  request<AuditRevertResult>(`/audit/${encodeURIComponent(id)}/revert`, {
    method: 'POST',
    body: JSON.stringify({ ...(confirmDisableSecurity ? { confirmDisableSecurity: true } : {}), ...(confirmDataLoss ? { confirmDataLoss: true } : {}) }),
  });

// ── Provider connections & model instances ───────────────────────────────────

export interface ProviderDescriptor {
  id: string;
  label: string;
  protocol: 'openai' | 'anthropic' | 'gemini' | 'custom' | 'decision';
  supportLevel: 'native' | 'compatible' | 'oauth' | 'web';
  nativeCapabilities: ModelCapabilities;
  /** A quota reader answers for this provider at its default address (ROUT-1371). */
  quotaRead?: boolean;
}

export const getProviderDescriptors = () => request<ProviderDescriptor[]>('/providers/descriptors');

/**
 * Connection as returned by the API. Secrets are redacted server-side; only non-secret
 * cloud config fields (region, resource names, router id) are returned so the edit form
 * can prefill them, exactly like the model detail form.
 */
export interface Connection {
  id: string;
  providerId: string;
  /** Upstream provider behind a `custom` connection, e.g. `deepseek` (T205). */
  providerName?: string;
  label: string;
  credentials?: Record<string, string>;
  endpoint?: string;
  /** Endpoint really used: `endpoint`, else the provider default (read-only, never sent back). */
  resolvedEndpoint?: string;
  enabled: boolean;
  privacy?: PrivacyMetadata;
  /** Models of this connection are loaded from the provider catalog (absent = off). */
  catalogSync?: boolean;
  /** Explicit quota flag (ROUT-1059): absent = decided by the provider and declared windows. */
  quotaBased?: boolean;
  /** Equivalent price read by the Cheapest and Decision policies; absent = the public price of each model. */
  quotaCost?: QuotaCost;
  catalogSeen?: string[];
  /** Real-quota sources (header, declared windows); absent = headers on, nothing declared. */
  quota?: ConnectionQuota;
  /** Provider-limit pause (ROUT-1277): null = none; absent = resilience module off, state unknown. */
  pause?: ConnectionPause | null;
}

/** Real-quota windows of a connection, each resolved along the source chain (ROUT-570). */
export const getConnectionQuota = (id: string) =>
  request<{ windows: QuotaWindowStatus[]; weights: EffectiveQuotaWeights[]; providerRead?: ProviderReadStatus; pause?: ConnectionPause | null }>(`/connections/${encodeURIComponent(id)}/quota`);
/** Reads the provider's quota now (`connections:manage`); `read: false` = read too recently. */
export const refreshConnectionQuota = (id: string) =>
  request<{ read: boolean; providerRead: ProviderReadStatus; windows: QuotaWindowStatus[] }>(`/connections/${encodeURIComponent(id)}/quota/refresh`, { method: 'POST' });
/** Every connection with its quota windows and read state, in one request; with `routerId`, that router's, with its quota-throttle marks. */
export const getConnectionsQuota = (routerId?: string) =>
  request<Array<Connection & { windows?: QuotaWindowStatus[]; providerRead?: ProviderReadStatus }>>(`/connections?quota=1${routerId ? `&routerId=${encodeURIComponent(routerId)}` : ''}`);
export const getConnections = () => request<Connection[]>('/connections');
/** Models the provider says it serves (cached 10 min; `refresh` reads again). `kind`: what the model is for; `inCatalog`: the catalog can price it; `instanceId`: the model already added. */
/** `label` omitted or blank: the server names the connection after its provider. */
export const createConnection = (data: {
  providerId: string; providerName?: string; label?: string; credentials: Record<string, string>;
  endpoint?: string; enabled: boolean; catalogSync?: boolean; privacy?: PrivacyMetadata; quota?: ConnectionQuota; quotaBased?: boolean; quotaCost?: QuotaCost;
}) => request<Connection & { sync?: CatalogSyncSummary }>('/connections', { method: 'POST', body: JSON.stringify(data) });
export const updateConnection = (id: string, data: Partial<{
  providerId: string; providerName: string; label: string; credentials: Record<string, string>;
  endpoint?: string; enabled: boolean; catalogSync: boolean; privacy: PrivacyMetadata | null; quota: ConnectionQuota | null; quotaBased: boolean | null; quotaCost: QuotaCost | null;
}>) => request<Connection & { sync?: CatalogSyncSummary }>(`/connections/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) });
export const syncConnection = (id: string) =>
  request<CatalogSyncSummary>(`/connections/${encodeURIComponent(id)}/sync`, { method: 'POST' });
export const startGithubCopilotDeviceFlow = () =>
  request<{ deviceCode: string; userCode: string; verificationUri: string; expiresIn: number; interval: number }>(
    '/connections/github-copilot/device-code', { method: 'POST' });
export const pollGithubCopilotDeviceFlow = (deviceCode: string) =>
  request<{ status: 'pending' | 'slow_down' | 'expired' | 'denied' | 'no_access' } | { status: 'authorized'; authorizationId: string }>(
    '/connections/github-copilot/device-poll', { method: 'POST', body: JSON.stringify({ deviceCode }) });
export const deleteConnection = (id: string) => request<void>(`/connections/${encodeURIComponent(id)}`, { method: 'DELETE' });

// ── Personal MCP tools and access tokens of the signed-in user ───────────────

import type { AccessToken, McpToolAccessKind } from '@routerly/shared';

export interface McpToolRow {
  name: string;
  scope: 'read' | 'write';
  description: string;
  sourceModule: string;
  /** Permission the tool is gated on. */
  permission: Permission;
  alsoAllowed?: Permission[];
  /** Which MCP tokens can use the tool. */
  access: McpToolAccessKind;
}

/** A stored token as the API returns it: everything but the hash. */
export type AccessTokenRow = Omit<AccessToken, 'tokenHash'>;

/** Without a token: the tools the user's permissions open. With one of their MCP tokens: exactly what it can use. */
export const getMyMcpTools = (tokenId?: string) =>
  request<McpToolRow[]>(`/me/mcp-tools${tokenId ? `?tokenId=${encodeURIComponent(tokenId)}` : ''}`);
export const getMyAccessTokens = () => request<AccessTokenRow[]>('/me/access-tokens');
/** The raw `token` is returned once, here, and never again. */
export const createMyAccessToken = (body: { name: string; audience: AccessToken['audience']; expiresAt?: string; permissions?: string[] }) =>
  request<AccessTokenRow & { token: string }>('/me/access-tokens', { method: 'POST', body: JSON.stringify(body) });
export const deleteMyAccessToken = (id: string) =>
  request<void>(`/me/access-tokens/${encodeURIComponent(id)}`, { method: 'DELETE' });

export interface Instance {
  id: string;
  connectionId: string;
  upstreamModelId: string;
  cost?: { inputPerMillion: number; outputPerMillion: number; cachePerMillion?: number; cacheWritePerMillion?: number; pricingTiers?: PricingTier[] };
  contextWindow: number;
  limits?: Limit[];
  capabilities?: ModelCapabilities;
}

export const getInstances = () => request<Instance[]>('/instances');
export const createInstance = (data: {
  connectionId: string; upstreamModelId: string; cost?: Instance['cost']; contextWindow: number;
  limits?: Limit[]; capabilities?: ModelCapabilities;
}) => request<Instance>('/instances', { method: 'POST', body: JSON.stringify(data) });
export const updateInstance = (id: string, data: Partial<{
  connectionId: string; upstreamModelId: string; cost: Instance['cost']; contextWindow: number;
  limits?: Limit[]; capabilities?: ModelCapabilities;
}>) => request<Instance>(`/instances/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) });
export const deleteInstance = (id: string) => request<void>(`/instances/${encodeURIComponent(id)}`, { method: 'DELETE' });

// ── Resilience ───────────────────────────────────────────────────────────
import type { ResilienceLevel, ResilienceState, ToolRequestHealth } from '@routerly/shared';
export type { ResilienceLevel, ResilienceState } from '@routerly/shared';

/** `includeModels` (level connection only) also ends the provider-limit pauses of the connection's models. */
export const resetResilience = (body?: { level: ResilienceLevel; id: string; includeModels?: boolean }) =>
  request<{ ok: true; modelIds?: string[] }>('/resilience/reset', { method: 'POST', body: JSON.stringify(body ?? {}) });

// ── Profiles (routing, optimizer, security) ───────────────────────────────
import type {
  
  Profile, ProfileKind, RoutingProfile, OptimizerProfile, SecurityProfile,
} from '@routerly/shared';
export type {
  SelectorType, FallbackStrategyType,
  Profile, ProfileKind, RoutingProfile, OptimizerProfile, SecurityProfile,
} from '@routerly/shared';

/** Body of a create: kind and label are required, the rest defaults server-side. */
export type CreateProfileBody =
  /** `baseId`: the profile a copy starts from; the models it already holds are not refused. */
  { baseId?: string } & (
  | ({ kind: 'routing'; label: string } & Partial<Pick<RoutingProfile, 'policies' | 'selector' | 'fallbackStrategy' | 'rankingAlgorithm' | 'callConfig'>> & { privacyRequirements?: PrivacyRequirements })
  | ({ kind: 'optimizer'; label: string } & Partial<Pick<OptimizerProfile, 'optimizers'>>)
  | ({ kind: 'security'; label: string } & Partial<Pick<SecurityProfile, 'guardrails' | 'pii'>>));

/** Patch body: only the fields of the profile's own kind are accepted server-side. */
export type UpdateProfileBody = { label?: string } & Partial<
  Pick<RoutingProfile, 'policies' | 'selector' | 'fallbackStrategy' | 'rankingAlgorithm' | 'callConfig' | 'traceContent'> & { privacyRequirements: PrivacyRequirements | null } &
  Pick<OptimizerProfile, 'optimizers'> &
  Pick<SecurityProfile, 'guardrails' | 'pii'>
>;

export const getProfiles = (kind?: ProfileKind) =>
  request<Profile[]>(`/profiles${kind ? `?kind=${encodeURIComponent(kind)}` : ''}`);
export const createProfile = (data: CreateProfileBody) =>
  request<Profile>('/profiles', { method: 'POST', body: JSON.stringify(data) });
export const cloneProfile = (baseId: string, label: string) =>
  request<Profile>('/profiles/clone', { method: 'POST', body: JSON.stringify({ baseId, label }) });
export const updateProfile = (id: string, data: UpdateProfileBody) =>
  request<Profile>(`/profiles/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) });
export const deleteProfile = (id: string) => request<void>(`/profiles/${encodeURIComponent(id)}`, { method: 'DELETE' });
/**
 * Binds one or more kinds at once. Omitted kinds are left as they are. A string
 * assigns that profile, `{ mode: 'custom' }` goes back to the router's own
 * settings, `null` is profile mode with no profile (optimizer and security only).
 * `revision` is the router's (from the page or the previous write in the same save).
 */
export const assignRouterProfiles = (
  routerId: string,
  body: Partial<Record<ProfileKind, string | null | { mode: 'custom' }>> & { revision: string },
) => request<Router>(`/routers/${encodeURIComponent(routerId)}/profiles`, { method: 'PUT', body: JSON.stringify(body) });

// ── Experiments (T73) ─────────────────────────────────────────────────────────

export type {
  ExperimentConfig as Experiment,
  ExperimentJudge,
  ExperimentMetrics,
  ExperimentRotation,
  ExperimentStickyKey,
  ExperimentVariant,
  ExperimentVariantMetrics,
} from '@routerly/shared';
import type { ExperimentConfig, ExperimentJudge, ExperimentMetrics, ExperimentRotation, ExperimentStickyKey, ExperimentVariant } from '@routerly/shared';

/** The list and detail routes blank out the token value: only creation returns it. */
export type MaskedExperiment = Omit<ExperimentConfig, 'tokens'> & { tokens: RouterToken[] };

/** A variant added in the form has no id yet: the service mints one on save. */
export type ExperimentVariantInput = Omit<ExperimentVariant, 'id'> & { id?: string };

export interface CreateExperimentBody {
  name: string;
  description?: string;
  rotation?: ExperimentRotation;
  stickyKey?: ExperimentStickyKey;
  variants: ExperimentVariantInput[];
  judge?: ExperimentJudge;
  minSamplesPerVariant?: number;
}

export type UpdateExperimentBody = Partial<CreateExperimentBody>;

// ── Spend groups (ROUT-625) ──
export type SpendGroup = SpendGroupConfig & { usage: SpendGroupUsage[]; affectedSpendLimits?: number };
export interface SpendGroupBody { name?: string; description?: string; parentId?: string | null; routerIds?: string[]; limits?: Limit[] }
export const getSpendGroups = () => request<SpendGroup[]>('/spend-groups');
/** `from`/`to` only together, and only for a group without limits (the service refuses them otherwise). */
export const getSpendGroupDashboard = (id: string, q: { limit?: number; from?: string; to?: string }) => {
  const params = new URLSearchParams();
  if (q.limit !== undefined) params.set('limit', String(q.limit));
  if (q.from && q.to) { params.set('from', q.from); params.set('to', q.to); }
  const qs = params.toString();
  return request<SpendGroupDashboard>(`/spend-groups/${encodeURIComponent(id)}/dashboard${qs ? `?${qs}` : ''}`);
};
export const createSpendGroup = (data: SpendGroupBody) =>
  request<SpendGroupConfig>('/spend-groups', { method: 'POST', body: JSON.stringify(data) });
export const updateSpendGroup = (id: string, data: SpendGroupBody) =>
  request<SpendGroupConfig>(`/spend-groups/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) });
export const deleteSpendGroup = (id: string) =>
  request<void>(`/spend-groups/${encodeURIComponent(id)}`, { method: 'DELETE' });

// ── Spend limits on users and models ────────────────────────────────────────
/** A null target removes it (update only). */
export interface SpendLimitBody { userId?: string | null; modelId?: string | null; spendGroupId?: string | null; limits: Limit[] }
/** Every ceiling with its consumption: spend limits, group ceilings and model limits on all routers. */
export const getSpendLimits = () => request<SpendLimitView[]>('/spend-limits?view=all');
/** The user and model limits naming one user or one model, with their consumption. */
export const getSpendLimitsOf = (target: { userId: string } | { modelId: string }) =>
  request<SpendLimitView[]>(`/spend-limits?${new URLSearchParams(target)}`);
export const getSpendLimit = (id: string) => request<SpendLimitView>(`/spend-limits/${encodeURIComponent(id)}`);
export const createSpendLimit = (data: SpendLimitBody) =>
  request<SpendLimitConfig>('/spend-limits', { method: 'POST', body: JSON.stringify(data) });
export const updateSpendLimit = (id: string, data: SpendLimitBody) =>
  request<SpendLimitConfig>(`/spend-limits/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) });
export const deleteSpendLimit = (id: string) =>
  request<void>(`/spend-limits/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const getExperiments = () => request<MaskedExperiment[]>('/experiments');
export const getExperiment = (id: string) => request<MaskedExperiment>(`/experiments/${encodeURIComponent(id)}`);
/** `from`/`to` are ISO timestamps; omitting both measures the whole history. */
export const getExperimentMetrics = (id: string, window?: { from?: string; to?: string }) => {
  const qs = new URLSearchParams();
  if (window?.from) qs.set('from', window.from);
  if (window?.to) qs.set('to', window.to);
  const suffix = qs.toString() ? `?${qs}` : '';
  return request<ExperimentMetrics>(`/experiments/${encodeURIComponent(id)}/metrics${suffix}`);
};
/** The only response that carries the raw token: show it once, it is never readable again. */
export const createExperiment = (data: CreateExperimentBody) =>
  request<MaskedExperiment & { token: string }>('/experiments', { method: 'POST', body: JSON.stringify(data) });
/** A copy of an experiment: the service copies the stored configuration and issues a new token, returned once. */
export const cloneExperiment = (id: string, body: { name: string }) =>
  request<MaskedExperiment & { token?: string }>(`/experiments/${encodeURIComponent(id)}/clone`, { method: 'POST', body: JSON.stringify(body) });
export const updateExperiment = (id: string, data: UpdateExperimentBody) =>
  request<MaskedExperiment>(`/experiments/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(data) });
export const createExperimentToken = (id: string, token?: string, userId?: string) =>
  request<{ token: string; tokenInfo: RouterToken }>(`/experiments/${encodeURIComponent(id)}/tokens`, { method: 'POST', ...(token || userId ? { body: JSON.stringify({ ...(token ? { token } : {}), ...(userId ? { userId } : {}) }) } : {}) });
/** The user of an experiment token; `null` removes it. */
export const updateExperimentToken = (id: string, tokenId: string, userId: string | null) =>
  request<RouterToken>(`/experiments/${encodeURIComponent(id)}/tokens/${encodeURIComponent(tokenId)}`, { method: 'PUT', body: JSON.stringify({ userId }) });
export const deleteExperimentToken = (id: string, tokenId: string) =>
  request<void>(`/experiments/${encodeURIComponent(id)}/tokens/${encodeURIComponent(tokenId)}`, { method: 'DELETE' });
export const deleteExperiment = (id: string) =>
  request<void>(`/experiments/${encodeURIComponent(id)}`, { method: 'DELETE' });

// ── Optimizers ────────────────────────────────────────────────────────────
import type { LlmLinguaCheckpoint, Message, OptimizerConfig, OptimizerCacheMode, OptimizerId, OptimizerStep } from '@routerly/shared';
export type { OptimizerConfig, OptimizerId, OptimizerStep } from '@routerly/shared';

export interface InstalledOptimizer {
  id: OptimizerId;
  klass: string;
  installed: boolean;
}

export const getInstalledOptimizers = () => request<InstalledOptimizer[]>('/optimizers');

export interface OptimizerPreviewStep {
  id: OptimizerId;
  before: number;
  after: number;
  /** The prompt as this step left it, so consecutive steps can be diffed. */
  messages: Message[];
  /** The step changed the prompt and the change was rejected and rolled back. */
  rolledBack?: boolean;
  /** Why a step that saved nothing never ran, in the operator's words. */
  skipReason?: string;
  /** Set when the step is skipped to keep a provider's prompt cache. */
  skipCode?: 'prompt-cache';
}

export interface OptimizerPreviewResult {
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
  perStep: OptimizerPreviewStep[];
  /** Which pipeline ran: the router's assigned profile or its custom steps. */
  pipeline?: { kind: 'profile' | 'custom' | 'none' | 'disabled'; profileId?: string; label: string };
  /** The prompt the whole pipeline would forward. */
  messages: Message[];
  /** How prompt cache affects the pipeline for this model or router. */
  cacheMode?: OptimizerCacheMode;
}

export const previewOptimizers = (body: {
  routerId?: string;
  /** Model the sample is addressed to, so context-window steps have a window. */
  model?: string;
  sampleMessages: Message[];
  /** Omit to run the router's own pipeline (assigned profile, else saved custom steps). */
  steps?: OptimizerStep[];
}) => request<OptimizerPreviewResult>('/optimizers/preview', { method: 'POST', body: JSON.stringify(body) });

/** Guardrails and PII policies a request on the router would run, as the service resolves them. */
export interface SecurityPreviewResult {
  pipeline: { kind: 'disabled' | 'profile' | 'custom' | 'none'; profileId?: string; label: string };
  guardrails: GuardrailConfig;
  pii: PiiConfig;
  /** What acts on a request: enabled rules (injection detection counts as one) and enabled PII policies. */
  active: { rules: number; piiPolicies: number };
}

/** Omit `security` for what the router runs now; pass a not yet saved choice to preview it. */
export const previewSecurity = (body: { routerId: string; security?: string | null | { mode: 'custom' } }) =>
  request<SecurityPreviewResult>('/security/preview', { method: 'POST', body: JSON.stringify(body) });

/** One installable LLMLingua-2 checkpoint, as the service host reports it. */
export interface LlmLinguaCheckpointState extends LlmLinguaCheckpoint {
  state: 'absent' | 'downloading' | 'ready';
  /** The one a step with no `model` runs on. */
  isDefault: boolean;
  /** 0-100 while downloading, absent otherwise. */
  progress?: number;
  loadedBytes?: number;
  totalBytes?: number;
  error?: string;
}

/** State of the optional LLMLingua-2 checkpoints on the service host. */
export interface LlmLinguaModelState {
  /** The package is present on the service host. */
  runtimeInstalled: boolean;
  /** Present AND loadable here; false with runtimeInstalled true means a native library fails to load (e.g. glibc-only on Alpine). */
  runtimeUsable: boolean;
  runtimeReason?: 'not_installed' | 'load_failed';
  /** Raw technical error, diagnosis only. */
  runtimeDetail?: string;
  checkpoints: LlmLinguaCheckpointState[];
}

export const getLlmLinguaModel = () => request<LlmLinguaModelState>('/optimizers/llmlingua2/model');

/** Starts one download and returns at once: the caller polls getLlmLinguaModel. */
export const installLlmLinguaModel = (key?: string) =>
  request<LlmLinguaModelState>('/optimizers/llmlingua2/model', {
    method: 'POST',
    body: JSON.stringify(key ? { key } : {}),
  });

// ── Client configurator ──────────────────────────────────────────────────
import type { ClientMeta } from '@routerly/shared';
export type { ClientMeta, SupportState, WireFormat } from '@routerly/shared';

export interface ClientListItem extends ClientMeta {
  /** Gateway root as this request reached it; snippet builders append `/v1`. */
  baseUrl: string;
}

export interface ClientsResponse {
  enabled: boolean;
  clients: ClientListItem[];
  /** Non-loopback IPv4 addresses of the machine running the service. */
  advertisedAddresses: string[];
  /** Where `clients[].baseUrl` comes from: the Public URL, or the address this request reached the service on. */
  baseUrlSource?: 'publicUrl' | 'request';
  /** `baseUrl` only works on the machine running Routerly (localhost, 127.x, ::1). */
  baseUrlLoopback?: boolean;
}

/** 404s (as an ApiError with `status === 404`) when the client-configurator module is disabled. */
export const getClients = () => request<ClientsResponse>('/clients');


// ── Playground Debug panel layout (per-browser preference) ───────────────────
const PLAYGROUND_DEBUG_KEY = 'lr_playground_debug';
export interface PlaygroundDebugLayout { width: number | null; collapsed: boolean }

export function getPlaygroundDebugLayout(): PlaygroundDebugLayout {
  try {
    const v = JSON.parse(localStorage.getItem(PLAYGROUND_DEBUG_KEY) ?? 'null');
    return {
      width: typeof v?.width === 'number' && Number.isFinite(v.width) ? v.width : null,
      collapsed: v?.collapsed === true,
    };
  } catch { return { width: null, collapsed: false }; }
}

export function setPlaygroundDebugLayout(layout: PlaygroundDebugLayout): void {
  try { localStorage.setItem(PLAYGROUND_DEBUG_KEY, JSON.stringify(layout)); } catch { /* storage unavailable */ }
}

// ── MCP servers (gateway) ────────────────────────────────────────────────────
import type { McpServerView, McpGatewayView, McpGatewaySecretView, McpCatalogEntry, McpGatewayAccess, McpTransport } from '@routerly/shared';
export type { McpTransport, McpServerView, McpGatewayView, McpGatewaySecretView, McpCatalogEntry, McpGatewayAccess };

export interface McpServerBody {
  id?: string;
  label?: string;
  transport?: McpTransport;
  url?: string;
  /** Local server: a null value keeps the stored one; names not listed are removed. */
  stdio?: { command: string; args: string[]; env: Record<string, string | null> };
  enabled?: boolean;
  /** A null value keeps the stored value of that header; names not listed are removed. */
  headers?: Record<string, string | null>;
  tools?: Record<string, { enabled: boolean; scope: 'read' | 'write' }>;
  timeoutMs?: number;
  maxResponseBytes?: number;
  catalogId?: string;
  /** OAuth sign-in; `null` turns it off, a `null` secret keeps the stored one. */
  auth?: { type: 'oauth'; clientId?: string; clientSecret?: string | null; scope?: string } | null;
}

export const startMcpOAuth = (id: string) =>
  request<{ authorizationUrl: string; redirectUri: string }>(`/mcp-servers/${encodeURIComponent(id)}/oauth/start`, { method: 'POST' });
export const disconnectMcpOAuth = (id: string) =>
  request<{ removed: boolean; remoteRevoked: boolean }>(`/mcp-servers/${encodeURIComponent(id)}/oauth`, { method: 'DELETE' });
export const getMcpOAuthRedirectUri = () => request<{ redirectUri: string; publicUrlWarning: boolean }>('/mcp-servers/oauth/redirect-uri');
export const getMcpServers = () => request<McpServerView[]>('/mcp-servers');
export const getMcpServer = (id: string) => request<McpServerView>(`/mcp-servers/${encodeURIComponent(id)}`);
export const createMcpServer = (body: McpServerBody) =>
  request<McpServerView>('/mcp-servers', { method: 'POST', body: JSON.stringify(body) });
export const updateMcpServer = (id: string, body: McpServerBody) =>
  request<McpServerView>(`/mcp-servers/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(body) });
export const deleteMcpServer = (id: string) =>
  request<void>(`/mcp-servers/${encodeURIComponent(id)}`, { method: 'DELETE' });
export const discoverMcpServer = (id: string) =>
  request<McpServerView>(`/mcp-servers/${encodeURIComponent(id)}/discover`, { method: 'POST' });
export const testMcpServer = (id: string) =>
  request<{ ok: boolean; tools: string[] }>(`/mcp-servers/${encodeURIComponent(id)}/test`, { method: 'POST' });

// ── MCP gateways, their secrets and the server catalog ───────────────────────
export interface McpGatewayBody {
  id?: string;
  label?: string;
  enabled?: boolean;
  access?: McpGatewayAccess;
  /** Needed (true) to switch to open access: the operator confirms the risk. */
  confirmOpen?: boolean;
  exposes?: Record<string, string[]>;
  /** Member servers: only these can be exposed. */
  servers?: string[];
}
export interface McpSecretBody {
  name?: string;
  expiresAt?: string | null;
  scope?: Record<string, string[]> | null;
  limits?: Limit[];
}
const gw = (id: string) => `/mcp-gateways/${encodeURIComponent(id)}`;
export const getMcpGateways = () => request<McpGatewayView[]>('/mcp-gateways');
export const getMcpGateway = (id: string) => request<McpGatewayView>(gw(id));
export const createMcpGateway = (body: McpGatewayBody) =>
  request<McpGatewayView>('/mcp-gateways', { method: 'POST', body: JSON.stringify(body) });
export const updateMcpGateway = (id: string, body: McpGatewayBody) =>
  request<McpGatewayView>(gw(id), { method: 'PUT', body: JSON.stringify(body) });
export const deleteMcpGateway = (id: string) => request<void>(gw(id), { method: 'DELETE' });
export const createMcpGatewaySecret = (id: string, body: McpSecretBody) =>
  request<{ secret: McpGatewaySecretView; value: string }>(`${gw(id)}/secrets`, { method: 'POST', body: JSON.stringify(body) });
export const updateMcpGatewaySecret = (id: string, secretId: string, body: Partial<Omit<McpSecretBody, 'expiresAt' | 'scope'>> & { expiresAt?: string | null; scope?: Record<string, string[]> | null }) =>
  request<McpGatewaySecretView>(`${gw(id)}/secrets/${encodeURIComponent(secretId)}`, { method: 'PUT', body: JSON.stringify(body) });
export const revokeMcpGatewaySecret = (id: string, secretId: string) =>
  request<void>(`${gw(id)}/secrets/${encodeURIComponent(secretId)}`, { method: 'DELETE' });
export const getMcpCatalog = () => request<McpCatalogEntry[]>('/mcp-catalog');

// ── Configuration export and import (ROUT-1311) ───────────────────────────
const configPost = <T>(path: string, body: unknown) => request<T>(`/config/${path}`, { method: 'POST', body: JSON.stringify(body) });
export const exportConfig = (body: ConfigExportRequest) => configPost<ConfigExportDocument>('export', body);
export const previewConfigImport = (body: ConfigImportPreviewRequest) => configPost<ConfigImportPreview>('import/preview', body);
export const importConfig = (body: ConfigImportRequest) => configPost<ConfigImportResult>('import', body);
