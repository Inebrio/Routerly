import { z } from 'zod';
import {
  CONFIG_EXPORT_FORMAT, CONFIG_EXPORT_SECTIONS, CONFIG_EXPORT_VERSION,
  type ConfigExportDocument, type ConfigExportSection, type ConfigImportRef,
} from '@routerly/shared';
import { ID_RE, idSchema, instanceIdSchema } from '../api/config-import.js';
import { isKnownProvider } from '../provider/descriptor.js';

/**
 * The export file as the import reads it (ROUT-1318). The header is strict: an unknown format or version, or a
 * secrets block of another shape, is a file this version cannot read (422); a broken structure is a 400. Inside a
 * section each element is checked on its own: an element without a usable id or with base fields of the wrong type
 * is `invalid` for that element only, the rest of the file still previews. The full validation stays the route's.
 */

export type ImportDetail = { path: string; message: string; ref?: ConfigImportRef };
export type ImportRefusal = { status: 400 | 422; body: { error: string; message: string; fields?: ImportDetail[] } };
export type ParsedImport =
  | { ok: true; doc: ConfigExportDocument; invalid: Map<string, ImportDetail[]> }
  | ({ ok: false } & ImportRefusal);

/** Key of an element in the `invalid` map: section and position in the file. */
export const elementKey = (section: ConfigExportSection, index: number) => `${section}:${index}`;

const UNSUPPORTED = (message: string): ImportRefusal => ({ status: 422, body: { error: 'config_import_unsupported', message } });
const STRUCTURE = (fields: ImportDetail[]): ImportRefusal => ({
  status: 400,
  body: { error: 'validation_failed', message: fields.map(f => `${f.path}: ${f.message}`).join('; '), fields },
});

const header = z.object({
  exportedAt: z.string(),
  routerlyVersion: z.string(),
  sections: z.array(z.enum(CONFIG_EXPORT_SECTIONS)).refine(s => new Set(s).size === s.length, 'repeated section'),
});

const secretsShape = z.object({
  contains: z.object({ tokens: z.boolean(), credentials: z.boolean() }),
  kdf: z.object({ name: z.string(), N: z.number(), r: z.number(), p: z.number(), salt: z.string() }),
  cipher: z.object({ name: z.string(), iv: z.string(), tag: z.string() }),
  data: z.string(),
});

const id = idSchema(ID_RE);
/** Base fields of an element: what the preview reads. Unknown fields are left to the route. */
const ELEMENT: Record<ConfigExportSection, z.ZodTypeAny> = {
  // A model created from the dashboard gets `conn-for-<model id>`: free text like the instance id (connections.ts accepts it).
  connections: z.object({
    id: instanceIdSchema,
    providerId: z.string().refine(p => isKnownProvider(p), 'unknown provider'),
    label: z.string().optional(),
    credentials: z.record(z.string(), z.unknown()).optional(),
  }),
  models: z.object({ id: instanceIdSchema, connectionId: z.string(), upstreamModelId: z.string() }),
  spendGroups: z.object({ id, name: z.string(), parentId: z.string().optional(), routerIds: z.array(z.string()).optional() }),
  profiles: z.object({ id, kind: z.enum(['routing', 'optimizer', 'security']), label: z.string().optional() }),
  routers: z.object({
    id, name: z.string(), kind: z.enum(['router', 'orchestrator', 'passthrough']).optional(), slug: z.string().optional(),
    candidates: z.array(z.object({ routerId: z.string() }).passthrough()).optional(),
  }),
  experiments: z.object({ id, name: z.string(), variants: z.array(z.object({ routerId: z.string() }).passthrough()) }),
};

const issues = (e: z.ZodError, prefix = ''): ImportDetail[] =>
  e.issues.map(i => ({ path: [prefix, ...i.path].filter(p => p !== '').join('.') || 'document', message: i.message }));

export function parseImportDocument(raw: unknown): ParsedImport {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, ...STRUCTURE([{ path: 'document', message: 'expected an export file object' }]) };
  const d = raw as Record<string, unknown>;
  if (d.format !== CONFIG_EXPORT_FORMAT) return { ok: false, ...UNSUPPORTED('Not a Routerly configuration file') };
  if (d.version !== CONFIG_EXPORT_VERSION) return { ok: false, ...UNSUPPORTED(`File version ${JSON.stringify(d.version)} is not supported by this Routerly version`) };
  if (d.secrets !== undefined && !secretsShape.safeParse(d.secrets).success) return { ok: false, ...UNSUPPORTED('The secrets block has a shape this version does not read') };

  const h = header.safeParse(d);
  if (!h.success) return { ok: false, ...STRUCTURE(issues(h.error, 'document')) };
  const declared = new Set(h.data.sections);
  const structure: ImportDetail[] = [];
  for (const s of CONFIG_EXPORT_SECTIONS) {
    const v = d[s];
    if (declared.has(s) && v === undefined) structure.push({ path: `document.${s}`, message: 'listed in sections but missing' });
    else if (!declared.has(s) && v !== undefined) structure.push({ path: `document.${s}`, message: 'present but not listed in sections' });
    else if (v !== undefined && (!Array.isArray(v) || v.some(e => !e || typeof e !== 'object' || Array.isArray(e)))) {
      structure.push({ path: `document.${s}`, message: 'expected an array of objects' });
    }
  }
  if (structure.length > 0) return { ok: false, ...STRUCTURE(structure) };

  const invalid = new Map<string, ImportDetail[]>();
  for (const s of h.data.sections) {
    const seen = new Set<string>();
    (d[s] as Record<string, unknown>[]).forEach((e, i) => {
      const r = ELEMENT[s].safeParse(e);
      if (!r.success) invalid.set(elementKey(s, i), issues(r.error));
      else if (seen.has(e.id as string)) invalid.set(elementKey(s, i), [{ path: 'id', message: 'id repeated in the file' }]);
      if (typeof e.id === 'string') seen.add(e.id);
    });
  }
  return { ok: true, doc: raw as ConfigExportDocument, invalid };
}

const payloadToken = z.object({
  id: z.string(), token: z.string(),
  models: z.array(z.object({ modelId: z.string() }).passthrough()).optional(),
}).passthrough();

/**
 * Shape of the decrypted secrets block. Whoever encrypted the file chose its content: a payload of another shape is a
 * file this version cannot read (422), never a crash.
 */
export const secretPayloadSchema = z.object({
  routerTokens: z.record(z.string(), z.array(payloadToken)).optional(),
  experimentTokens: z.record(z.string(), z.array(payloadToken)).optional(),
  connectionCredentials: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
}).passthrough();
