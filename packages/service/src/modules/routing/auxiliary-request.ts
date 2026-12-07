/**
 * The one recogniser of accessory requests (ROUT-1110): housekeeping a coding client sends next to the
 * user's work. A request is accessory only when the client says so or its system prompt opens with a
 * known signature. Never one with tools, never on the user's text, and no size heuristic: the second
 * stage of a real classifier asks for thousands of output tokens.
 */
import type { AuxiliaryKind, AuxiliaryRequestsConfig, RouterConfig, TraceEntry } from '@routerly/shared';
import type { ProxyContext } from '../reverse-proxy/context.js';
import type { Processor } from '../../core/index.js';
import { setTraceAuxiliary } from '../trace/store.js';

/** Claude Code sends this with `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1`. When present it decides. */
export const REQUEST_CLASS_HEADER = 'x-claude-code-request-class';

const SIGNATURES: [AuxiliaryKind, string][] = [
  ['classifier', 'You are a security monitor for autonomous AI coding agents.'],
  ['title', 'You are naming a coding session so the user can pick it out of a long list of sessions.'],
  ['summary', 'Write a short summary label describing what these tool calls accomplished.'],
];

export interface AuxiliaryRecognition {
  kind: AuxiliaryKind;
  /** What recognised it: the client's header, or the signature of its system prompt. */
  via: 'header' | 'signature';
}

type Msg = { role?: unknown; content?: unknown };
type Body = { tools?: unknown; functions?: unknown; system?: unknown; instructions?: unknown; messages?: unknown; input?: unknown };

/** The text blocks of a content value: a string, or blocks carrying `text`. */
function blocks(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap(b => (typeof (b as { text?: unknown } | null)?.text === 'string' ? [(b as { text: string }).text] : []));
}

/** System prompt blocks on every wire format: Anthropic `system`, Responses `instructions`, system and developer messages. */
function systemBlocks(body: Body): string[] {
  const messages = [body.messages, body.input].flatMap(list => (Array.isArray(list) ? (list as (Msg | null)[]) : []));
  return [
    ...blocks(body.system),
    ...blocks(body.instructions),
    ...messages.flatMap(m => (m?.role === 'system' || m?.role === 'developer' ? blocks(m.content) : [])),
  ];
}

const nonEmpty = (v: unknown): boolean => Array.isArray(v) && v.length > 0;

/** `body` is the request as the client sent it. Undefined = work. */
export function recognizeAuxiliary(headers: Record<string, unknown>, body: unknown): AuxiliaryRecognition | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const b = body as Body;
  if (nonEmpty(b.tools) || nonEmpty(b.functions)) return undefined;
  const raw = headers[REQUEST_CLASS_HEADER];
  const declared = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  // Any declared class other than `auxiliary` (main, subagent, workflow, compaction, a future one) is work.
  if (declared && declared !== 'auxiliary') return undefined;
  const system = systemBlocks(b).map(t => t.trimStart());
  const kind = SIGNATURES.find(([, signature]) => system.some(t => t.startsWith(signature)))?.[0];
  if (declared) return { kind: kind ?? 'other', via: 'header' };
  return kind ? { kind, via: 'signature' } : undefined;
}

/**
 * The router's rule for accessory requests (ROUT-1221), when it applies to a request of this kind: the request
 * is accessory, the router is of kind `router` (an orchestrator applies the rule of the candidate that routes,
 * a passthrough never offers it) and the rule is switched on. The one place that decides it; every processor
 * that stands aside for such a request asks here.
 */
export function auxiliaryRuleOf(router: Pick<RouterConfig, 'kind' | 'auxiliaryRequests'>, kind: AuxiliaryKind | undefined): AuxiliaryRequestsConfig | undefined {
  if (!kind || (router.kind ?? 'router') !== 'router') return undefined;
  return router.auxiliaryRequests?.enabled === true ? router.auxiliaryRequests : undefined;
}

/** The rule as the context sees it: its current router (the candidate's, under an orchestrator) and the kind marked at ingress. */
export const auxiliaryRuleApplies = (ctx: Pick<ProxyContext, 'router' | 'auxiliary'>): boolean => auxiliaryRuleOf(ctx.router, ctx.auxiliary) !== undefined;

export function auxiliaryTraceEntry(found: AuxiliaryRecognition): TraceEntry {
  return { panel: 'router-request', message: 'request:auxiliary', details: { kind: found.kind, via: found.via } };
}

/**
 * Marks an accessory request as soon as it is taken in: on the context, and on its trace, where every
 * usage record of the request reads it from.
 */
export const auxiliaryIngress: Processor<ProxyContext> = {
  id: 'routing.auxiliary',
  phase: 'ingress',
  weight: -90, // right after trace.ingress (-100): the trace exists, nothing has been accounted yet.
  run(ctx) {
    const found = recognizeAuxiliary(ctx.req?.headers ?? {}, ctx.original);
    if (!found) return;
    ctx.auxiliary = found.kind;
    setTraceAuxiliary(ctx.traceId, found.kind);
    ctx.emit?.(auxiliaryTraceEntry(found));
  },
};
