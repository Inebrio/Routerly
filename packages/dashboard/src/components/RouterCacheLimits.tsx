import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { permissionLabels } from '../utils/permissionLabels';
import { DOCS_BASE } from '../pages/connectShared';
import { ReadOnlyFieldset } from './ProfileDraftControls';
import { Toggle } from './Toggle';

/** Fragment of the General tab URL that opens and focuses this block (the cache protection notices link to it). */
export const CACHE_PRICE_ANCHOR = 'cache-price';

type Limit = 'inhibitCacheRewrites' | 'inhibitCostlierModels';

const LIMITS: { field: Limit; docs: string }[] = [
  { field: 'inhibitCacheRewrites', docs: `${DOCS_BASE}concepts/optimizers#prompt-cache` },
  { field: 'inhibitCostlierModels', docs: `${DOCS_BASE}concepts/routing#no-promotion-beyond-the-requested-model` },
];

interface RouterCacheLimitsProps {
  inhibitCacheRewrites: boolean;
  inhibitCostlierModels: boolean;
  onChange: (patch: Partial<Record<Limit, boolean>>) => void;
  canWrite: boolean;
  /** ROUT-1065: letting optimizers rewrite a cached prefix is an optimizer decision. */
  canManageOptimizers: boolean;
  focus?: boolean;
}

/** The two inhibitions of a router (ROUT-1071), inside the Advanced settings of its General tab and creation form. */
export function RouterCacheLimits({ onChange, canWrite, canManageOptimizers, focus = false, ...values }: RouterCacheLimitsProps) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!focus) return;
    ref.current?.scrollIntoView?.({ block: 'center' });
    ref.current?.focus({ preventScroll: true });
  }, [focus]);

  return (
    <div id={CACHE_PRICE_ANCHOR} ref={ref} tabIndex={-1}>
      {LIMITS.map(({ field, docs }) => {
        const locked = !canWrite || (field === 'inhibitCacheRewrites' && !canManageOptimizers);
        return (
          <div className="form-group" key={field}>
            <label className="form-label">{t(`routers.general.form.${field}`)}</label>
            {/* The docs link stays outside the read-only fieldset: a reader without router:write can still follow it. */}
            <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 6 }}>
              {t(`routers.general.form.${field}Hint`)}{' '}
              <a href={docs} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--accent)', textDecoration: 'none' }}>
                {t('help.docs.openLink')}
              </a>
            </p>
            <ReadOnlyFieldset readOnly={!canWrite}>
              <Toggle
                checked={values[field]}
                disabled={locked}
                onChange={value => onChange({ [field]: value })}
                label={t(`routers.general.form.${field}Toggle`)}
              />
            </ReadOnlyFieldset>
            {field === 'inhibitCacheRewrites' && !canManageOptimizers && (
              <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: 4 }}>
                {t('routers.general.form.inhibitCacheRewritesNoPermission', { permission: permissionLabels(t)['optimizers:manage'] })}
              </p>
            )}
          </div>
        );
      })}
    </div>
  );
}
