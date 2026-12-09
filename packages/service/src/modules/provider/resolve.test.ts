import { describe, it, expect } from 'vitest';
import { resolveEffectiveModel, connectionEndpoint } from './resolve.js';
import { buildUpstreamUrl } from '../api-reverse-proxy/passthrough.js';
import type { ModelInstance, ProviderConnection } from '@routerly/shared';

describe('resolveEffectiveModel', () => {
  it('produces a ModelConfig-shaped effective model', () => {
    const conn: ProviderConnection = {
      id: 'c1',
      providerId: 'anthropic',
      label: 'A',
      credentials: { apiKey: 'sk-x' },
      endpoint: 'https://api.anthropic.com',
      enabled: true,
    };
    const inst: ModelInstance = {
      id: 'anthropic/claude',
      connectionId: 'c1',
      upstreamModelId: 'claude-3-5-sonnet',
      cost: { inputPerMillion: 3, outputPerMillion: 15 },
      contextWindow: 200000,
    };
    const eff = resolveEffectiveModel(inst, conn);
    expect(eff.provider).toBe('anthropic');
    expect(eff.apiKey).toBe('sk-x');
    expect(eff.endpoint).toBe('https://api.anthropic.com');
    expect(eff.upstreamModelId).toBe('claude-3-5-sonnet');
    expect(eff.id).toBe('anthropic/claude');
  });

  it.each(['anthropic', 'anthropic-oauth'])('defaults a missing %s endpoint so /v1/messages gets a valid URL (ROUT-284)', (providerId) => {
    const conn = { id: 'c1', providerId, label: 'A', credentials: { apiKey: 't' }, enabled: true } as ProviderConnection;
    const inst = { id: 'm', connectionId: 'c1', upstreamModelId: 'm', cost: { inputPerMillion: 0, outputPerMillion: 0 }, contextWindow: 0 } as ModelInstance;
    const eff = resolveEffectiveModel(inst, conn);
    expect(eff.endpoint).toBe('https://api.anthropic.com');
    expect(buildUpstreamUrl(eff, '/v1/messages')).toBe('https://api.anthropic.com/v1/messages');
  });

  it('defaults a missing anthropic-web endpoint to claude.ai so /v1/messages gets a valid URL (ROUT-302)', () => {
    const conn = { id: 'c1', providerId: 'anthropic-web', label: 'A', credentials: { apiKey: 't' }, enabled: true } as ProviderConnection;
    const inst = { id: 'm', connectionId: 'c1', upstreamModelId: 'm', cost: { inputPerMillion: 0, outputPerMillion: 0 }, contextWindow: 0 } as ModelInstance;
    const eff = resolveEffectiveModel(inst, conn);
    expect(buildUpstreamUrl(eff, '/v1/messages')).toBe('https://claude.ai/v1/messages');
  });

  it('carries the instance timeout to the effective model', () => {
    const conn = { id: 'c1', providerId: 'custom', label: 'A', credentials: {}, endpoint: 'http://x', enabled: true } as ProviderConnection;
    const inst = { id: 'm', connectionId: 'c1', upstreamModelId: 'm', cost: { inputPerMillion: 0, outputPerMillion: 0 }, contextWindow: 0, timeout: 5000 } as ModelInstance;
    expect(resolveEffectiveModel(inst, conn).timeout).toBe(5000);
  });

  it('maps aws credentials for bedrock connections', () => {
    const conn: ProviderConnection = {
      id: 'c2',
      providerId: 'bedrock',
      label: 'B',
      credentials: { awsAccessKeyId: 'k', awsSecretAccessKey: 's', awsRegion: 'us-east-1' },
      enabled: true,
    };
    const inst: ModelInstance = {
      id: 'bedrock/claude',
      connectionId: 'c2',
      upstreamModelId: 'anthropic.claude',
      cost: { inputPerMillion: 3, outputPerMillion: 15 },
      contextWindow: 200000,
    };
    const eff = resolveEffectiveModel(inst, conn);
    expect(eff.awsRegion).toBe('us-east-1');
  });

  describe('quotaHeader (ROUT-1199)', () => {
    const inst = { id: 'anthropic/claude', connectionId: 'c1', upstreamModelId: 'claude', contextWindow: 1000 } as ModelInstance;
    const conn = (quota?: object) => ({ id: 'c1', providerId: 'anthropic', label: 'C', credentials: { apiKey: 'k' }, ...(quota ? { quota } : {}) }) as unknown as ProviderConnection;
    it('is derived only when the connection turned the header source off', () => {
      expect(resolveEffectiveModel(inst, conn({ header: false })).quotaHeader).toBe(false);
      expect(resolveEffectiveModel(inst, conn({ header: true })).quotaHeader).toBeUndefined();
      expect(resolveEffectiveModel(inst, conn()).quotaHeader).toBeUndefined();
    });
  });

  describe('upstreamModelId (ROUT-283)', () => {
    const conn = { id: 'c1', providerId: 'openai', label: 'A', credentials: {}, enabled: true } as ProviderConnection;
    const mk = (id: string, upstreamModelId: string) =>
      ({ id, connectionId: 'c1', upstreamModelId, cost: { inputPerMillion: 0, outputPerMillion: 0 }, contextWindow: 0 }) as ModelInstance;
    it('strips the provider prefix when stored upstreamModelId equals the full id', () => {
      const eff = resolveEffectiveModel(mk('openai/gpt-4.1-nano', 'openai/gpt-4.1-nano'), conn);
      expect(eff.upstreamModelId).toBe('gpt-4.1-nano');
      expect(eff.name).toBe('gpt-4.1-nano');
    });
    it('keeps an explicit alias', () => {
      expect(resolveEffectiveModel(mk('openai/my-alias', 'gpt-4o'), conn).upstreamModelId).toBe('gpt-4o');
    });
    it('leaves ids without a slash alone', () => {
      expect(resolveEffectiveModel(mk('m', 'm'), conn).upstreamModelId).toBe('m');
    });
  });

  it.each(['deepseek', 'groq', 'together', 'perplexity', 'xai', 'mistral', 'cohere', 'fireworks', 'cerebras', 'zerogpu', 'deepinfra', 'ollama-cloud'])('defaults a missing %s endpoint (ROUT-367)', (providerId) => {
    const conn: ProviderConnection = { id: 'c', providerId, label: 'L', credentials: { apiKey: 'k' }, enabled: true };
    const inst: ModelInstance = { id: `${providerId}/m`, connectionId: 'c', upstreamModelId: 'm', cost: { inputPerMillion: 1, outputPerMillion: 1 }, contextWindow: 1000 };
    expect(resolveEffectiveModel(inst, conn).endpoint).toMatch(/^https:\/\//);
  });

  it('defaults a missing omniroute endpoint to the local OmniRoute and connectionEndpoint agrees (ROUT-616)', () => {
    const conn: ProviderConnection = { id: 'c', providerId: 'omniroute', label: 'L', credentials: {}, enabled: true };
    const inst: ModelInstance = { id: 'omniroute/auto/best-coding', connectionId: 'c', upstreamModelId: 'auto/best-coding', cost: { inputPerMillion: 0, outputPerMillion: 0 }, contextWindow: 1000 };
    expect(resolveEffectiveModel(inst, conn).endpoint).toBe('http://localhost:20128/v1');
    expect(connectionEndpoint(conn)).toBe('http://localhost:20128/v1');
    expect(connectionEndpoint({ ...conn, endpoint: 'http://h:1/v1' })).toBe('http://h:1/v1');
    expect(connectionEndpoint({ ...conn, providerId: 'custom' })).toBeUndefined();
  });

  describe('model state (ROUT-437)', () => {
    const conn: ProviderConnection = { id: 'c', providerId: 'openai', label: 'L', credentials: { apiKey: 'k' }, enabled: true };
    const base = { id: 'openai/m', connectionId: 'c', upstreamModelId: 'm', cost: { inputPerMillion: 1, outputPerMillion: 1 }, contextWindow: 1000 };

    it('copies enabled, source, isNew and unavailable from the instance', () => {
      const eff = resolveEffectiveModel({ ...base, enabled: false, source: 'catalog', isNew: true, unavailable: 'removed' } as ModelInstance, conn);
      expect(eff).toMatchObject({ enabled: false, source: 'catalog', isNew: true, unavailable: 'removed' });
    });

    it('carries who marked the instance unavailable (a test)', () => {
      const eff = resolveEffectiveModel({ ...base, enabled: false, source: 'catalog', unavailable: 'not_offered', unavailableBy: 'test' } as ModelInstance, conn);
      expect(eff).toMatchObject({ unavailable: 'not_offered', unavailableBy: 'test' });
    });

    it('leaves the fields absent when the instance has none', () => {
      const eff = resolveEffectiveModel(base as ModelInstance, conn);
      for (const k of ['enabled', 'source', 'isNew', 'unavailable', 'unavailableBy']) expect(eff).not.toHaveProperty(k);
    });
  });

  it('flags models of a decision provider as decision, with the default endpoint; chat providers are untouched', () => {
    const mk = (providerId: string): ProviderConnection => ({ id: 'c', providerId, label: 'L', credentials: { apiKey: 'k' }, enabled: true });
    const inst: ModelInstance = { id: 'x/m', connectionId: 'c', upstreamModelId: 'm', cost: { inputPerMillion: 0, outputPerMillion: 0 }, contextWindow: 0, capabilities: { json: true } };
    const ts = resolveEffectiveModel(inst, mk('typesafe'));
    expect(ts.capabilities).toEqual({ json: true, decision: true });
    expect(ts.endpoint).toBe('https://api.typesafe.ai/v1');
    expect(resolveEffectiveModel(inst, mk('openai')).capabilities).toEqual({ json: true });
  });
});

describe('reasoning clamp from the Ollama detection (ROUT-1322)', () => {
  const conn: ProviderConnection = { id: 'c1', providerId: 'ollama', label: 'o', credentials: {}, enabled: true };
  const at = '2026-12-09T00:00:00.000Z';
  const resolve = (capabilities: ModelInstance['capabilities'], detectedDefaults?: ModelInstance['detectedDefaults']) => {
    const inst: ModelInstance = { id: 'o/m', connectionId: 'c1', upstreamModelId: 'm', contextWindow: 0, ...(capabilities ? { capabilities } : {}), ...(detectedDefaults ? { detectedDefaults } : {}) };
    const before = structuredClone(inst);
    const eff = resolveEffectiveModel(inst, conn);
    expect(inst).toEqual(before); // the stored instance is never changed
    return eff;
  };

  it('a model Ollama declares not reasoning runs without thinking nor level', () => {
    const eff = resolve({ thinking: true, thinkingLevel: 'high', tools: true }, { thinking: false, source: 'ollama', at });
    expect(eff.capabilities).toEqual({ thinking: false, tools: true });
    expect(eff.detectedDefaults).toEqual({ thinking: false, source: 'ollama', at });
  });
  it('a level outside the detected levels is dropped, a listed one kept', () => {
    expect(resolve({ thinking: true, thinkingLevel: 'high' }, { thinking: true, levels: ['low'], source: 'ollama', at }).capabilities).toEqual({ thinking: true });
    expect(resolve({ thinkingLevel: 'medium' }, { thinking: true, levels: ['low', 'medium', 'high'], source: 'ollama', at }).capabilities).toEqual({ thinkingLevel: 'medium' });
  });
  it('unknown levels or no detection change nothing', () => {
    expect(resolve({ thinking: true, thinkingLevel: 'high' }, { thinking: true, source: 'ollama', at }).capabilities).toEqual({ thinking: true, thinkingLevel: 'high' });
    expect(resolve({ thinking: true, thinkingLevel: 'high' }).capabilities).toEqual({ thinking: true, thinkingLevel: 'high' });
    expect(resolve({ thinking: false }, { thinking: false, source: 'ollama', at }).capabilities).toEqual({ thinking: false });
  });
});
