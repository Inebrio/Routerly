import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Checkbox } from './Checkbox';
import { FormField } from './FormField';
import { RowGrid } from './RowGrid';
import { SearchableSelect } from './SearchableSelect';
import { MultiSelect } from './MultiSelect';

describe('shared form blocks (ROUT-879)', () => {
  it('Checkbox has an accessible name and shows the indeterminate state', () => {
    const onChange = vi.fn();
    render(<Checkbox checked={false} indeterminate ariaLabel="Row 1" onChange={onChange} />);
    const box = screen.getByRole('checkbox', { name: 'Row 1' }) as HTMLInputElement;
    expect(box.indeterminate).toBe(true);
    fireEvent.click(box);
    expect(onChange).toHaveBeenCalledWith(true);
  });

  it('FormField wires label, hint and error to the control', () => {
    render(<FormField label="Window" hint="In minutes" error="Too small"><input /></FormField>);
    const input = screen.getByLabelText('Window');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAccessibleDescription('In minutes Too small');
  });

  it.each([
    ['SearchableSelect', 'combobox', <SearchableSelect options={[]} value="" onChange={() => {}} />],
    ['MultiSelect', 'button', <MultiSelect options={[]} value={[]} onChange={() => {}} />],
  ])('FormField wires label, hint and error to %s; the label moves focus to it', (_name, role, control) => {
    render(<FormField label="Window" hint="In minutes" error="Too small">{control}</FormField>);
    const box = screen.getByRole(role, { name: 'Window' });
    expect(box).toHaveAttribute('aria-invalid', 'true');
    expect(box).toHaveAccessibleDescription('In minutes Too small');
    expect(screen.getByText('Window').getAttribute('for')).toBe(box.id);
    fireEvent.click(screen.getByText('Window'));
    expect(box).toHaveFocus();
  });

  it('RowGrid shows column headers, marks missing cells and removes a row', () => {
    const onRemove = vi.fn();
    const columns = [{ label: 'Router', width: '1fr' }, { label: 'Weight', width: '80px' }];
    const { rerender } = render(<RowGrid columns={columns} rows={[{ key: 1, cells: ['a', null], onRemove }]} emptyTitle="No rows" removeLabel="Remove" />);
    expect(screen.getAllByRole('columnheader')[0]).toHaveTextContent('Router');
    expect(screen.getByText('—')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(onRemove).toHaveBeenCalled();
    rerender(<RowGrid columns={columns} rows={[]} emptyTitle="No rows" removeLabel="Remove" />);
    expect(screen.getByText('No rows')).toBeInTheDocument();
  });
});
