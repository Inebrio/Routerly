import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SegmentedChoice } from './SegmentedChoice';

const options = [{ key: 'a', label: 'Alpha' }, { key: 'b', label: 'Beta' }, { key: 'c', label: 'Gamma' }] as const;

describe('SegmentedChoice', () => {
  it('marks the value, reports clicks and wraps with the arrows', async () => {
    const onChange = vi.fn();
    render(<SegmentedChoice options={[...options]} value="c" onChange={onChange} label="letters" />);
    expect(screen.getByRole('radiogroup', { name: 'letters' })).toBeTruthy();
    expect(screen.getByRole('radio', { name: 'Gamma' }).getAttribute('aria-checked')).toBe('true');
    await userEvent.setup().click(screen.getByRole('radio', { name: 'Alpha' }));
    expect(onChange).toHaveBeenLastCalledWith('a');
    screen.getByRole('radio', { name: 'Gamma' }).focus();
    await userEvent.setup().keyboard('{ArrowRight}');
    expect(onChange).toHaveBeenLastCalledWith('a');
  });
  it('is inert when disabled', async () => {
    const onChange = vi.fn();
    render(<SegmentedChoice options={[...options]} value="a" onChange={onChange} label="letters" disabled />);
    await userEvent.setup().click(screen.getByRole('radio', { name: 'Beta' }));
    expect(onChange).not.toHaveBeenCalled();
  });
  it('with nothing chosen keeps the first choice reachable by Tab and starts the arrows from the ends', async () => {
    const onChange = vi.fn();
    render(<SegmentedChoice<string> options={[...options]} value="" onChange={onChange} label="letters" />);
    const radios = screen.getAllByRole('radio');
    expect(radios.map(r => r.getAttribute('aria-checked'))).toEqual(['false', 'false', 'false']);
    expect(radios.map(r => r.tabIndex)).toEqual([0, -1, -1]);
    radios[0]!.focus();
    await userEvent.setup().keyboard('{ArrowLeft}');
    expect(onChange).toHaveBeenLastCalledWith('c');
    await userEvent.setup().keyboard('{ArrowRight}');
    expect(onChange).toHaveBeenLastCalledWith('a');
  });
});
