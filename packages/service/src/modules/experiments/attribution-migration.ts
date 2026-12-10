import type { UsageRecord } from '@routerly/shared';
import { readConfig } from '../config/loader.js';
import { readUsageNdjson, rewriteUsageRecords } from '../config/usageNdjson.js';
import { backupConfigFile } from '../config/backup.js';

/** Registry id in `config/migrations.json`: the migration runs once per installation. */
export const EXPERIMENT_ATTRIBUTION_MIGRATION_ID = 'experiment-attribution-rout-1038';

export interface ExperimentAttributionResult {
  /** Records given their experiment and variant. */
  attributed: number;
  /** Records of an experiment token whose variant is not unique: left as they were, never guessed. */
  left: number;
  /** Backup of usage.ndjson, present only when a record was changed. */
  backup?: string;
}

/**
 * ROUT-1121. Usage records written before the attribution fix carry the experiment token
 * (`tokenId`) but no `experimentId`. The variant is recovered only when it is certain: the
 * experiment has exactly one variant on the router that served the record (the orchestrator,
 * when the record went through one). Anything else keeps the record as it was.
 */
export async function migrateExperimentAttribution(): Promise<ExperimentAttributionResult> {
  const experiments = await readConfig('experiments');
  const byToken = new Map<string, (typeof experiments)[number]>();
  for (const experiment of experiments) {
    for (const token of experiment.tokens ?? []) byToken.set(token.id, experiment);
  }
  if (byToken.size === 0) return { attributed: 0, left: 0 };

  const target = (r: UsageRecord): { experimentId: string; experimentVariantId: string } | undefined => {
    if (!r.tokenId || r.experimentId) return undefined;
    const experiment = byToken.get(r.tokenId);
    if (!experiment) return undefined;
    const routerId = r.orchestratorId ?? r.routerId;
    const matches = experiment.variants.filter((v) => v.routerId === routerId);
    return matches.length === 1 ? { experimentId: experiment.id, experimentVariantId: matches[0]!.id } : undefined;
  };

  let attributed = 0;
  let left = 0;
  for (const record of await readUsageNdjson()) {
    if (!record.tokenId || record.experimentId || !byToken.has(record.tokenId)) continue;
    if (target(record)) attributed++;
    else left++;
  }
  if (attributed === 0) return { attributed, left };

  const backup = await backupConfigFile('usage', EXPERIMENT_ATTRIBUTION_MIGRATION_ID);
  const changed = await rewriteUsageRecords(
    (r) => target(r) !== undefined,
    (r) => ({ ...r, ...target(r)! }),
  );
  return { attributed: changed, left, ...(backup ? { backup } : {}) };
}
