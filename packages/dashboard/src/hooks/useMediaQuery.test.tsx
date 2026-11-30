import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useMediaQuery } from './useMediaQuery';

afterEach(() => vi.unstubAllGlobals());

describe('useMediaQuery', () => {
  it('follows the media query changes', () => {
    let cb: () => void = () => {};
    const mql = { matches: false, addEventListener: (_: string, f: () => void) => { cb = f; }, removeEventListener: vi.fn() };
    vi.stubGlobal('matchMedia', () => mql);
    const { result } = renderHook(() => useMediaQuery('(max-width: 768px)'));
    expect(result.current).toBe(false);
    mql.matches = true;
    act(() => cb());
    expect(result.current).toBe(true);
  });
});
