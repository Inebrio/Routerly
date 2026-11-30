import { describe, it, expect } from 'vitest'
import type { RouterConfig } from '@routerly/shared'
import { writeConfig } from '../../config/loader.js'
import { candidatesNowProcessed } from './candidate-processing-notice.js'

const router = (id: string, extra: Partial<RouterConfig> = {}): RouterConfig => ({ id, name: `name-${id}`, tokens: [], members: [], models: [], ...extra })
const orchestrator = (id: string, candidates: string[]): RouterConfig => ({ ...router(id), kind: 'orchestrator', candidates: candidates.map((routerId) => ({ routerId })) })

describe('candidatesNowProcessed (ROUT-943)', () => {
  it('names the candidates that run guardrails, PII, optimizers or a rewrite once their profiles are applied', async () => {
    await writeConfig('routers', [
      orchestrator('o1', ['guarded', 'piiOnly', 'plain', 'switchedOff', 'rewritten']),
      router('guarded', { securityEnabled: true, guardrails: { rules: [{ type: 'regex', config: { patterns: ['x'] } }] } }),
      router('piiOnly', { securityEnabled: true, pii: { policies: [{ target: 'request', entities: ['EMAIL'] }] } }),
      router('plain'),
      router('switchedOff', { guardrails: { rules: [{ type: 'regex', config: { patterns: ['x'] } }] } }),
      router('rewritten', { rewrite: { enabled: true, modelId: 'm' } }),
    ])
    const names = await candidatesNowProcessed()
    expect(names.sort()).toEqual(['name-guarded', 'name-piiOnly', 'name-rewritten'])
  })

  it('lists nothing when no orchestrator has a candidate with processing', async () => {
    await writeConfig('routers', [orchestrator('o2', ['plain2']), router('plain2')])
    expect(await candidatesNowProcessed()).toEqual([])
  })
})
