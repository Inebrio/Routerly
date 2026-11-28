import { BarChart2, Database, Dog, GitBranch, TrendingUp, Webhook } from 'lucide-react';
import type { Integration, IntegrationType } from '../api';

export const INTEGRATION_ICONS: Record<IntegrationType, React.ElementType> = {
  prometheus: BarChart2, otel: GitBranch, datadog: Dog, grafana: TrendingUp, influxdb: Database, webhook: Webhook,
};
export const INTEGRATION_TYPES = Object.keys(INTEGRATION_ICONS) as IntegrationType[];

export const DATADOG_SITES = [
  { value: 'datadoghq.com', label: 'datadoghq.com - US1' },
  { value: 'us3.datadoghq.com', label: 'us3.datadoghq.com - US3' },
  { value: 'us5.datadoghq.com', label: 'us5.datadoghq.com - US5' },
  { value: 'datadoghq.eu', label: 'datadoghq.eu - EU' },
  { value: 'ddog-gov.com', label: 'ddog-gov.com - US1-FED' },
];

/** Where the data goes, in the operator's words: what names an integration on screen (never its id). */
export function destinationOf(i: Integration): string {
  if (i.type === 'prometheus') return '/metrics';
  if (i.type === 'otel') return i.endpoint;
  if (i.type === 'datadog') return i.site;
  return i.url;
}
