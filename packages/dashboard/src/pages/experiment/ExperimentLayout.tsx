import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams, Outlet, useLocation, useOutletContext } from 'react-router-dom';
import { ArrowLeft, Settings, Key, BarChart3 } from 'lucide-react';
import { SectionTabs } from '../../components/SectionTabs';
import { getExperiment, type MaskedExperiment } from '../../api';

export function ExperimentLayout() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { id } = useParams<{ id: string }>();
  const location = useLocation();
  const isNew = !id;
  // Clone (`/new?base=<id>`): the create form starts from this experiment, minus its tokens.
  const cloneId = isNew ? new URLSearchParams(location.search).get('base') : null;

  const [experiment, setExperiment] = useState<MaskedExperiment | null>(null);
  const [cloneFrom, setCloneFrom] = useState<MaskedExperiment | null>(null);
  const [loading, setLoading] = useState(!isNew || !!cloneId);
  const [err, setErr] = useState('');

  useEffect(() => {
    const sourceId = isNew ? cloneId : id;
    if (!sourceId) return;
    setLoading(true);
    getExperiment(sourceId)
      .then(e => (isNew ? setCloneFrom(e) : setExperiment(e)))
      // A missing clone source falls back to a blank form, as the profiles clone does.
      .catch(e => { if (!isNew) setErr(e instanceof Error ? e.message : t('experiments.layout.errors.notFound')); })
      .finally(() => setLoading(false));
  }, [id, isNew, cloneId]);

  const tabs = [
    { id: 'config', label: t('experiments.layout.tabs.config'), icon: <Settings size={16} /> },
    { id: 'metrics', label: t('experiments.layout.tabs.metrics'), icon: <BarChart3 size={16} />, disabled: isNew },
    { id: 'token', label: t('experiments.layout.tabs.token'), icon: <Key size={16} />, disabled: isNew },
  ];

  if (err) {
    return (
      <div className="page-body">
        <div className="form-error">{err}</div>
        <button className="btn btn-secondary" style={{ marginTop: 16 }} onClick={() => navigate('/dashboard/routers/experiments')}>
          {t('experiments.layout.backToExperiments')}
        </button>
      </div>
    );
  }

  // On the bare `/experiments/:id` the index route renders Configuration, so the
  // last path segment is the experiment id itself. `token/new` belongs to the Token tab.
  /* v8 ignore next */
  const currentTab = location.pathname.endsWith('/token/new') ? 'token' : location.pathname.split('/').pop() || 'config';

  return (
    <>
      <div className="page-header">
        <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
          <button className="btn-icon" onClick={() => navigate('/dashboard/routers/experiments')} title={t('experiments.layout.backToExperiments')}>
            <ArrowLeft size={18} />
          </button>
          <div>
            <h1 style={{ margin: 0 }}>{isNew ? t('experiments.layout.newExperiment') : experiment?.name || t('experiments.layout.loading')}</h1>
            {!isNew && experiment && (
              <p style={{ margin: '4px 0 0 0', fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
                {t('experiments.layout.experimentId')} <span className="mono">{experiment.id}</span>
              </p>
            )}
          </div>
        </div>

        <SectionTabs label={isNew ? t('experiments.layout.newExperiment') : experiment?.name || t('experiments.layout.loading')} tabs={tabs.map(tab => ({
          to: isNew ? '#' : `/dashboard/routers/experiments/${id}/${tab.id}`,
          label: tab.label, icon: tab.icon, disabled: tab.disabled, hint: t('experiments.layout.disabledTabTitle'),
          /* v8 ignore next */
          active: currentTab === tab.id || (currentTab === id && tab.id === 'config'),
        }))} />
      </div>

      <div className="page-body" style={{ paddingTop: 32 }}>
        {loading ? (
          <div className="loading-center"><div className="spinner" /></div>
        ) : (
          <Outlet context={{ experiment, setExperiment, cloneFrom }} />
        )}
      </div>
    </>
  );
}

/** Access the experiment loaded by the layout from inside a tab. */
export function useExperiment() {
  return useOutletContext<{
    experiment: MaskedExperiment | null;
    setExperiment: React.Dispatch<React.SetStateAction<MaskedExperiment | null>>;
    cloneFrom: MaskedExperiment | null;
  }>();
}
