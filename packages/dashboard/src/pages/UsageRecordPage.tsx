import { useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowLeft } from 'lucide-react';
import { UsageCallBody, usageCallTitle } from '../components/UsageCallBody';
import { useUsageCall } from '../hooks/useUsageCall';

/**
 * A call on its own page (ROUT-855): the address to share or open from outside the Usage list. From the list the
 * same content opens in a side panel (ROUT-991).
 */
export function UsageRecordPage() {
  const { t } = useTranslation();
  const { id = '' } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { view, routers, experiments, retry } = useUsageCall(id, recordId => navigate(`/dashboard/usage/${recordId}`, { replace: true }));
  const { title, sub } = usageCallTitle(t, view);

  return (
    <>
      <div className="page-header" style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
        <button className="btn btn-secondary btn-sm" onClick={() => navigate(-1)} style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          <ArrowLeft size={14} /> {t('usage.record.back')}
        </button>
        <div>
          <h1 style={{ margin: 0 }}>{title}</h1>
          {sub && <p style={{ margin: 0 }}>{sub}</p>}
        </div>
      </div>
      <div className="page-body">
        <UsageCallBody id={id} view={view} routers={routers} experiments={experiments} onRetry={retry} />
      </div>
    </>
  );
}
