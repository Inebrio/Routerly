import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams, useSearchParams, useLocation } from 'react-router-dom';
import { Plus, X, ChevronDown, ArrowLeft, FlaskConical, ExternalLink } from 'lucide-react';
import { getModels, getModelLimits, type LimitStatus, createModel, updateModel, getModelUsages, testOpenAIOAuth, testModel, detectModelReasoning, getProviders, getProviderDescriptors, getConnections, type Model, type ModelCapabilities, type PricingTier, type PriceWindow, type Limit, type LimitMetric, type LimitPeriod, type RollingUnit, type CatalogEntry, type ProviderCatalog, type Connection } from '../api';
import { CAPABILITY_KEYS, THINKING_LEVELS, normalizeCapabilities, servingKind, capabilitiesForKind, isSubscriptionModel, isQuotaModel } from '@routerly/shared';
import type { EffectiveReasoning, ThinkingLevel } from '@routerly/shared';
import type { PrivacyMetadata, SelectableKind, ModelUsage } from '@routerly/shared';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { TargetSpendLimits } from '../components/TargetSpendLimits';
import { ConnectionQuotaSection } from '../components/ConnectionQuotaSection';
import { fmtLimit } from '../components/LimitRowsEditor';
import { fmtUsed } from '../components/LimitUsageList';
import { usePolling } from '../hooks/usePolling';
import { localTime } from '../utils/localTime';
import { UsageList } from '../components/UsageList';
import { PrivacyEffects } from '../components/PrivacyEffects';
import { PrivacyMetadataEditor, privacyForSave, privacyMetadataInvalid } from '../components/PrivacyMetadataEditor';
import { SearchableSelect } from '../components/SearchableSelect';
import { TriStateToggle } from '../components/TriStateToggle';
import { SegmentedChoice } from '../components/SegmentedChoice';
import { AdvancedSettings } from '../components/AdvancedSettings';
import { PriceWindowEditor, windowsToRows, rowsToWindows, windowRowsInvalid, type WindowRow } from '../components/PriceWindowEditor';
import { ReadOnlyContext } from '../components/readOnlyContext';
import { useAuth } from '../AuthContext';
import { useProviderLabels } from '../hooks/useProviderLabels';
import { ConnectionCredentialsFields, oauthTokenBlocksSave } from '../components/ConnectionCredentialsFields';
import { useFieldErrors } from '../hooks/useFieldErrors';
import DecisionEgressNotice from '../components/DecisionEgressNotice';
import { Toggle } from '../components/Toggle';

type Provider = string;
type ProviderModel = {
  id: string;
  /** Absent = the catalog publishes no price: the model is "price not tracked" (ROUT-547). */
  input?: number;
  output?: number;
  cache?: number;
  cacheWrite?: number;
  contextWindow?: number;
  notes?: string;
  deprecated?: boolean;
  pricingTiers?: Array<{
    metric: string;
    above: number;
    input: number;
    output: number;
    cache?: number;
  }>;
  capabilities?: ModelCapabilities;
};

// ── Constants ──────────────────────────────────────────────────────────────────
// Label keys (translated at render time via t()) — reuses the identical option
// sets already defined under routers.token.edit.* for limit metric/period/unit.
const PROVIDER_LABEL_KEYS: Partial<Record<string, string>> = {
  'anthropic-oauth': 'models.form.providerLabels.anthropicOauth',
  'openai-oauth': 'models.form.providerLabels.openaiOauth',
  'github-copilot': 'models.form.providerLabels.githubCopilot',
};

const METRIC_OPTION_KEYS = [
  { value: 'context_tokens', labelKey: 'models.form.tiers.metricContextTokens' },
];

// ── Limit types ────────────────────────────────────────────────────────────────
type LimitRow = {
  metric: LimitMetric;
  windowType: 'period' | 'rolling' | 'session' | 'days';
  period: LimitPeriod;
  rollingAmount: string;
  rollingUnit: RollingUnit;
  sessionHours: string;
  periodDays: string;
  anchorDate: string;
  value: string;
  /** Provider quota fields (ROUT-683) */
  unitsPerCall?: string;
  global?: boolean;
  providerWindow?: string;
  providerMaxPercent?: string;
  reference?: string;
};

/** Quota fields only apply to provider units and to session / N-day windows (same rule as the CLI wizard). */
const isQuotaRow = (r: Pick<LimitRow, 'metric' | 'windowType'>) => r.metric === 'provider_units' || r.windowType === 'session' || r.windowType === 'days';

/** A cost limit can name a window too (`balance`, ROUT-1366); a window already set is never hidden nor dropped on save. */
const hasProviderWindow = (r: LimitRow) => isQuotaRow(r) || r.metric === 'cost' || !!r.providerWindow;

/** A ceiling needs a window it is a share of (a `balance` is a floor, not an allowance). */
const takesCeiling = (r: LimitRow) => hasProviderWindow(r) && !!r.providerWindow?.trim() && r.providerWindow.trim() !== 'balance';

const LIMIT_METRIC_OPTION_KEYS: { value: LimitMetric; labelKey: string }[] = [
  { value: 'cost',          labelKey: 'routers.token.edit.limitMetric.cost'         },
  { value: 'calls',         labelKey: 'routers.token.edit.limitMetric.calls'        },
  { value: 'input_tokens',  labelKey: 'routers.token.edit.limitMetric.input_tokens' },
  { value: 'output_tokens', labelKey: 'routers.token.edit.limitMetric.output_tokens'},
  { value: 'total_tokens',  labelKey: 'routers.token.edit.limitMetric.total_tokens' },
  { value: 'provider_units', labelKey: 'models.form.limits.providerUnits' },
];

const PERIOD_OPTION_KEYS: { value: LimitPeriod; labelKey: string }[] = [
  { value: 'hourly',   labelKey: 'routers.token.edit.period.hourly'  },
  { value: 'daily',    labelKey: 'routers.token.edit.period.daily'   },
  { value: 'weekly',   labelKey: 'routers.token.edit.period.weekly'  },
  { value: 'monthly',  labelKey: 'routers.token.edit.period.monthly' },
  { value: 'yearly',   labelKey: 'routers.token.edit.period.yearly'  },
];

const ROLLING_UNIT_OPTION_KEYS: { value: RollingUnit; labelKey: string }[] = [
  { value: 'second', labelKey: 'routers.token.edit.rollingUnit.second' },
  { value: 'minute', labelKey: 'routers.token.edit.rollingUnit.minute' },
  { value: 'hour',   labelKey: 'routers.token.edit.rollingUnit.hour'   },
  { value: 'day',    labelKey: 'routers.token.edit.rollingUnit.day'    },
  { value: 'week',   labelKey: 'routers.token.edit.rollingUnit.week'  },
  { value: 'month',  labelKey: 'routers.token.edit.rollingUnit.month' },
];

const EMPTY_LIMIT_ROW: LimitRow = {
  metric: 'cost', windowType: 'period', period: 'monthly',
  rollingAmount: '24', rollingUnit: 'hour', sessionHours: '5', periodDays: '7', anchorDate: new Date().toISOString().slice(0, 10), value: '',
};

/** Convert a row to the API Limit object */
function rowToLimit(r: LimitRow): Limit {
  const base = baseRowToLimit(r);
  const q = isQuotaRow(r);
  return {
    ...base,
    ...(r.metric === 'provider_units' ? { unitsPerCall: parseFloat(r.unitsPerCall ?? '1') || 1 } : {}),
    ...(q && r.global ? { scope: 'global' as const } : {}),
    ...(hasProviderWindow(r) && r.providerWindow?.trim() ? { providerWindow: r.providerWindow.trim() } : {}),
    ...(takesCeiling(r) && r.providerMaxPercent ? { providerMaxPercent: Number(r.providerMaxPercent) } : {}),
    ...(r.reference ? { reference: r.reference } : {}),
  };
}

function baseRowToLimit(r: LimitRow): Limit {
  if (r.windowType === 'session') {
    return { metric: r.metric, windowType: 'session', sessionHours: parseFloat(r.sessionHours) || 5, value: parseFloat(r.value) };
  }
  if (r.windowType === 'days') {
    return { metric: r.metric, windowType: 'days', periodDays: parseInt(r.periodDays) || 7, anchorDate: new Date(r.anchorDate).toISOString(), value: parseFloat(r.value) };
  }
  if (r.windowType === 'rolling') {
    return { metric: r.metric, windowType: 'rolling', rollingAmount: parseInt(r.rollingAmount) || 1, rollingUnit: r.rollingUnit, value: parseFloat(r.value) };
  }
  return { metric: r.metric, windowType: 'period', period: r.period, value: parseFloat(r.value) };
}

/** Convert a saved Limit back to a row (handles old `window` field for backward compat) */
function limitToRow(l: Limit): LimitRow {
  return {
    ...baseLimitToRow(l),
    ...(l.unitsPerCall !== undefined ? { unitsPerCall: String(l.unitsPerCall) } : {}),
    ...(l.scope === 'global' ? { global: true } : {}),
    ...(l.providerWindow ? { providerWindow: l.providerWindow } : {}),
    ...(l.providerMaxPercent !== undefined ? { providerMaxPercent: String(l.providerMaxPercent) } : {}),
    ...(l.reference ? { reference: l.reference } : {}),
  };
}

function baseLimitToRow(l: Limit): LimitRow {
  const base = { sessionHours: String(l.sessionHours ?? 5), periodDays: String(l.periodDays ?? 7), anchorDate: (l.anchorDate ?? new Date().toISOString()).slice(0, 10) };
  if (l.windowType === 'session' || l.windowType === 'days') {
    return { metric: l.metric, windowType: l.windowType, period: 'daily', rollingAmount: '24', rollingUnit: 'hour', ...base, value: String(l.value) };
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const legacyWindow = (l as any).window as string | undefined;
  const legacyPeriodMap: Record<string, LimitPeriod> = {
    minute: 'hourly', hour: 'hourly', day: 'daily', week: 'weekly', month: 'monthly', year: 'yearly',
  };
  if (l.windowType === 'rolling') {
    return { metric: l.metric, windowType: 'rolling', period: 'daily', rollingAmount: String(l.rollingAmount ?? 24), rollingUnit: l.rollingUnit ?? 'hour', ...base, value: String(l.value) };
  }
  return { metric: l.metric, windowType: 'period', period: l.period ?? (legacyWindow ? legacyPeriodMap[legacyWindow] : undefined) ?? 'monthly', rollingAmount: '24', rollingUnit: 'hour', ...base, value: String(l.value) };
}

// ── Types ──────────────────────────────────────────────────────────────────────
type TierRow = {
  metric: string;
  above: string;
  input: string;
  output: string;
  cache: string;
};

const EMPTY_TIER: TierRow = {
  metric: 'context_tokens',
  above: '',
  input: '',
  output: '',
  cache: '',
};

/** `decision` (ROUT-1105) is declared on a chat provider; a decision provider derives it (its own branch in the form). */
/** The type (chat, embedding, decision) has its own control; the rows are the capabilities of a chat model. */
const EDITABLE_CAPABILITY_KEYS = CAPABILITY_KEYS.filter(k => k !== 'embedding' && k !== 'decision');
const KIND_OPTIONS: SelectableKind[] = ['chat', 'embedding', 'decision'];

/** Declared capabilities as the form edits them: canonical `tools`; `decision` kept when declared true. */
function editableCapabilities(caps: ModelCapabilities | null | undefined): ModelCapabilities {
  const { decision, ...rest } = normalizeCapabilities(caps as Parameters<typeof normalizeCapabilities>[0]) ?? {};
  return decision === true ? { ...rest, decision: true } : rest;
}

const EMPTY_FORM = {
  customId: '',
  customProviderName: '',
  id: '',
  provider: 'openai' as Provider,
  endpoint: '',
  apiKey: '',
  cfClearance: '',
  inputPerMillion: '',
  outputPerMillion: '',
  cachePerMillion: '',
  cacheWritePerMillion: '',
  contextWindow: '',
  timeout: '',
  // Azure OpenAI
  azureResourceName: '',
  azureDeploymentId: '',
  azureApiVersion: '',
  // AWS Bedrock
  awsRegion: '',
  awsAccessKeyId: '',
  awsSecretAccessKey: '',
  awsSessionToken: '',
  // Google Vertex AI
  vertexProjectId: '',
  vertexLocation: '',
  vertexServiceAccountKey: '',
};

// ── Helpers ────────────────────────────────────────────────────────────────────
function generateId(provider: string, modelId: string, existingIds: string[]): string {
  if (!modelId || modelId === '__custom__') return '';
  const base = `${provider}/${modelId}`;
  if (!existingIds.includes(base)) return base;
  let n = 1;
  while (existingIds.includes(`${base}_${n}`)) n++;
  return `${base}_${n}`;
}

// ── Component ──────────────────────────────────────────────────────────────────
/** Hostname of an http(s) URL, null otherwise: a catalog source is shown as a link only when it is a web page. */
function httpHost(url: string): string | null {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.hostname : null;
  } catch {
    return null;
  }
}

/** Upstream model id of an OpenAI-compatible server (custom, OmniRoute): typed by hand, nothing is read from the provider. */
function UpstreamModelField({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const { t } = useTranslation();
  return (
    <input className="form-input"
      aria-label={t('models.form.identification.model')}
      value={value}
      onChange={e => onChange(e.target.value)}
      placeholder={t('models.form.identification.upstreamModelPlaceholder')}
      required />
  );
}

/** Dedicated page: create (`/models/new`) or edit (`/models/:id`). `?from=connection&connection=ID` returns to that connection. */
export function ModelFormPage() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { id: routeId } = useParams<{ id?: string }>();
  const id = routeId;
  const [searchParams] = useSearchParams();
  const { state: locationState } = useLocation();
  const catalogEntry = (locationState as { catalogEntry?: CatalogEntry } | null)?.catalogEntry ?? null;
  const cloneSourceId = searchParams.get('clone') ? decodeURIComponent(searchParams.get('clone')!) : null;
  const prefillProvider = searchParams.get('provider');
  const prefillModelId = searchParams.get('modelId');
  const prefillConnection = searchParams.get('connection');
  // Opened from Discovery: saving or cancelling returns there, keeping the connection.
  const backTo = searchParams.get('from') === 'discover'
    ? `/dashboard/models/discover${prefillConnection ? `?connection=${encodeURIComponent(prefillConnection)}` : ''}`
    : searchParams.get('from') === 'connection'
      ? (prefillConnection ? `/dashboard/connections/${encodeURIComponent(prefillConnection)}` : '/dashboard/connections')
      : '/dashboard/models';
  const isEditing = Boolean(id);
  const isCloning = Boolean(cloneSourceId);
  const editingModelId = isEditing ? decodeURIComponent(id!) : null;

  const [catalog, setCatalog] = useState<ProviderCatalog>({});
  const PROVIDERS = Object.keys(catalog);
  const ENDPOINT_DEFAULTS: Record<string, string> = Object.fromEntries(
    /* v8 ignore next */ PROVIDERS.map(p => [p, catalog[p]?.endpoint ?? ''])
  );
  const PROVIDER_MODELS: Record<string, ProviderModel[]> = Object.fromEntries(
    /* v8 ignore next */ PROVIDERS.map(p => [p, (catalog[p]?.models ?? []) as ProviderModel[]])
  );

  const [models, setModels] = useState<Model[]>([]);
  const [loading, setLoading] = useState(isEditing);
  const [limitRead, setLimitRead] = useState<{ id: string; rows: LimitStatus[] } | null>(null);
  const [limitFailed, setLimitFailed] = useState(false);
  // Rows of the model on screen only: never the previous one's.
  const limitStatus = limitRead && limitRead.id === editingModelId ? limitRead.rows : [];
  const [testState, setTestState] = useState<null | 'loading' | { ok: boolean; latencyMs: number; error?: string; connection?: string }>(null);

  const [form, setForm] = useState(EMPTY_FORM);
  // No tracked price (OmniRoute aliases...): the calls are not priced; different from a price of 0 (free).
  const [priceUntracked, setPriceUntracked] = useState(false);
  const [tierRows, setTierRows] = useState<TierRow[]>([]);
  // Time-of-day price windows (ROUT-1328): sent only when the operator changed them, so a save never touches them otherwise.
  const [windowRows, setWindowRows] = useState<WindowRow[]>([]);
  const [windowTz, setWindowTz] = useState('UTC');
  const [windowsTouched, setWindowsTouched] = useState(false);
  const [showWindows, setShowWindows] = useState(false);
  const [limitRows, setLimitRows] = useState<LimitRow[]>([]);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showLimits, setShowLimits] = useState(false);
  // A model with no own limits can still have catalog-declared ones: open the section for them, once, so a
  // section the user has closed stays closed while the readings update.
  const limitsOpened = useRef<string>();
  const limitsFor = useRef(editingModelId);
  limitsFor.current = editingModelId;
  usePolling(useCallback(() => {
    const id = editingModelId;
    if (!id) return Promise.resolve();
    return getModelLimits(id).then(rows => {
      if (limitsFor.current !== id) return;
      setLimitRead({ id, rows });
      setLimitFailed(false);
      if (limitsOpened.current !== id) {
        limitsOpened.current = id;
        if (rows.length) setShowLimits(true);
      }
    }).catch(() => { if (limitsFor.current === id) setLimitFailed(true); });
  }, [editingModelId]));
  const [saving, setSaving] = useState(false);
  const fields = useFieldErrors();
  const [oauthTest, setOauthTest] = useState<{ status: 'idle' | 'testing' | 'ok' | 'error'; msg?: string }>({ status: 'idle' });
  const [err, setErr] = useState('');
  const [isCustomModel, setIsCustomModel] = useState(false);
  const [caps, setCaps] = useState<ModelCapabilities>({});
  // What the model is for (ROUT-1210). `initialKind`: the stored type of a model being edited: sent only when changed.
  const [kind, setKind] = useState<SelectableKind>('chat');
  const [initialKind, setInitialKind] = useState<SelectableKind | null>(null);
  const [kindTouched, setKindTouched] = useState(false);
  const [kindError, setKindError] = useState('');
  // Where the model is used, when a type change must be confirmed before the write (ROUT-1211).
  const [kindUsages, setKindUsages] = useState<ModelUsage[] | null>(null);
  const [fieldOverrides, setFieldOverrides] = useState<Record<string, boolean>>({});
  // What Ollama says about the model's reasoning (ROUT-1329); read from the service, never computed here.
  const [effective, setEffective] = useState<EffectiveReasoning | undefined>(undefined);
  const [detecting, setDetecting] = useState(false);
  const [detectError, setDetectError] = useState('');
  const [catalogDefaults, setCatalogDefaults] = useState<Model['catalogDefaults']>(undefined);
  const [connections, setConnections] = useState<Connection[]>([]);
  const [connMode, setConnMode] = useState<'preconfigured' | 'custom'>('custom');
  const [connectionId, setConnectionId] = useState('');
  const [decisionProviders, setDecisionProviders] = useState<string[]>([]);
  const { can } = useAuth();
  const providerLabel = useProviderLabels();
  // OpenAI-compatible servers (descriptor supportLevel 'compatible': custom, OmniRoute) store the upstream id;
  // with catalog models (OmniRoute aliases) the id is picked from the list like any catalog provider, else typed.
  const [compatibleProviders, setCompatibleProviders] = useState<string[]>([]);
  const isCompatible = compatibleProviders.includes(form.provider);
  const isDecisionProvider = decisionProviders.includes(form.provider);
  const canWrite = can('model:write');
  const savedConnectionId = models.find(m => m.id === editingModelId)?.connectionId;
  const savedConnection = connections.find(c => c.id === savedConnectionId);
  const isOllama = form.provider === 'ollama' || form.provider === 'ollama-cloud';
  // Ollama says the model does not reason: no reasoning controls, only a note when a stored value is ignored.
  const reasoningHidden = isOllama && effective?.supported === false;
  const showReasoning = Boolean(editingModelId) && isOllama && kind === 'chat' && effective !== undefined && (!reasoningHidden || effective.storedIgnored);

  async function redetect() {
    if (!editingModelId) return;
    setDetecting(true); setDetectError('');
    try { setEffective((await detectModelReasoning(editingModelId)).effective); }
    catch (e) { setDetectError(e instanceof Error ? e.message : t('models.form.reasoning.detectFailed')); }
    finally { setDetecting(false); }
  }
  // The model's own privacy override; undefined until touched, then a save keeps the stored value.
  const [privacy, setPrivacy] = useState<PrivacyMetadata | undefined>(undefined);

  useEffect(() => {
    async function init() {
      try {
        // Fetch catalog, models and connections in parallel; use locals directly to avoid state timing issues
        const [cat, allModels, conns] = await Promise.all([
          getProviders().catch(() => ({} as ProviderCatalog)),
          getModels(),
          // Without the permission the request would only come back 403.
          can('connections:read') ? getConnections().catch(() => [] as Connection[]) : Promise.resolve([] as Connection[]),
        ]);
        setCatalog(cat);
        if (can('connections:read')) getProviderDescriptors()
          .then(ds => {
            setDecisionProviders(ds.filter(d => d.nativeCapabilities.decision === true).map(d => d.id));
            setCompatibleProviders(ds.filter(d => d.supportLevel === 'compatible').map(d => d.id));
          })
          .catch(() => {});
        setModels(allModels);
        setConnections(conns);

        const catProviders = Object.keys(cat);
        /* v8 ignore next */ const catEndpoints: Record<string, string> = Object.fromEntries(catProviders.map(p => [p, cat[p]?.endpoint ?? '']));
        /* v8 ignore next */ const catModels: Record<string, ProviderModel[]> = Object.fromEntries(catProviders.map(p => [p, (cat[p]?.models ?? []) as ProviderModel[]]));

        if (isEditing && editingModelId) {
          const model = allModels.find(m => m.id === editingModelId);
          if (model) {
            editModel(model, catModels);
          } else {
            setErr(t('models.form.errors.modelNotFound'));
          }
        } else if (isCloning && cloneSourceId) {
          const source = allModels.find(m => m.id === cloneSourceId);
          if (source) {
            editModel(source, catModels);
            // Clear the ID so the user must choose a new one
            setForm(f => ({ ...f, customId: '' }));
            // Cloning always creates a new dedicated connection — never inherit a shared one.
            setConnMode('custom');
            setConnectionId('');
          } else {
            setErr(t('models.form.errors.sourceModelNotFound'));
          }
        } else {
          // Initialize new — honour ?provider=&modelId= from discovery, fall back to openai default
          // ponytail: reuse handleProviderChange logic inline to avoid calling a function that also resets form state mid-init
          const matchedConnection = prefillConnection ? conns.find(c => c.id === prefillConnection) : undefined;
          // A connection's provider is kept even when the catalog lacks it (ROUT-858): the picker shows it.
          const provider: Provider = (prefillProvider && catProviders.includes(prefillProvider))
            ? prefillProvider
            : matchedConnection
              ? (matchedConnection.providerId as Provider)
              : 'openai';

          // A connection of another provider (Discovery lists every provider) is not proposed:
          // it would stay selected but hidden and the save would be rejected.
          if (matchedConnection && matchedConnection.providerId === provider) {
            // Preselect the connection filtered from the Models page so "Add model" for a
            // specific connection lands the user directly on it instead of Custom.
            setConnMode('preconfigured');
            setConnectionId(matchedConnection.id);
          }

          if (catalogEntry) {
            const isPreset = Boolean(catModels[provider]?.find(m => m.id === catalogEntry.id));
            setIsCustomModel(!isPreset);
            /* v8 ignore next */
            setForm({ ...EMPTY_FORM, provider, endpoint: catEndpoints[provider] ?? '', id: catalogEntry.id });
            if (isPreset) {
              // Curated preset pricing/tiers/context wins over catalog — keeps both entry paths consistent
              applyPreset(provider, catalogEntry.id, catModels);
            } else {
              // Non-preset: seed from catalog; pricing is per-1k tokens → ×1000 for per-million form fields
              const entryKind: SelectableKind = catalogEntry.kind ?? (catalogEntry.decision === true ? 'decision' : catalogEntry.embedding === true ? 'embedding' : servingKind({ id: catalogEntry.id }));
              setKind(entryKind);
              setCaps(capabilitiesForKind({}, entryKind, catalogEntry.id) ?? {});
              setPriceUntracked(!catalogEntry.local && !catalogEntry.pricing);
              setForm(f => ({
                ...f,
                inputPerMillion: catalogEntry.local ? '0' : catalogEntry.pricing ? String(catalogEntry.pricing.inputPer1kTokens * 1000) : '',
                outputPerMillion: catalogEntry.local ? '0' : catalogEntry.pricing ? String(catalogEntry.pricing.outputPer1kTokens * 1000) : '',
                contextWindow: catalogEntry.contextWindow > 0 ? String(catalogEntry.contextWindow) : '',
              }));
            }
          } else {
            const firstModel = catModels[provider]?.[0];
            const seedId = prefillModelId ?? firstModel?.id ?? '';
            // ponytail: if prefillModelId is not a known preset, show custom input so the id is visible/editable
            const isPreset = Boolean(seedId && catModels[provider]?.find(m => m.id === seedId));
            setIsCustomModel(provider === 'custom' || (Boolean(prefillModelId) && !isPreset));
            setForm({ ...EMPTY_FORM, provider, endpoint: catEndpoints[provider] ?? '', id: seedId });
            if (seedId) applyPreset(provider, seedId, catModels);
          }
          // Same as picking the connection by hand (T205): a custom connection already names its upstream provider.
          const upstream = matchedConnection?.providerId === provider ? matchedConnection.providerName : undefined;
          if (upstream) setForm(f => ({ ...f, customProviderName: upstream }));
        }
      } catch (e) {
        setErr(e instanceof Error ? e.message : t('models.form.errors.loadFailed'));
      } finally {
        setLoading(false);
      }
    }
    init();
     
  }, [id, isEditing, editingModelId]);

  // ── Catalog override helpers ───────────────────────────────────────────────
  function setOverride(field: string, on: boolean) {
    setFieldOverrides(prev => on
      ? { ...prev, [field]: true }
      : Object.fromEntries(Object.entries(prev).filter(([k]) => k !== field)));
  }

  /** Loads windows (the catalog's) into the editor and marks them to be sent. */
  function adoptWindows(ws: PriceWindow[]) {
    setWindowRows(windowsToRows(ws)); setWindowTz(ws[0]?.timezone ?? 'UTC'); setWindowsTouched(true); setShowWindows(true);
  }

  function FieldBadge({ field }: { field: string }) {
    const overridden = !!fieldOverrides[field];
    const defVal = catalogDefaults?.[field as keyof typeof catalogDefaults];
    const hasCatalog = defVal !== undefined && defVal !== null;
    // Only show a badge when the catalog has data for this field
    if (!hasCatalog && !overridden) return null;

    const fmtDefault = () => {
      const nf = new Intl.NumberFormat(i18n.language);
      if (typeof defVal === 'number') return nf.format(defVal);
      // Price tiers read as text ("Oltre 200.000: 2,5 / 15"), never as JSON.
      if (field === 'pricingSchedule' && Array.isArray(defVal)) return (defVal as PriceWindow[]).map(w => `${w.label ?? `${w.from}-${w.to}`} ${w.from}-${w.to} ${w.timezone}: ${nf.format(w.inputPerMillion)} / ${nf.format(w.outputPerMillion)}`).join('; ');
      if (Array.isArray(defVal)) return (defVal as Array<{ above: number; inputPerMillion: number; outputPerMillion: number }>).map(x => `${t('models.form.tiers.above')} ${nf.format(x.above)}: ${nf.format(x.inputPerMillion)} / ${nf.format(x.outputPerMillion)}`).join('; ');
      /* v8 ignore next */ if (typeof defVal === 'boolean') return defVal ? t('models.form.badge.yes') : t('models.form.badge.no');
      /* v8 ignore else */ if (typeof defVal === 'object') return JSON.stringify(defVal);
      /* v8 ignore next */ return String(defVal);
    };

    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, marginLeft: 8 }}>
        {overridden ? (
          <span style={{ fontSize: '0.68rem', padding: '1px 6px', borderRadius: 9999, background: 'rgba(245,158,11,0.12)', color: '#f59e0b', fontWeight: 600 }}>
            {t('models.form.badge.override')}
          </span>
        ) : (
          <span style={{ fontSize: '0.68rem', padding: '1px 6px', borderRadius: 9999, background: 'rgba(34,197,94,0.12)', color: '#22c55e', fontWeight: 600 }}>
            {t('models.form.badge.auto')}
          </span>
        )}
        {hasCatalog && field !== 'capabilities' && (
          <span style={{ fontSize: '0.72rem', color: 'var(--text-muted)' }}>
            {t('models.form.badge.default', { value: fmtDefault() })}
          </span>
        )}
        {overridden && hasCatalog && (
          <button
            type="button"
            onClick={() => {
              setOverride(field, false);
              // Reset the form field to the catalog default
              /* v8 ignore start */
              if (field === 'inputPerMillion' || field === 'outputPerMillion' || field === 'cachePerMillion' || field === 'cacheWritePerMillion' || field === 'contextWindow') {
                setForm(f => ({ ...f, [field]: typeof defVal === 'number' ? String(defVal) : '' }));
              /* v8 ignore stop */
              } else if (field === 'pricingTiers' && Array.isArray(defVal)) {
                setTierRows((defVal as PricingTier[]).map(t => ({
                  metric: t.metric,
                  above: String(t.above),
                  input: String(t.inputPerMillion),
                  output: String(t.outputPerMillion),
                  cache: t.cachePerMillion != null ? String(t.cachePerMillion) : '',
                })));
              } else if (field === 'pricingSchedule' && Array.isArray(defVal)) {
                adoptWindows(defVal as PriceWindow[]);
              } else if (field === 'capabilities' && typeof defVal === 'object' && defVal !== null) {
                setCaps(editableCapabilities(defVal as ModelCapabilities));
              }
            }}
            style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', fontSize: '0.72rem', padding: 0, textDecoration: 'underline' }}
          >
            {t('models.form.badge.reset')}
          </button>
        )}
      </span>
    );
  }

  /** Sets the type and the declarations that follow it (the flags live in `caps`). `touch`: the operator chose it. */
  function applyKind(k: SelectableKind, upstreamId: string, touch: boolean, base?: ModelCapabilities) {
    setKind(k);
    setCaps(c => capabilitiesForKind(base ?? c, k, upstreamId) ?? {});
    if (touch) { setKindTouched(true); setKindError(''); setOverride('capabilities', true); }
  }

  /** The upstream id typed by hand reads as embedding or chat until the operator picks the type. */
  function typeUpstreamId(id: string) {
    setForm(f => ({ ...f, id }));
    if (!kindTouched && !editingModelId && !isCloning) applyKind(servingKind({ id }), id, false);
  }

  function applyPreset(provider: Provider, modelId: string, pm: Record<string, ProviderModel[]> = PROVIDER_MODELS) {
    const preset = pm[provider]?.find(m => m.id === modelId);
    // A type the operator picked is a choice, not a default: a preset fills prices, never the type.
    const presetKind = (derived: SelectableKind): SelectableKind => (kindTouched ? kind : derived);
    if (!preset) {
      setForm(f => ({ ...f, id: modelId, inputPerMillion: '', outputPerMillion: '', cachePerMillion: '', cacheWritePerMillion: '', contextWindow: '' }));
      setTierRows([]); setShowAdvanced(false);
      applyKind(presetKind(servingKind({ id: modelId })), modelId, false); setPriceUntracked(false);
      return;
    }
    const presetCaps = editableCapabilities(preset.capabilities);
    applyKind(presetKind(servingKind({ id: modelId, capabilities: presetCaps })), modelId, false, presetCaps);
    setPriceUntracked(preset.input === undefined || preset.output === undefined);
    setForm(f => ({
      ...f,
      id: modelId,
      inputPerMillion: preset.input !== undefined ? String(preset.input) : '',
      outputPerMillion: preset.output !== undefined ? String(preset.output) : '',
      cachePerMillion: preset.cache != null ? String(preset.cache) : '',
      cacheWritePerMillion: preset.cacheWrite != null ? String(preset.cacheWrite) : '',
      contextWindow: preset.contextWindow != null ? String(preset.contextWindow) : '',
    }));
    if (preset.pricingTiers?.length) {
      setTierRows(preset.pricingTiers.map(t => ({
        metric: t.metric,
        above: String(t.above),
        input: String(t.input),
        output: String(t.output),
        cache: t.cache != null ? String(t.cache) : '',
      })));
      setShowAdvanced(true);
    } else {
      setTierRows([]); setShowAdvanced(false);
    }
  }

  function handleProviderChange(provider: Provider) {
    const firstModel = PROVIDER_MODELS[provider]?.[0];
    setIsCustomModel(provider === 'custom');
    /* v8 ignore next */
    setForm({ ...EMPTY_FORM, provider, endpoint: ENDPOINT_DEFAULTS[provider] ?? '', id: firstModel?.id ?? '' });
    setPriceUntracked(false);
    setTierRows([]); setShowAdvanced(false);
    // The preconfigured list is filtered by provider — the previous selection no longer applies.
    setConnectionId('');
    if (firstModel) applyPreset(provider, firstModel.id);
  }

  function handleModelChange(modelId: string) {
    if (modelId === '__custom__') {
      setIsCustomModel(true);
      setForm(f => ({ ...f, id: '', inputPerMillion: '', outputPerMillion: '', cachePerMillion: '', cacheWritePerMillion: '', contextWindow: '', customId: '' }));
      setPriceUntracked(false);
      setTierRows([]); setShowAdvanced(false);
      return;
    }
    setIsCustomModel(false);
    setForm(f => ({ ...f, customId: '' }));
    applyPreset(form.provider, modelId);
  }

  function editModel(model: Model, pm: Record<string, ProviderModel[]> = PROVIDER_MODELS) {
    const provider = model.provider as Provider;

    // A model on its own dedicated connection has connectionId === `conn-for-<its id>` (created
    // by the backend for inline/Custom credentials). Any other connectionId means it's bound to
    // a connection shared with other models — default the toggle to Preconfigured in that case.
    const dedicatedConnId = `conn-for-${model.id}`;
    if (model.connectionId && model.connectionId !== dedicatedConnId) {
      setConnMode('preconfigured');
      setConnectionId(model.connectionId);
    } else {
      setConnMode('custom');
      setConnectionId('');
    }
    /* v8 ignore next */
    const providerPresets = pm[provider] ?? [];

    const prefix = `${provider}/`;
    let formId = '';
    let customId = '';
    let customModel = true;
    let customProviderName = '';

    if (provider === 'custom') {
      // For custom provider, the ID is stored as "{upstreamProvider}/{modelName}"
      // or just "{modelName}" if no prefix was set.
      if (model.id.includes('/')) {
        const slashIdx = model.id.indexOf('/');
        customProviderName = model.id.slice(0, slashIdx);
        // Prefer the explicit upstreamModelId field; fall back to the part after the slash.
        formId = model.upstreamModelId ?? model.id.slice(slashIdx + 1);
      } else {
        formId = model.upstreamModelId ?? model.id;
      }
      customModel = true;
    } else if (model.id.startsWith(prefix)) {
      // Prefer the explicit upstreamModelId (OmniRoute `auto/best-coding`, id `omniroute/auto/best-coding`).
      formId = model.upstreamModelId ?? model.id.slice(prefix.length);
      if (providerPresets.some(m => m.id === formId)) {
        customModel = false;
      }
    } else {
      // Routerly ID without the provider prefix: keep it as-is and prefill the upstream name
      // so the required "model name" field is not left empty (which blocked saving).
      customId = model.id;
      formId = model.upstreamModelId ?? model.id.slice(model.id.indexOf('/') + 1);
    }

    // If prices are 0 (model was created without specifying them), fall back to preset values
    const preset = providerPresets.find(m => m.id === formId);
    /* v8 ignore next */
    const presetInput = preset?.input ?? 0;
    /* v8 ignore next */
    const presetOutput = preset?.output ?? 0;
    // No stored cost = price not tracked: the form shows the switch on and empty fields, never a 0 or a preset price.
    const untracked = !model.cost;
    setPriceUntracked(untracked);
    const inputPrice  = untracked ? '' : model.cost!.inputPerMillion  > 0 ? model.cost!.inputPerMillion  : presetInput;
    const outputPrice = untracked ? '' : model.cost!.outputPerMillion > 0 ? model.cost!.outputPerMillion : presetOutput;
    const cachePrice  = model.cost?.cachePerMillion  != null ? model.cost.cachePerMillion : (untracked ? null : preset?.cache ?? null);
    const cacheWritePrice = model.cost?.cacheWritePerMillion != null ? model.cost.cacheWritePerMillion : (untracked ? null : preset?.cacheWrite ?? null);
    const ctxWindow   = model.contextWindow != null ? model.contextWindow : (preset?.contextWindow ?? null);

    setIsCustomModel(customModel);
    const modelCaps = editableCapabilities(model.capabilities);
    setCaps(modelCaps);
    // The server's `kind` is the answer; the stored flags and the id are the fallback for an older service.
    const storedKind: SelectableKind = model.kind ?? servingKind({ id: model.upstreamModelId || model.id, capabilities: modelCaps });
    setKind(storedKind);
    setInitialKind(storedKind);
    setFieldOverrides(model.fieldOverrides ? { ...model.fieldOverrides } as Record<string, boolean> : {});
    setEffective(model.effective);
    setPrivacy(model.privacy);
    setCatalogDefaults(model.catalogDefaults);
    setErr('');

    const m = model as Model & {
      azureResourceName?: string; azureDeploymentId?: string; azureApiVersion?: string;
      awsRegion?: string; awsAccessKeyId?: string; awsSessionToken?: string;
      vertexProjectId?: string; vertexLocation?: string; vertexServiceAccountKey?: string;
    };

    setForm(f => ({
      ...f,
      id: formId,
      customId: customId,
      customProviderName,
      provider,
      endpoint: model.endpoint,
      apiKey: '',
      cfClearance: '',
      inputPerMillion: String(inputPrice),
      outputPerMillion: String(outputPrice),
      cachePerMillion: cachePrice != null ? String(cachePrice) : '',
      cacheWritePerMillion: cacheWritePrice != null ? String(cacheWritePrice) : '',
      contextWindow: ctxWindow != null ? String(ctxWindow) : '',
      timeout: model.timeout != null ? String(model.timeout) : '',
      azureResourceName: m.azureResourceName ?? '',
      azureDeploymentId: m.azureDeploymentId ?? '',
      azureApiVersion: m.azureApiVersion ?? '',
      awsRegion: m.awsRegion ?? '',
      awsAccessKeyId: m.awsAccessKeyId ?? '',
      awsSecretAccessKey: '',
      awsSessionToken: m.awsSessionToken ?? '',
      vertexProjectId: m.vertexProjectId ?? '',
      vertexLocation: m.vertexLocation ?? '',
      vertexServiceAccountKey: '',
    }));

    // Resolve limits: prefer new `limits`, fall back to legacy `globalThresholds`
    const resolvedLimits: LimitRow[] = model.limits?.length
      ? model.limits.map(limitToRow)
      : [
          ...(model.globalThresholds?.daily   != null ? [limitToRow({ metric: 'cost', windowType: 'period', period: 'daily',   value: model.globalThresholds.daily   })] : []),
          ...(model.globalThresholds?.weekly  != null ? [limitToRow({ metric: 'cost', windowType: 'period', period: 'weekly',  value: model.globalThresholds.weekly  })] : []),
          ...(model.globalThresholds?.monthly != null ? [limitToRow({ metric: 'cost', windowType: 'period', period: 'monthly', value: model.globalThresholds.monthly })] : []),
        ];

    setLimitRows(resolvedLimits);
    setShowLimits(v => v || resolvedLimits.length > 0);

    const savedWindows = model.cost?.pricingSchedule ?? [];
    setWindowRows(windowsToRows(savedWindows)); setWindowTz(savedWindows[0]?.timezone ?? 'UTC');
    setWindowsTouched(false); setShowWindows(savedWindows.length > 0);

    if (model.cost?.pricingTiers?.length) {
      setTierRows(model.cost.pricingTiers.map(t => ({
        metric: t.metric,
        above: String(t.above),
        input: String(t.inputPerMillion),
        output: String(t.outputPerMillion),
        cache: t.cachePerMillion != null ? String(t.cachePerMillion) : '',
      })));
      setShowAdvanced(true);
    } else {
      setTierRows([]); setShowAdvanced(false);
    }
  }

  function addTier() {
    setTierRows(rows => [...rows, { ...EMPTY_TIER }]);
    setShowAdvanced(true);
    setOverride('pricingTiers', true);
  }

  function removeTier(idx: number) {
    setTierRows(rows => rows.filter((_, i) => i !== idx));
    setOverride('pricingTiers', true);
  }

  function updateTier(idx: number, field: keyof TierRow, value: string) {
    setTierRows(rows => rows.map((r, i) => i === idx ? { ...r, [field]: value } : r));
    setOverride('pricingTiers', true);
  }

  /* v8 ignore next 7 */
  function _effectiveId(): string {
    if (form.customId.trim()) return form.customId.trim();
    const prefix = form.provider === 'custom' && form.customProviderName.trim()
      ? form.customProviderName.trim()
      : form.provider;
    return generateId(prefix, form.id, models.filter(m => m.id !== editingModelId).map(m => m.id));
  }

  async function handleTestOAuth() {
    setOauthTest({ status: 'testing' });
    try {
      const res = await testOpenAIOAuth(form.apiKey || undefined);
      if (res.ok) {
        const expStr = res.expiresAt ? new Date(res.expiresAt).toLocaleString() : t('models.form.oauth.unknownExpiry');
        setOauthTest({ status: 'ok', msg: t('models.form.oauth.accountOk', { account: res.accountId, expires: expStr }) });
      } else {
        setOauthTest({ status: 'error', msg: res.error ?? t('models.form.oauth.unknownError') });
      }
    } catch (e) {
      setOauthTest({ status: 'error', msg: e instanceof Error ? e.message : String(e) });
    }
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    await saveModel({});
  }

  /** `confirmed`: the type-change confirmation already ran (ROUT-1211), so the usages check is skipped. */
  async function saveModel(opts: { confirmed?: boolean }) {
    // A token with a space inside is not sent: the field says why (ROUT-935).
    if (oauthTokenBlocksSave(form.provider, form.apiKey)) return;
    fields.reset();
    setErr(''); setSaving(true);
    const idPrefix = form.provider === 'custom' && form.customProviderName.trim()
      ? form.customProviderName.trim()
      : form.provider;
    const finalId = form.customId.trim() || generateId(idPrefix, form.id, models.filter(m => m.id !== editingModelId).map(m => m.id));
    if (!finalId) { setErr(t('models.form.errors.idRequired')); setSaving(false); return; }
    if (isCloning && models.some(m => m.id === finalId)) { setErr(t('models.form.errors.duplicateId', { id: finalId })); setSaving(false); return; }
    if (connMode === 'preconfigured' && !connectionId) { setErr(t('models.form.errors.selectConnection')); setSaving(false); return; }
    if (limitRows.some(r => takesCeiling(r) && r.providerMaxPercent && !(Number(r.providerMaxPercent) >= 1 && Number(r.providerMaxPercent) <= 100))) { setErr(t('models.form.limits.providerMaxPercentInvalid')); setSaving(false); return; }
    if (privacyMetadataInvalid(privacy)) { setErr(t('privacy.errors.invalid')); setSaving(false); return; }
    const privacyPayload = privacyForSave(privacy);

    if (windowsTouched && !priceUntracked && windowRowsInvalid(windowRows, windowTz)) { setErr(t('models.form.windows.invalidRows')); setSaving(false); setShowWindows(true); return; }
    const pricingTiersPayload: PricingTier[] = tierRows
      .filter(t => t.above && t.input && t.output)
      .map(t => ({
        metric: t.metric,
        above: parseFloat(t.above),
        inputPerMillion: parseFloat(t.input),
        outputPerMillion: parseFloat(t.output),
        ...(t.cache ? { cachePerMillion: parseFloat(t.cache) } : {}),
      }));

    // A decision provider (TypeSafe) serves decision models only; the chat declarations belong to chat models.
    const effKind: SelectableKind = isDecisionProvider ? 'decision' : kind;
    const sendKind = !editingModelId || effKind !== initialKind;
    setKindError('');
    // A model Ollama says does not reason takes no reasoning default (the write rule would refuse it).
    const { thinking: _t, thinkingLevel: _l, ...capsNoReasoning } = caps;
    const sentCaps = capabilitiesForKind(effKind === 'chat' ? (reasoningHidden ? capsNoReasoning : caps) : {}, effKind, form.id.trim()) ?? {};

    // Changing the type of a model in use: the places using it are shown and confirmed before the write (ROUT-1211).
    if (editingModelId && sendKind && canWrite && !opts.confirmed) {
      let usages: ModelUsage[];
      try { usages = await getModelUsages([finalId]); }
      catch (e) { setErr(e instanceof Error ? e.message : t('models.form.errors.saveFailed')); setSaving(false); return; }
      if (usages.length) { setSaving(false); setKindUsages(usages); return; }
    }

    try {
      const payload = {
        id: finalId,
        provider: form.provider,
        ...(connMode === 'preconfigured'
          ? { connectionId }
          : {
              endpoint: form.endpoint,
              ...(form.apiKey ? { apiKey: form.apiKey } : {}),
              /* v8 ignore next */ ...(form.cfClearance ? { cfClearance: form.cfClearance } : {}),
              ...(isCloning && cloneSourceId && !form.apiKey ? { cloneFrom: cloneSourceId } : {}),
              // Azure OpenAI
              ...(form.azureResourceName ? { azureResourceName: form.azureResourceName } : {}),
              ...(form.azureDeploymentId ? { azureDeploymentId: form.azureDeploymentId } : {}),
              ...(form.azureApiVersion   ? { azureApiVersion: form.azureApiVersion }     : {}),
              // AWS Bedrock
              ...(form.awsRegion         ? { awsRegion: form.awsRegion }                 : {}),
              ...(form.awsAccessKeyId    ? { awsAccessKeyId: form.awsAccessKeyId }       : {}),
              ...(form.awsSecretAccessKey ? { awsSecretAccessKey: form.awsSecretAccessKey } : {}),
              ...(form.awsSessionToken   ? { awsSessionToken: form.awsSessionToken }     : {}),
              // Google Vertex AI
              ...(form.vertexProjectId   ? { vertexProjectId: form.vertexProjectId }     : {}),
              ...(form.vertexLocation    ? { vertexLocation: form.vertexLocation }       : {}),
              ...(form.vertexServiceAccountKey ? { vertexServiceAccountKey: form.vertexServiceAccountKey } : {}),
            }),
        // For custom provider, save the exact upstream model ID separately from the Routerly ID.
        ...((form.provider === 'custom' || isCompatible) && form.id.trim() ? { upstreamModelId: form.id.trim() } : {}),
        // `cost: null` = price not tracked (a decision model with no price typed is the same state).
        ...(priceUntracked || (isDecisionProvider && !form.inputPerMillion && !form.outputPerMillion)
          ? { cost: null }
          : {
            inputPerMillion: parseFloat(form.inputPerMillion) || 0,
            outputPerMillion: parseFloat(form.outputPerMillion) || 0,
            // Omitted keeps the stored price on update: a field emptied on a model that had one is sent as null.
            ...(form.cachePerMillion ? { cachePerMillion: parseFloat(form.cachePerMillion) }
              : editingModelId && models.find(m => m.id === editingModelId)?.cost?.cachePerMillion != null ? { cachePerMillion: null } : {}),
            ...(form.cacheWritePerMillion ? { cacheWritePerMillion: parseFloat(form.cacheWritePerMillion) } : {}),
            ...(pricingTiersPayload.length ? { pricingTiers: pricingTiersPayload } : {}),
            // Absent keeps the stored windows; [] removes them all.
            ...(windowsTouched ? { pricingSchedule: rowsToWindows(windowRows, windowTz) } : {}),
          }),
        ...(form.contextWindow ? { contextWindow: parseInt(form.contextWindow, 10) } : {}),
        // Empty on edit resets to the default (null); empty on create just omits it.
        ...(form.timeout ? { timeout: parseInt(form.timeout, 10) } : isEditing ? { timeout: null } : {}),
        fieldOverrides,
        limits: limitRows
          .filter(l => l.value !== '' && !isNaN(parseFloat(l.value)))
          .map(rowToLimit),
        // Editing always sends the full set: `{}` clears every declaration.
        ...(isEditing || Object.keys(sentCaps).length ? { capabilities: sentCaps } : {}),
        // Create always says the type; an edit only when the operator changed it (a type nobody touched is not rewritten).
        ...(sendKind ? { kind: effKind } : {}),
        // null clears the override on update; on create an unset override is simply omitted.
        ...(privacyPayload ? { privacy: privacyPayload } : editingModelId ? { privacy: null } : {}),
      };

      if (editingModelId) {
        await updateModel(editingModelId, payload);
      } else {
        await createModel(payload);
      }
      navigate(backTo);
    } catch (e) {
      // The token field carries its own server message; anything else goes to the page.
      const paths = fields.fromError(e);
      if (paths.some(p => p.startsWith('cost.pricingSchedule'))) setShowWindows(true);
      const code = (e as { code?: string }).code;
      if (code === 'kind_conflict' || code === 'kind_not_supported') setKindError(t(`models.form.kind.errors.${code}`));
      else if (!paths.includes('apiKey')) setErr(e instanceof Error ? e.message : t('models.form.errors.saveFailed'));
      setSaving(false);
    }
  }

  const goBack = () => navigate(backTo);

  const providerModels = PROVIDER_MODELS[form.provider] ?? [];
  const selectedPreset = providerModels.find(m => m.id === form.id);
  const autoIdPrefix = form.provider === 'custom' && form.customProviderName.trim()
    ? form.customProviderName.trim()
    : form.provider;
  const autoId = form.id ? generateId(autoIdPrefix, form.id, models.filter(m => m.id !== editingModelId).map(m => m.id)) : '';

  if (loading) {
    return (
      <div className="page-body">
        <div className="loading-center"><div className="spinner" /></div>
      </div>
    );
  }

  return (
    <>
      <div className="page-header">
        <button className="btn-icon" onClick={goBack} style={{ marginBottom: 16, display: 'inline-flex', padding: 4, width: 'fit-content' }}>
          <ArrowLeft size={16} /><span style={{ marginLeft: 6, fontSize: '0.8rem', fontWeight: 500 }}>{t('models.form.backToModels')}</span>
        </button>
        <h1>{editingModelId ? t('models.form.title.edit') : isCloning ? t('models.form.title.clone') : t('models.form.title.add')}</h1>
        <p>{editingModelId ? t('models.form.subtitle.edit', { id: editingModelId }) : isCloning ? t('models.form.subtitle.clone', { id: cloneSourceId }) : t('models.form.subtitle.add')}</p>
      </div>

      <div className="page-body">
        <form onSubmit={handleSave} autoComplete="off" style={{ maxWidth: 800 }}>
          {!canWrite && <div className="form-note" role="note">{t('common.readOnlyNotice', { permission: 'model:write' })}</div>}
          <fieldset className="form-lock" disabled={!canWrite}>

          {/* ── Section: Model Information ────────────────────── */}
          <div className="form-section">
            <h3 className="section-title">{t('models.form.identification.title')}</h3>
            <p className="section-desc">{t('models.form.identification.description')}</p>
            <div className="form-group">
              <label className="form-label">
                {t('models.form.identification.routerlyId')} <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>{t('models.form.identification.routerlyIdHintPre')} <code style={{ fontSize: '0.78rem' }}>{autoId || `${autoIdPrefix}/model`}</code>{t('models.form.identification.routerlyIdHintPost')}</span>
              </label>
              <input className="form-input" value={form.customId} name="modelId" autoComplete="off"
                onChange={e => setForm(f => ({ ...f, customId: e.target.value }))}
                placeholder={autoId || `${autoIdPrefix}/model`} />
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 4 }}>{t('models.form.identification.routerlyIdDesc')}</div>
            </div>

            <div className="form-group">
              <label className="form-label">{t('models.form.identification.provider')}</label>
              <SearchableSelect
                options={(PROVIDERS.includes(form.provider) || !form.provider ? PROVIDERS : [form.provider, ...PROVIDERS]).map(p => ({ value: p, label: PROVIDER_LABEL_KEYS[p] ? t(PROVIDER_LABEL_KEYS[p]!) : providerLabel(p) }))}
                value={form.provider}
                onChange={v => handleProviderChange(v as Provider)}
              />
            </div>

            {form.provider === 'custom' ? (
              <>
                <div className="form-group">
                  <label className="form-label">{t('models.form.identification.provider')} <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>{t('models.form.identification.upstreamProviderHint')}</span></label>
                  <input className="form-input"
                    value={form.customProviderName}
                    onChange={e => setForm(f => ({ ...f, customProviderName: e.target.value }))}
                    placeholder={t('models.form.identification.upstreamProviderPlaceholder')}
                    required />
                  <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 4 }}>{t('models.form.identification.upstreamProviderDescPre')} <code style={{ fontSize: '0.72rem' }}>deepseek/deepseek-r1</code>{t('models.form.identification.upstreamProviderDescPost')}</div>
                </div>
                <div className="form-group">
                  <label className="form-label">{t('models.form.identification.model')} <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>{t('models.form.identification.upstreamModelHint')}</span></label>
                  <UpstreamModelField value={form.id} onChange={typeUpstreamId} />
                  <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 4 }}>{t('models.form.identification.upstreamModelDesc')}</div>
                </div>
              </>
            ) : isCompatible && providerModels.length === 0 ? (
              <div className="form-group">
                <label className="form-label">{t('models.form.identification.model')} <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>{t('models.form.identification.upstreamModelHint')}</span></label>
                <UpstreamModelField value={form.id} onChange={typeUpstreamId} />
                <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 4 }}>{t('models.form.identification.upstreamModelDesc')}</div>
              </div>
            ) : (
              <div className="form-group">
                <label className="form-label">{t('models.form.identification.modelPreset')}</label>
                {providerModels.length > 0 ? (
                  <SearchableSelect
                    options={[...providerModels.filter(m => !m.deprecated || m.id === form.id).map(m => ({ value: m.id, label: m.id })), { value: '__custom__', label: t('models.form.identification.customModelOption') }]}
                    value={isCustomModel ? '__custom__' : form.id}
                    onChange={handleModelChange}
                  />
                ) : null}
                {(isCustomModel || providerModels.length === 0) && (
                  <input className="form-input" style={{ marginTop: providerModels.length > 0 ? 6 : 0 }}
                    value={form.id} onChange={e => typeUpstreamId(e.target.value)}
                    placeholder={t('models.form.identification.customModelPlaceholder')} required autoFocus />
                )}
                {!isCustomModel && selectedPreset?.notes && (
                  <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 4 }}>{selectedPreset.notes}</div>
                )}
              </div>
            )}
          </div>

          {/* ── Section: Connection ───────────────────────────── */}
          <div className="form-section">
            <h3 className="section-title">{t('models.form.connection.title')}</h3>
            <p className="section-desc">{t('models.form.connection.description')}</p>

            <div style={{ marginBottom: 16, display: 'inline-flex', alignItems: 'center', background: 'var(--bg-elevated)', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', padding: 3, gap: 2 }}>
              <button type="button" className={`theme-btn${connMode === 'preconfigured' ? ' active' : ''}`}
                onClick={() => setConnMode('preconfigured')}>
                {t('models.form.connection.preconfigured')}
              </button>
              <button type="button" className={`theme-btn${connMode === 'custom' ? ' active' : ''}`}
                onClick={() => setConnMode('custom')}>
                {t('models.form.connection.custom')}
              </button>
            </div>

            {connMode === 'preconfigured' ? (
              <div className="form-group">
                <label className="form-label">{t('models.form.connection.connection')}</label>
                {connections.filter(c => c.providerId === form.provider).length > 0 ? (
                  <SearchableSelect
                    options={connections.filter(c => c.providerId === form.provider).map(c => ({
                      value: c.id, label: c.label,
                      // Names are unique now, but a store written before that can still hold
                      // two connections called "openai"; the endpoint tells them apart.
                      ...(c.endpoint ? { description: c.endpoint } : {}),
                    }))}
                    value={connectionId}
                    onChange={cid => {
                      setConnectionId(cid);
                      // A custom connection already names its upstream provider; the model ID
                      // prefix follows it instead of asking for the same name twice (T205).
                      const upstream = connections.find(c => c.id === cid)?.providerName;
                      if (upstream) setForm(f => ({ ...f, customProviderName: upstream }));
                    }}
                    placeholder={t('models.form.connection.selectPlaceholder')}
                  />
                ) : (
                  <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)' }}>
                    {t('models.form.connection.noneAvailable')}
                  </div>
                )}
                <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 4 }}>
                  {t('models.form.connection.editHint')}
                </div>
              </div>
            ) : (
              <ConnectionCredentialsFields
                provider={form.provider}
                values={{
                  endpoint: form.endpoint, apiKey: form.apiKey, cfClearance: form.cfClearance,
                  azureResourceName: form.azureResourceName, azureDeploymentId: form.azureDeploymentId, azureApiVersion: form.azureApiVersion,
                  awsRegion: form.awsRegion, awsAccessKeyId: form.awsAccessKeyId, awsSecretAccessKey: form.awsSecretAccessKey, awsSessionToken: form.awsSessionToken,
                  vertexProjectId: form.vertexProjectId, vertexLocation: form.vertexLocation, vertexServiceAccountKey: form.vertexServiceAccountKey,
                }}
                onChange={patch => {
                  setForm(f => ({ ...f, ...patch }));
                  // Editing the OAuth path invalidates the last Test result.
                  if ('apiKey' in patch && form.provider === 'openai-oauth') setOauthTest({ status: 'idle' });
                }}
                editing={Boolean(editingModelId || isCloning)}
                tokenError={fields.errors['apiKey']}
                oauthTest={form.provider === 'openai-oauth'
                  ? { status: oauthTest.status, msg: oauthTest.msg, onTest: handleTestOAuth }
                  : undefined}
              />
            )}

          </div>

          {/* ── Section: Capabilities ─────────────────────────── */}
          <div className="form-section">
            <h3 className="section-title">{t('models.form.capabilities.title')}</h3>
            <p className="section-desc">{t('models.form.capabilities.description')}</p>
            <div className="form-group">
              <label className="form-label" id="model-kind-label">{t('models.form.kind.label')}</label>
              <SegmentedChoice
                label={t('models.form.kind.label')}
                options={KIND_OPTIONS.map(k => ({ key: k, label: t(`models.form.kind.options.${k}`) }))}
                value={isDecisionProvider ? 'decision' : kind}
                onChange={k => applyKind(k, form.id.trim(), true)}
                disabled={isDecisionProvider || !canWrite}
              />
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 4 }}>
                {isDecisionProvider ? t('models.form.kind.lockedProvider') : t(`models.form.kind.hints.${kind}`)}
              </div>
              {kindError && <div id="err-kind" className="form-error" style={{ marginTop: 4 }}>{kindError}</div>}
              {fields.fieldError('kind')}
            </div>
            {(isDecisionProvider || kind === 'decision') && (
              <>
                <div className="notice-info" role="note">
                  <strong>{t('models.form.capabilities.decisionModel')}</strong>
                  <div>{t('models.form.capabilities.decisionModelHint')}</div>
                </div>
                <DecisionEgressNotice viaChat={!isDecisionProvider} />
              </>
            )}
            {!isDecisionProvider && kind === 'chat' && (
            <>
              <div className="capability-legend">
                <span><strong>{t('models.form.capabilities.yes')}</strong>: {t('models.form.capabilities.legendYes')}</span>
                <span><strong>{t('models.form.capabilities.no')}</strong>: {t('models.form.capabilities.legendNo')}</span>
                <span><strong>{t('models.form.capabilities.notDeclared')}</strong>: {t('models.form.capabilities.legendUnset')}</span>
                <FieldBadge field="capabilities" />
              </div>
              {(() => {
                const catalogCaps = catalogDefaults?.capabilities ? editableCapabilities(catalogDefaults.capabilities) : {};
                const stateLabels = { unset: t('models.form.capabilities.notDeclared'), yes: t('models.form.capabilities.yes'), no: t('models.form.capabilities.no') };
                return (
                  <ul className="capability-list">
                    {EDITABLE_CAPABILITY_KEYS.filter(k => !(k === 'thinking' && reasoningHidden)).map(k => {
                      const label = t(`models.form.capabilities.items.${k}.label`);
                      const hint = t(`models.form.capabilities.items.${k}.hint`);
                      const proposed = catalogCaps[k];
                      const src = catalogDefaults?.capabilitySources?.[k] ?? '';
                      return (
                        <li className="capability-row" key={k}>
                          <div className="capability-text">
                            <span className="capability-name">
                              {label}
                              {proposed !== undefined && (
                                <span className="capability-catalog" title={httpHost(src) ? src : t('models.form.capabilities.sourceUndeclared')}>
                                  {t('models.form.capabilities.catalog')}: {proposed ? stateLabels.yes : stateLabels.no}
                                  {httpHost(src) && <a href={src} target="_blank" rel="noopener noreferrer" aria-label={`${t('models.form.capabilities.source')}: ${httpHost(src)}`}><ExternalLink size={11} aria-hidden /></a>}
                                </span>
                              )}
                            </span>
                            <span className="capability-hint" title={hint}>{hint}</span>
                          </div>
                          <TriStateToggle
                            label={label}
                            labels={stateLabels}
                            value={caps[k]}
                            onChange={v => {
                              setCaps(c => {
                                const next = { ...c } as Record<string, boolean>;
                                if (v === undefined) delete next[k]; else next[k] = v;
                                return next as ModelCapabilities;
                              });
                              setOverride('capabilities', true);
                            }}
                          />
                        </li>
                      );
                    })}
                  </ul>
                );
              })()}
              {showReasoning && effective && (
                <>
                  <ul className="capability-list" style={{ marginTop: 12 }}>
                  <li className="capability-row" data-testid="reasoning-row">
                    <div className="capability-text">
                      <span className="capability-name">
                        {t('models.form.reasoning.title')}
                        {effective.origin === 'detected' && <span className="capability-catalog">{t('models.form.reasoning.badgeDetected')}</span>}
                        {fieldOverrides.capabilities && <span className="capability-catalog">{t('models.form.reasoning.badgeManual')}</span>}
                      </span>
                      <span className="capability-hint">
                        {reasoningHidden ? t('models.form.reasoning.ignored')
                          : effective.supported === null ? t('models.form.reasoning.notDetected')
                          : effective.levels ? t('models.form.reasoning.supportedLevels', { levels: effective.levels.join(', ') })
                          : t('models.form.reasoning.supported')}
                      </span>
                      {detectError && <span className="form-error" role="alert">{detectError}</span>}
                    </div>
                    {canWrite && (
                      <button type="button" className="btn btn-secondary" style={{ justifySelf: 'end' }} onClick={redetect} disabled={detecting}>
                        {detecting ? t('models.form.reasoning.detecting') : t('models.form.reasoning.redetect')}
                      </button>
                    )}
                  </li>
                  </ul>
                  {!reasoningHidden && (
                    <ReadOnlyContext.Provider value={!canWrite}>
                    <AdvancedSettings testId="reasoning-advanced">
                      <div className="form-group">
                        <label className="form-label" id="reasoning-level-label">{t('models.form.reasoning.levelLabel')}</label>
                        <SegmentedChoice<ThinkingLevel | 'none'>
                          label={t('models.form.reasoning.levelLabel')}
                          options={[{ key: 'none', label: t('models.form.reasoning.levelNone'), tone: 'is-unset' }, ...(effective.levels ?? THINKING_LEVELS).map(l => ({ key: l, label: l }))]}
                          value={caps.thinkingLevel ?? 'none'}
                          disabled={!canWrite}
                          onChange={v => {
                            setCaps(c => {
                              const { thinkingLevel: _x, ...rest } = c;
                              return v === 'none' ? rest : { ...rest, thinkingLevel: v };
                            });
                            setOverride('capabilities', true);
                          }}
                        />
                        <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 4 }}>{t('models.form.reasoning.levelHint')}</div>
                      </div>
                    </AdvancedSettings>
                    </ReadOnlyContext.Provider>
                  )}
                </>
              )}
            </>
            )}
          </div>

          {/* ── Section: Pricing ─────────────────────────────── */}
          <div className="form-section">
            <h3 className="section-title">{t('models.form.pricing.title')}</h3>
            <p className="section-desc">{t('models.form.pricing.description')}</p>

            {isDecisionProvider && <p className="section-desc">{t('models.form.pricing.decisionHint')}</p>}
            {!isDecisionProvider && (
              <div className="form-group">
                <Toggle checked={priceUntracked} onChange={setPriceUntracked}
                  label={t('models.form.pricing.untracked')} hint={t('models.form.pricing.untrackedHint')} />
              </div>
            )}
            {priceUntracked && !isDecisionProvider ? (
              <p className="section-desc">{t('models.form.pricing.untrackedLimits')}</p>
            ) : (<>
            <div className="grid-3">
              <div className="form-group">
                <label className="form-label">{t('models.form.pricing.inputPerMillion')}<FieldBadge field="inputPerMillion" /></label>
                <input className="form-input" type="number" step="any" value={form.inputPerMillion}
                  onChange={e => { setForm(f => ({ ...f, inputPerMillion: e.target.value })); setOverride('inputPerMillion', true); }} placeholder={isDecisionProvider ? t('models.form.pricing.notSet') : '5.00'} required={!isDecisionProvider} />
              </div>
              <div className="form-group">
                <label className="form-label">{t('models.form.pricing.outputPerMillion')}<FieldBadge field="outputPerMillion" /></label>
                <input className="form-input" type="number" step="any" value={form.outputPerMillion}
                  onChange={e => { setForm(f => ({ ...f, outputPerMillion: e.target.value })); setOverride('outputPerMillion', true); }} placeholder={isDecisionProvider ? t('models.form.pricing.notSet') : '15.00'} required={!isDecisionProvider} />
              </div>
              <div className="form-group">
                <label className="form-label">{t('models.form.pricing.cachePerMillion')} <span style={{ color: 'var(--text-muted)' }}>{t('models.form.pricing.optional')}</span><FieldBadge field="cachePerMillion" /></label>
                <input className="form-input" type="number" step="any" value={form.cachePerMillion}
                  onChange={e => { setForm(f => ({ ...f, cachePerMillion: e.target.value })); setOverride('cachePerMillion', true); }} placeholder="—" />
              </div>
            </div>

            {isSubscriptionModel({ provider: form.provider, cost: { inputPerMillion: Number(form.inputPerMillion), outputPerMillion: Number(form.outputPerMillion), cachePerMillion: Number(form.cachePerMillion), cacheWritePerMillion: Number(form.cacheWritePerMillion) } }) && tierRows.every(r => !Number(r.input) && !Number(r.output) && !Number(r.cache)) && <p className="section-desc">{t('models.form.pricing.subscriptionHint')}</p>}
            <div className="grid-3">
              <div className="form-group">
                <label className="form-label">{t('models.form.pricing.cacheWritePerMillion')} <span style={{ color: 'var(--text-muted)' }}>{t('models.form.pricing.optional')}</span><FieldBadge field="cacheWritePerMillion" /></label>
                <input className="form-input" type="number" step="any" value={form.cacheWritePerMillion}
                  onChange={e => { setForm(f => ({ ...f, cacheWritePerMillion: e.target.value })); setOverride('cacheWritePerMillion', true); }} placeholder="—" />
              </div>
            </div>
            </>)}

            <div className="form-group">
              <label className="form-label">{t('models.form.pricing.contextWindow')} <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>{t('models.form.pricing.contextWindowHint')}</span><FieldBadge field="contextWindow" /></label>
              <input className="form-input" type="number" step="1000" value={form.contextWindow}
                onChange={e => { setForm(f => ({ ...f, contextWindow: e.target.value })); setOverride('contextWindow', true); }} placeholder="128000" />
            </div>

            <div className="form-group">
              <label className="form-label">{t('models.form.pricing.timeout')} <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>{t('models.form.pricing.timeoutHint')}</span></label>
              <input className="form-input" type="number" min="1" step="1" value={form.timeout}
                onChange={e => setForm(f => ({ ...f, timeout: e.target.value }))} placeholder="60000" />
            </div>
          </div>

          {/* ── Advanced: Pricing Tiers ─────────────────────────── */}
          {!priceUntracked && <div style={{ marginTop: 24, borderTop: '1px solid var(--border)', paddingTop: 16 }}>
            <button type="button" onClick={() => setShowAdvanced(v => !v)}
              style={{ display: 'flex', alignItems: 'center', gap: 8, background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', fontSize: '0.9rem', fontWeight: 500, padding: '4px 0', userSelect: 'none' }}>
              <ChevronDown size={18} style={{ transform: showAdvanced ? 'rotate(180deg)' : 'rotate(0deg)', transition: 'transform 0.2s ease' }} />
              {t('models.form.tiers.title')}
              {tierRows.length > 0 && (
                <span style={{ marginLeft: 6, background: 'var(--accent)', color: '#fff', fontSize: '0.75rem', borderRadius: 12, padding: '2px 8px' }}>{tierRows.length}</span>
              )}
              <FieldBadge field="pricingTiers" />
            </button>
            <p className="section-desc" style={{ marginTop: 8 }}>
              {t('models.form.tiers.description')}
            </p>

            {showAdvanced && (
              <div style={{ marginTop: 16 }}>

                {tierRows.map((tier, idx) => (
                  <div key={idx} style={{ background: 'var(--surface-2, rgba(255,255,255,0.04))', border: '1px solid var(--border)', borderRadius: 8, padding: '16px', marginBottom: 12, position: 'relative' }}>
                    <button type="button" onClick={() => removeTier(idx)} title={t('models.form.tiers.removeTier')}
                      style={{ position: 'absolute', top: 12, right: 12, background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', padding: 4, display: 'flex', alignItems: 'center', borderRadius: 6 }}>
                      <X size={16} />
                    </button>

                    {/* Condition: Above X [metric] */}
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12, marginBottom: 16, paddingRight: 24 }}>
                      <div className="form-group" style={{ margin: 0 }}>
                        <label className="form-label" style={{ fontSize: '0.75rem' }}>{t('models.form.tiers.above')}</label>
                        <input className="form-input" type="number" step="1" value={tier.above}
                          onChange={e => updateTier(idx, 'above', e.target.value)}
                          placeholder="200000" />
                      </div>
                      <div className="form-group" style={{ margin: 0 }}>
                        <label className="form-label" style={{ fontSize: '0.75rem' }}>{t('models.form.tiers.metric')}</label>
                        <select className="form-input" value={tier.metric}
                          onChange={e => updateTier(idx, 'metric', e.target.value)}>
                          {METRIC_OPTION_KEYS.map(o => <option key={o.value} value={o.value}>{t(o.labelKey)}</option>)}
                        </select>
                      </div>
                    </div>

                    {/* Tier pricing */}
                    <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginBottom: 8, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em' }}>{t('models.form.tiers.overridePricing')}</div>
                    <div className="form-group">
                      <label className="form-label" style={{ fontSize: '0.75rem' }}>{t('models.form.pricing.inputPerMillion')}</label>
                      <input className="form-input" type="number" step="any" value={tier.input}
                        onChange={e => updateTier(idx, 'input', e.target.value)} placeholder="10.00" />
                    </div>
                    <div className="form-group">
                      <label className="form-label" style={{ fontSize: '0.75rem' }}>{t('models.form.pricing.outputPerMillion')}</label>
                      <input className="form-input" type="number" step="any" value={tier.output}
                        onChange={e => updateTier(idx, 'output', e.target.value)} placeholder="37.50" />
                    </div>
                    <div className="form-group">
                      <label className="form-label" style={{ fontSize: '0.75rem' }}>{t('models.form.pricing.cachePerMillion')} <span style={{ color: 'var(--text-muted)' }}>{t('models.form.pricing.optional')}</span></label>
                      <input className="form-input" type="number" step="any" value={tier.cache}
                        onChange={e => updateTier(idx, 'cache', e.target.value)} placeholder="—" />
                    </div>
                  </div>
                ))}

                <button type="button" onClick={addTier}
                  style={{ display: 'flex', alignItems: 'center', gap: 6, background: 'none', border: '1.5px dashed var(--border)', borderRadius: 8, cursor: 'pointer', color: 'var(--text-muted)', fontSize: '0.85rem', padding: '10px 16px', width: '100%', justifyContent: 'center', transition: 'all 0.15s' }}
                  onMouseEnter={e => { (e.currentTarget as HTMLButtonElement).style.borderColor = 'var(--accent)'; (e.currentTarget as HTMLButtonElement).style.color = 'var(--accent)'; (e.currentTarget as HTMLButtonElement).style.background = 'rgba(74, 144, 226, 0.05)'; }}
                  onMouseLeave={e => { (e.currentTarget as HTMLButtonElement).style.borderColor = 'var(--border)'; (e.currentTarget as HTMLButtonElement).style.color = 'var(--text-muted)'; (e.currentTarget as HTMLButtonElement).style.background = 'none'; }}>
                  <Plus size={16} /> {t('models.form.tiers.addTier')}
                </button>
              </div>
            )}
          </div>}

          {/* ── Advanced: price windows (time-of-day prices, ROUT-1328) ── */}
          {!priceUntracked && <div style={{ marginTop: 24, borderTop: '1px solid var(--border)', paddingTop: 16 }} data-testid="price-windows-section">
            <button type="button" onClick={() => setShowWindows(v => !v)}
              style={{ display: 'flex', alignItems: 'center', gap: 8, background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', fontSize: '0.9rem', fontWeight: 500, padding: '4px 0', userSelect: 'none' }}>
              <ChevronDown size={18} style={{ transform: showWindows ? 'rotate(180deg)' : 'rotate(0deg)', transition: 'transform 0.2s ease' }} />
              {t('models.form.windows.title')}
              {windowRows.length > 0 && (
                <span style={{ marginLeft: 6, background: 'var(--accent)', color: '#fff', fontSize: '0.75rem', borderRadius: 12, padding: '2px 8px' }}>{windowRows.length}</span>
              )}
              {(catalogDefaults?.pricingSchedule?.length || fieldOverrides.pricingSchedule) ? <FieldBadge field="pricingSchedule" /> : null}
            </button>
            <p className="section-desc" style={{ marginTop: 8 }}>{t('models.form.windows.description')}</p>
            {showWindows && (
              <div style={{ marginTop: 16 }}>
                {windowRows.length === 0 && !!catalogDefaults?.pricingSchedule?.length && (
                  <p className="section-desc" data-testid="price-windows-catalog">
                    {t('models.form.windows.catalogOffer', { count: catalogDefaults.pricingSchedule.length })}{' '}
                    {canWrite && <button type="button" className="btn btn-secondary" style={{ fontSize: '0.8rem' }} onClick={() => { adoptWindows(catalogDefaults.pricingSchedule!); setOverride('pricingSchedule', false); }}>{t('models.form.windows.useCatalog')}</button>}
                  </p>
                )}
                <PriceWindowEditor rows={windowRows} timezone={windowTz}
                  baseTiers={tierRows.filter(r => r.above && r.input && r.output).map(r => ({ above: r.above, input: r.input, output: r.output, cache: r.cache }))}
                  basePrice={{ input: form.inputPerMillion, output: form.outputPerMillion, cache: form.cachePerMillion, cacheWrite: form.cacheWritePerMillion }}
                  onChange={(rows, tz) => { setWindowRows(rows); setWindowTz(tz); setWindowsTouched(true); setOverride('pricingSchedule', true); }}
                  fieldError={fields.fieldError} invalid={fields.invalid} />
              </div>
            )}
          </div>}

          {/* Quota of the saved connection, not of the one being picked: read only, as on the connection page. */}
          {savedConnectionId && can('connections:read') && (
            <ConnectionQuotaSection connectionId={savedConnectionId} label={savedConnection?.label ?? savedConnectionId} canResume={false}
              style={{ marginTop: 24, marginBottom: 0 }}
              onlyQuota={!((savedConnection && isQuotaModel(savedConnection)) || limitStatus.some(r => r.limit?.providerWindow))} />
          )}

          {/* ── Section: Limits ───────────────────────────────── */}
          <div style={{ marginTop: 24, borderTop: '1px solid var(--border)', paddingTop: 16 }}>
            <button type="button" onClick={() => setShowLimits(v => !v)}
              style={{ display: 'flex', alignItems: 'center', gap: 8, background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', fontSize: '0.9rem', fontWeight: 500, padding: '4px 0', userSelect: 'none' }}>
              <ChevronDown size={18} style={{ transform: showLimits ? 'rotate(180deg)' : 'rotate(0deg)', transition: 'transform 0.2s ease' }} />
              {t('models.form.limits.title')}
              {limitRows.filter(l => l.value !== '').length > 0 && (
                <span style={{ marginLeft: 6, background: 'var(--accent)', color: '#fff', fontSize: '0.75rem', borderRadius: 12, padding: '2px 8px' }}>
                  {limitRows.filter(l => l.value !== '').length}
                </span>
              )}
            </button>
            <p className="section-desc" style={{ marginTop: 8 }}>{t('models.form.limits.description')}</p>

            {showLimits && (
              <div style={{ marginTop: 16 }}>
                {limitStatus.length > 0 && (
                  <>
                    {limitFailed && <div className="form-error" role="alert">{t('connections.quota.read.updateFailed')}</div>}
                    <div className="table-wrap" style={{ marginBottom: 12 }}>
                      <table className="table-compact" data-testid="limit-status">
                        <thead><tr>
                          <th>{t('models.form.limits.status.limit')}</th>
                          <th>{t('models.form.limits.status.used')}</th><th>{t('models.form.limits.status.remaining')}</th>
                          <th>{t('models.form.limits.status.resetsAt')}</th><th>{t('models.form.limits.status.source')}</th>
                        </tr></thead>
                        <tbody>{limitStatus.map((r, i) => {
                          // A balance floor with nothing read has no amounts: zero used would be a claim.
                          const unread = r.limit?.providerWindow === 'balance' && !r.quotaSource;
                          const reached = !unread && r.remaining <= 0;
                          return (
                            <tr key={i}>
                              <td>{r.limit ? fmtLimit(t, r.limit) : r.window}</td>
                              <td>{unread ? t('connections.quota.noReading') : fmtUsed(r.metric, r.current)}</td>
                              <td>
                                {unread ? t('connections.quota.noReading') : fmtUsed(r.metric, r.remaining)}
                                {reached && <> <span className="badge badge-error">{t('common.limitRows.reached')}</span></>}
                              </td>
                              <td>{r.resetsAt ? localTime(r.resetsAt, i18n.language) : '—'}</td>
                              <td title={r.reference}>
                                {r.quotaSource ? t(`connections.form.quota.live.origin_${r.quotaSource}`) : t(`models.form.limits.status.source_${r.source}`)}
                                {r.scope === 'global' ? ` · ${t('models.form.limits.global')}` : ''}{r.reference ? ` · ${t('models.form.limits.reference')}: ${r.reference}` : ''}
                                {r.stale && <> <span className="badge badge-warning">{t('connections.form.quota.live.stale')}</span></>}
                              </td>
                            </tr>
                          );
                        })}</tbody>
                      </table>
                    </div>
                  </>
                )}
                {limitRows.map((lim, idx) => {
                  const upd = (patch: Partial<LimitRow>) =>
                    setLimitRows(rows => rows.map((r, i) => i === idx ? { ...r, ...patch } : r));
                  return (
                    <div key={idx} style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'flex-end', marginBottom: 12, background: 'var(--surface-2, rgba(255,255,255,0.04))', border: '1px solid var(--border)', borderRadius: 8, padding: '12px 14px' }}>
                      {/* Metric */}
                      <div className="form-group" style={{ margin: 0, width: 130 }}>
                        <label className="form-label" style={{ fontSize: '0.75rem' }}>{t('models.form.limits.metric')}</label>
                        <select className="form-input" value={lim.metric}
                          onChange={e => upd({ metric: e.target.value as LimitMetric })}>
                          {LIMIT_METRIC_OPTION_KEYS.map(o => <option key={o.value} value={o.value}>{t(o.labelKey)}</option>)}
                        </select>
                      </div>
                      {/* Window type */}
                      <div className="form-group" style={{ margin: 0, width: 110 }}>
                        <label className="form-label" style={{ fontSize: '0.75rem' }}>{t('models.form.limits.type')}</label>
                        <select className="form-input" value={lim.windowType}
                          onChange={e => upd({ windowType: e.target.value as LimitRow['windowType'] })}>
                          <option value="period">{t('routers.token.edit.windowType.period')}</option>
                          <option value="rolling">{t('routers.token.edit.windowType.rolling')}</option>
                          <option value="session">{t('models.form.limits.windowSession')}</option>
                          <option value="days">{t('models.form.limits.windowDays')}</option>
                        </select>
                      </div>
                      {/* Period selector OR rolling amount+unit */}
                      {lim.windowType === 'period' ? (
                        <div className="form-group" style={{ margin: 0, flex: '1 1 180px' }}>
                          <label className="form-label" style={{ fontSize: '0.75rem' }}>{t('routers.token.edit.periodLabel')}</label>
                          <select className="form-input" value={lim.period}
                            onChange={e => upd({ period: e.target.value as LimitPeriod })}>
                            {PERIOD_OPTION_KEYS.map(o => <option key={o.value} value={o.value}>{t(o.labelKey)}</option>)}
                          </select>
                        </div>
                      ) : lim.windowType === 'session' ? (
                        <div className="form-group" style={{ margin: 0, flex: '1 1 180px' }}>
                          <label className="form-label" style={{ fontSize: '0.75rem' }}>{t('models.form.limits.sessionHours')}</label>
                          <input className="form-input" type="number" min="0.5" step="any" value={lim.sessionHours}
                            onChange={e => upd({ sessionHours: e.target.value })} placeholder="5" />
                        </div>
                      ) : lim.windowType === 'days' ? (
                        <div className="form-group" style={{ margin: 0, flex: '1 1 180px' }}>
                          <label className="form-label" style={{ fontSize: '0.75rem' }}>{t('models.form.limits.periodDays')}</label>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <input className="form-input" type="number" min="1" step="1" value={lim.periodDays}
                              onChange={e => upd({ periodDays: e.target.value })} style={{ width: 64 }} placeholder="7" />
                            <input className="form-input" type="date" value={lim.anchorDate}
                              title={t('models.form.limits.anchorDate')}
                              onChange={e => upd({ anchorDate: e.target.value })} />
                          </div>
                        </div>
                      ) : (
                        <div className="form-group" style={{ margin: 0, flex: '1 1 180px' }}>
                          <label className="form-label" style={{ fontSize: '0.75rem' }}>{t('routers.token.edit.every')}</label>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <input className="form-input" type="number" min="1" step="1" value={lim.rollingAmount}
                              onChange={e => upd({ rollingAmount: e.target.value })}
                              style={{ width: 64 }} placeholder="24" />
                            <select className="form-input" value={lim.rollingUnit}
                              onChange={e => upd({ rollingUnit: e.target.value as RollingUnit })}>
                              {ROLLING_UNIT_OPTION_KEYS.map(o => <option key={o.value} value={o.value}>{t(o.labelKey)}</option>)}
                            </select>
                          </div>
                        </div>
                      )}
                      {/* Max value */}
                      <div className="form-group" style={{ margin: 0, width: 100 }}>
                        <label className="form-label" style={{ fontSize: '0.75rem' }}>
                        {lim.metric === 'cost' ? t('routers.token.edit.maxCost') : lim.metric === 'calls' ? t('routers.token.edit.maxCalls') : t('routers.token.edit.maxTokens')}
                        </label>
                        <input className="form-input" type="number" step="any" min="0" value={lim.value}
                          onChange={e => upd({ value: e.target.value })}
                          placeholder={lim.metric === 'cost' ? '10.00' : lim.metric === 'calls' ? '100' : '100000'} />
                      </div>
                      <button type="button" onClick={() => setLimitRows(rows => rows.filter((_, i) => i !== idx))}
                        style={{ padding: 8, background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', alignSelf: 'flex-end', display: 'flex', alignItems: 'center', borderRadius: 6 }}>
                        <X size={16} />
                      </button>
                      {hasProviderWindow(lim) && (
                        <div style={{ flexBasis: '100%', display: 'flex', gap: 16, alignItems: 'flex-end', flexWrap: 'wrap' }}>
                          {lim.metric === 'provider_units' && (
                            <div className="form-group" style={{ margin: 0 }}>
                              <label className="form-label" style={{ fontSize: '0.75rem' }}>{t('models.form.limits.unitsPerCall')}</label>
                              <input className="form-input" type="number" min="0" step="any" value={lim.unitsPerCall ?? '1'}
                                aria-label={t('models.form.limits.unitsPerCall')}
                                onChange={e => upd({ unitsPerCall: e.target.value })} style={{ width: 90 }} />
                            </div>
                          )}
                          {isQuotaRow(lim) && (
                            <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.8rem' }}>
                              <input type="checkbox" checked={lim.global ?? false} onChange={e => upd({ global: e.target.checked })} />
                              {t('models.form.limits.globalScope')}
                            </label>
                          )}
                          <div className="form-group" style={{ margin: 0 }}>
                            <label className="form-label" style={{ fontSize: '0.75rem' }}>{t('models.form.limits.providerWindow')}</label>
                            <input className="form-input" value={lim.providerWindow ?? ''} placeholder={isQuotaRow(lim) ? 'unified-5h' : 'balance'}
                              aria-label={t('models.form.limits.providerWindow')}
                              onChange={e => upd({ providerWindow: e.target.value })} style={{ width: 140 }} />
                          </div>
                          {lim.providerWindow?.trim() === 'balance' && (
                            <span style={{ flexBasis: '100%', fontSize: '0.75rem', color: 'var(--text-muted)' }}>{t('models.form.limits.balanceFloor')}</span>
                          )}
                          {lim.reference && <span style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{t('models.form.limits.reference')}: {lim.reference}</span>}
                          {takesCeiling(lim) && (
                            <div style={{ flexBasis: '100%' }}>
                              <AdvancedSettings testId={`limit-advanced-${idx}`} forceOpen={!!lim.providerMaxPercent}>
                                <div className="form-group" style={{ margin: 0 }}>
                                  <label className="form-label" style={{ fontSize: '0.75rem' }}>{t('models.form.limits.providerMaxPercent')}</label>
                                  <input className="form-input" type="number" min="1" max="100" step="any" value={lim.providerMaxPercent ?? ''} placeholder="100"
                                    aria-label={t('models.form.limits.providerMaxPercent')}
                                    onChange={e => upd({ providerMaxPercent: e.target.value })} style={{ width: 90 }} />
                                  <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', margin: '4px 0 0' }}>{t('models.form.limits.providerMaxPercentHint')}</p>
                                </div>
                              </AdvancedSettings>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}

                <button type="button"
                  onClick={() => { setLimitRows(rows => [...rows, { ...EMPTY_LIMIT_ROW }]); }}
                  style={{ display: 'flex', alignItems: 'center', gap: 6, background: 'none', border: '1.5px dashed var(--border)', borderRadius: 8, cursor: 'pointer', color: 'var(--text-muted)', fontSize: '0.85rem', padding: '10px 16px', width: '100%', justifyContent: 'center', transition: 'all 0.15s' }}
                  onMouseEnter={e => { (e.currentTarget as HTMLButtonElement).style.borderColor = 'var(--accent)'; (e.currentTarget as HTMLButtonElement).style.color = 'var(--accent)'; (e.currentTarget as HTMLButtonElement).style.background = 'rgba(74, 144, 226, 0.05)'; }}
                  onMouseLeave={e => { (e.currentTarget as HTMLButtonElement).style.borderColor = 'var(--border)'; (e.currentTarget as HTMLButtonElement).style.color = 'var(--text-muted)'; (e.currentTarget as HTMLButtonElement).style.background = 'none'; }}>
                  <Plus size={16} /> {t('models.form.limits.addLimit')}
                </button>
              </div>
            )}
          </div>

          {/* User limits naming this model, with their consumption; the model's own limit stays in the section above. */}
          {editingModelId && (
            <div style={{ marginTop: 24, borderTop: '1px solid var(--border)', paddingTop: 16 }}>
              <TargetSpendLimits target={{ modelId: editingModelId }} />
            </div>
          )}

          <div className="form-section">
            <PrivacyMetadataEditor value={privacy} onChange={setPrivacy} readOnly={!canWrite}
              inherited={connections.find(c => c.id === (connMode === 'preconfigured' ? connectionId : `conn-for-${editingModelId ?? ''}`))?.privacy}
              showInherited />
            <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: -4 }}>{t('privacy.metadata.ownHint')}</p>
            {editingModelId && <PrivacyEffects modelIds={[editingModelId]} />}
          </div>

          </fieldset>

          {/* Next to the save button: at the top of a long form a failed save looked like nothing happened. */}
          {err && <div className="form-error" role="alert" style={{ marginTop: 24 }}>{err}</div>}
          <div style={{ display: 'flex', gap: 12, justifyContent: 'flex-start', marginTop: err ? 12 : 32, paddingTop: 16, borderTop: '1px solid var(--border)', alignItems: 'center' }}>
            <button type="button" className="btn btn-secondary" onClick={goBack} disabled={saving}>{t('common.cancel')}</button>
            {canWrite && <button type="submit" className="btn btn-primary" disabled={saving || oauthTokenBlocksSave(form.provider, form.apiKey)}>
              {saving ? <span className="spinner" /> : (editingModelId ? t('models.form.saveChanges') : isCloning ? t('models.form.createClone') : t('models.form.createModel'))}
            </button>}
            {editingModelId && (
              <button type="button" className="btn btn-secondary" disabled={testState === 'loading'}
                onClick={async () => { setTestState('loading'); setTestState(await testModel(editingModelId)); }}>
                {testState === 'loading' ? <span className="spinner" /> : <FlaskConical size={14} />}
                {testState === 'loading' ? ' Testing…' : ' Test'}
              </button>
            )}
            {testState && testState !== 'loading' && (
              <span title={testState.error} style={{ fontSize: '0.82rem', color: testState.ok ? 'var(--success)' : 'var(--danger)' }}>
                {testState.ok ? `✓ ${testState.latencyMs}ms` : `✗ ${testState.connection ? t('models.table.test.oauthRejected', { connection: testState.connection }) : testState.error?.slice(0, 200)}`}
              </span>
            )}
          </div>
        </form>
      </div>
      {kindUsages && (
        <ConfirmDialog
          message={t('models.form.kind.inUse.message')}
          confirmLabel={t('models.form.kind.inUse.confirm')}
          onConfirm={() => { setKindUsages(null); void saveModel({ confirmed: true }); }}
          onCancel={() => setKindUsages(null)}
        >
          <UsageList usages={kindUsages} showModel={false} />
        </ConfirmDialog>
      )}
    </>
  );
}
