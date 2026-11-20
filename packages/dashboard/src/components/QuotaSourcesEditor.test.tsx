import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import i18n from '../i18n';
import { QuotaSourcesEditor, quotaForSave, quotaSourcesInvalid } from './QuotaSourcesEditor';

const t = i18n.t.bind(i18n);
const decl = { window: 'unified-7d', unit: 'percent' as const, used: 40, declaredAt: '2026-01-15T10:00:00.000Z' };

describe('quotaForSave / quotaSourcesInvalid', () => {
  it('nothing set is null (clears on update, omitted on create)', () => {
    expect(quotaForSave(undefined)).toBeNull();
    expect(quotaForSave({ header: true, declared: [] })).toBeNull();
  });
  it('keeps only what differs from the default', () => {
    expect(quotaForSave({ header: false, headerMaxAgeSec: 60, declared: [decl] })).toEqual({ header: false, headerMaxAgeSec: 60, declared: [decl] });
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
    expect(onChange.mock.calls.at(-1)![0].declared).toHaveLength(2);
    fireEvent.click(screen.getByLabelText(t('connections.form.quota.remove')));
    expect(onChange).toHaveBeenLastCalledWith({ declared: [] });
  });
  it('read-only offers no editing control', () => {
    render(<QuotaSourcesEditor value={{ declared: [decl] }} onChange={vi.fn()} readOnly />);
    expect(screen.queryByText(t('connections.form.quota.add'))).toBeNull();
    expect(screen.queryByLabelText(t('connections.form.quota.remove'))).toBeNull();
    expect((screen.getByLabelText(t('connections.form.quota.header')) as HTMLInputElement).disabled).toBe(true);
  });
});
