import type {SidebarsConfig} from '@docusaurus/plugin-content-docs';

const sidebars: SidebarsConfig = {
  docsSidebar: [
    'intro',
    {
      type: 'category',
      label: 'Getting Started',
      collapsed: false,
      items: [
        'getting-started/installation',
        'getting-started/quick-start',
        'getting-started/configuration',
      ],
    },
    {
      type: 'category',
      label: 'Concepts',
      items: [
        'concepts/architecture',
        'concepts/providers',
        'concepts/models',
        'concepts/routers',
        'concepts/routing',
        'concepts/call-configuration',
        'concepts/privacy',
        'concepts/budgets-and-limits',
        'concepts/notifications',
        'concepts/security',
        'concepts/optimizers',
        'concepts/compactor',
        'concepts/experiments',
        'concepts/mcp',
        'concepts/mcp-gateway',
        'concepts/config-transfer',
      ],
    },
    {
      type: 'category',
      label: 'Service',
      items: [
        'service/overview',
        'service/endpoints',
        'service/routing-engine',
        'service/providers',
      ],
    },
    {
      type: 'category',
      label: 'Dashboard',
      items: [
        'dashboard/setup',
        'dashboard/overview',
        'dashboard/models',
        'dashboard/connections',
        'dashboard/routers',
        'dashboard/profiles',
        'dashboard/mcp-gateway',
        'dashboard/usage',
        'dashboard/experiments',
        'dashboard/spend-groups',
        'dashboard/users-and-roles',
        'dashboard/settings',
        'dashboard/playground',
        'dashboard/connect',
        'dashboard/profile',
      ],
    },
    {
      type: 'category',
      label: 'CLI',
      items: [
        'cli/overview',
        'cli/commands',
      ],
    },
    {
      type: 'category',
      label: 'API Reference',
      items: [
        'api/overview',
        'api/llm-proxy',
        'api/management',
        'api/errors',
      ],
    },
    {
      type: 'category',
      label: 'Guides',
      items: [
        'guides/self-hosting',
        'guides/claude-subscription',
        'guides/mcp-clients',
        'guides/mcp-gateway',
        'guides/compare-model-prices',
        'guides/pii-protection',
      ],
    },
    {
      type: 'category',
      label: 'Integrations',
      items: [
        'integrations/overview',
        {
          type: 'category',
          label: 'Chat UI',
          items: [
            'integrations/open-webui',
            'integrations/openclaw',
            'integrations/librechat',
            'integrations/microsoft-copilot-desktop',
          ],
        },
        {
          type: 'category',
          label: 'IDE & Editor',
          items: [
            'integrations/cursor',
            'integrations/continue',
            'integrations/cline',
            'integrations/vscode',
          ],
        },
        {
          type: 'category',
          label: 'Connect a client',
          items: [
            'integrations/clients/claude-code',
            'integrations/clients/claude-desktop',
            'integrations/clients/codex',
            'integrations/clients/chatgpt-desktop',
            'integrations/clients/opencode',
            'integrations/coding-agents-router',
            'integrations/clients/continue',
            'integrations/clients/cline',
            'integrations/clients/zed',
            'integrations/generic-openai',
            'integrations/generic-anthropic',
          ],
        },
        {
          type: 'category',
          label: 'Frameworks',
          items: [
            'integrations/langchain',
            'integrations/llamaindex',
            'integrations/haystack',
          ],
        },
        {
          type: 'category',
          label: 'Automation',
          items: [
            'integrations/n8n',
            'integrations/make',
          ],
        },
        {
          type: 'category',
          label: 'Notebooks',
          items: [
            'integrations/jupyter',
            'integrations/marimo',
          ],
        },
      ],
    },
    {
      type: 'category',
      label: 'Examples',
      items: [
        'examples/overview',
        'examples/javascript',
        'examples/python',
        'examples/java',
        'examples/go',
        'examples/dotnet',
        'examples/php',
        'examples/ruby',
        'examples/rust',
      ],
    },
    {
      type: 'category',
      label: 'Reference',
      items: [
        'reference/config-files',
        'reference/environment-variables',
        'reference/telemetry',
        'reference/troubleshooting',
      ],
    },
    {
      type: 'category',
      label: 'Contributing',
      items: [
        'contributing/cache-bench',
        'contributing/releasing',
        'contributing/secret-scanning',
      ],
    },
  ],
};

export default sidebars;
