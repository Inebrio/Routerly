import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getUsers, type User } from '../api';
import { useAuth } from '../AuthContext';
import { SearchableSelect, type SelectOption } from './SearchableSelect';

/**
 * The user a token is assigned to (ROUT-1359): the user's limits count the calls made with it, on every router.
 * `writable` is the permission of the token form; choosing also takes `user:read`, without which the
 * list is never requested and the saved user is shown by its id, read-only.
 */
export function TokenUserField({ value, onChange, writable, passthrough }: {
  value: string;
  onChange: (userId: string) => void;
  writable: boolean;
  /** Passthrough routers apply no user limits: the field says so. */
  passthrough?: boolean;
}) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const canUsers = can('user:read');
  const [users, setUsers] = useState<User[]>([]);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!canUsers) return;
    getUsers().then(setUsers).catch(e => setError(e instanceof Error ? e.message : t('tokenUser.loadFailed')));
  }, [canUsers]);

  const options: SelectOption[] = users.map(u => ({ value: u.id, label: u.email }));
  // The saved user stays visible by name even when the list is not readable or no longer has it.
  if (value && !options.some(o => o.value === value)) options.unshift({ value, label: canUsers && users.length ? t('spendLimits.target.userUnknown') : value });
  const editable = writable && canUsers;

  return (
    <div className="form-group">
      <label className="form-label">{t('tokenUser.label')}</label>
      <SearchableSelect options={options} value={value} clearable={editable} disabled={!editable} ariaLabel={t('tokenUser.label')}
        placeholder={t('tokenUser.none')} onChange={onChange} />
      {error && <div className="form-error" role="alert">{error}</div>}
      <small style={{ color: 'var(--text-muted)' }}>
        {writable && !canUsers ? t('spendLimits.form.needsPermission', { permission: 'user:read' })
          : t('tokenUser.hint')}
      </small>
      {passthrough && <small style={{ color: 'var(--text-muted)', display: 'block' }}>{t('spendLimits.form.passthrough')}</small>}
    </div>
  );
}
