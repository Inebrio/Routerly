import { describe, it, expect, vi } from 'vitest';
import { useState } from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import i18n from 'i18next';
import { LimitRowsEditor, fmtLimit, limitsToRows, type LimitRow } from './LimitRowsEditor';

function Form({ onSubmit }: { onSubmit: () => void }) {
  const [rows, setRows] = useState<LimitRow[]>(limitsToRows([{ metric: 'calls', windowType: 'rolling', rollingAmount: 10, rollingUnit: 'minute', value: 5 }]));
  return (
    <form onSubmit={e => { e.preventDefault(); onSubmit(); }}>
      <LimitRowsEditor rows={rows} metrics={['calls']} onChange={setRows} />
      <button type="submit">Save</button>
    </form>
  );
}

describe('LimitRowsEditor validation (ROUT-828)', () => {
  it.each(['0', ''])('a max count of "%s" blocks the save and says why, instead of dropping the row', async typed => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<Form onSubmit={onSubmit} />);
    const max = screen.getByLabelText('Max count');
    await user.clear(max);
    if (typed) await user.type(max, typed);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a number greater than 0, or remove the limit.');
    await user.clear(max);
    await user.type(max, '3');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSubmit).toHaveBeenCalledOnce();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('a rolling window of 0 blocks the save', async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<Form onSubmit={onSubmit} />);
    const every = screen.getByLabelText('Every');
    await user.clear(every);
    await user.type(every, '0');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a whole number greater than 0.');
  });

  it('a rolling window reads with the plural of the language', () => {
    const t = i18n.t.bind(i18n);
    expect(fmtLimit(t, { metric: 'calls', windowType: 'rolling', rollingAmount: 10, rollingUnit: 'minute', value: 50 })).toBe('50 calls every 10 minutes');
    expect(fmtLimit(t, { metric: 'calls', windowType: 'rolling', rollingAmount: 1, rollingUnit: 'hour', value: 2 })).toBe('2 calls every 1 hour');
  });

  it('a cost limit reads as money with the shared formatter', () => {
    const t = i18n.t.bind(i18n);
    expect(fmtLimit(t, { metric: 'cost', windowType: 'rolling', rollingAmount: 1, rollingUnit: 'hour', value: 0.5 })).toBe('$0.50 every 1 hour');
  });
});
