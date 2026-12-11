import { isQuotaModel, type ProviderConnection } from '@routerly/shared'

/**
 * What the MCP tools show of a provider connection: a whitelist built on a fresh object, so no credential,
 * endpoint or privacy declaration can travel with it.
 */
export const connectionView = (c: ProviderConnection) => ({
  id: c.id,
  label: c.label,
  providerId: c.providerId,
  enabled: c.enabled,
  quotaModel: isQuotaModel(c),
  ...(c.quotaBased !== undefined ? { quotaBased: c.quotaBased } : {}),
  ...(c.quotaCost !== undefined ? { quotaCost: c.quotaCost } : {}),
  ...(c.quota?.weights !== undefined ? { quotaWeights: c.quota.weights } : {}),
  ...(c.quota?.alertAt !== undefined ? { quotaAlertAt: c.quota.alertAt } : {}),
  ...(c.quota?.provider !== undefined ? { quotaProvider: c.quota.provider } : {}),
})
