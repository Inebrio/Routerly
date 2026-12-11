import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Gauge, Pencil, Plus, ShieldOff, Trash2 } from 'lucide-react';
import { Link } from 'react-router-dom';
import type { SpendLimitView } from '@routerly/shared';
import { getSpendLimits, deleteSpendLimit, type ApiError, type Limit } from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import { LimitUsageList } from '../components/LimitUsageList';
import { Pagination } from '../components/Pagination';
import { SearchableSelect } from '../components/SearchableSelect';
import { SpendHeader } from '../components/SpendHeader';
import { useAuth } from '../AuthContext';

const PAGE_SIZE = 25;
const LIST = '/dashboard/spend-limits';

/** Where an entry is edited: its own page for a spend limit, the group or model page for their ceilings. */
function editPath(e: SpendLimitView): string {
  const base = e.origin === 'limit' ? LIST : e.origin === 'group' ? '/dashboard/spend-groups' : '/dashboard/models';
  return `${base}/${encodeURIComponent(e.id)}${e.origin === 'group' ? '/edit' : ''}`;
}

export function SpendLimitsPage() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const canRead = can('spend-groups:read');
  const canManage = can('spend-groups:manage');

  const [entries, setEntries] = useState<SpendLimitView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [userId, setUserId] = useState('');
  const [modelId, setModelId] = useState('');
  const [page, setPage] = useState(1);
  const [confirm, setConfirm] = useState<{ message: string; onConfirm: () => void } | null>(null);

  function load() {
    return getSpendLimits()
      .then(setEntries)
      .catch((e: ApiError) => setError(e.message || t('spendLimits.errors.loadFailed')))
      .finally(() => setLoading(false));
  }

  useEffect(() => {
    if (!canRead) { setLoading(false); return; }
    load();
  }, [canRead]);

  /** The targets of an entry as text. A deleted one has no name: it is called what it was, never by its id. */
  function targets(e: SpendLimitView): { label: string; deleted: boolean }[] {
    const out: { label: string; deleted: boolean }[] = [];
    const add = (kind: 'user' | 'model' | 'group', name: string | undefined, deleted: boolean) =>
      // The "deleted" badge says the rest: no name, so only what it was.
      out.push({ label: name ? t(`spendLimits.target.${kind}`, { name }) : t(`spendLimits.form.${kind}`), deleted });
    if (e.userId) add('user', e.userEmail, !e.userEmail);
    if (e.modelId) add('model', e.modelId, !e.modelName);
    if (e.spendGroupId) add('group', e.spendGroupName, !e.spendGroupName);
    return out;
  }

  const uniqueOptions = (pairs: [string | undefined, string][]) =>
    [...new Map(pairs.filter((p): p is [string, string] => !!p[0]))].map(([value, label]) => ({ value, label }));
  const userOptions = uniqueOptions(entries.map(e => [e.userId, e.userEmail ?? t('spendLimits.target.userUnknown')]));
  const modelOptions = uniqueOptions(entries.map(e => [e.modelId, e.modelName ? e.modelId! : t('spendLimits.target.modelUnknown')]));

  const filtered = entries.filter(e => (!userId || e.userId === userId) && (!modelId || e.modelId === modelId));
  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const current = Math.min(page, totalPages);
  const rows = filtered.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);

  function remove(e: SpendLimitView) {
    setConfirm({
      message: t('spendLimits.list.deleteConfirm', { target: targets(e).map(x => x.label).join(', ') }),
      onConfirm: async () => {
        setConfirm(null);
        setError('');
        try { await deleteSpendLimit(e.id); await load(); }
        catch (err) { setError((err as Error).message || t('spendLimits.errors.deleteFailed')); }
      },
    });
  }

  const newButton = (
    <Link to={`${LIST}/new`} className="btn btn-primary"><Plus size={16} /> {t('spendLimits.list.newLimit')}</Link>
  );

  if (!canRead) {
    return (
      <>
        <SpendHeader />
        <div className="page-body">
          <div className="empty-state"><ShieldOff size={40} /><p>{t('spendLimits.list.noPermission')}</p></div>
        </div>
      </>
    );
  }

  return (
    <>
      <SpendHeader />
      <div className="page-body">
        <p style={{ color: 'var(--text-muted)', margin: '0 0 16px' }}>{t('spendLimits.list.subtitle')}</p>
        {error && <div className="form-error" role="alert" style={{ marginBottom: 20 }}>{error}</div>}
        {loading ? (
          <div className="loading-center"><div className="spinner" /></div>
        ) : (
          <>
            <div className="toolbar">
              <span className="toolbar-title">{t('spendLimits.list.count', { count: filtered.length })}</span>
              {entries.length > 0 && (
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  <SearchableSelect options={userOptions} value={userId} clearable style={{ minWidth: 200 }}
                    ariaLabel={t('spendLimits.list.filterUser')} placeholder={t('spendLimits.list.filterUser')}
                    onChange={v => { setUserId(v); setPage(1); }} />
                  <SearchableSelect options={modelOptions} value={modelId} clearable style={{ minWidth: 200 }}
                    ariaLabel={t('spendLimits.list.filterModel')} placeholder={t('spendLimits.list.filterModel')}
                    onChange={v => { setModelId(v); setPage(1); }} />
                </div>
              )}
              {canManage && newButton}
            </div>

            {entries.length === 0 ? (
              <EmptyState icon={<Gauge size={40} />} title={t('spendLimits.list.empty')} actions={canManage && newButton} />
            ) : filtered.length === 0 ? (
              <EmptyState compact title={t('spendLimits.list.noMatch')} />
            ) : (
              <>
                <div className="table-wrap" style={{ overflowX: 'auto' }}>
                  <table style={{ minWidth: 760 }}>
                    <thead>
                      <tr>
                        <th>{t('spendLimits.list.columns.target')}</th>
                        <th>{t('spendLimits.list.columns.origin')}</th>
                        <th>{t('spendLimits.list.columns.limits')}</th>
                        <th></th>
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map(e => {
                        const parts = targets(e);
                        const name = parts.map(x => x.label).join(', ');
                        // A model ceiling is written on the model, which takes its own permission.
                        const editable = canManage && (e.origin !== 'model' || can('model:write'));
                        return (
                          <tr key={`${e.origin}:${e.id}`}>
                            <td style={{ maxWidth: 320, overflowWrap: 'anywhere' }}>
                              <Link to={editPath(e)} style={{ fontWeight: 500, color: 'inherit' }}>
                                {parts.map(x => (
                                  <div key={x.label}>
                                    {x.label}
                                    {x.deleted && <span className="badge badge-warning" style={{ marginInlineStart: 6 }}>{t('spendLimits.list.deleted')}</span>}
                                  </div>
                                ))}
                              </Link>
                            </td>
                            <td style={{ fontSize: '0.82rem' }}>{t(`spendLimits.origin.${e.origin}`)}</td>
                            <td style={{ fontSize: '0.82rem' }}>
                              <LimitUsageList limits={e.limits as Limit[]} usage={e.usage} empty={t('spendGroups.list.noLimits')} showReset />
                            </td>
                            <td>
                              {editable && (
                                <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                                  <Link to={editPath(e)} className="btn btn-sm btn-secondary" aria-label={`${t('spendGroups.list.edit')} ${name}`}>
                                    <Pencil size={14} /> {t('spendGroups.list.edit')}
                                  </Link>
                                  {e.origin === 'limit' && (
                                    <button type="button" className="btn btn-sm btn-danger" onClick={() => remove(e)} aria-label={`${t('spendGroups.list.delete')} ${name}`}>
                                      <Trash2 size={14} /> {t('spendGroups.list.delete')}
                                    </button>
                                  )}
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                <Pagination page={current} totalPages={totalPages} onPage={setPage} />
              </>
            )}
          </>
        )}
      </div>

      {confirm && <ConfirmDialog message={confirm.message} onConfirm={confirm.onConfirm} onCancel={() => setConfirm(null)} />}
    </>
  );
}
