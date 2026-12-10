import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { EMPTY_LIMIT_ROW, LIMIT_METRIC_OPTIONS, PERIOD_OPTIONS, LimitRowsEditor, findFreeCombo, fmtLimit, limitRowsToLimits, limitToRow, limitsToRows, rowKey, rowToLimit } from './LimitRowsEditor';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('./SearchableSelect', () => ({
  SearchableSelect: ({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: { value: string; label: string }[] }) =>
    <select value={value} onChange={e => onChange(e.target.value)}>{options.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}</select>,
}));

describe('limit row conversion', () => {
  it('converts period and rolling limits, filtering incomplete values', () => {
    const period = { ...EMPTY_LIMIT_ROW, metric: 'calls' as const, value: '12' };
    const rolling = { ...EMPTY_LIMIT_ROW, metric: 'input_tokens' as const, windowType: 'rolling' as const, rollingAmount: '', value: '123.5' };
    expect(rowKey(period)).toBe('calls|period|monthly');
    expect(rowKey(rolling)).toBe('input_tokens|rolling||hour');
    expect(rowToLimit(period)).toEqual({ metric: 'calls', windowType: 'period', period: 'monthly', value: 12 });
    expect(rowToLimit(rolling)).toEqual({ metric: 'input_tokens', windowType: 'rolling', rollingAmount: 1, rollingUnit: 'hour', value: 123.5 });
    expect(limitRowsToLimits([period, { ...period, value: '' }, { ...period, value: 'bad' }, rolling])).toHaveLength(2);
    expect(limitsToRows(undefined)).toEqual([]);
  });

  it('supports current and legacy periods and missing rolling settings', () => {
    expect(limitToRow({ metric: 'cost', value: 3, windowType: 'period', period: 'weekly' }).period).toBe('weekly');
    expect(limitToRow({ metric: 'cost', value: 3, window: 'day' } as never).period).toBe('daily');
    expect(limitToRow({ metric: 'cost', value: 3, window: 'unknown' } as never).period).toBe('monthly');
    expect(limitToRow({ metric: 'calls', value: 9, windowType: 'rolling' } as never)).toMatchObject({ rollingAmount: '24', rollingUnit: 'hour' });
  });

  it('finds a free metric and period or reports all combinations used', () => {
    const rows = LIMIT_METRIC_OPTIONS.flatMap(m => PERIOD_OPTIONS.map(p => ({ ...EMPTY_LIMIT_ROW, metric: m.value, period: p.value })));
    expect(findFreeCombo([])).toMatchObject({ metric: 'cost', period: 'hourly' });
    expect(findFreeCombo(rows)).toBeNull();
  });

  it('formats all metrics for fixed and rolling windows', () => {
    const t = ((key: string, options?: Record<string, unknown>) => key + JSON.stringify(options ?? {})) as never;
    for (const metric of ['cost', 'calls', 'input_tokens', 'output_tokens', 'total_tokens'] as const) {
      expect(fmtLimit(t, { metric, value: 7, windowType: 'period', period: 'daily' })).toContain('perPeriod');
      expect(fmtLimit(t, { metric, value: 7, windowType: 'rolling', rollingAmount: 2, rollingUnit: 'hour' })).toContain('everyRolling');
    }
    expect(fmtLimit(t, { metric: 'calls', value: 3, windowType: 'rolling' } as never)).toContain('everyRolling');
  });
});

describe('limit editor interactions', () => {
  it('adds the first unused limit and removes a row', () => {
    const onChange = vi.fn();
    const { rerender } = render(<LimitRowsEditor rows={[]} onChange={onChange} />);
    expect(screen.getByText('common.limitRows.noLimits')).toBeTruthy();
    fireEvent.click(screen.getByText('common.limitRows.addLimit'));
    expect(onChange).toHaveBeenLastCalledWith([expect.objectContaining({ metric: 'cost', period: 'hourly' })]);
    rerender(<LimitRowsEditor rows={[{ ...EMPTY_LIMIT_ROW, value: '10' }]} onChange={onChange} />);
    fireEvent.click(screen.getAllByRole('button')[0]!);
    expect(onChange).toHaveBeenLastCalledWith([]);
  });

  it('updates metric, window type, period and values', () => {
    const onChange = vi.fn();
    const row = { ...EMPTY_LIMIT_ROW, value: '10' };
    const { rerender } = render(<LimitRowsEditor rows={[row]} onChange={onChange} />);
    const selects = screen.getAllByRole('combobox');
    fireEvent.change(selects[0]!, { target: { value: 'calls' } });
    expect(onChange).toHaveBeenLastCalledWith([expect.objectContaining({ metric: 'calls' })]);
    fireEvent.change(selects[1]!, { target: { value: 'rolling' } });
    expect(onChange).toHaveBeenLastCalledWith([expect.objectContaining({ windowType: 'rolling' })]);
    fireEvent.change(selects[2]!, { target: { value: 'daily' } });
    expect(onChange).toHaveBeenLastCalledWith([expect.objectContaining({ period: 'daily' })]);
    fireEvent.change(screen.getByPlaceholderText('10.00'), { target: { value: '20' } });
    expect(onChange).toHaveBeenLastCalledWith([expect.objectContaining({ value: '20' })]);
    rerender(<LimitRowsEditor rows={[{ ...row, metric: 'calls', windowType: 'rolling' }]} onChange={onChange} />);
    fireEvent.change(screen.getByPlaceholderText('24'), { target: { value: '5' } });
    expect(onChange).toHaveBeenLastCalledWith([expect.objectContaining({ rollingAmount: '5' })]);
    fireEvent.change(screen.getAllByRole('combobox')[2]!, { target: { value: 'day' } });
    expect(onChange).toHaveBeenLastCalledWith([expect.objectContaining({ rollingUnit: 'day' })]);
  });

  it('disables adding when every fixed combination is used', () => {
    const rows = LIMIT_METRIC_OPTIONS.flatMap(m => PERIOD_OPTIONS.map(p => ({ ...EMPTY_LIMIT_ROW, metric: m.value, period: p.value })));
    render(<LimitRowsEditor rows={rows} onChange={vi.fn()} />);
    expect((screen.getByText('common.limitRows.addLimit') as HTMLButtonElement).disabled).toBe(true);
  });
});

it('uses monthly for legacy limits without a window and displays token limits', () => {
  expect(limitToRow({ metric: 'total_tokens', value: 40 } as never).period).toBe('monthly');
  const t = ((key: string, options?: Record<string, unknown>) => key + JSON.stringify(options ?? {})) as never;
  expect(fmtLimit(t, { metric: 'total_tokens', value: 40, windowType: 'period' } as never)).toContain('monthly');
  render(<LimitRowsEditor rows={[{ ...EMPTY_LIMIT_ROW, metric: 'total_tokens', value: '40' }]} onChange={vi.fn()} />);
  expect(screen.getByText('common.limitRows.maxTokens')).toBeTruthy();
  expect(screen.getByPlaceholderText('100000')).toBeTruthy();
});
