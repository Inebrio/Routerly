import chalk from 'chalk';
import { formatBudgetUsd, type PromotionGuardTrace } from '@routerly/shared';

export interface TraceLine {
  message: string;
  details?: unknown;
  /** Candidate router of an orchestrator call the entry belongs to. */
  router?: { id: string; name: string };
}

export type PromotionGuardEntry = PromotionGuardTrace & { router?: { id: string; name: string } };

/** The `router:promotion-guard` entries of a call: one, or one per candidate router under an orchestrator. */
export function promotionGuardEntries(trace: TraceLine[] | undefined): PromotionGuardEntry[] {
  return (trace ?? [])
    .filter((e) => e.message === 'router:promotion-guard')
    .map((e) => ({ ...(e.router ? { router: e.router } : {}), ...(e.details as PromotionGuardTrace) }));
}

const perMillion = (usd: number): string => `${formatBudgetUsd(usd)} / 1M tokens`;

export function promotionGuardLines(entries: PromotionGuardEntry[]): string[] {
  return entries.flatMap((e) => [
    ...(e.router ? [chalk.bold(`Router: ${e.router.name}`)] : []),
    `Requested model: ${e.requested}${e.matched.join() === e.requested ? '' : ` (on this router: ${e.matched.join(', ')})`}`,
    `Price ceiling (average of input and output): ${e.ceiling === null ? 'unknown, the requested model has no price: nothing was left out' : perMillion(e.ceiling)}`,
    ...(e.excluded.length > 0 ? ['Left out as costlier:', ...e.excluded.map((x) => `  ${x.model}  ${perMillion(x.price)}`)] : ['Left out as costlier: none']),
    ...(e.priceUnknown.length > 0 ? [`Kept, price unknown (not comparable): ${e.priceUnknown.join(', ')}`] : []),
  ]);
}
