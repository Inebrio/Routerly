import { useTranslation } from 'react-i18next';
import type { Model } from '../api';
import { useProviderDescriptors } from '../hooks/useProviderLabels';

/**
 * Told wherever a decision model is configured: the text of requests and responses is sent to a third party.
 * `viaChat`: a chat provider answers (not TypeSafe), so the model replies through chat and its confidence is self-declared.
 */
export default function DecisionEgressNotice({ viaChat }: { viaChat?: boolean }) {
  const { t } = useTranslation();
  return <div className="notice-info" role="note">{t(viaChat ? 'decision.egressNoticeViaChat' : 'decision.egressNotice')}</div>;
}

/**
 * The notice of a decision-model picker, following the chosen models (ROUT-1016): a chat model declared decision
 * (e.g. a local Ollama) gets the via-chat notice, which is true wherever it runs. Every other case (a native decision
 * provider such as TypeSafe, an unknown id, models or descriptors not loaded, an empty list) keeps the third-party one.
 */
export function DecisionEgressNoticeFor({ models, ids }: { models: Model[] | undefined; ids: string[] }) {
  const descriptors = useProviderDescriptors();
  const viaChat = (id: string) => {
    const provider = models?.find(m => m.id === id)?.provider;
    const d = provider === undefined ? undefined : descriptors?.find(x => x.id === provider);
    return d !== undefined && d.nativeCapabilities.decision !== true;
  };
  const kinds = new Set(ids.length === 0 ? [false] : ids.map(viaChat));
  return (
    <>
      {kinds.has(false) && <DecisionEgressNotice />}
      {kinds.has(true) && <div style={{ marginTop: kinds.has(false) ? 8 : 0 }}><DecisionEgressNotice viaChat /></div>}
    </>
  );
}
