import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import type { ModelUsage } from '@routerly/shared';

const USAGE_HREF: Record<ModelUsage['type'], (id: string) => string> = {
  router: id => `/dashboard/routers/${encodeURIComponent(id)}`,
  orchestrator: id => `/dashboard/routers/${encodeURIComponent(id)}`,
  passthrough: id => `/dashboard/routers/${encodeURIComponent(id)}`,
  profile: id => `/dashboard/routers/profiles/${encodeURIComponent(id)}`,
  experiment: id => `/dashboard/routers/experiments/${encodeURIComponent(id)}`,
};

/** Where the models of an action are used (removal, type change): type, then the name as a link (opens in a new tab, the dialog stays). `hint` is the muted line under the list, when the dialog needs one. */
export function UsageList({ usages, showModel, hint }: { usages: ModelUsage[]; showModel: boolean; hint?: string }) {
  const { t } = useTranslation();
  return (
    <>
      <ul style={{ margin: 0, paddingInlineStart: 18, maxHeight: 240, overflowY: 'auto' }}>
        {usages.map(u => (
          <li key={`${u.modelId}:${u.type}:${u.id}`} style={{ marginBottom: 4 }}>
            {showModel && <><code>{u.modelId}</code>{' — '}</>}
            {t(`models.table.remove.type.${u.type}`)}{' '}
            <Link to={USAGE_HREF[u.type](u.id)} className="inline-link" target="_blank" rel="noopener">{u.name}</Link>
          </li>
        ))}
      </ul>
      {hint && <p className="text-muted" style={{ marginTop: 12, marginBottom: 0, fontSize: '0.85rem' }}>{hint}</p>}
    </>
  );
}