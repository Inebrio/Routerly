import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import i18n from '../i18n';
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
  it('a units window without limit is invalid', () => {
    expect(quotaSourcesInvalid({ declared: [{ ...decl, unit: 'units' }] })).toBe(true);
    expect(quotaSourcesInvalid({ declared: [{ ...decl, unit: 'units', limit: 10 }] })).toBe(false);
  });
});

describe('QuotaSourcesEditor', () => {
  it('toggles headers, adds and removes a declared window', () => {
    const onChange = vi.fn();
    render(<QuotaSourcesEditor value={{ declared: [decl] }} onChange={onChange} />);
    fireEvent.click(screen.getByLabelText(t('connections.form.quota.header')));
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
  it('read-only offers no editing control', () => {
    render(<QuotaSourcesEditor value={{ declared: [decl] }} onChange={vi.fn()} readOnly />);
    expect(screen.queryByText(t('connections.form.quota.add'))).toBeNull();
    expect(screen.queryByLabelText(t('connections.form.quota.remove'))).toBeNull();
    expect((screen.getByLabelText(t('connections.form.quota.header')) as HTMLInputElement).disabled).toBe(true);
  });
});

describe('QuotaReadings', () => {
  it('lists each window with its source and a stale marker; says so when empty or on error', async () => {
    const api = await import('../api');
    const w = { window: 'unified-5h', kind: 'session' as const, unit: 'percent' as const, limit: 100, used: 42, remaining: 58, resetsAt: '2026-01-01T15:00:00.000Z', readAt: '2026-01-01T12:00:00.000Z', origin: 'header' as const, stale: false };
    const spy = vi.spyOn(api, 'getConnectionQuota').mockResolvedValueOnce({ windows: [w, { ...w, window: 'unified-7d', origin: 'measured', stale: true }] });
    const { QuotaReadings } = await import('./QuotaSourcesEditor');
    const { unmount } = render(<QuotaReadings connectionId="c1" />);
    expect(await screen.findByText('5-hour session')).toBeTruthy();
    expect(screen.getByText('Weekly (7 days)')).toBeTruthy();
    expect(screen.getByText(t('connections.form.quota.live.origin_header'))).toBeTruthy();
    expect(screen.getAllByText(t('connections.form.quota.live.stale'))).toHaveLength(1);
    expect(screen.getAllByText(/42 \/ 100/)).toHaveLength(2);
    unmount();
    spy.mockResolvedValueOnce({ windows: [] });
    const r2 = render(<QuotaReadings connectionId="c1" />);
    expect(await screen.findByText(t('connections.form.quota.live.empty'))).toBeTruthy();
    r2.unmount();
    spy.mockRejectedValueOnce(new Error('x'));
    render(<QuotaReadings connectionId="c1" />);
    expect(await screen.findByRole('alert')).toBeTruthy();
  });
});
