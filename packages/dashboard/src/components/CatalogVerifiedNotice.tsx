import { useTranslation } from 'react-i18next';

/** The one place that says what a catalog proposal means; proposing a model is a visible link, not a bare URL. */
export const PROPOSE_URL = 'https://github.com/Inebrio/Routerly-Providers/issues/new';

/**
 * Told wherever the provider catalog is used (import, sync, discovery, provider page): it lists only verified models.
 * `dates` = `verified.at` of the verified models shown. With none: a `provider` says that provider has none yet,
 * otherwise the catalog as a whole has none (typical of a custom repository without stamps).
 */
export default function CatalogVerifiedNotice({ dates, provider }: { dates: Array<string | undefined>; provider?: string | undefined }) {
  const { t, i18n } = useTranslation();
  const latest = dates.filter((d): d is string => !!d).sort().pop();
  const text = latest
    ? t('catalog.verifiedNotice', { date: new Date(latest).toLocaleDateString(i18n.language, { timeZone: 'UTC' }) })
    : provider ? t('catalog.noVerified', { provider }) : t('catalog.noneVerified');
  return (
    <div className="notice-info" role="note" style={{ marginBottom: 16 }}>
      {text} <a href={PROPOSE_URL} target="_blank" rel="noopener noreferrer">{t('catalog.propose')}</a>
    </div>
  );
}
