import type { ReactNode } from 'react';

/** Shared checkbox for table rows and sets of 2-3 options (a single yes/no is a Toggle). */
export function Checkbox({ checked, onChange, label, disabled, indeterminate, ariaLabel, testId }: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label?: ReactNode;
  disabled?: boolean;
  indeterminate?: boolean;
  /** Required when there is no visible label (row selection). */
  ariaLabel?: string;
  testId?: string;
}) {
  return (
    <label className={`checkbox${disabled ? ' is-disabled' : ''}`}>
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        aria-label={ariaLabel}
        data-testid={testId}
        ref={el => { if (el) el.indeterminate = !!indeterminate && !checked; }}
        onChange={e => onChange(e.target.checked)}
      />
      {label}
    </label>
  );
}
