import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Pencil, ShieldOff, Trash2 } from 'lucide-react';
import { getSpendGroups, getRouters, deleteSpendGroup, type ApiError, type Router, type SpendGroup } from '../api';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import { SpendGroupTrend } from '../components/SpendGroupTrend';
import { useAuth } from '../AuthContext';
import { deleteGroupMessage } from './SpendGroupsPage';

const LIST = '/dashboard/spend-groups';

/** One spend group, read-only (`/spend-groups/:id`): its spend trend, then what it contains. Editing is the form page (`/spend-groups/:id/edit`). */
export function SpendGroupDetailPage() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const navigate = useNavigate();
  const { id = '' } = useParams<{ id: string }>();
  const canRead = can('spend-groups:read');
  const canManage = can('spend-groups:manage');
  const canRouters = can('router:read');

  const [groups, setGroups] = useState<SpendGroup[]>([]);
  const [routers, setRouters] = useState<Router[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);

  useEffect(() => {
    if (!canRead) { setLoading(false); return; }
    let live = true;
    setLoading(true);
    // Router names are labels: a failed lookup only costs the fallback label, so it never blocks the page.
    if (canRouters) getRouters().then(rs => live && setRouters(rs)).catch(() => {});
    getSpendGroups()
      .then(list => live && setGroups(list))
      .catch((e: ApiError) => live && setLoadError(e.message || t('spendGroups.errors.loadFailed')))
      .finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [id, canRead, canRouters]);

  const group = groups.find(g => g.id === id);
  const header = (title: string, description?: string) => (
    <div className="page-header">
      <Link to={LIST} className="btn-icon" style={{ marginBottom: 16, display: 'inline-flex', padding: 4, width: 'fit-content' }}>
        <ArrowLeft size={16} /><span style={{ marginInlineStart: 6, fontSize: '0.8rem', fontWeight: 500 }}>{t('spendGroups.form.back')}</span>
      </Link>
      <h1>{title}</h1>
      {description && <p>{description}</p>}
    </div>
  );

  if (!canRead) {
    return (
      <>
        {header(t('spendGroups.list.title'))}
        <div className="page-body"><div className="empty-state"><ShieldOff size={40} /><p>{t('spendGroups.list.noPermission')}</p></div></div>
      </>
    );
  }
  if (loading) return <div className="page-body"><div className="loading-center"><div className="spinner" /></div></div>;
  if (!group) {
    return (
      <>
        {header(t('spendGroups.list.title'))}
        <div className="page-body">
          {loadError
            ? <div className="form-error" role="alert">{loadError}</div>
            : <EmptyState title={t('spendGroups.form.notFound')} actions={<Link to={LIST} className="btn btn-primary">{t('spendGroups.form.back')}</Link>} />}
        </div>
      </>
    );
  }

  const parent = groups.find(g => g.id === group.parentId);
  const children = groups.filter(g => g.parentId === group.id);
  const hasRouters = (g: SpendGroup): boolean => g.routerIds.length > 0 || groups.some(c => c.parentId === g.id && hasRouters(c));
  // A router the reader cannot see (no router:read, not assigned, failed lookup) is counted, never shown as its id.
  const routerNames = group.routerIds.flatMap(r => routers.find(x => x.id === r) ?? []);
  const unnamed = group.routerIds.length - routerNames.length;
  const muted = { color: 'var(--text-muted)' };
  const groupLink = (g: SpendGroup) => <Link to={`${LIST}/${encodeURIComponent(g.id)}`} className="inline-link">{g.name}</Link>;
  const section = (title: string, body: React.ReactNode) => (
    <section className="card" aria-label={title} style={{ marginBottom: 16, fontSize: '0.85rem' }}>
      <h2 className="card-title">{title}</h2>
      {body}
    </section>
  );

  async function remove(groupId: string) {
    setConfirm(false);
    setError('');
    try { await deleteSpendGroup(groupId); navigate(LIST); }
    catch (e) { setError((e as Error).message || t('spendGroups.errors.deleteFailed')); }
  }

  return (
    <>
      {header(group.name, group.description)}
      <div className="page-body" style={{ maxWidth: 1100 }}>
        {error && <div className="form-error" role="alert" style={{ marginBottom: 20 }}>{error}</div>}
        <SpendGroupTrend key={group.id} group={group} hasRouters={hasRouters(group)} actions={canManage && <>
          <Link to={`${LIST}/${encodeURIComponent(group.id)}/edit`} className="btn btn-secondary"><Pencil size={14} /> {t('spendGroups.list.edit')}</Link>
          <button type="button" className="btn btn-danger" onClick={() => setConfirm(true)}><Trash2 size={14} /> {t('spendGroups.list.delete')}</button>
        </>} />
        {!!group.affectedSpendLimits && <p style={{ ...muted, margin: '0 0 16px', fontSize: '0.85rem' }}>{t('spendGroups.detail.spendLimits', { count: group.affectedSpendLimits })}</p>}
        {section(t('spendGroups.form.routers'), group.routerIds.length
          ? <>
              {routerNames.map(r => <div key={r.id}>{r.name}</div>)}
              {unnamed > 0 && <div>{t('routers.list.count', { count: unnamed })}</div>}
            </>
          : <span style={muted}>{t('spendGroups.list.noRouters')}</span>)}
        {section(t('spendGroups.form.parent'), parent ? groupLink(parent) : <span style={muted}>{t('spendGroups.form.parentNone')}</span>)}
        {section(t('spendGroups.detail.children'), children.length
          ? children.map(c => <div key={c.id}>{groupLink(c)}</div>)
          : <span style={muted}>{t('spendGroups.detail.noChildren')}</span>)}
      </div>
      {confirm && <ConfirmDialog message={deleteGroupMessage(t, group, groups)} onConfirm={() => void remove(group.id)} onCancel={() => setConfirm(false)} />}
    </>
  );
}
