import React from 'react';
import { useTranslation } from 'react-i18next';

export type TriState = boolean | undefined;

interface TriStateToggleProps {
  /** undefined = not declared. */
  value: TriState;
  onChange: (value: TriState) => void;
  /** Accessible name of the group (what is being declared). */
  label: string;
  /** What applies when nothing is declared (built-in default), so "not declared" is never a blind choice. */
  defaultValue: boolean;
  disabled?: boolean;
}

/** Three visible states (yes / no / not declared) with the effective value and where it comes from. */
export function TriStateToggle({ value, onChange, label, defaultValue, disabled }: TriStateToggleProps) {
  const { t } = useTranslation();
  const options: { key: string; v: TriState; text: string }[] = [
    { key: 'yes', v: true, text: t('triState.yes') },
    { key: 'no', v: false, text: t('triState.no') },
    { key: 'auto', v: undefined, text: t('triState.auto') },
  ];
  return (
    <div className="tri-state">
      <div className="segmented" role="radiogroup" aria-label={label}>
        {options.map(o => (
          <button
            key={o.key}
            type="button"
            role="radio"
            aria-checked={value === o.v}
            className={`segmented-item${value === o.v ? ' is-active' : ''}`}
            disabled={disabled}
            onClick={() => onChange(o.v)}
          >
            {o.text}
          </button>
        ))}
      </div>
      <span className="tri-state-effective">
        {t('triState.effective', {
          value: (value ?? defaultValue) ? t('triState.yes') : t('triState.no'),
          source: t(`triState.source.${value === undefined ? 'default' : 'declared'}`),
        })}
      </span>
    </div>
  );
}
