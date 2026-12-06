import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useRouterCacheSettings } from './useRouterCacheSettings';
import { getRouterCacheSettings, type Router } from '../api';

vi.mock('../api', () => ({ getRouterCacheSettings: vi.fn() }));
const get = vi.mocked(getRouterCacheSettings as (id: string) => Promise<unknown>);

const router = (id: string, over: Record<string, unknown> = {}) => ({ id, name: id, models: [], inhibitCacheRewrites: true, ...over }) as unknown as Router;
const body = (modelId: string) => ({ inhibitCacheRewrites: true, inhibitCostlierModels: false, models: [{ modelId, hasPromptCache: true }] });

beforeEach(() => vi.clearAllMocks());

describe('useRouterCacheSettings', () => {
  it.each([['no router', null], ['inhibition off', router('a', { inhibitCacheRewrites: false })], ['an orchestrator', router('a', { kind: 'orchestrator' })]])('is off with %s and asks nothing', (_n, r) => {
    const { result } = renderHook(() => useRouterCacheSettings(r));
    expect(result.current.state).toBe('off');
    expect(get).not.toHaveBeenCalled();
  });

  it('reads again when the router changes and ignores a late answer for the previous one', async () => {
    let late!: (v: unknown) => void;
    get.mockImplementationOnce(() => new Promise(resolve => { late = resolve; })).mockResolvedValueOnce(body('b-model'));
    const { result, rerender } = renderHook(r => useRouterCacheSettings(r), { initialProps: router('a') });
    expect(result.current.state).toBe('loading');
    rerender(router('b'));
    await waitFor(() => expect(result.current.state).toBe('loaded'));
    await act(async () => late(body('a-model')));
    expect(result.current.data?.models[0]?.modelId).toBe('b-model');
    expect(get.mock.calls.map(c => c[0])).toEqual(['a', 'b']);
  });

  it('never shows the data of the previous router while the next one is loading', async () => {
    get.mockResolvedValueOnce(body('a-model')).mockImplementationOnce(() => new Promise(() => {}));
    const { result, rerender } = renderHook(r => useRouterCacheSettings(r), { initialProps: router('a') });
    await waitFor(() => expect(result.current.state).toBe('loaded'));
    rerender(router('b'));
    expect(result.current).toEqual({ state: 'loading' });
  });

  it('reports a failed read', async () => {
    get.mockRejectedValue(new Error('boom'));
    const r = router('a');
    const { result } = renderHook(() => useRouterCacheSettings(r));
    await waitFor(() => expect(result.current.state).toBe('error'));
  });
});
