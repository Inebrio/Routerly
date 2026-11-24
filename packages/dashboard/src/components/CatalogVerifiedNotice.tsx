import { useTranslation } from 'react-i18next';

/**
 * Told wherever the provider catalog is used (import, sync, discovery): it lists only verified models.
 * `dates` = `verified.at` of the verified models shown; with none and a `provider`, says that provider has no verified model yet.
 */
export default function CatalogVerifiedNotice({ dates, provider }: { dates: Array<string | undefined>; provider?: string | undefined }) {
  const { t, i18n } = useTranslation();
  const latest = dates.filter((d): d is string => !!d).sort().pop();
  const text = latest
    ? t('catalog.verifiedNotice', { date: new Date(latest).toLocaleDateString(i18n.language) })
    : provider ? t('catalog.noVerified', { provider }) : t('catalog.verifiedNotice', { date: '—' });
  return <div className="notice-info" role="note" style={{ marginBottom: 16 }}>{text}</div>;
}
