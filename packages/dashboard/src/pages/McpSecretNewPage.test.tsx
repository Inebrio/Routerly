import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

vi.mock('../api', () => ({ getMcpGateway: vi.fn(), createMcpGatewaySecret: vi.fn() }));
vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));

import { McpSecretNewPage } from './McpSecretNewPage';
import { getMcpGateway, createMcpGatewaySecret } from '../api';
import { useAuth } from '../AuthContext';

const gw = { id: 'main', label: 'Main', enabled: true, access: 'secrets', exposes: { demo: ['echo', 'add'] }, secrets: [], createdAt: 'x', endpoint: 'e' };
const setAuth = (perms: string[]) => vi.mocked(useAuth).mockReturnValue({ can: (p: string) => perms.includes(p) } as unknown as ReturnType<typeof useAuth>);
const renderPage = () => render(<MemoryRouter initialEntries={['/dashboard/mcp/gateways/main/secrets/new']}><Routes><Route path="/dashboard/mcp/gateways/:id/secrets/new" element={<McpSecretNewPage />} /></Routes></MemoryRouter>);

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
});
