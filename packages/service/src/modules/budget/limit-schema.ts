import { z } from 'zod';
import { quotaWindowKind } from '@routerly/shared';

/** Validation of a usage limit (model, catalog, connection instance). */
export const limitSchema = z.object({
  metric: z.enum(['cost', 'calls', 'input_tokens', 'output_tokens', 'total_tokens', 'provider_units']),
  windowType: z.enum(['period', 'rolling', 'session', 'days']),
  period: z.enum(['hourly', 'daily', 'weekly', 'monthly', 'yearly']).optional(),
  rollingAmount: z.number().optional(),
  rollingUnit: z.enum(['second', 'minute', 'hour', 'day', 'week', 'month']).optional(),
  sessionHours: z.number().positive().max(24 * 31).optional(),
  periodDays: z.number().int().positive().max(366).optional(),
  anchorDate: z.string().refine(v => !isNaN(Date.parse(v)), 'anchorDate must be an ISO date').optional(),
  value: z.number().positive('value must be greater than 0'),
  unitsPerCall: z.number().positive('unitsPerCall must be greater than 0').optional(),
  scope: z.enum(['router', 'global']).optional(),
  providerWindow: z.string().regex(/^[a-z0-9_-]{1,40}$/, 'providerWindow must be a provider window key such as unified-5h').optional(),
  providerMaxPercent: z.number().min(1, 'providerMaxPercent must be between 1 and 100').max(100, 'providerMaxPercent must be between 1 and 100').optional(),
  reference: z.string().max(500).optional(),
}).superRefine((l, ctx) => {
  const need = (ok: boolean, path: string, msg: string) => { if (!ok) ctx.addIssue({ code: 'custom', path: [path], message: msg }); };
  if (l.providerWindow && quotaWindowKind(l.providerWindow) === 'balance') need(l.metric === 'cost', 'metric', 'a balance limit is a minimum amount in USD: metric must be "cost"');
  if (l.providerMaxPercent !== undefined) need(!!l.providerWindow && quotaWindowKind(l.providerWindow) !== 'balance', 'providerMaxPercent', 'providerMaxPercent requires a providerWindow other than "balance"');
  if (l.windowType === 'session') need(l.sessionHours !== undefined, 'sessionHours', 'sessionHours is required for a session limit');
  if (l.windowType === 'days') {
    need(l.periodDays !== undefined, 'periodDays', 'periodDays is required for a days limit');
    need(l.anchorDate !== undefined, 'anchorDate', 'anchorDate is required for a days limit');
  }
  if (l.windowType === 'period') need(l.period !== undefined, 'period', 'period is required for a period limit');
  if (l.windowType === 'rolling') need(l.rollingAmount !== undefined && l.rollingUnit !== undefined, 'rollingAmount', 'rollingAmount and rollingUnit are required for a rolling limit');
});

/**
 * Limits of an MCP server or gateway secret: `calls` only, calendar period or rolling window.
 * Session and day-count windows are refused: the CLI and the dashboard editor cannot express them.
 */
export const mcpCallsLimits = z.array(limitSchema.superRefine((l, ctx) => {
  const bad = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message });
  if (l.providerMaxPercent !== undefined) bad('providerMaxPercent', 'providerMaxPercent does not apply to MCP limits');
  if (l.metric !== 'calls') bad('metric', 'only the "calls" metric applies to MCP limits');
  if (l.windowType !== 'period' && l.windowType !== 'rolling') bad('windowType', 'windowType must be "period" or "rolling"');
  if (l.windowType === 'rolling' && l.rollingAmount !== undefined && !(Number.isInteger(l.rollingAmount) && l.rollingAmount > 0)) bad('rollingAmount', 'rollingAmount must be a positive integer');
}));

/** Validates a limits array; returns a clear message for the first problem, null when valid. */
export function validateLimits(limits: unknown): string | null {
  const r = z.array(limitSchema).safeParse(limits);
  if (r.success) return null;
  const i = r.error.issues[0]!;
  return `limits${i.path.map(p => `[${String(p)}]`).join('')}: ${i.message}`;
}
