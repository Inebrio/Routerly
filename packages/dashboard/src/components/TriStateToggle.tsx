import React from 'react';

export type TriState = boolean | undefined;

interface TriStateToggleProps {
  value: TriState;
  onChange: (value: TriState) => void;
  /** Accessible name of the group (the visible label of the row). */
  label: string;
  labels: { unset: string; yes: string; no: string };
  disabled?: boolean;
  /** Only Yes / No, with No stored as absent and shown neutral: for a flag where "not declared" and "no" mean the same (decision). */
  binary?: boolean;
}

const TRI_OPTIONS: Array<{ key: 'unset' | 'yes' | 'no'; value: TriState }> = [
  { key: 'unset', value: undefined },
  { key: 'yes', value: true },
  { key: 'no', value: false },
];
const BINARY_OPTIONS: Array<{ key: 'unset' | 'yes' | 'no'; value: TriState }> = [
  { key: 'yes', value: true },
  { key: 'no', value: undefined },
];

/** Yes / No / Not declared in one segmented control: radio group with arrow-key navigation. */
export function TriStateToggle({ value, onChange, label, labels, disabled, binary }: TriStateToggleProps) {
  const OPTIONS = binary ? BINARY_OPTIONS : TRI_OPTIONS;
  const activeIdx = OPTIONS.findIndex(o => o.value === value);
  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step || disabled) return;
    e.preventDefault();
    const next = OPTIONS[(activeIdx + step + OPTIONS.length) % OPTIONS.length]!;
    onChange(next.value);
    (e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[OPTIONS.indexOf(next)])?.focus();
  }
  return (
    <div className={`segmented${binary ? ' segmented-binary' : ''}`} role="radiogroup" aria-label={label} onKeyDown={onKeyDown}>
      {OPTIONS.map(o => (
        <button
          key={o.key}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          tabIndex={o.value === value ? 0 : -1}
          className={`segmented-item${o.value === value ? ' is-active' : ''}${o.value === value && o.key !== 'yes' ? ` is-${o.value === undefined ? 'unset' : 'no'}` : ''}`}
          disabled={disabled}
          onClick={() => onChange(o.value)}
        >
          {labels[o.key]}
        </button>
      ))}
    </div>
  );
}
