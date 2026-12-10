import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Pencil } from 'lucide-react';
import type { SpendLimitView } from '@routerly/shared';
import { getSpendLimitsOf, type Limit } from '../api';
import { useAuth } from '../AuthContext';
import { LimitUsageList } from './LimitUsageList';

/**
 * The spend limits that name one user or one model, with what each has consumed (read only).
 * The limit itself is edited on the spend limits page, reached from here with `spend-groups:manage`.
 * Renders nothing without `spend-groups:read`, so no request is made that would fail.
 */
export function TargetSpendLimits({ target }: { target: { userId: string } | { modelId: string } }) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const canRead = can('spend-groups:read');
  const canManage = can('spend-groups:manage');
  const kind = 'userId' in target ? 'user' : 'model';
  const id = 'userId' in target ? target.userId : target.modelId;
  const [entries, setEntries] = useState<SpendLimitView[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!canRead) return;
    let live = true;
    getSpendLimitsOf(target)
      .then(list => { if (live) setEntries(list.filter(e => e.origin === 'limit')); })
      .catch(e => { if (live) setError(e instanceof Error ? e.message : t('spendLimits.errors.loadFailed')); });
    return () => { live = false; };
  }, [canRead, kind, id]);

  if (!canRead) return null;
  // The other side of the limit: a user's limit may name a model too, and the reverse.
  const other = (e: SpendLimitView) => kind === 'user'
    ? (e.modelId ? t('spendLimits.target.model', { name: e.modelId }) : t('spendLimits.form.modelNone'))
    : (e.userId ? t('spendLimits.target.user', { name: e.userEmail ?? t('spendLimits.target.userUnknown') }) : t('spendLimits.form.userNone'));

  return (
    <div style={{ marginBottom: 28 }}>
      <h3 style={{ fontSize: '0.8rem', textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)', marginBottom: 4 }}>
        {t('spendLimits.linked.title')}
      </h3>
      <p className="section-desc" style={{ marginTop: 0 }}>{t(`spendLimits.linked.${kind}Desc`)}</p>
      {error && <div className="form-error" role="alert">{error}</div>}
      {entries && entries.length === 0 && <p style={{ color: 'var(--text-muted)', fontSize: '0.85rem' }}>{t('spendLimits.linked.empty')}</p>}
      {entries && entries.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead><tr><th>{t('spendLimits.list.columns.target')}</th><th>{t('spendLimits.list.columns.limits')}</th><th></th></tr></thead>
            <tbody>
              {entries.map(e => (
                <tr key={e.id}>
                  <td style={{ overflowWrap: 'anywhere' }}>{other(e)}</td>
                  <td style={{ fontSize: '0.82rem' }}>
                    <LimitUsageList limits={e.limits as Limit[]} usage={e.usage} empty={t('spendGroups.list.noLimits')} showReset />
                  </td>
                  <td>
                    {canManage && (
                      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                        <Link to={`/dashboard/spend-limits/${e.id}`} className="btn btn-sm btn-secondary" aria-label={`${t('spendLimits.linked.edit')} ${other(e)}`}>
                          <Pencil size={14} /> {t('spendLimits.linked.edit')}
                        </Link>
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
