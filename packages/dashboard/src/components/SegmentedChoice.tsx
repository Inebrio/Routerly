import React from 'react';

export interface SegmentedOption<K extends string> {
  key: K;
  label: string;
  /** Extra modifier on the active item (e.g. `is-no`, `is-unset`). */
  tone?: string;
}

interface SegmentedChoiceProps<K extends string> {
  options: SegmentedOption<K>[];
  /** Omitted when nothing is chosen yet: no radio is checked, no preselection. */
  value?: K | undefined;
  onChange: (key: K) => void;
  /** Accessible name of the group (the visible label of the row). Omitted inside a FormField, which wires its own label. */
  label?: string;
  disabled?: boolean | undefined;
  className?: string | undefined;
  // Wiring injected by FormField (ROUT-1266): forwarded to the group so the label, hint and error reach it.
  id?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean | undefined;
}

/** One choice among a few, as a segmented control: radio group with arrow-key navigation. */
export function SegmentedChoice<K extends string>({ options, value, onChange, label, disabled, className, id, 'aria-labelledby': labelledBy, 'aria-describedby': describedBy, 'aria-invalid': ariaInvalid }: SegmentedChoiceProps<K>) {
  const activeIdx = options.findIndex(o => o.key === value);
  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step || disabled) return;
    e.preventDefault();
    // Nothing chosen yet: the arrows start from the first or the last choice.
    const idx = activeIdx < 0 ? (step > 0 ? 0 : options.length - 1) : (activeIdx + step + options.length) % options.length;
    onChange(options[idx]!.key);
    e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[idx]?.focus();
  }
  return (
    <div
      className={`segmented${className ? ` ${className}` : ''}`}
      role="radiogroup"
      id={id}
      aria-label={labelledBy ? undefined : label}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      aria-invalid={ariaInvalid}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      onFocus={(e) => {
        // A FormField label click focuses the group (tabIndex -1): pass it to the chosen or the first segment.
        if (e.target === e.currentTarget && !disabled) {
          e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[activeIdx < 0 ? 0 : activeIdx]?.focus();
        }
      }}
    >
      {options.map((o, i) => {
        const active = o.key === value;
        // With no choice yet the first one takes the Tab stop, so the group stays reachable by keyboard.
        const tabStop = active || (activeIdx < 0 && i === 0);
        return (
          <button
            key={o.key}
            type="button"
            role="radio"
            aria-checked={active}
            tabIndex={tabStop ? 0 : -1}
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
