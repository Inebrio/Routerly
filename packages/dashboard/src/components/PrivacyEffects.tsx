import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import type { RouterPrivacyDiagnostics } from '@routerly/shared';
import { getRouters, getRouterPrivacy, getModels } from '../api';

interface Row { routerId: string; routerName: string; modelId: string; eligible: boolean; reasons: string[] }

/** Which routers with privacy requirements accept (or exclude) the given models, from the saved declaration. */
export function PrivacyEffects({ modelIds: given, connectionId }: { modelIds?: string[]; connectionId?: string }) {
  const { t } = useTranslation();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [anyActive, setAnyActive] = useState(false);
  const [error, setError] = useState('');
  const key = `${connectionId ?? ''}#${(given ?? []).join('|')}`;

  useEffect(() => {
    let live = true;
    (async () => {
      // A connection stands for every model that uses it.
      const modelIds = given ?? (await getModels()).filter(m => m.connectionId === connectionId).map(m => m.id);
      const routers = await getRouters();
      const diags: Array<[typeof routers[number], RouterPrivacyDiagnostics]> = await Promise.all(
        routers.map(async r => [r, await getRouterPrivacy(r.id)] as [typeof routers[number], RouterPrivacyDiagnostics]));
      if (!live) return;
      const active = diags.filter(([, d]) => d.requirements.active);
      setAnyActive(active.length > 0);
      setRows(active.flatMap(([r, d]) => d.destinations
        .filter(x => modelIds.includes(x.modelId))
        .map(x => ({ routerId: r.id, routerName: r.name, modelId: x.modelId, eligible: x.eligible, reasons: x.reasons }))));
    })().catch(() => { if (live) setError(t('privacy.effects.loadFailed')); });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  if (error) return <div className="form-error" role="alert">{error}</div>;
  if (!rows) return null;
  return (
    <div data-testid="privacy-effects" style={{ marginTop: 12 }}>
      <div style={{ fontSize: '0.8rem', fontWeight: 600 }}>{t('privacy.effects.title')}</div>
      <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', margin: '2px 0 6px' }}>{t('privacy.effects.hint')}</p>
      {!anyActive ? <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>{t('privacy.effects.none')}</div>
        : rows.length === 0 ? <div style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>{t('privacy.effects.notUsed')}</div>
        : rows.map(r => (
          <div key={`${r.routerId}-${r.modelId}`} style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: '0.82rem', padding: '3px 0', flexWrap: 'wrap' }}>
            <strong>{r.routerName}</strong>
            {(given?.length ?? 2) > 1 && <span style={{ fontFamily: 'monospace', color: 'var(--text-muted)' }}>{r.modelId}</span>}
            <span className={`badge ${r.eligible ? 'badge-success' : 'badge-error'}`}>{t(r.eligible ? 'privacy.effects.eligible' : 'privacy.effects.excluded')}</span>
            {r.reasons.map(x => <span key={x} style={{ color: 'var(--text-muted)' }}>{t(`privacy.reason.${x}`)}</span>)}
            <Link to={`/dashboard/routers/${encodeURIComponent(r.routerId)}/routing`}>{t('privacy.effects.open')}</Link>
          </div>
        ))}
    </div>
  );
}
