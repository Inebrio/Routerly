import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { useModelList } from './useModelList';
import { getModels } from '../api';

vi.mock('../api', () => ({ getModels: vi.fn() }));
const mock = vi.mocked(getModels);
beforeEach(() => { mock.mockReset(); });

describe('useModelList', () => {
  it('loading, then loaded with the whole list', async () => {
    mock.mockResolvedValue([{ id: 'a' }] as never);
    const { result } = renderHook(() => useModelList());
    expect(result.current).toEqual({ models: undefined, state: 'loading' });
    await waitFor(() => expect(result.current.state).toBe('loaded'));
    expect(result.current.models).toEqual([{ id: 'a' }]);
  });
  it('an error is an error, never an empty list', async () => {
    mock.mockRejectedValue(new Error('boom'));
    const { result } = renderHook(() => useModelList());
    await waitFor(() => expect(result.current.state).toBe('error'));
    expect(result.current.models).toBeUndefined();
  });
  it('does not read when turned off', () => {
    renderHook(() => useModelList(false));
    expect(mock).not.toHaveBeenCalled();
  });
});
