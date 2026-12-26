import { describe, it, expect, beforeAll } from 'vitest'
import { initConfigDirs, readConfig, writeConfig } from './loader.js'
import { editEntries } from './edit-entries.js'

beforeAll(async () => {
  await initConfigDirs()
})

describe('editEntries', () => {
  it('the undo reverts changed, removed and added entries and keeps what others saved meanwhile', async () => {
    const row = (id: string, label: string) => ({ id, label, providerId: 'openai', credentials: {}, enabled: true })
    await writeConfig('connections', [row('a', 'A'), row('b', 'B'), row('c', 'C')])
    const undo = await editEntries('connections', (list) => [{ ...list[0]!, label: 'A2' }, list[2]!, row('new', 'N')])
    await writeConfig('connections', [...(await readConfig('connections')), row('other', 'O')])
    await undo()
    expect((await readConfig('connections')).map((c) => [c.id, c.label])).toEqual([['a', 'A'], ['b', 'B'], ['c', 'C'], ['other', 'O']])
  })
})
