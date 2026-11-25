import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { Trans, useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, ShieldOff } from 'lucide-react';
import { INTEGRATION_TEST_CODES } from '@routerly/shared';
import { getIntegration, getIntegrations, createIntegration, updateIntegration, testIntegration, type Integration, type IntegrationType, type IntegrationTraces, type IntegrationTestResult, type ApiError } from '../api';
import { useAuth } from '../AuthContext';
import { useUnsavedChanges, UnsavedChangesModal } from '../hooks/useUnsavedChanges';
import { useFieldErrors } from '../hooks/useFieldErrors';
import { Toggle } from '../components/Toggle';
import { AdvancedSettings } from '../components/AdvancedSettings';
import { SearchableSelect } from '../components/SearchableSelect';
import { TypePicker } from '../components/TypePicker';
import { HeaderRowsEditor, type HeaderRow } from '../components/HeaderRowsEditor';
import { INTEGRATION_TYPES, DATADOG_SITES, destinationOf } from '../components/integrationTypes';

const LIST = '/dashboard/settings/integrations';
/** The marker the service sends in place of a stored secret, and accepts back as "unchanged". */
const STORED = '********';
const SECRETS: Partial<Record<IntegrationType, string>> = { prometheus: 'authToken', datadog: 'apiKey', grafana: 'apiKey', influxdb: 'token', webhook: 'secret' };
const OPTIONAL_SECRETS = new Set<IntegrationType>(['prometheus', 'webhook']);

interface Draft {
  enabled: boolean;
  /** Plain text fields by API name; a secret is '' until retyped. */
  values: Record<string, string>;
  headers: HeaderRow[];
  traces?: IntegrationTraces | undefined;
  removeSecret: boolean;
}

const DEFAULTS: Partial<Record<IntegrationType, Record<string, string>>> = { otel: { protocol: 'http' }, datadog: { site: 'datadoghq.com' } };
const FIELDS: Record<IntegrationType, string[]> = {
  prometheus: ['authToken'], otel: ['endpoint', 'protocol'], datadog: ['apiKey', 'site'],
  grafana: ['url', 'username', 'apiKey'], influxdb: ['url', 'token', 'org', 'bucket'], webhook: ['url', 'secret'],
};

function toDraft(type: IntegrationType | undefined, saved?: Integration): Draft {
  const record = (saved ?? {}) as unknown as Record<string, unknown>;
  const secret = type && SECRETS[type];
  return {
    enabled: saved?.enabled ?? true,
    values: Object.fromEntries((type ? FIELDS[type] : []).map(k => [k, k === secret ? '' : String(record[k] ?? (saved || !type ? '' : DEFAULTS[type]?.[k] ?? ''))])),
    headers: Object.keys((record['headers'] ?? {}) as Record<string, string>).map(name => ({ name, value: '', stored: true })),
    traces: record['traces'] as IntegrationTraces | undefined,
    removeSecret: false,
  };
}

function toBody(type: IntegrationType, d: Draft, saved: Integration | null): Record<string, unknown> {
  const body: Record<string, unknown> = { type, enabled: d.enabled };
  const secret = SECRETS[type];
  for (const [k, v] of Object.entries(d.values)) {
    if (k !== secret) body[k] = v.trim();
    else if (d.removeSecret) body[k] = null;
    else if (v) body[k] = v; // empty = keep the stored one (or none, when creating)
  }
  if (type === 'otel' || type === 'webhook') {
    const headers = Object.fromEntries(d.headers.filter(h => h.name.trim()).map(h => [h.name.trim(), h.stored && h.value === '' ? STORED : h.value]));
    const had = !!saved && 'headers' in saved;
    if (Object.keys(headers).length || had) body['headers'] = headers;
    if (d.traces) body['traces'] = d.traces;
  }
  return body;
}

/** Dedicated page: create (`/settings/integrations/new?type=`) or edit (`/settings/integrations/:id`). Twin: MCP server page. */
export function IntegrationFormPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { id } = useParams<{ id?: string }>();
  const [params, setParams] = useSearchParams();
  const { can } = useAuth();
  const allowed = can('settings:write');
  const creating = !id;
  const requested = INTEGRATION_TYPES.find(x => x === params.get('type'));

  const [saved, setSavedRecord] = useState<Integration | null>(null);
  const [existingPrometheus, setExistingPrometheus] = useState<Integration | undefined>();
  const type: IntegrationType | undefined = creating ? requested : saved?.type;
  const [draft, setDraft] = useState<Draft>(() => toDraft(requested));
  const [initial, setInitial] = useState(() => JSON.stringify(draft));
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [leaving, setLeaving] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<IntegrationTestResult | null>(null);
  const fields = useFieldErrors();
  const dirty = !loading && JSON.stringify(draft) !== initial;
  const { isBlocked, proceed, reset } = useUnsavedChanges(dirty && !leaving);

  const start = (d: Draft) => { setDraft(d); setInitial(JSON.stringify(d)); };

  useEffect(() => {
    if (!allowed) return;
    setLoading(true); setLoadError(''); setError(''); setResult(null); setSaving(false); setLeaving(false); fields.reset();
    const load = id
      ? getIntegration(id).then(i => { setSavedRecord(i); start(toDraft(i.type, i)); })
      : getIntegrations().then(list => { setSavedRecord(null); setExistingPrometheus(list.find(i => i.type === 'prometheus')); start(toDraft(requested)); });
    load
      .catch((e: unknown) => setLoadError((e as ApiError).code === 'integration_not_found' ? t('settings.integrations.errors.notFound')
        : e instanceof Error ? e.message : t('settings.integrations.errors.loadFailed')))
      .finally(() => setLoading(false));
  }, [id, requested, allowed]);

  const patch = (p: Partial<Draft>) => { setDraft(d => ({ ...d, ...p })); setResult(null); };
  const set = (key: string, value: string) => { fields.clear(key); patch({ values: { ...draft.values, [key]: value } }); };
  const goBack = () => navigate(LIST);
  // Leave without the unsaved-changes prompt once the server has the changes.
  const leaveSaved = (to: string) => { flushSync(() => setLeaving(true)); navigate(to); };

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!type) return;
    setSaving(true); setError(''); fields.reset();
    try {
      const body = toBody(type, draft, saved);
      if (creating) {
        // Land on its page: that is where it can be tested.
        const created = await createIntegration(body);
        leaveSaved(`${LIST}/${encodeURIComponent(created.id)}`);
      } else {
        await updateIntegration(id, body);
        leaveSaved(LIST);
      }
    } catch (err) {
      const paths = fields.fromError(err);
      // A message already under its field is not repeated: the summary only points there.
      const allInline = paths.length > 0 && paths.every(p => FIELDS[type].includes(p.split('.')[0]!) || p.startsWith('headers') || p.startsWith('traces'));
      setError(allInline ? t('settings.general.errors.checkFields') : err instanceof Error ? err.message : t('settings.integrations.errors.saveFailed'));
      setSaving(false);
    }
  }

  async function test() {
    if (!id) return;
    setTesting(true); setResult(null); setError('');
    try { setResult(await testIntegration(id)); }
    catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    finally { setTesting(false); }
  }

  const backButton = (label: string, onClick: () => void) => (
    <button type="button" className="btn-icon" style={{ marginBottom: 12, display: 'inline-flex', alignItems: 'center', gap: 6, padding: 4, width: 'fit-content' }} onClick={onClick}>
      <ArrowLeft size={16} /><span style={{ fontSize: '0.8rem', fontWeight: 500 }}>{label}</span>
    </button>
  );
  const heading = (title: string, subtitle?: string) => (
    <>
      <h1 style={{ fontSize: 22, fontWeight: 700, color: 'var(--text-primary)', margin: 0, overflowWrap: 'anywhere' }}>{title}</h1>
      {subtitle && <p style={{ color: 'var(--text-secondary)', fontSize: '0.875rem', marginTop: 4 }}>{subtitle}</p>}
    </>
  );
  const back = backButton(t('settings.tabs.integrations'), goBack);
  const typeName = (x: IntegrationType) => t(`settings.integrations.types.${x}.label`);

  if (!allowed) return <div className="empty-state"><ShieldOff size={40} /><p>{t('settings.integrations.noPermission')}</p></div>;
  if (loading) return <div className="loading-center"><div className="spinner" /></div>;
  if (loadError) return <>{back}<div className="form-error" role="alert">{loadError}</div></>;

  const configured = existingPrometheus && (
    <>
      {t('settings.integrations.form.alreadyConfigured')}{' '}
      <Link to={`${LIST}/${encodeURIComponent(existingPrometheus.id)}`}>{t('settings.integrations.form.openExisting')}</Link>
    </>
  );

  if (!type || (creating && type === 'prometheus' && configured)) {
    return (
      <>
        <div style={{ marginBottom: 24 }}>
          {back}
          {heading(t('settings.integrations.form.pickTitle'), t('settings.integrations.form.pickSubtitle'))}
        </div>
        <TypePicker
          options={INTEGRATION_TYPES.map(x => ({
            key: x, label: typeName(x), description: t(`settings.integrations.types.${x}.description`),
            unavailable: x === 'prometheus' ? configured : undefined,
          }))}
          onPick={x => setParams({ type: x })}
        />
      </>
    );
  }

  const f = (key: string) => `settings.integrations.fields.${key}`;
  const secretKey = SECRETS[type];
  const hasStoredSecret = !!secretKey && !!(saved as unknown as Record<string, unknown> | null)?.[secretKey];

  const muted = (text: React.ReactNode) => <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>{text}</span>;
  const hint = (text: React.ReactNode) => <p className="form-hint" style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: 4 }}>{text}</p>;
  const rich = (key: string) => <Trans i18nKey={key} components={{ code: <code />, strong: <strong /> }} />;

  const input = (key: string, label: string, props: React.InputHTMLAttributes<HTMLInputElement> = {}, help?: React.ReactNode) => (
    <div className="form-group">
      <label className="form-label" htmlFor={`intg-${key}`}>{label}</label>
      <input id={`intg-${key}`} className="form-input" required value={draft.values[key] ?? ''} onChange={e => set(key, e.target.value)} {...fields.invalid(key)} {...props} />
      {fields.fieldError(key)}
      {help && hint(help)}
    </div>
  );

  /** Write-only: empty keeps the stored value; an optional one can also be removed. */
  const secret = (label: React.ReactNode, props: React.InputHTMLAttributes<HTMLInputElement> = {}, help?: React.ReactNode) => {
    const key = secretKey!;
    const optional = OPTIONAL_SECRETS.has(type);
    return (
      <div className="form-group">
        <label className="form-label" htmlFor={`intg-${key}`}>{label}</label>
        <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
          <input id={`intg-${key}`} className="form-input" type="password" autoComplete="off" style={{ flex: 1, minWidth: 0 }}
            value={draft.values[key] ?? ''} onChange={e => set(key, e.target.value)} disabled={draft.removeSecret}
            required={!optional && !hasStoredSecret} {...fields.invalid(key)} {...props}
            {...(draft.removeSecret ? { placeholder: t('settings.integrations.form.willBeRemoved') } : hasStoredSecret ? { placeholder: t('common.headerRows.stored') } : {})} />
          {optional && hasStoredSecret && (
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => patch({ removeSecret: !draft.removeSecret, values: { ...draft.values, [key]: '' } })}>
              {draft.removeSecret ? t('settings.integrations.form.undo') : t('common.remove')}
            </button>
          )}
        </div>
        {fields.fieldError(key)}
        {help && hint(help)}
      </div>
    );
  };

  const headers = () => (
    <div className="form-group" role="group" aria-label={t(f(`${type}.headers`))}>
      <span className="form-label">{t(f(`${type}.headers`))} {muted(t('settings.integrations.optional'))}</span>
      <HeaderRowsEditor rows={draft.headers} onChange={rows => { fields.clear('headers'); patch({ headers: rows }); }} />
      {Object.entries(fields.errors).filter(([p]) => p.startsWith('headers')).map(([p, m]) => <div key={p} className="form-error" style={{ marginTop: 4 }}>{m}</div>)}
    </div>
  );

  const traces = () => {
    const on = draft.traces?.enabled === true;
    const rate = draft.traces?.sampleRate;
    return (
      <div className="form-group">
        <Toggle checked={on} label={t('settings.integrations.traces.label')} hint={t('settings.integrations.traces.description')}
          onChange={enabled => patch({ traces: { enabled, ...(rate != null && { sampleRate: rate }) } })} />
        {on && (
          <AdvancedSettings forceOpen={(rate != null && rate !== 1) || !!fields.errors['traces.sampleRate']}>
            <label className="form-label" htmlFor="intg-sampleRate">{t('settings.integrations.traces.sampleRateLabel')}</label>
            <input id="intg-sampleRate" className="form-input" type="number" min={0} max={1} step="any" style={{ maxWidth: 140 }} value={rate ?? 1}
              {...fields.invalid('traces.sampleRate')}
              onChange={e => {
                fields.clear('traces');
                // An emptied field reads as "no sampling", the default, not as "export nothing".
                const value = e.target.value === '' ? 1 : Number(e.target.value);
                patch({ traces: { enabled: true, sampleRate: Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1 } });
              }} />
            {fields.fieldError('traces.sampleRate')}
            {hint(t('settings.integrations.traces.sampleRateHint'))}
          </AdvancedSettings>
        )}
      </div>
    );
  };

  const site = draft.values['site'] ?? '';
  const body: Record<IntegrationType, () => React.ReactNode> = {
    prometheus: () => secret(<>{t(f('prometheus.bearerToken'))} {muted(t('settings.integrations.optional'))}</>, { placeholder: t(f('prometheus.placeholder')) }, rich(f('prometheus.description'))),
    otel: () => <>
      {input('endpoint', t(f('otel.endpoint')), { type: 'url', placeholder: 'http://otel-collector:4318' }, rich(f('otel.description')))}
      <div className="form-group">
        <span className="form-label">{t(f('otel.protocol'))}</span>
        <SearchableSelect ariaLabel={t(f('otel.protocol'))} options={[{ value: 'http', label: 'HTTP' }, { value: 'grpc', label: 'gRPC' }]} value={draft.values['protocol'] ?? ''} onChange={v => set('protocol', v)} />
        {fields.fieldError('protocol')}
      </div>
      {headers()}
      {traces()}
    </>,
    datadog: () => <>
      {secret(t(f('datadog.apiKey')), { placeholder: t(f('datadog.placeholder')) }, rich(f('datadog.description')))}
      <div className="form-group">
        <span className="form-label">{t(f('datadog.site'))}</span>
        {/* A saved site outside the list stays visible as it is: never swapped for a default. */}
        <SearchableSelect ariaLabel={t(f('datadog.site'))} value={site} onChange={v => set('site', v)}
          options={DATADOG_SITES.some(o => o.value === site) ? DATADOG_SITES : [...DATADOG_SITES, { value: site, label: site }]} />
        {fields.fieldError('site')}
      </div>
    </>,
    grafana: () => <>
      {input('url', t(f('grafana.remoteWriteUrl')), { type: 'url', placeholder: 'https://prometheus-prod-01.grafana.net/api/prom/push' }, rich(f('grafana.description')))}
      {input('username', t(f('grafana.username')), { placeholder: '123456' }, t(f('grafana.usernameHint')))}
      {secret(t(f('grafana.apiKey')), { placeholder: 'glc_eyJ...' }, rich(f('grafana.apiKeyHint')))}
    </>,
    influxdb: () => <>
      {input('url', t(f('influxdb.url')), { type: 'url', placeholder: 'http://localhost:8086' }, rich(f('influxdb.urlHint')))}
      {secret(t(f('influxdb.token')), { placeholder: t(f('influxdb.tokenPlaceholder')) }, rich(f('influxdb.tokenHint')))}
      {input('org', t(f('influxdb.org')), { placeholder: 'my-org' })}
      {input('bucket', t(f('influxdb.bucket')), { placeholder: 'metrics' })}
    </>,
    webhook: () => <>
      {input('url', t(f('webhook.url')), { type: 'url', placeholder: 'https://example.com/metrics-webhook' })}
      {secret(<>{t(f('webhook.secret'))} {muted(t(f('webhook.secretHint')))}</>)}
      {headers()}
      {traces()}
    </>,
  };

  const resultCode = result && ((INTEGRATION_TEST_CODES as readonly string[]).includes(result.code) ? result.code : 'unknown');

  return (
    <>
      <div style={{ marginBottom: 24 }}>
        {creating ? backButton(t('settings.notifications.create.changeType'), () => setParams({})) : back}
        {heading(creating
          ? t('settings.integrations.form.titleNew', { type: typeName(type) })
          : `${typeName(type)} · ${destinationOf(saved!)}`)}
      </div>
      <form onSubmit={save} autoComplete="off" style={{ maxWidth: 640 }}>
        <div className="form-group">
          <Toggle checked={draft.enabled} onChange={enabled => patch({ enabled })} label={t('settings.integrations.enabled')} />
        </div>
        {body[type]()}

        {!creating && (
          <div className="form-group">
            <button type="button" className="btn btn-secondary" disabled={testing || dirty} onClick={() => void test()}>
              {testing ? t('settings.integrations.testing') : t('settings.integrations.test')}
            </button>
            {dirty && hint(t('settings.integrations.form.testSaved'))}
            {result && (
              <div className={result.ok ? 'notice-info' : 'form-error'} role={result.ok ? 'status' : 'alert'} style={{ marginTop: 8 }}>
                {t(`settings.integrations.testResult.${resultCode}`, {
                  status: result.status, org: draft.values['org'], bucket: draft.values['bucket'], interpolation: { escapeValue: false },
                })}
                {(resultCode === 'unreachable' || resultCode === 'http_error' || resultCode === 'unknown') && <span className="notice-detail" dir="ltr">{result.message}</span>}
              </div>
            )}
          </div>
        )}

        {error && <div className="form-error" role="alert" style={{ marginBottom: 12 }}>{error}</div>}
        <div style={{ display: 'flex', gap: 12, marginTop: 8, paddingTop: 16, borderTop: '1px solid var(--border)' }}>
          <button type="button" className="btn btn-secondary" onClick={goBack} disabled={saving}>{t('common.cancel')}</button>
          <button type="submit" className="btn btn-primary" disabled={saving}>{saving ? t('settings.integrations.saving') : t('settings.integrations.save')}</button>
        </div>
      </form>
      {isBlocked && <UnsavedChangesModal onConfirm={proceed} onCancel={reset} />}
    </>
  );
}
