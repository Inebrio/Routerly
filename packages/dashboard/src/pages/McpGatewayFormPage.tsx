import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Plus, Trash2, ShieldAlert, Edit2, Eye } from 'lucide-react';
import {
  getMcpGateway, getMcpServers, createMcpGateway, updateMcpGateway, revokeMcpGatewaySecret,
  type McpGatewayView, type McpServerView, type McpGatewayAccess,
} from '../api';
import { useAuth } from '../AuthContext';
import { useUnsavedChanges, UnsavedChangesModal } from '../hooks/useUnsavedChanges';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { CopyBlock } from '../components/CopyBlock';
import { GatewayUrlNotice } from '../components/GatewayUrlNotice';
import { useGatewayInfo } from '../hooks/useGatewayUrl';
import { LimitUsageList } from '../components/LimitUsageList';
import { RowAction } from '../components/RowAction';
import { useRowLink } from '../hooks/useRowLink';

const SLUG = /^[a-z0-9-]{1,40}$/;
const LIST = '/dashboard/mcp';
const DAY = 86_400_000;

/** JSON snippet for a client that takes a remote MCP server with headers (Cursor, Claude Desktop through mcp-remote, generic). */
/** An empty secret (open gateway) leaves the Authorization header out. */
export function clientConfig(endpoint: string, secret: string): string {
  const server = secret ? { url: endpoint, headers: { Authorization: `Bearer ${secret}` } } : { url: endpoint };
  return JSON.stringify({ mcpServers: { routerly: server } }, null, 2);
}
export function curlExample(endpoint: string, secret: string, tool?: string): string {
  const auth = secret ? ` -H "Authorization: Bearer ${secret}"` : '';
  const head = `curl -s ${endpoint}${auth} -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream"`;
  const list = `${head} \\\n  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`;
  return tool ? `${list}\n\n${head} \\\n  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"${tool}","arguments":{"text":"ciao"}}}'` : list;
}

/**
 * Create (`/mcp/gateways/new`) or edit (`/mcp/gateways/:id`) a gateway: an endpoint with a name that offers some
 * tools of the connected servers. Who may CONFIGURE it is decided by roles (`mcpgw:manage`); who may CALL it by the
 * access mode chosen here. Twins: ConnectionFormPage (layout, read-only lock) and the router tokens tab (secrets).
 */
export function McpGatewayFormPage() {
  const { t } = useTranslation();
  const gateway = useGatewayInfo();
  const navigate = useNavigate();
  const { id } = useParams<{ id?: string }>();
  const { can } = useAuth();
  const creating = !id;
  const rowLink = useRowLink();
  const canManage = can('mcpgw:manage');
  const [current, setCurrent] = useState<McpGatewayView | null>(null);
  const [servers, setServers] = useState<McpServerView[]>([]);
  const [draft, setDraft] = useState({ id: '', label: '', enabled: true, access: 'secrets' as McpGatewayAccess, exposes: {} as Record<string, string[]>, servers: [] as string[] });
  const [pick, setPick] = useState('');
  const [removeServer, setRemoveServer] = useState<string | null>(null);
  const [confirmedOpen, setConfirmedOpen] = useState(false);
  const [askOpen, setAskOpen] = useState(false);
  const [revoke, setRevoke] = useState<{ id: string; name: string } | null>(null);
  const [loading, setLoading] = useState(!creating);
  const [loadError, setLoadError] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const { isBlocked, proceed, reset } = useUnsavedChanges(dirty);

  useEffect(() => { getMcpServers().then(setServers).catch(() => setServers([])); }, []);
  useEffect(() => {
    if (creating) return;
    setLoading(true);
    getMcpGateway(id)
      .then(g => { setCurrent(g); setDraft({ id: g.id, label: g.label, enabled: g.enabled, access: g.access, exposes: g.exposes, servers: g.servers ?? [] }); setConfirmedOpen(g.access === 'open'); setDirty(false); setLoadError(''); })
      .catch(e => setLoadError(e instanceof Error ? e.message : t('mcpGateway.errors.loadFailed')))
      .finally(() => setLoading(false));
  }, [id]);

  const patch = (p: Partial<typeof draft>) => { setDraft(d => ({ ...d, ...p })); setDirty(true); };
  const idInvalid = creating && draft.id !== '' && !SLUG.test(draft.id);
  const goBack = () => navigate(LIST);
  const leaveSaved = (to: string) => { flushSync(() => setDirty(false)); navigate(to); };

  function toggleTool(serverId: string, tool: string) {
    const cur = new Set(draft.exposes[serverId] ?? []);
    if (!cur.delete(tool)) cur.add(tool);
    const exposes = { ...draft.exposes };
    if (cur.size) exposes[serverId] = [...cur]; else delete exposes[serverId];
    patch({ exposes });
  }

  const addServer = () => { if (pick) { patch({ servers: [...draft.servers, pick] }); setPick(''); } };
  function dropServer(serverId: string) {
    const exposes = { ...draft.exposes };
    delete exposes[serverId];
    patch({ servers: draft.servers.filter(x => x !== serverId), exposes });
    setRemoveServer(null);
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true); setError('');
    const body = { label: draft.label.trim(), enabled: draft.enabled, access: draft.access, exposes: draft.exposes, servers: draft.servers, ...(draft.access === 'open' && confirmedOpen ? { confirmOpen: true } : {}) };
    try {
      if (creating) {
        const created = await createMcpGateway({ ...body, id: draft.id });
        leaveSaved(`/dashboard/mcp/gateways/${encodeURIComponent(created.id)}`);
      } else {
        const next = await updateMcpGateway(id, body);
        setCurrent(next); setDirty(false); setSaving(false);
        leaveSaved(LIST);
      }
    } catch (err) { setError(err instanceof Error ? err.message : t('mcpGateway.errors.saveFailed')); setSaving(false); }
  }

  async function doRevoke(secretId: string) {
    setRevoke(null);
    try { await revokeMcpGatewaySecret(id!, secretId); setCurrent(c => (c ? { ...c, secrets: c.secrets.filter(s => s.id !== secretId) } : c)); setError(''); }
    catch (err) { setError(err instanceof Error ? err.message : t('mcpGateway.errors.revokeFailed')); }
  }

  const back = (
    <button type="button" className="btn-icon" style={{ marginBottom: 16, display: 'inline-flex', padding: 4, width: 'fit-content' }} onClick={goBack}>
      <ArrowLeft size={16} /><span style={{ marginInlineStart: 6, fontSize: '0.8rem', fontWeight: 500 }}>{t('mcpGateway.form.back')}</span>
    </button>
  );
  if (loading || !gateway) return <div className="page-body"><div className="loading-center"><div className="spinner" /></div></div>;
  if (loadError) return <div className="page-body">{back}<div className="form-error" role="alert">{loadError}</div></div>;

  const endpoint = `${gateway.url}/mcp/gateways/${draft.id || '<id>'}`;
  const open = draft.access === 'open';
  const members = servers.filter(x => draft.servers.includes(x.id));
  const available = servers.filter(x => !draft.servers.includes(x.id));
  const exposedFirst = Object.entries(draft.exposes).flatMap(([s, tools]) => (tools[0] ? [`${s}__${tools[0]}`] : []))[0];

  return (
    <>
      <div className="page-header">
        {back}
        <h1>{creating ? t('mcpGateway.form.titleNew') : t('mcpGateway.form.titleEdit', { name: current?.label ?? id })}</h1>
        <p>{t('mcpGateway.form.subtitle')}</p>
      </div>
      <div className="page-body">
        <form onSubmit={save} autoComplete="off" style={{ maxWidth: 800 }}>
          {!canManage && <div className="form-note" role="note">{t('common.readOnlyNotice', { permission: 'mcpgw:manage' })}</div>}
          <fieldset className="form-lock" disabled={!canManage}>

            <div className="form-section">
              <h3 className="section-title">{t('mcpGateway.sections.general')}</h3>
              <div className="form-group">
                <label className="form-label" htmlFor="gw-label">{t('mcpServers.form.label')}</label>
                <input id="gw-label" className="form-input" value={draft.label} required onChange={e => patch({ label: e.target.value })} />
              </div>
              {creating && (
                <div className="form-group">
                  <label className="form-label" htmlFor="gw-id">{t('mcpServers.form.id')}</label>
                  <input id="gw-id" className="form-input" value={draft.id} required pattern="[a-z0-9\-]{1,40}" onChange={e => patch({ id: e.target.value })} />
                  <p className="form-hint" style={{ color: idInvalid ? 'var(--danger)' : undefined }}>{t('mcpGateway.form.idHint')}</p>
                </div>
              )}
              <label style={{ display: 'inline-flex', gap: 8, alignItems: 'center', fontSize: '0.85rem' }}>
                <input type="checkbox" checked={draft.enabled} onChange={e => patch({ enabled: e.target.checked })} />
                {t('mcpGateway.form.enabled')}
              </label>
            </div>

            <div className="form-section">
              <h3 className="section-title">{t('mcpGateway.sections.access')}</h3>
              <p className="section-desc">{t('mcpGateway.access.desc')}</p>
              <div className="segmented" role="radiogroup" aria-label={t('mcpGateway.sections.access')}>
                {(['secrets', 'open'] as const).map(a => (
                  <button key={a} type="button" role="radio" aria-checked={draft.access === a} className={`segmented-item${draft.access === a ? ' is-active' : ''}`}
                    onClick={() => { if (a === 'open' && !open && !confirmedOpen) setAskOpen(true); else patch({ access: a }); }}>{t(`mcpGateway.access.${a}`)}</button>
                ))}
              </div>
              {open
                ? <div className="notice-warning" role="alert" style={{ marginTop: 12 }}><ShieldAlert size={14} style={{ verticalAlign: '-2px' }} /> {t('mcpGateway.access.openWarning')}</div>
                : <p className="form-hint" style={{ marginTop: 8 }}>{t('mcpGateway.access.secretsHint')}</p>}
            </div>

            <div className="form-section">
              <h3 className="section-title">{t('mcpGateway.sections.exposure')}</h3>
              <p className="section-desc">{t('mcpGateway.form.exposureDesc')}</p>
              {servers.length === 0 && <p className="badge-note">{t('mcpGateway.form.noServers')} <Link to="/dashboard/mcp/servers/new">{t('mcpServers.add')}</Link></p>}
              {servers.length > 0 && (
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 16 }}>
                  <select className="form-input" style={{ maxWidth: 280 }} aria-label={t('mcpGateway.form.pickServer')} value={pick} disabled={!canManage || available.length === 0} onChange={e => setPick(e.target.value)}>
                    <option value="">{available.length ? t('mcpGateway.form.pickServer') : t('mcpGateway.form.allAdded')}</option>
                    {available.map(s => <option key={s.id} value={s.id}>{s.label} ({s.id})</option>)}
                  </select>
                  {canManage && <button type="button" className="btn btn-primary btn-sm" disabled={!pick} onClick={addServer}><Plus size={13} /> {t('mcpGateway.form.addServer')}</button>}
                </div>
              )}
              {servers.length > 0 && members.length === 0 && <p className="badge-note">{t('mcpGateway.form.noMembers')}</p>}
              {creating && <p className="form-hint">{t('mcpGateway.form.createNote')}</p>}
              {members.map(s => {
                const names = (s.discovered?.tools ?? []).map(x => x.name);
                const stale = (draft.exposes[s.id] ?? []).filter(n => !names.includes(n));
                return (
                  <div key={s.id} style={{ marginBottom: 16 }}>
                    <div style={{ fontWeight: 600, fontSize: '0.85rem' }}>{s.label} <code style={{ fontWeight: 400, color: 'var(--text-muted)' }}>{s.id}</code>
                      {!s.enabled && <span className="badge badge-neutral" style={{ marginInlineStart: 8 }}>{t('mcpServers.state.disabled')}</span>}
                      {canManage && <button type="button" className="btn btn-secondary btn-sm" style={{ marginInlineStart: 8 }} onClick={() => setRemoveServer(s.id)}><Trash2 size={13} /> {t('mcpGateway.form.removeServer')}</button>}</div>
                    {names.length === 0 && <p className="badge-note">{t('mcpServers.notDiscovered')}</p>}
                    {names.map(n => {
                      const on = s.tools[n]?.enabled === true;
                      return (
                        <label key={n} style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0', fontSize: '0.85rem', opacity: on ? 1 : 0.6 }}>
                          <input type="checkbox" disabled={!on} checked={(draft.exposes[s.id] ?? []).includes(n)} onChange={() => toggleTool(s.id, n)} />
                          <code>{`${s.id}__${n}`}</code>
                          <span className="badge badge-neutral">{t(`mcpServers.scope.${s.tools[n]?.scope ?? 'read'}`)}</span>
                          {!on && <span className="badge-note">{t('mcpGateway.form.toolOff')}</span>}
                        </label>
                      );
                    })}
                    {stale.map(n => <p key={n} className="badge-note"><code>{n}</code> – {t('mcpServers.form.missingUpstream')}</p>)}
                  </div>
                );
              })}
            </div>
          </fieldset>

          {error && <div className="form-error" role="alert" style={{ marginBottom: 12 }}>{error}</div>}
          <div style={{ display: 'flex', gap: 12, marginTop: 8, paddingTop: 16, borderTop: '1px solid var(--border)' }}>
            <button type="button" className="btn btn-secondary" onClick={goBack} disabled={saving}>{canManage ? t('common.cancel') : t('mcpServers.close')}</button>
            {canManage && <button type="submit" className="btn btn-primary" disabled={saving || idInvalid}>{saving ? t('mcpServers.saving') : t('mcpServers.save')}</button>}
          </div>
        </form>

        {!creating && current && (
          <>
            {/* the table takes the page width, like the other lists; the forms around it stay narrow */}
            <div className="form-section" style={{ marginTop: 32 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <h3 className="section-title" style={{ margin: 0 }}>{t('mcpGateway.sections.secrets')}</h3>
                {canManage && !open && <Link to={`/dashboard/mcp/gateways/${encodeURIComponent(current.id)}/secrets/new`} className="btn btn-primary btn-sm"><Plus size={13} /> {t('mcpGateway.secrets.add')}</Link>}
              </div>
              <p className="section-desc" style={{ marginTop: 12 }}>{open ? t('mcpGateway.secrets.openNote') : t('mcpGateway.secrets.desc')}</p>
              {current.secrets.length === 0 ? <p className="badge-note">{t('mcpGateway.secrets.empty')}</p> : (
                <div className="table-wrap" style={{ overflowX: 'auto' }}>
                  <table style={{ minWidth: 900 }}>
                    <thead><tr>
                      <th>{t('mcpGateway.secrets.name')}</th><th>{t('mcpGateway.secrets.created')}</th>
                      <th>{t('mcpGateway.secrets.expires')}</th><th>{t('mcpGateway.secrets.lastUsed')}</th><th>{t('mcpGateway.secrets.scopeColumn')}</th><th>{t('mcpGateway.secrets.limitsColumn')}</th><th></th>
                    </tr></thead>
                    <tbody>
                      {current.secrets.map(sec => {
                        const left = sec.expiresAt ? Math.ceil((new Date(sec.expiresAt).getTime() - Date.now()) / DAY) : undefined;
                        const page = `/dashboard/mcp/gateways/${encodeURIComponent(current.id)}/secrets/${encodeURIComponent(sec.id)}`;
                        const open_ = canManage ? t('mcpGateway.secrets.edit') : t('mcpServers.view');
                        return (
                          <tr key={sec.id} {...rowLink(page)}>
                            <td style={{ maxWidth: 260, overflowWrap: 'anywhere' }}>
                              <div>{sec.name}</div>
                              <code style={{ fontSize: '0.75rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{sec.snippet}…</code>
                            </td>
                            <td>{new Date(sec.createdAt).toLocaleDateString()}</td>
                            <td>{left === undefined ? <span className="badge-note">{t('mcpGateway.secrets.never')}</span>
                              : left <= 0 ? <span className="badge badge-error">{t('mcpGateway.secrets.expired')}</span>
                              : <span className={left <= 14 ? 'badge badge-warning' : ''}>{left <= 14 ? t('mcpGateway.secrets.expiresIn', { days: left }) : new Date(sec.expiresAt!).toLocaleDateString()}</span>}</td>
                            <td>{sec.lastUsedAt ? new Date(sec.lastUsedAt).toLocaleString() : <span className="badge-note">{t('mcpGateway.secrets.neverUsed')}</span>}</td>
                            <td>{sec.scope ? t('mcpGateway.secrets.scoped', { count: Object.values(sec.scope).reduce((n, l) => n + l.length, 0) }) : t('mcpGateway.secrets.wholeGateway')}</td>
                            <td style={{ fontSize: '0.82rem' }}><LimitUsageList limits={sec.limits} usage={sec.usage} empty={t('mcpGateway.secrets.noLimits')} showReset /></td>
                            <td className="cell-actions" onClick={e => e.stopPropagation()}>
                              <RowAction to={page} label={open_} name={`${open_} ${sec.name}`} icon={canManage ? <Edit2 size={14} /> : <Eye size={14} />} />
                              {canManage && <RowAction danger onClick={() => setRevoke({ id: sec.id, name: sec.name })} label={t('mcpGateway.secrets.revoke')} name={`${t('mcpGateway.secrets.revoke')} ${sec.name}`} icon={<Trash2 size={14} />} />}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            <div className="form-section" style={{ maxWidth: 800 }}>
              <h3 className="section-title">{t('mcpGateway.sections.connect')}</h3>
              <p className="section-desc">{t('mcpGateway.connect.desc')}</p>
              <div className="form-group"><span className="form-label">{t('mcpGateway.connect.endpoint')}</span><CopyBlock text={endpoint} />
                <GatewayUrlNotice loopback={gateway.loopback} style={{ marginTop: 8 }} /></div>
              <div className="form-group"><span className="form-label">{t('mcpGateway.connect.config')}</span><p className="form-hint">{t('mcpGateway.connect.configHint')}</p>
                <CopyBlock text={clientConfig(endpoint, open ? '' : t('mcpGateway.connect.placeholder'))} /></div>
              <div className="form-group"><span className="form-label">{t('mcpGateway.connect.curl')}</span>
                <CopyBlock text={curlExample(endpoint, open ? '' : t('mcpGateway.connect.placeholder'), exposedFirst)} /></div>
            </div>
          </>
        )}
      </div>
      {askOpen && (
        <ConfirmDialog danger message={t('mcpGateway.access.confirmOpen')} confirmLabel={t('mcpGateway.access.confirmOpenButton')}
          onConfirm={() => { setAskOpen(false); setConfirmedOpen(true); patch({ access: 'open' }); }} onCancel={() => setAskOpen(false)} />
      )}
      {revoke && <ConfirmDialog message={t('mcpGateway.secrets.confirmRevoke', { name: revoke.name })} confirmLabel={t('mcpGateway.secrets.revoke')} onConfirm={() => void doRevoke(revoke.id)} onCancel={() => setRevoke(null)} />}
      {removeServer && <ConfirmDialog message={t('mcpGateway.form.confirmRemove', { name: removeServer })} confirmLabel={t('mcpGateway.form.removeServer')} onConfirm={() => dropServer(removeServer)} onCancel={() => setRemoveServer(null)} />}
      {isBlocked && <UnsavedChangesModal onConfirm={proceed} onCancel={reset} />}
    </>
  );
}
