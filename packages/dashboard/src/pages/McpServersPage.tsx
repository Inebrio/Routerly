import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, ShieldOff, Plug, RefreshCw } from 'lucide-react';
import {
  getMcpServers, createMcpServer, updateMcpServer, deleteMcpServer, discoverMcpServer,
  type McpServerView, type McpServerBody,
} from '../api';
import { useAuth } from '../AuthContext';
import { Drawer } from '../components/Drawer';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ActionMenu } from '../components/ActionMenu';
import { LimitRowsEditor, limitsToRows, limitRowsToLimits, fmtLimit, type LimitRow } from '../components/LimitRowsEditor';

type Scope = 'off' | 'read' | 'write';
interface HeaderRow { name: string; value: string; stored: boolean }
interface Draft {
  id: string; label: string; url: string; enabled: boolean; allowPrivateNetwork: boolean;
  timeoutSec: string; headers: HeaderRow[]; limits: LimitRow[]; tools: Record<string, Scope>;
}

const SLUG = /^[a-z0-9-]{1,40}$/;

function toDraft(s?: McpServerView): Draft {
  return {
    id: s?.id ?? '', label: s?.label ?? '', url: s?.url ?? '', enabled: s?.enabled ?? true,
    allowPrivateNetwork: s?.allowPrivateNetwork ?? false, timeoutSec: String((s?.timeoutMs ?? 30000) / 1000),
    headers: (s?.headerNames ?? []).map(name => ({ name, value: '', stored: true })),
    limits: limitsToRows(s?.limits),
    tools: Object.fromEntries(Object.entries(s?.tools ?? {}).filter(([, c]) => c.enabled).map(([n, c]) => [n, c.scope])),
  };
}

const toolsOn = (s: McpServerView) => Object.values(s.tools).filter(c => c.enabled).length;

export function McpServersPage() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const canRead = can('mcpgw:read');
  const canManage = can('mcpgw:manage');
  const [servers, setServers] = useState<McpServerView[] | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<{ server: McpServerView | null } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<McpServerView | null>(null);

  useEffect(() => {
    if (!canRead) return;
    getMcpServers().then(setServers).catch(e => { setServers([]); setError(e instanceof Error ? e.message : t('mcpServers.errors.loadFailed')); });
  }, [canRead]);

  const replace = (s: McpServerView) => setServers(prev => (prev ?? []).some(x => x.id === s.id) ? (prev ?? []).map(x => x.id === s.id ? s : x) : [...(prev ?? []), s]);

  async function toggleEnabled(s: McpServerView) {
    try { replace(await updateMcpServer(s.id, { enabled: !s.enabled })); setError(''); }
    catch (e) { setError(e instanceof Error ? e.message : t('mcpServers.errors.saveFailed')); }
  }

  async function remove(s: McpServerView) {
    setPendingDelete(null);
    try { await deleteMcpServer(s.id); setServers(prev => (prev ?? []).filter(x => x.id !== s.id)); setError(''); }
    catch (e) { setError(e instanceof Error ? e.message : t('mcpServers.errors.deleteFailed')); }
  }

  if (!canRead) return <div className="empty-state"><ShieldOff size={40} /><p>{t('mcpServers.noPermission')}</p></div>;
  if (servers === null) return <div className="loading-center"><div className="spinner" /></div>;

  return (
    <div>
      <div className="toolbar">
        <p style={{ margin: 0, color: 'var(--text-secondary)', fontSize: '0.875rem', flex: 1 }}>{t('mcpServers.intro')}</p>
        {canManage
          ? <button type="button" className="btn btn-primary" onClick={() => setEditing({ server: null })}><Plus size={15} /> {t('mcpServers.add')}</button>
          : <span className="badge-note">{t('mcpServers.readOnly')}</span>}
      </div>
      {error && <div className="form-error" role="alert" style={{ marginBottom: 16 }}>{error}</div>}

      {servers.length === 0 ? (
        <div className="empty-state">
          <Plug size={40} />
          <p>{t('mcpServers.empty')}</p>
          {canManage && <button type="button" className="btn btn-primary" onClick={() => setEditing({ server: null })}><Plus size={15} /> {t('mcpServers.add')}</button>}
        </div>
      ) : (
        <div className="table-wrap" style={{ overflowX: 'auto' }}>
          <table style={{ minWidth: 640 }}>
            <thead>
              <tr>
                <th>{t('mcpServers.columns.name')}</th>
                <th>{t('mcpServers.columns.url')}</th>
                <th>{t('mcpServers.columns.state')}</th>
                <th>{t('mcpServers.columns.tools')}</th>
                <th>{t('mcpServers.columns.limit')}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {servers.map(s => (
                <tr key={s.id}>
                  <td style={{ maxWidth: 220, overflowWrap: 'anywhere' }}>
                    <div>{s.label}</div>
                    <code style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{s.id}</code>
                  </td>
                  <td style={{ maxWidth: 280, overflowWrap: 'anywhere', fontFamily: 'var(--font-mono)', fontSize: '0.78rem' }} title={s.url}>{s.url}</td>
                  <td><span className={`badge ${s.enabled ? 'badge-success' : 'badge-neutral'}`}>{s.enabled ? t('mcpServers.state.enabled') : t('mcpServers.state.disabled')}</span></td>
                  <td>{s.discovered
                    ? t('mcpServers.toolsOn', { on: toolsOn(s), total: s.discovered.tools.length })
                    : <span className="badge-note">{t('mcpServers.notDiscovered')}</span>}</td>
                  <td>{s.limits?.length ? s.limits.map(l => fmtLimit(t, l)).join(', ') : <span className="badge-note">{t('mcpServers.noLimit')}</span>}</td>
                  <td style={{ textAlign: 'end' }}>
                    {canManage && <ActionMenu ariaLabel={t('mcpServers.actions', { name: s.label })} items={[
                      { key: 'edit', label: t('mcpServers.edit'), onSelect: () => setEditing({ server: s }) },
                      { key: 'toggle', label: s.enabled ? t('mcpServers.disable') : t('mcpServers.enable'), onSelect: () => void toggleEnabled(s) },
                      { key: 'delete', label: t('mcpServers.delete'), danger: true, onSelect: () => setPendingDelete(s) },
                    ]} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {editing && (
        <McpServerDrawer
          server={editing.server}
          canManage={canManage}
          onClose={() => setEditing(null)}
          onSaved={s => { replace(s); setEditing(null); setError(''); }}
        />
      )}
      {pendingDelete && (
        <ConfirmDialog message={t('mcpServers.confirmDelete', { name: pendingDelete.label })} confirmLabel={t('mcpServers.delete')}
          onConfirm={() => void remove(pendingDelete)} onCancel={() => setPendingDelete(null)} />
      )}
    </div>
  );
}

function McpServerDrawer({ server, canManage, onClose, onSaved }: {
  server: McpServerView | null; canManage: boolean; onClose: () => void; onSaved: (s: McpServerView) => void;
}) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<Draft>(() => toDraft(server ?? undefined));
  const [current, setCurrent] = useState<McpServerView | null>(server);
  const [dirty, setDirty] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [saving, setSaving] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [error, setError] = useState('');
  const [discoverError, setDiscoverError] = useState('');
  const creating = server === null;
  const ro = !canManage;

  const patch = (p: Partial<Draft>) => { setDraft(d => ({ ...d, ...p })); setDirty(true); };
  const idInvalid = creating && draft.id !== '' && !SLUG.test(draft.id);

  function close() { if (dirty) setConfirmClose(true); else onClose(); }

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
      onSaved(creating ? await createMcpServer({ ...body, id: draft.id }) : await updateMcpServer(server.id, body));
    } catch (err) { setError(err instanceof Error ? err.message : t('mcpServers.errors.saveFailed')); setSaving(false); }
  }

  const discovered = current?.discovered?.tools ?? [];
  const missing = Object.keys(draft.tools).filter(n => !discovered.some(d => d.name === n));
  const scopes: Scope[] = ['off', 'read', 'write'];

  return (
    <Drawer title={creating ? t('mcpServers.form.titleNew') : t('mcpServers.form.titleEdit', { name: server.label })} onClose={close}>
      <form onSubmit={save}>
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
                    {scopes.map(s => (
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
        <div style={{ display: 'flex', gap: 8 }}>
          {!ro && <button type="submit" className="btn btn-primary" disabled={saving || idInvalid}>{saving ? t('mcpServers.saving') : t('mcpServers.save')}</button>}
          <button type="button" className="btn btn-secondary" onClick={close}>{ro ? t('mcpServers.close') : t('common.cancel')}</button>
        </div>
      </form>
      {confirmClose && (
        <ConfirmDialog message={t('mcpServers.form.discardChanges')} confirmLabel={t('mcpServers.form.discard')}
          onConfirm={onClose} onCancel={() => setConfirmClose(false)} />
      )}
    </Drawer>
  );
}
