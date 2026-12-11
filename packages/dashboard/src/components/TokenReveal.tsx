import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Copy, Check, ArrowRight } from 'lucide-react';
import { writeToClipboard } from '../utils/clipboard';

/** A token shown once: warning, the token, copy, and the button that opens what was just created. */
export function TokenReveal({ token, openLabel, onOpen }: { token: string; openLabel: string; onOpen: () => void }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [err, setErr] = useState('');

  async function copyToken() {
    setErr('');
    try {
      await writeToClipboard(token);
      setCopied(true);
      setTimeout(/* v8 ignore next */ () => setCopied(false), 2000);
    } catch { setErr(t('routers.general.errors.copyFailed')); }
  }

  return (
    <div style={{ maxWidth: 480 }}>
      {err && <div className="form-error" role="alert" style={{ marginBottom: 16 }}>{err}</div>}
      <div style={{ display: 'flex', gap: 10, padding: '10px 14px', marginBottom: 16, background: 'color-mix(in srgb, var(--color-warning, #f59e0b) 10%, transparent)', border: '1px solid color-mix(in srgb, var(--color-warning, #f59e0b) 40%, transparent)', borderRadius: 8 }}>
        <span style={{ fontSize: '1rem', flexShrink: 0 }}>⚠️</span>
        <p style={{ margin: 0, fontSize: '0.82rem', lineHeight: 1.55, color: 'var(--text-primary)' }}>
          <strong>{t('routers.general.tokenReveal.saveNow')}</strong> {t('routers.general.tokenReveal.saveNowHint')}
        </p>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <div className="token-box" dir="ltr" style={{ flex: 1, margin: 0, wordBreak: 'break-all', fontSize: '0.8rem', minWidth: 0 }}>
          {token}
        </div>
        <button type="button" className="btn btn-secondary" onClick={copyToken} style={{ flexShrink: 0 }}>
          {copied ? <Check size={15} /> : <Copy size={15} />}
          {copied ? t('routers.general.tokenReveal.copied') : t('routers.general.tokenReveal.copy')}
        </button>
      </div>

      <button type="button" className="btn btn-primary" style={{ marginTop: 14, display: 'flex', alignItems: 'center', gap: 6 }} onClick={onOpen}>
        {openLabel} <ArrowRight size={15} />
      </button>
    </div>
  );
}
