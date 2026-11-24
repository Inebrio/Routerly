import type { Command } from 'commander';
import type { RankingDecisionConfig } from '@routerly/shared';

export interface RankingDecisionOpts { rankingModel?: string; rankingFallbackModels?: string; rankingTimeoutMs?: string }

/** The three options of the 'decision-model' ranking algorithm, shared by `router routing update` and `profiles create|update`. */
export function addRankingDecisionOptions<C extends Command>(cmd: C): C {
  return cmd
    .option('--ranking-model <id>', "Decision model that ranks the candidates with --ranking-algorithm decision-model")
    .option('--ranking-fallback-models <ids>', 'Comma-separated reserve decision models, tried in order when the main one fails or is too slow')
    .option('--ranking-timeout-ms <ms>', 'Time budget of the whole ranking decision (default 8000)') as C;
}

/** Body field `rankingDecision`, or undefined when none of the options is given. Reserves/timeout alone keep the stored model. */
export function rankingDecisionBody(opts: RankingDecisionOpts, current?: RankingDecisionConfig): RankingDecisionConfig | undefined {
  if (opts.rankingModel === undefined && opts.rankingFallbackModels === undefined && opts.rankingTimeoutMs === undefined) return undefined;
  const model = opts.rankingModel ?? current?.model;
  if (!model) throw new Error('--ranking-fallback-models and --ranking-timeout-ms need a decision model: add --ranking-model <id>');
  const fallbackModelIds = opts.rankingFallbackModels !== undefined
    ? opts.rankingFallbackModels.split(',').map(s => s.trim()).filter(Boolean)
    : current?.fallbackModelIds;
  const timeoutMs = opts.rankingTimeoutMs !== undefined ? Number(opts.rankingTimeoutMs) : current?.timeoutMs;
  if (timeoutMs !== undefined && !Number.isInteger(timeoutMs)) throw new Error('--ranking-timeout-ms must be an integer number of milliseconds');
  return { model, ...(fallbackModelIds?.length ? { fallbackModelIds } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
}
