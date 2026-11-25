import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Plus, RefreshCw, PlugZap, Check } from 'lucide-react';
import {
  getMcpServer, getMcpServers, createMcpServer, updateMcpServer, discoverMcpServer, testMcpServer, getMcpCatalog, getProfiles,
  type McpServerView, type McpServerBody, type McpCatalogEntry, type Profile,
} from '../api';
import { useAuth } from '../AuthContext';
import { useUnsavedChanges, UnsavedChangesModal } from '../hooks/useUnsavedChanges';
import { LimitRowsEditor, limitsToRows, limitRowsToLimits, fmtLimit, type LimitRow } from '../components/LimitRowsEditor';
import { SearchableSelect } from '../components/SearchableSelect';

type Scope = 'off' | 'read' | 'write';
interface HeaderRow { name: string; value: string; stored: boolean; help?: string }
interface Draft {
  id: string; label: string; url: string; enabled: boolean; timeoutSec: string; maxResponseKb: string;
  headers: HeaderRow[]; limits: LimitRow[]; tools: Record<string, Scope>; toolProfiles: Record<string, string>;
  securityProfileId: string; catalogId?: string;
}

const SLUG = /^[a-z0-9-]{1,40}$/;
const LIST = '/dashboard/mcp?tab=servers';
const SCOPES: Scope[] = ['off', 'read', 'write'];
/** Values the service fixes (not configurable): shown read-only on the page and documented. */
const FIXED = ['maxArgs', 'inflight', 'session', 'redirects', 'network'] as const;

function toDraft(s?: McpServerView): Draft {
  return {
    id: s?.id ?? '', label: s?.label ?? '', url: s?.url ?? '', enabled: s?.enabled ?? true,
    timeoutSec: String((s?.timeoutMs ?? 30000) / 1000), maxResponseKb: String(Math.round((s?.maxResponseBytes ?? 1_000_000) / 1000)),
    headers: (s?.headerNames ?? []).map(name => ({ name, value: '', stored: true })),
    limits: limitsToRows(s?.limits),
    tools: Object.fromEntries(Object.entries(s?.tools ?? {}).filter(([, c]) => c.enabled).map(([n, c]) => [n, c.scope])),
    toolProfiles: Object.fromEntries(Object.entries(s?.tools ?? {}).flatMap(([n, c]) => (c.securityProfileId ? [[n, c.securityProfileId]] : []))),
    securityProfileId: s?.securityProfileId ?? '',
    ...(s?.catalogId ? { catalogId: s.catalogId } : {}),
  };
}

/** A catalog entry becomes a pre-filled draft: name, suggested id, URL, headers to fill (with how to get the value), suggested limit. */
function draftFromEntry(e: McpCatalogEntry, lang: string, taken: string[]): Draft {
  let id = e.id, n = 2;
  while (taken.includes(id)) id = `${e.id}-${n++}`;
  const help = (h: McpCatalogEntry['headers'][number]) => (lang.startsWith('it') ? h.howToGet.it : h.howToGet.en);
  return {
    ...toDraft(), id, label: e.name, url: e.url, catalogId: e.id,
    headers: e.headers.map(h => ({ name: h.name, value: '', stored: false, help: help(h) })),
    limits: limitsToRows(e.limits),
  };
}

/**
 * Dedicated page for one connected MCP server: create (`/mcp/servers/new`: pick from the catalog or start blank, then the form)
 * or edit (`/mcp/servers/:id`). Twins: ConnectionFormPage (provider picker, read-only lock) and the notification channel pages.
 * Every section is always visible; nothing here is behind an accordion.
 */
export function McpServerFormPage() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { id } = useParams<{ id?: string }>();
  const { can } = useAuth();
  const creating = !id;
  const canManage = can('mcpgw:manage');
  const [current, setCurrent] = useState<McpServerView | null>(null);
  const [draft, setDraft] = useState<Draft>(() => toDraft());
  const [loading, setLoading] = useState(!creating);
  const [loadError, setLoadError] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [testing, setTesting] = useState(false);
  const [error, setError] = useState('');
  const [discoverError, setDiscoverError] = useState('');
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [catalog, setCatalog] = useState<McpCatalogEntry[]>([]);
  const [taken, setTaken] = useState<string[]>([]);
  const [started, setStarted] = useState(!creating); // creating: false until a catalog entry or "custom" is picked
  const [profiles, setProfiles] = useState<Profile[] | null>(null);
  const { isBlocked, proceed, reset } = useUnsavedChanges(dirty);
  const canProfiles = can('profiles:read');
  const lang = i18n.language ?? 'en';

  useEffect(() => {
    getMcpCatalog().then(setCatalog).catch(() => setCatalog([]));
    if (canProfiles) getProfiles('security').then(setProfiles).catch(() => setProfiles([]));
  }, []);
  useEffect(() => {
    if (!creating) return;
    getMcpServers().then(list => setTaken(list.map(s => s.id))).catch(() => {});
  }, [creating]);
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
  const leaveSaved = (to: string) => { flushSync(() => setDirty(false)); navigate(to); };
  const entry = catalog.find(e => e.id === draft.catalogId);
  const entryText = (e: McpCatalogEntry) => (lang.startsWith('it') ? e.description.it : e.description.en);

  async function discover() {
    if (!current) return;
    setDiscovering(true); setDiscoverError('');
    try { setCurrent(await discoverMcpServer(current.id)); }
    catch (e) { setDiscoverError(e instanceof Error ? e.message : t('mcpServers.errors.discoverFailed')); }
    finally { setDiscovering(false); }
  }

  async function test() {
    if (!current) return;
    setTesting(true); setTestMsg(null);
    try { const r = await testMcpServer(current.id); setTestMsg({ ok: true, text: t('mcpServers.form.testOk', { count: r.tools.length }) }); }
    catch (e) { setTestMsg({ ok: false, text: e instanceof Error ? e.message : t('mcpServers.errors.discoverFailed') }); }
    finally { setTesting(false); }
  }

  /** Switch on the tools the catalog suggests, among those the server really offers. */
  function applySuggested() {
    if (!entry) return;
    const names = (current?.discovered?.tools ?? []).map(x => x.name);
    patch({ tools: { ...draft.tools, ...Object.fromEntries(Object.entries(entry.tools).filter(([n]) => names.includes(n))) } });
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true); setError('');
    const headers = Object.fromEntries(draft.headers.filter(h => h.name.trim() && (h.value !== '' || h.stored)).map(h => [h.name.trim(), h.value === '' && h.stored ? null : h.value]));
    const body: McpServerBody = {
      label: draft.label.trim(), url: draft.url.trim(), enabled: draft.enabled,
      timeoutMs: Math.round((parseFloat(draft.timeoutSec) || 30) * 1000), maxResponseBytes: Math.round((parseFloat(draft.maxResponseKb) || 1000) * 1000),
      headers, limits: limitRowsToLimits(draft.limits), securityProfileId: draft.securityProfileId || null,
      tools: Object.fromEntries(Object.entries(draft.tools).filter(([, s]) => s !== 'off').map(([n, s]) => [n, {
        enabled: true, scope: s as 'read' | 'write', ...(draft.toolProfiles[n] ? { securityProfileId: draft.toolProfiles[n] } : {}),
      }])),
    };
    try {
      if (creating) {
        const created = await createMcpServer({ ...body, id: draft.id, ...(draft.catalogId ? { catalogId: draft.catalogId } : {}) });
        leaveSaved(`/dashboard/mcp/servers/${encodeURIComponent(created.id)}`);
      } else {
        await updateMcpServer(id, body);
        leaveSaved(LIST);
      }
    } catch (err) { setError(err instanceof Error ? err.message : t('mcpServers.errors.saveFailed')); setSaving(false); }
  }

  const back = (
    <button type="button" className="btn-icon" style={{ marginBottom: 16, display: 'inline-flex', padding: 4, width: 'fit-content' }} onClick={goBack}>
      <ArrowLeft size={16} /><span style={{ marginInlineStart: 6, fontSize: '0.8rem', fontWeight: 500 }}>{t('mcpServers.form.back')}</span>
    </button>
  );

  if (loading) return <div className="page-body"><div className="loading-center"><div className="spinner" /></div></div>;
  if (loadError) return <div className="page-body">{back}<div className="form-error" role="alert">{loadError}</div></div>;

  // Creating, step 1: the catalog (twin: the provider picker of ConnectionFormPage).
  if (creating && !started) {
    return (
      <>
        <div className="page-header">
          {back}
          <h1>{t('mcpServers.form.titleNew')}</h1>
          <p>{t('mcpServers.catalog.subtitle')}</p>
        </div>
        <div className="page-body">
          <div className="form-section" style={{ maxWidth: 800 }}>
            <h3 className="section-title">{t('mcpServers.catalog.title')}</h3>
            <p className="section-desc">{t('mcpServers.catalog.desc')}</p>
            <div className="provider-group">
              <div className="provider-grid" role="group" aria-label={t('mcpServers.catalog.title')} style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))' }}>
                {catalog.map(e => (
                  <button key={e.id} type="button" className="provider-tile" disabled={!canManage}
                    onClick={() => { setDraft(draftFromEntry(e, lang, taken)); setStarted(true); setDirty(true); }}>
                    <div style={{ color: 'var(--text-primary)' }}>{e.name}</div>
                    <div style={{ fontWeight: 400, fontSize: '0.75rem', marginTop: 4 }}>{entryText(e)}</div>
                    <div className="badge-note" style={{ marginTop: 6 }}>{t('mcpServers.catalog.verified', { date: e.verified.at })}</div>
                  </button>
                ))}
                <button type="button" className="provider-tile" disabled={!canManage} onClick={() => setStarted(true)}>
                  <div style={{ color: 'var(--text-primary)' }}>{t('mcpServers.catalog.custom')}</div>
                  <div style={{ fontWeight: 400, fontSize: '0.75rem', marginTop: 4 }}>{t('mcpServers.catalog.customHint')}</div>
                </button>
              </div>
            </div>
            <p className="form-hint" style={{ marginTop: 16 }}>{t('mcpServers.catalog.propose')}</p>
          </div>
        </div>
      </>
    );
  }

  const discovered = current?.discovered?.tools ?? [];
  const missing = Object.keys(draft.tools).filter(n => !discovered.some(d => d.name === n));
  const profileOptions = (profiles ?? []).map(p => ({ value: p.id, label: p.label }));
  const profileLabel = (pid: string) => profiles?.find(p => p.id === pid)?.label ?? pid;
  const suggestedAvailable = entry && discovered.some(d => d.name in entry.tools);

  const profileSelect = (value: string, onChange: (v: string) => void, ariaLabel: string, placeholder: string) => (
    canProfiles && canManage
      ? <SearchableSelect options={profileOptions} value={value} onChange={onChange} clearable ariaLabel={ariaLabel} placeholder={placeholder} />
      : <span className="badge-note">{value ? profileLabel(value) : placeholder}{!canProfiles ? ` · ${t('mcpServers.security.needsProfilesRead')}` : ''}</span>
  );

  return (
    <>
      <div className="page-header">
        {back}
        <h1>{creating ? t('mcpServers.form.titleNew') : t('mcpServers.form.titleEdit', { name: current?.label ?? id })}</h1>
        {current?.catalogId && <p>{t('mcpServers.fromCatalog', { name: current.catalogId })}</p>}
      </div>
      <div className="page-body">
        <form onSubmit={save} autoComplete="off" style={{ maxWidth: 800 }}>
          {!canManage && <div className="form-note" role="note">{t('common.readOnlyNotice', { permission: 'mcpgw:manage' })}</div>}
          <fieldset className="form-lock" disabled={!canManage}>

            <div className="form-section">
              <h3 className="section-title">{t('mcpServers.sections.general')}</h3>
              {entry && <div className="notice-info">{entryText(entry)}</div>}
              <div className="form-group">
                <label className="form-label" htmlFor="mcps-label">{t('mcpServers.form.label')}</label>
                <input id="mcps-label" className="form-input" value={draft.label} required onChange={e => patch({ label: e.target.value })} />
              </div>
              {creating && (
                <div className="form-group">
                  <label className="form-label" htmlFor="mcps-id">{t('mcpServers.form.id')}</label>
                  <input id="mcps-id" className="form-input" value={draft.id} required pattern="[a-z0-9\-]{1,40}" onChange={e => patch({ id: e.target.value })} />
                  <p className="form-hint" style={{ color: idInvalid ? 'var(--danger)' : undefined }}>{t('mcpServers.form.idHint')}</p>
                </div>
              )}
              <div className="form-group">
                <label className="form-label" htmlFor="mcps-url">{t('mcpServers.form.url')}</label>
                <input id="mcps-url" className="form-input" type="url" value={draft.url} required placeholder="https://mcp.example.com/mcp" onChange={e => patch({ url: e.target.value })} />
                <p className="form-hint">{t('mcpServers.form.urlHint')}</p>
              </div>
              <label style={{ display: 'inline-flex', gap: 8, alignItems: 'center', fontSize: '0.85rem' }}>
                <input type="checkbox" checked={draft.enabled} onChange={e => patch({ enabled: e.target.checked })} />
                {t('mcpServers.form.enabled')}
              </label>
            </div>

            <div className="form-section">
              <h3 className="section-title">{t('mcpServers.sections.headers')}</h3>
              <p className="section-desc">{t('mcpServers.form.headersHint')}</p>
              {draft.headers.map((h, i) => (
                <div key={i} className="form-group">
                  <div className="form-row" style={{ gridTemplateColumns: '1fr 1fr auto' }}>
                    <input className="form-input" aria-label={t('mcpServers.form.headerName')} value={h.name} disabled={!canManage || h.stored || h.help !== undefined} placeholder="Authorization"
                      onChange={e => patch({ headers: draft.headers.map((x, j) => j === i ? { ...x, name: e.target.value } : x) })} />
                    <input className="form-input" type="password" autoComplete="off" aria-label={t('mcpServers.form.headerValue')} value={h.value}
                      placeholder={h.stored ? t('mcpServers.form.headerStored') : ''}
                      onChange={e => patch({ headers: draft.headers.map((x, j) => j === i ? { ...x, value: e.target.value } : x) })} />
                    <button type="button" className="btn btn-secondary btn-sm" onClick={() => patch({ headers: draft.headers.filter((_, j) => j !== i) })}>{t('common.remove')}</button>
                  </div>
                  {h.help && <p className="form-hint">{h.help}</p>}
                </div>
              ))}
              {draft.headers.length === 0 && <p className="badge-note" style={{ marginBottom: 8 }}>{t('mcpServers.form.noHeaders')}</p>}
              <button type="button" className="btn btn-secondary btn-sm" onClick={() => patch({ headers: [...draft.headers, { name: '', value: '', stored: false }] })}><Plus size={13} /> {t('mcpServers.form.addHeader')}</button>
            </div>

            <div className="form-section">
              <h3 className="section-title">{t('mcpServers.sections.limits')}</h3>
              <p className="section-desc">{t('mcpServers.limitsDesc')}</p>
              <div className="form-group">
                <span className="form-label">{t('mcpServers.form.limits')}</span>
                {!canManage ? <p>{draft.limits.length ? limitRowsToLimits(draft.limits).map(l => fmtLimit(t, l)).join(', ') : t('mcpServers.noLimit')}</p>
                  : <LimitRowsEditor rows={draft.limits} metrics={['calls']} onChange={limits => patch({ limits })} />}
              </div>
              <div className="form-row">
                <div className="form-group">
                  <label className="form-label" htmlFor="mcps-timeout">{t('mcpServers.form.timeout')}</label>
                  <input id="mcps-timeout" className="form-input" type="number" min="1" max="300" value={draft.timeoutSec} onChange={e => patch({ timeoutSec: e.target.value })} />
                  <p className="form-hint">{t('mcpServers.form.timeoutHint')}</p>
                </div>
                <div className="form-group">
                  <label className="form-label" htmlFor="mcps-maxresp">{t('mcpServers.form.maxResponse')}</label>
                  <input id="mcps-maxresp" className="form-input" type="number" min="1" max="50000" value={draft.maxResponseKb} onChange={e => patch({ maxResponseKb: e.target.value })} />
                  <p className="form-hint">{t('mcpServers.form.maxResponseHint')}</p>
                </div>
              </div>
            </div>

            <div className="form-section">
              <h3 className="section-title">{t('mcpServers.sections.fixed')}</h3>
              <p className="section-desc">{t('mcpServers.fixed.desc')}</p>
              <dl style={{ margin: 0, display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '6px 16px', fontSize: '0.85rem' }}>
                {FIXED.map(k => (<div key={k} style={{ display: 'contents' }}><dt style={{ color: 'var(--text-secondary)' }}>{t(`mcpServers.fixed.${k}.name`)}</dt><dd style={{ margin: 0 }}>{t(`mcpServers.fixed.${k}.value`)}</dd></div>))}
              </dl>
            </div>

            <div className="form-section">
              <h3 className="section-title">{t('mcpServers.sections.security')}</h3>
              <p className="section-desc">{t('mcpServers.security.desc')}</p>
              <div className="form-group">
                <label className="form-label">{t('mcpServers.security.profile')}</label>
                {profileSelect(draft.securityProfileId, v => patch({ securityProfileId: v }), t('mcpServers.security.profile'), t('mcpServers.security.none'))}
                {draft.securityProfileId && profiles && !profiles.some(p => p.id === draft.securityProfileId) && <p className="form-error">{t('mcpServers.security.missing')}</p>}
              </div>
              <div className="notice-info">{t('mcpServers.security.notApplicable')}</div>
            </div>

            {!creating && (
              <div className="form-section">
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <h3 className="section-title" style={{ margin: 0 }}>{t('mcpServers.sections.tools')}</h3>
                  {canManage && (
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <button type="button" className="btn btn-secondary btn-sm" disabled={testing} onClick={() => void test()}>
                        <PlugZap size={13} /> {testing ? t('mcpServers.form.testing') : t('mcpServers.form.test')}
                      </button>
                      <button type="button" className="btn btn-secondary btn-sm" disabled={discovering} onClick={() => void discover()}>
                        <RefreshCw size={13} /> {discovering ? t('mcpServers.form.discovering') : t('mcpServers.form.discover')}
                      </button>
                    </div>
                  )}
                </div>
                <p className="section-desc" style={{ marginTop: 12 }}>{t('mcpServers.form.toolsHint')}</p>
                {testMsg && <div className={testMsg.ok ? 'notice-info' : 'form-error'} role="status">{testMsg.text}</div>}
                {discoverError && <div className="form-error" role="alert">{discoverError}</div>}
                {suggestedAvailable && canManage && (
                  <button type="button" className="btn btn-secondary btn-sm" style={{ marginBottom: 12 }} onClick={applySuggested}><Check size={13} /> {t('mcpServers.catalog.applySuggested')}</button>
                )}
                {!current?.discovered && !discoverError && <p className="badge-note">{t('mcpServers.notDiscovered')}</p>}
                {current?.discovered && discovered.length === 0 && <p className="badge-note">{t('mcpServers.form.noTools')}</p>}
                {discovered.map(tool => {
                  const value = draft.tools[tool.name] ?? 'off';
                  return (
                    <div key={tool.name} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '8px 0', borderBottom: '1px solid var(--border)', flexWrap: 'wrap' }}>
                      <div style={{ minWidth: 0, flex: '1 1 240px', overflowWrap: 'anywhere' }}>
                        <code>{tool.name}</code>
                        {tool.description && <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{tool.description.slice(0, 140)}</div>}
                      </div>
                      {value !== 'off' && (
                        <div style={{ width: 220 }}>
                          {profileSelect(draft.toolProfiles[tool.name] ?? '', v => patch({ toolProfiles: { ...draft.toolProfiles, [tool.name]: v } }),
                            t('mcpServers.security.toolProfile', { name: tool.name }), t('mcpServers.security.inherit'))}
                        </div>
                      )}
                      <div className="segmented" role="radiogroup" aria-label={t('mcpServers.form.toolAccess', { name: tool.name })}>
                        {SCOPES.map(s => (
                          <button key={s} type="button" role="radio" aria-checked={value === s}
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
          </fieldset>

          {error && <div className="form-error" role="alert" style={{ marginBottom: 12 }}>{error}</div>}
          <div style={{ display: 'flex', gap: 12, marginTop: 8, paddingTop: 16, borderTop: '1px solid var(--border)' }}>
            <button type="button" className="btn btn-secondary" onClick={goBack} disabled={saving}>{canManage ? t('common.cancel') : t('mcpServers.close')}</button>
            {canManage && <button type="submit" className="btn btn-primary" disabled={saving || idInvalid}>{saving ? t('mcpServers.saving') : t('mcpServers.save')}</button>}
          </div>
        </form>
      </div>
      {isBlocked && <UnsavedChangesModal onConfirm={proceed} onCancel={reset} />}
    </>
  );
}
