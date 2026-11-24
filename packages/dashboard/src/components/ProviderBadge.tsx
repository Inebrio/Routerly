import { useProviderLabels } from '../hooks/useProviderLabels';

/**
 * Provider type as one badge. A custom connection also names what it points at
 * («Custom · deepseek») inside the same badge, never as loose text beside it.
 */
export function ProviderBadge({ providerId, providerName }: { providerId: string; providerName?: string | undefined }) {
  const providerLabel = useProviderLabels();
  const label = providerLabel(providerId);
  return <span className={`badge badge-${providerId}`}>{providerName ? `${label} · ${providerName}` : label}</span>;
}
