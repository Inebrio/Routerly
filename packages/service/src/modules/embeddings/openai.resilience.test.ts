import { describe, it, expect, vi } from 'vitest'
import { OpenAIEmbeddingProvider } from './openai.js'
import { upstreamResponseFromError } from '../reverse-proxy/execute.js'
import { classifyUpstreamError } from '../resilience/classifier.js'

// Real OpenAI SDK, fake transport (ROUT-1086): the SDK error keeps status and headers, so an
// embedding failure is classified exactly like a completion failure.
async function faultFor(status: number, body: string, headers: Record<string, string> = {}) {
  const provider = new OpenAIEmbeddingProvider('http://openai.test/v1', 'k') as unknown as { client: { fetch: unknown; maxRetries: number }; embed: OpenAIEmbeddingProvider['embed'] }
  provider.client.fetch = vi.fn(async () => new Response(body, { status, headers: { 'content-type': 'application/json', ...headers } }))
  provider.client.maxRetries = 0
  const err = await provider.embed(['a'], 'text-embedding-3-small').catch((e: unknown) => e)
  return classifyUpstreamError(err, upstreamResponseFromError(err))
}

describe('OpenAIEmbeddingProvider: upstream errors keep status and headers (ROUT-1086)', () => {
  it('400 is a bad request, not a connection fault', async () => {
    expect(await faultFor(400, '{"error":{"message":"too long","type":"invalid_request_error"}}')).toEqual({ category: 'invalid-request' })
  })
  it('404 is a missing model', async () => {
    expect(await faultFor(404, '{"error":{"message":"no such model","code":"model_not_found"}}')).toEqual({ category: 'model-not-found' })
  })
  it('429 keeps the retry-after', async () => {
    expect(await faultFor(429, '{"error":{"message":"slow down","type":"requests"}}', { 'retry-after': '120' })).toEqual({ category: 'rate-limit', retryAfterMs: 120_000 })
  })
})
