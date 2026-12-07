import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../AuthContext';
import type { ModelsState } from '../hooks/useModelList';
import type { BlockedReason } from '../utils/models';

/** The page that fixes the reason, and the permission needed to open it. */
const MODELS = { to: '/dashboard/models', permission: 'model:read', label: 'common.blockedModel.openModels' };
const CONNECTIONS = { to: '/dashboard/connections', permission: 'connections:read', label: 'common.blockedModel.openConnections' };

/** A link only for who may open the page; outside the app shell (no AuthProvider) the text stands alone. */
function PageLink({ page, to = page.to }: { page: typeof MODELS; /** The exact page, deep link when the component knows it (ROUT-1035). */ to?: string }) {
  const { t } = useTranslation();
  let allowed = false;
  try { allowed = useAuth().can(page.permission); } catch { /* no AuthProvider */ }
  return allowed ? <Link to={to}>{t(page.label)}</Link> : null;
}

/** Under a model selector whose current value receives no traffic (ROUT-898): state badge, one help line, link. */
export function BlockedModelNotice({ reason, id, modelId, connectionId }: {
  reason: BlockedReason;
  /** Named when the selector shows several values. */
  id?: string;
  /** The blocked model: with it the link goes to the model page (ROUT-1035). */
  modelId?: string;
  /** The model's connection: with it a disabled connection links to that connection, else to the list (ROUT-1035). */
  connectionId?: string | undefined;
}) {
  const { t } = useTranslation();
  const own = reason === 'missing' || reason === 'wrong_kind';
  const page = reason === 'disabled' || reason === 'new' ? MODELS : reason === 'connection_disabled' ? CONNECTIONS : undefined;
  const to = page === MODELS && modelId ? `${page.to}/${encodeURIComponent(modelId)}`
    : page === CONNECTIONS && connectionId ? `${page.to}/${encodeURIComponent(connectionId)}`
    : page?.to;
  return (
    <p className="model-notice" data-testid="blocked-model-notice">
      <span className="badge badge-warning">{t(own ? `common.blockedModel.badge.${reason}` : `models.page.status.${reason}`)}</span>{' '}
      {id && <><bdi>{id}</bdi>{': '}</>}
      {t(`common.blockedModel.hint.${reason}`)}
      {page && to && <>{' '}<PageLink page={page} to={to} /></>}
    </p>
  );
}

/** Why a model selector has nothing to offer: the list could not be read, or no model in it can be selected. */
export function ModelListNotice({ state, empty }: { state: ModelsState; /** No selectable option in a loaded list. */ empty: boolean }) {
  const { t } = useTranslation();
  if (state === 'loading' || (state === 'loaded' && !empty)) return null;
  return (
    <p className="model-notice" data-testid="model-list-notice" role={state === 'error' ? 'alert' : undefined}>
      {t(state === 'error' ? 'common.blockedModel.loadError' : 'common.blockedModel.none')}
      {state === 'loaded' && <>{' '}<PageLink page={MODELS} /></>}
    </p>
  );
}
