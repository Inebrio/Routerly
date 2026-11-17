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
