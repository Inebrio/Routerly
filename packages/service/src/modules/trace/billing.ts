import { isSubscriptionModel } from '@routerly/shared'

/** `billing: 'subscription'` for a trace entry of a subscription model (ROUT-1339); nothing otherwise (no default, L12). */
export const billingOf = (model: Parameters<typeof isSubscriptionModel>[0]): { billing?: 'subscription' } =>
  isSubscriptionModel(model) ? { billing: 'subscription' } : {}
