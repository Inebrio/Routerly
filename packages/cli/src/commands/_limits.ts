import chalk from 'chalk';
import { formatBudgetUsd } from '@routerly/shared';
import type { Limit, LimitMetric, LimitPeriod, RollingUnit } from '@routerly/shared';

// The one `--limit` syntax of the CLI (spend groups, MCP gateway secrets) and how a limit is printed.

export const PERIODS: LimitPeriod[] = ['hourly', 'daily', 'weekly', 'monthly', 'yearly'];
const UNITS: RollingUnit[] = ['second', 'minute', 'hour', 'day', 'week', 'month'];

/** `<metric>:period:<period>:<value>` or `<metric>:rolling:<amount>:<unit>:<value>`. Exits on a bad spec. */
export function parseLimit(spec: string, previous: Limit[], metrics: readonly LimitMetric[]): Limit[] {
  const [metric, type, ...rest] = spec.split(':');
  const bad = (why: string): never => {
    console.error(chalk.red(`Invalid --limit "${spec}": ${why}. Expected <metric>:period:<period>:<value> or <metric>:rolling:<amount>:<unit>:<value>.`));
    return process.exit(1);
  };
  if (!metrics.includes(metric as LimitMetric)) bad(`metric must be one of ${metrics.join(', ')}`);
  const num = (v: string | undefined): number => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) && n > 0 ? n : bad('numbers must be greater than 0'); };
  if (type === 'period') {
    const [period, value] = rest;
    if (!PERIODS.includes(period as LimitPeriod)) bad(`period must be one of ${PERIODS.join(', ')}`);
    return [...previous, { metric: metric as LimitMetric, windowType: 'period', period: period as LimitPeriod, value: num(value) }];
  }
  if (type === 'rolling') {
    const [amount, unit, value] = rest;
    if (!UNITS.includes(unit as RollingUnit)) bad(`unit must be one of ${UNITS.join(', ')}`);
    return [...previous, { metric: metric as LimitMetric, windowType: 'rolling', rollingAmount: num(amount), rollingUnit: unit as RollingUnit, value: num(value) }];
  }
  return bad('window must be "period" or "rolling"');
}

/** Model limits only: where the model stops when the limit has a ceiling below its value. */
export function ceilingNote(l: Limit): string {
  return l.providerMaxPercent ? ` (stop at ${l.providerMaxPercent}% of ${l.providerWindow})` : '';
}

export function describeLimit(l: Limit): string {
  const v = l.metric === 'cost' ? formatBudgetUsd(Number(l.value)) :`${l.value} ${l.metric.replace('_', ' ')}`;
  return l.windowType === 'rolling' ? `${v} / rolling ${l.rollingAmount} ${l.rollingUnit}` : `${v} / ${l.period ?? l.windowType}`;
}
