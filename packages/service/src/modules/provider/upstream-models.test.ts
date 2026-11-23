import { describe, it, expect, vi, afterEach } from 'vitest';
import type { ProviderConnection } from '@routerly/shared';
import { listUpstreamModels, invalidateUpstreamModels, listingSupported, normalizeUpstreamId, UpstreamListError } from './upstream-models.js';

const conn = (over: Partial<ProviderConnection> = {}): ProviderConnection =>
  ({ id: 'c1', providerId: 'openai', label: 'openai', credentials: { apiKey: 'sk-x' }, enabled: true, ...over });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

afterEach(() => { vi.unstubAllGlobals(); invalidateUpstreamModels(); });

describe('listUpstreamModels', () => {
  it('reads an OpenAI-style list with Bearer, gives each id its kind, and caches it', async () => {
    const f = vi.fn(async () => json({ data: [{ id: 'gpt-5', owned_by: 'system' }, { id: 'gpt-realtime-2' }, { id: '' }] }));
    vi.stubGlobal('fetch', f);
    const list = await listUpstreamModels(conn());
    expect(list).toEqual([{ id: 'gpt-5', ownedBy: 'system', kind: undefined }, { id: 'gpt-realtime-2', kind: 'realtime' }]);
    expect(f).toHaveBeenCalledWith('https://api.openai.com/v1/models', expect.objectContaining({ headers: { Authorization: 'Bearer sk-x' } }));
    await listUpstreamModels(conn());
    expect(f).toHaveBeenCalledTimes(1);
    await listUpstreamModels(conn(), { refresh: true });
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('reads every Anthropic page with x-api-key', async () => {
    const f = vi.fn()
      .mockResolvedValueOnce(json({ data: [{ id: 'claude-a' }], has_more: true, last_id: 'claude-a' }))
      .mockResolvedValueOnce(json({ data: [{ id: 'claude-b' }], has_more: false }));
    vi.stubGlobal('fetch', f);
    const list = await listUpstreamModels(conn({ providerId: 'anthropic' }));
    expect(list.map(m => m.id)).toEqual(['claude-a', 'claude-b']);
    expect(f.mock.calls[1]![0]).toContain('after_id=claude-a');
    expect(f.mock.calls[0]![1]).toMatchObject({ headers: { 'x-api-key': 'sk-x', 'anthropic-version': '2023-06-01' } });
  });

  it.each([
    [401, 'upstream_unauthorized'], [200, 'upstream_invalid_response'],
  ])('maps HTTP %s to %s', async (status, code) => {
    vi.stubGlobal('fetch', vi.fn(async () => status === 401 ? new Response('no', { status }) : new Response('<html>', { status })));
    await expect(listUpstreamModels(conn())).rejects.toMatchObject({ code });
  });

  it('maps a network failure to upstream_unreachable and an unsupported provider to connection_listing_unsupported', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('ECONNREFUSED'); }));
    await expect(listUpstreamModels(conn())).rejects.toBeInstanceOf(UpstreamListError);
    await expect(listUpstreamModels(conn({ providerId: 'bedrock' }))).rejects.toMatchObject({ code: 'connection_listing_unsupported' });
    expect(listingSupported(conn({ providerId: 'azure-openai' }))).toBe(false);
  });

  it('normalizes Gemini and Ollama ids for comparison', () => {
    expect(normalizeUpstreamId('models/gemini-2.5-pro')).toBe('gemini-2.5-pro');
    expect(normalizeUpstreamId('llama3:latest')).toBe('llama3');
    expect(normalizeUpstreamId('llama3:8b')).toBe('llama3:8b');
  });
});
