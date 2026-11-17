import { useTranslation } from 'react-i18next';

/** Told wherever a decision-model provider is configured: the text of requests and responses is sent to that third party. */
export default function DecisionEgressNotice() {
  const { t } = useTranslation();
  return <div className="notice-info" role="note">{t('decision.egressNotice')}</div>;
}
