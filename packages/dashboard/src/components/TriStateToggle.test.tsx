import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TriStateToggle } from './TriStateToggle';

const labels = { unset: 'Not declared', yes: 'Yes', no: 'No' };

describe('TriStateToggle', () => {
  it('marks the current value and reports clicks', async () => {
    const onChange = vi.fn();
    render(<TriStateToggle value={true} onChange={onChange} label="tools" labels={labels} />);
    expect(screen.getByRole('radiogroup', { name: 'tools' })).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Yes' }).getAttribute('aria-checked')).toBe('true');
    await userEvent.setup().click(screen.getByRole('radio', { name: 'No' }));
    expect(onChange).toHaveBeenCalledWith(false);
    await userEvent.setup().click(screen.getByRole('radio', { name: 'Not declared' }));
    expect(onChange).toHaveBeenLastCalledWith(undefined);
  });

  it('moves with the arrow keys and wraps around', async () => {
    const onChange = vi.fn();
    render(<TriStateToggle value={false} onChange={onChange} label="tools" labels={labels} />);
    screen.getByRole('radio', { name: 'No' }).focus();
    await userEvent.setup().keyboard('{ArrowRight}');
    expect(onChange).toHaveBeenCalledWith(undefined);
  });

  it('is inert when disabled', async () => {
    const onChange = vi.fn();
    render(<TriStateToggle value={undefined} onChange={onChange} label="tools" labels={labels} disabled />);
    await userEvent.setup().click(screen.getByRole('radio', { name: 'Yes' }));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('binary: only Yes and No, and No is the absent value (a saved decision model reloads as No)', async () => {
    const onChange = vi.fn();
    render(<TriStateToggle value={undefined} onChange={onChange} label="decision" labels={labels} binary />);
    expect(screen.queryByRole('radio', { name: 'Not declared' })).toBeNull();
    expect(screen.getByRole('radio', { name: 'No' }).getAttribute('aria-checked')).toBe('true');
    await userEvent.setup().click(screen.getByRole('radio', { name: 'Yes' }));
    expect(onChange).toHaveBeenCalledWith(true);
    await userEvent.setup().click(screen.getByRole('radio', { name: 'No' }));
    expect(onChange).toHaveBeenLastCalledWith(undefined);
  });

  it('binary: the default No is neutral like Not declared, not the red of an explicit No', () => {
    render(<TriStateToggle value={undefined} onChange={vi.fn()} label="decision" labels={labels} binary />);
    const no = screen.getByRole('radio', { name: 'No' });
    expect(no.className).toContain('is-unset');
    expect(no.className).not.toContain('is-no');
  });
});
