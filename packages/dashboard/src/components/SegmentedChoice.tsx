import React from 'react';

export interface SegmentedOption<K extends string> {
  key: K;
  label: string;
  /** Extra modifier on the active item (e.g. `is-no`, `is-unset`). */
  tone?: string;
}

interface SegmentedChoiceProps<K extends string> {
  options: SegmentedOption<K>[];
  value: K;
  onChange: (key: K) => void;
  /** Accessible name of the group (the visible label of the row). */
  label: string;
  disabled?: boolean | undefined;
  className?: string | undefined;
}

/** One choice among a few, as a segmented control: radio group with arrow-key navigation. */
export function SegmentedChoice<K extends string>({ options, value, onChange, label, disabled, className }: SegmentedChoiceProps<K>) {
  const activeIdx = options.findIndex(o => o.key === value);
  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step || disabled) return;
    e.preventDefault();
    const idx = (activeIdx + step + options.length) % options.length;
    onChange(options[idx]!.key);
    e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[idx]?.focus();
  }
  return (
    <div className={`segmented${className ? ` ${className}` : ''}`} role="radiogroup" aria-label={label} onKeyDown={onKeyDown}>
      {options.map(o => {
        const active = o.key === value;
        return (
          <button
            key={o.key}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={active ? 0 : -1}
            className={`segmented-item${active ? ' is-active' : ''}${active && o.tone ? ` ${o.tone}` : ''}`}
            disabled={disabled}
            onClick={() => onChange(o.key)}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
