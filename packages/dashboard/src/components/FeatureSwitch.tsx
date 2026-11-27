import React from 'react';
import { Toggle } from './Toggle';

interface FeatureSwitchProps {
  /** Heading of the block (a form label, optionally with a badge). */
  heading: React.ReactNode;
  /** One-line description under the heading, when the heading alone is not enough. */
  description?: React.ReactNode;
  /** Label of the switch; also its accessible name. */
  label: React.ReactNode;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
  /** Shown while the switch is off, in place of the tab body. */
  offNote: React.ReactNode;
  testId?: string;
}

/**
 * The on/off switch at the head of a router tab that can be switched off (ROUT-900, ROUT-923):
 * heading, optional description, one toggle and, while off, a note. The tab decides what its body
 * shows and how it saves. Call settings, Compactor, Rewrite, Optimizer and Security use it too, so the five look alike.
 */
export function FeatureSwitch({ heading, description, label, checked, disabled, onChange, offNote, testId }: FeatureSwitchProps) {
  return (
    <div className="form-group" data-testid={testId}>
      {heading}
      {description}
      <Toggle checked={checked} disabled={disabled ?? false} label={label} onChange={onChange} />
      {!checked && <div className="call-config-off">{offNote}</div>}
    </div>
  );
}
