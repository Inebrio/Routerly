import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, BarChart3, Save, ShieldOff } from 'lucide-react';
import {
  getSpendGroups, getRouters, createSpendGroup, updateSpendGroup,
  type ApiError, type Router, type SpendGroup,
} from '../api';
import { MultiSelect } from '../components/MultiSelect';
import { SearchableSelect } from '../components/SearchableSelect';
import { LimitRowsEditor, limitsToRows, limitRowsToLimits, type LimitRow } from '../components/LimitRowsEditor';
import { useUnsavedChanges, UnsavedChangesModal } from '../hooks/useUnsavedChanges';
import { useAuth } from '../AuthContext';

const LIST = '/dashboard/spend-groups';

/** `groupId` and everything below it: none of these can become its parent. */
function descendantIds(groups: SpendGroup[], groupId: string): Set<string> {
  const ids = new Set([groupId]);
  for (let grew = true; grew;) {
    grew = false;
    for (const g of groups) if (g.parentId && ids.has(g.parentId) && !ids.has(g.id)) { ids.add(g.id); grew = true; }
  }
  return ids;
}

interface Draft { name: string; description: string; parentId: string; routerIds: string[]; limits: LimitRow[] }
const EMPTY: Draft = { name: '', description: '', parentId: '', routerIds: [], limits: [] };

/** Create (`/spend-groups/new`) or edit (`/spend-groups/:id/edit`) a spend group on its own page. */
export function SpendGroupFormPage() {
  const { t } = useTranslation();
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { can } = useAuth();
  const canRead = can('spend-groups:read');
  const canManage = can('spend-groups:manage');
  // An edit returns to the group's page, a creation to the list.
  const back = id ? `${LIST}/${encodeURIComponent(id)}` : LIST;

  const [groups, setGroups] = useState<SpendGroup[]>([]);
  const [routers, setRouters] = useState<Router[]>([]);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [initial, setInitial] = useState(JSON.stringify(EMPTY));
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [formError, setFormError] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!canRead) { setLoading(false); return; }
    // Router names are labels: a failed lookup only leaves the router picker empty, so it never blocks the form.
    getRouters().then(setRouters).catch(() => {});
    getSpendGroups()
      .then(list => {
        setGroups(list);
        if (!id) return;
        const g = list.find(x => x.id === id);
        if (!g) { setLoadError(t('spendGroups.form.notFound')); return; }
        const d: Draft = { name: g.name, description: g.description ?? '', parentId: g.parentId ?? '', routerIds: g.routerIds, limits: limitsToRows(g.limits) };
        setDraft(d);
        setInitial(JSON.stringify(d));
      })
      .catch((e: ApiError) => setLoadError(e.message || t('spendGroups.errors.loadFailed')))
      .finally(() => setLoading(false));
  }, [canRead, id]);

  const dirty = !saved && canManage && JSON.stringify(draft) !== initial;
  const { isBlocked, proceed, reset } = useUnsavedChanges(dirty);
  // Navigate after the render that clears `dirty`, so the unsaved-changes guard lets it through.
  useEffect(() => { if (saved) navigate(back); }, [saved]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!draft.name.trim()) { setFormError(t('spendGroups.form.nameRequired')); return; }
    setSaving(true);
    setFormError('');
    const body = {
      name: draft.name.trim(),
      description: draft.description.trim(),
      parentId: draft.parentId || null,
      routerIds: draft.routerIds,
      limits: limitRowsToLimits(draft.limits),
    };
    try {
      if (id) await updateSpendGroup(id, body);
      else await createSpendGroup(body);
      setSaved(true);
    } catch (err) {
      const ae = err as ApiError;
      setFormError(ae.fields?.length ? ae.fields.map(f => `${f.path}: ${f.message}`).join('; ') : ae.message || t('spendGroups.errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  const header = (
    <div className="page-header">
      <button type="button" className="btn-icon" onClick={() => navigate(back)} style={{ marginBottom: 16, display: 'inline-flex', alignItems: 'center', gap: 6, padding: 4, width: 'fit-content' }}>
        <ArrowLeft size={16} /><span style={{ fontSize: '0.8rem', fontWeight: 500 }}>{t('spendGroups.form.back')}</span>
      </button>
      <h1>{id ? t('spendGroups.form.editTitle') : t('spendGroups.form.newTitle')}</h1>
      <p>{t('spendGroups.list.subtitle')}</p>
    </div>
  );

  if (!canRead || (!id && !canManage)) {
    return (
      <>
        {header}
        <div className="page-body">
          <div className="empty-state"><ShieldOff size={40} /><p>{t(canRead ? 'spendGroups.form.noManage' : 'spendGroups.list.noPermission')}</p></div>
        </div>
      </>
    );
  }
  if (loading) return <>{header}<div className="page-body"><div className="loading-center"><div className="spinner" /></div></div></>;
  if (loadError) return <>{header}<div className="page-body"><div className="form-error" role="alert">{loadError}</div></div></>;

  // Routers a group can take: plain routers not already in another group.
  const routerOptions = routers
    .filter(r => (!r.kind || r.kind === 'router') && !groups.some(g => g.id !== id && g.routerIds.includes(r.id)))
    .map(r => ({ value: r.id, label: r.name }));
  const blocked = id ? descendantIds(groups, id) : new Set<string>();
  const parentOptions = groups.filter(g => !blocked.has(g.id)).map(g => ({ value: g.id, label: g.name }));

  return (
    <>
      {header}
      <div className="page-body">
        <form onSubmit={save} style={{ maxWidth: 800 }}>
          {id && (
            <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 16 }}>
              <Link to={`/dashboard/spend-groups/${encodeURIComponent(id)}`} className="btn btn-secondary"><BarChart3 size={14} /> {t('spendGroups.list.trend')}</Link>
            </div>
          )}
          {!canManage && <div className="form-note" role="note">{t('common.readOnlyNotice', { permission: 'spend-groups:manage' })}</div>}
          <fieldset disabled={!canManage} style={{ border: 0, padding: 0, margin: 0 }}>
            <div className="card">
              <div className="form-group">
                <label className="form-label" htmlFor="sg-name">{t('spendGroups.form.name')}</label>
                <input id="sg-name" className="form-input" value={draft.name} maxLength={100}
                  onChange={e => setDraft({ ...draft, name: e.target.value })} />
              </div>
              <div className="form-group">
                <label className="form-label" htmlFor="sg-desc">{t('spendGroups.form.description')}</label>
                <input id="sg-desc" className="form-input" value={draft.description} maxLength={500}
                  onChange={e => setDraft({ ...draft, description: e.target.value })} />
              </div>
              <div className="form-group">
                <label className="form-label">{t('spendGroups.form.parent')}</label>
                <SearchableSelect options={parentOptions} value={draft.parentId} clearable ariaLabel={t('spendGroups.form.parent')}
                  placeholder={t('spendGroups.form.parentNone')} onChange={parentId => setDraft({ ...draft, parentId })} />
                <small style={{ color: 'var(--text-muted)' }}>{t('spendGroups.form.parentHint')}</small>
              </div>
              <div className="form-group">
                <label className="form-label">{t('spendGroups.form.routers')}</label>
                <MultiSelect options={routerOptions} value={draft.routerIds} placeholder={t('spendGroups.form.routersPlaceholder')}
                  onChange={routerIds => setDraft({ ...draft, routerIds })} />
                <small style={{ color: 'var(--text-muted)' }}>{t('spendGroups.form.routersHint')}</small>
              </div>
              <div className="form-group" style={{ marginBottom: 0 }}>
                <label className="form-label">{t('spendGroups.form.limits')}</label>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', margin: '0 0 8px' }}>{t('spendGroups.form.limitsHint')}</p>
                <LimitRowsEditor readOnly={!canManage} rows={draft.limits} onChange={limits => setDraft({ ...draft, limits })} />
              </div>
            </div>
          </fieldset>
          {formError && <div className="form-error" role="alert" style={{ marginTop: 16 }}>{formError}</div>}
          {canManage && (
            <div style={{ display: 'flex', gap: 8, marginTop: 24 }}>
              <button type="submit" className="btn btn-primary" disabled={saving}>
                {saving ? <span className="spinner" /> : <><Save size={14} /> {t('spendGroups.form.save')}</>}
              </button>
              <button type="button" className="btn btn-secondary" onClick={() => navigate(back)}>{t('common.cancel')}</button>
            </div>
          )}
        </form>
      </div>
      {isBlocked && <UnsavedChangesModal onConfirm={proceed} onCancel={reset} />}
    </>
  );
}
