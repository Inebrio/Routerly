import { randomUUID } from 'node:crypto';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ExperimentConfig, ExperimentVariant, Permission, RouterToken } from '@routerly/shared';
import { EXPERIMENT_ROTATIONS, STICKY_KEYS, cloneName } from '@routerly/shared';
import { ConfigUpdateAbort, readConfig, updateConfig } from '../config/loader.js';
import { modelNotSelectableBody } from './model-refs.js';
import { logAudit } from '../audit/logger.js';
import type { AuditEntry } from '../audit/logger.js';
import { withBilling } from '../usage/billing.js';
import { computeExperimentMetrics, filterByWindow, InvalidWindowError } from '../experiments/metrics.js';
import { generateRouterToken, issueRouterToken } from '../tokens/router-token.js';
import { limitExpiry } from '../tokens/routes.js';
import { validationFailedBody } from './schemas.js';
import { tokenUserSchema, unknownUserBody } from './token-user.js';
import { experimentNameTaken, experimentNameTakenAbort, cloneExperimentConfig } from './experiment-clone.js';
import { assertIdFree, assertTokensFree, importFields, importToken, isRefusal, queueTokenWrite } from './config-import.js';

// ── Route-local auth helpers (mirrors api.ts/profiles.ts; no shared route-helper module exists) ──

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

/** updateConfig for experiments.json: an aborted update comes back as the value, so the route can reply with it. */
async function editExperiments(mutate: (list: ExperimentConfig[]) => ExperimentConfig[] | Promise<ExperimentConfig[]>): Promise<ExperimentConfig[] | ConfigUpdateAbort> {
  try {
    return await updateConfig('experiments', mutate);
  } catch (err) {
    if (err instanceof ConfigUpdateAbort) return err;
    throw err;
  }
}

/** Returns a copy of the list with one experiment changed; an unknown id aborts the update with 404. */
function changeExperiment(list: ExperimentConfig[], id: string, change: (e: ExperimentConfig) => ExperimentConfig): ExperimentConfig[] {
  const idx = list.findIndex(e => e.id === id);
  if (idx === -1) throw new ConfigUpdateAbort(404, { error: 'Not found' });
  const next = [...list];
  next[idx] = change(list[idx]!);
  return next;
}

function requirePerm(req: FastifyRequest, perm: Permission, reply: FastifyReply): boolean {
  if (!req.dashUser?.permissions.includes(perm)) {
    reply.status(403).send({ error: 'Forbidden', message: `Required permission: ${perm}` });
    audit(req, perm, 'forbidden');
    return false;
  }
  return true;
}

/** The token value is written once, at creation, and never read back — same rule as router tokens. */
function mask(experiment: ExperimentConfig) {
  return { ...experiment, tokens: experiment.tokens.map(t => ({ ...t, token: undefined })) };
}

/** Zod leaves every optional field as `key: undefined`; exactOptionalPropertyTypes wants the key gone. */
function toVariant(v: { id?: string | undefined; routerId: string; name?: string | undefined; weight?: number | undefined }): ExperimentVariant {
  return {
    id: v.id ?? randomUUID(),
    routerId: v.routerId,
    ...(v.name !== undefined ? { name: v.name } : {}),
    ...(v.weight !== undefined ? { weight: v.weight } : {}),
  };
}

function newToken(raw = generateRouterToken()): RouterToken {
  return { id: randomUUID(), token: raw, tokenSnippet: raw.substring(0, 10), createdAt: new Date().toISOString() };
}

/** One-line 400 message that names every failing field by its full path (`judge.sampleRate`), as the clients expect `error` to be a string. */
function validationError(error: z.ZodError): string {
  return error.issues.map(i => `${i.path.length ? i.path.join('.') : 'body'}: ${i.message}`).join('; ');
}

// ── Zod schemas ────────────────────────────────────────────────────────────────

const variantSchema = z.object({
  id: z.string().trim().min(1).optional(),
  routerId: z.string().trim().min(1),
  name: z.string().trim().min(1).optional(),
  weight: z.number().min(0).optional(),
});

const judgeSchema = z.object({
  enabled: z.boolean(),
  modelId: z.string().trim().min(1),
  criteria: z.array(z.string().trim().min(1)),
  sampleRate: z.number().min(0).max(1),
});

const createSchema = z.object({
  name: z.string().trim().min(1),
  description: z.string().trim().optional(),
  rotation: z.enum(EXPERIMENT_ROTATIONS).default('sticky'),
  stickyKey: z.enum(STICKY_KEYS).optional(),
  variants: z.array(variantSchema).default([]),
  judge: judgeSchema.optional(),
  minSamplesPerVariant: z.number().int().min(1).optional(),
});

const patchSchema = z.object({
  name: z.string().trim().min(1).optional(),
  description: z.string().trim().optional(),
  rotation: z.enum(EXPERIMENT_ROTATIONS).optional(),
  stickyKey: z.enum(STICKY_KEYS).optional(),
  variants: z.array(variantSchema).optional(),
  judge: judgeSchema.optional(),
  minSamplesPerVariant: z.number().int().min(1).optional(),
}).refine(b => Object.keys(b).length > 0, { message: 'At least one field must be provided' });

/** Manual value (ROUT-1313); absent = generated. Outer spaces are not part of a token. */
const createTokenSchema = z.object({ token: z.string().trim().optional(), userId: tokenUserSchema.optional() });
const updateTokenSchema = z.object({ userId: tokenUserSchema }).strict();

// ── Routes ─────────────────────────────────────────────────────────────────────

export const experimentsRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.get('/api/experiments', async (req, reply) => {
    if (!requirePerm(req, 'experiments:read', reply)) return;
    return reply.send((await readConfig('experiments')).map(mask));
  });

  fastify.get<{ Params: { id: string } }>('/api/experiments/:id', async (req, reply) => {
    if (!requirePerm(req, 'experiments:read', reply)) return;
    const found = (await readConfig('experiments')).find(e => e.id === req.params.id);
    if (!found) return reply.status(404).send({ error: 'Not found' });
    return reply.send(mask(found));
  });

  // Read straight off the usage log: the experiment stamps its id on every record
  // it routes (T71), so the comparison needs no store of its own.
  fastify.get<{ Params: { id: string }; Querystring: { from?: string; to?: string } }>('/api/experiments/:id/metrics', async (req, reply) => {
    if (!requirePerm(req, 'experiments:read', reply)) return;
    const found = (await readConfig('experiments')).find(e => e.id === req.params.id);
    if (!found) return reply.status(404).send({ error: 'Not found' });
    // `withBilling` marks the calls included in a subscription (ROUT-1338); the stored cost is not touched.
    const [stored, routers, instances, connections] = await Promise.all([readConfig('usage'), readConfig('routers'), readConfig('instances'), readConfig('connections')]);
    const records = withBilling(stored, { instances, connections });
    // ponytail: an explicit ISO window, not the period vocabulary /api/usage uses.
    // The caller already knows which window it wants; the server needs no names for them.
    const { from, to } = req.query;
    let windowed: typeof records;
    try {
      windowed = filterByWindow(records, from, to);
    } catch (e) {
      if (e instanceof InvalidWindowError) return reply.status(400).send({ error: 'invalid_window', message: e.message });
      throw e;
    }
    return reply.send(computeExperimentMetrics(found, windowed, routers));
  });

  fastify.post<{ Body: unknown }>('/api/experiments', async (req, reply) => {
    if (!requirePerm(req, 'experiments:manage', reply)) return;
    const parsed = createSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: validationError(parsed.error) });
    // The configuration import keeps the id and the tokens; without secrets the experiment has none (ROUT-1316).
    const imp = importFields(req, { tokens: true });
    if (isRefusal(imp)) return reply.status(imp.status).send(imp.body);

    const unknown = await unknownRouters(parsed.data.variants.map(v => v.routerId));
    if (unknown.length > 0) return reply.status(404).send({ error: 'router_not_found', routerIds: unknown });

    const notSelectable = await modelNotSelectableBody({ judge: parsed.data.judge });
    if (notSelectable) return reply.status(400).send(notSelectable);

    const token = imp ? undefined : limitExpiry(req, newToken());
    const experiment: ExperimentConfig = {
      id: imp?.id ?? randomUUID(),
      name: parsed.data.name,
      ...(parsed.data.description ? { description: parsed.data.description } : {}),
      rotation: parsed.data.rotation,
      ...(parsed.data.stickyKey ? { stickyKey: parsed.data.stickyKey } : {}),
      variants: parsed.data.variants.map(toVariant),
      tokens: imp ? imp.tokens : [token!],
      ...(parsed.data.judge ? { judge: parsed.data.judge } : {}),
      ...(parsed.data.minSamplesPerVariant ? { minSamplesPerVariant: parsed.data.minSamplesPerVariant } : {}),
      createdAt: new Date().toISOString(),
    };
    const write = () => editExperiments(async (list) => {
      if (experimentNameTaken(list, parsed.data.name)) {
        throw new ConfigUpdateAbort(409, { error: `An experiment named "${parsed.data.name}" already exists` });
      }
      if (imp) {
        assertIdFree(list, imp.id);
        assertTokensFree(imp.tokens, await readConfig('routers'), list);
      }
      return [...list, experiment];
    });
    const saved = await (imp ? queueTokenWrite(write) : write());
    if (saved instanceof ConfigUpdateAbort) return reply.status(saved.status).send(saved.body);
    audit(req, 'experiment:create', 'success', { id: experiment.id });
    // The raw token is returned here and nowhere else, exactly like a router's first token.
    return reply.status(201).send({ ...mask(experiment), ...(token ? { token: token.token } : {}) });
  });

  // Copy of an experiment (ROUT-1307): the service copies the stored configuration, so every surface gets the same copy.
  const cloneBodySchema = z.object({ name: z.string().trim().min(1).optional(), issueToken: z.boolean().optional() });
  fastify.post<{ Params: { id: string }; Body?: unknown }>('/api/experiments/:id/clone', async (req, reply) => {
    if (!requirePerm(req, 'experiments:manage', reply)) return;
    const parsed = cloneBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid clone request', parsed.error));
    const { name: explicitName, issueToken } = parsed.data;
    const notFound = { error: 'experiment_not_found', message: 'Experiment not found' };
    const first = (await readConfig('experiments')).find(e => e.id === req.params.id);
    if (!first) return reply.status(404).send(notFound);
    // The same checks as a creation, on what the source holds now.
    const unknown = await unknownRouters(first.variants.map(v => v.routerId));
    if (unknown.length > 0) return reply.status(404).send({ error: 'router_not_found', message: 'A router of the experiment no longer exists', routerIds: unknown });
    const notSelectable = await modelNotSelectableBody({ judge: first.judge });
    if (notSelectable) return reply.status(400).send(notSelectable);
    let created!: ExperimentConfig;
    let rawToken: string | undefined;
    const saved = await editExperiments((list) => {
      const source = list.find(e => e.id === req.params.id);
      if (!source) throw new ConfigUpdateAbort(404, notFound);
      const name = explicitName ?? cloneName(source.name, list.map(e => e.name));
      if (explicitName !== undefined && experimentNameTaken(list, name)) throw experimentNameTakenAbort(name);
      const cloned = cloneExperimentConfig(source, { name, ...(issueToken !== undefined ? { issueToken } : {}) });
      created = { ...cloned.experiment, tokens: cloned.experiment.tokens.map(t => limitExpiry(req, t)) };
      rawToken = cloned.rawToken;
      return [...list, created];
    });
    if (saved instanceof ConfigUpdateAbort) return reply.status(saved.status).send(saved.body);
    audit(req, 'experiment:clone', 'success', { id: created.id, sourceId: req.params.id });
    // The raw token is returned here and nowhere else, exactly like at creation.
    return reply.status(201).send({ ...mask(created), ...(rawToken !== undefined ? { token: rawToken } : {}) });
  });

  fastify.patch<{ Params: { id: string }; Body: unknown }>('/api/experiments/:id', async (req, reply) => {
    if (!requirePerm(req, 'experiments:manage', reply)) return;
    const parsed = patchSchema.safeParse(req.body);
    if (!parsed.success) return reply.status(400).send({ error: validationError(parsed.error) });

    const current = (await readConfig('experiments')).find(e => e.id === req.params.id);
    if (!current) return reply.status(404).send({ error: 'Not found' });

    if (parsed.data.variants) {
      const unknown = await unknownRouters(parsed.data.variants.map(v => v.routerId));
      if (unknown.length > 0) return reply.status(404).send({ error: 'router_not_found', routerIds: unknown });
    }

    const d = parsed.data;
    const notSelectable = await modelNotSelectableBody({ judge: d.judge }, current);
    if (notSelectable) return reply.status(400).send(notSelectable);
    const fields: Partial<ExperimentConfig> = {
      ...(d.name !== undefined ? { name: d.name } : {}),
      ...(d.description !== undefined ? { description: d.description } : {}),
      ...(d.rotation !== undefined ? { rotation: d.rotation } : {}),
      ...(d.stickyKey !== undefined ? { stickyKey: d.stickyKey } : {}),
      ...(d.variants !== undefined ? { variants: d.variants.map(toVariant) } : {}),
      ...(d.judge !== undefined ? { judge: d.judge } : {}),
      ...(d.minSamplesPerVariant !== undefined ? { minSamplesPerVariant: d.minSamplesPerVariant } : {}),
    };
    // Applied to the copy read under the lock, so a token or verdict saved meanwhile is kept.
    const saved = await editExperiments((list) => changeExperiment(list, req.params.id, (e) => ({ ...e, ...fields })));
    if (saved instanceof ConfigUpdateAbort) return reply.status(saved.status).send(saved.body);
    audit(req, 'experiment:update', 'success', { id: req.params.id });
    return reply.send(mask(saved.find(e => e.id === req.params.id)!));
  });

  fastify.post<{ Params: { id: string }; Body: unknown }>('/api/experiments/:id/tokens', async (req, reply) => {
    if (!requirePerm(req, 'experiments:manage', reply)) return;
    // The import adds a token with its own value and id to an existing experiment (ROUT-1316).
    const imported = importToken(req);
    if (isRefusal(imported)) return reply.status(imported.status).send(imported.body);
    if (imported) {
      const saved = await queueTokenWrite(() => editExperiments(async (list) => {
        assertTokensFree([imported], await readConfig('routers'), list);
        return changeExperiment(list, req.params.id, (e) => ({ ...e, tokens: [...e.tokens, imported] }));
      }));
      if (saved instanceof ConfigUpdateAbort) return reply.status(saved.status).send(saved.body);
      audit(req, 'experiment:token:create', 'success', { id: req.params.id, source: 'import' });
      return reply.send({ token: imported.token, tokenInfo: { ...imported, token: undefined } });
    }
    const parsed = createTokenSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid token request', parsed.error));
    const noUser = await unknownUserBody(parsed.data.userId);
    if (noUser) return reply.status(404).send(noUser);
    const user = parsed.data.userId ? { userId: parsed.data.userId } : {};
    const issued = await issueRouterToken(parsed.data.token, async (raw) => {
      const token = limitExpiry(req, { ...newToken(raw), ...user });
      return { token, saved: await editExperiments((list) => changeExperiment(list, req.params.id, (e) => ({ ...e, tokens: [...e.tokens, token] }))) };
    });
    if (!issued.ok) return reply.status(issued.status).send(issued.body);
    const { token, saved } = issued.saved;
    if (saved instanceof ConfigUpdateAbort) return reply.status(saved.status).send(saved.body);
    audit(req, 'experiment:token:create', 'success', { id: req.params.id, source: parsed.data.token === undefined ? 'generated' : 'manual', ...user });
    return reply.send({ token: token.token, tokenInfo: { ...token, token: undefined } });
  });

  fastify.put<{ Params: { id: string; tokenId: string }; Body: unknown }>('/api/experiments/:id/tokens/:tokenId', async (req, reply) => {
    if (!requirePerm(req, 'experiments:manage', reply)) return;
    const parsed = updateTokenSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.status(400).send(validationFailedBody('Invalid token', parsed.error));
    const { userId } = parsed.data;
    const noUser = await unknownUserBody(userId);
    if (noUser) return reply.status(404).send(noUser);
    let updated!: RouterToken;
    const saved = await editExperiments((list) => changeExperiment(list, req.params.id, (e) => {
      const current = e.tokens.find(t => t.id === req.params.tokenId);
      if (!current) throw new ConfigUpdateAbort(404, { error: 'Token not found' });
      const { userId: _previous, ...rest } = current;
      updated = userId === null ? rest : { ...rest, userId };
      return { ...e, tokens: e.tokens.map(t => (t === current ? updated : t)) };
    }));
    if (saved instanceof ConfigUpdateAbort) return reply.status(saved.status).send(saved.body);
    audit(req, 'experiment:token:update', 'success', { id: req.params.id, tokenId: req.params.tokenId, userId });
    return reply.send({ ...updated, token: undefined });
  });

  fastify.delete<{ Params: { id: string; tokenId: string } }>('/api/experiments/:id/tokens/:tokenId', async (req, reply) => {
    if (!requirePerm(req, 'experiments:manage', reply)) return;
    const saved = await editExperiments((list) => changeExperiment(list, req.params.id, (e) => {
      const tokens = e.tokens.filter(t => t.id !== req.params.tokenId);
      if (tokens.length === e.tokens.length) throw new ConfigUpdateAbort(404, { error: 'Token not found' });
      return { ...e, tokens };
    }));
    if (saved instanceof ConfigUpdateAbort) return reply.status(saved.status).send(saved.body);
    audit(req, 'experiment:token:delete', 'success', { id: req.params.id, tokenId: req.params.tokenId });
    return reply.status(204).send();
  });

  fastify.delete<{ Params: { id: string } }>('/api/experiments/:id', async (req, reply) => {
    if (!requirePerm(req, 'experiments:manage', reply)) return;
    const saved = await editExperiments((list) => {
      if (!list.some(e => e.id === req.params.id)) throw new ConfigUpdateAbort(404, { error: 'Not found' });
      return list.filter(e => e.id !== req.params.id);
    });
    if (saved instanceof ConfigUpdateAbort) return reply.status(saved.status).send(saved.body);
    audit(req, 'experiment:delete', 'success', { id: req.params.id });
    return reply.status(204).send();
  });
};

async function unknownRouters(routerIds: string[]): Promise<string[]> {
  const routers = await readConfig('routers');
  const known = new Set(routers.map(p => p.id));
  return [...new Set(routerIds.filter(id => !known.has(id)))];
}
