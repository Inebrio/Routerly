import { useEffect, useMemo, useState } from 'react';
import { useTranslation, Trans } from 'react-i18next';
import type { TFunction } from 'i18next';
import { Plus, Pencil, Trash2, ShieldOff, Layers, BarChart3 } from 'lucide-react';
import { Link } from 'react-router-dom';
import { EmptyState } from '../components/EmptyState';
import {
  getSpendGroups, getRouters, deleteSpendGroup,
  type ApiError, type Limit, type Router, type SpendGroup,
} from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { LimitUsageList } from '../components/LimitUsageList';
import { useAuth } from '../AuthContext';
import { SpendHeader } from '../components/SpendHeader';
import { CollapsibleGuide } from '../components/CollapsibleGuide';
import { useRowLink } from '../hooks/useRowLink';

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

/** The delete confirmation, shared with the group page: child groups move up, spend limits naming it lose effect. */
export function deleteGroupMessage(t: TFunction, g: SpendGroup, groups: SpendGroup[]): string {
  const children = groups.some(c => c.parentId === g.id);
  return [
    t(children ? 'spendGroups.list.deleteConfirmChildren' : 'spendGroups.list.deleteConfirm', { name: g.name }),
    ...(g.affectedSpendLimits ? [t('spendGroups.list.deleteOrphans', { count: g.affectedSpendLimits })] : []),
  ].join(' ');
}

/** Names of a group's routers; those the reader cannot see (permission, scope, failed lookup) are counted, never shown as ids. */
export function routerLabels(t: TFunction, ids: string[], routers: Router[]): string[] {
  const names = ids.flatMap(id => routers.find(r => r.id === id)?.name ?? []);
  const unnamed = ids.length - names.length;
  return unnamed ? [...names, t('routers.list.count', { count: unnamed })] : names;
}

export function SpendGroupsPage() {
  const { t } = useTranslation();
  const { can, user } = useAuth();
  const canRead = can('spend-groups:read');
  const canManage = can('spend-groups:manage');

  const [groups, setGroups] = useState<SpendGroup[]>([]);
  const [routers, setRouters] = useState<Router[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const rowLink = useRowLink();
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

  function remove(g: SpendGroup) {
    setConfirm({
      message: deleteGroupMessage(t, g, groups),
      onConfirm: async () => {
        setConfirm(null);
        setError('');
        try { await deleteSpendGroup(g.id); await load(); }
        catch (e) { setError((e as Error).message || t('spendGroups.errors.deleteFailed')); }
      },
    });
  }

  const header = <SpendHeader />;

  const intro = (
    <CollapsibleGuide storageKey={`lr-spend-groups-guide:${user?.id ?? 'anonymous'}`} title={t('spendGroups.list.intro.title')}>
      <p style={{ margin: '0 0 8px', fontSize: '0.88rem' }}>{t('spendGroups.list.intro.body')}</p>
      <ol style={{ margin: 0, paddingLeft: 20, fontSize: '0.85rem', color: 'var(--text-muted)' }}>
        {(['create', 'assign', 'limit', 'watch'] as const).map(k => <li key={k}><Trans i18nKey={`spendGroups.list.intro.steps.${k}`} components={{ usageLink: can('report:read') ? <Link to="/dashboard/usage" className="inline-link" /> : <span /> }} /></li>)}
      </ol>
    </CollapsibleGuide>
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

  return (
    <>
      {header}
      <div className="page-body">
        <p style={{ color: 'var(--text-muted)', margin: '0 0 16px' }}>{t('spendGroups.list.subtitle')}</p>
        {intro}
        {error && <div className="form-error" role="alert" style={{ marginBottom: 20 }}>{error}</div>}
        {loading ? (
          <div className="loading-center"><div className="spinner" /></div>
        ) : (
          <>
            <div className="toolbar">
              <span className="toolbar-title">{t('spendGroups.list.count', { count: groups.length })}</span>
              {canManage && (
                <Link to="/dashboard/spend-groups/new" className="btn btn-primary">
                  <Plus size={16} /> {t('spendGroups.list.newGroup')}
                </Link>
              )}
            </div>

            {groups.length === 0 ? (
              <EmptyState
                icon={<Layers size={40} />}
                title={t('spendGroups.list.empty')}
                actions={canManage && (
                  <Link to="/dashboard/spend-groups/new" className="btn btn-primary">
                    <Plus size={16} /> {t('spendGroups.list.emptyAction')}
                  </Link>
                )}
              />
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
                      <tr key={g.id} {...rowLink(`/dashboard/spend-groups/${encodeURIComponent(g.id)}`)}>
                        <td style={{ maxWidth: 320, paddingLeft: 12 + depth * 20 }}>
                          <Link to={`/dashboard/spend-groups/${encodeURIComponent(g.id)}`} style={{ fontWeight: 500, color: 'inherit' }}>{g.name}</Link>
                          {g.description && <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: 2 }}>{g.description}</div>}
                        </td>
                        <td style={{ fontSize: '0.82rem' }}>
                          {g.routerIds.length ? routerLabels(t, g.routerIds, routers).join(', ') : <span style={{ color: 'var(--text-muted)' }}>{t('spendGroups.list.noRouters')}</span>}
                        </td>
                        <td style={{ fontSize: '0.82rem' }}>
                          <LimitUsageList limits={g.limits as Limit[]} usage={g.usage} empty={t('spendGroups.list.noLimits')} />
                        </td>
                        <td>
                          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                            <Link to={`/dashboard/spend-groups/${encodeURIComponent(g.id)}`} className="btn btn-sm btn-secondary" aria-label={`${t('spendGroups.list.trend')} ${g.name}`}>
                              <BarChart3 size={14} /> {t('spendGroups.list.trend')}
                            </Link>
                            {canManage && <>
                              <Link to={`/dashboard/spend-groups/${encodeURIComponent(g.id)}/edit`} className="btn btn-sm btn-secondary" aria-label={`${t('spendGroups.list.edit')} ${g.name}`}>
                                <Pencil size={14} /> {t('spendGroups.list.edit')}
                              </Link>
                              <button type="button" className="btn btn-sm btn-danger" onClick={() => remove(g)} aria-label={`${t('spendGroups.list.delete')} ${g.name}`}>
                                <Trash2 size={14} /> {t('spendGroups.list.delete')}
                              </button>
                            </>}
                          </div>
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

      {confirm && <ConfirmDialog message={confirm.message} onConfirm={confirm.onConfirm} onCancel={() => setConfirm(null)} />}
    </>
  );
}
