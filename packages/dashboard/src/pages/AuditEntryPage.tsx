import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, ShieldOff } from 'lucide-react';
import { getAuditEntry, getModels, getNotificationChannels, getProfiles, getRouters, type ApiError, type AuditEntryDetail, type Model, type Profile, type RedactedChannel, type Router } from '../api';
import { ConfigChangeList } from '../components/ConfigChangeList';
import { Field } from '../components/DetailField';
import { profileLabel } from '../utils/profiles';
import { changeScope, changesOf, isConfigAction } from '../utils/configChanges';
import { useAuth } from '../AuthContext';

type View =
  | { kind: 'loading' }
  | { kind: 'entry'; entry: AuditEntryDetail }
  | { kind: 'missing' }
  | { kind: 'error'; message: string };

/** What the words of a change need, read only where the user may read it; `undefined` = not read, ids stay ids. */
interface Lookups { models?: Model[] | undefined; profiles?: Profile[] | undefined; routers?: Router[] | undefined; channels?: RedactedChannel[] | undefined }

const SECTION = { margin: '0 0 20px', fontSize: '0.85rem', fontWeight: 600, color: 'var(--text-secondary)', textTransform: 'uppercase', letterSpacing: '0.05em' } as const;

/**
 * One audit entry on its own page (ROUT-1231), twin of the call detail in Usage (UsageRecordPage): back, title, date,
 * facts, then what changed as Field / Before / After. Every read is bound to its own permission: with `audit:read`
 * only, nothing else is asked and the ids show as they are.
 */
export function AuditEntryPage() {
  const { t } = useTranslation();
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { can } = useAuth();
  const canRead = can('audit:read');
  // Booleans, not `can`, in the dependencies: each read is bound to its own permission.
  const [canModels, canRouters, canProfiles, canChannels] = [can('model:read'), can('router:read'), can('profiles:read'), can('notification:write')];
  const [view, setView] = useState<View>({ kind: 'loading' });
  const [lookups, setLookups] = useState<Lookups>({});

  const load = useCallback(async () => {
    if (!id || !canRead) return;
    setView({ kind: 'loading' });
    try {
      const entry = await getAuditEntry(id);
      // The lists are optional: a failed read leaves the ids, it does not fail the page.
      // Routers and profiles name the object even when nothing changed; models and channels only serve the change table.
      const isObject = isConfigAction(entry.action);
      const hasChanges = !!changesOf(entry)?.length;
      const read = <T,>(needed: boolean, get: () => Promise<T>) => (needed ? get().catch(() => undefined) : Promise.resolve(undefined));
      const [models, routers, profiles, channels] = await Promise.all([
        read(hasChanges && canModels, getModels), read(isObject && canRouters, getRouters),
        read(isObject && canProfiles, () => getProfiles()), read(hasChanges && canChannels, getNotificationChannels),
      ]);
      setLookups({ models, routers, profiles, channels });
      setView({ kind: 'entry', entry });
    } catch (e) {
      setView((e as ApiError).status === 404
        ? { kind: 'missing' }
        : { kind: 'error', message: e instanceof Error ? e.message : t('audit.errors.loadFailed') });
    }
  }, [id, canRead, canModels, canRouters, canProfiles, canChannels, t]);

  useEffect(() => { void load(); }, [load]);

  const header = (title: string, sub?: string) => (
    <div style={{ marginBottom: 24 }}>
      <button type="button" className="btn-icon" style={{ marginBottom: 12, display: 'inline-flex', alignItems: 'center', gap: 6, padding: 4, width: 'fit-content' }}
        onClick={() => navigate('/dashboard/settings/audit')}>
        <ArrowLeft size={16} />
        <span style={{ fontSize: '0.8rem', fontWeight: 500 }}>{t('audit.entry.back')}</span>
      </button>
      <h1 style={{ fontSize: 22, fontWeight: 700, color: 'var(--text-primary)', margin: 0 }}>{title}</h1>
      {sub && <p style={{ color: 'var(--text-secondary)', fontSize: '0.875rem', marginTop: 4 }}>{sub}</p>}
    </div>
  );

  if (!canRead) {
    return <>{header(t('audit.entry.title'))}<div className="empty-state" data-testid="audit-entry-no-permission"><ShieldOff size={40} /><p>{t('audit.noPermission')}</p></div></>;
  }
  if (view.kind === 'loading') return <>{header(t('audit.entry.title'))}<div className="loading-center"><div className="spinner" /></div></>;
  if (view.kind === 'error' || view.kind === 'missing') {
    return (
      <>
        {header(t(view.kind === 'error' ? 'audit.entry.errorTitle' : 'audit.entry.notFoundTitle'))}
        <div className="empty-state" data-testid={view.kind === 'error' ? 'audit-entry-error' : 'audit-entry-missing'}>
          <p>{view.kind === 'error' ? view.message : t('audit.entry.notFoundBody', { id })}</p>
          {view.kind === 'error' && <button className="btn btn-sm btn-secondary" style={{ marginTop: 8 }} onClick={() => void load()}>{t('timeline.list.retry')}</button>}
        </div>
      </>
    );
  }

  const { entry } = view;
  const d = entry.details ?? {};
  const changes = changesOf(entry);
  const scope = changeScope(entry.action);
  const objectId = typeof d['id'] === 'string' ? d['id'] : undefined;
  const via = typeof d['via'] === 'string' ? d['via'] : undefined;
  const tokenId = typeof d['tokenId'] === 'string' ? d['tokenId'] : undefined;
  const revertOf = typeof d['revertOf'] === 'string' ? d['revertOf'] : undefined;
  const entryLink = (eid: string, label: string, mono = false) => <Link key={eid} to={`/dashboard/settings/audit/${eid}`} className={mono ? 'mono' : undefined} style={{ marginRight: 8 }}>{label}</Link>;

  // The object the change is about: linked when it exists and the user could read it, otherwise its id as it is.
  const object = (() => {
    if (!isConfigAction(entry.action)) return undefined;
    if (scope === 'settings') return <Link to="/dashboard/settings/general">{t('audit.entry.settingsObject')}</Link>;
    if (!objectId) return undefined;
    if (scope === 'profile') {
      const p = lookups.profiles?.find(x => x.id === objectId);
      return p ? <Link to={`/dashboard/routers/profiles/${objectId}`}>{profileLabel(t, p)}</Link> : <span className="mono" style={{ fontSize: '0.82rem' }}>{objectId}</span>;
    }
    const r = lookups.routers?.find(x => x.id === objectId);
    return r ? <Link to={`/dashboard/routers/${objectId}`}>{r.name}</Link> : <span className="mono" style={{ fontSize: '0.82rem' }}>{objectId}</span>;
  })();

  return (
    <>
      {header(t(`audit.actions.${entry.action.replace(/:/g, '_')}`, { defaultValue: entry.action }), new Date(entry.timestamp).toLocaleString())}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 16, maxWidth: 900, overflowWrap: 'anywhere' }}>
        <div className="card" style={{ padding: 24 }} data-testid="audit-entry-facts">
          <h3 style={SECTION}>{t('audit.entry.sections.details')}</h3>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(200px, 100%), 1fr))', gap: 20 }}>
            <Field label={t('audit.columns.user')} value={entry.email || entry.userId} />
            <Field label={t('audit.entry.fields.when')} value={new Date(entry.timestamp).toLocaleString()} />
            {via && <Field label={t('audit.entry.fields.via')} value={<>{t(`audit.via.${via}`, { defaultValue: via })}{tokenId && <> <span className="mono" style={{ fontSize: '0.82rem' }}>{tokenId}</span></>}</>} />}
            {object && <Field label={t('audit.entry.fields.object')} value={object} />}
            <Field label={t('audit.columns.result')} value={<span style={{ fontWeight: 600 }}>{t(`audit.filters.results.${entry.result}`)}</span>} />
            <Field label={t('audit.columns.endpoint')} value={entry.endpoint} mono />
            {revertOf && <Field label={t('audit.entry.fields.revertOf')} value={entryLink(revertOf, t('audit.entry.openEntry'))} />}
            {!!entry.revertedBy?.length && <Field label={t('audit.entry.fields.revertedBy')} value={entry.revertedBy.map(eid => entryLink(eid, eid.slice(0, 8), true))} />}
          </div>
        </div>

        {isConfigAction(entry.action) && (
          <div className="card" style={{ padding: 24 }} data-testid="audit-entry-changes">
            <h3 style={SECTION}>{t('audit.entry.sections.changes')}</h3>
            {changes?.length
              ? <ConfigChangeList changes={changes} scope={scope} {...lookups} />
              : <p style={{ margin: 0, color: 'var(--text-muted)' }} data-testid="audit-entry-no-changes">{t('audit.entry.noChanges')}</p>}
          </div>
        )}
      </div>
    </>
  );
}
