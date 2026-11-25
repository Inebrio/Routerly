import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import { getMcpGateway, createMcpGatewaySecret, type McpGatewayView } from '../api';
import { useAuth } from '../AuthContext';
import { CopyBlock } from '../components/CopyBlock';
import { LimitRowsEditor, limitRowsToLimits, type LimitRow } from '../components/LimitRowsEditor';
import { clientConfig, curlExample } from './McpGatewayFormPage';

const isoDay = (offsetDays: number) => new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

/**
 * Creating a secret of a gateway, on its own page: the value is shown once and the wiring that follows only makes
 * sense while it is on screen. Twin: TokenNewPage. Only the hash is stored, so a lost value cannot be recovered.
 */
export function McpSecretNewPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { id = '' } = useParams<{ id: string }>();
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

  useEffect(() => { getMcpGateway(id).then(setGw).catch(e => setError(e instanceof Error ? e.message : t('mcpGateway.errors.loadFailed'))); }, [id]);

  const BACK = `/dashboard/mcp/gateways/${encodeURIComponent(id)}`;
  const tools = Object.entries(gw?.exposes ?? {}).flatMap(([s, list]) => list.map(n => `${s}/${n}`));
  const canSubmit = canManage && !busy && name.trim() !== '' && (!narrow || picked.length > 0);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setError(''); setBusy(true);
    try {
      const scope: Record<string, string[]> = {};
      if (narrow) for (const p of picked) { const [s, n] = p.split('/') as [string, string]; (scope[s] ??= []).push(n); }
      const created = await createMcpGatewaySecret(id, {
        name: name.trim(),
        ...(expiry ? { expiresAt: new Date(`${expiry}T23:59:59Z`).toISOString() } : {}),
        ...(narrow ? { scope } : {}),
        ...(limits.length ? { limits: limitRowsToLimits(limits) } : {}),
      });
      setRevealed(created.value);
    } catch (err) { setError(err instanceof Error ? err.message : t('mcpGateway.errors.saveFailed')); }
    finally { setBusy(false); }
  }

  const endpoint = `${window.location.origin}/mcp/gateways/${id}`;
  const first = tools[0]?.replace('/', '__');

  return (
    <>
      <div className="page-header">
        <button type="button" className="btn-icon" onClick={() => navigate(BACK)} style={{ marginBottom: 16, display: 'inline-flex', padding: 4, width: 'fit-content' }}>
          <ArrowLeft size={16} /><span style={{ marginInlineStart: 6, fontSize: '0.8rem', fontWeight: 500 }}>{t('mcpGateway.secrets.back')}</span>
        </button>
        <h1>{t('mcpGateway.secrets.newTitle')}</h1>
        <p>{t('mcpGateway.secrets.newSubtitle', { name: gw?.label ?? id })}</p>
      </div>
      <div className="page-body" style={{ display: 'flex', flexDirection: 'column', gap: 28, maxWidth: 760 }}>
        {error && <div className="form-error" role="alert">{error}</div>}
        {!canManage && <div className="form-note" role="note">{t('common.readOnlyNotice', { permission: 'mcpgw:manage' })}</div>}
        {revealed === '' ? (
          <form onSubmit={create} style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
            <fieldset className="form-lock" disabled={!canManage} style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
              <div className="form-group" style={{ margin: 0 }}>
                <label className="form-label" htmlFor="sec-name">{t('mcpGateway.secrets.name')}</label>
                <input id="sec-name" className="form-input" value={name} onChange={e => setName(e.target.value)} placeholder={t('mcpGateway.secrets.namePlaceholder')} maxLength={100} required autoFocus />
                <p className="form-hint">{t('mcpGateway.secrets.nameHint')}</p>
              </div>
              <div className="form-group" style={{ margin: 0 }}>
                <label className="form-label" htmlFor="sec-exp">{t('mcpGateway.secrets.expires')}</label>
                <input id="sec-exp" type="date" className="form-input" value={expiry} min={isoDay(1)} onChange={e => setExpiry(e.target.value)} style={{ maxWidth: 220 }} />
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
                <LimitRowsEditor rows={limits} metrics={['calls']} onChange={setLimits} />
                <p className="form-hint">{t('mcpGateway.secrets.limitsHint')}</p>
              </div>
            </fieldset>
            <div style={{ display: 'flex', gap: 12 }}>
              <button type="button" className="btn btn-secondary" onClick={() => navigate(BACK)}>{t('common.cancel')}</button>
              <button type="submit" className="btn btn-primary" disabled={!canSubmit}>{busy ? t('mcpServers.saving') : t('mcpGateway.secrets.create')}</button>
            </div>
          </form>
        ) : (
          <>
            <div className="notice-warning" role="alert">{t('mcpGateway.secrets.shownOnce')}</div>
            <div><span className="form-label">{t('mcpGateway.secrets.value')}</span><CopyBlock text={revealed} /></div>
            <div><span className="form-label">{t('mcpGateway.connect.config')}</span><CopyBlock text={clientConfig(endpoint, revealed)} /></div>
            <div><span className="form-label">{t('mcpGateway.connect.curl')}</span><CopyBlock text={curlExample(endpoint, revealed, first)} /></div>
            <div><Link to={BACK} className="btn btn-primary">{t('mcpGateway.secrets.done')}</Link></div>
          </>
        )}
      </div>
    </>
  );
}
