import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { SortableList, moveItem } from './SortableList';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string, o?: { n?: number }) => (o?.n ? `${k}#${o.n}` : k) }) }));

describe('moveItem', () => {
  it('moves, clamps and keeps identity on no-op', () => {
    expect(moveItem(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
    const same = ['a', 'b'];
    expect(moveItem(same, 0, 0)).toBe(same);
    expect(moveItem(same, 0, 5)).toBe(same);
  });
});

describe('SortableList', () => {
  const render3 = (onChange = vi.fn(), disabled = false) => {
    render(<SortableList items={['a', 'b', 'c']} getKey={x => x} onChange={onChange} disabled={disabled} ariaLabel="rules" renderItem={x => <span>{x}</span>} />);
    return onChange;
  };

  it('moves with the keyboard buttons; first up and last down are disabled', () => {
    const onChange = render3();
    expect((screen.getByLabelText('common.sortable.moveUp#1') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByLabelText('common.sortable.moveDown#3') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('common.sortable.moveDown#1'));
    expect(onChange).toHaveBeenCalledWith(['b', 'a', 'c']);
    fireEvent.click(screen.getByLabelText('common.sortable.moveUp#3'));
    expect(onChange).toHaveBeenLastCalledWith(['a', 'c', 'b']);
  });

  it('reorders by dragging the handle of one row onto another', () => {
    const onChange = render3();
    const rows = screen.getAllByRole('listitem');
    fireEvent.mouseDown(rows[0]!.querySelector('.sortable-handle')!);
    fireEvent.dragOver(rows[2]!);
    fireEvent.drop(rows[2]!);
    expect(onChange).toHaveBeenCalledWith(['b', 'c', 'a']);
  });

  it('disabled: buttons are disabled and a drag does nothing', () => {
    const onChange = render3(vi.fn(), true);
    expect((screen.getByLabelText('common.sortable.moveDown#1') as HTMLButtonElement).disabled).toBe(true);
    const rows = screen.getAllByRole('listitem');
    fireEvent.mouseDown(rows[0]!.querySelector('.sortable-handle')!);
    fireEvent.drop(rows[2]!);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('SortableList drag and focus', () => {
  it('a drag starts with a private data type (Firefox needs data; text is not inserted in fields)', () => {
    render(<SortableList items={['a', 'b']} getKey={x => x} onChange={vi.fn()} ariaLabel="rules" renderItem={x => <span>{x}</span>} />);
    const rows = screen.getAllByRole('listitem');
    fireEvent.mouseDown(rows[0]!.querySelector('.sortable-handle')!);
    expect(rows[0]!.getAttribute('draggable')).toBe('true');
    const dataTransfer = { effectAllowed: '', setData: vi.fn() };
    fireEvent.dragStart(rows[0]!, { dataTransfer });
    expect(dataTransfer.setData).toHaveBeenCalledWith('application/x-routerly-sortable', '0');
  });

  it('a press on the handle released elsewhere stops the row being draggable', () => {
    render(<SortableList items={['a', 'b']} getKey={x => x} onChange={vi.fn()} ariaLabel="rules" renderItem={x => <span>{x}</span>} />);
    const rows = screen.getAllByRole('listitem');
    fireEvent.mouseDown(rows[0]!.querySelector('.sortable-handle')!);
    expect(rows[0]!.getAttribute('draggable')).toBe('true');
    fireEvent.mouseUp(window);
    expect(rows[0]!.getAttribute('draggable')).toBe('false');
  });

  it('a drag from a nested element does not set the data of the row', () => {
    render(<SortableList items={['a', 'b']} getKey={x => x} onChange={vi.fn()} ariaLabel="rules" renderItem={x => <span>{x}</span>} />);
    const rows = screen.getAllByRole('listitem');
    fireEvent.mouseDown(rows[0]!.querySelector('.sortable-handle')!);
    const dataTransfer = { effectAllowed: '', setData: vi.fn() };
    fireEvent.dragStart(rows[0]!.querySelector('span:not(.sortable-handle)')!, { dataTransfer });
    expect(dataTransfer.setData).not.toHaveBeenCalled();
  });

  it('after a move button the focus follows the moved row (opposite button when the first is disabled)', () => {
    const onChange = vi.fn();
    const { rerender } = render(<SortableList items={['a', 'b', 'c']} getKey={x => x} onChange={onChange} ariaLabel="rules" renderItem={x => <span>{x}</span>} />);
    fireEvent.click(screen.getByLabelText('common.sortable.moveDown#1'));
    expect(onChange).toHaveBeenCalledWith(['b', 'a', 'c']);
    rerender(<SortableList items={['b', 'a', 'c']} getKey={x => x} onChange={onChange} ariaLabel="rules" renderItem={x => <span>{x}</span>} />);
    // Row 'a' is now at position 2: its "down" button is enabled and keeps the focus.
    expect(document.activeElement).toBe(screen.getByLabelText('common.sortable.moveDown#2'));
    fireEvent.click(screen.getByLabelText('common.sortable.moveUp#2'));
    rerender(<SortableList items={['a', 'b', 'c']} getKey={x => x} onChange={onChange} ariaLabel="rules" renderItem={x => <span>{x}</span>} />);
    // Row 'a' is first now: "up" is disabled, the focus goes to "down" of the same row.
    expect(document.activeElement).toBe(screen.getByLabelText('common.sortable.moveDown#1'));
  });

  it('rowClassName adds a class to the row that needs its own layout', () => {
    render(<SortableList items={['a', 'b']} getKey={x => x} onChange={vi.fn()} ariaLabel="rules" renderItem={x => <span>{x}</span>} rowClassName={x => (x === 'b' ? 'centered' : undefined)} />);
    const rows = screen.getAllByRole('listitem');
    expect(rows[0]!.classList.contains('centered')).toBe(false);
    expect(rows[1]!.classList.contains('centered')).toBe(true);
  });
});
