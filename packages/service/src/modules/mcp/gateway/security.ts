import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import type { GuardrailConfig, McpServerConfig, PiiPolicy } from '@routerly/shared'
import { checkGuardrails, type GuardrailRouterCtx } from '../../guardrails/guardrails.js'
import { mergePolicies, scrubText } from '../../pii/piiScrubber.js'
import { getSecurityProfile } from '../../routing/profiles/store.js'

/**
 * Security profiles on MCP calls (ROUT-588). Reuses the existing policies, creates none:
 *  - applicable: `detectInjection` (arguments), `regex` rules by target, PII `redact`
 *    (PII `reversible` is treated as `redact`: a tool must never act on a placeholder);
 *  - not applicable: `semantic`, `topic`, `moderation` (they need a judge/embedding model charged
 *    to a router and an MCP call has none) and `inject` (there is no system prompt).
 * The outcome carries counts and labels, never text or arguments.
 */
export type SecurityState = 'none' | 'passed' | 'redacted' | 'blocked'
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

function mapStrings<T>(value: T, fn: (s: string) => string): T {
  if (typeof value === 'string') return fn(value) as T
  if (Array.isArray(value)) return value.map((v) => mapStrings(v, fn)) as T
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, fn)])) as T
  return value
}

function redactPolicies(policies: PiiPolicy[]): PiiPolicy[] {
  return policies.map((p) => ({ ...p, mode: 'redact' as const }))
}

export type Guarded<T> = { ok: true; value: T; state: SecurityState } | { ok: false; reason: string }

async function guard<T>(direction: 'request' | 'response', guardrails: GuardrailConfig, pii: PiiPolicy[], payload: T, texts: string[]): Promise<Guarded<T>> {
  const config: GuardrailConfig = { ...guardrails, rules: guardrails.rules.filter((r) => r.type === 'regex') }
  const joined = texts.join('\n')
  if (joined) {
    const res = await checkGuardrails(direction, joined, config, NOCTX)
    if (res.block) return { ok: false, reason: res.blockMessage ?? `Blocked by a security rule (${res.triggered ?? 'rule'})` }
  }
  const effective = mergePolicies(redactPolicies(pii), direction === 'request' ? 'input' : 'output')
  let changed = false
  const value = mapStrings(payload, (s) => {
    const r = scrubText(s, effective)
    if (r.found.length) changed = true
    return r.text
  })
  const hasPolicy = (effective.entities?.length ?? 0) > 0 || (effective.customPatterns?.length ?? 0) > 0
  return { ok: true, value, state: changed ? 'redacted' : hasPolicy || config.rules.length || config.detectInjection ? 'passed' : 'none' }
}

/** Profile missing (deleted while bound): the call is blocked, prudently. */
export const PROFILE_MISSING = 'Profilo di sicurezza non trovato: chiamata bloccata in via prudenziale.'

export async function loadProfile(id: string) {
  const profile = await getSecurityProfile(id)
  return profile ? { guardrails: profile.guardrails, pii: profile.pii.policies } : null
}

export type LoadedProfile = NonNullable<Awaited<ReturnType<typeof loadProfile>>>

export const guardArguments = (p: LoadedProfile, args: Record<string, unknown>) => guard('request', p.guardrails, p.pii, args, strings(args))

/** Applies the response side to the text blocks of a tool result; other block types pass untouched. */
export async function guardResult(p: LoadedProfile, content: CallToolResult['content']): Promise<Guarded<CallToolResult['content']>> {
  const texts = content.flatMap((b) => (b.type === 'text' ? [b.text] : []))
  const r = await guard('response', p.guardrails, p.pii, texts, texts)
  if (!r.ok) return r
  let i = 0
  return { ok: true, state: r.state, value: content.map((b) => (b.type === 'text' ? { ...b, text: r.value[i++]! } : b)) }
}
