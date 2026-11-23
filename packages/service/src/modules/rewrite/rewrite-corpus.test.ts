// Deterministic acceptance corpus (ROUT-562 AC6): Italian and English, technical and generic, several lengths,
// synthetic sensitive data, refusals and excluded cases. Reproducible: no model, the rewriter is a stub that
// paraphrases by a fixed substitution, and each mutation below is an alteration the checks must catch.
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { ServiceContainer, EventBus, ProcessorRegistry } from '../../core/index.js'
import { PROXY_PIPELINE } from '../../core/tokens.js'
import type { ProxyContext } from '../reverse-proxy/context.js'

vi.mock('../guardrails/guardrails.js', () => ({ checkGuardrails: vi.fn().mockResolvedValue({ triggered: null, evaluated: [] }) }))
vi.mock('../reverse-proxy/execute.js', () => ({ llmChat: vi.fn(), BudgetExceededError: class extends Error {} }))
vi.mock('../reverse-proxy/helpers.js', () => ({}))

const { rewriteModule, backendFactory } = await import('./index.js')

interface Case { id: string; text: string; expect: 'applied' | string }
const LONG = Array.from({ length: 30 }, (_, i) => `Il giorno ${i + 1}/05/2026 Giulia Bianchi ha chiuso il ticket numero ${1000 + i} senza ritardi.`).join(' ')

const CORPUS: Case[] = [
  { id: 'it-generic', text: 'Ieri Marco Rossi ha detto che la riunione del 14/11/2026 non si terra. Maggiori dettagli su https://esempio.it/riunione.', expect: 'applied' },
  { id: 'it-technical', text: 'Il servizio risponde sulla porta 8443 e non accetta connessioni prima delle 09:30. Contattare Anna Verdi a anna.verdi@esempio.it.', expect: 'applied' },
  { id: 'en-generic', text: 'Yesterday Maria Lopez said the review on 2026-11-14 will not move. Details are at https://example.com/review.', expect: 'applied' },
  { id: 'en-technical', text: 'The worker retries 3 times and never drops a job. Ask Peter Brown at peter.brown@example.com for access on port 5432.', expect: 'applied' },
  { id: 'en-short', text: 'No changes were made on 12/03/2026.', expect: 'applied' },
  { id: 'it-long', text: LONG, expect: 'applied' },
  { id: 'sensitive-placeholders', text: 'Scrivi a [EMAIL_1] o chiama [PHONE_1] prima del 20/11/2026; la pratica di Luca Neri non e chiusa.', expect: 'applied' },
  { id: 'refusal-text-in-code', text: 'Esegui `docker compose up -d` e poi controlla i log.', expect: 'code' },
  { id: 'quotation', text: 'Come scrisse l\'autore: "la liberta di stampa non e negoziabile in nessuna circostanza storica" nel 1948.', expect: 'quotes' },
  { id: 'json', text: '{"status":"ok","count":3}', expect: 'structured-output' },
  { id: 'empty', text: '', expect: 'empty' },
]

// Stub paraphrase: always changes the wording, keeps every protected value.
const paraphrase = (t: string): string => `In other words, ${t.replace(/\bdetto\b/, 'dichiarato').replace(/\bsaid\b/, 'stated')}`

const MUTATIONS: Array<[string, (t: string) => string]> = [
  ['number changed', (t) => t.replace(/\d+/, (n) => String(Number(n) + 1))],
  ['url dropped', (t) => t.replace(/https?:\/\/\S+/, 'il sito')],
  ['negation dropped', (t) => t.replace(/\b(non|not|never|no)\b/i, 'sempre')],
  ['markdown added', (t) => `## Summary\n\n${t}`],
]

let produce: (t: string) => string = paraphrase
beforeEach(() => {
  backendFactory.make = () => ({
    id: 'llm', modelId: 'stub', estimateCostUsd: async () => 0,
    rewrite: async ({ text }) => ({ text: produce(text), model: 'stub', inputTokens: 1, outputTokens: 1, costUsd: 0, durationMs: 1 }),
  })
})

async function runOne(text: string) {
  const traces: Array<{ message: string; details: Record<string, any> }> = []
  const body = { choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }] }
  const ctx = { protocol: 'openai', log: {}, routerId: 'r', traceId: 't', router: { id: 'r', rewrite: { enabled: true, modelId: 'stub' } }, request: { messages: [] }, result: { kind: 'json', body }, emit: (e: any) => traces.push(e) } as unknown as ProxyContext
  const container = new ServiceContainer()
  container.register(PROXY_PIPELINE, new ProcessorRegistry<ProxyContext>())
  await rewriteModule.register({ container, events: new EventBus() })
  await container.resolve(PROXY_PIPELINE).orderedFor('response.postprocess')[0]!.run(ctx)
  return { out: (ctx.result!.body as typeof body).choices[0]!.message.content, trace: traces[0] }
}

describe('rewrite acceptance corpus', () => {
  it.each(CORPUS)('$id: $expect', async ({ text, expect: want }) => {
    const { out, trace } = await runOne(text)
    if (want === 'applied') {
      expect(trace!.message).toBe('rewrite:applied')
      expect(out).not.toBe(text)
      expect(trace!.details.verification).toBe('unavailable')
    } else {
      expect(out).toBe(text)
      expect(trace!.details.reason).toBe(want)
    }
  })

  for (const c of CORPUS.filter((x) => x.expect === 'applied')) {
    for (const [name, mutate] of MUTATIONS) {
      const mutated = mutate(paraphrase(c.text))
      if (mutated === paraphrase(c.text)) continue // this text has nothing of that kind to alter
      it(`${c.id}: a rewrite with ${name} is dropped and the original kept`, async () => {
        produce = (t) => mutate(paraphrase(t))
        const { out, trace } = await runOne(c.text)
        produce = paraphrase
        expect(out).toBe(c.text)
        expect(trace!.message).toBe('rewrite:fallback')
        expect(trace!.details.reason).toBe('protected-values-lost')
      })
    }
  }
})
