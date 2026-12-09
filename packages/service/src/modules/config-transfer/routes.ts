import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CONFIG_EXPORT_FORMAT, CONFIG_EXPORT_SECTIONS, CONFIG_EXPORT_VERSION, CONFIG_IMPORT_MAX_BYTES, CONFIG_PASSPHRASE_MIN_LENGTH,
  type ConfigExportDocument, type ConfigExportSecretPayload, type ConfigExportSection, type ConfigImportPreview, type ConfigImportResult, type Permission,
} from '@routerly/shared';
import { readConfig } from '../config/loader.js';
import { inRouterScope } from '../api/api.js';
import { logAudit } from '../audit/logger.js';
import type { AuditEntry } from '../audit/logger.js';
import { PRODUCT_VERSION } from '../../core/version.js';
import { buildSecretPayload, buildSections, CredentialUnreadableError, secretCredentials, type ExportState } from './document.js';
import { KdfBusyError, KdfParamsError, openSecrets, sealSecrets, SecretsDecryptError } from './crypto.js';
import { parseImportDocument, secretPayloadSchema } from './import-schema.js';
import { planImport } from './plan.js';
import { applyImport, ImportBackupError } from './apply.js';

/** Paths the service logger censors: the passphrase never reaches a log line, whatever logs the request. */
export const PASSPHRASE_LOG_REDACT = [
  'passphrase', '*.passphrase', '*.*.passphrase',
  'headers["x-routerly-passphrase"]', '*.headers["x-routerly-passphrase"]',
];

/** Read permission of each section: the export never shows more than the GET routes of the same data. */
export const SECTION_PERMISSION: Record<ConfigExportSection, Permission> = {
  connections: 'connections:read',
  models: 'connections:read',
  spendGroups: 'spend-groups:read',
  profiles: 'profiles:read',
  routers: 'router:read',
  experiments: 'experiments:read',
};

/** Seconds a client waits before retrying a 429 `config_transfer_busy`. */
const BUSY_RETRY_AFTER_S = 30;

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

function forbidden(req: FastifyRequest, reply: FastifyReply, perms: Permission[], fields?: { path: string; message: string }[]) {
  audit(req, perms.join(','), 'forbidden');
  return reply.status(403).send({ error: 'forbidden', message: `Required permission: ${perms.join(', ')}`, ...(fields ? { fields } : {}) });
}

const has = (req: FastifyRequest, p: Permission) => req.dashUser?.permissions.includes(p) === true;

/** Length in code points after NFC: an emoji counts once, the same phrase typed composed or decomposed counts the same. */
const passphraseLength = (s: string) => [...s.normalize('NFC')].length;

const exportSchema = z.object({
  sections: z.array(z.enum(CONFIG_EXPORT_SECTIONS)).min(1).optional(),
  includeTokens: z.boolean().optional(),
  includeCredentials: z.boolean().optional(),
  passphrase: z.string().max(1024)
    .refine(p => passphraseLength(p) >= CONFIG_PASSPHRASE_MIN_LENGTH, { message: `at least ${CONFIG_PASSPHRASE_MIN_LENGTH} characters` })
    .optional(),
}).strict();

const previewSchema = z.object({
  document: z.unknown().refine(d => d !== undefined, 'required'),
  passphrase: z.string().max(1024).optional(),
  ignoreSecrets: z.boolean().optional(),
}).strict();

/** One message for a wrong passphrase and an altered file: telling them apart would help whoever guesses. */
const BAD_PASSPHRASE = { error: 'config_import_bad_passphrase', message: 'The passphrase is wrong or the file was changed after the export' };

const busy = (reply: FastifyReply) => reply.status(429).header('retry-after', String(BUSY_RETRY_AFTER_S)).send({
  error: 'config_transfer_busy',
  message: 'Another export or import is encrypting or decrypting secrets: try again shortly',
});

/** Every section of the instance: references and the base revision reach beyond the sections of the file. */
async function readState(): Promise<ExportState> {
  const [connections, instances, spendGroups, profiles, routers, experiments] = await Promise.all([
    readConfig('connections'), readConfig('instances'), readConfig('spendGroups'),
    readConfig('profiles'), readConfig('routers'), readConfig('experiments'),
  ]);
  return { connections, instances, spendGroups, profiles, routers, experiments };
}

/** 400 of the error contract; the messages are fixed or zod's, which never quote the value sent. */
const invalid = (reply: FastifyReply, fields: { path: string; message: string }[]) =>
  reply.status(400).send({ error: 'validation_failed', message: fields.map(f => `${f.path}: ${f.message}`).join('; '), fields });

const importSchema = previewSchema.extend({
  baseRevision: z.string().min(1),
  onConflict: z.enum(['skip', 'replace']).optional(),
  resolutions: z.record(z.string(), z.enum(['skip', 'replace'])).optional(),
}).strict();

/** One import at a time in this process: the state is read, compared and written inside the queue. */
let importTail: Promise<unknown> = Promise.resolve();
function importQueue<T>(fn: () => Promise<T>): Promise<T> {
  const run = importTail.then(fn, fn);
  importTail = run.catch(() => undefined);
  return run;
}

/**
 * The checks the preview and the import share, in their order: permission, body, document, read permission of each
 * section, passphrase, secrets permission, opening of the secrets. Sends the refusal and returns null, or what the plan needs.
 */
async function prepareImport<S extends typeof previewSchema | typeof importSchema>(
  req: FastifyRequest, reply: FastifyReply, schema: S,
  /** Refusals of the request itself, checked before the passphrase work (key derivation holds the shared slot). */
  refuse?: (data: z.infer<S>, doc: ConfigExportDocument) => { path: string; message: string }[],
): Promise<{
  data: z.infer<S>;
  planInput: Omit<Parameters<typeof planImport>[0], 'state'>;
  secretsState: ConfigImportPreview['secrets'];
} | null> {
  if (!has(req, 'config:import')) { forbidden(req, reply, ['config:import']); return null; }
  const parsed = schema.safeParse(req.body ?? {});
  if (!parsed.success) { invalid(reply, parsed.error.issues.map(i => ({ path: i.path.join('.') || 'body', message: i.message }))); return null; }
  const { passphrase, ignoreSecrets = false } = parsed.data;
  const file = parseImportDocument(parsed.data.document);
  if (!file.ok) { reply.status(file.status).send(file.body); return null; }
  const doc = file.doc;
  const refused = refuse?.(parsed.data as z.infer<S>, doc) ?? [];
  if (refused.length > 0) { invalid(reply, refused); return null; }

  const unreadable = CONFIG_EXPORT_SECTIONS.filter(s => doc.sections.includes(s) && !has(req, SECTION_PERMISSION[s]));
  if (unreadable.length > 0) {
    forbidden(req, reply, [...new Set(unreadable.map(s => SECTION_PERMISSION[s]))],
      unreadable.map(s => ({ path: `document.sections.${s}`, message: `requires ${SECTION_PERMISSION[s]}` })));
    return null;
  }
  const hasSecrets = doc.secrets !== undefined;
  if (passphrase !== undefined && !hasSecrets) { invalid(reply, [{ path: 'passphrase', message: 'only accepted with a file that contains secrets' }]); return null; }
  if (passphrase !== undefined && ignoreSecrets) { invalid(reply, [{ path: 'ignoreSecrets', message: 'not accepted together with a passphrase' }]); return null; }
  if (hasSecrets && !ignoreSecrets && passphrase === undefined) {
    invalid(reply, [{ path: 'passphrase', message: 'required for a file with secrets, or send ignoreSecrets: true' }]);
    return null;
  }
  const opening = hasSecrets && !ignoreSecrets;
  if (opening && !has(req, 'config:secrets')) { forbidden(req, reply, ['config:secrets']); return null; }

  let secrets: ConfigExportSecretPayload | null = null;
  if (opening) {
    try {
      secrets = await openSecrets(doc, passphrase!);
    } catch (e) {
      if (e instanceof KdfBusyError) { busy(reply); return null; }
      if (e instanceof KdfParamsError) { reply.status(422).send({ error: 'config_import_unsupported', message: 'The secrets block uses parameters this version does not accept' }); return null; }
      if (e instanceof SecretsDecryptError) { reply.status(422).send(BAD_PASSPHRASE); return null; }
      throw e;
    }
    if (!secretPayloadSchema.safeParse(secrets).success) {
      reply.status(422).send({ error: 'config_import_unsupported', message: 'The secrets block holds data of a shape this version does not read' });
      return null;
    }
  }
  return {
    data: parsed.data as z.infer<S>,
    planInput: {
      doc, invalid: file.invalid, secrets,
      inScope: (routerId: string) => inRouterScope(req, routerId),
      instanceCredentials: (c) => { try { return secretCredentials(c); } catch { return null; } },
    },
    secretsState: opening ? 'opened' : hasSecrets ? 'ignored' : 'none',
  };
}

export const configTransferRoutes: FastifyPluginAsync = async (fastify) => {
  // Errors Fastify raises before a handler runs, in the error contract: a file over the route's limit and a body that
  // is not JSON. Fixed messages: the body is never quoted. The rest goes to the /api handler (ConfigUpdateAbort, ELOCKED).
  fastify.setErrorHandler(async (err, _req, reply) => {
    const code = (err as { code?: string }).code;
    if (code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return reply.status(413).send({ error: 'payload_too_large', message: `The request is larger than ${CONFIG_IMPORT_MAX_BYTES / 1024 / 1024} MB` });
    }
    // Only the body parser's 400s: a SyntaxError from elsewhere (a config file read by a handler) is not the caller's.
    if ((err as { statusCode?: number }).statusCode === 400 && (code?.startsWith('FST_ERR_CTP_') || err instanceof SyntaxError)) {
      return invalid(reply, [{ path: 'body', message: 'not valid JSON' }]);
    }
    throw err;
  });

  fastify.post<{ Body: unknown }>('/api/config/export', async (req, reply) => {
    if (!has(req, 'config:export')) return forbidden(req, reply, ['config:export']);
    const parsed = exportSchema.safeParse(req.body ?? {});
    if (!parsed.success) return invalid(reply, parsed.error.issues.map(i => ({ path: i.path.join('.') || 'body', message: i.message })));
    const { includeTokens = false, includeCredentials = false, passphrase } = parsed.data;
    const asked = new Set(parsed.data.sections ?? CONFIG_EXPORT_SECTIONS);
    const sections = CONFIG_EXPORT_SECTIONS.filter(s => asked.has(s));

    const unreadable = sections.filter(s => !has(req, SECTION_PERMISSION[s]));
    if (unreadable.length > 0) {
      return forbidden(req, reply, [...new Set(unreadable.map(s => SECTION_PERMISSION[s]))],
        unreadable.map(s => ({ path: `sections.${s}`, message: `requires ${SECTION_PERMISSION[s]}` })));
    }
    const withSecrets = includeTokens || includeCredentials;
    if (withSecrets && !has(req, 'config:secrets')) return forbidden(req, reply, ['config:secrets']);

    if (includeTokens && !sections.includes('routers') && !sections.includes('experiments')) {
      return invalid(reply, [{ path: 'includeTokens', message: 'needs the routers or experiments section' }]);
    }
    if (includeCredentials && !sections.includes('connections')) {
      return invalid(reply, [{ path: 'includeCredentials', message: 'needs the connections section' }]);
    }
    if (withSecrets && passphrase === undefined) {
      return invalid(reply, [{ path: 'passphrase', message: 'required with includeTokens or includeCredentials' }]);
    }
    if (!withSecrets && passphrase !== undefined) {
      return invalid(reply, [{ path: 'passphrase', message: 'only accepted with includeTokens or includeCredentials' }]);
    }

    const need = (s: ConfigExportSection) => sections.includes(s);
    const [connections, instances, spendGroups, profiles, routers, experiments] = await Promise.all([
      need('connections') ? readConfig('connections') : undefined,
      need('models') ? readConfig('instances') : undefined,
      need('spendGroups') ? readConfig('spendGroups') : undefined,
      need('profiles') ? readConfig('profiles') : undefined,
      need('routers') ? readConfig('routers') : undefined,
      need('experiments') ? readConfig('experiments') : undefined,
    ]);
    const state: ExportState = {
      ...(connections ? { connections } : {}), ...(instances ? { instances } : {}), ...(spendGroups ? { spendGroups } : {}),
      ...(profiles ? { profiles } : {}), ...(routers ? { routers } : {}), ...(experiments ? { experiments } : {}),
    };
    const inScope = (routerId: string) => inRouterScope(req, routerId);
    const header = {
      format: CONFIG_EXPORT_FORMAT,
      version: CONFIG_EXPORT_VERSION,
      exportedAt: new Date().toISOString(),
      routerlyVersion: PRODUCT_VERSION,
      sections,
    } as const;
    const doc: ConfigExportDocument = { ...header, sections: [...sections], ...buildSections(state, sections, inScope) };
    const details = { sections, withSecrets, includeTokens, includeCredentials };

    if (withSecrets) {
      try {
        const payload = buildSecretPayload(state, sections, { tokens: includeTokens, credentials: includeCredentials }, inScope);
        doc.secrets = await sealSecrets({ ...header, sections: [...sections] }, { tokens: includeTokens, credentials: includeCredentials }, payload, passphrase!);
      } catch (e) {
        if (e instanceof KdfBusyError) return busy(reply);
        if (e instanceof CredentialUnreadableError) {
          audit(req, 'config:export', 'error', { ...details, connectionId: e.connectionId });
          return reply.status(422).send({
            error: 'config_credential_unreadable',
            message: 'A stored credential cannot be decrypted on this instance',
            fields: [{ path: `connections.${e.connectionId}`, message: 'credential unreadable' }],
          });
        }
        throw e;
      }
    }

    audit(req, 'config:export', 'success', details);
    return reply
      .header('cache-control', 'no-store')
      .header('content-disposition', `attachment; filename="routerly-config-${header.exportedAt.slice(0, 10)}.json"`)
      .send(doc);
  });
  /**
   * What importing a file would do, without writing anything (ROUT-1318). Not audited, like the GET routes: it reads.
   * Shows instance values, so it needs the read permission of every section of the file, as the export does.
   */
  fastify.post<{ Body: unknown }>('/api/config/import/preview', { bodyLimit: CONFIG_IMPORT_MAX_BYTES }, async (req, reply) => {
    const ready = await prepareImport(req, reply, previewSchema);
    if (!ready) return reply;
    const plan = planImport({ ...ready.planInput, state: await readState() });
    const body: ConfigImportPreview = { ...plan, secrets: ready.secretsState };
    return reply.header('cache-control', 'no-store').send(body);
  });

  /**
   * Applies a file (ROUT-1319): the same checks as the preview, then, one import at a time, the plan computed again on
   * the current state; a state other than the preview's is a 409 with no write. The elements are created through the
   * management routes as the caller, and undone if a step fails.
   */
  fastify.post<{ Body: unknown }>('/api/config/import', { bodyLimit: CONFIG_IMPORT_MAX_BYTES }, async (req, reply) => {
    const ready = await prepareImport(req, reply, importSchema, (data, file) => {
      const fields: { path: string; message: string }[] = [];
      const keys = new Set(CONFIG_EXPORT_SECTIONS.flatMap(s => ((file[s] ?? []) as Array<{ id?: unknown }>).map(e => `${s}:${String(e.id)}`)));
      for (const key of Object.keys(data.resolutions ?? {})) {
        // A key that names nothing would silently import what the user meant to leave out.
        if (!keys.has(key)) fields.push({ path: `resolutions.${key}`, message: 'no element of the file has this <section>:<id>' });
      }
      return fields;
    });
    if (!ready) return reply;
    const { baseRevision, resolutions = {}, onConflict = 'skip' } = ready.data;
    const { doc } = ready.planInput;

    // Elements left out on request are taken off the file, so what points at them is a reference_missing conflict.
    const notSelected: { section: ConfigExportSection; id: string; name?: string }[] = [];
    const filtered = { ...doc } as ConfigExportDocument;
    for (const s of CONFIG_EXPORT_SECTIONS) {
      const list = doc[s] as Array<Record<string, unknown>> | undefined;
      if (!list) continue;
      (filtered as unknown as Record<string, unknown>)[s] = list.filter((e) => {
        const left = typeof e.id === 'string' && resolutions[`${s}:${e.id}`] === 'skip';
        const name = typeof e.name === 'string' ? e.name : typeof e.label === 'string' ? e.label : undefined;
        if (left) notSelected.push({ section: s, id: e.id as string, ...(name !== undefined ? { name } : {}) });
        return !left;
      });
    }
    // The choice of each existing element: its own resolution, else the global one (skip when neither is given).
    // An element in conflict is never written, whatever the choice (the plan has no `update` for it).
    const replace = new Set(CONFIG_EXPORT_SECTIONS.flatMap(s => ((doc[s] ?? []) as Array<{ id?: unknown }>)
      .map(e => `${s}:${String(e.id)}`)
      .filter(key => (resolutions[key] ?? onConflict) === 'replace')));
    const details = {
      sections: doc.sections, onConflict, replace: replace.size, withSecrets: ready.secretsState === 'opened',
    };

    return importQueue(async () => {
      const state = await readState();
      // The file elements' indexes moved with the filter: the invalid map is keyed on them, so it is rebuilt.
      const reparsed = parseImportDocument(filtered);
      const plan = planImport({ ...ready.planInput, doc: filtered, invalid: reparsed.ok ? reparsed.invalid : ready.planInput.invalid, state });
      if (plan.baseRevision !== baseRevision) {
        audit(req, 'config:import', 'error', { ...details, stale: true });
        return reply.status(409).send({
          error: 'config_import_stale',
          message: 'The configuration changed after the preview: preview the file again',
          baseRevision: plan.baseRevision,
        });
      }
      let result: ConfigImportResult;
      try {
        result = await applyImport({
          plan, doc: filtered, secrets: ready.planInput.secrets, notSelected, replace, dispatch: (o) => fastify.inject(o),
          caller: { userId: req.dashUser!.id, ...(req.authVia?.tokenId ? { tokenId: req.authVia.tokenId } : {}), via: req.authVia?.via ?? 'session' },
        });
      } catch (e) {
        if (e instanceof ImportBackupError) {
          audit(req, 'config:import', 'error', { ...details, backupFailed: e.file });
          return reply.status(500).send({ error: 'config_backup_failed', message: `The copy of ${e.file} could not be written: nothing was imported` });
        }
        throw e;
      }
      audit(req, 'config:import', result.failed ? 'error' : 'success', {
        ...details, counts: result.counts, backups: result.backups, outcome: result.outcome,
        ...(result.failed ? { failed: { section: result.failed.section, id: result.failed.id, step: result.failed.step, status: result.failed.status } } : {}),
      });
      if (result.failed) {
        return reply.status(422).header('cache-control', 'no-store').send({
          error: 'config_import_failed',
          message: result.outcome === 'rolled_back'
            ? 'A step of the import failed: every element it created was removed'
            : 'A step of the import failed: some created elements were left in place',
          ...result,
        });
      }
      return reply.header('cache-control', 'no-store').send(result);
    });
  });
};
