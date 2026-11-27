import { useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, RefreshCw, PlugZap, Check, AlertTriangle, Plus } from 'lucide-react';
import {
  getMcpServer, getMcpServers, createMcpServer, updateMcpServer, discoverMcpServer, testMcpServer, getMcpCatalog,
  type McpServerView, type McpServerBody, type McpCatalogEntry, type McpTransport, type ApiError,
} from '../api';
import { useAuth } from '../AuthContext';
import { useUnsavedChanges, UnsavedChangesModal } from '../hooks/useUnsavedChanges';
import { HeaderRowsEditor, type HeaderRow } from '../components/HeaderRowsEditor';
import { AdvancedSettings } from '../components/AdvancedSettings';
import { McpOAuthSection, oauthDraft, oauthBody, type OAuthDraft } from '../components/McpOAuthSection';
import { McpOAuthReturnNotice } from '../components/McpOAuthReturnNotice';
import { useFieldErrors } from '../hooks/useFieldErrors';

type Scope = 'off' | 'read' | 'write';
interface Draft {
  id: string; label: string; url: string; enabled: boolean; timeoutSec: string; maxResponseKb: string;
  headers: HeaderRow[]; tools: Record<string, Scope>; catalogId?: string; oauth: OAuthDraft;
  /** Local server: `args` exactly as stored, one field each (spaces, empty strings and line breaks kept). */
  transport: McpTransport; command: string; args: string[]; env: HeaderRow[];
}

const SLUG = /^[a-z0-9-]{1,40}$/;
const LIST = '/dashboard/mcp/servers';
const SCOPES: Scope[] = ['off', 'read', 'write'];
/** Catalog tiles here carry a description: stacked, not on one line as the icon + name provider tiles. */
const TILE = { flexDirection: 'column', alignItems: 'flex-start', justifyContent: 'flex-start', gap: 0 } as const;
function toDraft(s?: McpServerView): Draft {
  return {
    id: s?.id ?? '', label: s?.label ?? '', url: s?.url ?? '', enabled: s?.enabled ?? true,
    timeoutSec: String((s?.timeoutMs ?? 30000) / 1000), maxResponseKb: String(Math.round((s?.maxResponseBytes ?? 1_000_000) / 1000)),
    headers: (s?.headerNames ?? []).map(name => ({ name, value: '', stored: true })),
    tools: Object.fromEntries(Object.entries(s?.tools ?? {}).filter(([, c]) => c.enabled).map(([n, c]) => [n, c.scope])),
    ...(s?.catalogId ? { catalogId: s.catalogId } : {}),
    transport: s?.transport ?? 'http', command: s?.stdio?.command ?? '', args: [...(s?.stdio?.args ?? [])],
    env: (s?.stdio?.envNames ?? []).map(name => ({ name, value: '', stored: true })),
    oauth: oauthDraft(s),
  };
}

/** Named rows with a value, or a stored one to keep (sent as null). */
const secrets = (rows: HeaderRow[]) => Object.fromEntries(rows.filter(h => h.name.trim() && (h.value !== '' || h.stored)).map(h => [h.name.trim(), h.value === '' && h.stored ? null : h.value]));
/** An environment variable may be empty: a named new row is sent even without a value. */
const envBody = (rows: HeaderRow[]) => Object.fromEntries(rows.filter(h => h.name.trim()).map(h => [h.name.trim(), h.value === '' && h.stored ? null : h.value]));
/** Arguments go back untouched: the service runs them as given. */
const stdioBody = (d: Draft) => ({ command: d.command.trim(), args: d.args, env: envBody(d.env) });
/** Field errors whose message the dashboard translates; the others keep the service text. */
const FIELD_MESSAGES: [RegExp, string][] = [[/^stdio\.env\./, 'mcpServers.errors.envName'], [/^headers\.[^.]+$/, 'mcpServers.errors.headerName']];

/** A catalog entry becomes a pre-filled draft: name, suggested id, URL, headers to fill (with how to get the value). */
function draftFromEntry(e: McpCatalogEntry, lang: string, taken: string[]): Draft {
  let id = e.id, n = 2;
  while (taken.includes(id)) id = `${e.id}-${n++}`;
  const help = (h: McpCatalogEntry['headers'][number]) => (lang.startsWith('it') ? h.howToGet.it : h.howToGet.en);
  return {
    ...toDraft(), id, label: e.name, url: e.url, catalogId: e.id,
    oauth: { ...oauthDraft(), on: e.auth === 'oauth' },
    headers: e.headers.map(h => ({ name: h.name, value: '', stored: false, help: help(h) })),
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
  /** The last save dropped the authorization (address or client changed). */
  const [authDropped, setAuthDropped] = useState(false);
  const [catalog, setCatalog] = useState<McpCatalogEntry[]>([]);
  const [taken, setTaken] = useState<string[]>([]);
  const [started, setStarted] = useState(!creating); // creating: false until a catalog entry or "custom" is picked
  const { isBlocked, proceed, reset } = useUnsavedChanges(dirty);
  const fields = useFieldErrors();
  const lang = i18n.language ?? 'en';

  useEffect(() => {
    getMcpCatalog().then(setCatalog).catch(() => setCatalog([]));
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

  /** Known refusals are translated; anything else carries the API message (and the process output). */
  const errorText = (e: unknown, fallback: string) => {
    if ((e as ApiError)?.code === 'mcp_stdio_unsupported_platform') return t('mcpServers.errors.mcp_stdio_unsupported_platform');
    if ((e as ApiError)?.code === 'mcp_server_oauth_required') return t('mcpServers.oauth.errors.required');
    return e instanceof Error ? e.message : fallback;
  };

  /** After a disconnect the stored server changed, the form did not. */
  const reload = () => { if (id) getMcpServer(id).then(setCurrent).catch(() => {}); };

  async function discover() {
    if (!current) return;
    setDiscovering(true); setDiscoverError('');
    try { setCurrent(await discoverMcpServer(current.id)); }
    catch (e) { setDiscoverError(errorText(e, t('mcpServers.errors.discoverFailed'))); reload(); }
    finally { setDiscovering(false); }
  }

  async function test() {
    if (!current) return;
    setTesting(true); setTestMsg(null);
    try { const r = await testMcpServer(current.id); setTestMsg({ ok: true, text: t('mcpServers.form.testOk', { count: r.tools.length }) }); }
    catch (e) { setTestMsg({ ok: false, text: errorText(e, t('mcpServers.errors.discoverFailed')) }); reload(); }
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
    setSaving(true); setError(''); setAuthDropped(false); fields.reset();
    const body: McpServerBody = {
      label: draft.label.trim(), enabled: draft.enabled,
      ...(draft.transport === 'stdio' ? { stdio: stdioBody(draft) } : { url: draft.url.trim(), headers: secrets(draft.headers) }),
      timeoutMs: Math.round((parseFloat(draft.timeoutSec) || 30) * 1000), maxResponseBytes: Math.round((parseFloat(draft.maxResponseKb) || 1000) * 1000),
      // OAuth is for HTTP servers; off on a server that never had it is not a change.
      ...(draft.transport === 'http' && (draft.oauth.on || current?.auth) ? { auth: oauthBody(draft.oauth) } : {}),
      tools: Object.fromEntries(Object.entries(draft.tools).filter(([, s]) => s !== 'off').map(([n, s]) => [n, { enabled: true, scope: s as 'read' | 'write' }])),
    };
    try {
      if (creating) {
        const created = await createMcpServer({ ...body, id: draft.id, transport: draft.transport, ...(draft.catalogId ? { catalogId: draft.catalogId } : {}) });
        // The `:id` route reuses this page: release the button before moving there.
        setSaving(false);
        leaveSaved(`/dashboard/mcp/servers/${encodeURIComponent(created.id)}`);
      } else {
        const saved = await updateMcpServer(id, body);
        // Still to authorize: the next step is on this page.
        if (saved?.auth && saved.oauth?.status !== 'connected') {
          setAuthDropped(current?.oauth?.status === 'connected');
          setCurrent(saved); setDraft(toDraft(saved)); setDirty(false); setSaving(false);
        }
        else leaveSaved(LIST);
      }
    } catch (err) {
      // Each rejected field is shown under its control; the summary only points there.
      const paths = fields.fromError(err);
      setError(paths.length ? t('settings.general.errors.checkFields') : errorText(err, t('mcpServers.errors.saveFailed')));
      setSaving(false);
    }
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
                  <button key={e.id} type="button" className="provider-tile" style={TILE} disabled={!canManage}
                    onClick={() => { setDraft(draftFromEntry(e, lang, taken)); setStarted(true); setDirty(true); }}>
                    <div style={{ color: 'var(--text-primary)' }}>{e.name}</div>
                    <div style={{ fontWeight: 400, fontSize: '0.75rem', marginTop: 4 }}>{entryText(e)}</div>
                    {e.auth === 'oauth' && <div style={{ marginTop: 6 }}><span className="badge badge-neutral">OAuth</span></div>}
                    <div className="badge-note" style={{ marginTop: 6 }}>{t('mcpServers.catalog.verified', { date: e.verified.at })}</div>
                  </button>
                ))}
                <button type="button" className="provider-tile" style={TILE} disabled={!canManage} onClick={() => setStarted(true)}>
                  <div style={{ color: 'var(--text-primary)' }}>{t('mcpServers.catalog.custom')}</div>
                  <div style={{ fontWeight: 400, fontSize: '0.75rem', marginTop: 4 }}>{t('mcpServers.catalog.customHint')}</div>
                </button>
                <button type="button" className="provider-tile" style={TILE} disabled={!canManage} onClick={() => { patch({ transport: 'stdio' }); setStarted(true); }}>
                  <div style={{ color: 'var(--text-primary)' }}>{t('mcpServers.catalog.stdio')}</div>
                  <div style={{ fontWeight: 400, fontSize: '0.75rem', marginTop: 4 }}>{t('mcpServers.catalog.stdioHint')}</div>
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
  const suggestedAvailable = entry && discovered.some(d => d.name in entry.tools);

  const local = draft.transport === 'stdio';
  const saved = current?.stdio;
  const commandChanged = !!saved && JSON.stringify([saved.command, saved.args]) !== JSON.stringify([draft.command.trim(), draft.args]);
  /** Service message under a field, translated when the dashboard knows it. */
  const fieldMsg = (path: string) => {
    const known = FIELD_MESSAGES.find(([re]) => re.test(path));
    return known ? t(known[1]) : fields.errors[path];
  };
  const fieldError = (path: string) => fields.errors[path] ? <div id={`err-${path}`} className="form-error" style={{ marginTop: 4 }}>{fieldMsg(path)}</div> : null;
  /** Errors of the rows of an editor, keyed by row name. */
  const rowErrors = (prefix: string) => Object.fromEntries(Object.keys(fields.errors).filter(p => p.startsWith(prefix)).map(p => [p.slice(prefix.length), fieldMsg(p)!]));
  const setArg = (i: number, v: string) => patch({ args: draft.args.map((a, j) => (j === i ? v : a)) });

  return (
    <>
      <div className="page-header">
        {back}
        <h1>{creating ? t('mcpServers.form.titleNew') : t('mcpServers.form.titleEdit', { name: current?.label ?? id })}</h1>
        {current?.catalogId && <p>{t('mcpServers.fromCatalog', { name: current.catalogId })}</p>}
      </div>
      <div className="page-body">
        <McpOAuthReturnNotice />
        <form onSubmit={save} autoComplete="off" style={{ maxWidth: 800 }}>
          {!canManage && <div className="form-note" role="note">{t('common.readOnlyNotice', { permission: 'mcpgw:manage' })}</div>}
          <fieldset className="form-lock" disabled={!canManage}>

            <div className="form-section">
              <h3 className="section-title">{t('mcpServers.sections.general')}</h3>
              {entry && <div className="notice-info">{entryText(entry)}</div>}
              <div className="form-group">
                <label className="form-label" htmlFor="mcps-label">{t('mcpServers.form.label')}</label>
                <input id="mcps-label" className="form-input" value={draft.label} required onChange={e => { fields.clear('label'); patch({ label: e.target.value }); }} {...fields.invalid('label')} />
                {fieldError('label')}
              </div>
              {creating && (
                <div className="form-group">
                  <label className="form-label" htmlFor="mcps-id">{t('mcpServers.form.id')}</label>
                  <input id="mcps-id" className="form-input" value={draft.id} required pattern="[a-z0-9\-]{1,40}" onChange={e => patch({ id: e.target.value })} />
                  <p className="form-hint" style={{ color: idInvalid ? 'var(--danger)' : undefined }}>{t('mcpServers.form.idHint')}</p>
                </div>
              )}
              {!local && (
                <div className="form-group">
                  <label className="form-label" htmlFor="mcps-url">{t('mcpServers.form.url')}</label>
                  <input id="mcps-url" className="form-input" type="url" value={draft.url} required placeholder="https://mcp.example.com/mcp" onChange={e => { fields.clear('url'); patch({ url: e.target.value }); }} {...fields.invalid('url')} />
                  {fieldError('url')}
                  <p className="form-hint">{t('mcpServers.form.urlHint')}</p>
                </div>
              )}
              {local && (
                <>
                  <div className="notice-warning" role="note" style={{ marginBottom: 14 }}><AlertTriangle size={15} style={{ flexShrink: 0 }} /><span>{t('mcpServers.security.stdioRisk')}</span></div>
                  <div className="form-group">
                    <label className="form-label" htmlFor="mcps-command">{t('mcpServers.form.command')}</label>
                    <input id="mcps-command" className="form-input" dir="ltr" value={draft.command} required placeholder="npx" onChange={e => { fields.clear('stdio.command'); patch({ command: e.target.value }); }} {...fields.invalid('stdio.command')} />
                    {fieldError('stdio.command')}
                    <p className="form-hint">{t('mcpServers.form.commandHint')}</p>
                  </div>
                  <div className="form-group">
                    {/* One field per argument, as HeaderRowsEditor rows: a line break inside an argument is part of it. */}
                    <div className="form-label" id="mcps-args">{t('mcpServers.form.args')}</div>
                    <div role="group" aria-labelledby="mcps-args">
                      {draft.args.map((a, i) => (
                        <div key={i} style={{ marginBottom: 6 }}>
                          <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
                            <textarea className="form-input" dir="ltr" rows={Math.min(6, a.split('\n').length)} value={a} aria-label={t('mcpServers.form.argN', { n: i + 1 })}
                              style={{ flex: 1, fontFamily: 'var(--font-mono)', fontSize: '0.8rem', resize: 'vertical' }}
                              onChange={e => { fields.clear(`stdio.args[${i}]`); setArg(i, e.target.value); }} {...fields.invalid(`stdio.args[${i}]`)} />
                            {canManage && <button type="button" className="btn btn-secondary btn-sm" onClick={() => patch({ args: draft.args.filter((_, j) => j !== i) })}>{t('common.remove')}</button>}
                          </div>
                          {fieldError(`stdio.args[${i}]`)}
                        </div>
                      ))}
                      {draft.args.length === 0 && <p className="badge-note" style={{ marginBottom: 8 }}>{t('mcpServers.form.noArgs')}</p>}
                      {canManage && <button type="button" className="btn btn-secondary btn-sm" onClick={() => patch({ args: [...draft.args, ''] })}><Plus size={13} /> {t('mcpServers.form.addArg')}</button>}
                    </div>
                    <p className="form-hint">{t('mcpServers.form.argsHint')}</p>
                    {fieldError('stdio.args')}
                  </div>
                  {commandChanged && <p className="form-hint" style={{ marginBottom: 14 }}>{t('mcpServers.form.commandChanged')}</p>}
                </>
              )}
              <label style={{ display: 'inline-flex', gap: 8, alignItems: 'center', fontSize: '0.85rem' }}>
                <input type="checkbox" checked={draft.enabled} onChange={e => patch({ enabled: e.target.checked })} />
                {t('mcpServers.form.enabled')}
              </label>
              <AdvancedSettings>
                <div className="form-row">
                  <div className="form-group">
                    <label className="form-label" htmlFor="mcps-timeout">{t('mcpServers.form.timeout')}</label>
                    <input id="mcps-timeout" className="form-input" type="number" min="1" max="300" value={draft.timeoutSec} onChange={e => { fields.clear('timeoutMs'); patch({ timeoutSec: e.target.value }); }} {...fields.invalid('timeoutMs')} />
                    {fieldError('timeoutMs')}
                    <p className="form-hint">{t('mcpServers.form.timeoutHint')}</p>
                  </div>
                  <div className="form-group">
                    <label className="form-label" htmlFor="mcps-maxresp">{t('mcpServers.form.maxResponse')}</label>
                    <input id="mcps-maxresp" className="form-input" type="number" min="1" max="50000" value={draft.maxResponseKb} onChange={e => { fields.clear('maxResponseBytes'); patch({ maxResponseKb: e.target.value }); }} {...fields.invalid('maxResponseBytes')} />
                    {fieldError('maxResponseBytes')}
                    <p className="form-hint">{t('mcpServers.form.maxResponseHint')}</p>
                  </div>
                </div>
              </AdvancedSettings>
            </div>

            <div className="form-section">
              <h3 className="section-title">{t(local ? 'mcpServers.sections.env' : 'mcpServers.sections.headers')}</h3>
              <p className="section-desc">{t(local ? 'mcpServers.form.envHint' : 'mcpServers.form.headersHint')}</p>
              {local ? (
                <HeaderRowsEditor rows={draft.env} readOnly={!canManage} empty={t('mcpServers.form.noEnv')} errors={rowErrors('stdio.env.')} onChange={env => { fields.clear('stdio.env'); patch({ env }); }}
                  nameLabel={t('mcpServers.form.envName')} valueLabel={t('mcpServers.form.envValue')} namePlaceholder="API_TOKEN" addLabel={t('mcpServers.form.addEnv')} />
              ) : (
                <HeaderRowsEditor rows={draft.headers} readOnly={!canManage} empty={t('mcpServers.form.noHeaders')} errors={rowErrors('headers.')} onChange={headers => { fields.clear('headers'); patch({ headers }); }} />
              )}
            </div>

            {!local && (
              <McpOAuthSection server={current} draft={draft.oauth} onChange={oauth => patch({ oauth })} canManage={canManage} dirty={dirty} onDisconnected={reload}
                fields={fields} dropped={authDropped} />
            )}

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
