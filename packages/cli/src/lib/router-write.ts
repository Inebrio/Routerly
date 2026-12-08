import chalk from 'chalk';
import { api, ApiError } from '../api.js';

/** What a write needs from the router it read: where to send it, the name for the conflict message, the revision read. */
export interface ReadRouter { id: string; name: string; revision?: string | undefined }

/**
 * The only way the CLI writes a router it has read (ROUT-1124): sends the revision read with the body, so a change
 * made by someone else in between answers 409 instead of being overwritten. `sub` is the path under the router
 * (`/guardrails`, `/tokens/<id>`, ...); token and member writes pass the router with their own `revision`.
 * On a conflict nothing is retried: a second attempt would rebuild the body from the stale read.
 */
export async function routerWrite<T>(method: 'PUT' | 'PATCH', router: ReadRouter, sub: string, body: object): Promise<T> {
  const { revision } = router;
  try {
    return await api<T>(method, `/api/routers/${encodeURIComponent(router.id)}${sub}`, revision === undefined ? body : { ...body, revision });
  } catch (err) {
    const e = err as ApiError;
    if (e?.status === 409 && e.code === 'revision_conflict') {
      throw new ApiError(409, `Router "${router.name}" changed after it was read: nothing was saved. Run the command again.`, 'revision_conflict');
    }
    throw err;
  }
}

/** With --json the error is a parseable { error, code } object on stdout (like the success output); exit code 1 either way. */
export function fail(err: unknown, json?: boolean): never {
  const { message, code } = err as Error & { code?: string };
  if (json) console.log(JSON.stringify({ error: message, code: code ?? 'error' }, null, 2));
  else console.error(chalk.red(`Error: ${message}`));
  return process.exit(1);
}
