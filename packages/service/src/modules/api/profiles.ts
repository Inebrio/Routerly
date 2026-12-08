import { randomUUID } from 'node:crypto';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { RANKING_ALGORITHMS, SELECTOR_TYPES, ROUTING_POLICY_TYPES, supportsRoutingProfile, windowPacingConfigIssues, inertiaPolicyIssues } from '@routerly/shared';
import { decisionPolicyFields, rankingDecisionError, rankingDecisionSchema } from './ranking-decision.js';
import type { RoutingProfile } from '@routerly/shared';
import type { Permission, Profile, ProfileKind, RouterConfig, RoutingPolicy } from '@routerly/shared';
import { ConfigUpdateAbort, readConfig, updateConfig } from '../config/loader.js';
import { logAudit } from '../audit/logger.js';
import { diffConfig, recordChange, revertConflictBody, PROFILE_CHANGE_FIELDS, ROUTER_CHANGE_FIELDS } from '../audit/config-changes.js';
import type { AuditEntry } from '../audit/logger.js';
import { listProfiles, cloneProfile, bumpVersion, assertWritableProfile, CUSTOM_PROFILE_ID } from '../routing/profiles/store.js';
import { getBuiltin } from '../routing/profiles/presets.js';
import { callConfigSchema, invalidCallConfigBody } from '../routing/call-config.js';
import { privacyRequirementsSchema } from '../routing/privacy.js';
import { validateRoutingModels } from '../routing/validate-routing-models.js';
import { modelNotSelectableBody } from './model-refs.js';
import { assertIdFree, importFields, isRefusal } from './config-import.js';
import { toRouterResponse, routerResponseContext } from './router-response.js';
import { assertRevision, routerRevision, takeRevision } from './revision.js';
import { guardrailConfigSchema, piiConfigSchema, optimizerConfigSchema, contextPolicyConfigSchema, quotaReserveConfigSchema, llmPolicyConfigSchema, validationFailedBody, withFields } from './schemas.js';

// ── Route-local auth helpers (mirrors api.ts/connections.ts; no shared route-helper module exists) ──

function audit(req: FastifyRequest, action: string, result: AuditEntry['result'], details?: Record<string, unknown>): void {
  void logAudit({
    userId: req.dashUser?.id ?? 'unknown',
    email: req.dashUser?.email ?? 'unknown',
    endpoint: `${req.method} ${req.url}`,
    action,
    result,
    ...(details !== undefined ? { details } : {}),
  });
}

function requirePerm(req: FastifyRequest, perm: Permission, reply: FastifyReply): boolean {
  if (!req.dashUser?.permissions.includes(perm)) {
    reply.status(403).send({ error: 'Forbidden', message: `Required permission: ${perm}` });
    audit(req, perm, 'forbidden');
    return false;
  }
  return true;
}

// ── Zod schemas ────────────────────────────────────────────────────────────────

const routingPolicySchema = z.object({
  type: z.enum(ROUTING_POLICY_TYPES),
  enabled: z.boolean(),
  config: z.any().optional(),
}).superRefine((p, ctx) => {
  // inertia before the absent-config exit: an enabled entry without config still needs its mode (ROUT-1270).
  if (p.type !== 'inertia' && (p.config === undefined || p.config === null)) return;
  if (p.type === 'window-pacing' || p.type === 'inertia') {
    (p.type === 'inertia' ? inertiaPolicyIssues(p) : windowPacingConfigIssues(p.config)).forEach(i => ctx.addIssue({ code: 'custom', message: i.message, path: ['config', ...(i.path ? i.path.split(/[.[\]]+/).filter(Boolean).map(x => (/^\d+$/.test(x) ? Number(x) : x)) : [])] }));
    return;
  }
  if (p.type !== 'context' && p.type !== 'quota-reserve' && p.type !== 'llm') return;
  const r = (p.type === 'context' ? contextPolicyConfigSchema : p.type === 'llm' ? llmPolicyConfigSchema : quotaReserveConfigSchema).safeParse(p.config);
  if (!r.success) r.error.issues.forEach(i => ctx.addIssue({ ...i, path: ['config', ...i.path] }));
});
/** Policy that expresses what each removed selector used to apply; named in the 400 so a client knows how to migrate. */
const REMOVED_SELECTOR_POLICY: Record<string, string> = { cheapest: 'cheapest', 'lowest-latency': 'performance', 'round-robin': 'fairness' };
const selectorTypeSchema = z.string().superRefine((value, ctx) => {
  if ((SELECTOR_TYPES as readonly string[]).includes(value)) return;
  const policy = Object.hasOwn(REMOVED_SELECTOR_POLICY, value) ? REMOVED_SELECTOR_POLICY[value] : undefined;
  ctx.addIssue({
    code: 'custom',
    message: policy !== undefined
      ? `selector "${value}" was removed: use "argmax" with the "${policy}" policy`
      : `invalid selector "${value}": expected one of ${SELECTOR_TYPES.join(', ')}`,
  });
}).pipe(z.enum(SELECTOR_TYPES));
const fallbackStrategyTypeSchema = z.enum(['next-best', 'retry-after-cooldown', 'abort']);

const profileKindSchema = z.enum(['routing', 'optimizer', 'security']);

const cloneSchema = z.object({
  baseId: z.string(),
  label: z.string().trim().min(1),
});

/**
 * Create schemas, one per kind. Everything but the label is optional: the
 * dashboard sends a full body, while a scripted client can post `{kind, label}`
 * and get an empty profile it fills in with PATCH.
 */
const CREATE_SCHEMAS = {
  routing: z.object({
    kind: z.literal('routing'),
    label: z.string().trim().min(1),
    policies: z.array(routingPolicySchema).default([]),
    selector: selectorTypeSchema.default('argmax'),
    fallbackStrategy: fallbackStrategyTypeSchema.default('next-best'),
    callConfig: callConfigSchema.nullable().optional(),
    privacyRequirements: privacyRequirementsSchema.nullable().optional(),
    rankingAlgorithm: z.enum(RANKING_ALGORITHMS).optional(),
    rankingDecision: rankingDecisionSchema,
  }),
  optimizer: z.object({
    kind: z.literal('optimizer'),
    label: z.string().trim().min(1),
    optimizers: optimizerConfigSchema.default({ steps: [] }),
  }),
  security: z.object({
    kind: z.literal('security'),
    label: z.string().trim().min(1),
    guardrails: guardrailConfigSchema.default({ rules: [] }),
    pii: piiConfigSchema.default({ policies: [] }),
  }),
} as const;

const createSchema = z.discriminatedUnion('kind', [
  CREATE_SCHEMAS.routing,
  CREATE_SCHEMAS.optimizer,
  CREATE_SCHEMAS.security,
]);

/** Privacy requirements apply to routing profiles only; the other kinds' schemas would drop the key silently. */
const PRIVACY_ROUTING_ONLY = withFields('privacy_requirements_routing_only', ['privacyRequirements'], 'applies to routing profiles only');

const misplacedPrivacy = (kind: ProfileKind, body: unknown): boolean =>
  kind !== 'routing' && typeof body === 'object' && body !== null && 'privacyRequirements' in body;

const labelField = { label: z.string().trim().min(1).optional() };

/**
 * One patch schema per kind: a routing profile has no optimizers to set and a
 * security profile has no selector, so validating them against a single union
 * of every field would accept nonsense.
 */
const PATCH_FIELDS = {
  routing: z.object({
    ...labelField,
    policies: z.array(routingPolicySchema).optional(),
    selector: selectorTypeSchema.optional(),
    fallbackStrategy: fallbackStrategyTypeSchema.optional(),
    callConfig: callConfigSchema.nullable().optional(),
    privacyRequirements: privacyRequirementsSchema.nullable().optional(),
    rankingAlgorithm: z.enum(RANKING_ALGORITHMS).optional(),
    rankingDecision: rankingDecisionSchema,
    traceContent: z.boolean().optional(),
  }),
  optimizer: z.object({
    ...labelField,
    optimizers: optimizerConfigSchema.optional(),
  }),
  security: z.object({
    ...labelField,
    guardrails: guardrailConfigSchema.optional(),
    pii: piiConfigSchema.optional(),
  }),
};

const atLeastOne = (schema: z.ZodObject) => schema.refine((b: object) => Object.keys(b).length > 0, { message: 'At least one field must be provided' });
const PATCH_SCHEMAS: Record<ProfileKind, z.ZodTypeAny> = {
  routing: atLeastOne(PATCH_FIELDS.routing),
  optimizer: atLeastOne(PATCH_FIELDS.optimizer),
  security: atLeastOne(PATCH_FIELDS.security),
};

/** A key the kind does not have is refused by name: zod would otherwise drop it and save the rest. */
function foreignFieldsBody(kind: ProfileKind, keys: string[]) {
  const foreign = keys.filter(k => !(k in PATCH_FIELDS[kind].shape));
  if (foreign.length === 0) return undefined;
  if (foreign.length === 1 && foreign[0] === 'privacyRequirements') return PRIVACY_ROUTING_ONLY;
  return withFields('field_not_in_kind', foreign, `does not apply to ${kind} profiles`);
}

/** Router field each kind binds to. Also the set of fields a delete has to check for use. */
const ROUTER_FIELD = {
  routing: 'routingProfileId',
  optimizer: 'optimizerProfileId',
  security: 'securityProfileId',
} as const;

/**
 * One meaning per value, for every kind: a string assigns that profile,
 * `{ "mode": "custom" }` goes back to the router's own inline config, and
 * `null` means profile mode with no profile (optimizer and security only: a
 * routing profile always applies).
 */
const customMode = z.object({ mode: z.literal('custom') });
const assignSchema = z.object({
  routing: z.union([z.string(), customMode]).optional(),
  optimizer: z.union([z.string(), z.null(), customMode]).optional(),
  security: z.union([z.string(), z.null(), customMode]).optional(),
}).refine(b => Object.keys(b).length > 0, { message: 'At least one kind must be provided' });

/** Message of the 422 `routing_profile_unsupported` (ROUT-937). */
const ROUTING_PROFILE_UNSUPPORTED_MSG = 'A routing profile cannot be assigned to an orchestrator: it orders its candidate routers with its own routing policies and ranking algorithm.';

/**
 * 400 body of the error contract for a body the schema refuses: an invalid callConfig gets the same code as on
 * routers (`invalid_call_config`), anything else `validation_failed`. The sentence names the fields, as on routers.
 */
function profileBodyError(error: z.ZodError) {
  const cc = error.issues.filter((i) => i.path[0] === 'callConfig');
  if (cc.length > 0 && cc.length === error.issues.length) {
    return invalidCallConfigBody(new z.ZodError(cc.map((i) => ({ ...i, path: i.path.slice(1) }))));
  }
  const body = validationFailedBody('Invalid profile', error);
  return { ...body, message: `${body.message}: ${body.fields.map(f => (f.path ? `${f.path}: ${f.message}` : f.message)).join('; ')}` };
}

export const profilesRoutes: FastifyPluginAsync = async (fastify) => {
  // ══════════════════════════════════════════════════════════════════════════
  // PROFILES (CRUD, all kinds)
  // ══════════════════════════════════════════════════════════════════════════

  fastify.get<{ Querystring: { kind?: string } }>('/api/profiles', async (req, reply) => {
    if (!requirePerm(req, 'profiles:read', reply)) return;
    const kind = req.query.kind;
    if (kind !== undefined && !profileKindSchema.safeParse(kind).success) {
      return reply.status(400).send({ error: 'invalid_kind' });
    }
    return reply.send(await listProfiles(kind as ProfileKind | undefined));
  });

  fastify.get<{ Params: { id: string } }>('/api/profiles/:id', async (req, reply) => {
    if (!requirePerm(req, 'profiles:read', reply)) return;
    const profile = (await listProfiles()).find(p => p.id === req.params.id);
    if (!profile) return reply.status(404).send({ error: 'profile_not_found', message: 'Profile not found' });
    return reply.send(profile);
  });

  fastify.post<{ Body: unknown }>('/api/profiles', async (req, reply) => {
    if (!requirePerm(req, 'profiles:manage', reply)) return;
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(profileBodyError(parsed.error));
    if (misplacedPrivacy(parsed.data.kind, req.body)) return reply.status(400).send(PRIVACY_ROUTING_ONLY);
    // The configuration import keeps the profile id (ROUT-1316).
    const imp = importFields(req);
    if (isRefusal(imp)) return reply.status(imp.status).send(imp.body);

    if (parsed.data.kind === 'routing' || parsed.data.kind === 'security') {
      const modelsError = await validateRoutingModels(parsed.data.kind === 'routing'
        ? { policies: parsed.data.policies as RoutingPolicy[] }
        : { guardrails: parsed.data.guardrails });
      if (modelsError) return reply.status(400).send(withFields(modelsError, [parsed.data.kind === 'routing' ? 'policies' : 'guardrails'], 'not in the model registry'));
    }

    if (parsed.data.kind === 'routing') {
      const rankingError = await rankingDecisionError(parsed.data.rankingAlgorithm, parsed.data.rankingDecision);
      if (rankingError) return reply.status(400).send(withFields(rankingError, ['rankingDecision'], rankingError));
      const decisionError = await decisionPolicyFields(parsed.data.policies);
      if (decisionError) return reply.status(400).send(decisionError);
    }

    // A copy saved from a form names its source: the models the source already holds are not new references.
    const baseId = (req.body as { baseId?: unknown }).baseId;
    let base: Profile | undefined;
    if (baseId !== undefined) {
      base = (await listProfiles(parsed.data.kind)).find(p => p.id === baseId);
      if (!base) {
        const message = `baseId must name an existing ${parsed.data.kind} profile`;
        return reply.status(400).send({ error: 'validation_failed', message, fields: [{ path: 'baseId', message }] });
      }
    }
    const notSelectable = await modelNotSelectableBody(parsed.data, base);
    if (notSelectable) return reply.status(400).send(notSelectable);

    // `callConfig: null` means "none": the key is never stored.
    const { callConfig: createCallConfig, privacyRequirements: createPrivacy, ...createRest } = parsed.data as typeof parsed.data & { callConfig?: unknown; privacyRequirements?: unknown };
    const profile = { ...createRest, ...(createCallConfig ? { callConfig: createCallConfig } : {}), ...(createPrivacy ? { privacyRequirements: createPrivacy } : {}), id: imp?.id ?? randomUUID(), version: 1, builtin: false } as Profile;
    try {
      await updateConfig('profiles', (userProfiles) => {
        // Built-in ids and the ephemeral custom id are taken too: a router resolves against all of them.
        if (imp) assertIdFree([...userProfiles, { id: CUSTOM_PROFILE_ID }, ...(getBuiltin(imp.id) ? [{ id: imp.id }] : [])], imp.id);
        return [...userProfiles, profile];
      });
    } catch (e) {
      if (e instanceof ConfigUpdateAbort) return reply.status(e.status).send(e.body);
      throw e;
    }
    audit(req, 'profile:create', 'success', { id: profile.id, kind: profile.kind });
    return reply.status(201).send(profile);
  });

  fastify.post<{ Body: unknown }>('/api/profiles/clone', async (req, reply) => {
    if (!requirePerm(req, 'profiles:manage', reply)) return;
    const parsed = cloneSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(profileBodyError(parsed.error));

    let profile: Profile;
    try {
      profile = await cloneProfile(parsed.data.baseId, parsed.data.label.trim());
    } catch (err) {
      return reply.status(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
    await updateConfig('profiles', (userProfiles) => [...userProfiles, profile]);
    audit(req, 'profile:clone', 'success', { id: profile.id, kind: profile.kind, baseId: parsed.data.baseId });
    return reply.send(profile);
  });

  fastify.patch<{ Params: { id: string }; Body: unknown }>('/api/profiles/:id', async (req, reply) => {
    if (!requirePerm(req, 'profiles:manage', reply)) return;

    // null on a plain field removes it (ROUT-1205: undo of a first-time value); validators see it as omitted.
    const clearFields = ['rankingAlgorithm', 'rankingDecision', 'traceContent', 'fallbackStrategy'].filter(f => (req.body as Record<string, unknown> | null)?.[f] === null);
    for (const f of clearFields) delete (req.body as Record<string, unknown>)[f];

    // Read, checks and write under the file lock (ROUT-1236): a concurrent save, from any surface, is never lost, and
    // an undo's conflict check sees the same copy that is written.
    let current!: Profile;
    let updated!: Profile;
    let traceChanged = false;
    let patchTrace: boolean | undefined;
    try {
      await updateConfig('profiles', async (userProfiles) => {
        const idx = userProfiles.findIndex(p => p.id === req.params.id);
        if (idx === -1) {
          if (getBuiltin(req.params.id)) throw new ConfigUpdateAbort(409, { error: 'immutable_builtin_profile' });
          throw new ConfigUpdateAbort(404, { error: 'Not found' });
        }
        current = userProfiles[idx]!;
        const conflict = revertConflictBody(current, PROFILE_CHANGE_FIELDS);
        if (conflict) throw new ConfigUpdateAbort(409, conflict);
        const foreign = foreignFieldsBody(current.kind, [...Object.keys(req.body ?? {}), ...clearFields]);
        if (foreign) throw new ConfigUpdateAbort(400, foreign);
        // Only removals (an undo of a first-time value) leave nothing for the schema, whose rule wants one field.
        const onlyRemovals = current.kind === 'routing' && clearFields.length > 0 && Object.keys(req.body as object).length === 0;
        const parsed = onlyRemovals ? { success: true as const, data: {} } : PATCH_SCHEMAS[current.kind].safeParse(req.body);
        if (!parsed.success) throw new ConfigUpdateAbort(400, profileBodyError(parsed.error));
        const patch = parsed.data as Record<string, unknown>;

        if (current.kind === 'routing' && patch.policies) {
          const modelsError = await validateRoutingModels({ policies: patch.policies as RoutingPolicy[] }, { policies: current.policies });
          if (modelsError) throw new ConfigUpdateAbort(400, withFields(modelsError, ['policies'], 'not in the model registry'));
        }

        if (current.kind === 'routing') {
          // The choice as it will be stored: the patch over what the profile already has.
          const next = { ...(current as RoutingProfile), ...(patch as Partial<RoutingProfile>) };
          const rankingError = await rankingDecisionError(next.rankingAlgorithm, next.rankingDecision);
          if (rankingError) throw new ConfigUpdateAbort(400, withFields(rankingError, ['rankingDecision'], rankingError));
          const decisionError = await decisionPolicyFields(patch.policies, current.policies);
          if (decisionError) throw new ConfigUpdateAbort(400, decisionError);
        }

        if (current.kind === 'security' && patch.guardrails) {
          const modelsError = await validateRoutingModels(
            { guardrails: patch.guardrails as { rules: { config?: unknown }[] } },
            { guardrails: current.guardrails },
          );
          if (modelsError) throw new ConfigUpdateAbort(400, withFields(modelsError, ['guardrails'], 'not in the model registry'));
        }

        const notSelectable = await modelNotSelectableBody(patch, current);
        if (notSelectable) throw new ConfigUpdateAbort(400, notSelectable);

        // null removes the setting, which is "off": switching capture off that way needs trace:capture too.
        patchTrace = clearFields.includes('traceContent') ? false : patch.traceContent as boolean | undefined;
        traceChanged = patchTrace !== undefined && patchTrace !== ((current as { traceContent?: boolean }).traceContent === true);
        if (traceChanged && !req.dashUser?.permissions.includes('trace:capture')) {
          audit(req, 'trace:capture', 'forbidden');
          throw new ConfigUpdateAbort(403, { error: 'Forbidden', message: 'Required permission: trace:capture' });
        }

        // foreignFieldsBody already refused every field that does not belong to this kind,
        // so the parsed body can be merged as-is.
        // `callConfig: null` clears the stored config (the key is removed, not set to null).
        // `privacyRequirements: null` clears likewise.
        const { callConfig: patchCallConfig, privacyRequirements: patchPrivacy, ...patchRest } = patch;
        const { callConfig: currentCallConfig, privacyRequirements: currentPrivacy, ...currentRest } = current as Profile & { callConfig?: unknown; privacyRequirements?: unknown };
        const nextCallConfig = patchCallConfig === undefined ? currentCallConfig : patchCallConfig;
        const nextPrivacy = patchPrivacy === undefined ? currentPrivacy : patchPrivacy;
        updated = bumpVersion({ ...currentRest, ...patchRest, ...(nextCallConfig ? { callConfig: nextCallConfig } : {}), ...(nextPrivacy ? { privacyRequirements: nextPrivacy } : {}) } as Profile);
        for (const f of clearFields) delete (updated as unknown as Record<string, unknown>)[f];
        assertWritableProfile(updated); // defensive - userProfiles entries are always builtin:false already
        const out = [...userProfiles];
        out[idx] = updated;
        return out;
      });
    } catch (err) {
      if (err instanceof ConfigUpdateAbort) return reply.status(err.status).send(err.body);
      throw err;
    }
    const changeId = await recordChange(req, 'profile:update', { id: req.params.id, kind: current.kind }, diffConfig(current, updated, PROFILE_CHANGE_FIELDS));
    if (traceChanged) audit(req, patchTrace ? 'trace:capture-enable' : 'trace:capture-disable', 'success', { id: req.params.id, kind: 'routing-profile' });
    return reply.send(changeId ? { ...updated, changeId } : updated);
  });

  fastify.delete<{ Params: { id: string } }>('/api/profiles/:id', async (req, reply) => {
    if (!requirePerm(req, 'profiles:manage', reply)) return;

    try {
      await updateConfig('profiles', async (userProfiles) => {
        const idx = userProfiles.findIndex(p => p.id === req.params.id);
        if (idx === -1) {
          if (getBuiltin(req.params.id)) throw new ConfigUpdateAbort(409, { error: 'immutable_builtin_profile' });
          throw new ConfigUpdateAbort(404, { error: 'Not found' });
        }
        const routers = await readConfig('routers');
        const inUse = routers.some(p =>
          Object.values(ROUTER_FIELD).some(field => p[field] === req.params.id) || p.profileId === req.params.id,
        );
        if (inUse) throw new ConfigUpdateAbort(409, { error: 'profile_in_use' });
        return userProfiles.filter((_, i) => i !== idx);
      });
    } catch (err) {
      if (err instanceof ConfigUpdateAbort) return reply.status(err.status).send(err.body);
      throw err;
    }
    audit(req, 'profile:delete', 'success', { id: req.params.id });
    return reply.status(204).send();
  });

  // ══════════════════════════════════════════════════════════════════════════
  // ROUTER PROFILE ASSIGNMENT
  // ══════════════════════════════════════════════════════════════════════════

  fastify.put<{ Params: { id: string }; Body: unknown }>('/api/routers/:id/profiles', async (req, reply) => {
    if (!requirePerm(req, 'router:write', reply)) return;
    const taken = takeRevision(req.body);
    if ('error' in taken) return reply.status(400).send(taken.error);
    const parsed = assignSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send(profileBodyError(parsed.error));
    const body = parsed.data;

    const routers = await readConfig('routers');
    const idx = routers.findIndex(p => p.id === req.params.id);
    if (idx === -1) return reply.status(404).send({ error: 'Not found' });
    // Assigning a profile where routing never reads one is refused before anything is written, so a body that
    // also assigns other kinds changes nothing. `{ mode: 'custom' }` stays allowed: it only removes a binding.
    if (typeof body.routing === 'string' && !supportsRoutingProfile(routers[idx]!.kind)) {
      return reply.status(422).send({
        error: 'routing_profile_unsupported',
        message: ROUTING_PROFILE_UNSUPPORTED_MSG,
        fields: [{ path: 'routing', message: ROUTING_PROFILE_UNSUPPORTED_MSG }],
      });
    }

    // undefined removes the key, null clears it to null, a value sets it. Checked
    // against the profiles that exist now; the router itself is changed under the lock below.
    const changes: Array<{ field: string; value: string | null | undefined }> = [];
    for (const kind of ['routing', 'optimizer', 'security'] as const) {
      const value = body[kind];
      if (value === undefined) continue;
      const field = ROUTER_FIELD[kind];
      if (value === null) {
        changes.push({ field, value: null });
        continue;
      }
      if (typeof value === 'object') {
        changes.push({ field, value: undefined });
        continue;
      }
      const available = await listProfiles(kind);
      if (!available.some(p => p.id === value)) {
        return reply.status(404).send({ error: 'profile_not_found', kind });
      }
      changes.push({ field, value });
    }

    let saved: RouterConfig[];
    let before!: RouterConfig;
    try {
      saved = await updateConfig('routers', (routers) => {
        const idx = routers.findIndex(p => p.id === req.params.id);
        if (idx === -1) throw new ConfigUpdateAbort(404, { error: 'Not found' });
        // exactOptionalPropertyTypes: clear by omitting the key, never by setting it
        // to undefined. profileId is the pre-0.4.0 name, dropped on any assignment so
        // a router cannot end up bound through two different fields.
        // Applied to the copy read under the lock, so a token or edit saved meanwhile is kept.
        before = routers[idx]!;
        assertRevision(taken.revision, routerRevision(before));
        const conflict = revertConflictBody(before, ROUTER_CHANGE_FIELDS);
        if (conflict) throw new ConfigUpdateAbort(409, conflict);
        const { profileId: _legacy, ...router } = routers[idx]!;
        const next: Record<string, unknown> = { ...router };
        for (const { field, value } of changes) {
          if (value === undefined) delete next[field];
          else next[field] = value;
        }
        const out = [...routers];
        out[idx] = next as unknown as RouterConfig;
        return out;
      });
    } catch (err) {
      if (err instanceof ConfigUpdateAbort) return reply.status(err.status).send(err.body);
      throw err;
    }
    const next = saved.find(p => p.id === req.params.id)!;
    const changeId = await recordChange(req, 'router:profiles:update', { id: req.params.id, ...body }, diffConfig(before, next, ROUTER_CHANGE_FIELDS));
    // Same shape as every other router answer (ROUT-1112): switches, effectiveRouting and routingWarnings included.
    return reply.send({ ...(await toRouterResponse(next, saved, await routerResponseContext(req))), ...(changeId ? { changeId } : {}) });
  });
};
