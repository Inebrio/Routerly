import { describe, it, expect } from 'vitest';
import { act, render, renderHook, screen } from '@testing-library/react';
import { formErrorText } from './apiErrorText';
import { useFieldErrors } from '../hooks/useFieldErrors';

const refused = (code: string, message: string) => Object.assign(new Error(message), { code, fields: [{ path: 'name', message: 'English' }] });

describe('formErrorText (RLY-765)', () => {
  it('lists the fields of validation_failed only', () => {
    expect(formErrorText(refused('validation_failed', 'x'), 'no')).toBe('name: English');
    expect(formErrorText(refused('spend_group_name_taken', 'Tradotta'), 'no')).toBe('Tradotta');
    expect(formErrorText(new Error(''), 'no')).toBe('no');
  });
});

describe('useFieldErrors (RLY-765)', () => {
  it.each([
    ['experiment_name_taken', 'Tradotta'],
    ['model_not_selectable', 'English'],
    ['validation_failed', 'English'],
  ])('under the field of %s shows %s', (code, shown) => {
    const { result } = renderHook(() => useFieldErrors());
    act(() => { result.current.fromError(refused(code, 'Tradotta')); });
    render(<>{result.current.fieldError('name')}</>);
    expect(screen.getByText(shown)).toBeInTheDocument();
  });
});
