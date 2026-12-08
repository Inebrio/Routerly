import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';

vi.mock('../api', () => ({ getClients: vi.fn(async () => ({ enabled: true, clients: [{ baseUrl: 'http://192.168.1.37:3000' }], advertisedAddresses: [], baseUrlSource: 'request', baseUrlLoopback: false })), getMcpGateway: vi.fn(), createMcpGatewaySecret: vi.fn(), updateMcpGatewaySecret: vi.fn() }));
vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));

import { McpSecretNewPage } from './McpSecretNewPage';
import { getMcpGateway, createMcpGatewaySecret, updateMcpGatewaySecret } from '../api';
import { useAuth } from '../AuthContext';

const gw = { id: 'main', label: 'Main', enabled: true, access: 'secrets', exposes: { demo: ['echo', 'add'] }, secrets: [], createdAt: 'x', endpoint: 'e' };
const setAuth = (perms: string[]) => vi.mocked(useAuth).mockReturnValue({ can: (p: string) => perms.includes(p) } as unknown as ReturnType<typeof useAuth>);
const renderPage = (path = 'new') => render(<RouterProvider router={createMemoryRouter([
  { path: '/dashboard/mcp/gateways/:id', element: <p>GATEWAY PAGE</p> },
  { path: '/dashboard/mcp/gateways/:id/secrets/new', element: <McpSecretNewPage /> },
  { path: '/dashboard/mcp/gateways/:id/secrets/:secretId', element: <McpSecretNewPage /> },
], { initialEntries: [`/dashboard/mcp/gateways/main/secrets/${path}`] })} />);
const existing = {
  id: 's1', name: 'Claude', snippet: 'sk-rt-mcpgw-ab', createdAt: '2026-11-01T00:00:00Z', expiresAt: '2026-02-01T23:59:59Z',
  limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: 3 }],
  usage: [{ metric: 'calls', window: 'daily', value: 3, current: 3, remaining: 0, resetsAt: '2026-11-26T00:00:00Z' }],
};
const withSecret = () => vi.mocked(getMcpGateway as () => Promise<unknown>).mockResolvedValue({ ...gw, secrets: [existing] });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getMcpGateway as () => Promise<unknown>).mockResolvedValue(gw);
  setAuth(['mcpgw:read', 'mcpgw:manage']);
});

describe('McpSecretNewPage', () => {
  it('creates a secret with expiry, a scope and a limit, then shows the value once with the client wiring', async () => {
    vi.mocked(createMcpGatewaySecret as (...a: unknown[]) => Promise<unknown>).mockResolvedValue({ secret: { id: 's', name: 'Cursor' }, value: 'sk-rt-mcpgw-THEVALUE' });
    const user = userEvent.setup();
    renderPage();
    await user.type(await screen.findByLabelText('Name'), 'Cursor');
    await user.click(screen.getByLabelText('Limit this secret to some tools'));
    await user.click(await screen.findByLabelText('demo__echo'));
    await user.click(screen.getByRole('button', { name: 'Create secret' }));
    expect(await screen.findByText(/It will not be shown again/)).toBeInTheDocument();
    const body = vi.mocked(createMcpGatewaySecret as (...a: unknown[]) => unknown).mock.calls[0]![1] as Record<string, unknown>;
    expect(body).toMatchObject({ name: 'Cursor', scope: { demo: ['echo'] } });
    expect(body['expiresAt']).toBeTruthy();
    expect(screen.getAllByText(/sk-rt-mcpgw-THEVALUE/).length).toBeGreaterThan(1);
    expect(screen.getAllByText(/http:\/\/192\.168\.1\.37:3000\/mcp\/gateways\/main/).length).toBeGreaterThan(0);
  });

  it('narrowing without picking a tool keeps the button off', async () => {
    const user = userEvent.setup();
    renderPage();
    await user.type(await screen.findByLabelText('Name'), 'X');
    await user.click(screen.getByLabelText('Limit this secret to some tools'));
    expect(screen.getByRole('button', { name: 'Create secret' })).toBeDisabled();
  });

  it('without mcpgw:manage the form is locked and cannot be submitted', async () => {
    setAuth(['mcpgw:read']);
    renderPage();
    expect(await screen.findByLabelText('Name')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Create secret' })).toBeDisabled();
  });

  it('edit: shows the consumption and sends only what changed, even for an expired secret', async () => {
    withSecret();
    const user = userEvent.setup();
    renderPage('s1');
    expect(await screen.findByText('Limit reached')).toBeInTheDocument();
    expect(screen.getByText('used: 3')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled();
    const max = screen.getByPlaceholderText('100');
    await user.clear(max);
    await user.type(max, '5');
    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('GATEWAY PAGE')).toBeInTheDocument();
    expect(updateMcpGatewaySecret).toHaveBeenCalledWith('main', 's1', { limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: 5 }] });
  });

  it('edit: read-only without mcpgw:manage, and an unknown secret says so', async () => {
    withSecret();
    setAuth(['mcpgw:read']);
    renderPage('s1');
    expect(await screen.findByLabelText('Name')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    renderPage('nope');
    expect(await screen.findByText('Secret not found.')).toBeInTheDocument();
  });
});
