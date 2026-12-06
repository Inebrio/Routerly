import { describe, it, expect, vi, afterEach } from 'vitest'
import { OllamaEmbeddingProvider } from './ollama.js'

afterEach(() => { vi.restoreAllMocks() })

describe('OllamaEmbeddingProvider', () => {
  it('calls the Ollama embed API and returns embeddings', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ embeddings: [[0.1, 0.2, 0.3], [0.4, 0.5, 0.6]] }),
    })
    vi.stubGlobal('fetch', mockFetch)

    const provider = new OllamaEmbeddingProvider('http://localhost:11434')
    const result = await provider.embed(['hello', 'world'], 'nomic-embed-text')

    expect(result.embeddings).toHaveLength(2)
    expect(result.embeddings[0]).toEqual([0.1, 0.2, 0.3])
    expect(result.inputTokens).toBe(0)
    expect(mockFetch).toHaveBeenCalledWith(
      'http://localhost:11434/api/embed',
      expect.objectContaining({ method: 'POST' }),
    )
  })

  it('sends Authorization Bearer only when a key is set (ROUT-649)', async () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ embeddings: [[1]] }) })
    vi.stubGlobal('fetch', mockFetch)
    await new OllamaEmbeddingProvider('https://ollama.com/v1', 'k-cloud').embed(['a'], 'embeddinggemma')
    await new OllamaEmbeddingProvider('http://localhost:11434').embed(['a'], 'm')
    expect(mockFetch.mock.calls[0]![0]).toBe('https://ollama.com/api/embed')
    expect(mockFetch.mock.calls[0]![1].headers.Authorization).toBe('Bearer k-cloud')
    expect(mockFetch.mock.calls[1]![1].headers.Authorization).toBeUndefined()
  })

  it('strips trailing slash from endpoint', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ embeddings: [[1, 0]] }),
    })
    vi.stubGlobal('fetch', mockFetch)

    const provider = new OllamaEmbeddingProvider('http://localhost:11434/')
    await provider.embed(['test'], 'model')

    const calledUrl = mockFetch.mock.calls[0]![0]
    expect(calledUrl).toBe('http://localhost:11434/api/embed')
  })

  it.each(['http://localhost:11434/v1', 'http://localhost:11434/v1/'])('strips /v1 suffix from endpoint %s', async (endpoint) => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ embeddings: [[1, 0]] }),
    })
    vi.stubGlobal('fetch', mockFetch)

    await new OllamaEmbeddingProvider(endpoint).embed(['test'], 'model')

    expect(mockFetch.mock.calls[0]![0]).toBe('http://localhost:11434/api/embed')
  })

  it('uses default endpoint when none provided', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ embeddings: [[1, 0]] }),
    })
    vi.stubGlobal('fetch', mockFetch)

    const provider = new OllamaEmbeddingProvider()
    await provider.embed(['text'], 'model')

    expect(mockFetch.mock.calls[0]![0]).toBe('http://localhost:11434/api/embed')
  })

  it('throws when API responds with non-ok status', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('Internal Server Error', { status: 500 })))

    const provider = new OllamaEmbeddingProvider()
    await expect(provider.embed(['hello'], 'model')).rejects.toThrow('500')
  })

  it('the error carries status, headers and the parsed body, like an SDK error (ROUT-1086)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"error":"slow down"}', { status: 429, headers: { 'retry-after': '120' } })))
    const err = await new OllamaEmbeddingProvider().embed(['hello'], 'model').catch((e: unknown) => e)
    expect(err).toMatchObject({ status: 429, headers: { 'retry-after': '120' }, error: { error: 'slow down' } })
  })

  it('a non-JSON error body is kept as the error message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('bad gateway', { status: 502 })))
    const err = await new OllamaEmbeddingProvider().embed(['hello'], 'model').catch((e: unknown) => e)
    expect(err).toMatchObject({ status: 502, error: { error: { message: 'bad gateway' } } })
  })
})
