import { describe, it, expect, vi } from 'vitest'

vi.mock('../tokens/router-token.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tokens/router-token.js')>()),
  auditStoredTokens: vi.fn(),
}))

import { authModule } from './index.js'
import { auditStoredTokens } from '../tokens/router-token.js'

describe('authModule.start (ROUT-1026)', () => {
  it('checks the stored router/experiment tokens at startup', async () => {
    vi.mocked(auditStoredTokens).mockResolvedValueOnce([])
    await authModule.start!({} as never)
    expect(auditStoredTokens).toHaveBeenCalledTimes(1)
  })

  it('never fails the startup when the check cannot read the files', async () => {
    vi.mocked(auditStoredTokens).mockRejectedValueOnce(new Error('EACCES'))
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(authModule.start!({} as never)).resolves.toBeUndefined()
    expect(err.mock.calls[0]![0]).toContain('[tokens]')
    err.mockRestore()
  })
})
