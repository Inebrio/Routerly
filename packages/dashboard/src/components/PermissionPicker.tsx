import { useTranslation } from 'react-i18next';
import { permissionArea, scopeFromPreset, type ScopePreset } from '@routerly/shared';
import { permissionLabels } from '../utils/permissionLabels';

interface Props {
  /** Permissions that may be picked (for a token: the ones its owner holds). */
  available: readonly string[];
  value: readonly string[];
  onChange: (next: string[]) => void;
  /** Quick selections: read-only / all of `available` / none. */
  presets?: boolean;
  disabled?: boolean;
}

const CHIP: React.CSSProperties = {
  display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontSize: '0.85rem', padding: '4px 10px', borderRadius: 6,
};

/**
 * Pick several permissions, grouped by area (one row per area) and named in the
 * user's words, never by key. Shared by the Roles page and the token creation
 * page; the choice is unordered, so it is a multi-select of checkboxes.
 */
export function PermissionPicker({ available, value, onChange, presets = false, disabled = false }: Props) {
  const { t } = useTranslation();
  const labels = permissionLabels(t) as Record<string, string>;
  const areas = [...new Set(available.map(permissionArea))];
  const toggle = (p: string) => onChange(value.includes(p) ? value.filter(x => x !== p) : [...value, p]);
  const preset = (p: ScopePreset) => onChange(scopeFromPreset(p, available));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      {presets && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-secondary btn-sm" disabled={disabled} onClick={() => preset('read-only')}>
            {t('permissionPicker.readOnly')}
          </button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={disabled} onClick={() => preset('full')}>
            {t('permissionPicker.all')}
          </button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={disabled || value.length === 0} onClick={() => onChange([])}>
            {t('permissionPicker.clear')}
          </button>
        </div>
      )}
      {areas.map(area => (
        <div key={area} data-testid={`perm-area-${area}`} style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
          {available.filter(p => permissionArea(p) === area).map(p => {
            const on = value.includes(p);
            return (
              <label key={p} style={{
                ...CHIP, opacity: disabled ? 0.6 : 1,
                background: on ? 'var(--primary-light, rgba(99,102,241,0.15))' : 'var(--bg-secondary)',
                border: on ? '1px solid var(--primary)' : '1px solid var(--border)',
              }}>
                <input type="checkbox" checked={on} disabled={disabled} onChange={() => toggle(p)} style={{ accentColor: 'var(--primary)' }} />
                {labels[p] ?? p}
              </label>
            );
          })}
        </div>
      ))}
    </div>
  );
}
