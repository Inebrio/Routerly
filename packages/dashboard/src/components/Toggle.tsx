import React from 'react';

interface ToggleProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Visible label; it is also the accessible name. */
  label: React.ReactNode;
  disabled?: boolean;
  /** Secondary line under the label. */
  hint?: React.ReactNode;
  testId?: string;
}

/** One boolean: native checkbox exposed as a switch (keyboard, accessible name and state for free). */
export function Toggle({ checked, onChange, label, disabled, hint, testId }: ToggleProps) {
  return (
    <label className={`toggle${disabled ? ' is-disabled' : ''}`}>
      <input
        type="checkbox"
        role="switch"
        className="toggle-input"
        data-testid={testId}
        checked={checked}
        disabled={disabled}
        onChange={e => onChange(e.target.checked)}
      />
      <span className="toggle-track" aria-hidden="true" />
      <span className="toggle-text">
        {label}
        {hint && <span className="toggle-hint">{hint}</span>}
      </span>
    </label>
  );
}
