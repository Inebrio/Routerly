import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SegmentedChoice } from './SegmentedChoice';
import { FormField } from './FormField';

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

  // ROUT-1266: the value is optional (no preselection) and the aria wiring of FormField is forwarded to the group.
  it('takes no value: no radio is checked and the value prop stays optional', () => {
    const onChange = vi.fn();
    render(<SegmentedChoice options={[...options]} onChange={onChange} label="letters" />);
    const radios = screen.getAllByRole('radio');
    expect(radios.map(r => r.getAttribute('aria-checked'))).toEqual(['false', 'false', 'false']);
    expect(radios.map(r => r.tabIndex)).toEqual([0, -1, -1]);
  });

  it('inside a FormField the group carries the id, the accessible name, the hint and the error wiring', () => {
    render(
      <FormField label="letters" hint="pick one" error="a choice is required">
        <SegmentedChoice options={[...options]} onChange={() => {}} />
      </FormField>,
    );
    const group = screen.getByRole('radiogroup', { name: 'letters' });
    const label = screen.getByText('letters') as HTMLLabelElement;
    expect(group).toHaveAttribute('id', label.htmlFor);
    expect(group).toHaveAttribute('aria-labelledby', label.id);
    expect(group).toHaveAttribute('aria-describedby', `${label.id.replace(/-label$/, '')}-hint ${label.id.replace(/-label$/, '')}-error`);
    expect(group).toHaveAttribute('aria-invalid', 'true');
  });

  it('a click on the FormField label focuses the first segment when nothing is chosen', () => {
    render(
      <FormField label="letters">
        <SegmentedChoice options={[...options]} onChange={() => {}} />
      </FormField>,
    );
    fireEvent.click(screen.getByText('letters'));
    expect(document.activeElement).toBe(screen.getAllByRole('radio')[0]);
  });
});
