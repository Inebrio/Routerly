import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { RowGrid } from './RowGrid';
import { describeChanges, type ChangeContext, type FieldChange } from '../utils/configChanges';

/**
 * What a configuration write changed, one line per field: Field / Before / After, always visible, in the words of
 * the product (ROUT-1231). Names, labels and "removed" come from the lists the caller was allowed to read; a list
 * it was not allowed to read is left out and the ids show as they are. `columns` renames Before / After (e.g. the
 * Expected / Current of an undo conflict, ROUT-1232).
 */
export function ConfigChangeList({ changes, scope, models, profiles, routers, channels, columns }: { changes: FieldChange[]; columns?: [string, string] } & Pick<ChangeContext, 'scope' | 'models' | 'profiles' | 'routers' | 'channels'>) {
  const { t, i18n } = useTranslation();
  const rows = useMemo(
    () => describeChanges(changes, { t, lang: i18n.language, scope, models, profiles, routers, channels }),
    [changes, t, i18n.language, scope, models, profiles, routers, channels],
  );
  return (
    <div data-testid="config-change-list" style={{ overflowWrap: 'anywhere' }}>
      <RowGrid
        columns={[
          { label: t('audit.changes.field'), width: 'minmax(0, 1fr)' },
          { label: columns?.[0] ?? t('audit.changes.before'), width: 'minmax(0, 1.3fr)' },
          { label: columns?.[1] ?? t('audit.changes.after'), width: 'minmax(0, 1.3fr)' },
        ]}
        rows={rows.map(r => ({ key: r.key, cells: [<strong key="f">{r.field}</strong>, r.before, r.after] }))}
        emptyTitle={t('audit.changes.none')}
      />
    </div>
  );
}
