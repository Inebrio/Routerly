import { describe, it, expect, vi } from 'vitest';
import { renderHook } from '@testing-library/react';

vi.mock('../api', () => ({ streamTraces: vi.fn() }));
import { streamTraces } from '../api';
import { useLiveTraces } from './useLiveTraces';

describe('useLiveTraces', () => {
  it('serves a burst of steps with one refresh, limits the stream to a trace id, and stops on unmount', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let push: () => void = () => {};
      const stop = vi.fn();
      vi.mocked(streamTraces).mockImplementation(async (_q, onEvent) => { push = () => onEvent({} as never); return stop; });
      const refresh = vi.fn(async () => {});
      const { unmount } = renderHook(() => useLiveTraces(true, refresh, 't1'));
      await vi.advanceTimersByTimeAsync(10);
      expect(vi.mocked(streamTraces).mock.calls[0]![0]).toEqual({ traceId: 't1' });
      for (let i = 0; i < 30; i++) push();
      await vi.advanceTimersByTimeAsync(1000);
      expect(refresh).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5000);
      expect(refresh).toHaveBeenCalledTimes(2); // the poll covers a dropped channel
      unmount();
      expect(stop).toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it('does nothing when disabled', async () => {
    vi.mocked(streamTraces).mockClear();
    renderHook(() => useLiveTraces(false, async () => {}));
    expect(streamTraces).not.toHaveBeenCalled();
  });
});
