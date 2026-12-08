import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, Copy } from 'lucide-react';
import { writeToClipboard } from '../utils/clipboard';

/** The button that copies a text, with its confirmation. A failure is reported to the caller, which shows it. */
export function CopyButton({ text, onError, small }: { text: string; onError: (message: string) => void; small?: boolean }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  async function handleCopy() {
    onError('');
    try {
      await writeToClipboard(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      onError(t('common.copyBlock.copyErrorHint'));
    }
  }

  return (
    <button type="button" className={`btn btn-secondary${small ? ' btn-sm' : ''}`} onClick={handleCopy} style={{ flexShrink: 0 }}>
      {copied ? <Check size={14} /> : <Copy size={14} />}
      {copied ? t('common.copyBlock.copiedLabel') : t('common.copyBlock.copyLabel')}
    </button>
  );
}
