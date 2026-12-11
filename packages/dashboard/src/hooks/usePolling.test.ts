import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { usePolling } from './usePolling';

const hidden = (v: boolean) => {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => v });
  document.dispatchEvent(new Event('visibilitychange'));
};
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.useRealTimers(); delete (document as { hidden?: boolean }).hidden; });

describe('usePolling', () => {
  it('loads at once and then on every interval, until unmounted', async () => {
    const load = vi.fn(async () => {});
    const r = renderHook(() => usePolling(load));
    expect(load).toHaveBeenCalledTimes(1);
    await tick(40_000);
    expect(load).toHaveBeenCalledTimes(3);
    r.unmount();
    await tick(40_000);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('stops while the tab is hidden and reads at once when it comes back', async () => {
    const load = vi.fn(async () => {});
    renderHook(() => usePolling(load));
    await tick(0);
    act(() => hidden(true));
    await tick(120_000);
    expect(load).toHaveBeenCalledTimes(1);
    await act(async () => hidden(false));
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('never runs two loads at once', async () => {
    let done: () => void = () => {};
    const load = vi.fn(() => new Promise<void>(r => { done = r; }));
    renderHook(() => usePolling(load));
    await tick(60_000);
    expect(load).toHaveBeenCalledTimes(1);
    await act(async () => done());
    await tick(20_000);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
