import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, ShieldOff, Undo2 } from 'lucide-react';
import type { TFunction } from 'i18next';
import { getAuditEntry, getModels, getNotificationChannels, getProfiles, getRouters, revertAuditEntry, type ApiError, type AuditEntryDetail, type ConfigConflict, type Model, type Profile, type RedactedChannel, type Router } from '../api';
import { ConfigChangeList } from '../components/ConfigChangeList';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { Field } from '../components/DetailField';
import { profileLabel } from '../utils/profiles';
import { permissionLabels } from '../utils/permissionLabels';
import { changeScope, changesOf, fieldLabel, isConfigAction } from '../utils/configChanges';
import { useAuth } from '../AuthContext';

type View =
  | { kind: 'loading' }
  | { kind: 'entry'; entry: AuditEntryDetail }
  | { kind: 'missing' }
  | { kind: 'error'; message: string };

/** What the last undo answered (ROUT-1232); shown until the next undo or another entry. */
type Outcome =
  | { kind: 'done'; changeId?: string | undefined }
  | { kind: 'conflict'; fields: ConfigConflict[] }
  | { kind: 'error'; message: string; detail: string };

/** A refused undo in the user's language; the service sentence stays as detail. */
function undoError(t: TFunction, e: ApiError): Outcome {
  const message = e.status === 403 ? t('audit.undo.forbidden')
    : e.code === 'config_change_not_revertible' ? t('audit.undo.notRevertible')
    : e.code === 'security_disable_unconfirmed' ? t('audit.undo.securityUnconfirmed')
    : e.status === 400 || e.status === 422 ? t('audit.undo.invalid', { code: e.code ?? `HTTP ${e.status}` })
    : t('audit.undo.failed');
  return { kind: 'error', message, detail: e.message };
}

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
  const [confirming, setConfirming] = useState(false);
  // The undo would make the retention stricter: the service asked to confirm the data loss (ROUT-1243).
  const [confirmingDataLoss, setConfirmingDataLoss] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  useEffect(() => { setOutcome(null); }, [id]);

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

  // Goes back through the route that made the change; the page reloads after a success or a conflict, so it shows
  // the entry as it is now (undone by, or the button again when the conflict was elsewhere).
  const undo = async (entryId: string, confirmDisableSecurity: boolean, confirmDataLoss = false) => {
    setConfirming(false); setConfirmingDataLoss(false); setBusy(true); setOutcome(null);
    try {
      const res = await revertAuditEntry(entryId, confirmDisableSecurity, confirmDataLoss);
      setOutcome({ kind: 'done', changeId: res.changeId });
      await load();
    } catch (e) {
      const err = e as ApiError;
      if (err.status === 409 && err.code === 'config_change_conflict') {
        setOutcome({ kind: 'conflict', fields: (err.fields ?? []) as unknown as ConfigConflict[] });
        await load();
      } else if (err.code === 'data_loss_unconfirmed' && !confirmDataLoss) setConfirmingDataLoss(true);
      else setOutcome(undoError(t, err));
    } finally { setBusy(false); }
  };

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
  const entryLink = (eid: string, label: string, mono = false) => <Link key={eid} to={`/dashboard/settings/audit/${eid}`} className={mono ? 'inline-link mono' : 'inline-link'} style={{ marginRight: 8 }}>{label}</Link>;

  // The object the change is about: linked when it exists and the user could read it, otherwise its id as it is.
  const object = (() => {
    if (!isConfigAction(entry.action)) return undefined;
    if (scope === 'settings') return <Link className="inline-link" to="/dashboard/settings/general">{t('audit.entry.settingsObject')}</Link>;
    if (!objectId) return undefined;
    if (scope === 'profile') {
      const p = lookups.profiles?.find(x => x.id === objectId);
      return p ? <Link className="inline-link" to={`/dashboard/routers/profiles/${objectId}`}>{profileLabel(t, p)}</Link> : <span className="mono" style={{ fontSize: '0.82rem' }}>{objectId}</span>;
    }
    const r = lookups.routers?.find(x => x.id === objectId);
    return r ? <Link className="inline-link" to={`/dashboard/routers/${objectId}`}>{r.name}</Link> : <span className="mono" style={{ fontSize: '0.82rem' }}>{objectId}</span>;
  })();

  // Undo (ROUT-1232): offered only when something can go back, nobody undid it yet and the user holds every
  // permission the original write asks for (revert.requires, from the service); otherwise the missing ones are named.
  const revert = entry.revert;
  const undoable = isConfigAction(entry.action) && !!revert?.fields.length && !entry.revertedBy?.length;
  const missing = undoable ? revert!.requires.filter(p => !can(p)) : [];
  const unavailable = isConfigAction(entry.action) && !!changes?.length && !!revert?.reason && !entry.revertedBy?.length;
  const offSecurity = undoable && revert!.fields.includes('securityEnabled')
    && !!changes?.some(c => c.field === 'securityEnabled' && c.after === true && c.before !== true);
  const labels = (fields: string[]) => fields.map(f => fieldLabel(t, scope, f)).join(', ');
  const permLabels = permissionLabels(t) as Record<string, string>;
  const objectGone = outcome?.kind === 'conflict' && outcome.fields.some(f => f.field === '*');

  return (
    <>
      {header(t(`audit.actions.${entry.action.replace(/:/g, '_')}`, { defaultValue: entry.action }), new Date(entry.timestamp).toLocaleString())}
      {undoable && (missing.length
        ? <p className="form-note" style={{ maxWidth: 900 }} data-testid="audit-undo-missing">{t('audit.undo.needsPermission', { permissions: missing.map(p => permLabels[p] ?? p).join(', ') })}</p>
        : (
          <div className="toolbar" style={{ marginBottom: 16 }}>
            <div className="toolbar-actions">
              <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => setConfirming(true)}>
                {busy ? <span className="spinner" aria-hidden="true" /> : <Undo2 size={14} />} {t('audit.undo.button')}
              </button>
            </div>
          </div>
        ))}
      {unavailable && <p className="form-note" style={{ maxWidth: 900 }} data-testid="audit-undo-unavailable">{t('audit.undo.notRevertible')}</p>}
      {outcome?.kind === 'done' && (
        <div className="notice-info" role="status" style={{ maxWidth: 900 }} data-testid="audit-undo-done">
          {t('audit.undo.done')}{outcome.changeId && <> <Link to={`/dashboard/settings/audit/${outcome.changeId}`}>{t('audit.undo.openNew')}</Link></>}
        </div>
      )}
      {outcome?.kind === 'error' && (
        <div className="form-error" role="alert" style={{ maxWidth: 900 }}>
          {outcome.message}{outcome.detail && outcome.detail !== outcome.message && <span className="notice-detail">{outcome.detail}</span>}
        </div>
      )}
      {outcome?.kind === 'conflict' && (
        <div className="card" style={{ padding: 24, maxWidth: 900, marginBottom: 16, display: 'grid', gap: 12 }} data-testid="audit-undo-conflict">
          <div className="notice-warning" role="status">{t(objectGone ? 'audit.undo.conflictRemoved' : 'audit.undo.conflict')}</div>
          {object && <Field label={t('audit.entry.fields.object')} value={object} />}
          {!objectGone && (
            <ConfigChangeList
              changes={outcome.fields.map(f => ({ field: f.field, before: f.expected, after: f.current }))}
              scope={scope} {...lookups} columns={[t('audit.undo.expected'), t('audit.undo.current')]}
            />
          )}
        </div>
      )}
      {confirming && revert && (
        <ConfirmDialog
          message={t('audit.undo.confirm')}
          confirmLabel={t(offSecurity ? 'audit.undo.confirmSecurityButton' : 'audit.undo.confirmButton')}
          danger={offSecurity}
          onCancel={() => setConfirming(false)}
          onConfirm={() => void undo(entry.id, offSecurity)}
        >
          <div data-testid="audit-undo-confirm" style={{ display: 'grid', gap: 8, fontSize: '0.85rem', overflowWrap: 'anywhere' }}>
            <p style={{ margin: 0 }}><strong>{t('audit.undo.goBack')}</strong> {labels(revert.fields)}</p>
            {!!revert.skipped.length && (
              <p style={{ margin: 0 }}>
                <strong>{t('audit.undo.stay')}</strong> {revert.skipped.map(s => `${fieldLabel(t, scope, s.field)} (${t(`audit.undo.skipped.${s.reason}`)})`).join(', ')}
              </p>
            )}
            {offSecurity && <div className="notice-warning" data-testid="audit-undo-security">{t('audit.undo.securityOff')}</div>}
          </div>
        </ConfirmDialog>
      )}
      {confirmingDataLoss && (
        <ConfirmDialog
          message={t('settings.general.storage.dataLoss')}
          confirmLabel={t('audit.undo.confirmDataLossButton')}
          onCancel={() => setConfirmingDataLoss(false)}
          onConfirm={() => void undo(entry.id, offSecurity, true)}
        />
      )}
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
