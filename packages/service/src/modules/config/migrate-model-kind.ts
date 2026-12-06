import { classifyById } from '@routerly/shared';
import type { ModelUsage } from '@routerly/shared';
import { readConfig, writeConfig } from './loader.js';
import { backupConfigFile } from './backup.js';
import { logAudit } from '../audit/logger.js';
import { findModelUsages } from '../api/instance-delete.js';

export const MODEL_KIND_MIGRATION_ID = 'model-kind-embedding-rout-1106';

/**
 * ROUT-1106: a saved model whose id reads as embedding and that declares no `embedding` flag is stored as
 * embedding, like a new one. A declared flag (also `false`) is kept, nothing else is switched on, never decision (L12).
 * Backs up instances.json first and records the changed models and what uses them in the audit (`config:migrate`).
 * Run through `runOnce`. Returns the changed model ids and their usages.
 */
export async function migrateModelKind(): Promise<{ changed: string[]; usages: ModelUsage[] }> {
  const instances = await readConfig('instances');
  const changed: string[] = [];
  const migrated = instances.map((i) => {
    const caps = classifyById(i.capabilities, i.upstreamModelId || i.id);
    if (!caps || caps === i.capabilities) return i;
    changed.push(i.id);
    return { ...i, capabilities: caps };
  });
  if (!changed.length) return { changed, usages: [] };
  await backupConfigFile('instances', 'pre-model-kind');
  await writeConfig('instances', migrated);
  const usages = await findModelUsages(changed);
  void logAudit({
    userId: 'system', email: 'system', endpoint: 'startup migration', action: 'config:migrate', result: 'success',
    details: { migration: MODEL_KIND_MIGRATION_ID, embedding: changed, usages },
  });
  return { changed, usages };
}
