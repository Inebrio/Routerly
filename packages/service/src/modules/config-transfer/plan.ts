import { createHash } from 'node:crypto';
import {
  CONFIG_EXPORT_SECTIONS, isConnectionLabelTaken,
  type ConfigExportDocument, type ConfigExportSecretPayload, type ConfigExportSection, type ConfigImportAction,
  type ConfigImportConflictCode, type ConfigImportItem, type ExportedToken, type ProviderConnection,
} from '@routerly/shared';
import { canonicalJson } from '../api/revision.js';
import { modelSlotValues } from '../api/model-refs.js';
import { CREDENTIAL_PLAIN_TO_ENC, mapConnectionCredentials, missingCredentialBody, type ConnectionCredentialFields } from '../api/connections.js';
import { diffConfig, type FieldClass } from '../audit/config-changes.js';
import { getProviderDescriptor } from '../provider/descriptor.js';
import { BUILTIN_PROFILES, LEGACY_BUILTIN_PROFILES } from '../routing/profiles/presets.js';
import { EXPORT_PUBLIC_CRED_FIELDS, projectEntry, SECTION_EXPORT_FIELDS, sectionEntries, type ExportState, type RouterScope } from './document.js';
import { elementKey, type ImportDetail } from './import-schema.js';
import { NOT_IMPORTABLE_REASON, notImportableFields } from './routes-map.js';

/**
 * What an import of `doc` would do on this instance (ROUT-1318): one item per element of the file, with its action,
 * the first conflict, the fields that change and the notes. Pure: the state, the opened secrets and the caller's scope
 * come in, nothing is read or written. The preview calls it, and the import (ROUT-1319) calls it again under its lock
 * and compares `baseRevision`, so both apply one rule.
 */

export interface PlanInput {
  doc: ConfigExportDocument;
  invalid: Map<string, ImportDetail[]>;
  /** The opened secrets block, `null` when the file has none or the caller chose to ignore it. */
  secrets: ConfigExportSecretPayload | null;
  state: ExportState;
  inScope: RouterScope;
  /** Decrypted secret credentials of an instance connection (input form), `null` when this instance cannot read them. */
  instanceCredentials: (c: ProviderConnection) => Record<string, unknown> | null;
}

export interface ImportPlan {
  items: ConfigImportItem[];
  counts: Record<ConfigImportAction, number>;
  baseRevision: string;
}

type Element = Record<string, unknown> & { id?: unknown };
type Ref = { path: string; section: ConfigExportSection; id: string };

/** Sections an element of each section points at: the fingerprint covers them too. */
const REFERS_TO: Record<ConfigExportSection, ConfigExportSection[]> = {
  connections: [],
  models: ['connections'],
  profiles: ['models'],
  routers: ['models', 'profiles', 'routers'],
  spendGroups: ['routers', 'spendGroups'],
  experiments: ['routers', 'models'],
};

/** `profileId` is deprecated and never written by the import (not_importable): it cannot block an element. */
const PROFILE_FIELDS = ['routingProfileId', 'optimizerProfileId', 'securityProfileId'];
/** Profiles that exist as code on every instance, and the router's "own settings" marker. */
const CODE_PROFILES = new Set(['custom', ...BUILTIN_PROFILES.map(p => p.id), ...LEGACY_BUILTIN_PROFILES.map(p => p.id)]);

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const str = (v: unknown): v is string => typeof v === 'string' && v !== '';
const lower = (v: unknown) => (typeof v === 'string' ? v.trim().toLowerCase() : '');

/** The sections of the file plus every section they point at, transitively. */
function closure(sections: readonly ConfigExportSection[]): ConfigExportSection[] {
  const out = new Set(sections);
  for (let grew = true; grew;) {
    grew = false;
    for (const s of [...out]) for (const t of REFERS_TO[s]) if (!out.has(t)) { out.add(t); grew = true; }
  }
  return CONFIG_EXPORT_SECTIONS.filter(s => out.has(s));
}

/**
 * Fingerprint of the instance state an import of `doc` depends on: the export projection of every entry (whatever
 * the caller's scope) of the file's sections and of those they point at, plus (owner, token id, sha256 of the value)
 * of every router and experiment token when either section is involved, and a hash of each connection's stored
 * credentials when connections are. Fields that move with traffic
 * (`lastUsedAt`, `judgeScores`, revisions) are not in the projection, so traffic never makes a preview stale.
 */
export function importRevision(state: ExportState, doc: Pick<ConfigExportDocument, 'sections'>): string {
  const sections = closure(doc.sections);
  const projected = Object.fromEntries(sections.map(s => [s, sectionEntries(state, s)
    .map(e => projectEntry(s, e))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))]));
  const tokens: string[][] = [];
  // A token value or id is unique across routers and experiments: either section reads both owners' tokens.
  if (sections.includes('routers') || sections.includes('experiments')) {
    for (const s of ['routers', 'experiments'] as const) {
      for (const e of state[s] ?? []) for (const t of e.tokens ?? []) tokens.push([s, e.id, t.id, sha256(t.token)]);
    }
  }
  // Secret credentials are compared too (when opened): a rotated key makes the preview stale.
  if (sections.includes('connections')) {
    for (const c of state.connections ?? []) tokens.push(['connections', c.id, 'credentials', sha256(canonicalJson(c.credentials ?? {}))]);
  }
  tokens.sort((a, b) => a.join('\0').localeCompare(b.join('\0')));
  return sha256(canonicalJson({ sections: projected, tokens }));
}

/** Field classes of the comparison, from the export tables: secrets only named, fields the import cannot write left out. */
function diffClasses(section: ConfigExportSection): Record<string, FieldClass> {
  const reasons = NOT_IMPORTABLE_REASON[section] ?? {};
  return Object.fromEntries(Object.entries(SECTION_EXPORT_FIELDS[section]).map(([k, use]) => [
    k,
    k === 'id' || k === 'credentials' || k === 'tokens' || use === 'skip' || k in reasons ? 'excluded' : use === 'secret' ? 'name' : 'safe',
  ]));
}

/** Every reference of an element to another element, with its path. */
function references(section: ConfigExportSection, e: Element, tokens: ExportedToken[] | undefined): Ref[] {
  const models = (v: unknown, prefix = ''): Ref[] =>
    modelSlotValues(v).map(r => ({ path: prefix + r.path, section: 'models' as const, id: r.id }));
  const routerList = (list: unknown, path: string, key?: string): Ref[] => Array.isArray(list)
    ? list.flatMap((x, i) => {
      const id = key ? (x as Record<string, unknown>)?.[key] : x;
      return str(id) ? [{ path: `${path}[${i}]${key ? `.${key}` : ''}`, section: 'routers' as const, id }] : [];
    })
    : [];
  const tokenModels = (tokens ?? []).flatMap((t, i) => models({ models: t.models }, `tokens[${i}].`));
  switch (section) {
    case 'connections': return [];
    case 'models': return str(e.connectionId) ? [{ path: 'connectionId', section: 'connections', id: e.connectionId }] : [];
    case 'profiles': return models(e);
    case 'routers': return [
      ...models(e),
      ...PROFILE_FIELDS.filter(f => str(e[f]) && !CODE_PROFILES.has(e[f] as string)).map(f => ({ path: f, section: 'profiles' as const, id: e[f] as string })),
      ...routerList(e.candidates, 'candidates', 'routerId'),
      ...tokenModels,
    ];
    case 'spendGroups': return [
      ...routerList(e.routerIds, 'routerIds'),
      ...(str(e.parentId) ? [{ path: 'parentId', section: 'spendGroups' as const, id: e.parentId }] : []),
    ];
    case 'experiments': return [...routerList(e.variants, 'variants', 'routerId'), ...models({ judge: e.judge }), ...tokenModels];
  }
}

/** Input-form credentials -> the names `missingCredentialBody` reads (oauth/web secrets under their stored names). */
function storedNames(providerId: string, creds: Record<string, unknown>): Record<string, unknown> {
  const mapped = mapConnectionCredentials(providerId, creds as ConnectionCredentialFields);
  const level = getProviderDescriptor(providerId)?.supportLevel;
  if (level !== 'oauth' && level !== 'web') return mapped;
  for (const [plain, enc] of CREDENTIAL_PLAIN_TO_ENC[level]) if (plain in mapped) { mapped[enc] = mapped[plain]; delete mapped[plain]; }
  return mapped;
}

const publicCreds = (creds: unknown): Record<string, unknown> =>
  Object.fromEntries(Object.entries((creds ?? {}) as Record<string, unknown>).filter(([k, v]) => EXPORT_PUBLIC_CRED_FIELDS.includes(k) && v !== undefined));

export function planImport(input: PlanInput): ImportPlan {
  // An element that refers to a file element in conflict is in conflict too, and sections refer forward (a spend group
  // to routers), so the plan is computed again with the conflicts found until no new one appears.
  // Bounded: a conflict that frees a name can unblock another element, so the sets are compared, never assumed to grow.
  let blocked = new Set<string>();
  const total = CONFIG_EXPORT_SECTIONS.reduce((n, s) => n + (input.doc[s]?.length ?? 0), 0);
  for (let pass = 0; ; pass++) {
    const items = planOnce(input, blocked);
    const next = new Set(items.filter(i => i.action === 'conflict').map(i => `${i.section}:${i.id}`));
    if ((next.size === blocked.size && [...next].every(k => blocked.has(k))) || pass > total) {
      const counts: Record<ConfigImportAction, number> = { create: 0, update: 0, unchanged: 0, conflict: 0 };
      for (const i of items) counts[i.action] += 1;
      return { items, counts, baseRevision: importRevision(input.state, { sections: input.doc.sections }) };
    }
    blocked = next;
  }
}

/** One pass; `blocked` are the file elements (`<section>:<id>`) found in conflict by the previous pass. */
function planOnce(input: PlanInput, blocked: Set<string>): ConfigImportItem[] {
  const { doc, invalid, secrets, state, inScope } = input;
  const sections = CONFIG_EXPORT_SECTIONS.filter(s => Array.isArray(doc[s]));
  const fileOf = (s: ConfigExportSection) => (doc[s] ?? []) as Element[];
  const instanceOf = (s: ConfigExportSection) => sectionEntries(state, s) as Array<Element & { id: string }>;
  const inFile = Object.fromEntries(CONFIG_EXPORT_SECTIONS.map(s => [s, new Set(fileOf(s).map(e => e.id).filter(str))])) as Record<ConfigExportSection, Set<string>>;
  const available = Object.fromEntries(CONFIG_EXPORT_SECTIONS.map(s => [s, new Set([
    ...[...inFile[s]].filter(id => !blocked.has(`${s}:${id}`)),
    ...instanceOf(s).map(e => e.id),
  ])])) as Record<ConfigExportSection, Set<string>>;
  /** Kind of a router as it will be after the import: the file's when it is imported, else the instance's. */
  const routerKind = (id: string) => {
    const f = blocked.has(`routers:${id}`) ? undefined : fileOf('routers').find(r => r.id === id);
    return (f ?? instanceOf('routers').find(r => r.id === id))?.kind ?? 'router';
  };
  const credentialsOpened = secrets?.connectionCredentials !== undefined;

  // Token values and ids held on the instance, then claimed by earlier elements of the file.
  const heldValues = new Set<string>();
  const heldIds = new Set<string>();
  const ownTokenIds = new Map<string, Set<string>>();
  for (const s of ['routers', 'experiments'] as const) {
    for (const e of state[s] ?? []) {
      ownTokenIds.set(`${s}:${e.id}`, new Set((e.tokens ?? []).map(t => t.id)));
      for (const t of e.tokens ?? []) { heldValues.add(t.token); heldIds.add(t.id); }
    }
  }
  const fileTokens = (s: ConfigExportSection, id: string): ExportedToken[] | undefined =>
    s === 'routers' ? secrets?.routerTokens?.[id] : s === 'experiments' ? secrets?.experimentTokens?.[id] : undefined;

  const items: ConfigImportItem[] = [];
  for (const s of sections) {
    const instance = instanceOf(s);
    const earlier: Element[] = [];
    fileOf(s).forEach((e, index) => {
      const id = str(e.id) ? e.id : `${s}[${index}]`;
      const name = str(e.name) ? e.name : str(e.label) ? e.label : str(e.upstreamModelId) ? e.upstreamModelId : undefined;
      const base = { section: s, id, ...(name !== undefined ? { name } : {}) };
      // A conflicting element is not imported: it claims no name, group membership or token.
      const conflict = (code: ConfigImportConflictCode, detail: ImportDetail[]) => { items.push({ ...base, action: 'conflict', code, detail }); };

      const bad = invalid.get(elementKey(s, index));
      if (bad) return conflict('invalid', bad);
      if (s === 'profiles' && CODE_PROFILES.has(id)) return conflict('invalid', [{ path: 'id', message: 'id of a built-in profile' }]);
      if (s === 'spendGroups' && Array.isArray(e.routerIds)) {
        // The group route takes plain routers only (spend_group_router_unsupported).
        const wrong = (e.routerIds as unknown[]).flatMap((r, i) => str(r) && routerKind(r) !== 'router'
          ? [{ path: `routerIds[${i}]`, message: `"${r}" is a ${String(routerKind(r))}: only plain routers can join a spend group` }] : []);
        if (wrong.length > 0) return conflict('invalid', wrong);
      }
      const existing = instance.find(x => x.id === id);
      if (s === 'routers' && existing && !inScope(id)) return conflict('not_in_scope', [{ path: 'id', message: 'router outside your assignment' }]);

      const tokens = fileTokens(s, id);
      const missing = references(s, e, tokens).filter(r => !available[r.section].has(r.id));
      if (missing.length > 0) {
        return conflict('reference_missing', missing.map(r => ({
          path: r.path,
          message: inFile[r.section].has(r.id) ? `"${r.id}" is in the file but cannot be imported` : `"${r.id}" is neither in the file nor on this instance`,
          ref: { section: r.section, id: r.id },
        })));
      }

      const others = [...instance.filter(x => x.id !== id), ...earlier.filter(x => x.id !== id)];
      const taken = nameTaken(s, e, others);
      if (taken) return conflict('name_exists', [taken]);
      if (s === 'spendGroups') {
        const held = (Array.isArray(e.routerIds) ? e.routerIds : []).filter(r => others.some(g => Array.isArray(g.routerIds) && g.routerIds.includes(r)));
        if (held.length > 0) return conflict('router_in_other_group', held.map(r => ({ path: 'routerIds', message: `router "${r}" already belongs to another spend group`, ref: { section: 'routers' as const, id: r as string } })));
      }
      earlier.push(e);

      // Tokens: same id on the same owner = already there; a value or id held elsewhere is left out.
      let tokenPlan: ConfigImportItem['tokens'];
      if (tokens) {
        const own = ownTokenIds.get(`${s}:${id}`) ?? new Set<string>();
        tokenPlan = { add: 0, skipped: [] };
        for (const t of tokens) {
          if (own.has(t.id)) continue;
          if (heldValues.has(t.token) || heldIds.has(t.id)) { tokenPlan.skipped.push({ id: t.id, code: 'token_in_use' }); continue; }
          tokenPlan.add += 1;
          heldValues.add(t.token);
          heldIds.add(t.id);
        }
      }

      const notes: NonNullable<ConfigImportItem['notes']> = [];
      // Only where the instance will end up different from the file: an unchanged catalog model is not a warning.
      const instanceView = existing ? projectEntry(s, existing) : {};
      const unwritable = notImportableFields(s, e).filter(f => !existing || canonicalJson(instanceView[f] ?? null) !== canonicalJson(e[f] ?? null));
      if (unwritable.length > 0) notes.push({ note: 'not_importable', fields: unwritable });
      if (tokenPlan && tokenPlan.skipped.length > 0) notes.push({ note: 'token_in_use', fields: tokenPlan.skipped.map(t => t.id) });

      const fileCreds = s === 'connections'
        ? { ...(e.credentials as Record<string, unknown> | undefined), ...(credentialsOpened ? secrets!.connectionCredentials![id] : {}) }
        : {};
      let action: ConfigImportAction;
      let changes: ReturnType<typeof diffConfig> = [];
      if (!existing) {
        action = 'create';
        if (s === 'connections' && str(e.providerId) && missingCredentialBody(e.providerId, storedNames(e.providerId, fileCreds))) {
          notes.push({ note: 'credentials_required', fields: ['credentials'] });
        }
      } else {
        changes = diffConfig(projectEntry(s, existing), e, diffClasses(s));
        if (s === 'connections' && credentialsDiffer(existing as unknown as ProviderConnection, fileCreds, credentialsOpened, input.instanceCredentials)) {
          changes.push({ field: 'credentials', redacted: true });
        }
        action = changes.length > 0 || (tokenPlan?.add ?? 0) > 0 ? 'update' : 'unchanged';
      }
      items.push({
        ...base, action,
        ...(changes.length > 0 ? { changes } : {}),
        ...(notes.length > 0 ? { notes } : {}),
        ...(tokenPlan ? { tokens: tokenPlan } : {}),
      });
    });
  }
  return items;
}

/** The unique name the creation route enforces per section, when another element already has it. */
function nameTaken(section: ConfigExportSection, e: Element, others: Element[]): ImportDetail | undefined {
  switch (section) {
    case 'connections':
      return str(e.label) && isConnectionLabelTaken(e.label, others.map(o => o.label as string | undefined))
        ? { path: 'label', message: 'label already used by another connection' } : undefined;
    case 'routers': {
      // Passthroughs share names among themselves only; routers and orchestrators among themselves (api.ts).
      const pass = e.kind === 'passthrough';
      const family = others.filter(o => (o.kind === 'passthrough') === pass);
      if (pass && str(e.slug) && family.some(o => o.slug === e.slug)) return { path: 'slug', message: 'slug already used by another passthrough' };
      return family.some(o => lower(o.name) === lower(e.name)) ? { path: 'name', message: 'name already used by another router' } : undefined;
    }
    case 'spendGroups':
      return others.some(o => lower(o.name) === lower(e.name)) ? { path: 'name', message: 'name already used by another spend group' } : undefined;
    case 'experiments':
      return others.some(o => lower(o.name) === lower(e.name)) ? { path: 'name', message: 'name already used by another experiment' } : undefined;
    default:
      return undefined;
  }
}

/**
 * Whether the file's credentials differ from the instance's. Public fields are always compared; the secret ones only
 * when the file's were opened, against the instance's decrypted ones (unreadable on this instance = different).
 */
function credentialsDiffer(
  c: ProviderConnection, fileCreds: Record<string, unknown>, opened: boolean,
  read: (c: ProviderConnection) => Record<string, unknown> | null,
): boolean {
  if (!opened) return canonicalJson(publicCreds(c.credentials)) !== canonicalJson(publicCreds(fileCreds));
  const secret = read(c);
  if (secret === null) return true;
  return canonicalJson({ ...publicCreds(c.credentials), ...secret }) !== canonicalJson(fileCreds);
}
