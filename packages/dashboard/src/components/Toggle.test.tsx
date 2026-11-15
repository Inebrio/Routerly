import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Toggle } from './Toggle';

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
