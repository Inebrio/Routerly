import {
  PASSTHROUGH_MODEL_ID,
  effectiveCallPolicies,
  type EffectiveModel,
  type PrivacyClaimView,
  type PrivacyProperty,
  type PrivacyRequirements,
  type RankingDecisionConfig,
  type RouterConfig,
  type RouterPrivacyDiagnostics,
} from '@routerly/shared';
import { readConfig } from '../config/loader.js';
import { listEffectiveModelsIncludingDisabled } from '../provider/list-effective.js';
import { pickCallConfig } from './call-config.js';
import { llmRoutingModels } from './llm-routing-models.js';
import { CUSTOM_PROFILE_ID, resolveRoutingProfile } from './profiles/store.js';
import { auxiliaryRuleOf } from './auxiliary-request.js';
import { evaluatePrivacy, isActive, isClaimExpired, resolvePrivacyRequirements } from './privacy.js';

type Destination = RouterPrivacyDiagnostics['destinations'][number];
type Role = Destination['role'];

const PROPERTIES: PrivacyProperty[] = ['retention', 'training', 'region'];

const rankingModels = (ranking: RankingDecisionConfig | undefined): string[] =>
  ranking ? [ranking.model, ...(ranking.fallbackModelIds ?? [])] : [];

/** Every model a router can send content to, per role, in the documented order (candidates, routing LLM, guardrail, semantic-intent). */
async function destinationModels(router: RouterConfig): Promise<Array<{ modelId: string; role: Role }>> {
  const out: Array<{ modelId: string; role: Role }> = [];
  const seen = new Set<string>();
  const add = (modelId: string | undefined, role: Role): void => {
    if (!modelId || modelId === PASSTHROUGH_MODEL_ID || seen.has(`${role}:${modelId}`)) return;
    seen.add(`${role}:${modelId}`);
    out.push({ modelId, role });
  };
  const profile = await resolveRoutingProfile(router);
  // An orchestrator keeps its ranking choice on itself; its candidate routers in their routing profile.
  const ranking = profile.rankingAlgorithm === 'decision-model' ? profile.rankingDecision : undefined;
  const policies = profile.policies.filter((p) => p.enabled);

  for (const ref of router.models ?? []) add(ref.modelId, 'candidate');
  for (const p of policies.filter((p) => p.type === 'llm')) {
    const llm = llmRoutingModels(p.config, router);
    add(llm.model, 'routing-llm');
    for (const id of llm.fallbackModelIds) add(id, 'routing-llm');
  }
  // Guardrails that are switched off (ROUT-924) send nothing, so their models are not listed.
  for (const rule of router.securityEnabled === true ? router.guardrails?.rules ?? [] : []) {
    if (rule.enabled === false) continue;
    const cfg = rule.config as { modelId?: string; embeddingModelId?: string; fallbackModelIds?: string[] };
    add(rule.type === 'semantic' ? cfg.embeddingModelId : cfg.modelId, 'guardrail');
    if (rule.type !== 'regex') for (const id of cfg.fallbackModelIds ?? []) add(id, 'guardrail');
  }
  // Call configuration (ROUT-841/865): same resolution as the runtime; only an enabled config asks its models.
  const picked = pickCallConfig(profile);
  if (picked?.config.enabled) {
    for (const p of effectiveCallPolicies(picked.config)) {
      if (!p.enabled || p.type === 'tokens') continue;
      add(p.config?.model, 'call-config');
      for (const id of p.config?.fallbackModelIds ?? []) add(id, 'call-config');
    }
  }
  for (const p of policies.filter((p) => p.type === 'semantic-intent')) add(p.config?.embedding_model, 'semantic-intent');
  for (const p of policies.filter((p) => p.type === 'decision')) {
    add(p.config?.model, 'decision-policy');
    for (const id of p.config?.fallbackModelIds ?? []) add(id, 'decision-policy');
  }
  for (const id of rankingModels(ranking)) add(id, 'ranking-decision');
  // Accessory requests served by dedicated models (ROUT-1221): their text goes to these models. Routers of kind router only.
  const auxiliary = auxiliaryRuleOf(router, 'other');
  if (auxiliary?.serveWith === 'models') for (const id of auxiliary.modelIds ?? []) add(id, 'auxiliary-requests');
  return out;
}

function claimsOf(model: EffectiveModel): Destination['claims'] {
  const claims: Destination['claims'] = {};
  for (const property of PROPERTIES) {
    const claim = model.effectivePrivacy?.[property];
    if (!claim) continue;
    const view: PrivacyClaimView = {
      ...claim,
      origin: model.privacy?.[property] ? 'model' : 'connection',
      expired: isClaimExpired(claim),
    };
    (claims as Record<string, PrivacyClaimView>)[property] = view;
  }
  return claims;
}

/** Eligibility of each destination of a router (or of an orchestrator's candidate routers) against the effective requirements. */
export async function buildPrivacyDiagnostics(router: RouterConfig): Promise<RouterPrivacyDiagnostics> {
  const isOrchestrator = router.kind === 'orchestrator';
  const [models, routers] = await Promise.all([listEffectiveModelsIncludingDisabled(), readConfig('routers')]);
  const byId = new Map(models.map((m) => [m.id, m]));
  const effective = await resolvePrivacyRequirements(router);

  // Requirements each destination is judged against, and the router it belongs to (orchestrator: its candidates).
  const scopes: Array<{ owner: RouterConfig; requirements: PrivacyRequirements; routerId?: string }> = [];
  if (isOrchestrator) {
    for (const ref of router.candidates ?? []) {
      const owner = routers.find((r) => r.id === ref.routerId);
      if (owner) scopes.push({ owner, requirements: await resolvePrivacyRequirements(owner, router.id), routerId: owner.id });
    }
  } else {
    scopes.push({ owner: router, requirements: effective });
  }

  const destinations: Destination[] = [];
  const addDestination = (modelId: string, role: Role, requirements: PrivacyRequirements, routerId?: string): void => {
    const model = byId.get(modelId);
    if (!model) return;
    const { eligible, reasons } = isActive(requirements) ? evaluatePrivacy(model.effectivePrivacy, requirements) : { eligible: true, reasons: [] };
    destinations.push({ modelId, ...(routerId ? { routerId } : {}), role, eligible, reasons, claims: claimsOf(model) });
  };
  for (const { owner, requirements, routerId } of scopes) {
    for (const { modelId, role } of await destinationModels(owner)) addDestination(modelId, role, requirements, routerId);
  }
  if (isOrchestrator && router.rankingAlgorithm === 'decision-model') {
    for (const id of rankingModels(router.rankingDecision)) addDestination(id, 'ranking-decision', effective);
  }

  const active = isActive(effective) || scopes.some((s) => isActive(s.requirements));
  const boundId = router.routingProfileId ?? router.profileId;
  const profile = boundId ? await resolveRoutingProfile(router) : undefined;
  const hasSentinel = (router.models ?? []).some((m) => m.modelId === PASSTHROUGH_MODEL_ID);
  const candidates = destinations.filter((d) => d.role === 'candidate');
  const eligibleCandidates = candidates.filter((d) => d.eligible).length;
  return {
    summary: {
      candidates: candidates.length,
      eligibleCandidates,
      otherExcluded: destinations.filter((d) => d.role !== 'candidate' && !d.eligible).length,
      blocking: active && candidates.length > 0 && eligibleCandidates === 0,
    },
    requirements: {
      effective,
      router: router.privacyRequirements ?? null,
      ...(profile && profile.id !== CUSTOM_PROFILE_ID
        ? { profile: { id: profile.id, label: profile.label, value: profile.privacyRequirements ?? null } }
        : {}),
      active,
    },
    destinations,
    ...(router.kind === 'passthrough' && hasSentinel && active
      ? { passthrough: { eligible: false as const, reason: 'passthrough_unverifiable' as const } }
      : {}),
  };
}
