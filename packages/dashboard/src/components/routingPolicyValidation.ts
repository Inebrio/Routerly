import { quotaThrottleConfigIssues, QUOTA_THROTTLE_RANGES, type QuotaThrottleIssue, inertiaPolicyIssues, INERTIA_RANGES, type InertiaIssue, windowPacingConfigIssues, LLM_ROUTING_TIMEOUT_MIN_MS, LLM_ROUTING_TIMEOUT_MAX_MS, WINDOW_PACING_RANGES, type ContextPolicyConfig, type WindowPacingIssue } from '@routerly/shared';
import type { TFunction } from 'i18next';
import type { ApiError, RoutingPolicy } from '../api';

/** i18n key of the first invalid context-policy field (mirrors the server rules), or undefined. */
export function contextPolicyError(config: ContextPolicyConfig | undefined): string | undefined {
  const { feasibilityRatio: r, compactScore: c } = config ?? {};
  if (r !== undefined && !(Number.isFinite(r) && r > 1)) return 'common.routingPolicies.context.ratioInvalid';
  if (c !== undefined && !(Number.isFinite(c) && c >= 0 && c <= 1)) return 'common.routingPolicies.context.scoreInvalid';
  return undefined;
}

/** i18n key of the problem with the AI routing time budget (same bounds as the service), or undefined. */
export function llmTimeoutError(config: { timeoutMs?: unknown } | undefined): string | undefined {
  const v = config?.timeoutMs;
  if (v === undefined) return undefined;
  return Number.isInteger(v) && (v as number) >= LLM_ROUTING_TIMEOUT_MIN_MS && (v as number) <= LLM_ROUTING_TIMEOUT_MAX_MS ? undefined : 'common.routingPolicies.llmTimeoutRange';
}

/** First invalid policy config across the list; used by pages to block Save. */
export function policiesConfigError(policies: readonly RoutingPolicy[]): string | undefined {
  for (const p of policies) {
    if (p.type === 'window-pacing' && p.enabled && windowPacingConfigIssues(p.config).length > 0) return `${WP}.errors.invalid`;
    if (p.type === 'quota-throttle' && p.enabled && quotaThrottleConfigIssues(p.config).length > 0) return `${QT}.errors.invalid`;
    if (p.type === 'inertia' && p.enabled) {
      const issues = inertiaPolicyIssues(p);
      if (issues.length > 0) return issues.some(i => i.code === 'required') ? `${IN}.errors.modeRequired` : `${IN}.errors.invalid`;
    }
    if (p.type === 'llm' && p.enabled) {
      const e = llmTimeoutError(p.config);
      if (e) return e;
    }
    if (p.type === 'context' && p.enabled) {
      const e = contextPolicyError(p.config as ContextPolicyConfig | undefined);
      if (e) return e;
    }
  }
  return undefined;
}

const WP = 'common.routingPolicies.windowPacing';

/** A window-pacing problem ready to show: i18n key and the values it interpolates (same rules as the API and the CLI, from shared). */
export interface WindowPacingProblem { path: string; key: string; params: { field: string; min?: number; max?: number; key?: string } }

const CODE_KEY: Record<WindowPacingIssue['code'], string> = {
  out_of_range: 'outOfRange', not_a_number: 'notANumber', unknown_key: 'unknownKey', invalid_kind: 'invalidKind',
  duplicate_kind: 'duplicateKind', empty_kinds: 'emptyKinds', not_an_object: 'notAnObject',
};

export function windowPacingProblems(config: unknown): WindowPacingProblem[] {
  return windowPacingConfigIssues(config).map(i => {
    const field = i.path.replace(/\[\d+\]$/, '');
    const range = (WINDOW_PACING_RANGES as Record<string, { min: number; max: number }>)[field];
    return { path: field, key: `${WP}.errors.${CODE_KEY[i.code]}`, params: { field, key: field, ...(range ?? {}) } };
  });
}

const QT = 'common.routingPolicies.quotaThrottle';

const QT_CODE_KEY: Record<QuotaThrottleIssue['code'], string> = {
  out_of_range: 'outOfRange', not_a_number: 'notANumber', not_an_integer: 'notAnInteger', not_a_boolean: 'notABoolean',
  soft_not_below_hard: 'softNotBelowHard', invalid_timezone: 'invalidTimezone', unknown_key: 'unknownKey', invalid_kind: 'invalidKind',
  duplicate_kind: 'duplicateKind', empty_kinds: 'emptyKinds', not_an_object: 'notAnObject',
};

/** A quota-throttle problem ready to show, from the shared validator (same rules as the API, the CLI and MCP). */
export function quotaThrottleProblems(config: unknown): WindowPacingProblem[] {
  return quotaThrottleConfigIssues(config).map(i => {
    const field = i.path.replace(/\[\d+\]$/, '');
    const range = (QUOTA_THROTTLE_RANGES as Record<string, { min: number; max: number }>)[field];
    return { path: field, key: `${QT}.errors.${QT_CODE_KEY[i.code]}`, params: { field, key: field, ...(range ?? {}) } };
  });
}

const IN = 'common.routingPolicies.inertia';

// The generic messages (range, number, unknown key, object) are the window-pacing ones: same words, one translation.
const INERTIA_CODE_KEY: Record<InertiaIssue['code'], string> = {
  out_of_range: `${WP}.errors.outOfRange`, not_a_number: `${WP}.errors.notANumber`, unknown_key: `${WP}.errors.unknownKey`, not_an_object: `${WP}.errors.notAnObject`,
  not_an_integer: `${IN}.errors.notAnInteger`, invalid_value: `${IN}.errors.invalidMode`, required: `${IN}.errors.modeRequired`,
};

/** An inertia problem ready to show, from the shared validator (same rules as the API and the CLI). */
export function inertiaProblems(policy: { enabled?: boolean; config?: unknown }): WindowPacingProblem[] {
  return inertiaPolicyIssues(policy).map(inertiaProblem);
}

function inertiaProblem(i: InertiaIssue): WindowPacingProblem {
  const range = (INERTIA_RANGES as Record<string, { min: number; max: number }>)[i.path];
  return { path: i.path, key: INERTIA_CODE_KEY[i.code], params: { field: i.path, key: i.path, ...(range ?? {}) } };
}

const DEC = 'common.routingPolicies.decision.errors';

/** A missing piece of an enabled `decision` policy: where it is, and the i18n key and values to show it. */
export interface DecisionProblem { field: 'mode' | 'model' | 'intents' | 'examples' | 'models' | 'other'; intent?: string; key: string; params: { intent?: string; field?: string } }

const decisionProblem = (field: DecisionProblem['field'], params: DecisionProblem['params'] = {}): DecisionProblem =>
  ({ field, key: `${DEC}.${field}`, params, ...(params.intent !== undefined && { intent: params.intent }) });

/**
 * What the service will ask for on an enabled `decision` policy (`decisionPolicyFields`). Shown next to the fields,
 * never blocking: the service accepts a stored incomplete record that is saved unchanged.
 */
export function decisionPolicyProblems(config: unknown): DecisionProblem[] {
  const c = (config ?? {}) as { mode?: string; model?: string; intents?: Record<string, { examples?: string[]; candidate_models?: string[] }> };
  const out: DecisionProblem[] = [];
  if (!c.model) out.push(decisionProblem('model'));
  if (!c.mode) out.push(decisionProblem('mode'));
  if (c.mode !== 'intents') return out;
  const intents = Object.entries(c.intents ?? {});
  if (intents.length === 0) out.push(decisionProblem('intents'));
  for (const [intent, def] of intents) {
    if (!def.examples?.length) out.push(decisionProblem('examples', { intent }));
    if (!def.candidate_models?.length) out.push(decisionProblem('models', { intent }));
  }
  return out;
}

/**
 * The service's 400 on a `decision` or `inertia` policy said in the user's language, field and reason; undefined for
 * other errors. The index in the path picks the entry the page sent, so each error speaks of its own policy.
 */
export function policyErrorText(t: TFunction, err: unknown, policies: readonly { type: string; enabled?: boolean; config?: unknown }[]): string | undefined {
  const lines = ((err as ApiError | undefined)?.fields ?? []).flatMap(({ path }) => {
    const m = /^policies\[(\d+)\]\.config\.(.+)$/.exec(path ?? '');
    if (!m) return [];
    const entry = policies[Number(m[1])];
    const rest = m[2]!;
    if (entry?.type === 'inertia') {
      // Same shared rule as the service: the local issue on that field gives the precise reason.
      const issue = inertiaPolicyIssues(entry).find(i => i.path === rest);
      if (!issue) return [];
      const p = inertiaProblem(issue);
      return [`${t('common.routingPolicies.labels.inertia')}: ${t(p.key, p.params)}`];
    }
    if (entry?.type !== 'decision') return [];
    const intent = /^intents\.(.+)\.(examples|candidate_models)(\[\d+\])?$/.exec(rest);
    const p = intent
      ? decisionProblem(intent[2] === 'examples' ? 'examples' : 'models', { intent: intent[1]! })
      : rest === 'mode' || rest === 'model' || rest === 'intents' ? decisionProblem(rest) : decisionProblem('other', { field: rest });
    return [t(p.key, p.params)];
  });
  return lines.length ? [...new Set(lines)].join(' ') : undefined;
}
