import { createHash } from 'node:crypto';
import type { RouterConfig, RouterMember, RouterToken } from '@routerly/shared';
import { ConfigUpdateAbort } from '../config/loader.js';

/**
 * Derived revisions (ROUT-1227): a hash of what a client can read and write, never stored, so a client can say
 * "I changed this version" and get a 409 if somebody else wrote first. Always computed on the object as stored,
 * never on the response view.
 */

/** JSON with every object's keys sorted, so equal values give equal text. `undefined` is dropped like JSON does. */
export function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => Array.isArray(v)
    ? v.map(sort)
    : v !== null && typeof v === 'object'
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sort((v as Record<string, unknown>)[k])]))
      : v;
  return JSON.stringify(sort(value));
}

const hash = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex').slice(0, 16);

/** Excludes what changes on its own or has its own revision: tokens, members, Playground presets and derived fields. */
export function routerRevision(router: RouterConfig): string {
  const { tokens: _t, members: _m, playgroundPresets: _p, routingWarnings: _w, effectiveRouting: _e, revision: _r, ...rest } = router;
  return hash(rest);
}

/** Excludes `lastUsedAt` (moves on every call) and the secret: nothing derived from a secret leaves the service. */
export function tokenRevision(token: RouterToken): string {
  const { lastUsedAt: _l, token: _s, revision: _r, ...rest } = token;
  return hash(rest);
}

export function memberRevision(member: RouterMember): string {
  const { revision: _r, ...rest } = member;
  return hash(rest);
}

/**
 * The `revision` of a write body, taken out of it (it is never stored). `undefined` = not sent; a non-string is a 400
 * body of the error contract. Called after the permission checks, so a caller without permission never sees it.
 */
export function takeRevision(body: unknown): { revision?: string } | { error: { error: 'validation_failed'; message: string; fields: { path: string; message: string }[] } } {
  if (body === null || typeof body !== 'object' || !('revision' in body)) return {};
  const b = body as Record<string, unknown>;
  const { revision } = b;
  delete b['revision'];
  if (revision === undefined) return {};
  if (typeof revision !== 'string') {
    return { error: { error: 'validation_failed', message: 'Invalid revision', fields: [{ path: 'revision', message: 'expected a string' }] } };
  }
  return { revision };
}

/** Inside the `updateConfig` mutator, before any change: a stale revision aborts the write with 409. */
export function assertRevision(sent: string | undefined, current: string): void {
  if (sent === undefined || sent === current) return;
  throw new ConfigUpdateAbort(409, {
    error: 'revision_conflict',
    message: 'The resource was changed after it was read; read it again and retry.',
    fields: [{ path: 'revision', message: 'does not match the current revision' }],
    revision: current,
  });
}
