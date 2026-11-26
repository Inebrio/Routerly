import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HeaderRowsEditor } from './HeaderRowsEditor';

describe('HeaderRowsEditor', () => {
  it('locks the name of a stored row, adds and removes rows', async () => {
    const onChange = vi.fn();
    render(<HeaderRowsEditor rows={[{ name: 'Authorization', value: '', stored: true }]} onChange={onChange} />);
    expect(screen.getByLabelText('Header name')).toHaveProperty('disabled', true);
    expect(screen.getByLabelText('Header value')).toHaveProperty('type', 'password');
    await userEvent.click(screen.getByRole('button', { name: /Add header/ }));
    expect(onChange.mock.calls[0]![0]).toHaveLength(2);
    await userEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(onChange.mock.calls[1]![0]).toEqual([]);
  });

  it('read-only: no buttons', () => {
    render(<HeaderRowsEditor rows={[]} onChange={() => {}} readOnly />);
    expect(screen.queryByRole('button')).toBeNull();
  });
});
