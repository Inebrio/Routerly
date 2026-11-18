import { describe, it, expect } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useProfileDraft } from './useProfileDraft';

describe('useProfileDraft', () => {
  it('keeps custom, a profile and no profile apart', () => {
    const custom = renderHook(() => useProfileDraft(undefined)).result.current;
    const profile = renderHook(() => useProfileDraft('p1')).result.current;
    const none = renderHook(() => useProfileDraft(null)).result.current;
    expect([custom.isCustom, custom.isNone]).toEqual([true, false]);
    expect([profile.isCustom, profile.isNone]).toEqual([false, false]);
    expect([none.isCustom, none.isNone]).toEqual([false, true]);
  });

  it('is pending only when the draft differs from the stored binding', () => {
    const { result } = renderHook(() => useProfileDraft('p1'));
    act(() => result.current.selectNone());
    expect(result.current).toMatchObject({ selected: null, isNone: true, isPending: true });
    act(() => result.current.selectProfile('p1'));
    expect(result.current.isPending).toBe(false);
    act(() => result.current.selectCustom());
    expect(result.current).toMatchObject({ selected: undefined, isCustom: true, isPending: true });
    act(() => result.current.discard());
    expect(result.current).toMatchObject({ selected: 'p1', isPending: false });
  });

  it('drops the draft when the stored binding changes (a save)', () => {
    const { result, rerender } = renderHook(({ a }: { a: string | null | undefined }) => useProfileDraft(a), { initialProps: { a: 'p1' as string | null | undefined } });
    act(() => result.current.selectNone());
    rerender({ a: null });
    expect(result.current).toMatchObject({ selected: null, isPending: false });
  });
});
