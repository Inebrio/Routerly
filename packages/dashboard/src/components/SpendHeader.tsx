import { useTranslation } from 'react-i18next';
import { SectionTabs } from './SectionTabs';

/** Title and the two tabs (one URL each) shared by the Spend groups and Spend limits lists. */
export function SpendHeader() {
  const { t } = useTranslation();
  return (
    <div className="page-header">
      <h1>{t('spendGroups.list.title')}</h1>
      <SectionTabs label={t('spendGroups.list.title')} tabs={[
        { to: '/dashboard/spend-groups', end: true, label: t('spendLimits.tabs.groups') },
        { to: '/dashboard/spend-limits', end: true, label: t('spendLimits.tabs.limits') },
      ]} />
    </div>
  );
}
