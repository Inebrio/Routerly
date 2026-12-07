import { useTranslation } from 'react-i18next';

/**
 * Told wherever a decision model is configured: the text of requests and responses is sent to a third party.
 * `viaChat`: a chat provider answers (not TypeSafe), so the model replies through chat and its confidence is self-declared.
 */
export default function DecisionEgressNotice({ viaChat }: { viaChat?: boolean }) {
  const { t } = useTranslation();
  return <div className="notice-info" role="note">{t(viaChat ? 'decision.egressNoticeViaChat' : 'decision.egressNotice')}</div>;
}
