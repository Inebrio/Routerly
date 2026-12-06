import { describe, it, expect, vi, afterEach } from 'vitest'
import Fastify from 'fastify'
import type { RouterConfig } from '@routerly/shared'

vi.mock('../config/loader.js', () => ({ readConfig: vi.fn() }))

import { openaiRoutes } from './openai.js'
import { readConfig } from '../config/loader.js'
import { splitModelsIntoInstancesConnections } from '../../test-support/effective-models.js'

const mockReadConfig = vi.mocked(readConfig)

afterEach(() => vi.clearAllMocks())

function mockModels(models: any[]) {
  const { instances, connections } = splitModelsIntoInstancesConnections(models)
  mockReadConfig.mockImplementation(async (key: string) => {
    if (key === 'connections') return connections as any
    if (key === 'instances') return instances as any
    return [] as any
  })
}

const testModel: any = {
  id: 'openai/gpt-4o', name: 'GPT-4o', provider: 'openai',
  endpoint: 'https://api.openai.com/v1', apiKey: 'sk-test',
  cost: { inputPerMillion: 5, outputPerMillion: 15 },
}

const testRouter: RouterConfig = {
  id: 'proj-1', name: 'Test', tokens: [], members: [],
  models: [{ modelId: 'openai/gpt-4o' }],
}

async function buildApp(router = testRouter) {
  const app = Fastify({ logger: false })
  app.decorateRequest('router', null as any)
  app.decorateRequest('token', null as any)
  app.addHook('preHandler', async (req: any) => {
    req.router = router
    req.token = undefined
  })
  await app.register(openaiRoutes)
  await app.ready()
  return app
}

// POST /v1/chat/completions and POST /v1/responses are now pipeline-dispatch
// one-liners (buildOpenAIContext + runProxy); their behavior is covered by
// reverse-proxy/lanes/openai.test.ts (wire format) and the Plan 5 module tests
// (guardrails/pii/budget/routing). GET /v1/models* are untouched by the flip and
// keep their route-level tests here.
describe('GET /v1/models', () => {
  it('returns router model list with ada placeholder', async () => {
    mockModels([testModel])

    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/v1/models' })
    await app.close()

    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.object).toBe('list')
    expect(body.data.some((m: any) => m.id === 'routerly/ada')).toBe(true)
    expect(body.data.some((m: any) => m.id === 'openai/gpt-4o')).toBe(true)
  })
})

describe('GET /v1/models con client Anthropic (anthropic-version)', () => {
  const headers = { 'anthropic-version': '2023-06-01' }

  it('aggiunge type/display_name/created_at e la paginazione, mantiene i campi OpenAI', async () => {
    mockModels([testModel])
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/v1/models', headers })
    await app.close()
    const body = JSON.parse(res.body)
    expect(body.object).toBe('list')
    expect(body.has_more).toBe(false)
    expect(body.first_id).toBe('routerly/ada')
    expect(body.last_id).toBe('openai/gpt-4o')
    const m = body.data.find((x: any) => x.id === 'openai/gpt-4o')
    expect(m).toMatchObject({ type: 'model', display_name: 'openai/gpt-4o', object: 'model' })
    expect(new Date(m.created_at).toString()).not.toBe('Invalid Date')
  })

  it('senza anthropic-version il payload resta quello OpenAI', async () => {
    mockModels([testModel])
    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/v1/models' })
    await app.close()
    const body = JSON.parse(res.body)
    expect(body.has_more).toBeUndefined()
    expect(body.data[0].type).toBeUndefined()
  })

  it('modello singolo e 404 in forma Anthropic', async () => {
    mockModels([testModel])
    const app = await buildApp()
    const ok = await app.inject({ method: 'GET', url: '/v1/models/openai%2Fgpt-4o', headers })
    const ko = await app.inject({ method: 'GET', url: '/v1/models/nope', headers })
    await app.close()
    expect(JSON.parse(ok.body)).toMatchObject({ type: 'model', id: 'openai/gpt-4o' })
    expect(ko.statusCode).toBe(404)
    expect(JSON.parse(ko.body)).toMatchObject({ type: 'error', error: { type: 'not_found_error' } })
  })
})

describe('GET /v1/models/:model', () => {
  it('returns a specific model', async () => {
    mockModels([testModel])

    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/v1/models/openai%2Fgpt-4o' })
    await app.close()

    expect(res.statusCode).toBe(200)
    const body = JSON.parse(res.body)
    expect(body.id).toBe('openai/gpt-4o')
    expect(body.object).toBe('model')
  })

  it('returns a specific model with a literal slash (OpenAI SDK form)', async () => {
    mockModels([testModel])

    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/v1/models/openai/gpt-4o' })
    await app.close()

    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body).id).toBe('openai/gpt-4o')
  })

  it('returns the routerly/ada sentinel listed by /v1/models', async () => {
    mockModels([testModel])

    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/v1/models/routerly/ada' })
    await app.close()

    expect(res.statusCode).toBe(200)
    expect(JSON.parse(res.body)).toEqual({ id: 'routerly/ada', object: 'model', created: 0, owned_by: 'routerly' })
  })

  it('returns an OpenAI-shaped 404 for model not in router', async () => {
    mockModels([testModel])

    const app = await buildApp()
    const res = await app.inject({ method: 'GET', url: '/v1/models/not-in-router' })
    await app.close()

    expect(res.statusCode).toBe(404)
    expect(JSON.parse(res.body).error).toMatchObject({ type: 'invalid_request_error', param: null, code: 'model_not_found' })
  })

  it('returns 404 when model is in router but not in allModels', async () => {
    const routerWithMissing: RouterConfig = { ...testRouter, models: [{ modelId: 'missing-model' }] }
    mockModels([]) // no models in allModels

    const app = await buildApp(routerWithMissing)
    const res = await app.inject({ method: 'GET', url: '/v1/models/missing-model' })
    await app.close()

    expect(res.statusCode).toBe(404)
  })
})

// ROUT-1074: Responses with previous_response_id is refused before the pipeline, so no routing decision
// and no tool-loop memory entry is ever made for it (the client sends the full input list instead).
describe('POST /v1/responses previous_response_id (ROUT-1074)', () => {
  it('answers 400 with param previous_response_id, and routes nothing', async () => {
    mockModels([testModel])
    const app = await buildApp()
    const res = await app.inject({
      method: 'POST',
      url: '/v1/responses',
      payload: { model: 'proj-1', previous_response_id: 'resp_1', store: true, input: [{ type: 'function_call_output', call_id: 'c1', output: 'r' }] },
    })
    await app.close()
    expect(res.statusCode).toBe(400)
    expect(res.json().error).toMatchObject({ param: 'previous_response_id', type: 'invalid_request_error' })
    expect(mockReadConfig).not.toHaveBeenCalled()
  })
})
