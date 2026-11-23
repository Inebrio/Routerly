import { useTranslation } from 'react-i18next';

/** Told wherever the provider catalog is used (import, sync, discovery): it lists only verified models. `dates` = `verified.at` of the models shown. */
export default function CatalogVerifiedNotice({ dates }: { dates: Array<string | undefined> }) {
  const { t, i18n } = useTranslation();
  const latest = dates.filter((d): d is string => !!d).sort().pop();
  const date = latest ? new Date(latest).toLocaleDateString(i18n.language) : '—';
  return <div className="notice-info" role="note" style={{ marginBottom: 16 }}>{t('catalog.verifiedNotice', { date })}</div>;
}
