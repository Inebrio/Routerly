import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Download, ShieldOff, Upload } from 'lucide-react';
import {
  CONFIG_EXPORT_SECTIONS, CONFIG_IMPORT_MAX_BYTES, CONFIG_PASSPHRASE_MIN_LENGTH, CONFIG_SECTION_PERMISSION, configPassphraseLength,
  type ConfigExportSection,
} from '@routerly/shared';
import type { TFunction } from 'i18next';
import { exportConfig, type ApiError } from '../api';
import { useAuth } from '../AuthContext';
import { Checkbox } from '../components/Checkbox';
import { Toggle } from '../components/Toggle';
import { FormField } from '../components/FormField';

/** A refusal of the export or import routes in the user's words; the service's own sentence only when there is none. */
export function transferError(t: TFunction, e: unknown): string {
  const { status, code, fields = [], message } = e as ApiError;
  const state = (key: string, values?: Record<string, unknown>) => t(`settings.transfer.state.${key}`, values ?? {});
  /** `<prefix>.<name>` of each refused field: a section, a connection id. */
  const names = (prefix: string) => fields.map(f => f.path).filter(p => p.startsWith(prefix)).map(p => p.slice(prefix.length));
  if (status === 413) return state('tooLarge', { size: CONFIG_IMPORT_MAX_BYTES / 1024 / 1024 });
  if (status === 429) return state('busy');
  if (code === 'config_import_bad_passphrase') return state('badPassphrase');
  if (code === 'config_import_unsupported') return state('unsupported');
  if (code === 'config_backup_failed') return state('backupFailed');
  if (code === 'config_credential_unreadable') return state('credentialUnreadable', { id: names('connections.').join(', ') });
  if (code === 'validation_failed' && fields.length > 0) return state('broken', { fields: fields.map(f => f.path).join(', ') });
  const unreadable = [...names('document.sections.'), ...names('sections.')];
  if (status === 403 && unreadable.length > 0) return state('forbidden', { sections: unreadable.map(s => t(`settings.transfer.sections.${s}`)).join(', ') });
  return message;
}

function ExportSection() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const readable = CONFIG_EXPORT_SECTIONS.filter(s => can(CONFIG_SECTION_PERMISSION[s]));
  const [left, setLeft] = useState<ConfigExportSection[]>([]);
  const [tokens, setTokens] = useState(false);
  const [credentials, setCredentials] = useState(false);
  const [passphrase, setPassphrase] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [file, setFile] = useState('');

  const sections = readable.filter(s => !left.includes(s));
  const canSecrets = can('config:secrets');
  // A switch exists only while a section it applies to is chosen: what is not shown is never sent.
  const tokensShown = canSecrets && (sections.includes('routers') || sections.includes('experiments'));
  const credentialsShown = canSecrets && sections.includes('connections');
  const includeTokens = tokensShown && tokens;
  const includeCredentials = credentialsShown && credentials;
  const secrets = includeTokens || includeCredentials;
  const short = configPassphraseLength(passphrase) < CONFIG_PASSPHRASE_MIN_LENGTH;
  const differ = passphrase.normalize('NFC') !== confirm.normalize('NFC');
  const ready = sections.length > 0 && !busy && (!secrets || (!short && !differ));

  async function download(e: React.FormEvent) {
    e.preventDefault();
    if (!ready) return;
    setBusy(true); setError(''); setFile('');
    try {
      const doc = await exportConfig({
        sections,
        ...(includeTokens ? { includeTokens } : {}),
        ...(includeCredentials ? { includeCredentials } : {}),
        ...(secrets ? { passphrase } : {}),
      });
      const name = `routerly-config-${doc.exportedAt.slice(0, 10)}.json`;
      const url = URL.createObjectURL(new Blob([JSON.stringify(doc, null, 2)], { type: 'application/json' }));
      Object.assign(document.createElement('a'), { href: url, download: name }).click();
      URL.revokeObjectURL(url);
      setPassphrase(''); setConfirm(''); setFile(name);
    } catch (err) { setError(transferError(t, err)); }
    finally { setBusy(false); }
  }

  const k = 'settings.transfer.export';
  const min = CONFIG_PASSPHRASE_MIN_LENGTH;
  return (
    <form onSubmit={download} style={{ display: 'flex', flexDirection: 'column', gap: 16, alignItems: 'flex-start' }}>
      <div style={{ alignSelf: 'stretch' }}>
        <h3 className="section-title" style={{ marginBottom: 8 }}>{t(`${k}.title`)}</h3>
        <p style={{ color: 'var(--text-secondary)', fontSize: '0.875rem', margin: 0 }}>{t(`${k}.intro`)}</p>
      </div>
      {readable.length === 0 ? <div className="form-note" role="note">{t(`${k}.noSections`)}</div> : (
        <fieldset className="checkbox-group">
          <legend>{t(`${k}.sections`)}</legend>
          {readable.map(s => (
            <Checkbox key={s} checked={!left.includes(s)} label={t(`settings.transfer.sections.${s}`)}
              onChange={on => { setLeft(on ? left.filter(x => x !== s) : [...left, s]); setFile(''); }} />
          ))}
        </fieldset>
      )}
      {(tokensShown || credentialsShown) && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {tokensShown && <Toggle checked={tokens} onChange={setTokens} label={t(`${k}.tokens`)} />}
          {credentialsShown && <Toggle checked={credentials} onChange={setCredentials} label={t(`${k}.credentials`)} />}
          <p className="form-hint" style={{ margin: 0 }}>{t(`${k}.secretsHint`)}</p>
        </div>
      )}
      {secrets && (
        <div style={{ width: '100%', maxWidth: 420 }}>
          <FormField label={t(`${k}.passphrase`)} hint={t(`${k}.passphraseHint`, { min })} error={passphrase && short ? t(`${k}.tooShort`, { min }) : undefined}>
            <input type="password" autoComplete="new-password" className="form-input" value={passphrase} onChange={e => setPassphrase(e.target.value)} />
          </FormField>
          <FormField label={t(`${k}.confirm`)} error={confirm && differ ? t(`${k}.mismatch`) : undefined}>
            <input type="password" autoComplete="new-password" className="form-input" value={confirm} onChange={e => setConfirm(e.target.value)} />
          </FormField>
        </div>
      )}
      {error && <div className="form-error" role="alert" style={{ margin: 0 }}>{error}</div>}
      <button type="submit" className="btn btn-primary" disabled={!ready}>
        {busy ? <div className="spinner" style={{ width: 14, height: 14 }} /> : <Download size={15} />} {t(`${k}.download`)}
      </button>
      {file && <p role="status" className="form-hint" style={{ margin: 0 }}>{t(`${k}.done`, { name: file })}</p>}
    </form>
  );
}

/** Settings › Export and import: the export is here, the import has its own page. */
export function ConfigTransferTab() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const canExport = can('config:export');
  const canImport = can('config:import');
  if (!canExport && !canImport) return <div className="empty-state"><ShieldOff size={40} /><p>{t('settings.transfer.noPermission')}</p></div>;
  return (
    <div style={{ maxWidth: 760 }}>
      {/* Both blocks are divs: `.form-section` drops the top rule of the first div only. */}
      {canExport && <div className="form-section"><ExportSection /></div>}
      {canImport && (
        <div className="form-section" style={{ display: 'flex', flexDirection: 'column', gap: 16, alignItems: 'flex-start' }}>
          <div style={{ alignSelf: 'stretch' }}>
            <h3 className="section-title" style={{ marginBottom: 8 }}>{t('settings.transfer.import.title')}</h3>
            <p style={{ color: 'var(--text-secondary)', fontSize: '0.875rem', margin: 0 }}>{t('settings.transfer.import.intro')}</p>
          </div>
          <Link to="/dashboard/settings/transfer/import" className="btn btn-secondary"><Upload size={15} /> {t('settings.transfer.import.open')}</Link>
        </div>
      )}
    </div>
  );
}
