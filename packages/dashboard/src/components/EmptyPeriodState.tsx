import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { CalendarX } from 'lucide-react';
import { EmptyState } from './EmptyState';
import type { AllTimeActivity } from '../hooks/useAllTimeActivity';

/** Nothing in the chosen period, but the history says there were requests: widen the period or open Usage. */
export function EmptyPeriodState({ activity, onShowAll }: { activity: AllTimeActivity; onShowAll: () => void }) {
  const { t, i18n } = useTranslation();
  const date = activity.lastAt && !Number.isNaN(Date.parse(activity.lastAt))
    ? new Date(activity.lastAt).toLocaleDateString(i18n.language, { year: 'numeric', month: 'long', day: 'numeric' })
    : null;
  return (
    <EmptyState
      icon={<CalendarX size={40} />}
      title={t('common.emptyDashboard.periodTitle')}
      description={date ? t('common.emptyDashboard.periodDescDate', { date }) : t('common.emptyDashboard.periodDescGeneric')}
      actions={<>
        <button type="button" className="btn btn-primary" onClick={onShowAll}>{t('common.emptyDashboard.showAll')}</button>
        <Link className="btn btn-secondary" to="/dashboard/usage">{t('common.emptyDashboard.openUsage')}</Link>
      </>}
    />
  );
}
