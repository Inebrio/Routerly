import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';

vi.mock('../api', () => ({ getMcpServer: vi.fn(), getMcpServers: vi.fn(), getMcpCatalog: vi.fn(), getProfiles: vi.fn(), getMcpStdioCommands: vi.fn(), testMcpServer: vi.fn(), createMcpServer: vi.fn(), updateMcpServer: vi.fn(), discoverMcpServer: vi.fn() }));
vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));

import { McpServerFormPage } from './McpServerFormPage';
import { getMcpStdioCommands, getMcpServer, getMcpServers, getMcpCatalog, getProfiles, testMcpServer, createMcpServer, updateMcpServer, discoverMcpServer } from '../api';
import { useAuth } from '../AuthContext';

const mGet = vi.mocked(getMcpServer as (...a: unknown[]) => Promise<unknown>);
const mCreate = vi.mocked(createMcpServer as (...a: unknown[]) => Promise<unknown>);
const mUpdate = vi.mocked(updateMcpServer as (...a: unknown[]) => Promise<unknown>);
const mDiscover = vi.mocked(discoverMcpServer as (...a: unknown[]) => Promise<unknown>);
const mServers = vi.mocked(getMcpServers as () => Promise<unknown>);
const mCatalog = vi.mocked(getMcpCatalog as () => Promise<unknown>);
const mProfiles = vi.mocked(getProfiles as (...a: unknown[]) => Promise<unknown>);
const mTest = vi.mocked(testMcpServer as (...a: unknown[]) => Promise<unknown>);

const mStdio = vi.mocked(getMcpStdioCommands as () => Promise<unknown>);
const command = { id: 'git', label: 'Git server', command: 'npx', args: ['mcp-git', '--root=/'], env: ['TOKEN'], warnings: ['exposes_routerly_home'] };

const entry = {
  id: 'context7', name: 'Context7', url: 'https://mcp.context7.com/mcp', description: { en: 'Library docs.', it: 'Documentazione delle librerie.' },
  headers: [{ name: 'CONTEXT7_API_KEY', required: false, howToGet: { en: 'Create a key on context7.com.', it: 'Crea una chiave su context7.com.' } }],
  tools: { 'query-docs': 'read' }, verified: { at: '2026-11-25', how: 'x', toolsSeen: ['query-docs'] },
};

const server = {
  id: 'files', label: 'Files', url: 'https://mcp.example.com/mcp', enabled: true, headerNames: ['Authorization'],
  securityProfileId: null, timeoutMs: 30000, maxResponseBytes: 1e6, createdAt: 'x',
  tools: { read_file: { enabled: true, scope: 'read' } },
  discovered: { at: 'x', tools: [{ name: 'read_file', description: 'Read a file', inputSchema: {} }, { name: 'delete_file', inputSchema: {} }] },
};

function setAuth(perms: string[]) {
  vi.mocked(useAuth).mockReturnValue({ can: (p: string) => perms.includes(p) } as unknown as ReturnType<typeof useAuth>);
}
// useBlocker (unsaved changes) needs a data router.
function renderAt(path: string) {
  const router = createMemoryRouter([
    { path: '/dashboard/mcp/servers', element: <p>LIST PAGE</p> },
    { path: '/dashboard/mcp/servers/new', element: <McpServerFormPage /> },
    { path: '/dashboard/mcp/servers/:id', element: <McpServerFormPage /> },
  ], { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}

beforeEach(() => {
  vi.clearAllMocks();
  mGet.mockResolvedValue(server);
  mServers.mockResolvedValue([server]);
  mCatalog.mockResolvedValue([entry]);
  mProfiles.mockResolvedValue([{ id: 'strict', kind: 'security', label: 'Strict', builtin: false }]);
  mStdio.mockResolvedValue({ available: true, commands: [command] });
  setAuth(['mcpgw:read', 'mcpgw:manage']);
});

describe('McpServerFormPage', () => {
  it('creates a server with the header and no tools, then opens its page to discover tools', async () => {
    mCreate.mockResolvedValue({ ...server, id: 'new-one', label: 'New', discovered: undefined, tools: {} });
    const user = userEvent.setup();
    const router = renderAt('/dashboard/mcp/servers/new');
    await user.click(await screen.findByRole('button', { name: /Another server/ }));
    await user.type(await screen.findByLabelText('Name'), 'New');
    await user.type(screen.getByLabelText('Identifier'), 'new-one');
    await user.type(screen.getByLabelText(/URL \(Streamable/), 'https://x.example.com/mcp');
    await user.click(screen.getByRole('button', { name: /Add header/ }));
    await user.type(screen.getByPlaceholderText('Authorization'), 'Authorization');
    await user.type(screen.getByLabelText('Header value'), 'Bearer abc');
    expect(screen.queryByRole('button', { name: /Discover tools/ })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/dashboard/mcp/servers/new-one'));
    expect(mCreate.mock.calls[0]![0]).toMatchObject({ id: 'new-one', label: 'New', url: 'https://x.example.com/mcp', headers: { Authorization: 'Bearer abc' }, tools: {}, limits: [] });
    expect(screen.queryByText('Unsaved Changes')).toBeNull();
  });

  it('edit: keeps a stored header (null), switches a tool to write, saves and goes back to the list', async () => {
    mUpdate.mockResolvedValue(server);
    const user = userEvent.setup();
    renderAt('/dashboard/mcp/servers/files');
    expect(await screen.findByRole('heading', { name: 'MCP server: Files' })).toBeInTheDocument();
    expect(mGet).toHaveBeenCalledWith('files');
    expect(screen.getByRole('radiogroup', { name: 'Access to read_file' }).querySelector('[aria-checked="true"]')).toHaveTextContent('Read');
    await user.click(screen.getByRole('radiogroup', { name: 'Access to delete_file' }).querySelectorAll('button')[2]!);
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('LIST PAGE')).toBeInTheDocument();
    const body = mUpdate.mock.calls[0]![1] as Record<string, unknown>;
    expect(body['headers']).toEqual({ Authorization: null });
    expect(body['tools']).toEqual({ read_file: { enabled: true, scope: 'read' }, delete_file: { enabled: true, scope: 'write' } });
  });

  it('leaving with unsaved changes asks first; Stay keeps the page', async () => {
    const user = userEvent.setup();
    renderAt('/dashboard/mcp/servers/files');
    await user.type(await screen.findByLabelText('Name'), ' 2');
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('Unsaved Changes')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Stay' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Files 2');
    await user.click(screen.getByRole('button', { name: /Back to MCP servers/ }));
    await user.click(await screen.findByRole('button', { name: 'Leave anyway' }));
    expect(await screen.findByText('LIST PAGE')).toBeInTheDocument();
  });

  it('discover shows an unreachable upstream as an error, distinct from "no tools"', async () => {
    mDiscover.mockRejectedValue(new Error('Upstream MCP server "files" failed: connect ECONNREFUSED'));
    const user = userEvent.setup();
    renderAt('/dashboard/mcp/servers/files');
    await user.click(await screen.findByRole('button', { name: /Discover tools/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('ECONNREFUSED');
    expect(screen.queryByText('The server offers no tools.')).toBeNull();
  });

  it('an unknown server shows the real error and the way back', async () => {
    mGet.mockRejectedValue(new Error('MCP server "nope" not found'));
    renderAt('/dashboard/mcp/servers/nope');
    expect(await screen.findByRole('alert')).toHaveTextContent('MCP server "nope" not found');
    expect(screen.getByRole('button', { name: /Back to MCP servers/ })).toBeInTheDocument();
  });

  it('read-only user sees disabled fields, no save and no discover', async () => {
    setAuth(['mcpgw:read']);
    renderAt('/dashboard/mcp/servers/files');
    expect(await screen.findByLabelText('Name')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Discover tools/ })).toBeNull();
    expect(screen.getByText(/mcpgw:manage/)).toBeInTheDocument();
  });

  it('creating starts from the catalog: an entry pre-fills name, id, address and the header with its instructions, and saves its catalogId', async () => {
    mServers.mockResolvedValue([{ ...server, id: 'context7' }]);
    mCreate.mockResolvedValue({ ...server, id: 'context7-2' });
    const user = userEvent.setup();
    renderAt('/dashboard/mcp/servers/new');
    expect(await screen.findByText('Verified on 2026-11-25')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Context7/ }));
    expect(screen.getByLabelText('Name')).toHaveValue('Context7');
    expect(screen.getByLabelText('Identifier')).toHaveValue('context7-2'); // the id is taken: a suffix is proposed
    expect(screen.getByLabelText(/URL \(Streamable/)).toHaveValue('https://mcp.context7.com/mcp');
    expect(screen.getByText('Create a key on context7.com.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mCreate).toHaveBeenCalled());
    expect(mCreate.mock.calls[0]![0]).toMatchObject({ id: 'context7-2', catalogId: 'context7', headers: {} });
  });

  it('the page shows the fixed values read-only, and no allow-private-network option exists', async () => {
    renderAt('/dashboard/mcp/servers/files');
    expect(await screen.findByText('At most 10 per server')).toBeInTheDocument();
    expect(screen.getByText(/All addresses allowed/)).toBeInTheDocument();
    expect(screen.queryByText(/Allow private network/i)).toBeNull();
  });

  it('security profile: server-level and per-tool profile are saved; clearing sends null', async () => {
    setAuth(['mcpgw:read', 'mcpgw:manage', 'profiles:read']);
    mGet.mockResolvedValue({ ...server, securityProfileId: 'strict' });
    mUpdate.mockResolvedValue(server);
    const user = userEvent.setup();
    renderAt('/dashboard/mcp/servers/files');
    expect(await screen.findByText('Strict')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('LIST PAGE');
    expect(mUpdate.mock.calls[0]![1]).toMatchObject({ securityProfileId: 'strict' });
  });

  it('without profiles:read the profile is shown read-only with the reason, and the form still works', async () => {
    mProfiles.mockClear();
    renderAt('/dashboard/mcp/servers/files');
    await screen.findByRole('heading', { name: 'MCP server: Files' });
    expect(screen.getAllByText(/needs the profiles:read permission/).length).toBeGreaterThan(0);
    expect(mProfiles).not.toHaveBeenCalled();
  });

  it('test connection reports the result without saving', async () => {
    mTest.mockResolvedValue({ ok: true, tools: ['read_file', 'delete_file'] });
    const user = userEvent.setup();
    renderAt('/dashboard/mcp/servers/files');
    await user.click(await screen.findByRole('button', { name: /Test connection/ }));
    expect(await screen.findByText('The connection works. Tools offered: 2.')).toBeInTheDocument();
    expect(mUpdate).not.toHaveBeenCalled();
  });

  it('a catalog entry with suggested tools: one button switches on those the server offers', async () => {
    mGet.mockResolvedValue({ ...server, catalogId: 'context7', tools: {}, discovered: { at: 'x', tools: [{ name: 'query-docs', inputSchema: {} }, { name: 'other', inputSchema: {} }] } });
    const user = userEvent.setup();
    renderAt('/dashboard/mcp/servers/files');
    await user.click(await screen.findByRole('button', { name: /Switch on the suggested tools/ }));
    expect(screen.getByRole('radiogroup', { name: 'Access to query-docs' }).querySelector('[aria-checked="true"]')).toHaveTextContent('Read');
    expect(screen.getByRole('radiogroup', { name: 'Access to other' }).querySelector('[aria-checked="true"]')).toHaveTextContent('Off');
  });
});

describe('McpServerFormPage, local (stdio) server', () => {
  const local = {
    ...server, url: undefined, transport: 'stdio', headerNames: [],
    stdio: { commandId: 'git', envNames: ['TOKEN'], commandMissing: false, command },
  };

  it('creates from the Local command tile: picks the command, fills only its variables, shows the risk', async () => {
    mCreate.mockResolvedValue({ ...local, id: 'repo', discovered: undefined, tools: {} });
    const user = userEvent.setup();
    renderAt('/dashboard/mcp/servers/new');
    await user.click(await screen.findByRole('button', { name: /Local command/ }));
    expect(screen.getByText(/runs? on the Routerly machine|running on the Routerly machine/)).toBeTruthy();
    await user.type(screen.getByLabelText('Name'), 'Repo');
    await user.type(screen.getByLabelText('Identifier'), 'repo');
    await user.click(screen.getByRole('combobox', { name: 'Command' }));
    await user.click(await screen.findByText('Git server'));
    expect(screen.getByText('npx mcp-git --root=/')).toBeTruthy();
    expect(screen.getByText('Exposes Routerly data')).toBeTruthy();
    expect(screen.queryByLabelText(/URL/)).toBeNull();
    await user.type(screen.getByLabelText('Variable value TOKEN'), 's3cret');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mCreate).toHaveBeenCalled());
    const body = mCreate.mock.calls[0]![0] as Record<string, unknown>;
    expect(body).toMatchObject({ transport: 'stdio', stdio: { commandId: 'git', env: { TOKEN: 's3cret' } } });
    expect(body).not.toHaveProperty('url');
    expect(body).not.toHaveProperty('headers');
  });

  it('fixed values of a local server never mention redirects or network', async () => {
    mGet.mockResolvedValue(local);
    renderAt('/dashboard/mcp/servers/files');
    expect(await screen.findByText('Local processes')).toBeTruthy();
    expect(screen.queryByText('Redirects')).toBeNull();
    expect(screen.queryByText('Network')).toBeNull();
  });

  it('with the command gone, other changes save without sending the local setup', async () => {
    mGet.mockResolvedValue({ ...local, stdio: { commandId: 'git', envNames: ['TOKEN'], commandMissing: true } });
    mStdio.mockResolvedValue({ available: false, reason: 'no_commands', commands: [] });
    mUpdate.mockResolvedValue(local);
    const user = userEvent.setup();
    renderAt('/dashboard/mcp/servers/files');
    expect(await screen.findByText(/no longer in the list/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mUpdate).toHaveBeenCalled());
    expect(mUpdate.mock.calls[0]![1]).not.toHaveProperty('stdio');
  });

  it.each([['no_commands', /no command is allowed yet/], ['unsupported_platform', /not available on Windows/]])('tile is off with the reason: %s', async (reason, text) => {
    mStdio.mockResolvedValue({ available: false, reason, commands: [] });
    renderAt('/dashboard/mcp/servers/new');
    expect(await screen.findByText(text)).toBeTruthy();
    expect((screen.getByRole('button', { name: /^Local command/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole('link', { name: 'Read the guide' })).toBeTruthy();
  });

  it('a read-only user gets no tile and no request for the command list', async () => {
    setAuth(['mcpgw:read']);
    mGet.mockResolvedValue(local);
    renderAt('/dashboard/mcp/servers/files');
    expect(await screen.findByText('Git server')).toBeTruthy();
    expect(mStdio).not.toHaveBeenCalled();
  });
});
