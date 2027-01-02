import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { cloneExperiment, getExperiments, type ApiError, type MaskedExperiment } from '../../api';
import { useAuth } from '../../AuthContext';
import { ClonePage } from '../../components/ClonePage';

/** Copy of an experiment (`routers/experiments/new/clone?base=<id>`): the service copies the configuration and issues a new token. */
export function ExperimentClonePage() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const baseId = useSearchParams()[0].get('base') ?? '';
  const [experiments, setExperiments] = useState<MaskedExperiment[] | null>(null);
  const [loadErr, setLoadErr] = useState('');

  useEffect(() => {
    getExperiments().then(setExperiments).catch((e: ApiError) => setLoadErr(e.message || t('clone.loadFailed')));
  }, [t]);

  const source = experiments?.find(e => e.id === baseId);
  const common = {
    backPath: '/dashboard/routers/experiments', backTitle: t('experiments.layout.backToExperiments'),
    openPath: (id: string) => `/dashboard/routers/experiments/${id}`, openLabel: t('experiments.clone.goToExperiment'),
    sourceGoneCode: 'experiment_not_found',
  };

  if (!experiments && !loadErr) return <div className="loading-center"><div className="spinner" /></div>;
  if (!source) {
    return <ClonePage {...common} sourceName="" takenNames={[]} onClone={() => Promise.reject(new Error())}
      fatal={loadErr ? t('clone.loadFailed') : t('clone.sourceGone')} />;
  }

  return (
    <ClonePage
      {...common}
      sourceName={source.name}
      takenNames={experiments!.map(e => e.name)}
      missingPermission={can('experiments:manage') ? undefined : 'experiments:manage'}
      notice={t('experiments.clone.notice')}
      onClone={name => cloneExperiment(source.id, { name })}
    />
  );
}
