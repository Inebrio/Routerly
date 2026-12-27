import type { ExportState } from '../modules/config-transfer/document.js';

/**
 * A realistic configuration for the import preview tests (ROUT-1318): an API-key and an OAuth connection, three
 * models, a routing profile with a nested fallback, a router, an orchestrator and a passthrough, a parent and a child
 * spend group, an experiment with a judge, and tokens on routers and experiment.
 */
export function realisticState(): Required<ExportState> {
  return {
    connections: [
      { id: 'c-openai', providerId: 'openai', label: 'OpenAI prod', enabled: true, credentials: { apiKey: 'sk-openai-KNOWN' } },
      { id: 'c-claude', providerId: 'anthropic-oauth', label: 'Claude Max', enabled: true, credentials: { oauthEnc: 'enc-claude-token' } },
    ],
    instances: [
      { id: 'openai-prod/gpt-4o', connectionId: 'c-openai', upstreamModelId: 'gpt-4o', contextWindow: 128000, cost: { inputPerMillion: 2.5, outputPerMillion: 10 } },
      { id: 'openai-prod/gpt-4o-mini', connectionId: 'c-openai', upstreamModelId: 'gpt-4o-mini', contextWindow: 128000, enabled: true, source: 'catalog', catalogDefaults: { contextWindow: 128000 } },
      { id: 'claude-max/sonnet', connectionId: 'c-claude', upstreamModelId: 'claude-sonnet', contextWindow: 200000 },
    ] as Required<ExportState>['instances'],
    profiles: [
      {
        id: 'p-route', kind: 'routing', label: 'Cheap first', version: 3, builtin: false, selector: 'weighted', fallbackStrategy: 'next',
        policies: [{ type: 'llm', config: { model: 'openai-prod/gpt-4o-mini', fallbackModelIds: ['claude-max/sonnet'] } }],
      },
    ] as unknown as Required<ExportState>['profiles'],
    routers: [
      {
        id: 'r-main', name: 'Main', description: 'The main router', routingProfileId: 'p-route', timeoutMs: 60000, autoRouting: true,
        models: [{ modelId: 'openai-prod/gpt-4o' }, { modelId: 'openai-prod/gpt-4o-mini' }], routingModelId: 'openai-prod/gpt-4o-mini',
        fallbackRoutingModelIds: ['claude-max/sonnet'], quotaLastResort: true, forwardUnreadableRequests: true,
        tokens: [{ id: 't-main', token: 'sk-rt-main-KNOWN', tokenSnippet: 'sk-rt-main', createdAt: '2026-11-01T00:00:00.000Z', lastUsedAt: '2026-12-01T00:00:00.000Z', models: [{ modelId: 'openai-prod/gpt-4o' }] }],
        members: [{ userId: 'u-admin', role: 'admin', origin: 'creator' }], revision: 'rev-1',
      },
      {
        id: 'r-two', name: 'Second', timeoutMs: 60000, autoRouting: true, models: [{ modelId: 'claude-max/sonnet' }],
        tokens: [{ id: 't-two', token: 'sk-rt-two-KNOWN', tokenSnippet: 'sk-rt-two-', createdAt: '2026-11-01T00:00:00.000Z' }], members: [],
      },
      {
        id: 'r-orch', name: 'Orchestra', kind: 'orchestrator', timeoutMs: 60000, autoRouting: true, models: [], candidates: [{ routerId: 'r-main' }, { routerId: 'r-two' }],
        tokens: [], members: [],
      },
      {
        id: 'r-pass', name: 'Main', kind: 'passthrough', slug: 'main', timeoutMs: 60000, autoRouting: true, models: [{ modelId: '__passthrough__' }],
        tokens: [], members: [],
      },
    ] as unknown as Required<ExportState>['routers'],
    spendGroups: [
      { id: 'g-parent', name: 'Company', routerIds: ['r-main'], limits: [], createdAt: '2026-11-01' },
      { id: 'g-child', name: 'Team', parentId: 'g-parent', routerIds: ['r-two'], limits: [], createdAt: '2026-11-01' },
    ] as unknown as Required<ExportState>['spendGroups'],
    experiments: [
      {
        id: 'e-ab', name: 'Main vs second', rotation: 'random', variants: [{ id: 'v1', routerId: 'r-main' }, { id: 'v2', routerId: 'r-two' }],
        judge: { modelId: 'claude-max/sonnet' }, judgeScores: { v1: 0.7 },
        tokens: [{ id: 't-exp', token: 'sk-ex-ab-KNOWN', tokenSnippet: 'sk-ex-ab-K', createdAt: '2026-11-01T00:00:00.000Z' }], createdAt: '2026-11-01',
      },
    ] as unknown as Required<ExportState>['experiments'],
  };
}
