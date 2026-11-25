import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useSearchParams } from 'react-router-dom';
import { EXAMPLE_LANGUAGES, EXAMPLE_VARIANTS, buildExample } from '@routerly/shared';
import type { ExampleLanguage, ExampleVariant } from '@routerly/shared';
import type { Router } from '../api';
import { CopyBlock } from './CopyBlock';
import { SearchableSelect } from './SearchableSelect';
import { SubTabs } from './SubTabs';

const GROUP_TITLE: React.CSSProperties = {
  fontSize: '0.8rem', textTransform: 'uppercase', letterSpacing: '0.05em',
  color: 'var(--text-muted)', marginBottom: 4,
};

/**
 * Ready-to-paste code for the gateway, per language and call kind. Router,
 * language and variant live in the query string, so a link reproduces the view.
 * The token is always a placeholder: the router comes from the token, the code
 * is the same for every router.
 */
export function IntegrationExamples({ baseUrl, routers }: { baseUrl: string; routers: Router[] }) {
  const { t } = useTranslation();
  const [params, setParams] = useSearchParams();
  const routerId = params.get('router') ?? '';
  const lang = (EXAMPLE_LANGUAGES.find(l => l.id === params.get('lang'))?.id ?? 'curl') as ExampleLanguage;
  const variant = (EXAMPLE_VARIANTS.find(v => v === params.get('variant')) ?? 'simple') as ExampleVariant;
  const router = routers.find(r => r.id === routerId);

  function set(key: string, value: string) {
    setParams(prev => {
      const next = new URLSearchParams(prev);
      if (value) next.set(key, value); else next.delete(key);
      return next;
    }, { replace: true });
  }

  const code = useMemo(
    () => buildExample(lang, variant, { baseUrl, routerName: router?.name }),
    [lang, variant, baseUrl, router?.name],
  );

  return (
    <section className="card" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div>
        <div style={GROUP_TITLE}>{t('connect.examples.title')}</div>
        <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', margin: '4px 0 0', lineHeight: 1.55 }}>
          {t('connect.examples.description')}
        </p>
      </div>
      {routers.length > 0 && (
        <SearchableSelect
          ariaLabel={t('connect.examples.router')}
          value={routerId}
          onChange={v => set('router', v)}
          options={[{ value: '', label: t('connect.examples.noRouter') }, ...routers.map(r => ({ value: r.id, label: r.name }))]}
          style={{ maxWidth: 320, fontSize: '0.85rem' }}
        />
      )}
      <SubTabs
        label={t('connect.examples.language')}
        value={lang}
        onChange={k => set('lang', k)}
        tabs={EXAMPLE_LANGUAGES.map(l => ({ key: l.id, label: l.label }))}
      />
      <SubTabs
        label={t('connect.examples.variant')}
        value={variant}
        onChange={k => set('variant', k)}
        tabs={EXAMPLE_VARIANTS.map(v => ({ key: v, label: t(`connect.examples.variants.${v}`) }))}
      />
      <CopyBlock text={code} />
      <p style={{ fontSize: '0.85rem', color: 'var(--text-secondary)', margin: 0 }}>
        {router
          ? <Link to={`/dashboard/routers/${router.id}/token`}>{t('connect.examples.tokenLink', { name: router.name })}</Link>
          : <Link to="/dashboard/routers">{t('connect.examples.routersLink')}</Link>}
      </p>
    </section>
  );
}
