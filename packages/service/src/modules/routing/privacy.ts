import { z } from 'zod';
import {
  PRIVACY_CLAIM_DEFAULT_VALIDITY_DAYS,
  type PrivacyClaim,
  type PrivacyMetadata,
  type PrivacyProperty,
  type PrivacyReason,
  type PrivacyRequirements,
  type RouterConfig,
} from '@routerly/shared';
import { readConfig } from '../config/loader.js';
import { resolveRoutingProfile } from './profiles/store.js';

/**
 * Privacy-aware destination selection. A destination is eligible only when every property the
 * requirements ask for is declared, current, (with `verifiedOnly`) verified and matching. Unknown,
 * expired or unverified never satisfies. Single implementation: every enforcement point imports it.
 */

// ─── Schemas (management API) ────────────────────────────────────────────────

const REGION_RE = /^[a-z0-9-]{2,32}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(T.+)?$/;

const isoDate = z.string().regex(ISO_DATE_RE).refine((v) => !Number.isNaN(Date.parse(v)), { message: 'Invalid date' });

const claim = <T extends z.ZodType<string>>(value: T) =>
  z
    .object({
      value,
      source: z.enum(['verified', 'operator']),
      verifiedAt: isoDate,
      expiresAt: isoDate.optional(),
      reference: z.string().max(500).optional(),
    })
    .strict();

export const privacyMetadataSchema = z
  .object({
    retention: claim(z.enum(['zero', 'retained'])).optional(),
    training: claim(z.enum(['excluded', 'used'])).optional(),
    region: claim(z.string().regex(REGION_RE)).optional(),
  })
  .strict();

export const privacyRequirementsSchema = z
  .object({
    zeroRetention: z.boolean().optional(),
    noTraining: z.boolean().optional(),
    regions: z.array(z.string().regex(REGION_RE)).min(1).optional(),
    verifiedOnly: z.boolean().optional(),
  })
  .strict();

// ─── Requirements ────────────────────────────────────────────────────────────

/**
 * `regions` present means a region is required. An empty list never comes from input
 * (schema: min 1); it is what merging two disjoint lists produces: nothing is eligible.
 */
export function isActive(req: PrivacyRequirements | null | undefined): boolean {
  return !!req && (!!req.zeroRetention || !!req.noTraining || !!req.verifiedOnly || req.regions !== undefined);
}

/** Strictest combination: booleans OR, region lists intersect. */
export function mergeRequirements(...parts: Array<PrivacyRequirements | null | undefined>): PrivacyRequirements {
  const merged: PrivacyRequirements = {};
  let regions: string[] | undefined;
  for (const part of parts) {
    if (!part) continue;
    if (part.zeroRetention) merged.zeroRetention = true;
    if (part.noTraining) merged.noTraining = true;
    if (part.verifiedOnly) merged.verifiedOnly = true;
    if (part.regions) {
      const lower = part.regions.map((r) => r.toLowerCase());
      regions = regions ? regions.filter((r) => lower.includes(r)) : lower;
    }
  }
  if (regions) merged.regions = regions;
  return merged;
}

/** The requirements of an orchestrator a call is forwarded through; they add to each candidate router's. */
export async function resolveOrchestratorPrivacy(orchestratorId: string): Promise<PrivacyRequirements | undefined> {
  // ponytail: `?? []` guards a bare `vi.fn()` readConfig double in tests; production always resolves an array.
  return ((await readConfig('routers')) ?? []).find((r) => r.id === orchestratorId)?.privacyRequirements;
}

/**
 * Effective requirements for a call through `router`: its own, the bound routing profile's
 * (merged, never "profile wins") and the orchestrator's it is forwarded through, if any.
 */
export async function resolvePrivacyRequirements(
  router: RouterConfig,
  orchestratorId?: string,
): Promise<PrivacyRequirements> {
  const profile = router.routingProfileId || router.profileId ? await resolveRoutingProfile(router) : undefined;
  return mergeRequirements(
    router.privacyRequirements,
    profile?.privacyRequirements,
    orchestratorId ? await resolveOrchestratorPrivacy(orchestratorId) : undefined,
  );
}

// ─── Evaluation ──────────────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;

/** Instant a claim stops being valid: `expiresAt`, or `verifiedAt` + the default validity. NaN when unparseable. */
export function claimExpiry(c: PrivacyClaim<string>): number {
  return c.expiresAt !== undefined
    ? Date.parse(c.expiresAt)
    : Date.parse(c.verifiedAt) + PRIVACY_CLAIM_DEFAULT_VALIDITY_DAYS * DAY_MS;
}

/** Unparseable dates count as expired. */
export function isClaimExpired(c: PrivacyClaim<string>, now: number = Date.now()): boolean {
  const expiry = claimExpiry(c);
  return !(now < expiry);
}

function evaluateProperty(
  property: PrivacyProperty,
  c: PrivacyClaim<string> | undefined,
  matches: (value: string) => boolean,
  verifiedOnly: boolean,
  now: number,
): PrivacyReason | undefined {
  if (!c) return `${property}_unknown`;
  if (isClaimExpired(c, now)) return `${property}_expired`;
  if (verifiedOnly && c.source !== 'verified') return `${property}_unverified`;
  if (!matches(c.value)) return `${property}_mismatch`;
  return undefined;
}

export function evaluatePrivacy(
  meta: PrivacyMetadata | undefined,
  req: PrivacyRequirements,
  now: number = Date.now(),
): { eligible: boolean; reasons: PrivacyReason[] } {
  const verifiedOnly = !!req.verifiedOnly;
  const checks: Array<PrivacyReason | undefined> = [];
  if (req.zeroRetention) checks.push(evaluateProperty('retention', meta?.retention, (v) => v === 'zero', verifiedOnly, now));
  if (req.noTraining) checks.push(evaluateProperty('training', meta?.training, (v) => v === 'excluded', verifiedOnly, now));
  if (req.regions) {
    const allowed = req.regions.map((r) => r.toLowerCase());
    // Empty list = disjoint merge: no region can match, whatever the destination declares.
    checks.push(
      allowed.length === 0
        ? 'region_mismatch'
        : evaluateProperty('region', meta?.region, (v) => allowed.includes(v.toLowerCase()), verifiedOnly, now),
    );
  }
  const reasons = checks.filter((r): r is PrivacyReason => r !== undefined);
  return { eligible: reasons.length === 0, reasons };
}

// ─── Refusal ─────────────────────────────────────────────────────────────────

/** 503 in the calling lane's own error shape: no destination satisfies the privacy requirements. */
export function privacyRefusal(
  protocol: 'openai' | 'anthropic',
  subject: 'router' | 'orchestrator' = 'router',
): { status: 503; body: Record<string, unknown> } {
  const message = `No destination of this ${subject} satisfies its privacy requirements.`;
  return {
    status: 503,
    body: protocol === 'anthropic'
      ? { type: 'error', error: { type: 'overloaded_error', message } }
      : { error: { message, type: 'server_error' } },
  };
}

// ─── Error ───────────────────────────────────────────────────────────────────

/** Thrown when a model must not receive content for a call. Callers treat it as "skip this model". */
export class PrivacyIneligibleError extends Error {
  public readonly modelId: string;
  public readonly reasons: PrivacyReason[];
  constructor(modelId: string, reasons: PrivacyReason[]) {
    super(`privacy_ineligible: ${modelId} (${reasons.join(', ')})`);
    this.name = 'PrivacyIneligibleError';
    this.modelId = modelId;
    this.reasons = reasons;
  }
}
