import { describe, it, expect } from 'vitest';
import { CLIENT_REGISTRY, buildSnippet, buildMcpSnippet } from './registry.js';

const BASE_URL = 'https://routerly.example.com';
const TOKEN = 'sk-rt-test-token';
const MCP_TOKEN = 'sk-rt-mcp-test-token';

function meta(id: string) {
  const found = CLIENT_REGISTRY.find((c) => c.id === id);
  expect(found, `registry entry "${id}"`).toBeDefined();
  return found!;
}

describe('CLIENT_REGISTRY', () => {
  it('contains every connectable client', () => {
    const ids = CLIENT_REGISTRY.map((c) => c.id);
    expect(ids).toEqual([
      'claude-code',
      'claude-desktop',
      'codex',
      'chatgpt-desktop',
      'opencode',
      'openclaw',
      'continue',
      'cursor',
      'cline',
      'zed',
      'generic-openai',
      'generic-anthropic',
      'microsoft-copilot',
    ]);
  });

  it('each client has non-empty label, docSlug and configPathHint', () => {
    CLIENT_REGISTRY.forEach((c) => {
      expect(c.label).toBeTruthy();
      expect(c.docSlug).toBeTruthy();
      expect(c.configPathHint).toBeTruthy();
    });
  });

  it('each client declares at least one connect mode', () => {
    CLIENT_REGISTRY.forEach((c) => {
      expect(c.modes.length).toBeGreaterThan(0);
      c.modes.forEach((mode) => expect(['llm', 'mcp']).toContain(mode));
    });
  });

  it('anthropic wire format only for the Anthropic-SDK clients', () => {
    const anthropic = CLIENT_REGISTRY.filter((c) => c.wireFormat === 'anthropic').map((c) => c.id);
    expect(anthropic).toEqual(['claude-code', 'claude-desktop', 'generic-anthropic']);
  });

  it('claude-desktop has both modes: Cowork 3P gateway and MCP', () => {
    expect(meta('claude-desktop').modes).toEqual(['llm', 'mcp']);
  });

  it('ids are unique', () => {
    const ids = CLIENT_REGISTRY.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe('buildSnippet', () => {
  it('claude-code: settings.json with nested env, ANTHROPIC_BASE_URL/AUTH_TOKEN, no fabricated keys', () => {
    const snippet = buildSnippet(meta('claude-code'), BASE_URL, TOKEN);
    const parsed = JSON.parse(snippet);

    expect(parsed.env.ANTHROPIC_BASE_URL).toBe(BASE_URL);
    expect(parsed.env.ANTHROPIC_AUTH_TOKEN).toBe(TOKEN);
    expect(parsed.env.CLAUDE_CODE_GATEWAY_HINT_HEADERS).toBe('1');

    // Regression guards: the old fabricated shape and wrong auth var must never come back.
    expect(parsed).not.toHaveProperty('claude_code');
    expect(parsed.env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(snippet).not.toContain('ANTHROPIC_API_KEY');
  });

  it('claude-code: a trailing slash on the base URL is not doubled', () => {
    const parsed = JSON.parse(buildSnippet(meta('claude-code'), `${BASE_URL}/`, TOKEN));
    expect(parsed.env.ANTHROPIC_BASE_URL).toBe(BASE_URL);
  });

  it('opencode: provider.routerly.options.{baseURL,apiKey} with /v1 appended', () => {
    const entry = meta('opencode');
    expect(entry.configKind).toBe('json');
    expect(entry.configPathHint).toBe('~/.config/opencode/opencode.json');

    const parsed = JSON.parse(buildSnippet(entry, BASE_URL, TOKEN));

    expect(parsed.$schema).toBe('https://opencode.ai/config.json');
    expect(parsed.provider.routerly.npm).toBe('@ai-sdk/openai-compatible');
    expect(parsed.provider.routerly.options.baseURL).toBe(`${BASE_URL}/v1`);
    expect(parsed.provider.routerly.options.apiKey).toBe(TOKEN);
    expect(parsed.provider.routerly.models).toHaveProperty('routerly/ada');

    // Regression guard: the old fabricated generic shape must never come back.
    expect(parsed).not.toHaveProperty('opencode');
    expect(parsed.provider.routerly).not.toHaveProperty('baseUrl');
  });

  it('chatgpt-desktop: auto-configurable with the same Codex-mode LLM block', () => {
    expect(meta('chatgpt-desktop').supportState).toBe('auto-configurable');
    expect(meta('chatgpt-desktop').modes).toEqual(['llm', 'mcp']);
    expect(buildSnippet(meta('chatgpt-desktop'), BASE_URL, TOKEN)).toBe(buildSnippet(meta('codex'), BASE_URL, TOKEN));
  });

  it('codex: model_provider selector, [model_providers.routerly] table, /v1 base_url, literal bearer token', () => {
    const entry = meta('codex');
    expect(entry.configPathHint).toBe('~/.codex/config.toml');

    const lines = buildSnippet(entry, BASE_URL, TOKEN).split('\n');

    expect(lines).toContain('model_provider = "routerly"');
    expect(lines).toContain('[model_providers.routerly]');
    expect(lines).toContain('name = "Routerly"');
    expect(lines).toContain(`base_url = "${BASE_URL}/v1"`);
    expect(lines).toContain('wire_api = "responses"');
    expect(lines).toContain(`experimental_bearer_token = "${TOKEN}"`);
    expect(lines).not.toContain('env_key');
  });

  it('openclaw: models.providers.routerly with baseUrl/apiKey and a routerly/ada default', () => {
    const entry = meta('openclaw');
    expect(entry.configPathHint).toBe('~/.openclaw/openclaw.json');

    const parsed = JSON.parse(buildSnippet(entry, BASE_URL, TOKEN));

    expect(parsed.models.providers.routerly.baseUrl).toBe(`${BASE_URL}/v1`);
    expect(parsed.models.providers.routerly.apiKey).toBe(TOKEN);
    expect(parsed.models.providers.routerly.models).toEqual([{ id: 'ada', name: 'ada' }]);
    // "<provider>/<model id>" reference, which lands on Routerly's own sentinel.
    expect(parsed.agents.defaults.model.primary).toBe('routerly/ada');
  });

  it('continue: name/version/schema header plus a models array entry', () => {
    const lines = buildSnippet(meta('continue'), BASE_URL, TOKEN).split('\n');

    expect(lines).toContain('name: Routerly');
    expect(lines).toContain('schema: v1');
    expect(lines).toContain('models:');
    expect(lines).toContain('    provider: openai');
    expect(lines).toContain('    model: routerly/ada');
    expect(lines).toContain(`    apiBase: ${BASE_URL}/v1`);
    expect(lines).toContain(`    apiKey: ${TOKEN}`);
  });

  it('zed: language_models.openai_compatible entry, and never the API key', () => {
    const entry = meta('zed');
    expect(entry.configPathHint).toBe('~/.config/zed/settings.json');

    const snippet = buildSnippet(entry, BASE_URL, TOKEN);
    const parsed = JSON.parse(snippet);
    const provider = parsed.language_models.openai_compatible.Routerly;

    expect(provider.api_url).toBe(`${BASE_URL}/v1`);
    expect(provider.available_models[0].name).toBe('routerly/ada');
    // Zed keeps provider keys in the system keychain, not in settings.json:
    // writing the token here would be both wrong and a leak.
    expect(snippet).not.toContain(TOKEN);
    expect(snippet).not.toContain('api_key');
  });

  it('cursor and cline: manual steps carrying the real base URL, not file content', () => {
    for (const id of ['cursor', 'cline']) {
      const snippet = buildSnippet(meta(id), BASE_URL, TOKEN);
      expect(snippet).toContain(`${BASE_URL}/v1`);
      expect(snippet).toContain(TOKEN);
      expect(() => JSON.parse(snippet)).toThrow();
    }
  });

  it('claude-desktop: Cowork 3P steps with the gateway root (no /v1) and the router token', () => {
    const snippet = buildSnippet(meta('claude-desktop'), BASE_URL, TOKEN);
    expect(snippet).toContain(`Gateway base URL: ${BASE_URL}\n`);
    expect(snippet).not.toContain(`${BASE_URL}/v1`);
    expect(snippet).toContain(TOKEN);
  });

  it('microsoft-copilot: the agent variables, gateway root without /v1, auto model', () => {
    expect(buildSnippet(meta('microsoft-copilot'), BASE_URL, TOKEN)).toBe(
      `ROUTERLY_BASE_URL=${BASE_URL}\nROUTERLY_TOKEN=${TOKEN}\nROUTERLY_MODEL=routerly/ada`
    );
    expect(meta('microsoft-copilot').modes).toEqual(['llm']);
  });

  it('generic clients: the environment variables their own SDK reads', () => {
    expect(buildSnippet(meta('generic-openai'), BASE_URL, TOKEN)).toBe(
      `OPENAI_BASE_URL=${BASE_URL}/v1\nOPENAI_API_KEY=${TOKEN}`
    );
    expect(buildSnippet(meta('generic-anthropic'), BASE_URL, TOKEN)).toBe(
      `ANTHROPIC_BASE_URL=${BASE_URL}\nANTHROPIC_AUTH_TOKEN=${TOKEN}`
    );
  });
});

describe('buildMcpSnippet', () => {
  it('returns empty for clients without a verified MCP wiring', () => {
    for (const id of ['continue', 'generic-openai', 'generic-anthropic']) {
      expect(buildMcpSnippet(meta(id), BASE_URL, MCP_TOKEN)).toBe('');
    }
  });

  it('claude-code: the CLI one-liner with the Authorization header', () => {
    const snippet = buildMcpSnippet(meta('claude-code'), BASE_URL, MCP_TOKEN);
    expect(snippet).toContain('claude mcp add --transport http routerly');
    expect(snippet).toContain(`${BASE_URL}/mcp`);
    expect(snippet).toContain(`Authorization: Bearer ${MCP_TOKEN}`);
  });

  it('claude-desktop: default is the npx mcp-remote bridge, token only in env, no PATH', () => {
    const snippet = buildMcpSnippet(meta('claude-desktop'), BASE_URL, MCP_TOKEN);
    const parsed = JSON.parse(snippet);
    const entry = parsed.mcpServers.routerly;
    expect(entry.command).toBe('npx');
    expect(entry.args).toEqual([
      '-y',
      'mcp-remote',
      `${BASE_URL}/mcp`,
      '--header',
      'Authorization:${ROUTERLY_MCP_AUTH}',
    ]);
    expect(entry.env.ROUTERLY_MCP_AUTH).toBe(`Bearer ${MCP_TOKEN}`);
    // The token never goes in args, and a fixed PATH would break Windows/Linux.
    expect(JSON.stringify(entry.args)).not.toContain(MCP_TOKEN);
    expect(entry.env).not.toHaveProperty('PATH');
    // https to a public host: no --allow-http.
    expect(entry.args).not.toContain('--allow-http');
  });

  it('chatgpt-desktop: same config.toml as codex, static Bearer header in http_headers', () => {
    expect(meta('chatgpt-desktop').configPathHint).toBe(meta('codex').configPathHint);
    const lines = buildMcpSnippet(meta('chatgpt-desktop'), BASE_URL, MCP_TOKEN).split('\n');
    expect(lines).toContain('[mcp_servers.routerly]');
    expect(lines).toContain(`url = "${BASE_URL}/mcp"`);
    expect(lines).toContain(`http_headers = { Authorization = "Bearer ${MCP_TOKEN}" }`);
    expect(lines.join('\n')).not.toContain('bearer_token_env_var');
  });

  it('codex: mcp_servers table reading the token from the environment', () => {
    const lines = buildMcpSnippet(meta('codex'), BASE_URL, MCP_TOKEN).split('\n');
    expect(lines).toContain('[mcp_servers.routerly]');
    expect(lines).toContain(`url = "${BASE_URL}/mcp"`);
    expect(lines).toContain('bearer_token_env_var = "ROUTERLY_MCP_TOKEN"');
  });

  it('opencode: remote mcp entry with the Authorization header', () => {
    const parsed = JSON.parse(buildMcpSnippet(meta('opencode'), BASE_URL, MCP_TOKEN));
    expect(parsed.mcp.routerly.type).toBe('remote');
    expect(parsed.mcp.routerly.url).toBe(`${BASE_URL}/mcp`);
    expect(parsed.mcp.routerly.headers.Authorization).toBe(`Bearer ${MCP_TOKEN}`);
  });

  it('openclaw: streamable-http transport, since sse is the default and is not served', () => {
    const snippet = buildMcpSnippet(meta('openclaw'), BASE_URL, MCP_TOKEN);
    expect(snippet).toContain('openclaw mcp add routerly');
    expect(snippet).toContain('--transport streamable-http');
    expect(snippet).toContain(`--url ${BASE_URL}/mcp`);
    expect(snippet).toContain(`--header "Authorization=Bearer ${MCP_TOKEN}"`);
  });

  it('cursor: mcpServers entry with url and the Authorization header', () => {
    const parsed = JSON.parse(buildMcpSnippet(meta('cursor'), BASE_URL, MCP_TOKEN));
    expect(parsed.mcpServers.routerly.url).toBe(`${BASE_URL}/mcp`);
    expect(parsed.mcpServers.routerly.headers.Authorization).toBe(`Bearer ${MCP_TOKEN}`);
  });

  it('cline: streamableHttp type, since a missing type means legacy sse', () => {
    const parsed = JSON.parse(buildMcpSnippet(meta('cline'), BASE_URL, MCP_TOKEN));
    expect(parsed.mcpServers.routerly.type).toBe('streamableHttp');
    expect(parsed.mcpServers.routerly.url).toBe(`${BASE_URL}/mcp`);
    expect(parsed.mcpServers.routerly.headers.Authorization).toBe(`Bearer ${MCP_TOKEN}`);
  });

  it('zed: context_servers entry with the Authorization header', () => {
    const parsed = JSON.parse(buildMcpSnippet(meta('zed'), BASE_URL, MCP_TOKEN));
    expect(parsed.context_servers.routerly.url).toBe(`${BASE_URL}/mcp`);
    expect(parsed.context_servers.routerly.headers.Authorization).toBe(`Bearer ${MCP_TOKEN}`);
  });
});

describe('buildMcpSnippet transports', () => {
  const MCP_CLIENTS = ['claude-code', 'claude-desktop', 'codex', 'chatgpt-desktop', 'opencode', 'openclaw', 'cursor', 'cline', 'zed'] as const;

  it('the transport parameter defaults to http: dashboard callers keep the current snippets', () => {
    for (const id of MCP_CLIENTS) {
      expect(buildMcpSnippet(meta(id), BASE_URL, MCP_TOKEN, 'http')).toBe(buildMcpSnippet(meta(id), BASE_URL, MCP_TOKEN));
    }
  });

  it('claude-desktop bridge: --allow-http before --header exactly where mcp-remote requires it', () => {
    for (const url of ['http://192.168.1.10', 'http://0.0.0.0:3000', 'http://127.0.0.2', 'http://routerly.local', 'http://routerly.example.com']) {
      const args = JSON.parse(buildMcpSnippet(meta('claude-desktop'), url, MCP_TOKEN)).mcpServers.routerly.args;
      expect(args, url).toContain('--allow-http');
      expect(args.indexOf('--allow-http'), url).toBeLessThan(args.indexOf('--header'));
    }
    for (const url of ['http://localhost', 'http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000']) {
      const args = JSON.parse(buildMcpSnippet(meta('claude-desktop'), url, MCP_TOKEN)).mcpServers.routerly.args;
      expect(args, url).not.toContain('--allow-http');
    }
  });

  it('bridge args carry no spaces (the header value expands from env at run time)', () => {
    const args = JSON.parse(buildMcpSnippet(meta('claude-desktop'), 'http://192.168.1.10', MCP_TOKEN)).mcpServers.routerly.args;
    for (const arg of args) expect(arg).not.toContain(' ');
  });

  it('claude-code stdio: the CLI one-liner spawning the local server', () => {
    expect(buildMcpSnippet(meta('claude-code'), BASE_URL, MCP_TOKEN, 'stdio')).toBe(
      `claude mcp add --transport stdio routerly --env ROUTERLY_MCP_TOKEN=${MCP_TOKEN} -- routerly mcp serve`
    );
  });

  it('claude-desktop stdio: the local mcpServers entry, token from env', () => {
    const parsed = JSON.parse(buildMcpSnippet(meta('claude-desktop'), BASE_URL, MCP_TOKEN, 'stdio'));
    expect(parsed.mcpServers.routerly).toEqual({
      command: 'routerly',
      args: ['mcp', 'serve'],
      env: { ROUTERLY_MCP_TOKEN: MCP_TOKEN },
    });
  });

  it('codex stdio: the CLI one-liner spawning the local server', () => {
    expect(buildMcpSnippet(meta('codex'), BASE_URL, MCP_TOKEN, 'stdio')).toBe(
      `codex mcp add routerly --env ROUTERLY_MCP_TOKEN=${MCP_TOKEN} -- routerly mcp serve`
    );
  });

  it('chatgpt-desktop stdio: TOML command entry (the app has no shell variables)', () => {
    const lines = buildMcpSnippet(meta('chatgpt-desktop'), BASE_URL, MCP_TOKEN, 'stdio').split('\n');
    expect(lines).toContain('[mcp_servers.routerly]');
    expect(lines).toContain('command = "routerly"');
    expect(lines).toContain('args = ["mcp", "serve"]');
    expect(lines).toContain('[mcp_servers.routerly.env]');
    expect(lines).toContain(`ROUTERLY_MCP_TOKEN = "${MCP_TOKEN}"`);
  });

  it('opencode stdio: local mcp entry with a command array', () => {
    const parsed = JSON.parse(buildMcpSnippet(meta('opencode'), BASE_URL, MCP_TOKEN, 'stdio'));
    expect(parsed.mcp.routerly).toEqual({
      type: 'local',
      command: ['routerly', 'mcp', 'serve'],
      enabled: true,
      environment: { ROUTERLY_MCP_TOKEN: MCP_TOKEN },
    });
  });

  it('openclaw stdio: the CLI one-liner with one arg per token', () => {
    expect(buildMcpSnippet(meta('openclaw'), BASE_URL, MCP_TOKEN, 'stdio')).toBe(
      `openclaw mcp add routerly --command routerly --arg mcp --arg serve --env ROUTERLY_MCP_TOKEN=${MCP_TOKEN}`
    );
  });

  it('cursor stdio: mcpServers entry spawning the local server', () => {
    const parsed = JSON.parse(buildMcpSnippet(meta('cursor'), BASE_URL, MCP_TOKEN, 'stdio'));
    expect(parsed.mcpServers.routerly).toEqual({
      command: 'routerly',
      args: ['mcp', 'serve'],
      env: { ROUTERLY_MCP_TOKEN: MCP_TOKEN },
    });
  });

  it('cline stdio: like cursor, with the explicit stdio fields', () => {
    const parsed = JSON.parse(buildMcpSnippet(meta('cline'), BASE_URL, MCP_TOKEN, 'stdio'));
    expect(parsed.mcpServers.routerly).toEqual({
      type: 'stdio',
      command: 'routerly',
      args: ['mcp', 'serve'],
      env: { ROUTERLY_MCP_TOKEN: MCP_TOKEN },
      disabled: false,
      autoApprove: [],
    });
  });

  it('zed stdio: context server with the nested command object', () => {
    const parsed = JSON.parse(buildMcpSnippet(meta('zed'), BASE_URL, MCP_TOKEN, 'stdio'));
    expect(parsed.context_servers.routerly).toEqual({
      command: { path: 'routerly', args: ['mcp', 'serve'], env: { ROUTERLY_MCP_TOKEN: MCP_TOKEN } },
    });
  });

  it('stdio snippets work with any base URL: the local server does not need one', () => {
    // The address is still part of the signature for symmetry, but the stdio
    // output must not depend on it.
    for (const id of MCP_CLIENTS) {
      expect(buildMcpSnippet(meta(id), BASE_URL, MCP_TOKEN, 'stdio')).toBe(
        buildMcpSnippet(meta(id), 'http://192.168.9.9:4400', MCP_TOKEN, 'stdio')
      );
    }
  });
});
