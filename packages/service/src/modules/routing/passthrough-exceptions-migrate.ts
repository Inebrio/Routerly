import { readConfig, updateConfig } from '../config/loader.js';
import { backupConfigFile } from '../config/backup.js';
import { normalizeExceptionIds, newExceptionId } from './validate-passthrough.js';

/**
 * Gives an id to every passthrough exception rule that has none (rules saved before
 * rules had identity). Idempotent: once every rule has a unique id nothing is read
 * for write, backed up or rewritten. Order of rules is preserved. Returns the number
 * of rules that received an id.
 */
export async function migrateExceptionIds(): Promise<number> {
  const needs = (rs: { id?: string }[] | undefined) =>
    !!rs && (rs.some((r) => !r.id) || new Set(rs.map((r) => r.id)).size !== rs.length);
  if (!(await readConfig('routers')).some((r) => needs(r.exceptions))) return 0;

  await backupConfigFile('routers', 'pre-exception-ids');
  let assigned = 0;
  await updateConfig('routers', (routers) => {
    if (!routers.some((r) => needs(r.exceptions))) return routers;
    return routers.map((r) => {
      if (!needs(r.exceptions)) return r;
      const before = new Set((r.exceptions ?? []).map((e) => e.id).filter(Boolean));
      const exceptions = normalizeExceptionIds(r.exceptions ?? [], newExceptionId);
      assigned += exceptions.filter((e) => !before.has(e.id)).length;
      return { ...r, exceptions };
    });
  });
  return assigned;
}
