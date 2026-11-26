import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';

/**
 * Set by read-only wrappers (ReadOnlyFieldset and the like), which block clicks: the section then shows its
 * content open, so whoever can only read still sees thresholds and parameters (ROUT-879).
 */
export const ReadOnlyContext = createContext(false);

interface AdvancedSettingsProps {
  children: ReactNode;
  /** Opens by itself (and stays openable) when something inside needs attention: an error, a custom value. */
  forceOpen?: boolean;
  defaultOpen?: boolean;
  testId?: string;
}

/**
 * The one "Advanced settings" section (ROUT-865): closed by default, for secondary options only. Never holds
 * content the user must read or an action they need every day (DESIGN: less is better).
 */
export function AdvancedSettings({ children, forceOpen = false, defaultOpen = false, testId = 'advanced-settings' }: AdvancedSettingsProps) {
  const { t } = useTranslation();
  const readOnly = useContext(ReadOnlyContext);
  const [openState, setOpen] = useState(defaultOpen || forceOpen);
  useEffect(() => { if (forceOpen) setOpen(true); }, [forceOpen]);
  const open = openState || readOnly;
  return (
    <div data-testid={testId} style={{ marginTop: 24, borderTop: '1px solid var(--border)', paddingTop: 12 }}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={`${testId}-body`}
        onClick={() => setOpen(v => !v)}
        style={{ display: 'flex', alignItems: 'center', gap: 5, background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', fontSize: '0.82rem', fontWeight: 500, padding: '2px 0', userSelect: 'none' }}
      >
        <ChevronDown size={15} style={{ transform: open ? 'rotate(180deg)' : 'rotate(0deg)', transition: 'transform 0.2s ease' }} />
        {t('common.advancedSettings')}
      </button>
      {open && <div id={`${testId}-body`} style={{ marginTop: 16 }}>{children}</div>}
    </div>
  );
}
