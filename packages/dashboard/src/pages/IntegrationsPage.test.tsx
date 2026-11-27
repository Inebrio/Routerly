import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';

vi.mock('../api', () => ({ getIntegrations: vi.fn(), updateIntegration: vi.fn(), deleteIntegration: vi.fn() }));
vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));

import { IntegrationsPage } from './IntegrationsPage';
import { getIntegrations, updateIntegration, deleteIntegration } from '../api';
import { useAuth } from '../AuthContext';

const mList = vi.mocked(getIntegrations as (...a: unknown[]) => Promise<unknown>);
const mUpdate = vi.mocked(updateIntegration as (...a: unknown[]) => Promise<unknown>);
const mDelete = vi.mocked(deleteIntegration as (...a: unknown[]) => Promise<unknown>);

const otel = { id: '11111111-aaaa', type: 'otel', enabled: true, endpoint: 'http://otel:4318', protocol: 'http', traces: { enabled: true, sampleRate: 0.1 } };
const prom = { id: '22222222-bbbb', type: 'prometheus', enabled: true };
const prom2 = { id: '33333333-cccc', type: 'prometheus', enabled: false };

function renderPage(can = true) {
  vi.mocked(useAuth).mockReturnValue({ can: () => can } as unknown as ReturnType<typeof useAuth>);
  const router = createMemoryRouter([
    { path: '/dashboard/settings/integrations', element: <IntegrationsPage /> },
    { path: '/dashboard/settings/integrations/:id', element: <p>FORM PAGE</p> },
  ], { initialEntries: ['/dashboard/settings/integrations'] });
  render(<RouterProvider router={router} />);
  return router;
}

beforeEach(() => {
  vi.clearAllMocks();
  mList.mockResolvedValue([otel, prom, prom2]);
});

describe('IntegrationsPage', () => {
  it('shows type, destination, state and traces, visible row actions and never an id', async () => {
    renderPage();
    const row = (await screen.findByText('http://otel:4318')).closest('tr')!;
    expect(within(row).getByText('OpenTelemetry')).toBeTruthy();
    expect(within(row).getByText('On')).toBeTruthy();
    expect(within(row).getByText('On (10%)')).toBeTruthy();
    expect(within(row).getByRole('link', { name: /^Edit OpenTelemetry/ })).toBeTruthy();
    expect(within(row).getByRole('button', { name: /^Turn off OpenTelemetry/ })).toBeTruthy();
    expect(within(row).getByRole('button', { name: /^Delete OpenTelemetry/ })).toBeTruthy();
    expect(screen.getAllByText('Not available')).toHaveLength(2);
    expect(screen.getAllByText(/Not in use/)).toHaveLength(1);
    expect(document.body.textContent).not.toContain('11111111');
    expect(document.querySelector('form, input')).toBeNull();
  });

  it('a click on the row opens the edit page', async () => {
    const router = renderPage();
    await userEvent.click(await screen.findByText('http://otel:4318'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/dashboard/settings/integrations/11111111-aaaa'));
  });

  it('turns an integration off; a failure names it and leaves the row as it was', async () => {
    mUpdate.mockResolvedValueOnce({ ...otel, enabled: false }).mockRejectedValueOnce(new Error('gone'));
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: /^Turn off OpenTelemetry/ }));
    expect(mUpdate).toHaveBeenCalledWith(otel.id, { enabled: false });
    await userEvent.click(await screen.findByRole('button', { name: /^Turn on OpenTelemetry/ }));
    expect((await screen.findByRole('alert')).textContent).toBe('OpenTelemetry (http://otel:4318): gone');
    expect(screen.getByRole('button', { name: /^Turn on OpenTelemetry/ })).toBeTruthy();
  });

  it('deletes only after the confirmation dialog', async () => {
    mDelete.mockResolvedValue(undefined);
    renderPage();
    const del = await screen.findByRole('button', { name: /^Delete OpenTelemetry/ });
    await userEvent.click(del);
    expect(screen.getByText(/Delete the OpenTelemetry integration to http:\/\/otel:4318\?/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mDelete).not.toHaveBeenCalled();
    await userEvent.click(del);
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.queryByText('http://otel:4318')).toBeNull());
    expect(mDelete).toHaveBeenCalledWith(otel.id);
  });

  it('empty: the shared empty state with one action', async () => {
    mList.mockResolvedValue([]);
    renderPage();
    const empty = await screen.findByTestId('empty-state');
    expect(within(empty).getAllByRole('link')).toHaveLength(1);
    expect(within(empty).getByRole('link', { name: /Add integration/ }).getAttribute('href')).toBe('/dashboard/settings/integrations/new');
  });

  it('load error', async () => {
    mList.mockRejectedValue(new Error('boom'));
    renderPage();
    expect((await screen.findByRole('alert')).textContent).toBe('boom');
  });

  it('without settings:write: message and no request', async () => {
    renderPage(false);
    expect(await screen.findByText(/don't have permission/)).toBeTruthy();
    expect(mList).not.toHaveBeenCalled();
  });
});
