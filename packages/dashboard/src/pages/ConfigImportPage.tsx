import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Link } from 'react-router-dom';
import { ArrowLeft, ShieldOff } from 'lucide-react';
import {
  CONFIG_EXPORT_FORMAT, CONFIG_EXPORT_SECTIONS, CONFIG_EXPORT_VERSION, CONFIG_IMPORT_MAX_BYTES, CONFIG_SECTION_PERMISSION,
  type ConfigExportDocument, type ConfigExportSection, type ConfigImportItem, type ConfigImportPreview,
  type ConfigImportPreviewRequest, type ConfigImportResult,
} from '@routerly/shared';
import { getModels, getProfiles, getRouters, importConfig, previewConfigImport, type ApiError, type Model, type Profile, type Router } from '../api';
import { useAuth } from '../AuthContext';
import { RowGrid } from '../components/RowGrid';
import { SegmentedChoice } from '../components/SegmentedChoice';
import { Toggle } from '../components/Toggle';
import { FormField } from '../components/FormField';
import { describeChanges, fieldLabel, type ChangeContext } from '../utils/configChanges';
import { transferError } from './ConfigTransferTab';

type Lookups = Pick<ChangeContext, 'models' | 'profiles' | 'routers'>;
type Choice = 'keep' | 'replace';
type Ref = { section: ConfigExportSection; id: string };

const BADGE = { create: 'badge-success', update: 'badge-warning', unchanged: 'badge-neutral', conflict: 'badge-error' } as const;
const keyOf = (r: Ref) => `${r.section}:${r.id}`;
type Entry = { id?: string; name?: string; label?: string; upstreamModelId?: string; connectionId?: string };
/** The file is whatever the user picked: only a list of objects has elements to name. */
const fileEntries = (doc: ConfigExportDocument, s: ConfigExportSection): Entry[] => {
  const list: unknown = doc[s];
  return Array.isArray(list) ? list.filter((e): e is Entry => !!e && typeof e === 'object') : [];
};
/** What the user calls an element of the file; a model has no name of its own. */
const fileName = (doc: ConfigExportDocument, r: Ref) => { const e = fileEntries(doc, r.section).find(x => x.id === r.id); return e?.name ?? e?.label ?? e?.upstreamModelId; };

/** `cost.inputPerMillion`, `routerIds[0]` -> the field names of the product. */
function useFieldPath() {
  const { t } = useTranslation();
  return (path: string) => path.replace(/\[\d+\]/g, '').split('.').map(p => fieldLabel(t, 'router', p)).join(' › ');
}

/** Names of the instance and of the file, so ids read as words. A list the role cannot read stays undefined. */
function useLookups(doc: ConfigExportDocument | null): Lookups {
  const { can } = useAuth();
  const [lists, setLists] = useState<Lookups>({});
  useEffect(() => {
    if (!doc) return;
    // A slower answer for the previous file must not name the elements of this one.
    let live = true;
    // Only what the role may read: no request that would be refused.
    const read = <T,>(s: ConfigExportSection, get: () => Promise<T>) => can(CONFIG_SECTION_PERMISSION[s]) ? Promise.resolve(get()).catch(() => undefined) : undefined;
    void Promise.all([read<Model[]>('models', getModels), read<Profile[]>('profiles', getProfiles), read<Router[]>('routers', getRouters)]).then(([models, profiles, routers]) => {
      // The file's own elements are not on the instance yet: they are named from the file.
      const merge = <T extends { id: string }>(list: T[] | undefined, s: ConfigExportSection) => list && [
        ...list,
        ...fileEntries(doc, s).filter(e => e.id && !list.some(x => x.id === e.id)).map(e => ({ ...e, name: e.name ?? e.label ?? e.upstreamModelId ?? e.id }) as unknown as T),
      ];
      if (live) setLists({ models: merge(models, 'models'), profiles: merge(profiles, 'profiles'), routers: merge(routers, 'routers') });
    });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `can` follows the signed-in user, who does not change with a file
  }, [doc]);
  return lists;
}

/** What one element's import means: changed fields, tokens, notes, or why it cannot be imported. */
function detailLines(
  item: ConfigImportItem, preview: ConfigImportPreview, doc: ConfigExportDocument, lookups: Lookups,
  t: TFunction, lang: string, fieldPath: (path: string) => string,
): string[] {
  const k = 'settings.transfer';
  const lines: string[] = [];
  const refName = (r: Ref) => {
    const known = r.section === 'routers' ? lookups.routers?.find(x => x.id === r.id)?.name : undefined;
    return `${fileName(doc, r) ?? known ?? r.id} (${t(`${k}.sections.${r.section}`)})`;
  };

  if (item.action === 'conflict' && item.code) {
    const detail = item.detail ?? [];
    const fields = [...new Set(detail.map(d => fieldPath(d.path)))].join(', ');
    const refs = detail.flatMap(d => d.ref ? [d.ref] : []);
    const named = (list: Ref[]) => [...new Set(list.map(refName))].join(', ');
    if (item.code === 'reference_missing') {
      // In the file but in conflict itself, as opposed to absent: the way to fix it differs.
      const blocked = (r: Ref) => preview.items.some(i => i.action === 'conflict' && keyOf(i) === keyOf(r));
      const gone = refs.filter(r => !blocked(r));
      const stuck = refs.filter(blocked);
      if (gone.length > 0) lines.push(t(`${k}.conflict.reference_missing`, { items: named(gone) }));
      if (stuck.length > 0) lines.push(t(`${k}.conflict.reference_blocked`, { items: named(stuck) }));
    } else {
      lines.push(t(`${k}.conflict.${item.code}`, { fields, items: named(refs) }));
    }
  }

  const changes = item.changes ?? [];
  const context: ChangeContext = { t, lang, scope: item.section === 'profiles' ? 'profile' : 'router', ...lookups };
  for (const row of describeChanges(changes.filter(c => !c.redacted), context)) lines.push(`${row.field}: ${row.before} → ${row.after}`);
  for (const c of changes.filter(c => c.redacted)) {
    lines.push(c.field === 'credentials' ? t(`${k}.detail.credentials`) : `${fieldPath(c.field)}: ${t('audit.value.notRecorded')}`);
  }
  if (item.tokens?.add) lines.push(t(`${k}.detail.tokensAdd`, { count: item.tokens.add }));
  if (item.tokens?.skipped.length) lines.push(t(`${k}.detail.tokensSkipped`, { count: item.tokens.skipped.length }));
  for (const n of item.notes ?? []) {
    if (n.note === 'credentials_required') lines.push(t(`${k}.detail.credentialsRequired`));
    if (n.note === 'not_importable') lines.push(t(`${k}.detail.notImportable`, { fields: (n.fields ?? []).map(fieldPath).join(', ') }));
  }
  return lines;
}

/** The name, never a generated id when there is one. Two connections can serve the same model: the connection tells them apart. */
const elementCell = (doc: ConfigExportDocument, r: Ref, name: string | undefined) => {
  const entry = fileEntries(doc, r.section).find(x => x.id === r.id);
  const connection = r.section === 'models' && entry?.connectionId ? fileName(doc, { section: 'connections', id: entry.connectionId }) : undefined;
  return <div><strong>{name ?? r.id}</strong>{connection && <div className="badge-note">{connection}</div>}</div>;
};

/** One list of the outcome: element, section, what happened. */
function ResultList({ title, doc, rows }: { title: string; doc: ConfigExportDocument; rows: { section: ConfigExportSection; id: string; name?: string | undefined; outcome: React.ReactNode }[] }) {
  const { t } = useTranslation();
  if (rows.length === 0) return null;
  const k = 'settings.transfer.columns';
  return (
    <div>
      <h3 className="section-title">{title}</h3>
      <RowGrid
        columns={[
          { label: t(`${k}.item`), width: 'minmax(0, 1.2fr)' },
          { label: t(`${k}.section`), width: 'minmax(0, 0.8fr)' },
          { label: t(`${k}.action`), width: 'minmax(0, 2fr)' },
        ]}
        rows={rows.map(r => ({ key: keyOf(r), cells: [elementCell(doc, r, r.name), t(`settings.transfer.sections.${r.section}`), r.outcome] }))}
        emptyTitle={title}
      />
    </div>
  );
}

function Result({ result, doc }: { result: ConfigImportResult; doc: ConfigExportDocument }) {
  const { t } = useTranslation();
  const fieldPath = useFieldPath();
  const k = 'settings.transfer.result';
  // The undo lists carry ids only: the names are in the file.
  const nameOf = (r: Ref) => fileName(doc, r);
  const failed = result.failed;
  const error = failed?.error as { message?: string } | string | undefined;
  return (
    <>
      {failed ? (
        <div className="form-error" role="alert" style={{ margin: 0 }}>
          <strong>{t(`${k}.${result.outcome}`)}</strong>
          <div>{t(`${k}.failedAt`, { name: failed.name ?? failed.id, step: failed.step, status: failed.status })}</div>
          <span className="notice-detail">{typeof error === 'string' ? error : error?.message ?? JSON.stringify(error)}</span>
        </div>
      ) : <div className="notice-info" role="status" style={{ margin: 0 }}>{t(`${k}.success`)}</div>}
      <ResultList doc={doc} title={t(`${k}.applied`, { count: result.applied.length })} rows={result.applied.map(a => ({
        ...a, name: a.name ?? nameOf(a),
        outcome: [t(`${k}.${a.updated ? 'replaced' : 'created'}`), a.notClearable?.length ? t(`${k}.notCleared`, { fields: a.notClearable.map(fieldPath).join(', ') }) : '']
          .filter(Boolean).join('. '),
      }))} />
      <ResultList doc={doc} title={t(`${k}.skipped`, { count: result.skipped.length })} rows={result.skipped.map(s => ({ ...s, name: s.name ?? nameOf(s), outcome: t(`settings.transfer.reason.${s.reason}`) }))} />
      <ResultList doc={doc} title={t(`${k}.tokensSkipped`, { count: result.tokensSkipped.length })}
        rows={result.tokensSkipped.map(x => ({ section: x.section, id: x.owner, name: nameOf({ section: x.section, id: x.owner }), outcome: x.id }))} />
      <ResultList doc={doc} title={t(`${k}.rolledBack`, { count: result.rolledBack.length })} rows={result.rolledBack.map(r => ({ ...r, name: nameOf(r), outcome: null }))} />
      <ResultList doc={doc} title={t(`${k}.notRolledBack`, { count: result.notRolledBack.length })} rows={result.notRolledBack.map(r => ({
        ...r, name: nameOf(r),
        outcome: <>{t(`${k}.undo.${r.reason}`)}{r.fields?.length ? `: ${r.fields.map(fieldPath).join(', ')}` : ''}{r.backup && <span className="notice-detail">{r.backup}</span>}</>,
      }))} />
      {result.counts.unchanged > 0 && <p className="form-hint" style={{ margin: 0 }}>{t(`${k}.unchanged`, { count: result.counts.unchanged })}</p>}
      {result.backups.length > 0 && (
        <div>
          <h3 className="section-title">{t(`${k}.backups`)}</h3>
          {result.backups.map(b => <span key={b} className="notice-detail">{b}</span>)}
        </div>
      )}
    </>
  );
}

/** Settings › Export and import › Import: choose the file, read the preview, apply; the outcome stays on this page. */
export function ConfigImportPage() {
  const { t, i18n } = useTranslation();
  const fieldPath = useFieldPath();
  const { can } = useAuth();
  const [file, setFile] = useState<{ name: string; doc: ConfigExportDocument } | null>(null);
  const [passphrase, setPassphrase] = useState('');
  const [ignore, setIgnore] = useState(false);
  const [preview, setPreview] = useState<ConfigImportPreview | null>(null);
  const [choices, setChoices] = useState<Record<string, Choice>>({});
  const [result, setResult] = useState<ConfigImportResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [stale, setStale] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  // A file read that ends after another file was picked is thrown away.
  const picked = useRef(0);
  const lookups = useLookups(file?.doc ?? null);

  const k = 'settings.transfer';
  const back = (
    <Link to="/dashboard/settings/transfer" className="btn-icon" style={{ marginBottom: 12, display: 'inline-flex', alignItems: 'center', gap: 6, padding: 4, width: 'fit-content' }}>
      <ArrowLeft size={16} /><span style={{ fontSize: '0.8rem', fontWeight: 500 }}>{t('settings.tabs.transfer')}</span>
    </Link>
  );
  if (!can('config:import')) return <div className="empty-state"><ShieldOff size={40} /><p>{t(`${k}.noPermission`)}</p></div>;

  const doc = file?.doc;
  const hasSecrets = doc?.secrets !== undefined;
  const canSecrets = can('config:secrets');
  const ignored = hasSecrets && (!canSecrets || ignore);
  const request = (): ConfigImportPreviewRequest => ({ document: doc, ...(!hasSecrets ? {} : ignored ? { ignoreSecrets: true } : { passphrase }) });

  /** Whatever the preview was computed from changed: it, the outcome and the choices go. */
  const discard = () => { setPreview(null); setChoices({}); setResult(null); setError(''); setStale(false); };

  async function pick(e: React.ChangeEvent<HTMLInputElement>) {
    const chosen = e.target.files?.[0];
    if (!chosen) return;
    const mine = ++picked.current;
    discard(); setFile(null); setPassphrase(''); setIgnore(false);
    if (chosen.size > CONFIG_IMPORT_MAX_BYTES) { setError(t(`${k}.state.tooLarge`, { size: CONFIG_IMPORT_MAX_BYTES / 1024 / 1024 })); return; }
    let parsed: Partial<ConfigExportDocument> | null = null;
    try { parsed = JSON.parse(await chosen.text()) as Partial<ConfigExportDocument>; } catch { /* not JSON */ }
    if (mine !== picked.current) return;
    if (parsed?.format !== CONFIG_EXPORT_FORMAT) { setError(t(`${k}.state.invalidFile`)); return; }
    if (parsed.version !== CONFIG_EXPORT_VERSION) { setError(t(`${k}.state.unsupported`)); return; }
    setFile({ name: chosen.name, doc: parsed as ConfigExportDocument });
  }

  async function compute() {
    discard(); setBusy(true);
    try { setPreview(await previewConfigImport(request())); }
    catch (e) { setError(transferError(t, e)); }
    finally { setBusy(false); }
  }

  const updates = preview?.items.filter(i => i.action === 'update') ?? [];
  const replaced = updates.filter(i => choices[keyOf(i)] === 'replace');
  const different = preview ? preview.counts.create + preview.counts.update + preview.counts.conflict : 0;
  const applicable = !!preview && preview.counts.create + replaced.length > 0;

  async function apply() {
    if (!preview) return;
    setBusy(true); setError('');
    try {
      setResult(await importConfig({
        ...request(), baseRevision: preview.baseRevision, onConflict: 'skip',
        ...(replaced.length ? { resolutions: Object.fromEntries(replaced.map(i => [keyOf(i), 'replace' as const])) } : {}),
      }));
      setPreview(null); setPassphrase('');
    } catch (e) {
      const err = e as ApiError;
      if (err.code === 'config_import_stale') { setPreview(null); setChoices({}); setStale(true); }
      else if (err.code === 'config_import_failed') { setResult(err.body as ConfigImportResult); setPreview(null); setPassphrase(''); }
      else setError(transferError(t, e));
    } finally { setBusy(false); }
  }

  const choiceOptions: { key: Choice; label: string }[] = [{ key: 'keep', label: t(`${k}.choice.keep`) }, { key: 'replace', label: t(`${k}.choice.replace`) }];
  const all: Choice | undefined = replaced.length === 0 ? 'keep' : replaced.length === updates.length ? 'replace' : undefined;
  const spinner = <><div className="spinner" style={{ width: 14, height: 14 }} /> {t(`${k}.page.working`)}</>;

  return (
    <>
      <div style={{ marginBottom: 24 }}>
        {back}
        <h1 style={{ fontSize: 22, fontWeight: 700, color: 'var(--text-primary)', margin: 0 }}>{t(`${k}.page.title`)}</h1>
        <p style={{ color: 'var(--text-secondary)', fontSize: '0.875rem', marginTop: 4 }}>{t(`${k}.page.subtitle`)}</p>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
        {!result && (
          <form onSubmit={e => { e.preventDefault(); void compute(); }} style={{ display: 'flex', flexDirection: 'column', gap: 16, maxWidth: 480, alignItems: 'flex-start' }}>
            <fieldset className="form-lock" disabled={busy} style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 16 }}>
              <FormField label={t(`${k}.page.file`)}>
                {/* Cleared on click, so the same file saved again under the same name is read again. */}
                <input ref={input} type="file" accept=".json,application/json" className="form-input" onClick={e => { e.currentTarget.value = ''; }} onChange={e => void pick(e)} />
              </FormField>
              {hasSecrets && canSecrets && (
                <>
                  <Toggle checked={ignore} label={t(`${k}.page.ignoreSecrets`)} onChange={v => { setIgnore(v); setPassphrase(''); discard(); }} />
                  {!ignore && (
                    <FormField label={t(`${k}.page.passphrase`)}>
                      <input type="password" autoComplete="off" className="form-input" value={passphrase} onChange={e => { setPassphrase(e.target.value); discard(); }} />
                    </FormField>
                  )}
                </>
              )}
              {hasSecrets && !canSecrets && <div className="form-note" role="note" style={{ margin: 0 }}>{t(`${k}.page.noSecretsPermission`)}</div>}
            </fieldset>
            {!preview && !stale && (
              <button type="submit" className="btn btn-primary" disabled={!doc || busy || (hasSecrets && !ignored && passphrase === '')}>
                {busy ? spinner : t(`${k}.page.preview`)}
              </button>
            )}
          </form>
        )}

        {error && <div className="form-error" role="alert" style={{ margin: 0 }}>{error}</div>}
        {stale && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, alignItems: 'flex-start' }}>
            <div className="notice-warning" role="alert">{t(`${k}.state.stale`)}</div>
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void compute()}>{busy ? spinner : t(`${k}.page.recompute`)}</button>
          </div>
        )}

        {preview && doc && (
          <>
            <div className="badge-stack" role="status">
              {(['create', 'update', 'unchanged', 'conflict'] as const).map(a => (
                <span key={a} className={`badge ${BADGE[a]}`}>{t(`${k}.action.${a}`)}: {preview.counts[a]}</span>
              ))}
            </div>
            {different === 0 && <div className="notice-info" style={{ margin: 0 }}>{t(`${k}.state.noDifference`)}</div>}
            {updates.length > 1 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
                <span style={{ fontSize: '0.875rem' }}>{t(`${k}.choice.all`)}</span>
                <SegmentedChoice options={choiceOptions} value={all} disabled={busy} label={t(`${k}.choice.all`)}
                  onChange={c => setChoices(Object.fromEntries(updates.map(i => [keyOf(i), c])))} />
              </div>
            )}
            {CONFIG_EXPORT_SECTIONS.map(s => {
              const items = preview.items.filter(i => i.section === s);
              if (items.length === 0) return null;
              return (
                <div key={s}>
                  <h3 className="section-title">{t(`${k}.sections.${s}`)}</h3>
                  <RowGrid
                    columns={[
                      { label: t(`${k}.columns.item`), width: 'minmax(0, 1.2fr)' },
                      { label: t(`${k}.columns.action`), width: '130px' },
                      { label: t(`${k}.columns.details`), width: 'minmax(0, 2fr)' },
                      { label: t(`${k}.columns.choice`), width: '220px' },
                    ]}
                    rows={items.map(i => {
                      const lines = detailLines(i, preview, doc, lookups, t, i18n.language, fieldPath);
                      return {
                      key: keyOf(i),
                      cells: [
                        elementCell(doc, i, i.name ?? fileName(doc, i)),
                        <span key="a" className={`badge ${BADGE[i.action]}`}>{t(`${k}.action.${i.action}`)}</span>,
                        lines.length === 0 ? null : (
                          <div key="d" style={{ display: 'flex', flexDirection: 'column', gap: 4, overflowWrap: 'anywhere' }}>{lines.map((l, n) => <span key={n}>{l}</span>)}</div>
                        ),
                        i.action === 'update' ? (
                          <SegmentedChoice key="c" options={choiceOptions} value={choices[keyOf(i)] ?? 'keep'} disabled={busy}
                            label={t(`${k}.choice.label`, { name: i.name ?? fileName(doc, i) ?? i.id })} onChange={c => setChoices({ ...choices, [keyOf(i)]: c })} />
                        ) : null,
                      ],
                    };
                    })}
                    emptyTitle={t(`${k}.sections.${s}`)}
                  />
                </div>
              );
            })}
            {different > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 12 }}>
                <button type="button" className="btn btn-primary" disabled={busy || !applicable} onClick={() => void apply()}>
                  {busy ? spinner : t(`${k}.page.apply`)}
                </button>
                {!applicable && <span className="form-hint" style={{ margin: 0 }}>{t(`${k}.state.nothingToApply`)}</span>}
              </div>
            )}
          </>
        )}

        {result && doc && <Result result={result} doc={doc} />}
        {(preview || result) && (
          <div>
            <button type="button" className="btn btn-secondary" disabled={busy}
              onClick={() => { discard(); setFile(null); setPassphrase(''); setIgnore(false); if (input.current) input.current.value = ''; }}>{t(`${k}.page.another`)}</button>
          </div>
        )}
      </div>
    </>
  );
}
