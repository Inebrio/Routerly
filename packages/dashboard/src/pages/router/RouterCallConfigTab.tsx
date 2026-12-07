import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check } from 'lucide-react';
import type { CallConfig } from '@routerly/shared';
import { updateRouter, getProfiles, type RoutingProfile } from '../../api';
import { RevisionConflictNotice, isRevisionConflict } from '../../components/RevisionConflictNotice';
import { useRouter } from './RouterLayout';
import { useAuth } from '../../AuthContext';
import { CallConfigEditor, callConfigErrorMessage } from '../../components/CallConfigEditor';

/** Own tab: it decides how the model is called, not which one answers, so it does not belong with the routing policies. */
export function RouterCallConfigTab() {
  const { t } = useTranslation();
  const { router, setRouter, reloadRouter } = useRouter();
  const [conflict, setConflict] = useState(false);
  const [reloading, setReloading] = useState(false);
  const { can } = useAuth();
  const canWrite = can('router:write');
  const [value, setValue] = useState<CallConfig | undefined>(router?.callConfig);
  const [profile, setProfile] = useState<RoutingProfile | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [err, setErr] = useState('');

  const profileId = router?.routingProfileId;
  useEffect(() => { setValue(router?.callConfig); }, [router?.callConfig]);
  useEffect(() => {
    if (!profileId) { setProfile(null); return; }
    getProfiles('routing')
      .then(list => setProfile(list.find((p): p is RoutingProfile => p.kind === 'routing' && p.id === profileId) ?? null))
      .catch(() => setProfile(null));
  }, [profileId]);

  /* v8 ignore next */
  if (!router) return null;
  const dirty = JSON.stringify(value ?? null) !== JSON.stringify(router.callConfig ?? null);

  async function save() {
    /* v8 ignore next */
    if (!router) return;
    const msg = callConfigErrorMessage(t, value);
    if (msg) { setErr(msg); return; }
    setErr('');
    setSaving(true);
    try {
      const updated = await updateRouter(router.id, { revision: router.revision, name: router.name, models: router.models, ...(value !== undefined && { callConfig: value }) });
      setRouter(updated);
      setSaved(true);
      setTimeout(() => setSaved(false), 2500);
    } catch (e) {
      // The form stays as typed; the notice offers the reload (remounts this tab from the stored router).
      if (isRevisionConflict(e)) { setConflict(true); return; }
      setErr(e instanceof Error ? e.message : t('routers.callConfig.saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form noValidate onSubmit={e => { e.preventDefault(); void save(); }} style={{ maxWidth: 800 }}>
      {conflict
        ? <RevisionConflictNotice reloading={reloading} onReload={() => { setReloading(true); void reloadRouter().finally(() => setReloading(false)); }} />
        : err && <div className="form-error" style={{ marginBottom: 16 }}>{err}</div>}
      {profileId
        ? <CallConfigEditor value={profile?.callConfig} onChange={() => {}} readOnly source="profile" profileHref={`/dashboard/routers/profiles/${profileId}`} keepModelInToolLoop={router.keepModelInToolLoop === true} />
        : <CallConfigEditor value={value} onChange={v => { setValue(v); setErr(''); }} readOnly={!canWrite} usageHref={`/dashboard/usage?router=${router.id}`} keepModelInToolLoop={router.keepModelInToolLoop === true} />}
      {!profileId && canWrite && (
        <div style={{ marginTop: 16, display: 'flex', alignItems: 'center', gap: 12 }}>
          <button type="submit" className="btn btn-primary" disabled={saving || !dirty}>
            {saving ? t('routers.callConfig.saving') : t('routers.callConfig.save')}
          </button>
          {saved && <span style={{ color: 'var(--success-text)', display: 'inline-flex', alignItems: 'center', gap: 4 }}><Check size={14} />{t('routers.callConfig.saved')}</span>}
        </div>
      )}
    </form>
  );
}
