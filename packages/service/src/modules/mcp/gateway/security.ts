import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { GuardrailConfig, McpServerConfig } from '@routerly/shared'
import { checkGuardrails, type GuardrailRouterCtx } from '../../guardrails/guardrails.js'
import { getSecurityProfile } from '../../routing/profiles/store.js'

/**
 * Security profiles on MCP calls (ROUT-588). Reuses the existing policies, creates none:
 *  - applicable: `detectInjection` (arguments only, never on tool results: Carlo, 25/11) and
 *    `regex` rules by target (request = arguments, response = result text);
 *  - not applicable: `semantic`, `topic`, `moderation` (they need a judge/embedding model charged
 *    to a router and an MCP call has none), `inject` (there is no system prompt) and the PII
 *    policies (Carlo, 25/11: tool arguments and results pass in clear).
 * The outcome carries states, never text or arguments.
 */
export type SecurityState = 'none' | 'passed' | 'blocked'
export interface SecurityOutcome { profileId: string; request: SecurityState; response: SecurityState }

export const NOT_APPLICABLE_TYPES = ['semantic', 'topic', 'moderation'] as const

/** Profile id in force for a tool: the tool's own, else the server's. */
export function profileIdFor(server: McpServerConfig, tool: string): string | null {
  const own = server.tools[tool]?.securityProfileId
  return (own ?? server.securityProfileId) || null
}

const NOCTX = {} as GuardrailRouterCtx // regex and injection never read the router context

function strings(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') out.push(value)
  else if (Array.isArray(value)) value.forEach((v) => strings(v, out))
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => strings(v, out))
  return out
}

export type Guarded = { ok: true; state: SecurityState } | { ok: false; reason: string }

async function guard(direction: 'request' | 'response', guardrails: GuardrailConfig, texts: string[]): Promise<Guarded> {
  const config: GuardrailConfig = { ...guardrails, rules: guardrails.rules.filter((r) => r.type === 'regex' && (r.target === direction || r.target === 'both')) }
  const active = config.rules.length > 0 || (direction === 'request' && !!config.detectInjection)
  if (!active) return { ok: true, state: 'none' }
  const joined = texts.join('\n')
  if (joined) {
    const res = await checkGuardrails(direction, joined, config, NOCTX)
    if (res.block) return { ok: false, reason: res.blockMessage ?? `Blocked by a security rule (${res.triggered ?? 'rule'})` }
  }
  return { ok: true, state: 'passed' }
}

/** Profile missing (deleted while bound): the call is blocked, prudently. */
export const PROFILE_MISSING = 'Profilo di sicurezza non trovato: chiamata bloccata in via prudenziale.'

export async function loadProfile(id: string) {
  const profile = await getSecurityProfile(id)
  return profile ? { guardrails: profile.guardrails } : null
}

export type LoadedProfile = NonNullable<Awaited<ReturnType<typeof loadProfile>>>

export const guardArguments = (p: LoadedProfile, args: Record<string, unknown>) => guard('request', p.guardrails, strings(args))

/** Applies the response side to the text blocks of a tool result; the result is never changed. */
export const guardResult = (p: LoadedProfile, content: CallToolResult['content']) =>
  guard('response', p.guardrails, content.flatMap((b) => (b.type === 'text' ? [b.text] : [])))
