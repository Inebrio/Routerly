import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { ModelConfig } from '@routerly/shared'
import { CustomAdapter } from './custom.js'
import { OpenAIAdapter } from './openai.js'
import { AnthropicAdapter } from './anthropic.js'
import { GeminiAdapter } from './gemini.js'
import { OllamaAdapter } from './ollama.js'
import { BedrockAdapter } from './bedrock.js'
import { VertexAdapter } from './vertex.js'
import { OpenAIWebAdapter } from './openai-web.js'
import type { ProviderAdapter } from './types.js'

// Real HTTP against an upstream that never answers: the caller's signal (an attempt of a routing policy
// out of time, ROUT-1118) must cancel the request long before the model's own timeout.
let server: Server
let endpoint: string
beforeAll(async () => {
  // openai-web asks for its sentinel first: that one answers, the conversation does not.
  server = createServer((req, res) => { if (req.url?.includes('sentinel')) res.end('{}') })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => { server.closeAllConnections(); server.close() })

const adapters: Array<[string, ProviderAdapter]> = [
  ['custom', new CustomAdapter()],
  ['openai', new OpenAIAdapter()],
  ['anthropic', new AnthropicAdapter()],
  ['gemini', new GeminiAdapter()],
  ['ollama', new OllamaAdapter()],
  ['bedrock', new BedrockAdapter()],
  ['vertex', new VertexAdapter()],
  ['openai-web', new OpenAIWebAdapter()],
]

describe('non-streaming chat is cancelled by the caller signal', () => {
  it.each(adapters)('%s', async (provider, adapter) => {
    const model = {
      id: `${provider}/m`, name: 'm', provider, endpoint, apiKey: 'k:s', timeout: 30_000,
      cost: { inputPerMillion: 0, outputPerMillion: 0 },
    } as unknown as ModelConfig
    const closed = new Promise<void>((resolve) => {
      server.on('request', (req, res) => { if (!req.url?.includes('sentinel')) res.on('close', () => resolve()) })
    })
    const started = Date.now()
    await expect(adapter.chatCompletion({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }, model, { signal: AbortSignal.timeout(200) })).rejects.toThrow()
    expect(Date.now() - started).toBeLessThan(5_000)
    // The upstream request itself is dropped, not merely ignored.
    await closed
    server.removeAllListeners('request')
    server.on('request', (req, res) => { if (req.url?.includes('sentinel')) res.end('{}') })
  }, 10_000)
})
