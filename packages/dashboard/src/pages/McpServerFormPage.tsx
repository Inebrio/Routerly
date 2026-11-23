import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Plus, RefreshCw } from 'lucide-react';
import { getMcpServer, createMcpServer, updateMcpServer, discoverMcpServer, type McpServerView, type McpServerBody } from '../api';
import { useAuth } from '../AuthContext';
import { useUnsavedChanges, UnsavedChangesModal } from '../hooks/useUnsavedChanges';
import { LimitRowsEditor, limitsToRows, limitRowsToLimits, fmtLimit, type LimitRow } from '../components/LimitRowsEditor';

type Scope = 'off' | 'read' | 'write';
interface HeaderRow { name: string; value: string; stored: boolean }
interface Draft {
  id: string; label: string; url: string; enabled: boolean; allowPrivateNetwork: boolean;
  timeoutSec: string; headers: HeaderRow[]; limits: LimitRow[]; tools: Record<string, Scope>;
}

const SLUG = /^[a-z0-9-]{1,40}$/;
const LIST = '/dashboard/settings/mcp-servers';
const SCOPES: Scope[] = ['off', 'read', 'write'];

function toDraft(s?: McpServerView): Draft {
  return {
    id: s?.id ?? '', label: s?.label ?? '', url: s?.url ?? '', enabled: s?.enabled ?? true,
    allowPrivateNetwork: s?.allowPrivateNetwork ?? false, timeoutSec: String((s?.timeoutMs ?? 30000) / 1000),
    headers: (s?.headerNames ?? []).map(name => ({ name, value: '', stored: true })),
    limits: limitsToRows(s?.limits),
    tools: Object.fromEntries(Object.entries(s?.tools ?? {}).filter(([, c]) => c.enabled).map(([n, c]) => [n, c.scope])),
  };
}

/** Dedicated page: create (`/settings/mcp-servers/new`) or edit (`/settings/mcp-servers/:id`). Twin: the notification channel pages. */
export function McpServerFormPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { id } = useParams<{ id?: string }>();
  const { can } = useAuth();
  const creating = !id;
  const ro = !can('mcpgw:manage');
  const [current, setCurrent] = useState<McpServerView | null>(null);
  const [draft, setDraft] = useState<Draft>(() => toDraft());
  const [loading, setLoading] = useState(!creating);
  const [loadError, setLoadError] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [error, setError] = useState('');
  const [discoverError, setDiscoverError] = useState('');
  const { isBlocked, proceed, reset } = useUnsavedChanges(dirty);

  useEffect(() => {
    if (creating) return;
    setLoading(true);
    getMcpServer(id)
      .then(s => { setCurrent(s); setDraft(toDraft(s)); setDirty(false); setLoadError(''); })
      .catch(e => setLoadError(e instanceof Error ? e.message : t('mcpServers.errors.loadFailed')))
      .finally(() => setLoading(false));
  }, [id]);

  const patch = (p: Partial<Draft>) => { setDraft(d => ({ ...d, ...p })); setDirty(true); };
  const idInvalid = creating && draft.id !== '' && !SLUG.test(draft.id);
  const goBack = () => navigate(LIST);
  // Leave without the unsaved-changes prompt once the server has the changes.
  const leaveSaved = (to: string) => { flushSync(() => setDirty(false)); navigate(to); };

  async function discover() {
    if (!current) return;
    setDiscovering(true); setDiscoverError('');
    try { setCurrent(await discoverMcpServer(current.id)); }
    catch (e) { setDiscoverError(e instanceof Error ? e.message : t('mcpServers.errors.discoverFailed')); }
    finally { setDiscovering(false); }
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true); setError('');
    const headers = Object.fromEntries(draft.headers.filter(h => h.name.trim()).map(h => [h.name.trim(), h.value === '' && h.stored ? null : h.value]));
    const body: McpServerBody = {
      label: draft.label.trim(), url: draft.url.trim(), enabled: draft.enabled,
      allowPrivateNetwork: draft.allowPrivateNetwork, timeoutMs: Math.round((parseFloat(draft.timeoutSec) || 30) * 1000),
      headers, limits: limitRowsToLimits(draft.limits),
      tools: Object.fromEntries(Object.entries(draft.tools).filter(([, s]) => s !== 'off').map(([n, s]) => [n, { enabled: true, scope: s as 'read' | 'write' }])),
    };
    try {
      if (creating) {
        // A new server has no tools yet: land on its page to discover them.
        const created = await createMcpServer({ ...body, id: draft.id });
        leaveSaved(`${LIST}/${encodeURIComponent(created.id)}`);
      } else {
        await updateMcpServer(id, body);
        leaveSaved(LIST);
      }
    } catch (err) { setError(err instanceof Error ? err.message : t('mcpServers.errors.saveFailed')); setSaving(false); }
  }

  const back = (
    <button type="button" className="btn-icon" style={{ marginBottom: 12, display: 'inline-flex', alignItems: 'center', gap: 6, padding: 4, width: 'fit-content' }} onClick={goBack}>
      <ArrowLeft size={16} /><span style={{ fontSize: '0.8rem', fontWeight: 500 }}>{t('mcpServers.form.back')}</span>
    </button>
  );

  if (loading) return <div className="loading-center"><div className="spinner" /></div>;
  if (loadError) return <>{back}<div className="form-error" role="alert">{loadError}</div></>;

  const discovered = current?.discovered?.tools ?? [];
  const missing = Object.keys(draft.tools).filter(n => !discovered.some(d => d.name === n));

  return (
    <>
      <div style={{ marginBottom: 24 }}>
        {back}
        <h1 style={{ fontSize: 22, fontWeight: 700, color: 'var(--text-primary)', margin: 0 }}>
          {creating ? t('mcpServers.form.titleNew') : t('mcpServers.form.titleEdit', { name: current?.label ?? id })}
        </h1>
      </div>
      <form onSubmit={save} autoComplete="off" style={{ maxWidth: 640 }}>
        {ro && <div className="notice-info" style={{ marginBottom: 12 }}>{t('mcpServers.readOnly')}</div>}
        <div className="form-group">
          <label className="form-label" htmlFor="mcps-label">{t('mcpServers.form.label')}</label>
          <input id="mcps-label" className="form-input" value={draft.label} required disabled={ro} onChange={e => patch({ label: e.target.value })} />
        </div>
        {creating && (
          <div className="form-group">
            <label className="form-label" htmlFor="mcps-id">{t('mcpServers.form.id')}</label>
            <input id="mcps-id" className="form-input" value={draft.id} required pattern="[a-z0-9\-]{1,40}" onChange={e => patch({ id: e.target.value })} />
            <p className="form-hint" style={{ fontSize: '0.75rem', color: idInvalid ? 'var(--danger)' : 'var(--text-muted)' }}>{t('mcpServers.form.idHint')}</p>
          </div>
        )}
        <div className="form-group">
          <label className="form-label" htmlFor="mcps-url">{t('mcpServers.form.url')}</label>
          <input id="mcps-url" className="form-input" type="url" value={draft.url} required disabled={ro} placeholder="https://mcp.example.com/mcp" onChange={e => patch({ url: e.target.value })} />
        </div>
        <div className="form-group">
          <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input type="checkbox" checked={draft.allowPrivateNetwork} disabled={ro} onChange={e => patch({ allowPrivateNetwork: e.target.checked })} />
            {t('mcpServers.form.allowPrivate')}
          </label>
          <p className="form-hint" style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{t('mcpServers.form.allowPrivateHint')}</p>
        </div>

        <div className="form-group">
          <span className="form-label">{t('mcpServers.form.headers')}</span>
          <p className="form-hint" style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{t('mcpServers.form.headersHint')}</p>
          {draft.headers.map((h, i) => (
            <div key={i} className="form-row" style={{ gridTemplateColumns: '1fr 1fr auto', marginBottom: 6 }}>
              <input className="form-input" aria-label={t('mcpServers.form.headerName')} value={h.name} disabled={ro || h.stored} placeholder="Authorization"
                onChange={e => patch({ headers: draft.headers.map((x, j) => j === i ? { ...x, name: e.target.value } : x) })} />
              <input className="form-input" type="password" autoComplete="off" aria-label={t('mcpServers.form.headerValue')} value={h.value} disabled={ro}
                placeholder={h.stored ? t('mcpServers.form.headerStored') : ''}
                onChange={e => patch({ headers: draft.headers.map((x, j) => j === i ? { ...x, value: e.target.value } : x) })} />
              {!ro && <button type="button" className="btn btn-secondary btn-sm" onClick={() => patch({ headers: draft.headers.filter((_, j) => j !== i) })}>{t('common.remove')}</button>}
            </div>
          ))}
          {!ro && <button type="button" className="btn btn-secondary btn-sm" onClick={() => patch({ headers: [...draft.headers, { name: '', value: '', stored: false }] })}><Plus size={13} /> {t('mcpServers.form.addHeader')}</button>}
        </div>

        <div className="form-group">
          <label className="form-label" htmlFor="mcps-timeout">{t('mcpServers.form.timeout')}</label>
          <input id="mcps-timeout" className="form-input" type="number" min="1" max="300" value={draft.timeoutSec} disabled={ro} onChange={e => patch({ timeoutSec: e.target.value })} />
        </div>
        <div className="form-group">
          <span className="form-label">{t('mcpServers.form.limits')}</span>
          {ro ? <p>{draft.limits.length ? limitRowsToLimits(draft.limits).map(l => fmtLimit(t, l)).join(', ') : t('mcpServers.noLimit')}</p>
            : <LimitRowsEditor rows={draft.limits} metrics={['calls']} onChange={limits => patch({ limits })} />}
        </div>
        <div className="form-group">
          <label style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <input type="checkbox" checked={draft.enabled} disabled={ro} onChange={e => patch({ enabled: e.target.checked })} />
            {t('mcpServers.form.enabled')}
          </label>
        </div>

        {!creating && (
          <div className="form-group">
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <span className="form-label" style={{ margin: 0 }}>{t('mcpServers.form.tools')}</span>
              {!ro && <button type="button" className="btn btn-secondary btn-sm" disabled={discovering} onClick={() => void discover()}>
                <RefreshCw size={13} /> {discovering ? t('mcpServers.form.discovering') : t('mcpServers.form.discover')}
              </button>}
            </div>
            <p className="form-hint" style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{t('mcpServers.form.toolsHint')}</p>
            {discoverError && <div className="form-error" role="alert">{discoverError}</div>}
            {!current?.discovered && !discoverError && <p className="badge-note">{t('mcpServers.notDiscovered')}</p>}
            {current?.discovered && discovered.length === 0 && <p className="badge-note">{t('mcpServers.form.noTools')}</p>}
            {discovered.map(tool => {
              const value = draft.tools[tool.name] ?? 'off';
              return (
                <div key={tool.name} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '6px 0', borderBottom: '1px solid var(--border)' }}>
                  <div style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                    <code>{tool.name}</code>
                    {tool.description && <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{tool.description.slice(0, 140)}</div>}
                  </div>
                  <div className="segmented" role="radiogroup" aria-label={t('mcpServers.form.toolAccess', { name: tool.name })}>
                    {SCOPES.map(s => (
                      <button key={s} type="button" role="radio" aria-checked={value === s} disabled={ro}
                        className={`segmented-item${value === s ? ' is-active' : ''}`}
                        onClick={() => patch({ tools: { ...draft.tools, [tool.name]: s } })}>{t(`mcpServers.scope.${s}`)}</button>
                    ))}
                  </div>
                </div>
              );
            })}
            {missing.map(n => <p key={n} className="badge-note"><code>{n}</code> – {t('mcpServers.form.missingUpstream')}</p>)}
          </div>
        )}

        {error && <div className="form-error" role="alert" style={{ marginBottom: 12 }}>{error}</div>}
        <div style={{ display: 'flex', gap: 12, marginTop: 8, paddingTop: 16, borderTop: '1px solid var(--border)' }}>
          <button type="button" className="btn btn-secondary" onClick={goBack} disabled={saving}>{ro ? t('mcpServers.close') : t('common.cancel')}</button>
          {!ro && <button type="submit" className="btn btn-primary" disabled={saving || idInvalid}>{saving ? t('mcpServers.saving') : t('mcpServers.save')}</button>}
        </div>
      </form>
      {isBlocked && <UnsavedChangesModal onConfirm={proceed} onCancel={reset} />}
    </>
  );
}
