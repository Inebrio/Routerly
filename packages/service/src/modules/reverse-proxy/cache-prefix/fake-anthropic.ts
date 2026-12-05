// Fake Anthropic upstream for the cache-prefix regression. It replaces `fetch` (the last
// network call before the provider), so no quota is used and the body Routerly sends is
// observed byte for byte. The prompt cache it simulates is tools/provider-mocks/anthropic-cache.mjs.

/** A request body in the Anthropic Messages shape; the fields the check reads are typed where they are used. */
export type Body = Record<string, unknown>

type Usage = { cache_read_input_tokens: number; cache_creation_input_tokens: number; input_tokens: number }

// The cache rules live in tools/provider-mocks, shared with the mock the cache bench runs against.
interface Simulator {
  CACHE_TTL_MS: number
  createPromptCache: () => { use: (body: Body, now: number) => { units: string[]; keys: string[]; breakpoint: number; usage: Usage } }
}
const simulator = (await import(new URL('../../../../../../tools/provider-mocks/anthropic-cache.mjs', import.meta.url).href)) as Simulator

export const CACHE_TTL_MS = simulator.CACHE_TTL_MS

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
  usage: Usage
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
  private readonly cache = simulator.createPromptCache()

  /** Installs the fake as the global fetch; the caller restores it with vi.unstubAllGlobals(). */
  fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    if (!url.includes('/v1/messages')) throw new Error(`fake-anthropic: unexpected upstream call to ${url}`)
    const body = JSON.parse(String(init?.body ?? '{}')) as Body
    const model = String(body.model)
    const { units, keys, breakpoint, usage: cached } = this.cache.use(body, this.now)
    const usage = { ...cached, output_tokens: 10 }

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
