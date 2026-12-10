import { useEffect, useState } from 'react';
import { useFieldErrors } from '../hooks/useFieldErrors';
import { ProviderLogo } from '../components/ProviderLogo';
import { useTranslation, Trans } from 'react-i18next';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Save, ShieldOff, X } from 'lucide-react';
import { providersConf, suggestConnectionLabel, isQuotaModel, CATALOG_SYNC_DEFAULT_OFF, type ConnectionQuota, type PrivacyMetadata } from '@routerly/shared';
import {
  getConnections, createConnection, updateConnection, getProviderDescriptors, getConnectionQuota, testOpenAIOAuth,
  type ProviderDescriptor,
} from '../api';
import DecisionEgressNotice from '../components/DecisionEgressNotice';
import { useAuth } from '../AuthContext';
import {
  ConnectionCredentialsFields, emptyCredentialValues, type CredentialValues, oauthTokenBlocksSave,
} from '../components/ConnectionCredentialsFields';
import { OpenAILoginPanel } from '../components/OpenAILoginPanel';
import { GithubCopilotAuth } from '../components/GithubCopilotAuth';
import { QuotaSourcesEditor, quotaAlertsInvalid, quotaForSave, quotaProviderInvalid, quotaSourcesInvalid } from '../components/QuotaSourcesEditor';
import { ReadOnlyContext } from '../components/readOnlyContext';
import { PrivacyEffects } from '../components/PrivacyEffects';
import { PrivacyMetadataEditor, privacyForSave, privacyMetadataInvalid } from '../components/PrivacyMetadataEditor';
import { TriStateToggle, type TriState } from '../components/TriStateToggle';
import { QuotaCostFields, quotaCostDraft, readQuotaCost } from '../components/QuotaCostFields';

/**
 * The endpoint a provider is reached at unless the account overrides it. Read from the
 * bundled provider list rather than the catalog API so the prefill also works for an
 * operator who may manage connections but not read models (T204). Providers that have no
 * fixed address (custom, the cloud ones, the web ones) return an empty string.
 */
function defaultEndpoint(providerId: string): string {
  return (providersConf as Record<string, { endpoint?: string }>)[providerId]?.endpoint ?? '';
}

/**
 * How the account behind a provider is obtained. That is the first thing an operator knows
 * ("I have an API key", "I pay for a Claude plan", "it runs on my own box"), so the picker
 * shows every provider at once under those headings instead of hiding them in a dropdown.
 *
 * The support level already separates the subscription and browser-session providers. The
 * cloud and self-hosted sets are named here because both are "native" support: the level says
 * how well Routerly speaks to the provider, not what an operator has to bring to use it.
 */
const CLOUD_PROVIDERS = new Set(['azure-openai', 'bedrock', 'vertex']);
const SELF_HOSTED_PROVIDERS = new Set(['ollama', 'custom', 'omniroute']);
const PROVIDER_GROUPS = ['directApi', 'cloudPlatform', 'subscription', 'browserSession', 'selfHosted'] as const;

function providerGroup(p: ProviderDescriptor): typeof PROVIDER_GROUPS[number] {
  if (p.supportLevel === 'oauth') return 'subscription';
  if (p.supportLevel === 'web') return 'browserSession';
  if (CLOUD_PROVIDERS.has(p.id)) return 'cloudPlatform';
  if (SELF_HOSTED_PROVIDERS.has(p.id)) return 'selfHosted';
  return 'directApi';
}

/** Dedicated page: create (`/connections/new`) or edit (`/connections/:id/edit`). Back goes to the connection, or the list. */
export function ConnectionFormPage() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const params = useParams<{ id?: string }>();
  const id = params.id;
  const isEditing = Boolean(id);
  const { can } = useAuth();

  const [providers, setProviders] = useState<ProviderDescriptor[]>([]);
  const [providerId, setProviderId] = useState('');
  const [providerName, setProviderName] = useState('');
  const [label, setLabel] = useState('');
  const [takenLabels, setTakenLabels] = useState<string[]>([]);
  const [enabled, setEnabled] = useState(true);
  // null = not touched: follow the provider default (self-hosted/deployment-defined ones start off).
  const [catalogSyncChoice, setCatalogSyncChoice] = useState<boolean | null>(null);
  const catalogSync = catalogSyncChoice ?? !(CATALOG_SYNC_DEFAULT_OFF as readonly string[]).includes(providerId);
  const [values, setValues] = useState<CredentialValues>(emptyCredentialValues());
  const fields = useFieldErrors();
  // github-copilot: id of the finished device authorization; the token stays in the service.
  const [authorizationId, setAuthorizationId] = useState('');
  const [oauthTest, setOauthTest] = useState<{ status: 'idle' | 'testing' | 'ok' | 'error'; msg?: string }>({ status: 'idle' });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  // undefined until the operator touches the editor: then a save keeps the stored value.
  const [privacy, setPrivacy] = useState<PrivacyMetadata | undefined>(undefined);
  const [quota, setQuota] = useState<ConnectionQuota | undefined>(undefined);
  // What the server says of the saved connection (ROUT-1371); null = not read or not readable.
  const [savedRead, setSavedRead] = useState<{ providerId: string; endpoint: string; supported: boolean | undefined } | null>(null);
  // Explicit quota flag (ROUT-1059): undefined = decided by the provider and the declared windows.
  const [quotaBased, setQuotaBased] = useState<TriState>(undefined);
  // Equivalent price compared by Cheapest (ROUT-1061): empty fields = the public price of each model.
  const [quotaCost, setQuotaCost] = useState(quotaCostDraft());
  const [quotaCostStored, setQuotaCostStored] = useState(false);
  const [quotaCostAttempt, setQuotaCostAttempt] = useState(0);
  const canManage = can('connections:manage');
  // Creating needs manage: a read-only role has nothing to look at in an empty create form.
  const createDenied = !isEditing && !canManage;

  useEffect(() => {
    if (createDenied) return;
    async function init() {
      setLoading(true);
      setErr('');
      try {
        // Connections are read even when creating: the names already taken are what the
        // suggested name has to avoid.
        const [descriptors, connections] = await Promise.all([getProviderDescriptors(), getConnections()]);
        setProviders(descriptors);
        setTakenLabels(connections.filter(c => c.id !== id).map(c => c.label));
        if (isEditing && id) {
          const conn = connections.find(c => c.id === id);
          if (conn) {
            setProviderId(conn.providerId);
            setProviderName(conn.providerName ?? '');
            setLabel(conn.label);
            setEnabled(conn.enabled);
            setPrivacy(conn.privacy);
            setQuota(conn.quota);
            getConnectionQuota(id)
              .then(r => r.providerRead?.supported).catch(() => undefined)
              .then(supported => setSavedRead({ providerId: conn.providerId, endpoint: conn.endpoint ?? '', supported }));
            setQuotaBased(conn.quotaBased);
            setQuotaCost(quotaCostDraft(conn.quotaCost));
            setQuotaCostStored(conn.quotaCost !== undefined);
            setCatalogSyncChoice(conn.catalogSync ?? false);
            const c = conn.credentials ?? {};
            setValues({
              ...emptyCredentialValues(),
              endpoint: conn.endpoint ?? '',
              // Non-secret cloud fields returned by the server; secrets stay blank (keep existing).
              awsAccessKeyId: c.awsAccessKeyId ?? '',
              awsRegion: c.awsRegion ?? '',
              azureResourceName: c.azureResourceName ?? '',
              azureDeploymentId: c.azureDeploymentId ?? '',
              azureApiVersion: c.azureApiVersion ?? '',
              vertexProjectId: c.vertexProjectId ?? '',
              vertexLocation: c.vertexLocation ?? '',
            });
          } else {
            setErr(t('connections.form.errors.notFound'));
          }
        } else {
          const first = descriptors[0]?.id ?? '';
          setProviderId(first);
          setValues(v => ({ ...v, endpoint: defaultEndpoint(first) }));
        }
      } catch (e) {
        setErr(e instanceof Error ? e.message : t('connections.form.errors.loadFailed'));
      } finally {
        setLoading(false);
      }
    }
    init();
  }, [id, isEditing, createDenied]);

  async function handleTestOAuth() {
    setOauthTest({ status: 'testing' });
    try {
      const res = await testOpenAIOAuth(values.apiKey || undefined, values.apiKey ? undefined : id);
      if (res.ok) {
        const expStr = res.expiresAt ? new Date(res.expiresAt).toLocaleString() : t('connections.form.oauth.unknown');
        setOauthTest({ status: 'ok', msg: t('connections.form.oauth.accountExpires', { account: res.accountId, expires: expStr }) });
      } else {
        setOauthTest({ status: 'error', msg: res.error ?? t('connections.form.oauth.unknownError') });
      }
    } catch (e) {
      setOauthTest({ status: 'error', msg: e instanceof Error ? e.message : String(e) });
    }
  }

  // Models loaded from the catalog arrive disabled: take the operator to them, filtered to this connection.
  function afterLoad(connectionId: string, loaded: number): boolean {
    if (loaded === 0 || !can('model:read')) return false;
    navigate(`/dashboard/models?connection=${encodeURIComponent(connectionId)}&loaded=${loaded}`);
    return true;
  }

  async function handleSave() {
    // A token with a space inside is not sent: the field says why (ROUT-935).
    if (oauthTokenBlocksSave(providerId, values.apiKey)) return;
    fields.reset();
    if (quotaSourcesInvalid(quota)) {
      setErr(t(quotaAlertsInvalid(quota) ? 'connections.form.quota.alerts.invalid'
        : quotaProviderInvalid(quota) ? 'connections.form.quota.provider.invalid' : 'connections.form.quota.limitRequired'));
      return;
    }
    if (privacyMetadataInvalid(privacy)) { setErr(t('privacy.errors.invalid')); return; }
    const equivalent = readQuotaCost(quotaCost);
    if (Object.keys(equivalent.problems).length > 0) {
      setQuotaCostAttempt(n => n + 1);
      setErr(t('connections.form.quotaCost.errors.invalid'));
      return;
    }
    setSaving(true);
    setErr('');
    const credentials: Record<string, string> = {
      ...(values.apiKey ? { apiKey: values.apiKey } : {}),
      ...(providerId === 'github-copilot' && authorizationId ? { authorizationId } : {}),
      ...(values.cfClearance ? { cfClearance: values.cfClearance } : {}),
      ...(values.azureResourceName ? { azureResourceName: values.azureResourceName } : {}),
      ...(values.azureDeploymentId ? { azureDeploymentId: values.azureDeploymentId } : {}),
      ...(values.azureApiVersion ? { azureApiVersion: values.azureApiVersion } : {}),
      ...(values.awsRegion ? { awsRegion: values.awsRegion } : {}),
      ...(values.awsAccessKeyId ? { awsAccessKeyId: values.awsAccessKeyId } : {}),
      ...(values.awsSecretAccessKey ? { awsSecretAccessKey: values.awsSecretAccessKey } : {}),
      ...(values.awsSessionToken ? { awsSessionToken: values.awsSessionToken } : {}),
      ...(values.vertexProjectId ? { vertexProjectId: values.vertexProjectId } : {}),
      ...(values.vertexLocation ? { vertexLocation: values.vertexLocation } : {}),
      ...(values.vertexServiceAccountKey ? { vertexServiceAccountKey: values.vertexServiceAccountKey } : {}),
    };
    try {
      // Only a custom connection carries an upstream name; a named provider is its own name.
      const upstream = providerId === 'custom' ? providerName.trim() : '';
      if (isEditing && id) {
        const patch: Parameters<typeof updateConnection>[1] = {
          providerId,
          providerName: upstream,
          // Blank means "name it after the provider": the server generates the same slug
          // the field previews.
          label: label.trim(),
          ...(values.endpoint ? { endpoint: values.endpoint } : {}),
          enabled,
          privacy: privacyForSave(privacy),
          quota: quotaForSave(quota),
          quotaBased: quotaBased ?? null,
          quotaCost: equivalent.cost,
          catalogSync,
        };
        if (Object.keys(credentials).length > 0) patch.credentials = credentials;
        const updated = await updateConnection(id, patch);
        if (afterLoad(id, updated.sync?.added.length ?? 0)) return;
        navigate(`/dashboard/connections/${encodeURIComponent(id!)}`);
      } else {
        const created = await createConnection({
          providerId,
          ...(upstream ? { providerName: upstream } : {}),
          // Blank means "name it after the provider": the server generates the same slug
          // the field previews.
          label: label.trim(),
          ...(values.endpoint ? { endpoint: values.endpoint } : {}),
          enabled,
          catalogSync,
          credentials,
          ...(privacyForSave(privacy) ? { privacy: privacyForSave(privacy)! } : {}),
          ...(quotaForSave(quota) ? { quota: quotaForSave(quota)! } : {}),
          ...(quotaBased !== undefined ? { quotaBased } : {}),
          ...(equivalent.cost ? { quotaCost: equivalent.cost } : {}),
        });
        if (afterLoad(created.id, created.sync?.added.length ?? 0)) return;
        navigate(`/dashboard/connections/${encodeURIComponent(created.id)}`);
      }
    } catch (e) {
      // The token field carries its own server message; anything else goes to the page.
      if (!fields.fromError(e).includes('credentials.apiKey')) {
        setErr(e instanceof Error ? e.message : (isEditing ? t('connections.form.errors.updateFailed') : t('connections.form.errors.createFailed')));
      }
      setSaving(false);
    }
  }

  // Provider read: the server answers for the saved connection; for what is being typed, the provider's descriptor,
  // unless the address is not the provider's own (the answer comes after saving).
  const saved = savedRead && savedRead.providerId === providerId && savedRead.endpoint === values.endpoint ? savedRead : null;
  const customAddress = !saved && !!values.endpoint.trim() && values.endpoint.trim() !== defaultEndpoint(providerId);
  const providerSupported = saved ? saved.supported
    : isEditing && !savedRead ? undefined
    : customAddress ? undefined : providers.find(p => p.id === providerId)?.quotaRead;

  // Offered on a connection that draws on a quota as the form stands now; a stored or typed value stays reachable.
  const showQuotaCost = quotaCostStored || quotaCost.input !== '' || quotaCost.output !== ''
    || isQuotaModel({ providerId, quotaBased, quota: quotaForSave(quota) ?? undefined } as Parameters<typeof isQuotaModel>[0]);

  const backTo = id ? `/dashboard/connections/${encodeURIComponent(id)}` : '/dashboard/connections';
  const goBack = () => navigate(backTo);

  // The exact name the server would generate, so a blank field is a preview and not a guess.
  const suggestedLabel = suggestConnectionLabel(
    providerId,
    providerId === 'custom' ? providerName.trim() || undefined : undefined,
    takenLabels,
  );

  const enabledToggle = (
    <label htmlFor="conn-enabled" style={{
      display: 'inline-flex', alignItems: 'center', gap: 8, cursor: 'pointer',
      fontSize: '0.85rem', color: 'var(--text-secondary)', marginBottom: 0,
    }}>
      <input type="checkbox" id="conn-enabled" checked={enabled} disabled={!canManage}
        onChange={e => setEnabled(e.target.checked)} style={{ width: 16, height: 16, cursor: 'pointer' }} />
      {t('connections.form.enabled')}
    </label>
  );

  if (createDenied) {
    return (
      <div className="empty-state">
        <ShieldOff size={40} />
        <p>{can('connections:read') ? t('connections.form.createNoPermission') : t('connections.list.noPermission')}</p>
      </div>
    );
  }

  if (loading) {
    return (
      <div className="page-body">
        <div className="loading-center"><div className="spinner" /></div>
      </div>
    );
  }

  return (
    <>
      <div className="page-header">
        <button className="btn-icon" onClick={goBack} style={{ marginBottom: 16, display: 'inline-flex', padding: 4, width: 'fit-content' }}>
          <ArrowLeft size={16} /><span style={{ marginLeft: 6, fontSize: '0.8rem', fontWeight: 500 }}>{t('connections.form.backToConnections')}</span>
        </button>
        {/* Same width as the form below, so the toggle sits over the form column
            instead of drifting to the far edge of the page. */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16, maxWidth: 800 }}>
          <h1>{isEditing ? t('connections.form.editTitle') : t('connections.form.addTitle')}</h1>
          {/* Whether the connection is live is a property of the whole page, not one more
              field to fill in, so it sits by the title instead of mid-form. */}
          {enabledToggle}
        </div>
        <p>{isEditing ? t('connections.form.editSubtitle') : t('connections.form.addSubtitle')}</p>
      </div>

      <div className="page-body">
        <form onSubmit={e => { e.preventDefault(); handleSave(); }} autoComplete="off" style={{ maxWidth: 800 }}>
          {!canManage && <div className="form-note" role="note">{t('common.readOnlyNotice', { permission: 'connections:manage' })}</div>}
          <fieldset className="form-lock" disabled={!canManage}>

          <div className="form-section">
            <h3 className="section-title">{t('connections.form.sectionTitle')}</h3>
            <p className="section-desc">{t('connections.form.sectionDesc')}</p>

            <div className="form-group">
              <label className="form-label">{t('connections.form.provider')}</label>
              {PROVIDER_GROUPS.map(group => {
                const inGroup = providers.filter(p => providerGroup(p) === group);
                if (inGroup.length === 0) return null;
                const groupLabel = t(`connections.form.groups.${group}`);
                return (
                  <div key={group} className="provider-group">
                    <div className="provider-group-title">{groupLabel}</div>
                    <div className="provider-grid" role="group" aria-label={groupLabel}>
                      {inGroup.map(p => (
                        <button key={p.id} type="button" className="provider-tile"
                          aria-pressed={p.id === providerId}
                          onClick={() => {
                            setProviderId(p.id);
                            // Picking a provider carries its address with it, the way the model form
                            // has always done it: an endpoint left over from the previous provider
                            // would point the account at the wrong API (T204).
                            setValues(v => ({ ...v, endpoint: defaultEndpoint(p.id) }));
                          }}>
                          <ProviderLogo id={p.id} label={p.label} size={22} />
                          <span>{p.label}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>

            {providerId === 'custom' && (
              <div className="form-group">
                <label className="form-label" htmlFor="conn-provider-name">
                  {t('connections.form.upstreamProvider.label')} <span style={{ color: 'var(--text-muted)', fontWeight: 400 }}>{t('connections.form.upstreamProvider.hintLabel')}</span>
                </label>
                <input id="conn-provider-name" className="form-input"
                  value={providerName} onChange={e => setProviderName(e.target.value)}
                  placeholder={t('connections.form.upstreamProvider.placeholder')} required />
                <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 4 }}>
                  <Trans i18nKey="connections.form.upstreamProvider.description" components={{ code: <code style={{ fontSize: '0.72rem' }} /> }} />
                </div>
              </div>
            )}

            <div className="form-group">
              <label className="form-label" htmlFor="conn-name">{t('connections.form.name.label')}</label>
              <input id="conn-name" className="form-input" placeholder={suggestedLabel}
                value={label} onChange={e => setLabel(e.target.value)} />
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 4 }}>
                <Trans i18nKey="connections.form.name.hint" values={{ suggested: suggestedLabel }} components={{ code: <code style={{ fontSize: '0.72rem' }} /> }} />
              </div>
            </div>

            {providerId === 'openai-oauth' && (
              <>
                <OpenAILoginPanel label={label || undefined} connectionId={id} onConnected={() => navigate('/dashboard/connections')} />
                <h4 className="section-title" style={{ marginTop: 16 }}>{t('connections.form.oauth.importTitle')}</h4>
                <p className="section-desc">{t('connections.form.oauth.importDesc')}</p>
              </>
            )}
            <ConnectionCredentialsFields
              provider={providerId}
              values={values}
              onChange={patch => setValues(v => ({ ...v, ...patch }))}
              editing={isEditing}
              endpointRequired={false}
              tokenError={fields.errors['credentials.apiKey']}
              oauthTest={providerId === 'openai-oauth'
                ? { status: oauthTest.status, msg: oauthTest.msg, onTest: handleTestOAuth }
                : undefined}
              credential={providerId === 'github-copilot'
                ? <GithubCopilotAuth key={id ?? 'new'} editing={isEditing} canManage={canManage} onAuthorized={setAuthorizationId} />
                : undefined}
            />
            {providers.find(d => d.id === providerId)?.protocol === 'decision' && <DecisionEgressNotice />}
            {isEditing && providerId !== 'github-copilot' && (
              <p className="section-desc" style={{ marginTop: 4 }}>{t('connections.form.credentialsBlankHint')}</p>
            )}

            <div className="form-group">
              <label htmlFor="conn-catalog-sync" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, cursor: 'pointer', fontSize: '0.85rem', marginBottom: 0 }}>
                <input type="checkbox" id="conn-catalog-sync" checked={catalogSync}
                  onChange={e => setCatalogSyncChoice(e.target.checked)} style={{ width: 16, height: 16, cursor: 'pointer' }} />
                {t('connections.form.catalogSync.label')}
              </label>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 4 }}>{t('connections.form.catalogSync.hint')}</div>
            </div>

            <div className="form-group">
              <span className="form-label">{t('connections.form.quotaBased.label')}</span>
              <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginBottom: 6 }}>{t('connections.form.quotaBased.hint')}</div>
              <TriStateToggle
                label={t('connections.form.quotaBased.label')}
                labels={{ unset: t('connections.form.quotaBased.auto'), yes: t('connections.form.quotaBased.yes'), no: t('connections.form.quotaBased.no') }}
                value={quotaBased}
                onChange={setQuotaBased}
              />
            </div>

            {showQuotaCost && (
              <QuotaCostFields
                value={quotaCost}
                onChange={(next, path) => { setQuotaCost(next); fields.clear(path); fields.clear('quotaCost'); }}
                stored={quotaCostStored}
                attempt={quotaCostAttempt}
                serverErrors={fields.errors}
                readOnly={!canManage}
              />
            )}
          </div>

          <div className="form-section">
            <ReadOnlyContext.Provider value={!canManage}>
              <QuotaSourcesEditor value={quota} onChange={setQuota} readOnly={!canManage} serverErrors={fields.errors}
                dependsOnAddress={customAddress} {...(providerSupported === undefined ? {} : { providerSupported })}
                {...(isEditing && id ? { connectionId: id } : {})} />
            </ReadOnlyContext.Provider>
            {isEditing && id && (
              <div className="form-note" style={{ marginTop: 16, marginBottom: 0 }}>
                <Trans i18nKey="connections.form.quota.readingsMoved" components={{ pageLink: <Link to={`/dashboard/connections/${encodeURIComponent(id)}`} className="inline-link" /> }} />
              </div>
            )}
          </div>

          <div className="form-section">
            <PrivacyMetadataEditor value={privacy} onChange={setPrivacy} readOnly={!canManage} />
            {isEditing && id && <PrivacyEffects connectionId={id} />}
          </div>

          </fieldset>

          {/* Next to the save button: at the top of a long form a failed save looked like nothing happened. */}
          {err && <div className="form-error" role="alert" style={{ marginTop: 24 }}>{err}</div>}
          <div style={{ display: 'flex', gap: 8 }}>
            {canManage && <button type="submit" className="btn btn-primary" disabled={saving || oauthTokenBlocksSave(providerId, values.apiKey)
              || (providerId === 'github-copilot' && !isEditing && !authorizationId) || (providerId === 'openai-oauth' && !isEditing && !values.apiKey)}>
              {saving ? <span className="spinner" /> : <><Save size={14} /> {isEditing ? t('connections.form.save') : t('connections.form.create')}</>}
            </button>}
            <button type="button" className="btn btn-secondary" onClick={goBack}>
              <X size={14} /> {t('connections.form.cancel')}
            </button>
          </div>
        </form>
      </div>
    </>
  );
}
