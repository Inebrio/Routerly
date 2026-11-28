import { describe, it, expect } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useRowSelection } from './useRowSelection';

describe('useRowSelection', () => {
  it('toggles a row, selects and clears a page', () => {
    const { result } = renderHook(() => useRowSelection());
    act(() => result.current.toggle('a'));
    expect([...result.current.selected]).toEqual(['a']);
    act(() => result.current.toggle('a'));
    expect(result.current.selected.size).toBe(0);
    act(() => result.current.togglePage(['a', 'b']));
    expect(result.current.isPageSelected(['a', 'b'])).toBe(true);
    act(() => result.current.togglePage(['a', 'b']));
    expect(result.current.selected.size).toBe(0);
    act(() => result.current.toggle('b'));
    act(() => result.current.togglePage(['a', 'b']));
    expect([...result.current.selected].sort()).toEqual(['a', 'b']);
    act(() => result.current.clear());
    expect(result.current.selected.size).toBe(0);
  });
  it('an empty page is never "all selected"', () => {
    const { result } = renderHook(() => useRowSelection());
    expect(result.current.isPageSelected([])).toBe(false);
  });
});
