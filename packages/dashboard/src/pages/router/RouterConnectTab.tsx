import React, { useEffect, useState } from 'react';
import { useTranslation, Trans } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Plug } from 'lucide-react';
import { getSettings } from '../../api';
import { useAuth } from '../../AuthContext';
import { useRouter } from './RouterLayout';
import { SearchableSelect } from '../../components/SearchableSelect';
import { CopyBlock } from '../../components/CopyBlock';
import { AUTO_MODEL, PLACEHOLDER_TOKEN } from '../connectShared';

const SECTION_TITLE: React.CSSProperties = {
  fontSize: '0.8rem', textTransform: 'uppercase', letterSpacing: '0.05em',
  color: 'var(--text-muted)', marginBottom: 6,
};

const SECTION_TEXT: React.CSSProperties = {
  fontSize: '0.85rem', color: 'var(--text-secondary)', margin: '0 0 10px', lineHeight: 1.55,
};

// «How to connect» of one router: SDK snippets with its endpoint. Own tab so
// General holds settings only.
export function RouterConnectTab() {
  const { t } = useTranslation();
  const { router } = useRouter();
  const [endpointOptions, setEndpointOptions] = useState<string[]>([]);
  const [selectedEndpoint, setSelectedEndpoint] = useState<string>('');

  // publicUrl + local addresses need settings:read; without it the snippets use window.location.origin.
  const { can } = useAuth();
  const canReadSettings = can('settings:read');
  useEffect(() => {
    if (!canReadSettings) return;
    getSettings().then(s => {
      if (s.publicUrl) {
        const url = s.publicUrl.replace(/\/$/, '');
        setEndpointOptions([url]);
        setSelectedEndpoint(url);
      } else {
        const proto = window.location.protocol;
        const port = s.port;
        const fallback = `${proto}//${window.location.hostname}:${port}`;
        const options = [fallback];
        (s.localAddresses ?? []).forEach(ip => {
          const url = `${proto}//${ip}:${port}`;
          if (!options.includes(url)) options.push(url);
        });
        setEndpointOptions(options);
        setSelectedEndpoint(options[0] ?? fallback);
      }
    }).catch(() => {});
  }, [canReadSettings]);

  if (!router) return null;

  return (
    <>
      {/* ── Connection info (only when editing an existing router) ────────────── */}
      {router.kind === 'passthrough' && (() => {
        const root = (selectedEndpoint || window.location.origin).replace(/\/$/, '');
        const passthroughBase = `${root}/passthrough/${router.slug ?? ''}`;
        return (
          <section style={{ marginBottom: 32, display: 'flex', flexDirection: 'column', gap: 24, maxWidth: 900 }}>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: 6 }}>
                <Plug size={15} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                <h2 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 600 }}>{t('routers.general.connect.passthrough.heading')}</h2>
              </div>
              <p style={SECTION_TEXT}>
                <Trans i18nKey="routers.general.connect.passthrough.intro" components={{ strong: <strong /> }} />
              </p>
              <p style={SECTION_TEXT}>{t('routers.general.connect.passthrough.noLimits')}</p>
              {endpointOptions.length > 1 && (
                <SearchableSelect
                  value={selectedEndpoint}
                  onChange={setSelectedEndpoint}
                  options={endpointOptions.map(opt => ({ value: opt, label: opt }))}
                  style={{ marginBottom: 10, fontSize: '0.82rem', fontFamily: 'monospace', maxWidth: 420 }}
                />
              )}
            </div>

            <div>
              <div style={SECTION_TITLE}>{t('routers.general.connect.passthrough.openaiTitle')}</div>
              <p style={SECTION_TEXT}>
                <Trans i18nKey="routers.general.connect.passthrough.openaiBase" values={{ url: passthroughBase }} components={{ code: <code /> }} />
              </p>
              <CopyBlock text={`from openai import OpenAI

client = OpenAI(
    base_url="${passthroughBase}",
    api_key="<your OpenAI API key>",
)

response = client.chat.completions.create(
    model="gpt-4o",
    messages=[{"role": "user", "content": "Hello!"}],
)`} />
            </div>

            <div>
              <div style={SECTION_TITLE}>{t('routers.general.connect.passthrough.anthropicTitle')}</div>
              <p style={SECTION_TEXT}>
                <Trans i18nKey="routers.general.connect.passthrough.anthropicBase" values={{ url: passthroughBase }} components={{ code: <code /> }} />
              </p>
              <CopyBlock text={`from anthropic import Anthropic

client = Anthropic(
    base_url="${passthroughBase}",
    api_key="<your Anthropic API key>",
)

message = client.messages.create(
    model="claude-opus-4-5",
    max_tokens=1024,
    messages=[{"role": "user", "content": "Hello!"}],
)`} />
            </div>
          </section>
        );
      })()}

      {/* ── Connection info (only when editing an existing non-passthrough router) ────────────── */}
      {router.kind !== 'passthrough' && (() => {
        const root = (selectedEndpoint || window.location.origin).replace(/\/$/, '');
        // The two SDKs disagree on where the version prefix lives: the OpenAI
        // client appends the path to whatever base URL it is given, the
        // Anthropic client appends `/v1/messages` itself.
        const openaiBase = `${root}/v1`;
        return (
          <section style={{ marginBottom: 32, display: 'flex', flexDirection: 'column', gap: 24, maxWidth: 900 }}>
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: 6 }}>
                <Plug size={15} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                <h2 style={{ margin: 0, fontSize: '0.95rem', fontWeight: 600 }}>{t('routers.general.connect.heading')}</h2>
              </div>
              <p style={SECTION_TEXT}>
                <Trans
                  i18nKey="routers.general.connect.intro"
                  values={{ token: PLACEHOLDER_TOKEN, model: AUTO_MODEL }}
                  components={{
                    tokenLink: <Link to={`/dashboard/routers/${router.id}/token`} />,
                    code: <code />,
                    modelsLink: <Link to="/dashboard/models" />,
                  }}
                />
              </p>
              {endpointOptions.length > 1 && (
                <SearchableSelect
                  value={selectedEndpoint}
                  onChange={setSelectedEndpoint}
                  options={endpointOptions.map(opt => ({ value: opt, label: opt }))}
                  style={{ marginBottom: 10, fontSize: '0.82rem', fontFamily: 'monospace', maxWidth: 420 }}
                />
              )}
            </div>

            <div>
              <div style={SECTION_TITLE}>{t('routers.general.connect.openaiSdk')}</div>
              <p style={SECTION_TEXT}>
                <Trans
                  i18nKey="routers.general.connect.openaiBaseUrlHint"
                  components={{ code: <code /> }}
                  values={{ baseUrl: openaiBase }}
                />
              </p>
              <CopyBlock text={`from openai import OpenAI

client = OpenAI(
    base_url="${openaiBase}",
    api_key="${PLACEHOLDER_TOKEN}",
)

response = client.chat.completions.create(
    model="${AUTO_MODEL}",
    messages=[{"role": "user", "content": "Hello!"}],
)`} />
            </div>

            <div>
              <div style={SECTION_TITLE}>{t('routers.general.connect.anthropicSdk')}</div>
              <p style={SECTION_TEXT}>
                <Trans
                  i18nKey="routers.general.connect.anthropicBaseUrlHint"
                  components={{ code: <code /> }}
                  values={{ baseUrl: root }}
                />
              </p>
              <CopyBlock text={`from anthropic import Anthropic

client = Anthropic(
    base_url="${root}",
    api_key="${PLACEHOLDER_TOKEN}",
)

message = client.messages.create(
    model="${AUTO_MODEL}",
    max_tokens=1024,
    messages=[{"role": "user", "content": "Hello!"}],
)`} />
            </div>

            <div>
              <div style={SECTION_TITLE}>{t('routers.general.connect.curl')}</div>
              <p style={SECTION_TEXT}>
                <Trans
                  i18nKey="routers.general.connect.curlHint"
                  components={{ usageLink: can('report:read') ? <Link to="/dashboard/usage" className="inline-link" /> : <span /> }}
                />
              </p>
              <CopyBlock text={`curl ${openaiBase}/chat/completions \\
  -H "Authorization: Bearer ${PLACEHOLDER_TOKEN}" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"${AUTO_MODEL}","messages":[{"role":"user","content":"Hello!"}]}'`} />
            </div>
          </section>
        );
      })()}

    </>
  );
}
