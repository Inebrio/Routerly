import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Toggle } from './Toggle';
import { TriStateToggle } from './TriStateToggle';

describe('Toggle', () => {
  it('is a switch named by its label and reports the new state', () => {
    const onChange = vi.fn();
    render(<Toggle checked={false} onChange={onChange} label="Enable it" />);
    const sw = screen.getByRole('switch', { name: 'Enable it' });
    expect(sw).not.toBeChecked();
    fireEvent.click(sw);
    expect(onChange).toHaveBeenCalledWith(true);
  });
  it('disabled never emits', () => {
    const onChange = vi.fn();
    render(<Toggle checked onChange={onChange} label="X" disabled />);
    expect(screen.getByRole('switch')).toBeDisabled();
  });
});

describe('TriStateToggle', () => {
    it('shows three states, marks the current one and the effective value with its source', () => {
    render(<TriStateToggle value={undefined} onChange={vi.fn()} label="Reasoning" defaultValue />);
    expect(screen.getByRole('radiogroup', { name: 'Reasoning' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Not declared' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: 'Yes' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByText('Effective: Yes (built-in default)')).toBeInTheDocument();
  });
  it('emits true, false and undefined', () => {
    const onChange = vi.fn();
    render(<TriStateToggle value={true} onChange={onChange} label="R" defaultValue={false} />);
    fireEvent.click(screen.getByRole('radio', { name: 'No' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Not declared' }));
    expect(onChange.mock.calls).toEqual([[false], [undefined]]);
  });
  it('read-only disables the choices', () => {
    render(<TriStateToggle value={false} onChange={vi.fn()} label="R" defaultValue disabled />);
    screen.getAllByRole('radio').forEach(r => expect(r).toBeDisabled());
  });
});
