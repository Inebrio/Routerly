import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { AdvancedSettings } from './AdvancedSettings';

describe('AdvancedSettings', () => {
  it('is closed by default and toggles aria-expanded', () => {
    render(<AdvancedSettings><span>inner</span></AdvancedSettings>);
    const b = screen.getByRole('button', { name: 'Advanced settings' });
    expect(b).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('inner')).toBeNull();
    fireEvent.click(b);
    expect(b).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('inner')).toBeInTheDocument();
  });
  it('opens by itself when something inside needs attention', () => {
    const { rerender } = render(<AdvancedSettings><span>inner</span></AdvancedSettings>);
    expect(screen.queryByText('inner')).toBeNull();
    rerender(<AdvancedSettings forceOpen><span>inner</span></AdvancedSettings>);
    expect(screen.getByText('inner')).toBeInTheDocument();
  });
});

describe('AdvancedSettings in read-only wrappers (ROUT-879)', () => {
  it('shows its content inside a read-only ReadOnlyFieldset, which blocks clicks', async () => {
    const { ReadOnlyFieldset } = await import('./ProfileDraftControls');
    render(<ReadOnlyFieldset readOnly><AdvancedSettings><span>threshold</span></AdvancedSettings></ReadOnlyFieldset>);
    expect(screen.getByText('threshold')).toBeInTheDocument();
  });
  it('stays closed by default in an editable ReadOnlyFieldset', async () => {
    const { ReadOnlyFieldset } = await import('./ProfileDraftControls');
    render(<ReadOnlyFieldset readOnly={false}><AdvancedSettings><span>threshold</span></AdvancedSettings></ReadOnlyFieldset>);
    expect(screen.queryByText('threshold')).toBeNull();
  });
});
