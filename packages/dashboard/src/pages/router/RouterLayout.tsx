import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams, Outlet, Link, useLocation } from 'react-router-dom';
import { ArrowLeft, Settings, Route, Users, FileText, Key, Shield, Gauge, Minimize2, PenLine, LayoutDashboard, Shuffle, SlidersHorizontal, Plug, Copy } from 'lucide-react';
import { useAuth } from '../../AuthContext';
import { getRouters, type Router, type RouterKind } from '../../api';
import { SectionTabs } from '../../components/SectionTabs';
import { EffectiveProfiles } from '../../components/EffectivePolicies';

export function RouterLayout() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { can } = useAuth();
  const { id } = useParams<{ id: string }>();
  const location = useLocation();
  const isNew = !id;
  // 'routers/new/router' | 'routers/new/orchestrator' | 'routers/new/passthrough'
  const newKind = isNew ? (location.pathname.split('/').pop() as RouterKind) : undefined;

  const [router, setRouter] = useState<Router | null>(null);
  const [loading, setLoading] = useState(!isNew);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (isNew) return;
    setLoading(true);
    getRouters()
      .then(ps => {
        const found = ps.find(p => p.id === id);
        if (found) setRouter(found);
        else setErr(t('routers.layout.notFound'));
      })
      .catch(e => setErr(e.message))
      .finally(() => setLoading(false));
  }, [id, isNew]);

  // After a revision conflict (ROUT-1254): read the stored router again and remount the tab (key), so its form
  // starts from the current data. A failed read leaves the tab as it is and says so above it.
  const [mountKey, setMountKey] = useState(0);
  const [reloadErr, setReloadErr] = useState('');
  const reloadRouter = useCallback(async () => {
    setReloadErr('');
    try {
      const found = (await getRouters()).find(p => p.id === id);
      if (!found) { setErr(t('routers.layout.notFound')); return; }
      setRouter(found);
      setMountKey(k => k + 1);
    } catch {
      setReloadErr(t('common.revisionConflict.reloadFailed'));
    }
  }, [id, t]);

  const tabs = [
    // Dashboard is the router landing page; a new router has no traffic yet,
    // so it starts on General instead.
    ...(isNew ? [] : [{ id: 'dashboard', label: t('routers.layout.tabs.dashboard'), icon: <LayoutDashboard size={16} /> }]),
    { id: 'general', label: t('routers.layout.tabs.general'), icon: <Settings size={16} /> },
    ...(router?.kind === 'orchestrator' ? [{ id: 'orchestrator', label: t('routers.layout.tabs.orchestrator'), icon: <Shuffle size={16} /> }] : []),
    { id: 'routing', label: t('routers.layout.tabs.routing'), icon: <Route size={16} />, disabled: isNew },
    ...(router?.kind === 'router' ? [{ id: 'call-config', label: t('routers.layout.tabs.callConfig'), icon: <SlidersHorizontal size={16} /> }] : []),
    { id: 'optimizer', label: t('routers.layout.tabs.optimizer'), icon: <Gauge size={16} />, disabled: isNew },
    ...(router?.kind === 'router' && can('optimizers:read') ? [{ id: 'compactor', label: t('routers.layout.tabs.compactor'), icon: <Minimize2 size={16} /> }] : []),
    ...(router?.kind === 'router' && can('optimizers:read') ? [{ id: 'rewrite', label: t('routers.layout.tabs.rewrite'), icon: <PenLine size={16} /> }] : []),
    { id: 'security', label: t('routers.layout.tabs.security'), icon: <Shield size={16} />, disabled: isNew },
    { id: 'token', label: t('routers.layout.tabs.token'), icon: <Key size={16} />, disabled: isNew },
    { id: 'users', label: t('routers.layout.tabs.users'), icon: <Users size={16} />, disabled: isNew },
    // Connect is the last tab, at the far right (Carlo decision 25/11, ROUT-883).
    { id: 'connect', label: t('routers.layout.tabs.connect'), icon: <Plug size={16} />, disabled: isNew },
  ];

  if (err && !isNew) {
    return (
      <div className="page-body">
        <div className="form-error">{err}</div>
        <button className="btn btn-secondary" style={{ marginTop: 16 }} onClick={() => navigate('/dashboard/routers')}>
          {t('routers.layout.backToRouters')}
        </button>
      </div>
    );
  }

  // Determine current active tab from URL. On the bare `/routers/:id` the index
  // route renders Dashboard, so the last path segment is the router id itself.
  /* v8 ignore next */
  const currentTab = location.pathname.split('/').pop() || 'dashboard';
  const landingTab = isNew ? 'general' : 'dashboard';

  return (
    <>
      <div className="page-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, paddingBottom: 24 }}>
          <button className="btn-icon" onClick={() => navigate('/dashboard/routers')} title={t('routers.layout.backToRoutersTitle')}>
            <ArrowLeft size={18} />
          </button>
          <div>
            <h1 style={{ margin: 0 }}>
              {isNew
                ? (newKind === 'orchestrator' ? t('routers.list.newOrchestrator')
                    : newKind === 'passthrough' ? t('routers.list.newPassthrough')
                    : t('routers.layout.newRouter'))
                : router?.name || t('routers.layout.loading')}
            </h1>
            {!isNew && router && (
              <p style={{ margin: '4px 0 0 0', fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
                {t('routers.layout.routerId')} <span className="mono">{router.id}</span>
              </p>
            )}
            {!isNew && router?.effectiveRouting && <EffectiveProfiles eff={router.effectiveRouting} className="text-secondary" />}
          </div>
          {!isNew && (
            <div style={{ marginLeft: 'auto', display: 'flex', gap: 8 }}>
              {can('router:write') && (
                <Link className="btn btn-secondary" to={`/dashboard/routers/new/clone?base=${id}`}><Copy size={16} /> {t('routers.layout.clone')}</Link>
              )}
              {can('report:read') && (
                <Link className="btn btn-secondary" to={`/dashboard/usage?router=${id}`}><FileText size={16} /> {t('app.nav.usage')}</Link>
              )}
            </div>
          )}
        </div>

        <SectionTabs label={t('app.nav.routers')} tabs={tabs.map(tab => ({
          to: isNew ? '#' : `/dashboard/routers/${id}/${tab.id}`, label: tab.label, icon: tab.icon,
          disabled: tab.disabled, hint: t('routers.layout.saveFirstHint'),
          /* v8 ignore next */
          active: currentTab === tab.id || (currentTab === id && tab.id === landingTab),
        }))} />
      </div>

      <div className="page-body" style={{ paddingTop: 32 }}>
        {loading ? (
          <div className="loading-center"><div className="spinner" /></div>
        ) : (
          <>
            {reloadErr && <div className="form-error" role="alert" style={{ marginBottom: 16 }}>{reloadErr}</div>}
            <Outlet key={mountKey} context={{ router, setRouter, reloadRouter }} />
          </>
        )}
      </div>
    </>
  );
}

// Custom hook to access router context inside tabs
import { useOutletContext } from 'react-router-dom';
export function useRouter() {
  return useOutletContext<{
    router: Router | null;
    setRouter: React.Dispatch<React.SetStateAction<Router | null>>;
    /** Reads the router again and remounts the tab: the way out of a revision conflict. */
    reloadRouter: () => Promise<void>;
  }>();
}
