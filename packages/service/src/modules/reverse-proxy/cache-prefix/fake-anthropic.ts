// Fake Anthropic upstream for the cache-prefix regression. It replaces `fetch` (the last
// network call before the provider), so no quota is used and the body Routerly sends is
// observed byte for byte. It simulates the prompt cache: a prefix is cached per model, a
// cache hit needs the same units from the start, and an entry expires after the TTL.

export const CACHE_TTL_MS = 5 * 60_000

/** A request body in the Anthropic Messages shape; the fields the check reads are typed where they are used. */
export type Body = Record<string, unknown>

export interface Seen {
  /** Client-facing model name the upstream received (`body.model`). */
  model: string
  /** Body as received, parsed. */
  body: Body
  /** Cache units in Anthropic order: tools, system blocks, message blocks; bytes as sent. */
  units: string[]
  /** The same units without their cache_control marker (what a cache entry is matched on). */
  keys: string[]
  /** Index of the last unit carrying cache_control, -1 when there is none. */
  breakpoint: number
  /** Simulated usage returned to the caller. */
  usage: { cache_read_input_tokens: number; cache_creation_input_tokens: number; input_tokens: number }
}

interface Entry { model: string; keys: string[]; lastUsed: number }

interface Message { role: string; content: unknown }

/** A unit without its cache_control marker. The marker moves with the client's breakpoint, so it is not content. */
function keyOf(unit: string): string {
  const parsed = JSON.parse(unit) as Record<string, unknown>
  const block = parsed.block as Record<string, unknown> | undefined
  if (block) delete block.cache_control
  else delete parsed.cache_control
  return JSON.stringify(parsed)
}

export function unitsOf(body: Body): { units: string[]; keys: string[]; breakpoint: number } {
  const units: string[] = []
  for (const tool of (body.tools as unknown[] | undefined) ?? []) units.push(JSON.stringify(tool))
  const system = body.system
  if (typeof system === 'string') units.push(JSON.stringify({ system }))
  else for (const block of (system as unknown[] | undefined) ?? []) units.push(JSON.stringify(block))
  for (const message of (body.messages as Message[] | undefined) ?? []) {
    if (typeof message.content === 'string') units.push(JSON.stringify({ role: message.role, content: message.content }))
    else for (const block of message.content as unknown[]) units.push(JSON.stringify({ role: message.role, block }))
  }
  let breakpoint = -1
  units.forEach((u, i) => { if (u.includes('"cache_control"')) breakpoint = i })
  return { units, keys: units.map(keyOf), breakpoint }
}

/** Tokens of a span of units: a rough 4 characters per token, as the rest of the service estimates. */
function tokensOf(units: string[]): number {
  return Math.ceil(units.reduce((n, u) => n + u.length, 0) / 4)
}

export interface PrefixViolation {
  kind: 'prefix-rewritten' | 'model-switch'
  /** Position, in the sequence of requests, of the request that broke the task. */
  index: number
  /** First unit (0-based) where the earlier request's cached prefix differs. */
  at?: number
}

export class FakeAnthropic {
  now = 0
  readonly requests: Seen[] = []
  private entries: Entry[] = []

  /** Installs the fake as the global fetch; the caller restores it with vi.unstubAllGlobals(). */
  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    if (!url.includes('/v1/messages')) throw new Error(`fake-anthropic: unexpected upstream call to ${url}`)
    const body = JSON.parse(String(init?.body ?? '{}')) as Body
    const { units, keys, breakpoint } = unitsOf(body)
    const model = String(body.model)

    // Cache lookup: the longest common prefix with a live entry of the same model, up to the breakpoint.
    this.entries = this.entries.filter((e) => this.now - e.lastUsed <= CACHE_TTL_MS)
    const limit = breakpoint + 1
    let shared = 0
    for (const e of this.entries) {
      if (e.model !== model) continue
      let n = 0
      while (n < limit && n < e.keys.length && e.keys[n] === keys[n]) n++
      shared = Math.max(shared, n)
    }
    const usage = {
      cache_read_input_tokens: tokensOf(keys.slice(0, shared)),
      cache_creation_input_tokens: breakpoint >= 0 ? tokensOf(keys.slice(shared, limit)) : 0,
      input_tokens: tokensOf(keys.slice(Math.max(limit, shared))),
      output_tokens: 10,
    }
    if (breakpoint >= 0) this.entries.push({ model, keys: keys.slice(0, limit), lastUsed: this.now })

    this.requests.push({ model, body, units, keys, breakpoint, usage: { ...usage } })

    return new Response(JSON.stringify({
      id: `msg_fake_${this.requests.length}`, type: 'message', role: 'assistant', model,
      content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage,
    }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
}

/**
 * Compares each request of one task with the one before it. A request must start with every
 * unit the earlier one cached (up to its breakpoint), byte for byte, cache_control included,
 * except the marker of that breakpoint, which the client moves to its new last block; the model
 * must not change between the requests.
 *
 * The whole list is one task. The task is not recognised from the upstream bytes: a policy that
 * drops or condenses the first message would then look like a new task and go unreported.
 */
export function prefixViolations(seen: Seen[]): PrefixViolation[] {
  const out: PrefixViolation[] = []
  for (let index = 1; index < seen.length; index++) {
    const prev = seen[index - 1]!
    const cur = seen[index]!
    if (prev.model !== cur.model) out.push({ kind: 'model-switch', index })
    const bp = prev.breakpoint
    for (let i = 0; i <= bp; i++) {
      const moved = i === bp
      const before = moved ? prev.keys[i] : prev.units[i]
      const after = moved ? cur.keys[i] : cur.units[i]
      if (after !== before) { out.push({ kind: 'prefix-rewritten', index, at: i }); break }
    }
  }
  return out
}
