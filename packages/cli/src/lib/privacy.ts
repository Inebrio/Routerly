import { readFileSync } from 'node:fs';
import chalk from 'chalk';
import Table from 'cli-table3';
import { PRIVACY_CLAIM_DEFAULT_VALIDITY_DAYS } from '@routerly/shared';
import type { PrivacyClaim, PrivacyClaimView, PrivacyMetadata, PrivacyProperty, PrivacyRequirements, RouterPrivacyDiagnostics } from '@routerly/shared';

const PROPERTIES: readonly PrivacyProperty[] = ['retention', 'training', 'region'];

/**
 * Reads a `--privacy` / `--privacy-requirements` argument: inline JSON, or
 * `@path` to read it from a file. Shape validation is the service's job
 * (400 with details); this only guarantees valid JSON.
 */
export function readPrivacyArg(raw: string, what = 'privacy'): unknown {
  let text = raw;
  if (raw.startsWith('@')) {
    try {
      text = readFileSync(raw.slice(1), 'utf8');
    } catch (err) {
      throw new Error(`Cannot read ${what} file: ${(err as Error).message}`);
    }
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid ${what} JSON: ${(err as Error).message}`);
  }
}

/** Expiry instant of a claim: explicit `expiresAt`, else `verifiedAt` + default validity. */
function expiryOf(claim: PrivacyClaim<string>): string {
  if (claim.expiresAt) return claim.expiresAt;
  const t = Date.parse(claim.verifiedAt);
  return Number.isNaN(t) ? '?' : new Date(t + PRIVACY_CLAIM_DEFAULT_VALIDITY_DAYS * 86_400_000).toISOString().slice(0, 10);
}

function isExpired(claim: PrivacyClaim<string>): boolean {
  const t = Date.parse(expiryOf(claim));
  return !Number.isNaN(t) && t <= Date.now();
}

function claimLine(claim: PrivacyClaim<string> & Partial<Pick<PrivacyClaimView, 'origin' | 'expired'>>): string {
  const expired = claim.expired ?? isExpired(claim);
  const parts = [
    chalk.bold(claim.value),
    `source=${claim.source}`,
    `verified=${claim.verifiedAt}`,
    `expires=${expiryOf(claim)}${claim.expiresAt ? '' : chalk.gray(' (default)')}`,
  ];
  if (claim.origin) parts.push(`from ${claim.origin}`);
  if (claim.reference) parts.push(`ref=${claim.reference}`);
  return parts.join('  ') + (expired ? '  ' + chalk.red('EXPIRED') : '');
}

/** Human-readable block shared by `connections show`, `model show` and `router privacy show`. */
export function printPrivacy(meta: PrivacyMetadata | Record<string, PrivacyClaimView | undefined> | undefined, indent = '  '): void {
  const claims = meta as Record<string, PrivacyClaim<string> | undefined> | undefined;
  if (!claims || !PROPERTIES.some(p => claims[p])) {
    console.log(`${indent}${chalk.gray('(not declared)')}`);
    return;
  }
  for (const p of PROPERTIES) {
    const claim = claims[p];
    console.log(`${indent}${chalk.gray(`${p}:`.padEnd(11))} ${claim ? claimLine(claim) : chalk.gray('unknown')}`);
  }
}

/** Compact summary of a requirements set; empty/undefined means inactive. */
export function formatRequirements(req: PrivacyRequirements | null | undefined): string {
  const parts: string[] = [];
  if (req?.zeroRetention) parts.push('zero-retention');
  if (req?.noTraining) parts.push('no-training-use');
  if (req?.regions?.length) parts.push(`regions=${req.regions.join(',')}`);
  if (req?.verifiedOnly) parts.push('verified-only');
  return parts.length ? parts.join(', ') : chalk.gray('(none)');
}

/** Block used by `profiles show`. */
export function printPrivacyRequirements(req: PrivacyRequirements | undefined, indent = '  '): void {
  console.log(`${indent}${formatRequirements(req)}`);
}

/** Human-readable output of `router privacy show`. */
export function printPrivacyDiagnostics(name: string, d: RouterPrivacyDiagnostics): void {
  const r = d.requirements;
  console.log(chalk.bold(`\nPrivacy requirements — ${name}`));
  console.log(chalk.gray('  Router:     ') + formatRequirements(r.router));
  if (r.profile) console.log(chalk.gray('  Profile:    ') + `${r.profile.label} (${r.profile.id}): ${formatRequirements(r.profile.value)}`);
  console.log(chalk.gray('  Effective:  ') + formatRequirements(r.effective) + (r.active ? '' : chalk.gray('  [inactive: every destination is eligible]')));
  if (d.passthrough) console.log(chalk.red(`  Passthrough: raw-forward refused (${d.passthrough.reason})`));
  const sm = d.summary;
  if (r.active && sm && sm.candidates > 0) {
    if (sm.blocking) console.log(chalk.red.bold('  No destination is eligible: the router refuses every request (503). Declare the missing claims (routerly model set <id> --privacy ...) or relax the requirements.'));
    else console.log(chalk.gray(`  Eligible: ${sm.eligibleCandidates} of ${sm.candidates} destinations receive requests.`) + (sm.otherExcluded ? chalk.gray(` ${sm.otherExcluded} excluded with another role lose only that function.`) : ''));
  }
  if (d.destinations.length === 0) {
    console.log(chalk.gray('\n  (no destinations)\n'));
    return;
  }
  const table = new Table({ head: ['Destination', 'Role', 'Eligible', 'Reasons', 'Claims'].map(h => chalk.cyan(h)) });
  for (const dest of d.destinations) {
    const claims = PROPERTIES.flatMap(p => {
      const c = dest.claims[p];
      return c ? [`${p}=${c.value} (${c.source}${c.expired ? ', EXPIRED' : ''}, ${c.origin})`] : [];
    });
    table.push([
      dest.routerId ? `${dest.routerId}/${dest.modelId}` : dest.modelId,
      dest.role,
      dest.eligible ? chalk.green('yes') : chalk.red('no'),
      dest.reasons.join(', ') || chalk.gray('-'),
      claims.join('\n') || chalk.gray('unknown'),
    ]);
  }
  console.log('\n' + table.toString() + '\n');
}
