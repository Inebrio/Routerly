import * as fs from 'node:fs';
import * as path from 'node:path';
import {themes as prismThemes} from 'prism-react-renderer';
import type {Config} from '@docusaurus/types';
import type * as Preset from '@docusaurus/preset-classic';

// Unstable release docs: written by scripts/docs-prerelease.mjs at build time
// (absent when the newest tag is not ahead of the last stable cut). The
// stable version stays first in versions.json, so it remains the default.
const prereleasePath = path.join(__dirname, 'prerelease.json');
const prerelease: {version: string} | null = fs.existsSync(prereleasePath)
  ? JSON.parse(fs.readFileSync(prereleasePath, 'utf-8'))
  : null;

const config: Config = {
  title: 'Routerly',
  tagline: 'Self-hosted LLM gateway. You decide what "best model" means.',
  favicon: 'img/favicon.svg',

  future: {
    v4: true,
  },

  url: 'https://doc.routerly.ai',
  baseUrl: '/',

  organizationName: 'Inebrio',
  projectName: 'Routerly',

  onBrokenLinks: 'throw',
  onBrokenAnchors: 'throw',

  headTags: [
    {
      tagName: 'link',
      attributes: { rel: 'preconnect', href: 'https://fonts.googleapis.com' },
    },
    {
      tagName: 'link',
      attributes: { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: 'anonymous' },
    },
  ],

  markdown: {
    hooks: {
      onBrokenMarkdownLinks: 'warn',
    },
  },

  i18n: {
    defaultLocale: 'en',
    locales: ['en'],
  },

  presets: [
    [
      'classic',
      {
        docs: {
          path: '../docs',
          // uat (catalogo UAT, non versionato), analysis e analisi (analisi interne) non sono pubblicati e contengono < e { che MDX leggerebbe come JSX.
          // exclude sostituisce i default di Docusaurus, quindi li ripetiamo.
          exclude: [
            '**/_*.{js,jsx,ts,tsx,md,mdx}',
            '**/_*/**',
            '**/*.test.{js,jsx,ts,tsx}',
            '**/__tests__/**',
            'uat/**',
            'analysis/**',
            'analisi/**',
          ],
          routeBasePath: '/',
          sidebarPath: './sidebars.ts',
          editUrl: 'https://github.com/Inebrio/Routerly/edit/main/',
          versions: {
            current: {
              label: 'next',
              badge: true,
            },
            ...(prerelease && {
              [prerelease.version]: {
                label: `${prerelease.version} (unstable)`,
                banner: 'unreleased',
                badge: true,
              },
            }),
          },
        },
        blog: false,
        theme: {
          customCss: './src/css/custom.css',
        },
        gtag: {
          trackingID: 'G-W2EBJGSTVY',
          anonymizeIP: true,
        },
      } satisfies Preset.Options,
    ],
  ],

  themeConfig: {
    image: 'img/social-card.png',
    colorMode: {
      defaultMode: 'dark',
      respectPrefersColorScheme: true,
    },
    navbar: {
      title: 'Routerly',
      logo: {
        alt: 'Routerly Logo',
        src: 'img/favicon.svg',
        srcDark: 'img/favicon.svg',
      },
      items: [
        {
          type: 'docSidebar',
          sidebarId: 'docsSidebar',
          position: 'left',
          label: 'Docs',
        },
        {
          type: 'docsVersionDropdown',
          position: 'right',
        },
        {
          href: 'https://github.com/Inebrio/Routerly',
          label: 'GitHub',
          position: 'right',
        },
      ],
    },
    footer: {
      style: 'dark',
      links: [
        {
          title: 'Get Started',
          items: [
            { label: 'Installation', to: '/getting-started/installation' },
            { label: 'Quick Start', to: '/getting-started/quick-start' },
            { label: 'Configuration', to: '/getting-started/configuration' },
          ],
        },
        {
          title: 'Documentation',
          items: [
            { label: 'Routing Policies', to: '/concepts/routing' },
            { label: 'Budgets & Limits', to: '/concepts/budgets-and-limits' },
            { label: 'API Reference', to: '/api/overview' },
            { label: 'CLI Commands', to: '/cli/commands' },
          ],
        },
        {
          title: 'More',
          items: [
            { label: 'GitHub', href: 'https://github.com/Inebrio/Routerly' },
            { label: 'routerly.ai', href: 'https://www.routerly.ai/' },
          ],
        },
      ],
      copyright: `Copyright © ${new Date().getFullYear()} Routerly. AGPL-3.0 License.`,
    },
    prism: {
      theme: prismThemes.github,
      darkTheme: prismThemes.dracula,
      additionalLanguages: ['bash', 'json', 'typescript', 'python', 'yaml'],
    },
  } satisfies Preset.ThemeConfig,
};

export default config;
