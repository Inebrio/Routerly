import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { FeatureSwitch } from './FeatureSwitch';

const props = {
  heading: <label className="form-label">Optimizers</label>,
  description: <p>Reduce prompt tokens.</p>,
  label: 'Enable optimizers',
  offNote: 'Off: nothing runs.',
  testId: 'feature-switch',
};

describe('FeatureSwitch (ROUT-923)', () => {
  it('on: shows the switch and no off note', () => {
    render(<FeatureSwitch {...props} checked onChange={() => {}} />);
    expect(screen.getByTestId('feature-switch')).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: 'Enable optimizers' })).toBeChecked();
    expect(screen.queryByText('Off: nothing runs.')).not.toBeInTheDocument();
  });

  it('off: shows the note next to the switch', () => {
    render(<FeatureSwitch {...props} checked={false} onChange={() => {}} />);
    expect(screen.getByRole('switch', { name: 'Enable optimizers' })).not.toBeChecked();
    expect(screen.getByText('Off: nothing runs.')).toBeInTheDocument();
  });

  it('reports the new value on click', () => {
    const onChange = vi.fn();
    render(<FeatureSwitch {...props} checked={false} onChange={onChange} />);
    fireEvent.click(screen.getByRole('switch', { name: 'Enable optimizers' }));
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('disabled: the switch is visible and cannot be changed', () => {
    const onChange = vi.fn();
    render(<FeatureSwitch {...props} checked disabled onChange={onChange} />);
    expect(screen.getByRole('switch', { name: 'Enable optimizers' })).toBeDisabled();
  });
});
