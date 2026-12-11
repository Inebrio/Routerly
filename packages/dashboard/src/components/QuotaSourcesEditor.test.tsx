import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import i18n from '../i18n';
import * as api from '../api';
import type { QuotaWeights } from '@routerly/shared';
import { QuotaSourcesEditor, quotaForSave, quotaSourcesInvalid, quotaWindowLabel } from './QuotaSourcesEditor';

const t = i18n.t.bind(i18n);
const decl = { window: 'unified-7d', unit: 'percent' as const, used: 40, declaredAt: '2026-01-15T10:00:00.000Z' };

describe('quotaWindowLabel', () => {
  it('names every known window in the active language and shows an unknown key as is', () => {
    expect(quotaWindowLabel(t, 'monthly')).toBe('Monthly');
    expect(quotaWindowLabel(t, 'requests')).toBe('Requests per minute');
    expect(quotaWindowLabel(i18n.getFixedT('it'), 'monthly')).toBe('Mensile');
    expect(quotaWindowLabel(i18n.getFixedT('it'), 'unified-5h')).toBe('Sessione di 5 ore');
    expect(quotaWindowLabel(t, 'x-custom')).toBe('x-custom');
  });

  it('labels a family window with the base label and the family name (ROUT-1200)', () => {
    expect(quotaWindowLabel(t, 'unified-7d_opus')).toBe('Weekly (7 days) · opus');
    expect(quotaWindowLabel(i18n.getFixedT('it'), 'unified-7d_opus')).toBe('Settimanale (7 giorni) · opus');
  });

  it('keeps a fully unknown key, family or not, as is', () => {
    expect(quotaWindowLabel(t, 'unified-9x_zz')).toBe('unified-9x_zz');
  });
});

describe('freeWindow', () => {
  it('is kept on save and alone makes a quota to send', () => {
    expect(quotaForSave({ freeWindow: 'daily' })).toEqual({ freeWindow: 'daily' });
  });
});

describe('quotaForSave / quotaSourcesInvalid', () => {
  it('nothing set is null (clears on update, omitted on create)', () => {
    expect(quotaForSave(undefined)).toBeNull();
    expect(quotaForSave({ header: true, declared: [] })).toBeNull();
  });
  it('keeps only what differs from the default', () => {
    expect(quotaForSave({ header: false, headerMaxAgeSec: 60, declared: [decl] })).toEqual({ header: false, headerMaxAgeSec: 60, declared: [decl] });
  });
  it('keeps the quota weights set elsewhere (CLI, API, MCP), so saving the form never drops them (ROUT-1258)', () => {
    expect(quotaForSave({ weights: { output: 5, cacheRead: 0 } })).toEqual({ weights: { output: 5, cacheRead: 0 } });
    expect(quotaForSave({ declared: [decl], weights: { input: 1 } })).toEqual({ declared: [decl], weights: { input: 1 } });
  });
  it('keeps the provider read settings set elsewhere, so saving the form never drops them (ROUT-1362)', () => {
    expect(quotaForSave({ provider: { enabled: true, intervalSec: 120 } })).toEqual({ provider: { enabled: true, intervalSec: 120 } });
    expect(quotaForSave({ declared: [decl], provider: { enabled: false, historyHours: 48 } })).toEqual({ declared: [decl], provider: { enabled: false, historyHours: 48 } });
  });
  it('a provider read that is off with nothing else set is not sent (off is the absence)', () => {
    expect(quotaForSave({ provider: { enabled: false } })).toBeNull();
  });
  it('blocks save for a read interval or validity out of range', () => {
    for (const provider of [{ intervalSec: 29 }, { intervalSec: 3601 }, { intervalSec: 60.5 }, { maxAgeSec: 0 }, { maxAgeSec: 2_678_401 }]) expect(quotaSourcesInvalid({ provider })).toBe(true);
    expect(quotaSourcesInvalid({ provider: { enabled: true, intervalSec: 30, maxAgeSec: 2_678_400 } })).toBe(false);
  });
  it('a units window without limit is invalid', () => {
    expect(quotaSourcesInvalid({ declared: [{ ...decl, unit: 'units' }] })).toBe(true);
    expect(quotaSourcesInvalid({ declared: [{ ...decl, unit: 'units', limit: 10 }] })).toBe(false);
  });
});

describe('QuotaSourcesEditor', () => {
  it('toggles headers, adds and removes a declared window', () => {
    const onChange = vi.fn();
    render(<QuotaSourcesEditor value={{ declared: [decl] }} onChange={onChange} />);
    fireEvent.click(screen.getByRole('switch', { name: new RegExp(t('connections.form.quota.header')) }));
    expect(onChange).toHaveBeenLastCalledWith({ declared: [decl], header: false });
    fireEvent.click(screen.getByText(t('connections.form.quota.add')));
    expect(onChange.mock.lastCall![0].declared).toHaveLength(2);
    fireEvent.click(screen.getByLabelText(t('connections.form.quota.remove')));
    expect(onChange).toHaveBeenLastCalledWith({ declared: [] });
  });
  it('names the windows in the declared and free-window selectors, keeping a stored key outside the list', () => {
    const onChange = vi.fn();
    render(<QuotaSourcesEditor value={{ declared: [decl, { ...decl, window: 'weekly' }], freeWindow: 'monthly' }} onChange={onChange} />);
    const [free, first, second] = screen.getAllByRole('combobox', { name: /./ }).filter(c => c.getAttribute('aria-label') !== t('connections.form.quota.unit'));
    expect(free!.textContent).toContain('Monthly');
    expect(first!.textContent).toContain('Weekly (7 days)');
    expect(second!.textContent).toContain('Weekly');
    fireEvent.click(first!);
    fireEvent.click(screen.getByRole('option', { name: 'Daily' }));
    expect(onChange.mock.lastCall![0].declared[0].window).toBe('daily');
  });
  it('declares a prepaid balance in USD, the only unit a balance limit reads (ROUT-1366)', () => {
    const onChange = vi.fn();
    const { rerender } = render(<QuotaSourcesEditor value={{ declared: [decl] }} onChange={onChange} />);
    fireEvent.click(screen.getByRole('combobox', { name: t('connections.form.quota.window') }));
    fireEvent.click(screen.getByRole('option', { name: 'Prepaid balance' }));
    expect(onChange.mock.lastCall![0].declared[0]).toMatchObject({ window: 'balance', unit: 'units' });
    rerender(<QuotaSourcesEditor value={onChange.mock.lastCall![0]} onChange={onChange} />);
    fireEvent.click(screen.getByRole('combobox', { name: t('connections.form.quota.unit') }));
    expect(screen.getAllByRole('option').map(o => o.textContent)).toEqual(['USD']);
  });
  it('read-only offers no editing control', () => {
    render(<QuotaSourcesEditor value={{ declared: [decl] }} onChange={vi.fn()} readOnly />);
    expect(screen.queryByText(t('connections.form.quota.add'))).toBeNull();
    expect(screen.queryByLabelText(t('connections.form.quota.remove'))).toBeNull();
    expect((screen.getByRole('switch', { name: new RegExp(t('connections.form.quota.header')) }) as HTMLInputElement).disabled).toBe(true);
  });
});

describe('quota weights (ROUT-1258, ROUT-1137)', () => {
  it('an empty weight is not sent: only the weights that are set are saved', () => {
    // A key holding undefined is what a form state can leave behind: it is not a weight.
    expect(quotaForSave({ weights: { input: undefined, output: 0 } as unknown as QuotaWeights })).toEqual({ weights: { output: 0 } });
    expect(quotaForSave({ weights: { input: undefined } as unknown as QuotaWeights })).toBeNull();
  });
  it('typing sets a weight, clearing the last one removes the block', () => {
    const onChange = vi.fn();
    render(<QuotaSourcesEditor value={{ weights: { input: 2 } }} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText(t('connections.form.quota.weights.output')), { target: { value: '3' } });
    expect(onChange).toHaveBeenLastCalledWith({ weights: { input: 2, output: 3 } });
    fireEvent.change(screen.getByLabelText(t('connections.form.quota.weights.input')), { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith({});
  });
  it('the fields sit under Advanced settings: closed without a value, open with one', () => {
    const { unmount } = render(<QuotaSourcesEditor value={{}} onChange={vi.fn()} />);
    expect(screen.queryByLabelText(t('connections.form.quota.weights.input'))).toBeNull();
    unmount();
    render(<QuotaSourcesEditor value={{ weights: { cacheRead: 0.1 } }} onChange={vi.fn()} />);
    expect(screen.getByLabelText(t('connections.form.quota.weights.cacheRead'))).toBeTruthy();
  });
  it('read-only (no connections:manage) shows the weights and locks them', () => {
    render(<QuotaSourcesEditor value={{ weights: { input: 1 } }} onChange={vi.fn()} readOnly />);
    expect((screen.getByLabelText(t('connections.form.quota.weights.input')) as HTMLInputElement).disabled).toBe(true);
  });
  it('a server message shows under its own field', () => {
    render(<QuotaSourcesEditor value={{ weights: { cacheWrite: -1 } }} onChange={vi.fn()}
      serverErrors={{ 'quota.weights.cacheWrite': 'Number must be greater than or equal to 0' }} />);
    expect(screen.getByRole('alert').textContent).toBe('Number must be greater than or equal to 0');
  });
  it('a saved connection shows the effective weight of each model and where it comes from', async () => {
    vi.spyOn(api, 'getConnectionQuota').mockResolvedValueOnce({ windows: [], weights: [{
      modelId: 'gpt-x',
      input: { value: 1, origin: 'set' },
      output: { value: 4, origin: 'price', priceProvider: 'openai' },
      cacheRead: { value: null, origin: 'unknown' },
      cacheWrite: { value: 1.25, origin: 'price' },
    }] });
    render(<QuotaSourcesEditor value={{}} onChange={vi.fn()} connectionId="conn-1" />);
    fireEvent.click(screen.getByText(t('common.advancedSettings')));
    const table = await screen.findByTestId('quota-weights-effective');
    expect(within(table).getByText('gpt-x')).toBeTruthy();
    expect(within(table).getByText(t('connections.form.quota.weights.origin.set'))).toBeTruthy();
    expect(within(table).getAllByText(t('connections.form.quota.weights.origin.price'))).toHaveLength(2);
    expect(within(table).getByText(t('connections.form.quota.weights.origin.unknown'))).toBeTruthy();
  });
});

describe('quota alert thresholds (ROUT-1296)', () => {
  const field = (i: number) => screen.getAllByLabelText(t('connections.form.quota.alerts.percent'))[i] as HTMLInputElement;
  it('saves the set percentages sorted, without empties or repeats; none set = not sent', () => {
    expect(quotaForSave({ alertAt: [80, NaN, 50] })).toEqual({ alertAt: [50, 80] });
    expect(quotaForSave({ alertAt: [NaN] })).toBeNull();
    expect(quotaForSave({ alertAt: [] })).toBeNull();
    expect(quotaForSave({ freeWindow: 'daily', alertAt: [90] })).toEqual({ freeWindow: 'daily', alertAt: [90] });
  });
  it('blocks save for a value outside 1-100, not whole, repeated, unreadable or past 10', () => {
    for (const bad of [[0], [101], [50.5], [50, 50], [-1], [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]]) expect(quotaSourcesInvalid({ alertAt: bad })).toBe(true);
    expect(quotaSourcesInvalid({ alertAt: [50, 80, NaN] })).toBe(false);
  });
  it('adds and removes thresholds; removing the last one drops alertAt', () => {
    const onChange = vi.fn();
    const { rerender } = render(<QuotaSourcesEditor value={{ freeWindow: 'daily' }} onChange={onChange} />);
    expect(screen.getByText(t('connections.form.quota.alerts.empty'))).toBeTruthy();
    fireEvent.click(screen.getByText(t('connections.form.quota.alerts.add')));
    expect(onChange).toHaveBeenLastCalledWith({ freeWindow: 'daily', alertAt: [NaN] });
    rerender(<QuotaSourcesEditor value={{ freeWindow: 'daily', alertAt: [NaN] }} onChange={onChange} />);
    fireEvent.change(field(0), { target: { value: '50' } });
    expect(onChange).toHaveBeenLastCalledWith({ freeWindow: 'daily', alertAt: [50] });
    rerender(<QuotaSourcesEditor value={{ freeWindow: 'daily', alertAt: [50] }} onChange={onChange} />);
    fireEvent.click(screen.getByLabelText(t('connections.form.quota.alerts.remove')));
    expect(onChange).toHaveBeenLastCalledWith({ freeWindow: 'daily' });
  });
  it('opens by itself with saved thresholds and shows the error under the wrong field', () => {
    render(<QuotaSourcesEditor value={{ alertAt: [50, 0, 50] }} onChange={vi.fn()} />);
    expect(field(0).value).toBe('50');
    const alerts = screen.getAllByRole('alert').map(a => a.textContent);
    expect(alerts).toEqual([t('connections.form.quota.alerts.range'), t('connections.form.quota.alerts.duplicate')]);
  });
  it('with the limit headers off the thresholds are kept but locked, like the header max age (ROUT-1091)', () => {
    render(<QuotaSourcesEditor value={{ header: false, alertAt: [50] }} onChange={vi.fn()} />);
    expect(field(0).disabled).toBe(true);
    expect(screen.queryByText(t('connections.form.quota.alerts.add'))).toBeNull();
    expect(screen.queryByLabelText(t('connections.form.quota.alerts.remove'))).toBeNull();
  });
  it('an unreadable entry is kept as invalid, not dropped', () => {
    const onChange = vi.fn();
    render(<QuotaSourcesEditor value={{ alertAt: [50] }} onChange={onChange} />);
    const input = field(0);
    Object.defineProperty(input, 'validity', { value: { badInput: true } });
    fireEvent.change(input, { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith({ alertAt: [-1] });
  });
  it('a server message on an index shows under the row holding that saved value', () => {
    render(<QuotaSourcesEditor value={{ alertAt: [80, 50] }} onChange={vi.fn()} serverErrors={{ 'quota.alertAt.1': 'Too high' }} />);
    const rows = screen.getAllByRole('row').slice(1);
    expect(within(rows[0]!).getByRole('alert').textContent).toBe('Too high');
  });
  it('hides Add at 10 rows', () => {
    render(<QuotaSourcesEditor value={{ alertAt: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] }} onChange={vi.fn()} />);
    expect(screen.queryByText(t('connections.form.quota.alerts.add'))).toBeNull();
  });
  it('read-only (no connections:manage): no add or remove, fields locked', () => {
    render(<QuotaSourcesEditor value={{ alertAt: [50] }} onChange={vi.fn()} readOnly />);
    expect(field(0).disabled).toBe(true);
    expect(screen.queryByText(t('connections.form.quota.alerts.add'))).toBeNull();
    expect(screen.queryByLabelText(t('connections.form.quota.alerts.remove'))).toBeNull();
  });
});

describe('provider read (ROUT-1371)', () => {
  const toggle = () => screen.getByRole('switch', { name: new RegExp(t('connections.form.quota.provider.toggle')) }) as HTMLInputElement;
  const interval = () => screen.queryByLabelText(t('connections.form.quota.provider.interval')) as HTMLInputElement | null;

  it('is off by default, with the parameters in closed Advanced settings and nothing sent', () => {
    const onChange = vi.fn();
    render(<QuotaSourcesEditor value={undefined} onChange={onChange} providerSupported />);
    expect(toggle().checked).toBe(false);
    expect(interval()).toBeNull();
    expect(screen.queryByText(t('connections.form.quota.declared'))).toBeNull();
    expect(document.querySelectorAll('[aria-expanded]')).toHaveLength(1);
    expect(quotaForSave(undefined)).toBeNull();
    fireEvent.click(toggle());
    expect(onChange).toHaveBeenLastCalledWith({ provider: { enabled: true } });
  });
  it('keeps the history setting when the interval changes and when the read is turned off', () => {
    const onChange = vi.fn();
    render(<QuotaSourcesEditor value={{ provider: { enabled: true, intervalSec: 120, historyHours: 48 } }} onChange={onChange} providerSupported />);
    expect(interval()!.value).toBe('120');
    fireEvent.change(interval()!, { target: { value: '' } });
    expect(onChange).toHaveBeenLastCalledWith({ provider: { enabled: true, historyHours: 48 } });
    fireEvent.click(toggle());
    expect(onChange).toHaveBeenLastCalledWith({ provider: { enabled: false, intervalSec: 120, historyHours: 48 } });
  });
  it('says what is wrong under a value out of range, and shows a server message', () => {
    const { unmount } = render(<QuotaSourcesEditor value={{ provider: { enabled: true, intervalSec: 5 } }} onChange={vi.fn()} />);
    expect(screen.getByText(t('connections.form.quota.provider.intervalRange'))).toBeTruthy();
    unmount();
    render(<QuotaSourcesEditor value={{}} onChange={vi.fn()} serverErrors={{ 'quota.provider.maxAgeSec': 'Too big' }} />);
    expect(screen.getByText('Too big')).toBeTruthy();
  });
  it('is locked with the reason on a provider with no reader, but can still be turned off', () => {
    const { unmount } = render(<QuotaSourcesEditor value={{}} onChange={vi.fn()} providerSupported={false} />);
    expect(toggle().disabled).toBe(true);
    expect(screen.getByText(t('connections.quota.read.unsupported'))).toBeTruthy();
    unmount();
    render(<QuotaSourcesEditor value={{ provider: { enabled: true } }} onChange={vi.fn()} providerSupported={false} />);
    expect(toggle().disabled).toBe(false);
  });
  it('read-only locks the switch', () => {
    render(<QuotaSourcesEditor value={{ provider: { enabled: true } }} onChange={vi.fn()} readOnly providerSupported />);
    expect(toggle().disabled).toBe(true);
  });
});
