import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CallConfig, ModelConfig, RouterConfig } from '@routerly/shared';

// The whole chain, not a stub of decide(): tier policy -> decideSafe -> chatDecide -> OllamaAdapter -> HTTP (ROUT-1017).
const { mockCreate } = vi.hoisted(() => ({ mockCreate: vi.fn() }));
vi.mock('openai', () => ({
  default: vi.fn().mockImplementation(function (this: { chat: unknown }) {
    this.chat = { completions: { create: mockCreate } };
  }),
}));

const { decideCallConfig } = await import('./call-config-policies.js');

const local = { id: 'ollama/qwen3.5:9b', provider: 'ollama', endpoint: 'http://taz:11434/v1', capabilities: { decision: true }, cost: { inputPerMillion: 0, outputPerMillion: 0 } } as unknown as ModelConfig;
const tiers = { low: { effort: 'low' as const }, medium: { effort: 'medium' as const }, high: { effort: 'high' as const } };
const cfg: CallConfig = { enabled: true, tiers, policies: [{ type: 'decision', enabled: true, config: { model: local.id } }] };
const short = { model: 'x', messages: [{ role: 'user', content: 'Prove there are infinitely many primes' }] } as never;
const deps = { models: async () => [local], requirements: async () => ({}), track: async () => {}, limits: async () => {} };

describe('call-config decision policy on a local Ollama model (ROUT-1017)', () => {
  afterEach(() => { mockCreate.mockReset(); });

  it('decides the tier from a bare answers map, asking Ollama with reasoning off', async () => {
    mockCreate.mockResolvedValue({
      choices: [{ message: { content: '{"complexity": {"type": "choice", "choice": "high", "confidence": 0.95, "probabilities": {"low": 0.02, "medium": 0.03, "high": 0.95}}}' } }],
      usage: { prompt_tokens: 180, completion_tokens: 57 },
    });
    const d = await decideCallConfig(short, cfg, 'router', { router: { id: 'r1' } as RouterConfig, deps });
    expect(d.policies![0]).toMatchObject({ type: 'decision', status: 'ok', model: local.id });
    expect(d.tier).toBe('high');
    expect(d.fallback).toBeFalsy();
    const body = mockCreate.mock.calls[0]![0];
    expect(body).toMatchObject({ model: 'qwen3.5:9b', reasoning_effort: 'none', temperature: 0 });
  });

  it('an empty answer (all tokens spent reasoning) is a failed policy, the mechanical tier applies', async () => {
    mockCreate.mockResolvedValue({ choices: [{ message: { content: '' } }], usage: { prompt_tokens: 180, completion_tokens: 280 } });
    const d = await decideCallConfig(short, cfg, 'router', { router: { id: 'r1' } as RouterConfig, deps });
    expect(d.policies![0]).toMatchObject({ type: 'decision', status: 'failed' });
    expect(d.fallback).toBe(true);
  });

  it('values mode: the bare answers map sets effort and the cap inside the columns', async () => {
    const t = { low: { effort: 'low' as const, maxOutputTokens: 512 }, high: { effort: 'high' as const, maxOutputTokens: 8192 } };
    mockCreate.mockResolvedValue({
      choices: [{ message: { content: JSON.stringify({
        complexity: { type: 'choice', choice: 'high', confidence: 0.95 },
        effort: { type: 'choice', choice: 'medium', confidence: 0.9 },
        length: { type: 'score', score: 4, confidence: 0.9 },
      }) } }],
      usage: { prompt_tokens: 300, completion_tokens: 180 },
    });
    const values: CallConfig = { enabled: true, tiers: t, policies: [{ type: 'decision', enabled: true, config: { model: local.id, mode: 'values' } }] };
    const d = await decideCallConfig(short, values, 'router', { router: { id: 'r1' } as RouterConfig, deps });
    expect(d.policies![0]).toMatchObject({ status: 'ok' });
    expect(d.desired).toEqual({ effort: 'medium', maxOutputTokens: 8192 });
  });

  it('Ollama down: the policy fails as unreachable, the request is still decided', async () => {
    mockCreate.mockRejectedValue(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }));
    const d = await decideCallConfig(short, cfg, 'router', { router: { id: 'r1' } as RouterConfig, deps });
    expect(d.policies![0]).toMatchObject({ type: 'decision', status: 'failed', model: local.id, error: 'fetch failed' });
    expect(d.fallback).toBe(true);
  });

  it('the same Ollama model not declared decision is refused, never called', async () => {
    const chat = { ...local, capabilities: {} } as ModelConfig;
    const d = await decideCallConfig(short, cfg, 'router', { router: { id: 'r1' } as RouterConfig, deps: { ...deps, models: async () => [chat] } });
    expect(d.policies![0]).toMatchObject({ status: 'failed' });
    expect(mockCreate).not.toHaveBeenCalled();
  });
});
