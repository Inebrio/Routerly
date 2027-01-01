import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { PASSTHROUGH_MODEL_ID, routerClonePermissions, sameNameScope } from '@routerly/shared';
import type { RouterConfig } from '@routerly/shared';
import { cloneRouter, getRouters, type ApiError, type Router } from '../../api';
import { useAuth } from '../../AuthContext';
import { ClonePage } from '../../components/ClonePage';

/** Copy of a router (`routers/new/clone?base=<id>`): the service copies the configuration and issues a new token. */
export function RouterClonePage() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const baseId = useSearchParams()[0].get('base') ?? '';
  const [routers, setRouters] = useState<Router[] | null>(null);
  const [loadErr, setLoadErr] = useState('');

  useEffect(() => {
    getRouters().then(setRouters).catch((e: ApiError) => setLoadErr(e.message || t('clone.loadFailed')));
  }, [t]);

  const source = routers?.find(r => r.id === baseId);
  const common = { backPath: '/dashboard/routers', backTitle: t('routers.layout.backToRouters'), openPath: (id: string) => `/dashboard/routers/${id}`, openLabel: t('routers.general.tokenReveal.goToRouter'), sourceGoneCode: 'router_not_found' };

  if (!routers && !loadErr) return <div className="loading-center"><div className="spinner" /></div>;
  if (!source) {
    return <ClonePage {...common} sourceName="" takenNames={[]} onClone={() => Promise.reject(new Error())}
      fatal={loadErr ? t('clone.loadFailed') : t('clone.sourceGone')} />;
  }

  const missingPermission = routerClonePermissions(source as unknown as RouterConfig).find(p => !can(p));
  const noToken = source.kind === 'passthrough' && !source.models.some(m => m.modelId !== PASSTHROUGH_MODEL_ID);
  return (
    <ClonePage
      {...common}
      sourceName={source.name}
      takenNames={routers!.filter(r => sameNameScope(source.kind, r.kind)).map(r => r.name)}
      missingPermission={missingPermission}
      notice={<>{t('routers.clone.notice')} {t(noToken ? 'routers.clone.noticeNoToken' : 'routers.clone.noticeToken')}</>}
      onClone={name => cloneRouter(source.id, { name })}
    />
  );
}
