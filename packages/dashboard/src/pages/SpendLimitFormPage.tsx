import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Save, ShieldOff } from 'lucide-react';
import { SPEND_LIMIT_METRICS, type SpendLimitView } from '@routerly/shared';
import {
  getSpendLimit, createSpendLimit, updateSpendLimit, getUsers, getModels, getSpendGroups,
  type ApiError, type Model, type SpendGroup, type User,
} from '../api';
import { AdvancedSettings } from '../components/AdvancedSettings';
import { SearchableSelect, type SelectOption } from '../components/SearchableSelect';
import { LimitRowsEditor, limitsToRows, limitRowsToLimits, type LimitRow } from '../components/LimitRowsEditor';
import { useUnsavedChanges, UnsavedChangesModal } from '../hooks/useUnsavedChanges';
import { useAuth } from '../AuthContext';
import { modelLabel } from '../utils/models';

const LIST = '/dashboard/spend-limits';

interface Draft { userId: string; modelId: string; spendGroupId: string; limits: LimitRow[] }
const EMPTY: Draft = { userId: '', modelId: '', spendGroupId: '', limits: [] };

/** The saved value stays selectable by name even when the list is not readable or no longer has it. */
function withCurrent(options: SelectOption[], value: string | undefined, label: string): SelectOption[] {
  return !value || options.some(o => o.value === value) ? options : [{ value, label }, ...options];
}

/** Create (`/spend-limits/new`) or edit (`/spend-limits/:id`) a limit on a user, a model or both. */
export function SpendLimitFormPage() {
  const { t } = useTranslation();
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { can } = useAuth();
  const canRead = can('spend-groups:read');
  const canManage = can('spend-groups:manage');
  const canUsers = can('user:read');
  const canModels = can('model:read');

  const [entry, setEntry] = useState<SpendLimitView>();
  const [users, setUsers] = useState<User[]>([]);
  const [models, setModels] = useState<Model[]>([]);
  const [groups, setGroups] = useState<SpendGroup[]>([]);
  const [listError, setListError] = useState('');
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [initial, setInitial] = useState(JSON.stringify(EMPTY));
  const [loading, setLoading] = useState(!!id);
  const [loadError, setLoadError] = useState('');
  const [formError, setFormError] = useState('');
  const [scopeError, setScopeError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!canRead) { setLoading(false); return; }
    // Lists only feed the pickers: one that fails is reported, the rest of the form stays usable.
    const failed = (e: ApiError) => setListError(e.message || t('spendLimits.errors.loadFailed'));
    if (canManage) {
      if (canUsers) getUsers().then(setUsers).catch(failed);
      if (canModels) getModels().then(setModels).catch(failed);
      getSpendGroups().then(setGroups).catch(failed);
    }
    if (!id) return;
    getSpendLimit(id)
      .then(e => {
        setEntry(e);
        const d: Draft = { userId: e.userId ?? '', modelId: e.modelId ?? '', spendGroupId: e.spendGroupId ?? '', limits: limitsToRows(e.limits) };
        setDraft(d);
        setInitial(JSON.stringify(d));
      })
      .catch((e: ApiError) => setLoadError(e.status === 404 || e.code === 'spend_limit_not_found' ? t('spendLimits.form.notFound') : e.message || t('spendLimits.errors.loadFailed')))
      .finally(() => setLoading(false));
  }, [canRead, canManage, id]);

  const dirty = !saved && canManage && JSON.stringify(draft) !== initial;
  const { isBlocked, proceed, reset } = useUnsavedChanges(dirty);
  // Navigate after the render that clears `dirty`, so the unsaved-changes guard lets it through.
  useEffect(() => { if (saved) navigate(LIST); }, [saved]);

  function errorText(e: ApiError): string {
    switch (e.code) {
      case 'spend_limit_duplicate': return t('spendLimits.errors.duplicate');
      // The scope rule lives in the service; here only the sentence is picked from what was filled in.
      case 'spend_limit_scope_invalid':
        return t(`spendLimits.errors.scope.${draft.modelId && !draft.userId ? 'model' : draft.spendGroupId && !draft.userId ? 'group' : 'none'}`);
      case 'user_not_found': return t('spendLimits.errors.userGone');
      case 'model_not_found': return t('spendLimits.errors.modelGone');
      case 'spend_group_not_found': return t('spendLimits.errors.groupGone');
      case 'spend_limit_not_found': return t('spendLimits.form.notFound');
      default: return e.fields?.length ? e.fields.map(f => `${f.path}: ${f.message}`).join('; ') : e.message || t('spendLimits.errors.saveFailed');
    }
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const limits = limitRowsToLimits(draft.limits);
    setScopeError(false);
    if (!limits.length) { setFormError(t('spendLimits.form.limitsRequired')); return; }
    setSaving(true);
    setFormError('');
    const { userId, modelId, spendGroupId } = draft;
    try {
      // A cleared target is removed by sending null; a new limit just omits it.
      if (id) await updateSpendLimit(id, { userId: userId || null, modelId: modelId || null, spendGroupId: spendGroupId || null, limits });
      else await createSpendLimit({ ...(userId ? { userId } : {}), ...(modelId ? { modelId } : {}), ...(spendGroupId ? { spendGroupId } : {}), limits });
      setSaved(true);
    } catch (err) {
      setScopeError((err as ApiError).code === 'spend_limit_scope_invalid');
      setFormError(errorText(err as ApiError));
    } finally {
      setSaving(false);
    }
  }

  const header = (
    <div className="page-header">
      <button type="button" className="btn-icon" onClick={() => navigate(LIST)} style={{ marginBottom: 16, display: 'inline-flex', alignItems: 'center', gap: 6, padding: 4, width: 'fit-content' }}>
        <ArrowLeft size={16} /><span style={{ fontSize: '0.8rem', fontWeight: 500 }}>{t('spendLimits.form.back')}</span>
      </button>
      <h1>{id ? t('spendLimits.form.editTitle') : t('spendLimits.form.newTitle')}</h1>
      <p>{t('spendLimits.list.subtitle')}</p>
    </div>
  );

  if (!canRead || (!id && !canManage)) {
    return (
      <>
        {header}
        <div className="page-body">
          <div className="empty-state"><ShieldOff size={40} /><p>{t(canRead ? 'spendLimits.form.noManage' : 'spendLimits.list.noPermission')}</p></div>
        </div>
      </>
    );
  }
  if (loading) return <>{header}<div className="page-body"><div className="loading-center"><div className="spinner" /></div></div></>;
  if (loadError) return <>{header}<div className="page-body"><div className="form-error" role="alert">{loadError}</div></div></>;

  const userOptions = withCurrent(users.map(u => ({ value: u.id, label: u.email })),
    entry?.userId, entry?.userEmail ?? t('spendLimits.target.userUnknown'));
  // Disabled models stay selectable: a limit on a model that is off is valid.
  const modelOptions = withCurrent(models.map(m => ({ value: m.id, label: modelLabel(m) })),
    entry?.modelId, entry?.modelName ? entry.modelId! : t('spendLimits.target.modelUnknown'));
  const groupOptions = withCurrent(groups.map(g => ({ value: g.id, label: g.name })),
    entry?.spendGroupId, entry?.spendGroupName ?? t('spendLimits.target.groupUnknown'));
  const muted = { color: 'var(--text-muted)' };

  return (
    <>
      {header}
      <div className="page-body">
        <form onSubmit={save} style={{ maxWidth: 800 }}>
          {!canManage && <div className="form-note" role="note">{t('common.readOnlyNotice', { permission: 'spend-groups:manage' })}</div>}
          <fieldset disabled={!canManage} className="form-lock">
            <div className="card">
              <p className="form-note" style={{ marginTop: 0 }}>{t('spendLimits.form.passthrough')}</p>
              {listError && <div className="form-error" role="alert">{listError}</div>}
              <div className="form-group">
                <label className="form-label">{t('spendLimits.form.user')}</label>
                <SearchableSelect options={userOptions} value={draft.userId} clearable disabled={!canManage || !canUsers} ariaLabel={t('spendLimits.form.user')}
                  placeholder={t('spendLimits.form.userNone')} onChange={userId => setDraft({ ...draft, userId })} />
                <small style={muted}>{canManage && !canUsers ? t('spendLimits.form.needsPermission', { permission: 'user:read' }) : t('spendLimits.form.userHint')}</small>
              </div>
              <div className="form-group">
                <label className="form-label">{t('spendLimits.form.model')}</label>
                <SearchableSelect options={modelOptions} value={draft.modelId} clearable disabled={!canManage || !canModels} ariaLabel={t('spendLimits.form.model')}
                  placeholder={t('spendLimits.form.modelNone')} onChange={modelId => setDraft({ ...draft, modelId })} />
                {canManage && !canModels && <small style={muted}>{t('spendLimits.form.needsPermission', { permission: 'model:read' })}</small>}
              </div>
              <div className="form-group" style={{ marginBottom: 0 }}>
                <label className="form-label">{t('spendLimits.form.limits')}</label>
                <LimitRowsEditor readOnly={!canManage} rows={draft.limits} metrics={[...SPEND_LIMIT_METRICS]} onChange={limits => setDraft({ ...draft, limits })} />
              </div>
              <AdvancedSettings forceOpen={!!entry?.spendGroupId || scopeError}>
                <div className="form-group" style={{ marginBottom: 0 }}>
                  <label className="form-label">{t('spendLimits.form.group')}</label>
                  <SearchableSelect options={groupOptions} value={draft.spendGroupId} clearable disabled={!canManage} ariaLabel={t('spendLimits.form.group')}
                    placeholder={t('spendLimits.form.groupNone')} onChange={spendGroupId => setDraft({ ...draft, spendGroupId })} />
                  <small style={muted}>{t('spendLimits.form.groupHint')}</small>
                </div>
              </AdvancedSettings>
            </div>
          </fieldset>
          {formError && <div className="form-error" role="alert" style={{ marginTop: 16 }}>{formError}</div>}
          {canManage && (
            <div style={{ display: 'flex', gap: 8, marginTop: 24 }}>
              <button type="submit" className="btn btn-primary" disabled={saving}>
                {saving ? <span className="spinner" /> : <><Save size={14} /> {t('spendGroups.form.save')}</>}
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => navigate(LIST)}>{t('common.cancel')}</button>
            </div>
          )}
        </form>
      </div>
      {isBlocked && <UnsavedChangesModal onConfirm={proceed} onCancel={reset} />}
    </>
  );
}
