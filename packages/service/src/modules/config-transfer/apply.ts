import { createHash } from 'node:crypto';
import type {
  ConfigExportDocument, ConfigExportSecretPayload, ConfigExportSection, ConfigImportItem, ConfigImportResult, ProviderConnection, RouterConfig,
} from '@routerly/shared';
import { readConfig } from '../config/loader.js';
import { backupConfigFile } from '../config/backup.js';
import { canonicalJson, routerRevision } from '../api/revision.js';
import { injectForImport, type McpDispatch } from '../mcp/management-client.js';
import type { ConfigFile } from '../../lib/paths.js';
import { EXPORT_PUBLIC_CRED_FIELDS, secretCredentials, STATE_KEY } from './document.js';
import { clearValue, IMPORT_STEPS, updatable } from './routes-map.js';
import type { ImportPlan } from './plan.js';

/**
 * Applies an import plan (ROUT-1319) through the management routes, as the importing user: each element is created
 * by its creation route (then its update, profile and state routes when the file has those fields), so validation,
 * permissions, router scope and audit are the routes' own. Every configuration file a creation or its undo can touch
 * is copied before the first write. When a step fails the import stops and undoes its work in reverse order: the DELETE
 * routes for creations, the update routes with the element as it was for replacements (ROUT-1320), leaving in place
 * (and reporting) any element someone else changed since the import wrote it.
 */

type Section = ConfigExportSection;
type Element = Record<string, unknown> & { id: string };
type Caller = Parameters<typeof injectForImport>[1];
type Request = Parameters<typeof injectForImport>[2];

export interface ApplyInput {
  plan: ImportPlan;
  doc: ConfigExportDocument;
  secrets: ConfigExportSecretPayload | null;
  caller: Caller;
  dispatch: McpDispatch;
  /** Existing elements to replace (`<section>:<id>`): the `update` items of the plan not in it are left as they are. */
  replace?: ReadonlySet<string>;
  /** Elements the caller chose to leave out (`<section>:<id>`), already removed from `doc` before planning. */
  notSelected?: { section: Section; id: string; name?: string }[];
  /** Replaceable in tests to observe or fail a step. */
  inject?: typeof injectForImport;
}

/** A copy of a configuration file could not be written: nothing was imported. */
export class ImportBackupError extends Error {
  constructor(public readonly file: ConfigFile, cause: unknown) { super(`backup of ${file} failed`, { cause }); }
}

/** Creation order: what an element points at is created before it. */
export const APPLY_ORDER: Section[] = ['connections', 'models', 'profiles', 'routers', 'spendGroups', 'experiments'];

const BASE_URL: Record<Section, string> = {
  connections: '/api/connections', models: '/api/instances', profiles: '/api/profiles',
  routers: '/api/routers', spendGroups: '/api/spend-groups', experiments: '/api/experiments',
};

/** Files a creation in each section can write, its undo included (a router DELETE also edits the spend groups). */
const FILES: Record<Section, ConfigFile[]> = {
  connections: ['connections', 'instances'],
  models: ['instances', 'routers', 'profiles', 'experiments'],
  profiles: ['profiles', 'routers'],
  routers: ['routers', 'spendGroups'],
  spendGroups: ['spendGroups'],
  experiments: ['experiments'],
};

const PROFILE_SLOT: Record<string, string> = { routingProfileId: 'routing', optimizerProfileId: 'optimizer', securityProfileId: 'security' };

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const elementUrl = (s: Section, id: string) => `${BASE_URL[s]}/${encodeURIComponent(id)}`;

/** What the undo compares: the whole stored element, credentials and token values included. */
const fingerprint = (stored: Record<string, unknown>): string => sha256(canonicalJson(stored));

async function readStored(section: Section, id: string): Promise<Record<string, unknown> | undefined> {
  const list = await readConfig(STATE_KEY[section]) as unknown as Element[];
  return list.find(e => e.id === id);
}

interface Step { label: string; request: Request }

/** The route calls that write one element of the file, in order. */
function stepsOf(section: Section, e: Element, item: ConfigImportItem, secrets: ConfigExportSecretPayload | null): { steps: Step[]; enabled?: boolean } {
  const table = IMPORT_STEPS[section];
  const post: Record<string, unknown> = { id: e.id };
  const update: Record<string, unknown> = {};
  const profiles: Record<string, unknown> = {};
  let enabled: boolean | undefined;
  for (const [k, v] of Object.entries(e)) {
    if (v === undefined) continue;
    const step = table[k];
    if (step === 'post') post[k] = v;
    else if (step === 'put' || step === 'patch') update[k] = v;
    else if (step === 'profiles') profiles[PROFILE_SLOT[k]!] = v;
    else if (step === 'state' && typeof v === 'boolean') enabled = v;
  }
  if (section === 'connections') {
    post.credentials = { ...(e.credentials as Record<string, unknown> | undefined), ...secrets?.connectionCredentials?.[e.id] };
    // Without its credential the connection could never work: it arrives disabled (L12).
    if (item.notes?.some(n => n.note === 'credentials_required')) post.enabled = false;
  }
  const tokens = section === 'routers' ? secrets?.routerTokens?.[e.id] : section === 'experiments' ? secrets?.experimentTokens?.[e.id] : undefined;
  if (tokens) {
    const left = new Set((item.tokens?.skipped ?? []).map(t => t.id));
    post.tokens = tokens.filter(t => !left.has(t.id));
  }
  const steps: Step[] = [{ label: 'POST', request: { method: 'POST', url: BASE_URL[section], body: post } }];
  if (Object.keys(update).length > 0) {
    const method = section === 'routers' ? 'PUT' : 'PATCH';
    steps.push({ label: method, request: { method, url: elementUrl(section, e.id), body: update } });
  }
  if (Object.keys(profiles).length > 0) {
    steps.push({ label: 'PUT profiles', request: { method: 'PUT', url: `${elementUrl('routers', e.id)}/profiles`, body: profiles } });
  }
  return { steps, ...(enabled !== undefined ? { enabled } : {}) };
}

/** Routes of an update that carry a field of the element, tokens and the model state apart. */
interface UpdatePlan {
  steps: Step[];
  /** The `enabled` value of a model, written by `POST /api/models/state`. */
  enabled?: boolean;
  /** Stored fields the update writes: what the undo puts back (`enabled`, profile ids and `credentials` included). */
  fields: string[];
  notClearable: string[];
  tokenIds: string[];
}

/** The router PUT checks the revision read with the element and asks a confirmation to switch security off. */
function routerBody(body: Record<string, unknown>, stored: Record<string, unknown>): Record<string, unknown> {
  return {
    ...body,
    revision: routerRevision(stored as unknown as RouterConfig),
    ...(stored.securityEnabled === true && body.securityEnabled === false ? { confirmDisableSecurity: true } : {}),
  };
}

/** How a router profile slot is written: absent or `custom` = the router's own settings. */
const slotValue = (v: unknown) => (v === undefined || v === 'custom' ? { mode: 'custom' } : v);

/** The route calls that replace an existing element with the one of the file, from the fields the preview found different. */
function updateStepsOf(section: Section, e: Element, item: ConfigImportItem, stored: Record<string, unknown>, secrets: ConfigExportSecretPayload | null): UpdatePlan {
  const table = IMPORT_STEPS[section];
  const body: Record<string, unknown> = {};
  const profiles: Record<string, unknown> = {};
  const fields: string[] = [];
  const notClearable: string[] = [];
  let enabled: boolean | undefined;
  for (const { field } of item.changes ?? []) {
    const step = table[field];
    if (step === 'state') {
      if (typeof e[field] === 'boolean') { enabled = e[field] as boolean; fields.push(field); } else notClearable.push(field);
    } else if (step === 'profiles') {
      profiles[PROFILE_SLOT[field]!] = slotValue(e[field]);
      fields.push(field);
    } else if (step === 'post' || step === 'put' || step === 'patch') {
      if (!updatable(section, field)) { notClearable.push(field); continue; }
      if (field === 'credentials') {
        const creds = { ...(e.credentials as Record<string, unknown> | undefined), ...secrets?.connectionCredentials?.[e.id] };
        if (Object.keys(creds).length === 0) { notClearable.push(field); continue; }
        body.credentials = creds;
      } else if (e[field] !== undefined) body[field] = e[field];
      else {
        const clear = clearValue(section, field);
        if (!clear) { notClearable.push(field); continue; }
        body[field] = clear.value;
      }
      fields.push(field);
    }
  }
  const steps: Step[] = [];
  if (Object.keys(body).length > 0) {
    const router = section === 'routers';
    steps.push({ label: router ? 'PUT' : 'PATCH', request: { method: router ? 'PUT' : 'PATCH', url: elementUrl(section, e.id), body: router ? routerBody(body, stored) : body } });
  }
  if (Object.keys(profiles).length > 0) {
    steps.push({ label: 'PUT profiles', request: { method: 'PUT', url: `${elementUrl('routers', e.id)}/profiles`, body: profiles } });
  }
  // Tokens the element lacks, with their id and value from the file: a token held elsewhere is already left out; the existing ones stay.
  const own = new Set(((stored.tokens ?? []) as { id: string }[]).map(t => t.id));
  const left = new Set((item.tokens?.skipped ?? []).map(t => t.id));
  const fileTokens = section === 'routers' ? secrets?.routerTokens?.[e.id] : section === 'experiments' ? secrets?.experimentTokens?.[e.id] : undefined;
  const added = (fileTokens ?? []).filter(t => !own.has(t.id) && !left.has(t.id));
  for (const t of added) steps.push({ label: 'POST token', request: { method: 'POST', url: `${elementUrl(section, e.id)}/tokens`, body: { ...t } } });
  return { steps, ...(enabled !== undefined ? { enabled } : {}), fields, notClearable, tokenIds: added.map(t => t.id) };
}

/** What the undo of an update needs: the element as it was, its fingerprint, what the update wrote. */
interface UpdateInfo { before: Record<string, unknown>; beforeFp: string; fields: string[]; tokenIds: string[] }

/** The requests that put an element back as it was: the PUT/PATCH first (the router's revision is read just before it), then profiles, tokens, state. */
async function restoreRequests(section: Section, id: string, u: UpdateInfo): Promise<{ requests: Step[]; unrestorable: string[] }> {
  const requests: Step[] = [];
  const unrestorable: string[] = [];
  const { before } = u;
  const body: Record<string, unknown> = {};
  for (const f of u.fields.filter(x => !(section === 'models' && x === 'enabled') && !(x in PROFILE_SLOT))) {
    if (f === 'credentials') {
      // The stored credentials are encrypted: the route takes them in clear and encrypts them once.
      try {
        const publics = Object.fromEntries(Object.entries((before.credentials ?? {}) as Record<string, unknown>).filter(([k, v]) => EXPORT_PUBLIC_CRED_FIELDS.includes(k) && v !== undefined));
        body.credentials = { ...publics, ...secretCredentials(before as unknown as ProviderConnection) };
      } catch { unrestorable.push(f); }
    } else if (before[f] !== undefined) body[f] = before[f];
    else {
      const clear = clearValue(section, f);
      if (clear) body[f] = clear.value; else unrestorable.push(f);
    }
  }
  if (Object.keys(body).length > 0) {
    const router = section === 'routers';
    const current = router ? await readStored(section, id) : undefined;
    requests.push({ label: router ? 'PUT' : 'PATCH', request: { method: router ? 'PUT' : 'PATCH', url: elementUrl(section, id), body: router && current ? routerBody(body, current) : body } });
  }
  if (section === 'models' && u.fields.includes('enabled') && typeof before.enabled === 'boolean') {
    requests.push({ label: 'POST state', request: { method: 'POST', url: '/api/models/state', body: { ids: [id], enabled: before.enabled } } });
  }
  for (const tokenId of u.tokenIds) requests.push({ label: 'DELETE token', request: { method: 'DELETE', url: `${elementUrl(section, id)}/tokens/${encodeURIComponent(tokenId)}` } });
  const slots = u.fields.filter(f => f in PROFILE_SLOT);
  if (slots.length > 0) {
    // `null` is "no profile" and stays so; routing has no such state, its absence is the router's own settings.
    requests.push({ label: 'PUT profiles', request: { method: 'PUT', url: `${elementUrl('routers', id)}/profiles`, body: Object.fromEntries(slots.map(f => [PROFILE_SLOT[f]!, before[f] === null ? null : slotValue(before[f])])) } });
  }
  return { requests, unrestorable };
}

/** Routers after the routers their candidates name, spend groups after their parent; the rest in file order. */
function ordered(section: Section, elements: Element[]): Element[] {
  const deps = (e: Element): string[] => section === 'routers'
    ? (Array.isArray(e.candidates) ? e.candidates.map(c => (c as { routerId?: string })?.routerId).filter((x): x is string => typeof x === 'string') : [])
    : section === 'spendGroups' && typeof e.parentId === 'string' ? [e.parentId] : [];
  const byId = new Map(elements.map(e => [e.id, e]));
  const out: Element[] = [];
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (e: Element) => {
    // A cycle is not reordered: the route refuses it and the import is undone.
    if (state.has(e.id)) return;
    state.set(e.id, 'visiting');
    for (const d of deps(e)) { const dep = byId.get(d); if (dep) visit(dep); }
    state.set(e.id, 'done');
    out.push(e);
  };
  elements.forEach(visit);
  return out;
}

function parse(payload: string): unknown {
  try { return JSON.parse(payload); } catch { return { message: payload }; }
}

export async function applyImport(input: ApplyInput): Promise<ConfigImportResult> {
  const { plan, doc, secrets, caller, dispatch } = input;
  const inject = input.inject ?? injectForImport;
  const call = (request: Request) => inject(dispatch, caller, request);

  const result: ConfigImportResult = {
    outcome: 'success', applied: [], skipped: [], tokensSkipped: [], rolledBack: [], notRolledBack: [], backups: [],
    counts: { applied: 0, skipped: 0, unchanged: 0, failed: 0, rolledBack: 0, notRolledBack: 0 },
  };
  for (const n of input.notSelected ?? []) result.skipped.push({ ...n, reason: 'not_selected' });
  const work: ConfigImportItem[] = [];
  for (const item of plan.items) {
    const base = { section: item.section, id: item.id, ...(item.name !== undefined ? { name: item.name } : {}) };
    if (item.action === 'unchanged') result.counts.unchanged += 1;
    else if (item.action === 'update' && !input.replace?.has(`${item.section}:${item.id}`)) result.skipped.push({ ...base, reason: 'update_needs_replace' });
    else if (item.action === 'conflict') result.skipped.push({ ...base, reason: item.code!, ...(item.detail ? { detail: item.detail } : {}) });
    else work.push(item);
  }

  // Copies before the first write, one per file for the whole import. A file not written yet has nothing to copy.
  const backupOf = new Map<ConfigFile, string>();
  const files = [...new Set(work.flatMap(i => FILES[i.section]))];
  for (const file of files) {
    let path: string | undefined;
    try { path = await backupConfigFile(file, 'import'); } catch (e) { throw new ImportBackupError(file, e); }
    if (path) { backupOf.set(file, path); result.backups.push(path); }
  }

  // `fingerprint: null` = written but not read back yet (the read failed): undone without comparing. `update` is set
  // for a replaced element: the undo puts `update.before` back instead of deleting it.
  const created: { section: Section; id: string; fingerprint: string | null; update?: UpdateInfo }[] = [];
  let current: { section: Section; id: string; step: string } | undefined;
  const record = async (section: Section, id: string) => {
    let entry = created.find(c => c.section === section && c.id === id);
    if (!entry) created.push(entry = { section, id, fingerprint: null });
    const stored = await readStored(section, id);
    entry.fingerprint = stored ? fingerprint(stored) : null;
  };

  const run = async (): Promise<boolean> => {
    for (const section of APPLY_ORDER) {
      const items = new Map(work.filter(i => i.section === section).map(i => [i.id, i]));
      const elements = ordered(section, ((doc[section] ?? []) as Element[]).filter(e => items.has(e.id)));
      const states: Record<'true' | 'false', string[]> = { true: [], false: [] };
      for (const e of elements) {
        const item = items.get(e.id)!;
        const stored = item.action === 'update' ? await readStored(section, e.id) : undefined;
        const upd = stored ? updateStepsOf(section, e, item, stored, secrets) : undefined;
        const { steps, enabled } = upd ?? stepsOf(section, e, item, secrets);
        if (stored && upd) {
          // Journaled before the first write: whatever a step does to the element, the undo knows how it was.
          created.push({ section, id: e.id, fingerprint: null, update: { before: stored, beforeFp: fingerprint(stored), fields: upd.fields, tokenIds: upd.tokenIds } });
        }
        const done: string[] = [];
        for (const step of steps) {
          current = { section, id: e.id, step: step.label };
          let status: number;
          let error: unknown;
          try {
            const res = await call(step.request);
            status = res.statusCode;
            error = status >= 400 ? parse(res.payload) : undefined;
          } catch {
            status = 500;
            error = { error: 'internal_error', message: 'The route failed while importing this element' };
          }
          if (status >= 400) {
            // The element may exist (a later step failed, or the call broke after the route wrote): undone with the others.
            if (done.length > 0 || await readStored(section, e.id)) await record(section, e.id);
            result.failed = { section, id: e.id, ...(item.name !== undefined ? { name: item.name } : {}), step: step.label, status, error };
            return false;
          }
          done.push(step.label);
          if (done.length === 1 && !stored) created.push({ section, id: e.id, fingerprint: null });
        }
        await record(section, e.id);
        if (enabled !== undefined) states[String(enabled) as 'true' | 'false'].push(e.id);
        result.applied.push({
          section, id: e.id, ...(item.name !== undefined ? { name: item.name } : {}), steps: done,
          ...(stored ? { updated: true as const } : {}), ...(upd && upd.notClearable.length > 0 ? { notClearable: upd.notClearable } : {}),
        });
        for (const t of item.tokens?.skipped ?? []) result.tokensSkipped.push({ section: section as 'routers' | 'experiments', owner: e.id, id: t.id, code: t.code });
      }
      // The creation route does not take `enabled`: one state call per value for the whole section.
      for (const value of ['true', 'false'] as const) {
        const ids = states[value];
        if (ids.length === 0) continue;
        const label = 'POST state';
        current = { section, id: ids[0]!, step: label };
        let status = 500;
        let error: unknown = { error: 'internal_error', message: 'The route failed while importing this element' };
        try {
          const res = await call({ method: 'POST', url: '/api/models/state', body: { ids, enabled: value === 'true' } });
          status = res.statusCode;
          error = status >= 400 ? parse(res.payload) : undefined;
        } catch { /* reported below */ }
        if (status >= 400) {
          result.failed = { section, id: ids[0]!, step: label, status, error };
          return false;
        }
        for (const id of ids) {
          await record(section, id);
          result.applied.find(a => a.section === section && a.id === id)!.steps.push(label);
        }
      }
    }
    return true;
  };

  let ok: boolean;
  try {
    ok = await run();
  } catch {
    // An unexpected error between steps (a file read): what was created is undone like after a refused step.
    ok = false;
    const at = current ?? { section: 'connections' as Section, id: '', step: 'POST' };
    const name = plan.items.find(i => i.section === at.section && i.id === at.id)?.name;
    result.failed = { ...at, ...(name !== undefined ? { name } : {}), status: 500, error: { error: 'internal_error', message: 'The import failed while applying this element' } };
  }
  if (!ok) {
    // Undo in reverse order: what an element points at is deleted after it.
    for (const c of [...created].reverse()) {
      const backup = backupOf.get(STATE_KEY[c.section]);
      const key = { section: c.section, id: c.id };
      let status = 500;
      try {
        const stored = await readStored(c.section, c.id);
        if (!stored) {
          // A replaced element deleted by someone else is theirs to decide: nothing to put back.
          if (c.update) result.notRolledBack.push({ ...key, reason: 'changed_since_import', ...(backup ? { backup } : {}) });
          else result.rolledBack.push(key);
          continue;
        }
        if (c.fingerprint !== null && fingerprint(stored) !== c.fingerprint) {
          result.notRolledBack.push({ ...key, reason: 'changed_since_import', ...(backup ? { backup } : {}) });
          continue;
        }
        if (c.update) {
          // Nothing was written yet (the first step was refused): nothing to put back.
          if (fingerprint(stored) === c.update.beforeFp) continue;
          const { requests, unrestorable } = await restoreRequests(c.section, c.id, c.update);
          let failed: number | undefined;
          let raced = false;
          for (const r of requests) {
            const res = await call(r.request);
            if (res.statusCode < 300 || (res.statusCode === 404 && r.label === 'DELETE token') || failed !== undefined) continue;
            failed = res.statusCode;
            // The element changed between the read and the write: somebody wrote in the middle.
            raced = (parse(res.payload) as { error?: unknown } | undefined)?.error === 'revision_conflict';
          }
          if (raced) result.notRolledBack.push({ ...key, reason: 'changed_since_import', ...(backup ? { backup } : {}) });
          else if (failed === undefined && unrestorable.length === 0) result.rolledBack.push(key);
          else result.notRolledBack.push({ ...key, reason: 'restore_failed', ...(failed !== undefined ? { status: failed } : {}), ...(unrestorable.length > 0 ? { fields: unrestorable } : {}), ...(backup ? { backup } : {}) });
          continue;
        }
        status = (await call({ method: 'DELETE', url: elementUrl(c.section, c.id) })).statusCode;
      } catch {
        if (c.update) { result.notRolledBack.push({ ...key, reason: 'restore_failed', status, ...(backup ? { backup } : {}) }); continue; }
      }
      if (status < 300 || status === 404) result.rolledBack.push(key);
      else result.notRolledBack.push({ ...key, reason: 'delete_failed', status, ...(backup ? { backup } : {}) });
    }
    result.applied = [];
    result.tokensSkipped = [];
    result.outcome = result.notRolledBack.length > 0 ? 'partial' : 'rolled_back';
  }

  result.counts = {
    applied: result.applied.length, skipped: result.skipped.length, unchanged: result.counts.unchanged,
    failed: result.failed ? 1 : 0, rolledBack: result.rolledBack.length, notRolledBack: result.notRolledBack.length,
  };
  return result;
}
