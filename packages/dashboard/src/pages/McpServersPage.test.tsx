import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../api', () => ({ getMcpServers: vi.fn(), updateMcpServer: vi.fn(), deleteMcpServer: vi.fn() }));
vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));

import { McpServersPage } from './McpServersPage';
import { getMcpServers, updateMcpServer, deleteMcpServer } from '../api';
import { useAuth } from '../AuthContext';

const mGet = vi.mocked(getMcpServers as () => Promise<unknown>);
const mUpdate = vi.mocked(updateMcpServer as (...a: unknown[]) => Promise<unknown>);
const mDelete = vi.mocked(deleteMcpServer as (...a: unknown[]) => Promise<unknown>);

const server = {
  id: 'files', label: 'Files', url: 'https://mcp.example.com/mcp', enabled: true, headerNames: ['Authorization'],
  allowPrivateNetwork: false, timeoutMs: 30000, maxResponseBytes: 1e6, createdAt: 'x',
  tools: { read_file: { enabled: true, scope: 'read' } },
  limits: [{ metric: 'calls', windowType: 'period', period: 'hourly', value: 2 }],
  discovered: { at: 'x', tools: [{ name: 'read_file', description: 'Read a file', inputSchema: {} }, { name: 'delete_file', inputSchema: {} }] },
};

function setAuth(perms: string[]) {
  vi.mocked(useAuth).mockReturnValue({ can: (p: string) => perms.includes(p) } as unknown as ReturnType<typeof useAuth>);
}
const renderPage = () => render(<MemoryRouter><McpServersPage /></MemoryRouter>);

beforeEach(() => {
  vi.clearAllMocks();
  mGet.mockResolvedValue([server]);
  setAuth(['mcpgw:read', 'mcpgw:manage']);
});

describe('McpServersPage', () => {
  it('lists servers with state, tools on and the calls limit, never header values', async () => {
    renderPage();
    expect(await screen.findByText('Files')).toBeInTheDocument();
    expect(screen.getByText('1 of 2 on')).toBeInTheDocument();
    expect(screen.getByText('https://mcp.example.com/mcp')).toBeInTheDocument();
    expect(screen.getByText(/2 calls/)).toBeInTheDocument();
  });

  it('every row action is a visible labelled control; edit and add lead to their own page (no row menu)', async () => {
    renderPage();
    await screen.findByText('Files');
    expect(screen.getByRole('link', { name: 'Edit Files' })).toHaveAttribute('href', '/dashboard/settings/mcp-servers/files');
    expect(screen.getByRole('button', { name: 'Turn off Files' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete Files' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Add MCP server/ })).toHaveAttribute('href', '/dashboard/settings/mcp-servers/new');
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('turns a server off from its row and shows the new state', async () => {
    mUpdate.mockResolvedValue({ ...server, enabled: false });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Turn off Files' }));
    expect(mUpdate).toHaveBeenCalledWith('files', { enabled: false });
    expect(await screen.findByRole('button', { name: 'Turn on Files' })).toBeInTheDocument();
  });

  it('deletes after confirmation', async () => {
    mDelete.mockResolvedValue(undefined);
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole('button', { name: 'Delete Files' }));
    await user.click(screen.getAllByRole('button', { name: 'Delete' }).slice(-1)[0]!);
    await waitFor(() => expect(mDelete).toHaveBeenCalledWith('files'));
    expect(await screen.findByText(/No MCP servers yet/)).toBeInTheDocument();
  });

  it('shows the empty state with the add action', async () => {
    mGet.mockResolvedValue([]);
    renderPage();
    expect(await screen.findByText(/No MCP servers yet/)).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /Add MCP server/ }).length).toBeGreaterThan(0);
  });

  it('without mcpgw:read shows the no-permission state and fetches nothing', async () => {
    setAuth([]);
    renderPage();
    expect(await screen.findByText(/do not have permission/)).toBeInTheDocument();
    expect(mGet).not.toHaveBeenCalled();
  });

  it('read-only user gets View only: no add, no toggle, no delete', async () => {
    setAuth(['mcpgw:read']);
    renderPage();
    await screen.findByText('Files');
    expect(screen.queryByRole('link', { name: /Add MCP server/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Turn off|Delete/ })).toBeNull();
    expect(screen.getByRole('link', { name: 'View Files' })).toHaveAttribute('href', '/dashboard/settings/mcp-servers/files');
    expect(screen.getByText(/mcpgw:manage/)).toBeInTheDocument();
  });
});
