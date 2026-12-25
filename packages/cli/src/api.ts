import { requireAccount, applyRefresh, assertSavable, newerSession } from './store.js';
import type { AccountEntry } from './store.js';
import type { PermissionCheckStatus } from '@routerly/shared';
import { ask } from './prompt.js';

export class ApiError extends Error {
  /** `body` is the parsed error answer, for commands that read more than the message (conflict fields, --json). */
  constructor(public readonly status: number, message: string, public readonly code?: string, public readonly retryAfter?: number, public readonly body?: unknown) {
    super(message);
    this.name = 'ApiError';
  }
}

// ── RTR-04: config-file permission guard ────────────────────────────────────
// The service hard-blocks every /api/* route (423) when a secrets file has
// unsafe permissions, except these — see the blueprint's frozen contact points.
const PERMISSION_EXEMPT_PATHS = new Set([
  '/api/auth/login',
  '/api/auth/2fa/verify',
  '/api/auth/refresh',
  '/api/auth/sso/config',
  '/api/auth/sso/exchange',
  '/api/auth/sso/login',
  '/api/auth/sso/device',
  '/api/auth/sso/device/token',
  '/api/system/permissions',
  '/api/system/permissions/fix',
]);

// Memoized per CLI process: a single command can make several API calls
// (e.g. `routerly status`), but the guard must only check/prompt once (AC5).
let permissionCheck: Promise<void> | null = null;
let warningsPrinted = false;

/** Resets the memoized permission-check state. Exported for tests only —
 * a real CLI invocation is a fresh process, so this never runs in production. */
export function resetPermissionCheckCache(): void {
  permissionCheck = null;
  warningsPrinted = false;
}

/** Marks the permission check as already resolved safe, skipping the GET
 * /api/system/permissions round trip entirely. Exported for tests only, so
 * suites unrelated to the permission guard don't need to mock that call. */
export function primePermissionCheckSafeForTests(): void {
  permissionCheck = Promise.resolve();
  warningsPrinted = false;
}

function printUnsafeFiles(unsafe: PermissionCheckStatus['unsafe']): void {
  for (const u of unsafe) {
    console.error(`  - ${u.file} (${u.path}) — mode ${u.mode}`);
  }
}

/** Prompts the operator to confirm, then calls the fix endpoint on "yes".
 * Exits the process (code 1) on "no" — never fixes without explicit consent (AC2/AC3). */
async function confirmAndFix(account: AccountEntry, secretFiles: PermissionCheckStatus['unsafe']): Promise<void> {
  console.error('Routerly refuses to proceed: the following configuration file(s) have unsafe permissions and may expose secrets to other local users:');
  printUnsafeFiles(secretFiles);
  console.error('Routerly will not fix this automatically — it requires your confirmation.');

  const { confirm } = await ask([{
    type: 'confirm',
    name: 'confirm',
    message: 'Fix these permissions now?',
    default: false,
  }]) as { confirm: boolean };

  if (!confirm) {
    console.error('Aborted: permissions were not fixed. The command will not proceed.');
    process.exit(1);
  }

  await rawRequest<{ fixed: string[] }>(account, 'POST', '/api/system/permissions/fix', { confirm: true });
}

/** Fetches GET /api/system/permissions once per process and enforces it:
 * blocks + prompts + fixes on "blocked", prints warnings once, no-ops when safe (AC8). */
async function ensurePermissionsSafe(account: AccountEntry): Promise<void> {
  if (!permissionCheck) {
    permissionCheck = (async () => {
      let status: PermissionCheckStatus;
      try {
        status = await rawRequest<PermissionCheckStatus>(account, 'GET', '/api/system/permissions');
      } catch (err) {
        // The route needs settings:read; a role without it cannot read the status.
        // Not an error: the service still answers 423 per route when blocked (retry below).
        if (err instanceof ApiError && err.status === 403) return;
        throw err;
      }

      if (status.blocked) {
        const secretFiles = status.unsafe.filter(u => u.severity === 'secret');
        await confirmAndFix(account, secretFiles);
        return;
      }

      const warnings = status.unsafe.filter(u => u.severity === 'general');
      if (warnings.length > 0 && !warningsPrinted) {
        warningsPrinted = true;
        console.error('Warning: some Routerly configuration files have unsafe permissions:');
        printUnsafeFiles(warnings);
      }
    })();
  }
  await permissionCheck;
}

async function rawRequest<T>(
  account: AccountEntry,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const url = `${account.serverUrl.replace(/\/$/, '')}${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      'Authorization': `Bearer ${account.token}`,
      // ponytail: only set Content-Type when there is a body; Fastify rejects empty JSON bodies
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });

  if (res.status === 204) return undefined as unknown as T;

  const data = await res.json().catch(() => ({ error: res.statusText }));

  if (!res.ok) {
    // Some routes answer with a machine code plus a sentence (`label_taken` +
    // "Label ... is already used"); the sentence is the one worth printing.
    // Validation answers add the failing field messages in `details`.
    // A zod `flatten()` payload ({ formErrors, fieldErrors }) is read the same way,
    // whether it sits in `details` or is the `error` itself (connections answer that way).
    type Flat = { formErrors?: string[]; fieldErrors?: Record<string, string[] | undefined> };
    const flat = (v: unknown): string => {
      const f = v as Flat | null;
      if (!f || typeof f !== 'object' || Array.isArray(f)) return '';
      const fields = Object.entries(f.fieldErrors ?? {}).map(([k, m]) => `${k}: ${(m ?? []).join(', ')}`);
      return [...(f.formErrors ?? []), ...fields].join('; ');
    };
    const body = data as { error?: string | Flat; message?: string; details?: { message?: string }[] | Flat; fields?: { path?: string; message?: string }[] };
    // The error contract lists the failing fields in `fields`. A field the message already carries (conflicts, policy configs) adds nothing.
    const fieldsText = Array.isArray(body.fields) ? body.fields.filter(f => f.message && f.message !== body.message && !body.message?.includes(f.path ? `${f.path}: ${f.message}` : f.message)).map(f => (f.path ? `${f.path}: ${f.message}` : f.message)).join('; ') : '';
    const why = fieldsText || (Array.isArray(body.details) ? body.details.map(d => d.message).filter(Boolean).join('; ') : flat(body.details));
    const text = body.message ?? (typeof body.error === 'string' ? body.error : flat(body.error) || res.statusText);
    // Machine code of the service error contract ({ error: code, message }), when present.
    const code = body.message && typeof body.error === 'string' ? body.error : undefined;
    // The `model_not_selectable` sentence already names every model and the fix: the field paths would only repeat it.
    const retryAfter = res.status === 429 ? Number(res.headers?.get('retry-after') ?? '') || undefined : undefined;
    throw new ApiError(res.status, why && code !== 'model_not_selectable' ? `${text}: ${why}` : text, code, retryAfter, data);
  }

  return data as T;
}

async function request<T>(
  account: AccountEntry,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const exempt = PERMISSION_EXEMPT_PATHS.has(path);
  if (!exempt) await ensurePermissionsSafe(account);

  try {
    return await rawRequest<T>(account, method, path, body);
  } catch (err) {
    // Defensive: a race between the pre-check above and this call could flip
    // the guard from safe to unsafe. Re-run the prompt/fix flow, then retry once.
    if (!exempt && err instanceof ApiError && err.status === 423) {
      permissionCheck = null;
      await ensurePermissionsSafe(account);
      return rawRequest<T>(account, method, path, body);
    }
    throw err;
  }
}

// The session this process got for each refresh token it spent: after a failed save the file still holds the spent one.
const renewed = new Map<string, Pick<AccountEntry, 'token' | 'expiresAt' | 'refreshToken'>>();
let unsavableSaid = false;

/** Resets what this process remembers about token refreshes. Exported for tests only. */
export function resetRefreshStateForTests(): void {
  renewed.clear();
  unsavableSaid = false;
}

/** Silently refreshes the access token using the refresh token when needed.
 * Triggers when: access token is expired OR expires within 5 minutes.
 * No-op (silent failure) if no refresh token is available or the call fails.
 * A refresh token works once, so it is not spent while the account file cannot be saved:
 * the session is returned as it is, or, once expired, the save error is thrown.
 */
export async function trySilentRefresh(account: AccountEntry): Promise<AccountEntry> {
  if (!account.refreshToken) return account;
  for (let s; (s = renewed.get(account.refreshToken!)) && s.token !== account.token;) account = { ...account, ...s };
  const FIVE_MIN_MS = 5 * 60 * 1000;
  const needsRefresh = account.expiresAt < Date.now() || (account.expiresAt - Date.now() < FIVE_MIN_MS);
  if (!needsRefresh) return account;
  try {
    await assertSavable();
  } catch (err) {
    if (account.expiresAt < Date.now()) throw err;
    if (!unsavableSaid) console.error((err as Error).message);
    unsavableSaid = true;
    return account;
  }
  let ended: string | undefined;
  let refused = false;
  try {
    const url = `${account.serverUrl.replace(/\/$/, '')}/api/auth/refresh`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refreshToken: account.refreshToken }),
    });
    if (!res.ok) {
      refused = true;
      // A single sign-on session that is over (or an account suspended) will not come back by itself: say what to do (ROUT-626).
      const err = (await res.json().catch(() => ({}))) as { error?: string };
      if (err.error === 'sso_reauth_required') ended = `Single sign-on session for "${account.alias}" has expired. Run: routerly auth login --sso`;
      else if (err.error === 'account_suspended') ended = `Account "${account.alias}" is suspended: its identity provider groups no longer match any role.`;
    } else {
      const data = await res.json() as { token: string; refreshToken?: string };
      let expiresAt = Date.now() + 3600_000;
      try {
        const p = JSON.parse(Buffer.from(data.token.split('.')[0]!, 'base64url').toString()) as { exp?: number };
        if (p.exp) expiresAt = p.exp;
      } catch { /* keep default */ }
      const session = { token: data.token, expiresAt, ...(data.refreshToken ? { refreshToken: data.refreshToken } : {}) };
      // A failed save does not stop this command, which has the new token: it is said, not hidden.
      renewed.set(account.refreshToken!, session);
      await applyRefresh(account.refreshToken!, session).catch((err: Error) => console.error(err.message));
      return { ...account, ...session };
    }
  } catch { /* silent failure — proceed with existing token */ }
  if (refused) {
    // Another command may have used the same refresh token first: its session is the good one.
    const other = await newerSession(account);
    if (other) return other;
  }
  if (ended) { console.error(ended); process.exit(1); }
  return account;
}

/** Performs a request using the currently active account. */
export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  let account = await requireAccount();
  account = await trySilentRefresh(account);
  // If token is still expired after refresh attempt, fail with a clear message
  if (account.expiresAt < Date.now()) {
    console.error(`Session for "${account.alias}" has expired. Run: routerly auth login`);
    process.exit(1);
  }
  const res = await request<T>(account, method, path, body);
  if (method !== 'GET') noteChange(res);
  return res;
}

/** After a write that recorded a configuration change, says on stderr how to undo it (ROUT-1230). Stdout stays the command's own. */
export function noteChange(result: unknown): void {
  const id = (result as { changeId?: unknown } | null | undefined)?.changeId;
  if (typeof id === 'string' && id) console.error(`Change recorded: ${id} (undo: routerly audit revert ${id})`);
}

/** Performs a request using an explicit account (used during login). */
export async function apiWith<T>(
  account: AccountEntry,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  return request<T>(account, method, path, body);
}
