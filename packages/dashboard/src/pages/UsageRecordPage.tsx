import { useLocation, useNavigate, useParams } from 'react-router-dom';
import { useEffect, useState } from 'react'; // useState still used for record/routers/loading state
import { useTranslation } from 'react-i18next';
import { ArrowLeft } from 'lucide-react';
import { getRouters, getUsageRecord, type Router, type UsageRecord } from '../api';
import { UsageRecordDetail } from '../components/UsageRecordDetail';

export function UsageRecordPage() {
  const { t } = useTranslation();
  const { id } = useParams<{ id: string }>();
  const location = useLocation();
  const navigate = useNavigate();

  const stateRecord = (location.state as { record?: UsageRecord } | null)?.record;

  const [record, setRecord] = useState<UsageRecord | undefined>(stateRecord);
  const [routers, setRouters] = useState<Router[]>([]);
  const [loadingRecord, setLoadingRecord] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    getRouters().then(setRouters).catch(console.error);
  }, []);

  useEffect(() => {
    if (!id) return;
    setLoadingRecord(true);
    getUsageRecord(id)
      .then(setRecord)
      .catch(e => setLoadError(e instanceof Error ? e.message : t('usage.record.errors.loadFailed')))
      .finally(() => setLoadingRecord(false));
  }, [id]);

  const BackBtn = () => (
    <button
      className="btn btn-secondary btn-sm"
      onClick={() => navigate(-1)}
      style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}
    >
      <ArrowLeft size={14} /> {t('usage.record.back')}
    </button>
  );

  if (loadingRecord) {
    return (
      <>
        <div className="page-header" style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
          <BackBtn />
          <h1 style={{ margin: 0 }}>{t('usage.record.title')}</h1>
        </div>
        <div className="page-body"><div className="loading-center"><div className="spinner" /></div></div>
      </>
    );
  }

  if (loadError || !record) {
    return (
      <>
        <div className="page-header" style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
          <BackBtn />
          <h1 style={{ margin: 0 }}>{t('usage.record.notFoundTitle')}</h1>
        </div>
        <div className="page-body">
          <div className="empty-state">
            <p>{loadError ?? t('usage.record.notFoundBody', { id })}</p>
          </div>
        </div>
      </>
    );
  }

  return (
    <>
      <div className="page-header" style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
        <BackBtn />
        <div>
          <h1 style={{ margin: 0 }}>{t('usage.record.title')}</h1>
          <p style={{ margin: 0 }}>{new Date(record.timestamp).toLocaleString()}</p>
        </div>
      </div>

      <div className="page-body">
        <UsageRecordDetail record={record} routers={routers} />
      </div>
    </>
  );
}
