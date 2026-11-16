import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ModelConfig } from '@routerly/shared';

vi.mock('./fetcher.js', () => ({
  catalogFetcher: { get: vi.fn() },
}));
vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(),
  writeConfig: vi.fn(() => Promise.resolve()),
}));

import { catalogFetcher } from './fetcher.js';
import { readConfig, writeConfig } from '../config/loader.js';
import { syncModelsFromCatalog } from './sync.js';
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js';

const mockGet = vi.mocked(catalogFetcher.get);
const mockReadConfig = vi.mocked(readConfig);
const mockWriteConfig = vi.mocked(writeConfig);

// Seeds readConfig('connections')/readConfig('instances') so syncModelsFromCatalog's
// listEffectiveModelsIncludingDisabled() resolves these models. Note: the resolved
// EffectiveModel is a NEW object built by resolveEffectiveModel(), not the same
// reference as the input `models` — assertions must read the object handed to
// writeConfig, not the original `m`.
function mockModels(models: ModelConfig[]) {
  const { instances, connections } = splitModelsIntoInstancesConnections(models);
  mockReadConfig.mockImplementation(async (key: string) => {
    if (key === 'connections') return connections as never;
    if (key === 'instances') return instances as never;
    return [] as never;
  });
}

function written(index = 0): any {
  const arg = mockWriteConfig.mock.calls[0]?.[1];
  return Array.isArray(arg) ? arg[index] : undefined;
}

// upstreamModelId defaults to the bare catalog id ('gpt-4'): real ModelInstance always
// carries upstreamModelId (see comment in the "catalog lookup" describe block below), so
// fixtures that aren't specifically testing id-stripping must set it explicitly to match
// the catalog fixture, exactly as a correctly-configured instance would.
function makeModel(overrides: Partial<ModelConfig> = {}): ModelConfig {
  return {
    id: 'openai/gpt-4',
    name: 'GPT-4',
    provider: 'openai',
    endpoint: 'https://api.openai.com/v1',
    upstreamModelId: 'gpt-4',
    cost: { inputPerMillion: 30, outputPerMillion: 60 },
    ...overrides,
  } as ModelConfig;
}

function openaiCatalog(models: Array<{ id: string; input: number; output: number; [k: string]: unknown }>) {
  return { openai: { endpoint: 'https://api.openai.com/v1', models } };
}

beforeEach(() => {
  vi.clearAllMocks();
  mockWriteConfig.mockResolvedValue(undefined as never);
});

describe('syncModelsFromCatalog', () => {
  describe('catalog lookup', () => {
    it('returns false and skips when provider not in catalog', async () => {
      mockGet.mockResolvedValue({});
      mockModels([makeModel()]);
      const changed = await syncModelsFromCatalog('0.3.0');
      expect(changed).toBe(false);
      expect(mockWriteConfig).not.toHaveBeenCalled();
    });

    it('returns false and skips when model id not found in provider catalog', async () => {
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-5', input: 10, output: 20 }]));
      mockModels([makeModel({ id: 'openai/gpt-4' })]);
      const changed = await syncModelsFromCatalog('0.3.0');
      expect(changed).toBe(false);
      expect(mockWriteConfig).not.toHaveBeenCalled();
    });

    it('uses upstreamModelId for lookup when set', async () => {
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'actual-upstream', input: 5, output: 15 }]));
      mockModels([makeModel({ id: 'openai/alias', upstreamModelId: 'actual-upstream' })]);
      const changed = await syncModelsFromCatalog('0.3.0');
      expect(changed).toBe(true);
    });

    // resolveEffectiveModel (ROUT-275/283) maps an instance whose upstreamModelId equals its
    // full registry id back to the stripped default, so the provider prefix is still removed
    // for catalog lookups.
    it('strips provider prefix from id when no upstreamModelId was configured', async () => {
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 15 }]));
      const { upstreamModelId: _unused, ...noUpstream } = makeModel({ id: 'openai/gpt-4' });
      mockModels([noUpstream as ModelConfig]);
      const changed = await syncModelsFromCatalog('0.3.0');
      expect(changed).toBe(true);
    });

    it('uses id as-is when no slash present', async () => {
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 15 }]));
      mockModels([makeModel({ id: 'gpt-4' })]);
      const changed = await syncModelsFromCatalog('0.3.0');
      expect(changed).toBe(true);
    });

    it('strips only the provider segment of a multi-segment id when no upstreamModelId was configured', async () => {
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'org/gpt-4', input: 5, output: 15 }]));
      const { upstreamModelId: _unused, ...noUpstream } = makeModel({ id: 'openai/org/gpt-4' });
      mockModels([noUpstream as ModelConfig]);
      const changed = await syncModelsFromCatalog('0.3.0');
      expect(changed).toBe(true);
    });

    it('passes pkgVersion to catalogFetcher.get', async () => {
      mockGet.mockResolvedValue({});
      mockModels([]);
      await syncModelsFromCatalog('1.2.3');
      expect(mockGet).toHaveBeenCalledWith('1.2.3');
    });
  });

  describe('field updates', () => {
    it('updates inputPerMillion from catalog value', async () => {
      const m = makeModel({ cost: { inputPerMillion: 30, outputPerMillion: 60 } });
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 60 }]));
      mockModels([m]);
      await syncModelsFromCatalog('0.3.0');
      expect(written().cost.inputPerMillion).toBe(5);
    });

    it('updates outputPerMillion from catalog value', async () => {
      const m = makeModel({ cost: { inputPerMillion: 5, outputPerMillion: 60 } });
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 20 }]));
      mockModels([m]);
      await syncModelsFromCatalog('0.3.0');
      expect(written().cost.outputPerMillion).toBe(20);
    });

    it('updates cachePerMillion when present in catalog', async () => {
      const m = makeModel({ cost: { inputPerMillion: 5, outputPerMillion: 20 } });
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 20, cache: 1.25 }]));
      mockModels([m]);
      await syncModelsFromCatalog('0.3.0');
      expect(written().cost.cachePerMillion).toBe(1.25);
    });

    it('removes cachePerMillion when the catalog drops it', async () => {
      const m = makeModel({ cost: { inputPerMillion: 5, outputPerMillion: 20, cachePerMillion: 99 } });
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 20 }]));
      mockModels([m]);
      await syncModelsFromCatalog('0.3.0');
      expect(written().cost).not.toHaveProperty('cachePerMillion');
      expect(written().catalogDefaults).not.toHaveProperty('cachePerMillion');
    });

    it('removes cacheWritePerMillion, pricingTiers, contextWindow and capabilities when the catalog drops them', async () => {
      const tiers = [{ metric: 'input' as const, above: 200000, inputPerMillion: 6, outputPerMillion: 22 }];
      const m = makeModel({
        cost: { inputPerMillion: 5, outputPerMillion: 20, cacheWritePerMillion: 7, pricingTiers: tiers },
        contextWindow: 128000,
        capabilities: { vision: true },
      });
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 20 }]));
      mockModels([m]);
      await syncModelsFromCatalog('0.3.0');
      const w = written();
      expect(w.cost).not.toHaveProperty('cacheWritePerMillion');
      expect(w.cost).not.toHaveProperty('pricingTiers');
      expect(w.contextWindow).toBe(0);
      expect(w).not.toHaveProperty('capabilities');
      expect(w.cost).toEqual({ inputPerMillion: 5, outputPerMillion: 20 });
      expect(w.catalogDefaults).toEqual({ inputPerMillion: 5, outputPerMillion: 20 });
    });

    it('keeps overridden fields when the catalog drops them', async () => {
      const tiers = [{ metric: 'input' as const, above: 200000, inputPerMillion: 6, outputPerMillion: 22 }];
      const m = makeModel({
        cost: { inputPerMillion: 5, outputPerMillion: 20, cachePerMillion: 9, cacheWritePerMillion: 7, pricingTiers: tiers },
        contextWindow: 128000,
        capabilities: { vision: true },
        fieldOverrides: { cachePerMillion: true, cacheWritePerMillion: true, pricingTiers: true, contextWindow: true, capabilities: true },
      });
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 20 }]));
      mockModels([m]);
      await syncModelsFromCatalog('0.3.0');
      const w = written();
      expect(w.cost).toEqual({ inputPerMillion: 5, outputPerMillion: 20, cachePerMillion: 9, cacheWritePerMillion: 7, pricingTiers: tiers });
      expect(w.contextWindow).toBe(128000);
      expect(w.capabilities).toEqual({ vision: true });
    });

    it('does not mark changed when cachePerMillion already matches catalog', async () => {
      const catalogDefaults = { inputPerMillion: 5, outputPerMillion: 20, cachePerMillion: 1.25 };
      const m = makeModel({ cost: { inputPerMillion: 5, outputPerMillion: 20, cachePerMillion: 1.25 }, catalogDefaults });
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 20, cache: 1.25 }]));
      mockModels([m]);
      const changed = await syncModelsFromCatalog('0.3.0');
      expect(changed).toBe(false);
    });

    it('does not mark changed when cacheWritePerMillion already matches catalog', async () => {
      const catalogDefaults = { inputPerMillion: 5, outputPerMillion: 20, cacheWritePerMillion: 3.75 };
      const m = makeModel({ cost: { inputPerMillion: 5, outputPerMillion: 20, cacheWritePerMillion: 3.75 }, catalogDefaults });
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 20, cacheWrite: 3.75 }]));
      mockModels([m]);
      const changed = await syncModelsFromCatalog('0.3.0');
      expect(changed).toBe(false);
    });

    it('updates cacheWritePerMillion when present in catalog', async () => {
      const m = makeModel({ cost: { inputPerMillion: 5, outputPerMillion: 20 } });
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 20, cacheWrite: 3.75 }]));
      mockModels([m]);
      await syncModelsFromCatalog('0.3.0');
      expect(written().cost.cacheWritePerMillion).toBe(3.75);
    });

    it('updates contextWindow when present in catalog', async () => {
      const m = makeModel();
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 20, contextWindow: 128000 }]));
      mockModels([m]);
      await syncModelsFromCatalog('0.3.0');
      expect(written().contextWindow).toBe(128000);
    });

    it('does not mark changed when contextWindow already matches catalog', async () => {
      const catalogDefaults = { inputPerMillion: 5, outputPerMillion: 20, contextWindow: 128000 };
      const m = makeModel({ cost: { inputPerMillion: 5, outputPerMillion: 20 }, contextWindow: 128000, catalogDefaults });
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 20, contextWindow: 128000 }]));
      mockModels([m]);
      const changed = await syncModelsFromCatalog('0.3.0');
      expect(changed).toBe(false);
    });

    it('updates capabilities when present in catalog', async () => {
      const m = makeModel();
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 20, capabilities: { vision: true } }]));
      mockModels([m]);
      await syncModelsFromCatalog('0.3.0');
      expect(written().capabilities).toEqual({ vision: true });
    });

    it('does not mark changed when pricingTiers and capabilities already match catalog', async () => {
      const tiers = [{ metric: 'output', above: 1000000, inputPerMillion: 3, outputPerMillion: 9 }];
      const caps = { vision: true };
      const catalogDefaults = { inputPerMillion: 5, outputPerMillion: 20, pricingTiers: tiers, capabilities: caps };
      const m = makeModel({ cost: { inputPerMillion: 5, outputPerMillion: 20, pricingTiers: tiers } as never, capabilities: caps, catalogDefaults } as never);
      mockGet.mockResolvedValue(openaiCatalog([{
        id: 'gpt-4', input: 5, output: 20, capabilities: caps,
        pricingTiers: [{ metric: 'output', above: 1000000, input: 3, output: 9 }],
      }]));
      mockModels([m]);
      expect(await syncModelsFromCatalog('0.3.0')).toBe(false);
      expect(mockWriteConfig).not.toHaveBeenCalled();
    });

    it('maps pricingTiers fields correctly', async () => {
      const m = makeModel();
      mockGet.mockResolvedValue(openaiCatalog([{
        id: 'gpt-4', input: 5, output: 20,
        pricingTiers: [{ metric: 'output', above: 1000000, input: 3, output: 9, cache: 1.5 }],
      }]));
      mockModels([m]);
      await syncModelsFromCatalog('0.3.0');
      expect(written().cost.pricingTiers).toEqual([{
        metric: 'output', above: 1000000, inputPerMillion: 3, outputPerMillion: 9, cachePerMillion: 1.5,
      }]);
    });

    it('omits cachePerMillion from pricingTier when cache absent', async () => {
      const m = makeModel();
      mockGet.mockResolvedValue(openaiCatalog([{
        id: 'gpt-4', input: 5, output: 20,
        pricingTiers: [{ metric: 'output', above: 1000000, input: 3, output: 9 }],
      }]));
      mockModels([m]);
      await syncModelsFromCatalog('0.3.0');
      expect(written().cost.pricingTiers?.[0]).not.toHaveProperty('cachePerMillion');
    });

    it('stores catalogDefaults on model after sync', async () => {
      const m = makeModel();
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 20, contextWindow: 128000 }]));
      mockModels([m]);
      await syncModelsFromCatalog('0.3.0');
      expect(written().catalogDefaults).toEqual({ inputPerMillion: 5, outputPerMillion: 20, contextWindow: 128000 });
    });
  });

  describe('field override respect', () => {
    it('skips inputPerMillion when overridden (fieldOverrides-pinned value survives a sync tick)', async () => {
      const m = makeModel({ cost: { inputPerMillion: 99, outputPerMillion: 20 }, fieldOverrides: { inputPerMillion: true } });
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 20 }]));
      mockModels([m]);
      await syncModelsFromCatalog('0.3.0');
      expect(written().cost.inputPerMillion).toBe(99);
    });

    it('skips outputPerMillion when overridden', async () => {
      const m = makeModel({ cost: { inputPerMillion: 5, outputPerMillion: 99 }, fieldOverrides: { outputPerMillion: true } });
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 20 }]));
      mockModels([m]);
      await syncModelsFromCatalog('0.3.0');
      expect(written().cost.outputPerMillion).toBe(99);
    });

    it('skips cachePerMillion when overridden', async () => {
      const m = makeModel({ cost: { inputPerMillion: 5, outputPerMillion: 20, cachePerMillion: 99 }, fieldOverrides: { cachePerMillion: true } });
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 20, cache: 1.25 }]));
      mockModels([m]);
      await syncModelsFromCatalog('0.3.0');
      expect(written().cost.cachePerMillion).toBe(99);
    });

    it('skips cacheWritePerMillion when overridden', async () => {
      const m = makeModel({ cost: { inputPerMillion: 5, outputPerMillion: 20, cacheWritePerMillion: 99 }, fieldOverrides: { cacheWritePerMillion: true } });
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 20, cacheWrite: 3.75 }]));
      mockModels([m]);
      await syncModelsFromCatalog('0.3.0');
      expect(written().cost.cacheWritePerMillion).toBe(99);
    });

    it('skips contextWindow when overridden', async () => {
      const m = makeModel({ contextWindow: 99999, fieldOverrides: { contextWindow: true } });
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 20, contextWindow: 128000 }]));
      mockModels([m]);
      await syncModelsFromCatalog('0.3.0');
      expect(written().contextWindow).toBe(99999);
    });

    it('skips capabilities when overridden', async () => {
      const m = makeModel({ capabilities: { vision: false }, fieldOverrides: { capabilities: true } });
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 20, capabilities: { vision: true } }]));
      mockModels([m]);
      await syncModelsFromCatalog('0.3.0');
      expect(written().capabilities).toEqual({ vision: false });
    });

    it('skips pricingTiers when overridden', async () => {
      const existing = [{ metric: 'output', above: 0, inputPerMillion: 99, outputPerMillion: 99 }];
      const m = makeModel({
        cost: { inputPerMillion: 5, outputPerMillion: 20, pricingTiers: existing },
        fieldOverrides: { pricingTiers: true },
      });
      mockGet.mockResolvedValue(openaiCatalog([{
        id: 'gpt-4', input: 5, output: 20,
        pricingTiers: [{ metric: 'output', above: 1000000, input: 3, output: 9 }],
      }]));
      mockModels([m]);
      await syncModelsFromCatalog('0.3.0');
      expect(written().cost.pricingTiers).toEqual(existing);
    });
  });

  describe('writeConfig behavior', () => {
    it('calls writeConfig and returns true when a field changes, writing the result back to instances', async () => {
      const m = makeModel({ cost: { inputPerMillion: 30, outputPerMillion: 60 } });
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 60 }]));
      mockModels([m]);
      const changed = await syncModelsFromCatalog('0.3.0');
      expect(changed).toBe(true);
      expect(mockWriteConfig).toHaveBeenCalledOnce();
      expect(mockWriteConfig.mock.calls[0]?.[0]).toBe('instances');
      expect(mockWriteConfig.mock.calls[0]?.[1]).toHaveLength(1);
      expect(written().id).toBe(m.id);
      expect(written().cost.inputPerMillion).toBe(5);
    });

    it('does not call writeConfig and returns false when nothing changes', async () => {
      const catalogDefaults = { inputPerMillion: 5, outputPerMillion: 20 };
      const m = makeModel({ cost: { inputPerMillion: 5, outputPerMillion: 20 }, catalogDefaults });
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 20 }]));
      mockModels([m]);
      const changed = await syncModelsFromCatalog('0.3.0');
      expect(changed).toBe(false);
      expect(mockWriteConfig).not.toHaveBeenCalled();
    });

    it('calls writeConfig once even with multiple changed models', async () => {
      const m1 = makeModel({ id: 'openai/gpt-4', cost: { inputPerMillion: 99, outputPerMillion: 60 } });
      const m2 = makeModel({ id: 'openai/gpt-5', cost: { inputPerMillion: 30, outputPerMillion: 99 } });
      mockGet.mockResolvedValue({
        openai: {
          endpoint: '...', models: [
            { id: 'gpt-4', input: 5, output: 60 },
            { id: 'gpt-5', input: 30, output: 10 },
          ],
        },
      });
      mockModels([m1, m2]);
      await syncModelsFromCatalog('0.3.0');
      expect(mockWriteConfig).toHaveBeenCalledTimes(1);
    });

    it('returns false with empty models list', async () => {
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 20 }]));
      mockModels([]);
      const changed = await syncModelsFromCatalog('0.3.0');
      expect(changed).toBe(false);
      expect(mockWriteConfig).not.toHaveBeenCalled();
    });

    it('updates catalogDefaults even when field values already match', async () => {
      // values match but catalogDefaults is undefined → still marks changed
      const m = makeModel({ cost: { inputPerMillion: 5, outputPerMillion: 20 } });
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 20 }]));
      mockModels([m]);
      const changed = await syncModelsFromCatalog('0.3.0');
      expect(changed).toBe(true);
      expect(written().catalogDefaults).toEqual({ inputPerMillion: 5, outputPerMillion: 20 });
    });

    it('writes the updated cost back onto the ModelInstance record (readConfig(\'instances\') shape, not the dead models.json)', async () => {
      const m = makeModel({ cost: { inputPerMillion: 30, outputPerMillion: 60 } });
      mockGet.mockResolvedValue(openaiCatalog([{ id: 'gpt-4', input: 5, output: 60 }]));
      mockModels([m]);
      await syncModelsFromCatalog('0.3.0');

      const [key, persisted] = mockWriteConfig.mock.calls[0]!;
      expect(key).toBe('instances');
      const instance = (persisted as any[])[0];
      // ModelInstance shape: connectionId + upstreamModelId, not the flat ModelConfig/EffectiveModel
      // fields (provider, endpoint, name) that only exist on the resolved effective model.
      expect(instance.connectionId).toBeDefined();
      expect(instance.upstreamModelId).toBe('gpt-4');
      expect(instance.cost.inputPerMillion).toBe(5);
      expect(instance.provider).toBeUndefined();
      expect(instance.endpoint).toBeUndefined();
    });
  });
});
