import { useEffect, useMemo, useState } from 'react';
import { useTranslation, Trans } from 'react-i18next';
import { Plus, Pencil, Trash2, ShieldOff, Layers } from 'lucide-react';
import { Link } from 'react-router-dom';
import { EmptyState } from '../components/EmptyState';
import {
  getSpendGroups, getRouters, deleteSpendGroup,
  type ApiError, type Router, type SpendGroup,
} from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { fmtLimit } from '../components/LimitRowsEditor';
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

/** Cost is money (never the raw float of the usage log); counts are grouped numbers. */
export function fmtUsed(metric: string, n: number): string {
  return metric === 'cost'
    ? `$${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`
    : n.toLocaleString();
}

export function SpendGroupsPage() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const canRead = can('spend-groups:read');
  const canManage = can('spend-groups:manage');

  const [groups, setGroups] = useState<SpendGroup[]>([]);
  const [routers, setRouters] = useState<Router[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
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

  const intro = (
    <section className="card" style={{ marginBottom: 20 }} aria-labelledby="spend-groups-intro">
      <h2 id="spend-groups-intro" style={{ fontSize: '1rem', margin: '0 0 6px' }}>{t('spendGroups.list.intro.title')}</h2>
      <p style={{ margin: '0 0 8px', fontSize: '0.88rem' }}>{t('spendGroups.list.intro.body')}</p>
      <ol style={{ margin: 0, paddingLeft: 20, fontSize: '0.85rem', color: 'var(--text-muted)' }}>
        {(['create', 'assign', 'limit', 'watch'] as const).map(k => <li key={k}><Trans i18nKey={`spendGroups.list.intro.steps.${k}`} components={{ usageLink: can('report:read') ? <Link to="/dashboard/usage" className="inline-link" /> : <span /> }} /></li>)}
      </ol>
    </section>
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
                      <tr key={g.id}>
                        <td style={{ maxWidth: 320, paddingLeft: 12 + depth * 20 }}>
                          <Link to={`/dashboard/spend-groups/${encodeURIComponent(g.id)}`} style={{ fontWeight: 500, color: 'inherit' }}>{g.name}</Link>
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
                                {u && <span style={{ color: 'var(--text-muted)' }}>{t('spendGroups.list.used', { used: fmtUsed(l.metric, u.current) })}</span>}
                                {reached && <span className="badge badge-error">{t('spendGroups.list.reached')}</span>}
                              </div>
                            );
                          })}
                        </td>
                        <td>
                          {canManage && (
                            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                              <Link to={`/dashboard/spend-groups/${encodeURIComponent(g.id)}`} className="btn btn-sm btn-secondary" aria-label={`${t('spendGroups.list.edit')} ${g.name}`}>
                                <Pencil size={14} /> {t('spendGroups.list.edit')}
                              </Link>
                              <button type="button" className="btn btn-sm btn-danger" onClick={() => remove(g)} aria-label={`${t('spendGroups.list.delete')} ${g.name}`}>
                                <Trash2 size={14} /> {t('spendGroups.list.delete')}
                              </button>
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

      {confirm && <ConfirmDialog message={confirm.message} onConfirm={confirm.onConfirm} onCancel={() => setConfirm(null)} />}
    </>
  );
}
