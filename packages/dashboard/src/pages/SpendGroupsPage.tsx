import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus, Pencil, Trash2, ShieldOff, Layers } from 'lucide-react';
import {
  getSpendGroups, getRouters, createSpendGroup, updateSpendGroup, deleteSpendGroup,
  type ApiError, type Router, type SpendGroup,
} from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { ActionMenu } from '../components/ActionMenu';
import { Drawer } from '../components/Drawer';
import { MultiSelect } from '../components/MultiSelect';
import { SearchableSelect } from '../components/SearchableSelect';
import { LimitRowsEditor, limitsToRows, limitRowsToLimits, fmtLimit, type LimitRow } from '../components/LimitRowsEditor';
import { useAuth } from '../AuthContext';

/** Groups in tree order (parent before its children) with their depth, so the list reads as organization > team. */
function treeOrder(groups: SpendGroup[]): { group: SpendGroup; depth: number }[] {
  const out: { group: SpendGroup; depth: number }[] = [];
  const ids = new Set(groups.map(g => g.id));
  const walk = (parent: string | undefined, depth: number) => {
    for (const g of groups.filter(x => (ids.has(x.parentId ?? '') ? x.parentId : undefined) === parent)) {
      out.push({ group: g, depth });
      walk(g.id, depth + 1);
    }
  };
  walk(undefined, 0);
  return out;
}

/** `groupId` and everything below it: none of these can become its parent. */
function descendantIds(groups: SpendGroup[], groupId: string): Set<string> {
  const ids = new Set([groupId]);
  for (let grew = true; grew;) {
    grew = false;
    for (const g of groups) if (g.parentId && ids.has(g.parentId) && !ids.has(g.id)) { ids.add(g.id); grew = true; }
  }
  return ids;
}

interface Draft { id?: string; name: string; description: string; parentId: string; routerIds: string[]; limits: LimitRow[] }

export function SpendGroupsPage() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const canRead = can('spend-groups:read');
  const canManage = can('spend-groups:manage');

  const [groups, setGroups] = useState<SpendGroup[]>([]);
  const [routers, setRouters] = useState<Router[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [initial, setInitial] = useState('');
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState('');
  const [confirm, setConfirm] = useState<{ message: string; onConfirm: () => void } | null>(null);

  function load() {
    return getSpendGroups()
      .then(setGroups)
      .catch((e: ApiError) => setError(e.message || t('spendGroups.errors.loadFailed')))
      .finally(() => setLoading(false));
  }

  useEffect(() => {
    if (!canRead) { setLoading(false); return; }
    load();
    // Router names are labels: a failed lookup only costs the fallback label, so it never blocks the list.
    getRouters().then(setRouters).catch(() => {});
  }, [canRead]);

  const rows = useMemo(() => treeOrder(groups), [groups]);
  const routerName = (id: string) => routers.find(r => r.id === id)?.name ?? id.slice(0, 8);

  function open(g?: SpendGroup) {
    const d: Draft = g
      ? { id: g.id, name: g.name, description: g.description ?? '', parentId: g.parentId ?? '', routerIds: g.routerIds, limits: limitsToRows(g.limits) }
      : { name: '', description: '', parentId: '', routerIds: [], limits: [] };
    setInitial(JSON.stringify(d));
    setFormError('');
    setDraft(d);
  }

  function close() {
    if (draft && JSON.stringify(draft) !== initial) {
      setConfirm({ message: t('spendGroups.form.discardConfirm'), onConfirm: () => { setConfirm(null); setDraft(null); } });
    } else setDraft(null);
  }

  async function save() {
    if (!draft) return;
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
      if (draft.id) await updateSpendGroup(draft.id, body);
      else await createSpendGroup(body);
      setDraft(null);
      await load();
    } catch (e) {
      const err = e as ApiError;
      setFormError(err.fields?.length ? err.fields.map(f => `${f.path}: ${f.message}`).join('; ') : err.message || t('spendGroups.errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  function remove(g: SpendGroup) {
    const children = groups.filter(c => c.parentId === g.id).length;
    setConfirm({
      message: t(children ? 'spendGroups.list.deleteConfirmChildren' : 'spendGroups.list.deleteConfirm', { name: g.name }),
      onConfirm: async () => {
        setConfirm(null);
        setError('');
        try { await deleteSpendGroup(g.id); await load(); }
        catch (e) { setError((e as Error).message || t('spendGroups.errors.deleteFailed')); }
      },
    });
  }

  const header = (
    <div className="page-header">
      <h1>{t('spendGroups.list.title')}</h1>
      <p>{t('spendGroups.list.subtitle')}</p>
    </div>
  );

  if (!canRead) {
    return (
      <>
        {header}
        <div className="page-body">
          <div className="empty-state"><ShieldOff size={40} /><p>{t('spendGroups.list.noPermission')}</p></div>
        </div>
      </>
    );
  }

  // Routers a group can take: plain routers not already in another group.
  const routerOptions = draft
    ? routers
      .filter(r => (!r.kind || r.kind === 'router') && !groups.some(g => g.id !== draft.id && g.routerIds.includes(r.id)))
      .map(r => ({ value: r.id, label: r.name }))
    : [];
  const blocked = draft?.id ? descendantIds(groups, draft.id) : new Set<string>();
  const parentOptions = groups.filter(g => !blocked.has(g.id)).map(g => ({ value: g.id, label: g.name }));

  return (
    <>
      {header}
      <div className="page-body">
        {error && <div className="form-error" role="alert" style={{ marginBottom: 20 }}>{error}</div>}
        {loading ? (
          <div className="loading-center"><div className="spinner" /></div>
        ) : (
          <>
            <div className="toolbar">
              <span className="toolbar-title">{t('spendGroups.list.count', { count: groups.length })}</span>
              {canManage && (
                <button className="btn btn-primary" onClick={() => open()}>
                  <Plus size={16} /> {t('spendGroups.list.newGroup')}
                </button>
              )}
            </div>

            {groups.length === 0 ? (
              <div className="empty-state"><Layers size={40} /><p>{t('spendGroups.list.empty')}</p></div>
            ) : (
              <div className="table-wrap" style={{ overflowX: 'auto' }}>
                <table style={{ minWidth: 760 }}>
                  <thead>
                    <tr>
                      <th>{t('spendGroups.list.columns.name')}</th>
                      <th>{t('spendGroups.list.columns.routers')}</th>
                      <th>{t('spendGroups.list.columns.limits')}</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map(({ group: g, depth }) => (
                      <tr key={g.id}>
                        <td style={{ maxWidth: 320, paddingLeft: 12 + depth * 20 }}>
                          <div style={{ fontWeight: 500 }}>{g.name}</div>
                          {g.description && <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: 2 }}>{g.description}</div>}
                        </td>
                        <td style={{ fontSize: '0.82rem' }}>
                          {g.routerIds.length ? g.routerIds.map(routerName).join(', ') : <span style={{ color: 'var(--text-muted)' }}>{t('spendGroups.list.noRouters')}</span>}
                        </td>
                        <td style={{ fontSize: '0.82rem' }}>
                          {g.limits.length === 0 && <span style={{ color: 'var(--text-muted)' }}>{t('spendGroups.list.noLimits')}</span>}
                          {g.limits.map((l, i) => {
                            const u = g.usage[i];
                            const reached = !!u && u.remaining <= 0;
                            return (
                              <div key={i} style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                                <span>{fmtLimit(t, l as never)}</span>
                                {u && <span style={{ color: 'var(--text-muted)' }}>{t('spendGroups.list.used', { used: u.current })}</span>}
                                {reached && <span className="badge badge-error">{t('spendGroups.list.reached')}</span>}
                              </div>
                            );
                          })}
                        </td>
                        <td>
                          {canManage && (
                            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6, alignItems: 'center' }}>
                              <button type="button" className="btn btn-sm btn-secondary" onClick={() => open(g)} aria-label={`${t('spendGroups.list.edit')} ${g.name}`}>
                                <Pencil size={14} /> {t('spendGroups.list.edit')}
                              </button>
                              <ActionMenu
                                ariaLabel={`${t('spendGroups.list.actions')} ${g.name}`}
                                items={[
                                  { key: 'delete', label: t('spendGroups.list.delete'), icon: <Trash2 size={14} />, danger: true, onSelect: () => remove(g) },
                                ]}
                              />
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
      </div>

      {draft && (
        <Drawer title={draft.id ? t('spendGroups.form.editTitle') : t('spendGroups.form.newTitle')} onClose={close}>
          <form onSubmit={e => { e.preventDefault(); void save(); }}>
            {formError && <div className="form-error" role="alert" style={{ marginBottom: 12 }}>{formError}</div>}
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
            <div className="form-group">
              <label className="form-label">{t('spendGroups.form.limits')}</label>
              <p style={{ fontSize: '0.8rem', color: 'var(--text-muted)', margin: '0 0 8px' }}>{t('spendGroups.form.limitsHint')}</p>
              <LimitRowsEditor rows={draft.limits} onChange={limits => setDraft({ ...draft, limits })} />
            </div>
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 16 }}>
              <button type="button" className="btn btn-secondary" onClick={close}>{t('common.cancel')}</button>
              <button type="submit" className="btn btn-primary" disabled={saving}>{t('spendGroups.form.save')}</button>
            </div>
          </form>
        </Drawer>
      )}
      {confirm && <ConfirmDialog message={confirm.message} onConfirm={confirm.onConfirm} onCancel={() => setConfirm(null)} />}
    </>
  );
}
