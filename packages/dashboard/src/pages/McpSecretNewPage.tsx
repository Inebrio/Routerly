import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import { flushSync } from 'react-dom';
import { getMcpGateway, createMcpGatewaySecret, updateMcpGatewaySecret, type McpGatewayView, type McpGatewaySecretView, type Limit } from '../api';
import { useAuth } from '../AuthContext';
import { CopyBlock } from '../components/CopyBlock';
import { GatewayUrlNotice } from '../components/GatewayUrlNotice';
import { useGatewayInfo } from '../hooks/useGatewayUrl';
import { LimitRowsEditor, limitsToRows, limitRowsToLimits, type LimitRow } from '../components/LimitRowsEditor';
import { LimitUsageList } from '../components/LimitUsageList';
import { useUnsavedChanges, UnsavedChangesModal } from '../hooks/useUnsavedChanges';
import { clientConfig, curlExample } from './McpGatewayFormPage';

const isoDay = (offsetDays: number) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

/** The editable fields, in the shape of the form. */
const draftOf = (s: McpGatewaySecretView) => ({
  name: s.name,
  expiry: s.expiresAt?.slice(0, 10) ?? '',
  narrow: !!s.scope,
  picked: Object.entries(s.scope ?? {}).flatMap(([srv, list]) => list.map(n => `${srv}/${n}`)),
  limits: limitsToRows(s.limits),
});

function scopeOf(picked: string[]): Record<string, string[]> {
  const scope: Record<string, string[]> = {};
  for (const p of picked) { const [s, n] = p.split('/') as [string, string]; (scope[s] ??= []).push(n); }
  return scope;
}

/**
 * A secret of a gateway, on its own page.
 * `/secrets/new` creates it: the value is shown once and the wiring that follows only makes sense while it is on
 * screen. Twin: TokenNewPage. Only the hash is stored, so a lost value cannot be recovered.
 * `/secrets/:secretId` changes name, expiry, scope and limits, with the consumption of each limit; only the
 * changed fields are sent, never the value. Twin: SpendGroupFormPage.
 */
export function McpSecretNewPage() {
  const { t } = useTranslation();
  const gateway = useGatewayInfo();
  const navigate = useNavigate();
  const { id = '', secretId } = useParams<{ id: string; secretId?: string }>();
  const { can } = useAuth();
  const canManage = can('mcpgw:manage');
  const [gw, setGw] = useState<McpGatewayView | null>(null);
  const [name, setName] = useState('');
  const [expiry, setExpiry] = useState(isoDay(90));
  const [narrow, setNarrow] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const [limits, setLimits] = useState<LimitRow[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [revealed, setRevealed] = useState('');
  const [secret, setSecret] = useState<McpGatewaySecretView | null>(null);
  const [loading, setLoading] = useState(!!secretId);
  const [loadError, setLoadError] = useState('');
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    getMcpGateway(id)
      .then(g => {
        setGw(g);
        if (!secretId) return;
        const s = g.secrets.find(x => x.id === secretId);
        if (!s) { setLoadError(t('mcpGateway.secrets.notFound')); return; }
        const d = draftOf(s);
        setSecret(s); setName(d.name); setExpiry(d.expiry); setNarrow(d.narrow); setPicked(d.picked); setLimits(d.limits);
      })
      .catch(e => {
        const message = e instanceof Error ? e.message : t('mcpGateway.errors.loadFailed');
        if (secretId) setLoadError(message); else setError(message);
      })
      .finally(() => setLoading(false));
  }, [id, secretId]);

  const initial = secret ? draftOf(secret) : null;
  const changed = (a: unknown, b: unknown) => JSON.stringify(a) !== JSON.stringify(b);
  const dirty = !!initial && !saved && canManage && changed({ name, expiry, narrow, picked, limits }, initial);
  const { isBlocked, proceed, reset } = useUnsavedChanges(dirty);

  const BACK = `/dashboard/mcp/gateways/${encodeURIComponent(id)}`;
  const exposed = Object.entries(gw?.exposes ?? {}).flatMap(([s, list]) => list.map(n => `${s}/${n}`));
  // A scoped tool the gateway no longer exposes stays listed, so it can be unticked.
  const tools = [...new Set([...exposed, ...(initial?.picked ?? [])])];
  const canSubmit = canManage && !busy && name.trim() !== '' && (!narrow || picked.length > 0);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setError(''); setBusy(true);
    try {
      const created = await createMcpGatewaySecret(id, {
        name: name.trim(),
        ...(expiry ? { expiresAt: new Date(`${expiry}T23:59:59Z`).toISOString() } : {}),
        ...(narrow ? { scope: scopeOf(picked) } : {}),
        ...(limits.length ? { limits: limitRowsToLimits(limits) } : {}),
      });
      setRevealed(created.value);
    } catch (err) { setError(err instanceof Error ? err.message : t('mcpGateway.errors.saveFailed')); }
    finally { setBusy(false); }
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!initial) return;
    setError(''); setBusy(true);
    try {
      await updateMcpGatewaySecret(id, secretId!, {
        ...(name !== initial.name ? { name: name.trim() } : {}),
        ...(expiry !== initial.expiry ? { expiresAt: expiry ? new Date(`${expiry}T23:59:59Z`).toISOString() : null } : {}),
        ...(changed({ narrow, picked }, { narrow: initial.narrow, picked: initial.picked }) ? { scope: narrow ? scopeOf(picked) : null } : {}),
        // untouched limits are not sent: the editor only knows period and rolling windows
        ...(changed(limits, initial.limits) ? { limits: limitRowsToLimits(limits) } : {}),
      });
      flushSync(() => setSaved(true));
      navigate(BACK);
    } catch (err) { setError(err instanceof Error ? err.message : t('mcpGateway.errors.saveFailed')); setBusy(false); }
  }

  const endpoint = `${gateway?.url ?? ''}/mcp/gateways/${id}`;
  const first = exposed[0]?.replace('/', '__');
  const back = (
    <button type="button" className="btn-icon" onClick={() => navigate(BACK)} style={{ marginBottom: 16, display: 'inline-flex', padding: 4, width: 'fit-content' }}>
      <ArrowLeft size={16} /><span style={{ marginInlineStart: 6, fontSize: '0.8rem', fontWeight: 500 }}>{t('mcpGateway.secrets.back')}</span>
    </button>
  );
  if (loading || !gateway) return <div className="page-body"><div className="loading-center"><div className="spinner" /></div></div>;
  if (loadError) return <div className="page-body">{back}<div className="form-error" role="alert">{loadError}</div></div>;

  return (
    <>
      <div className="page-header">
        {back}
        <h1>{secret ? t('mcpGateway.secrets.editTitle', { name: secret.name }) : t('mcpGateway.secrets.newTitle')}</h1>
        <p>{secret ? t('mcpGateway.secrets.editSubtitle', { snippet: secret.snippet, name: gw?.label ?? id }) : t('mcpGateway.secrets.newSubtitle', { name: gw?.label ?? id })}</p>
      </div>
      <div className="page-body" style={{ display: 'flex', flexDirection: 'column', gap: 28, maxWidth: 760 }}>
        {error && <div className="form-error" role="alert">{error}</div>}
        {!canManage && <div className="form-note" role="note">{t('common.readOnlyNotice', { permission: 'mcpgw:manage' })}</div>}
        {revealed === '' ? (
          <form onSubmit={secret ? save : create} style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
            <fieldset className="form-lock" disabled={!canManage} style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
              <div className="form-group" style={{ margin: 0 }}>
                <label className="form-label" htmlFor="sec-name">{t('mcpGateway.secrets.name')}</label>
                <input id="sec-name" className="form-input" value={name} onChange={e => setName(e.target.value)} placeholder={t('mcpGateway.secrets.namePlaceholder')} maxLength={100} required autoFocus={!secretId} />
                <p className="form-hint">{t('mcpGateway.secrets.nameHint')}</p>
              </div>
              <div className="form-group" style={{ margin: 0 }}>
                <label className="form-label" htmlFor="sec-exp">{t('mcpGateway.secrets.expires')}</label>
                <input id="sec-exp" type="date" className="form-input" value={expiry} min={initial && expiry === initial.expiry ? undefined : isoDay(1)} onChange={e => setExpiry(e.target.value)} style={{ maxWidth: 220 }} />
                <p className="form-hint">{t('mcpGateway.secrets.expiryHint')}</p>
              </div>
              <div className="form-group" style={{ margin: 0 }}>
                <label style={{ display: 'inline-flex', gap: 8, alignItems: 'center', fontSize: '0.85rem' }}>
                  <input type="checkbox" checked={narrow} onChange={e => setNarrow(e.target.checked)} /> {t('mcpGateway.secrets.narrow')}
                </label>
                {narrow && (
                  <div style={{ marginTop: 8 }}>
                    {tools.length === 0 && <p className="badge-note">{t('mcpGateway.secrets.noTools')}</p>}
                    {tools.map(p => (
                      <label key={p} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: '0.85rem', padding: '3px 0' }}>
                        <input type="checkbox" checked={picked.includes(p)} onChange={() => setPicked(cur => cur.includes(p) ? cur.filter(x => x !== p) : [...cur, p])} />
                        <code>{p.replace('/', '__')}</code>
                      </label>
                    ))}
                  </div>
                )}
              </div>
              <div className="form-group" style={{ margin: 0 }}>
                <span className="form-label">{t('mcpServers.form.limits')}</span>
                {secret?.limits?.length ? (
                  <div style={{ fontSize: '0.82rem', marginBottom: 10 }}><LimitUsageList limits={secret.limits as Limit[]} usage={secret.usage} empty="" showReset /></div>
                ) : null}
                <LimitRowsEditor rows={limits} metrics={['calls']} onChange={setLimits} />
                <p className="form-hint">{t('mcpGateway.secrets.limitsHint')}</p>
              </div>
            </fieldset>
            <div style={{ display: 'flex', gap: 12 }}>
              <button type="button" className="btn btn-secondary" onClick={() => navigate(BACK)}>{secret && !canManage ? t('mcpServers.close') : t('common.cancel')}</button>
              {(!secret || canManage) && <button type="submit" className="btn btn-primary" disabled={!canSubmit || (!!secret && !dirty)}>{busy ? t('mcpServers.saving') : secret ? t('mcpServers.save') : t('mcpGateway.secrets.create')}</button>}
            </div>
          </form>
        ) : (
          <>
            <div className="notice-warning" role="alert">{t('mcpGateway.secrets.shownOnce')}</div>
            <div><span className="form-label">{t('mcpGateway.secrets.value')}</span><CopyBlock text={revealed} /></div>
            <div><span className="form-label">{t('mcpGateway.connect.config')}</span><CopyBlock text={clientConfig(endpoint, revealed)} /></div>
            <div><span className="form-label">{t('mcpGateway.connect.curl')}</span><CopyBlock text={curlExample(endpoint, revealed, first)} /></div>
            <GatewayUrlNotice loopback={gateway.loopback} />
            <div><Link to={BACK} className="btn btn-primary">{t('mcpGateway.secrets.done')}</Link></div>
          </>
        )}
      </div>
      {isBlocked && <UnsavedChangesModal onConfirm={proceed} onCancel={reset} />}
    </>
  );
}
