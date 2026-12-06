import chalk from 'chalk';
import type { RouterConfig } from '@routerly/shared';

/** Router switches that gate a feature: the saved config acts only while the switch is on (ROUT-923, ROUT-924). */
const FEATURE_SWITCHES = {
  security: { field: 'securityEnabled', flag: '--security', label: 'security is off' },
  optimizers: { field: 'optimizersEnabled', flag: '--optimizers', label: 'optimizers are off' },
} as const;

export type FeatureSwitch = keyof typeof FEATURE_SWITCHES;

/**
 * Warns on stderr when a change is saved on a router whose switch is off: the change acts only after the switch is on.
 * stderr keeps `--json` stdout valid. Exit code is unchanged.
 */
export function warnIfFeatureOff(router: Pick<RouterConfig, 'name'> & Partial<Record<'securityEnabled' | 'optimizersEnabled', boolean>>, feature: FeatureSwitch): void {
  const { field, flag, label } = FEATURE_SWITCHES[feature];
  if (router[field] === true) return;
  console.error(chalk.yellow(`${label} on "${router.name}": saved, but it acts only after: routerly router edit "${router.name}" ${flag}`));
}
