// Text of the final 429 when every model of a router is over a usage limit (ROUT-1361).
import { formatBudgetUsd } from '@routerly/shared'
import type { LimitSnapshot } from '../budget/budget.js'

// The message starts with `all_models_limits_exceeded`: routing/index.ts matches it by prefix.
export class LimitsExceededError extends Error {
  constructor(suffix: string, readonly violations: LimitSnapshot[]) {
    super(`all_models_limits_exceeded${suffix}`)
  }
}

/** Which level a violated limit belongs to and when it resets, as written on trace entries. */
export function limitNames(s: LimitSnapshot): Partial<Pick<LimitSnapshot, 'level' | 'user' | 'model' | 'group' | 'resetsAt'>> {
  const { level, user, model, group, resetsAt } = s
  return Object.fromEntries(Object.entries({ level, user, model, group, resetsAt }).filter(([, v]) => v !== undefined))
}

const UNIT: Record<Exclude<LimitSnapshot['metric'], 'cost'>, string> = {
  calls: 'request', input_tokens: 'input token', output_tokens: 'output token', total_tokens: 'token', provider_units: 'provider unit',
}

// A user limit on one model ranks just after the user's own: naming it first would read as "only that model is blocked".
const rank = (v: LimitSnapshot) => v.level === 'user' ? (v.model ? 0.5 : 0) : v.level === 'model' || !v.group ? 1 : 2
// A limit with nothing to reset (a balance floor, an idle session) outlasts any dated one.
const resetTime = (v: LimitSnapshot) => v.resetsAt ? Date.parse(v.resetsAt) : Number.MAX_SAFE_INTEGER

function subject(v: LimitSnapshot): string {
  const scope = v.level && v.group ? ` in group ${v.group}` : ''
  if (v.level === 'user') return `user ${v.user}${v.model ? ` on model ${v.model}` : ''}${scope}`
  if (!v.level && v.group) return `group ${v.group}`
  return `model ${v.model}${scope}`
}

/**
 * Names one violated limit, the one that resets last (retrying before that is useless); on a tie user, model, group.
 * Only the configured limit is written, never the consumption: a shared level holds other users' spend.
 */
export function describeLimitBlock(violations: LimitSnapshot[], withinPrice: string): string {
  const v = [...violations].sort((a, b) => resetTime(b) - resetTime(a) || rank(a) - rank(b))[0]
  if (!v) return `Usage limit exceeded for every model of this router${withinPrice}.`
  const limit = v.metric === 'cost' ? formatBudgetUsd(v.value) : `${v.value} ${UNIT[v.metric]}${v.value === 1 ? '' : 's'}`
  const resets = v.resetsAt ? ` Resets at ${v.resetsAt}.` : ''
  const scope = withinPrice ? ` This applies to every model of this router${withinPrice}.` : ''
  return `Usage limit exceeded for ${subject(v)}: ${v.window} limit of ${limit} reached.${resets}${scope}`
}
