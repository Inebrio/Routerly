import chalk from 'chalk';
import type { RoutingPurpose, UsageQuotaReading } from '@routerly/shared';

/** The facts a usage record and its `request:received` trace entry carry (ROUT-1102). Every field is optional: absent = not recorded. */
export interface CallFactsRecord {
  billing?: 'subscription';
  quota?: UsageQuotaReading[];
  purpose?: RoutingPurpose;
  stopReason?: string;
  toolCalls?: number;
  trace?: { message: string; details?: unknown }[];
}

/** Details of the `request:received` entry: what the client asked for, as the trace stored it. */
export interface RequestReceived {
  shape?: string;
  model?: string;
  messageCount?: number;
  toolCount?: number;
  stream?: boolean;
  estimatedInputTokens?: number;
  effort?: string;
  maxOutputTokens?: number;
  verbosity?: string;
  thinking?: string;
}

/** The request as the client sent it, read from the trace entry (no text: the entry holds counts and settings only). */
export function requestFromTrace(rec: CallFactsRecord): RequestReceived | undefined {
  const entry = (rec.trace ?? []).find(e => e.message === 'request:received');
  return entry?.details && typeof entry.details === 'object' ? entry.details as RequestReceived : undefined;
}

/** Text lines for `report call`: what was asked, how it ended, whether it was a subscription and its quota. */
export function callFactsLines(rec: CallFactsRecord): string[] {
  const lines: string[] = [];
  const req = requestFromTrace(rec);
  lines.push(chalk.bold('Request'));
  if (!req) lines.push(chalk.gray('  not recorded (written before ROUT-1102, or trace not available)'));
  else {
    lines.push(`  client model: ${req.model ?? chalk.gray('-')}  (${req.shape ?? 'chat'}, ${req.stream ? 'stream' : 'no stream'})`);
    lines.push(`  messages: ${req.messageCount ?? 0}   tools: ${req.toolCount ?? 0}   estimated input tokens: ${req.estimatedInputTokens ?? 0}`);
    if (req.effort !== undefined) lines.push(`  effort asked: ${req.effort}`);
    if (req.maxOutputTokens !== undefined) lines.push(`  max output tokens asked: ${req.maxOutputTokens}`);
    if (req.verbosity !== undefined) lines.push(`  verbosity asked: ${req.verbosity}`);
    if (req.thinking !== undefined) lines.push(`  thinking asked: ${req.thinking}`);
  }
  lines.push(chalk.bold('Answer'));
  lines.push(`  stop reason: ${rec.stopReason ?? chalk.gray('not reported by the provider')}`);
  lines.push(`  tool calls: ${rec.toolCalls ?? chalk.gray('not reported')}`);
  if (rec.purpose) lines.push(chalk.bold('Routing call') + `  purpose: ${rec.purpose}`);
  lines.push(chalk.bold('Billing'));
  if (rec.billing !== 'subscription') lines.push(`  ${chalk.gray('pay per use (or not recorded)')}`);
  else {
    lines.push('  subscription');
    if (!rec.quota || rec.quota.length === 0) lines.push(chalk.gray('  the provider sent no quota header on this call'));
    for (const q of rec.quota ?? []) {
      lines.push(`  ${q.window}: ${q.used} of ${q.limit} ${q.unit}, resets ${q.resetsAt}`);
    }
  }
  return lines;
}
