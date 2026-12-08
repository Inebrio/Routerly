import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  CONFIG_EXPORT_FORMAT, CONFIG_EXPORT_SECTIONS, CONFIG_EXPORT_VERSION, CONFIG_PASSPHRASE_MIN_LENGTH,
  type ConfigExportDocument, type ConfigExportSection, type Permission,
} from '@routerly/shared';
import { readConfig } from '../config/loader.js';
import { logAudit } from '../audit/logger.js';
import type { AuditEntry } from '../audit/logger.js';
import { PRODUCT_VERSION } from '../../core/version.js';
import { buildSecretPayload, buildSections, CredentialUnreadableError, type ExportState } from './document.js';
import { KdfBusyError, sealSecrets } from './crypto.js';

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

function forbidden(req: FastifyRequest, reply: FastifyReply, perms: Permission[]) {
  audit(req, perms.join(','), 'forbidden');
  return reply.status(403).send({ error: 'forbidden', message: `Required permission: ${perms.join(', ')}` });
}

const has = (req: FastifyRequest, p: Permission) => req.dashUser?.permissions.includes(p) === true;

const exportSchema = z.object({
  sections: z.array(z.enum(CONFIG_EXPORT_SECTIONS)).min(1).optional(),
  includeTokens: z.boolean().optional(),
  includeCredentials: z.boolean().optional(),
  passphrase: z.string().max(1024).optional(),
}).strict();

/** 400 of the error contract; the messages are fixed or zod's, which never quote the value sent. */
const invalid = (reply: FastifyReply, fields: { path: string; message: string }[]) =>
  reply.status(400).send({ error: 'validation_failed', message: fields.map(f => `${f.path}: ${f.message}`).join('; '), fields });

export const configTransferRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.post<{ Body: unknown }>('/api/config/export', async (req, reply) => {
    if (!has(req, 'config:export')) return forbidden(req, reply, ['config:export']);
    const parsed = exportSchema.safeParse(req.body ?? {});
    if (!parsed.success) return invalid(reply, parsed.error.issues.map(i => ({ path: i.path.join('.') || 'body', message: i.message })));
    const { includeTokens = false, includeCredentials = false, passphrase } = parsed.data;
    const asked = new Set(parsed.data.sections ?? CONFIG_EXPORT_SECTIONS);
    const sections = CONFIG_EXPORT_SECTIONS.filter(s => asked.has(s));

    const missing = [...new Set(sections.map(s => SECTION_PERMISSION[s]))].filter(p => !has(req, p));
    if (missing.length > 0) return forbidden(req, reply, missing);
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
    if (withSecrets && passphrase!.length < CONFIG_PASSPHRASE_MIN_LENGTH) {
      return reply.status(422).send({
        error: 'passphrase_too_short',
        message: `The passphrase needs at least ${CONFIG_PASSPHRASE_MIN_LENGTH} characters`,
        fields: [{ path: 'passphrase', message: `at least ${CONFIG_PASSPHRASE_MIN_LENGTH} characters` }],
      });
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
    const scope = req.dashUser?.routerIds;
    const header = {
      format: CONFIG_EXPORT_FORMAT,
      version: CONFIG_EXPORT_VERSION,
      exportedAt: new Date().toISOString(),
      routerlyVersion: PRODUCT_VERSION,
    } as const;
    const doc: ConfigExportDocument = { ...header, ...buildSections(state, sections, scope) };

    if (withSecrets) {
      try {
        const payload = buildSecretPayload(state, sections, { tokens: includeTokens, credentials: includeCredentials }, scope);
        const contents = [...(includeTokens ? ['tokens' as const] : []), ...(includeCredentials ? ['credentials' as const] : [])];
        doc.secrets = await sealSecrets(header, contents, payload, passphrase!);
      } catch (e) {
        if (e instanceof KdfBusyError) {
          return reply.status(429).header('retry-after', String(BUSY_RETRY_AFTER_S)).send({
            error: 'config_transfer_busy',
            message: 'Another export or import is encrypting or decrypting secrets: try again shortly',
          });
        }
        if (e instanceof CredentialUnreadableError) {
          return reply.status(422).send({
            error: 'credential_unreadable',
            message: `The credentials of connection "${e.connectionId}" cannot be decrypted on this instance: enter them again on the connection`,
            fields: [{ path: 'includeCredentials', message: `connection ${e.connectionId}` }],
          });
        }
        throw e;
      }
    }

    audit(req, 'config:export', 'success', { sections, withSecrets, includeTokens, includeCredentials });
    return reply.header('cache-control', 'no-store').send(doc);
  });
};
