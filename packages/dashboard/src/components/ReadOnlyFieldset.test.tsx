import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { ReadOnlyFieldset } from './ProfileDraftControls';
import { SearchableSelect } from './SearchableSelect';
import { MultiSelect } from './MultiSelect';
import { SortableList } from './SortableList';

const options = [{ value: 'a', label: 'Alpha' }, { value: 'b', label: 'Beta' }];

describe('ReadOnlyFieldset (RLY-644)', () => {
  it('keeps the content available to assistive technology: nothing is inert', () => {
    const { container } = render(<ReadOnlyFieldset readOnly><p>policy text</p></ReadOnlyFieldset>);
    expect(container.querySelector('[inert]')).toBeNull();
    expect(container.querySelector('fieldset')).toBeDisabled();
  });

  it('leaves a SearchableSelect readable and reachable, but it does not open', () => {
    const onChange = vi.fn();
    render(<ReadOnlyFieldset readOnly><SearchableSelect ariaLabel="scope" options={options} value="a" onChange={onChange} clearable /></ReadOnlyFieldset>);
    const box = screen.getByRole('combobox', { name: 'scope' });
    expect(box).toHaveTextContent('Alpha');
    expect(box).toHaveAttribute('tabindex', '0');
    expect(box).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(box);
    fireEvent.keyDown(box, { key: 'Enter' });
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('keeps a read-only SearchableSelect reachable when the caller also disables it', () => {
    render(<ReadOnlyFieldset readOnly><SearchableSelect ariaLabel="scope" options={options} value="a" onChange={vi.fn()} disabled /></ReadOnlyFieldset>);
    expect(screen.getByRole('combobox')).toHaveAttribute('tabindex', '0');
  });

  it('leaves a MultiSelect readable and reachable, but its values cannot be changed', () => {
    const onChange = vi.fn();
    render(<ReadOnlyFieldset readOnly><MultiSelect ariaLabel="kinds" options={options} value={['a']} onChange={onChange} /></ReadOnlyFieldset>);
    const box = screen.getByRole('group', { name: 'kinds' });
    expect(box).toHaveTextContent('Alpha');
    expect(box).toHaveAttribute('tabindex', '0');
    expect(box).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(box);
    fireEvent.keyDown(box, { key: 'Enter' });
    fireEvent.click(screen.getByText('Alpha'));
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('does not let a SortableList be reordered', () => {
    const { container } = render(<ReadOnlyFieldset readOnly><SortableList items={['a', 'b']} getKey={x => x} onChange={vi.fn()} ariaLabel="rules" renderItem={x => <span>{x}</span>} /></ReadOnlyFieldset>);
    fireEvent.mouseDown(container.querySelector('.sortable-handle')!);
    expect(container.querySelector('[draggable="true"]')).toBeNull();
  });
});
