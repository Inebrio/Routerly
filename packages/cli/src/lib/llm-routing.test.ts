import { describe, it, expect } from 'vitest';
import type { RouterConfig, RouterEffectiveRouting } from '@routerly/shared';
import { applyLlmRoutingOptions, llmRoutingLines } from './llm-routing.js';

const llm = (config: Record<string, unknown> = {}, enabled = true) => ({ id: 'p1', type: 'llm', enabled, config }) as never;
const router = (over: Partial<RouterConfig> = {}): RouterConfig => ({ id: 'r1', name: 'api', models: [], routingModelId: 'old', fallbackRoutingModelIds: ['x'], ...over }) as RouterConfig;

describe('applyLlmRoutingOptions', () => {
  it('writes model, reserves and timeout on the llm policy, leaves the router default and the other policies alone', () => {
    const r = router({ policies: [{ id: 'c', type: 'cheapest', enabled: true, config: {} } as never, llm({ routingModelId: 'm' }, false)] });
    const out = applyLlmRoutingOptions(r, { routingModel: 'a', fallbackModels: 'b, c', routingTimeoutMs: '4000' });
    expect(out.policies![1]).toMatchObject({ enabled: false, config: { routingModelId: 'a', fallbackModelIds: ['b', 'c'], timeoutMs: 4000 } });
    expect(out.policies![0]).toBe(r.policies![0]);
    expect(out.routingModelId).toBe('old');
    expect(out.fallbackRoutingModelIds).toEqual(['x']);
    expect(out.notes).toEqual([]);
  });

  it('empty reserves clear them and "none" clears the timeout', () => {
    const r = router({ policies: [llm({ fallbackModelIds: ['b'], timeoutMs: 3000 })] });
    const out = applyLlmRoutingOptions(r, { fallbackModels: '', routingTimeoutMs: 'none' });
    expect(out.policies![0]!.config).toEqual({ fallbackModelIds: [] });
  });

  it('without an llm policy it updates the router default and says so; a timeout is refused', () => {
    const out = applyLlmRoutingOptions(router(), { routingModel: 'n', fallbackModels: 'y' });
    expect(out).toMatchObject({ routingModelId: 'n', fallbackRoutingModelIds: ['y'], policies: undefined });
    expect(out.notes[0]).toContain('no llm routing policy');
    expect(() => applyLlmRoutingOptions(router(), { routingTimeoutMs: '4000' })).toThrow('needs an llm routing policy');
  });

  it('warns when a routing profile is linked and validates the timeout bounds', () => {
    const r = router({ routingProfileId: 'prof', policies: [llm()] });
    expect(applyLlmRoutingOptions(r, { routingModel: 'a' }).notes[0]).toContain('routing profile prof');
    expect(() => applyLlmRoutingOptions(r, { routingTimeoutMs: '100' })).toThrow('between 500 and 120000');
  });

  it('changes nothing without options', () => {
    const r = router({ policies: [llm()] });
    expect(applyLlmRoutingOptions(r, {}).policies).toBe(r.policies);
  });
});

describe('llmRoutingLines', () => {
  const eff = (over: Partial<RouterEffectiveRouting>): RouterEffectiveRouting => ({ routingProfile: null, optimizerProfile: null, policies: [], policiesSource: 'router', rankingAlgorithm: 'default', ...over }) as RouterEffectiveRouting;
  it('shows the effective models with their source', () => {
    const lines = llmRoutingLines(router(), eff({ llmRouting: { model: 'm', fallbackModelIds: ['r1'], timeoutMs: 5000, source: 'policy' } }));
    expect(lines.join('\n')).toContain('m (from the llm policy)');
    expect(lines.join('\n')).toContain('r1');
    expect(lines.join('\n')).toContain('5000ms');
  });
  it('shows a policy that is off with its own values', () => {
    const lines = llmRoutingLines(router(), eff({ policies: [llm({ routingModelId: 'own', fallbackModelIds: ['q'] }, false)] }));
    expect(lines.join('\n')).toContain('own (llm policy not running)');
    expect(lines.join('\n')).toContain('q');
  });
});
