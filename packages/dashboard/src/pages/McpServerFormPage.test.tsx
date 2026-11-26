import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';

vi.mock('../api', () => ({ getMcpServer: vi.fn(), getMcpServers: vi.fn(), getMcpCatalog: vi.fn(), testMcpServer: vi.fn(), createMcpServer: vi.fn(), updateMcpServer: vi.fn(), discoverMcpServer: vi.fn(), startMcpOAuth: vi.fn(), disconnectMcpOAuth: vi.fn(), getMcpOAuthRedirectUri: vi.fn() }));
vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));

import { McpServerFormPage } from './McpServerFormPage';
import { getMcpServer, getMcpServers, getMcpCatalog, testMcpServer, createMcpServer, updateMcpServer, discoverMcpServer, startMcpOAuth, disconnectMcpOAuth, getMcpOAuthRedirectUri } from '../api';
import { useAuth } from '../AuthContext';

const mGet = vi.mocked(getMcpServer as (...a: unknown[]) => Promise<unknown>);
const mCreate = vi.mocked(createMcpServer as (...a: unknown[]) => Promise<unknown>);
const mUpdate = vi.mocked(updateMcpServer as (...a: unknown[]) => Promise<unknown>);
const mDiscover = vi.mocked(discoverMcpServer as (...a: unknown[]) => Promise<unknown>);
const mServers = vi.mocked(getMcpServers as () => Promise<unknown>);
const mCatalog = vi.mocked(getMcpCatalog as () => Promise<unknown>);
const mTest = vi.mocked(testMcpServer as (...a: unknown[]) => Promise<unknown>);

const entry = {
  id: 'context7', name: 'Context7', url: 'https://mcp.context7.com/mcp', description: { en: 'Library docs.', it: 'Documentazione delle librerie.' },
  headers: [{ name: 'CONTEXT7_API_KEY', required: false, howToGet: { en: 'Create a key on context7.com.', it: 'Crea una chiave su context7.com.' } }],
  tools: { 'query-docs': 'read' }, verified: { at: '2026-11-25', how: 'x', toolsSeen: ['query-docs'] },
};

const server = {
  id: 'files', label: 'Files', url: 'https://mcp.example.com/mcp', enabled: true, headerNames: ['Authorization'],
  timeoutMs: 30000, maxResponseBytes: 1e6, createdAt: 'x',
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
  setAuth(['mcpgw:read', 'mcpgw:manage']);
  vi.mocked(getMcpOAuthRedirectUri).mockResolvedValue({ redirectUri: 'http://localhost:3000/api/mcp-servers/oauth/callback', publicUrlWarning: false });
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
    expect(mCreate.mock.calls[0]![0]).toMatchObject({ id: 'new-one', label: 'New', url: 'https://x.example.com/mcp', headers: { Authorization: 'Bearer abc' }, tools: {} });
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

  it('has no limit and no security profile section; timeout and response cap sit under Advanced settings, closed', async () => {
    const user = userEvent.setup();
    renderAt('/dashboard/mcp/servers/files');
    await screen.findByRole('heading', { name: 'MCP server: Files' });
    expect(screen.queryByText(/limit|security profile|fixed values/i)).toBeNull();
    expect(screen.queryByLabelText(/Timeout/)).toBeNull();
    await user.click(screen.getByRole('button', { name: /Advanced settings/ }));
    expect(screen.getByLabelText(/Timeout/)).toHaveValue(30);
    expect(screen.getByLabelText(/Response cap/)).toHaveValue(1000);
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

  // The `:id` route reuses the page that created the server: the button must come back.
  it('after creating, the server page is usable: Save is enabled again', async () => {
    mCreate.mockResolvedValue({ ...server, id: 'new-one' });
    mGet.mockResolvedValue({ ...server, id: 'new-one' });
    const user = userEvent.setup();
    renderAt('/dashboard/mcp/servers/new');
    await user.click(await screen.findByRole('button', { name: /Another server/ }));
    await user.type(await screen.findByLabelText('Name'), 'New');
    await user.type(screen.getByLabelText('Identifier'), 'new-one');
    await user.type(screen.getByLabelText(/URL \(Streamable/), 'https://x.example.com/mcp');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByRole('heading', { name: 'MCP server: Files' });
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
  });

  it('local server: command, one field per argument and free environment variables; no URL', async () => {
    mCreate.mockResolvedValue({ ...server, id: 'loc' });
    const user = userEvent.setup();
    renderAt('/dashboard/mcp/servers/new');
    await user.click(await screen.findByRole('button', { name: /Local command/ }));
    expect(screen.queryByLabelText(/URL \(Streamable/)).toBeNull();
    expect(screen.getByRole('note')).toHaveTextContent('Routerly machine');
    expect(screen.getByText('No arguments.')).toBeInTheDocument();
    await user.type(screen.getByLabelText('Name'), 'Loc');
    await user.type(screen.getByLabelText('Identifier'), 'loc');
    await user.type(screen.getByLabelText('Command'), 'npx');
    for (const a of ['-y', '@scope/server', '/tmp/a b']) {
      await user.click(screen.getByRole('button', { name: /Add argument/ }));
      const fields = screen.getAllByLabelText(/^Argument \d+$/);
      await user.type(fields[fields.length - 1]!, a);
    }
    // An empty variable is a value too.
    await user.click(screen.getByRole('button', { name: /Add variable/ }));
    await user.type(screen.getByLabelText('Variable name'), 'API_TOKEN');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mCreate).toHaveBeenCalled());
    const body = mCreate.mock.calls[0]![0] as Record<string, unknown>;
    expect(body).toMatchObject({ transport: 'stdio', stdio: { command: 'npx', args: ['-y', '@scope/server', '/tmp/a b'], env: { API_TOKEN: '' } } });
    expect(body).not.toHaveProperty('url');
    expect(body).not.toHaveProperty('headers');
  });

  // Return 2, D1: arguments with line breaks, empty strings and spaces came back rewritten.
  const tricky = ['-c', 'cd /tmp\nexec node /srv/index.mjs --stdio', '', '  spazi  '];
  const localServer = () => {
    const { url: _u, ...rest } = server;
    return { ...rest, transport: 'stdio', headerNames: [], stdio: { command: 'sh', args: tricky, envNames: ['API_TOKEN'] } };
  };

  it('local server edit: switching on one tool saves the arguments exactly as stored', async () => {
    mGet.mockResolvedValue(localServer());
    mUpdate.mockResolvedValue(server);
    const user = userEvent.setup();
    renderAt('/dashboard/mcp/servers/files');
    const fields = await screen.findAllByLabelText(/^Argument \d+$/);
    expect(fields.map(f => (f as HTMLTextAreaElement).value)).toEqual(tricky);
    expect(screen.queryByText(/Command changed/)).toBeNull();
    await user.click(screen.getByRole('radiogroup', { name: /delete_file/ }).querySelector('[aria-checked="false"]')!);
    expect(screen.queryByText(/Command changed/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mUpdate).toHaveBeenCalled());
    const body = mUpdate.mock.calls[0]![1] as { stdio: { args: string[] } };
    expect(body.stdio.args).toEqual(tricky);
    expect(body).toMatchObject({ stdio: { command: 'sh', env: { API_TOKEN: null } } });
  });

  it('local server edit: adding or removing an argument asks to discover again', async () => {
    mGet.mockResolvedValue(localServer());
    mUpdate.mockResolvedValue(server);
    const user = userEvent.setup();
    renderAt('/dashboard/mcp/servers/files');
    await screen.findAllByLabelText(/^Argument \d+$/);
    // OAuth belongs to HTTP servers.
    expect(screen.queryByRole('switch', { name: 'Use OAuth' })).toBeNull();
    await user.click(screen.getAllByRole('button', { name: 'Remove' })[2]!);
    expect(screen.getByText(/Command changed/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Add argument/ }));
    await user.type(screen.getAllByLabelText(/^Argument \d+$/)[3]!, '--x');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(mUpdate).toHaveBeenCalled());
    expect((mUpdate.mock.calls[0]![1] as { stdio: { args: string[] } }).stdio.args).toEqual(['-c', tricky[1], '  spazi  ', '--x']);
  });

  it('a rejected field is shown under it, translated; the summary only points there', async () => {
    mGet.mockResolvedValue(localServer());
    mUpdate.mockRejectedValue(Object.assign(new Error('Invalid MCP server'), { code: 'validation_failed', fields: [{ path: 'stdio.env.BAD-NAME', message: 'Invalid environment variable name' }] }));
    const user = userEvent.setup();
    renderAt('/dashboard/mcp/servers/files');
    await screen.findAllByLabelText(/^Argument \d+$/);
    await user.click(screen.getByRole('button', { name: /Add variable/ }));
    await user.type(screen.getAllByLabelText('Variable name')[1]!, 'BAD-NAME');
    await user.type(screen.getAllByLabelText('Variable value')[1]!, 'x');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/Invalid name: letters, digits and _/)).toBeInTheDocument();
    expect(screen.getByText(/check the fields marked in red/)).toBeInTheDocument();
    expect(screen.queryByText('Invalid MCP server')).toBeNull();
  });
});

describe('McpServerFormPage OAuth', () => {
  const oauth = (over: Record<string, unknown> = {}) => ({ ...server, headerNames: [], auth: { type: 'oauth', hasClientSecret: false }, oauth: { status: 'not_connected' }, ...over });
  const connected = oauth({ oauth: { status: 'connected', connectedBy: 'admin@x', connectedAt: '2026-11-26T10:00:00Z' } });

  it('is off by default and turning it on sends auth, staying on the page to authorize', async () => {
    mGet.mockResolvedValue({ ...server, headerNames: [] });
    mUpdate.mockResolvedValue(oauth());
    const user = userEvent.setup();
    const router = renderAt('/dashboard/mcp/servers/files');
    const toggle = await screen.findByRole('switch', { name: 'Use OAuth' });
    expect(toggle).not.toBeChecked();
    await user.click(toggle);
    expect(screen.getByRole('button', { name: 'Authorize' })).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Authorize' })).toBeEnabled());
    expect(mUpdate.mock.calls[0]![1]).toMatchObject({ auth: { type: 'oauth' } });
    expect(router.state.location.pathname).toBe('/dashboard/mcp/servers/files');
  });

  it('shows the missing client under the advanced settings, opened', async () => {
    mGet.mockResolvedValue(oauth());
    vi.mocked(startMcpOAuth).mockRejectedValue(Object.assign(new Error('x'), { code: 'mcp_server_oauth_client_required' }));
    const user = userEvent.setup();
    renderAt('/dashboard/mcp/servers/files');
    await user.click(await screen.findByRole('button', { name: 'Authorize' }));
    expect(await screen.findByText(/does not register clients/)).toBeInTheDocument();
    const field = screen.getByLabelText('Client ID');
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveFocus();
    expect(field.parentElement).toHaveTextContent(/does not register clients/);
    await user.type(field, 'c1');
    expect(screen.queryByText(/does not register clients/)).toBeNull();
  });

  it('a failed discovery is said as such, without asking for a client', async () => {
    mGet.mockResolvedValue(oauth());
    vi.mocked(startMcpOAuth).mockRejectedValue(Object.assign(new Error('x'), { code: 'mcp_server_oauth_discovery_failed' }));
    const user = userEvent.setup();
    renderAt('/dashboard/mcp/servers/files');
    await user.click(await screen.findByRole('button', { name: 'Authorize' }));
    expect(await screen.findByText(/Cannot find the OAuth sign-in/)).toBeInTheDocument();
    expect(screen.queryByLabelText('Client ID')).toBeNull();
  });

  it('says when a save dropped the authorization', async () => {
    mGet.mockResolvedValue(connected);
    mUpdate.mockResolvedValue(oauth());
    const user = userEvent.setup();
    renderAt('/dashboard/mcp/servers/files');
    await user.type(await screen.findByLabelText('URL (Streamable HTTP)'), '2');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText(/authorization was removed/)).toBeInTheDocument();
  });

  it('shows who authorized, disconnects after confirmation, and reports the return from the provider once', async () => {
    mGet.mockResolvedValue(connected);
    vi.mocked(disconnectMcpOAuth).mockResolvedValue({ removed: true, remoteRevoked: true });
    const user = userEvent.setup();
    const router = renderAt('/dashboard/mcp/servers/files?oauth=connected');
    expect(await screen.findByText(/The server is authorized/)).toBeInTheDocument();
    await waitFor(() => expect(router.state.location.search).toBe(''));
    expect(screen.getByText(/Authorized by admin@x/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Disconnect' }));
    mGet.mockResolvedValue(oauth());
    const buttons = screen.getAllByRole('button', { name: 'Disconnect' });
    await user.click(buttons[buttons.length - 1]!);
    expect(await screen.findByText('Not connected')).toBeInTheDocument();
    expect(disconnectMcpOAuth).toHaveBeenCalledWith('files');
  });

  it('without manage shows the state and no action', async () => {
    setAuth(['mcpgw:read']);
    mGet.mockResolvedValue(connected);
    renderAt('/dashboard/mcp/servers/files');
    expect(await screen.findByText('Connected')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Authorize|Disconnect/ })).toBeNull();
  });
});
