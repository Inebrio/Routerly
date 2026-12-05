import { describe, it, expect } from 'vitest'
import type { ModelConfig, RouterConfig } from '@routerly/shared'
import { readConfig, writeConfig } from '../../config/loader.js'
import { splitModelsIntoInstancesConnections } from '../../../test-support/effective-models.js'
import { routersNowPriceCapped } from './promotion-guard-notice.js'

const model = (id: string, perMillion?: number): ModelConfig => ({
  id, name: id, provider: 'openai', endpoint: 'http://x',
  ...(perMillion === undefined ? {} : { cost: { inputPerMillion: perMillion, outputPerMillion: perMillion } }),
})
const router = (id: string, models: string[], extra: Partial<RouterConfig> = {}): RouterConfig => ({
  id, name: `name-${id}`, tokens: [], members: [], models: models.map((modelId) => ({ modelId })), ...extra,
})

describe('routersNowPriceCapped (ROUT-1067)', () => {
  it('names only the routers where the rule can now leave a candidate out, and writes nothing', async () => {
    const { instances, connections } = splitModelsIntoInstancesConnections([model('p/cheap', 1), model('p/dear', 9), model('p/twin', 1), model('p/unpriced')])
    await writeConfig('connections', connections)
    await writeConfig('instances', instances)
    const routers = [
      router('two-prices', ['p/cheap', 'p/dear']),
      router('allowed', ['p/cheap', 'p/dear'], { allowCostlierModels: true }),
      router('same-price', ['p/cheap', 'p/twin', 'p/unpriced']),
      router('required', ['p/cheap', 'p/dear'], { policies: [{ type: 'model-preference', enabled: true, config: { required: true } }] }),
      router('passthrough', ['p/cheap', 'p/dear'], { kind: 'passthrough' }),
    ]
    await writeConfig('routers', routers)
    const before = JSON.stringify(await readConfig('routers'))
    expect(await routersNowPriceCapped()).toEqual(['name-two-prices'])
    expect(JSON.stringify(await readConfig('routers'))).toBe(before)
  })

  it('lists nothing on a new installation', async () => {
    await writeConfig('routers', [])
    expect(await routersNowPriceCapped()).toEqual([])
  })
})
