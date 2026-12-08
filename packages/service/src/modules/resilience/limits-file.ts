import { readFileSync } from 'node:fs';
import type { QuotaUnit, ResilienceStore } from '@routerly/shared';
import { writeFileAtomic, writeFileAtomicSync } from '../../lib/atomic-file.js';
import { CONFIG_PATHS } from '../../lib/paths.js';
import { onProcessStop } from '../../lib/process-stop.js';
import { allProviderQuota, forgetProviderQuota, restoreProviderQuota, type ProviderQuota } from '../budget/provider-quota.js';
import type { DeclaredPause, InMemoryResilienceStore } from './store.js';

/**
 * What the provider told about an account survives a restart (ROUT-1092): the quota readings per
 * connection (`budget/provider-quota.ts`) and the pauses whose end the provider declared (origin
 * `provider` or `retry-after`), in `data/provider-limits.json`. Only numbers, window keys, ids and
 * times: no header, no credential, no content. Breakers, lockouts and doubling pauses stay in memory.
 *
 * Read at start (ended pauses dropped), written atomically at most every WRITE_DELAY_MS when it
 * changed, right after a reset or a deleted connection, and when the process stops. A missing file
 * is an empty start; an unreadable or damaged one is an empty start with a warning.
 */

const FILE = CONFIG_PATHS.providerLimits;
const FILE_MODE = 0o600;
const WRITE_DELAY_MS = 5_000;
/** Same bound as a provider reset (`MAX_PAUSE_MS` in provider-quota.ts): an edited file never parks an account for good. */
const MAX_PAUSE_MS = 8 * 86_400_000;
const UNITS: readonly QuotaUnit[] = ['percent', 'requests', 'tokens', 'usd', 'units'];

interface ReadingRow { unit: QuotaUnit; limit: number; used: number; resetsAt: number; readAt: number; modelId?: string }
interface PauseRow { level: 'connection' | 'model'; id: string; until: number; origin: DeclaredPause['origin']; window?: string; fault: DeclaredPause['fault'] }
interface LimitsFile { version: 1; readings: Record<string, Record<string, ReadingRow>>; pauses: PauseRow[] }

let store: InMemoryResilienceStore | undefined;
let lastBody: string | undefined;
let writes: Promise<void> = Promise.resolve();
let timer: NodeJS.Timeout | undefined;
let releaseStopHook: (() => void) | undefined;

function body(): string {
  const readings: LimitsFile['readings'] = {};
  for (const [conn, windows] of allProviderQuota()) {
    if (!windows.size) continue;
    readings[conn] = {};
    for (const [w, q] of windows) {
      readings[conn][w] = { unit: q.unit, limit: q.limit, used: q.used, resetsAt: q.resetsAt.getTime(), readAt: q.readAt, ...(q.modelId !== undefined ? { modelId: q.modelId } : {}) };
    }
  }
  const pauses: PauseRow[] = (store?.declaredPauses() ?? []).map(p => ({
    level: p.key.level, id: p.key.id, until: p.until, origin: p.origin, ...(p.window !== undefined ? { window: p.window } : {}), fault: p.fault,
  }));
  return JSON.stringify({ version: 1, readings, pauses } satisfies LimitsFile);
}

const warnWrite = (err: unknown) => console.warn(`[resilience] ${FILE} could not be written:`, (err as Error).message);

/** Writes the current state when it changed, one write at a time. Never rejects: a failed write is retried at the next tick. */
export function saveProviderLimits(): Promise<void> {
  writes = writes.then(async () => {
    if (!store) return;
    const next = body();
    if (next === lastBody) return;
    try {
      await writeFileAtomic(FILE, next, FILE_MODE);
      lastBody = next;
    } catch (err) {
      warnWrite(err);
    }
  });
  return writes;
}

function saveSync(): void {
  if (!store) return;
  const next = body();
  if (next === lastBody) return;
  try {
    writeFileAtomicSync(FILE, next, FILE_MODE);
    lastBody = next;
  } catch (err) {
    warnWrite(err);
  }
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

function toReading(r: Partial<ReadingRow> | null | undefined): ProviderQuota | undefined {
  if (!r || !UNITS.includes(r.unit as QuotaUnit) || !num(r.limit) || !num(r.used) || !num(r.resetsAt) || !num(r.readAt)) return undefined;
  if (r.modelId !== undefined && !str(r.modelId)) return undefined;
  return { unit: r.unit!, limit: r.limit, used: r.used, resetsAt: new Date(r.resetsAt), readAt: r.readAt, ...(r.modelId !== undefined ? { modelId: r.modelId } : {}) };
}

function toPause(p: Partial<PauseRow> | null | undefined, now: number): DeclaredPause | undefined {
  if (!p || (p.level !== 'connection' && p.level !== 'model') || !str(p.id) || !num(p.until) || p.until <= now) return undefined;
  if ((p.origin !== 'provider' && p.origin !== 'retry-after') || (p.fault !== 'rate-limit' && p.fault !== 'quota')) return undefined;
  if (p.window !== undefined && !str(p.window)) return undefined;
  return { key: { level: p.level, id: p.id }, until: Math.min(p.until, now + MAX_PAUSE_MS), origin: p.origin, fault: p.fault, ...(p.window !== undefined ? { window: p.window } : {}) };
}

function load(target: InMemoryResilienceStore): void {
  let raw: string;
  try {
    raw = readFileSync(FILE, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') console.warn(`[resilience] ${FILE} could not be read, starting without saved limits:`, (err as Error).message);
    return;
  }
  try {
    const file = JSON.parse(raw) as Partial<LimitsFile>;
    if (file?.version !== 1) throw new Error('unknown version');
    for (const [conn, windows] of Object.entries(file.readings ?? {})) {
      for (const [w, r] of Object.entries(windows ?? {})) {
        const q = toReading(r);
        if (q) restoreProviderQuota(conn, w, q);
      }
    }
    const now = Date.now();
    for (const p of Array.isArray(file.pauses) ? file.pauses : []) {
      const pause = toPause(p, now);
      if (pause) target.restorePause(pause);
    }
    lastBody = raw;
  } catch {
    // The parse error is not printed: it quotes the content.
    console.warn(`[resilience] ${FILE} is damaged, starting without saved limits`);
  }
}

/** Reads the file into `target` and keeps it up to date until `stopLimitsFile`. */
export function startLimitsFile(target: InMemoryResilienceStore): void {
  if (store) return;
  load(target);
  store = target;
  // The service has no graceful shutdown: SIGTERM ends it, so the last write happens there.
  releaseStopHook = onProcessStop(saveSync);
  timer = setInterval(() => void saveProviderLimits(), WRITE_DELAY_MS);
  timer.unref();
}

export async function stopLimitsFile(): Promise<void> {
  if (!store) return;
  clearInterval(timer);
  releaseStopHook?.();
  await saveProviderLimits();
  store = undefined;
  lastBody = undefined;
}

/** A deleted connection: its readings, its pause and the pauses of the models that went with it, in memory and on disk. */
export async function forgetConnectionLimits(target: ResilienceStore | undefined, connectionId: string, modelIds: string[]): Promise<void> {
  forgetProviderQuota(connectionId);
  target?.reset({ level: 'connection', id: connectionId });
  for (const id of modelIds) target?.reset({ level: 'model', id });
  await saveProviderLimits();
}
