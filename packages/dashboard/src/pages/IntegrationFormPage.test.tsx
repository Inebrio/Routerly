import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider, Link } from 'react-router-dom';

vi.mock('../api', () => ({ getIntegration: vi.fn(), getIntegrations: vi.fn(), createIntegration: vi.fn(), updateIntegration: vi.fn(), testIntegration: vi.fn() }));
vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));

import { IntegrationFormPage } from './IntegrationFormPage';
import { getIntegration, getIntegrations, createIntegration, updateIntegration, testIntegration } from '../api';
import { useAuth } from '../AuthContext';

type Fn = (...a: unknown[]) => Promise<unknown>;
const mGet = vi.mocked(getIntegration as Fn);
const mList = vi.mocked(getIntegrations as Fn);
const mCreate = vi.mocked(createIntegration as Fn);
const mUpdate = vi.mocked(updateIntegration as Fn);
const mTest = vi.mocked(testIntegration as Fn);

const BASE = '/dashboard/settings/integrations';
const hook = { id: 'h1', type: 'webhook', enabled: true, url: 'https://x.test/hook', secret: '********', headers: { 'X-Key': '********' } };

function renderAt(path: string, can = true) {
  vi.mocked(useAuth).mockReturnValue({ can: () => can } as unknown as ReturnType<typeof useAuth>);
  const router = createMemoryRouter([
    { path: BASE, element: <p>LIST PAGE</p> },
    { path: `${BASE}/new`, element: <><Link to={BASE}>away</Link><IntegrationFormPage /></> },
    { path: `${BASE}/:id`, element: <><Link to={BASE}>away</Link><IntegrationFormPage /></> },
  ], { initialEntries: [path] });
  render(<RouterProvider router={router} />);
  return router;
}
const save = () => userEvent.click(screen.getByRole('button', { name: 'Save' }));

beforeEach(() => {
  vi.clearAllMocks();
  mList.mockResolvedValue([]);
  mGet.mockResolvedValue(hook);
});

describe('IntegrationFormPage', () => {
  it('picks the type, creates and lands on the new page, with no Test before saving', async () => {
    mCreate.mockResolvedValue({ ...hook, id: 'new1' });
    const router = renderAt(`${BASE}/new`);
    await userEvent.click(await screen.findByRole('button', { name: /^Webhook/ }));
    await userEvent.type(await screen.findByLabelText('URL'), 'https://x.test/hook');
    expect(screen.queryByRole('button', { name: 'Test' })).toBeNull();
    await save();
    await waitFor(() => expect(router.state.location.pathname).toBe(`${BASE}/new1`));
    expect(mCreate).toHaveBeenCalledWith({ type: 'webhook', enabled: true, url: 'https://x.test/hook' });
    expect(screen.queryByText('Unsaved changes')).toBeNull();
  });

  it('every type shows its fields', async () => {
    for (const [type, label] of [['prometheus', /Bearer token/], ['otel', 'Collector endpoint'], ['datadog', 'API key'], ['grafana', 'Remote write URL'], ['influxdb', 'Bucket'], ['webhook', 'URL']] as const) {
      renderAt(`${BASE}/new?type=${type}`);
      expect(await screen.findByLabelText(label)).toBeTruthy();
      document.body.innerHTML = '';
    }
  });

  it('a second Prometheus is not offered: reason and link to the existing one', async () => {
    mList.mockResolvedValue([{ id: 'p1', type: 'prometheus', enabled: true }]);
    renderAt(`${BASE}/new?type=prometheus`);
    expect(await screen.findByText(/Already configured/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Prometheus/ })).toBeNull();
    expect(screen.getByRole('link', { name: 'Open it' }).getAttribute('href')).toBe(`${BASE}/p1`);
  });

  it('saving untouched secrets keeps them and goes back to the list', async () => {
    mUpdate.mockResolvedValue(hook);
    const router = renderAt(`${BASE}/h1`);
    expect(await screen.findByLabelText(/^Secret/)).toHaveProperty('placeholder', 'Stored – leave empty to keep');
    await save();
    await waitFor(() => expect(router.state.location.pathname).toBe(BASE));
    expect(mUpdate).toHaveBeenCalledWith('h1', { type: 'webhook', enabled: true, url: 'https://x.test/hook', headers: { 'X-Key': '********' } });
  });

  it('removes an optional secret and all headers', async () => {
    mUpdate.mockResolvedValue(hook);
    renderAt(`${BASE}/h1`);
    await screen.findByLabelText(/^Secret/);
    const [removeSecret, removeHeader] = screen.getAllByRole('button', { name: 'Remove' });
    await userEvent.click(removeSecret!);
    expect(screen.getByPlaceholderText('Will be removed when you save')).toBeTruthy();
    await userEvent.click(removeHeader!);
    await save();
    expect(mUpdate).toHaveBeenCalledWith('h1', expect.objectContaining({ secret: null, headers: {} }));
  });

  it('puts the server message under the rejected field', async () => {
    mUpdate.mockRejectedValue(Object.assign(new Error('Invalid integration'), { fields: [{ path: 'url', message: 'must be a valid http(s) URL' }] }));
    renderAt(`${BASE}/h1`);
    const url = await screen.findByLabelText('URL');
    await save();
    expect(await screen.findByText('must be a valid http(s) URL')).toBeTruthy();
    expect(url.getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByText('Not saved: check the fields marked in red.')).toBeTruthy();
  });

  it('trace export keeps the sample rate in Advanced settings', async () => {
    mUpdate.mockResolvedValue(hook);
    renderAt(`${BASE}/h1`);
    await userEvent.click(await screen.findByRole('switch', { name: /Export request traces/ }));
    expect(screen.queryByLabelText('Sample rate')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: /Advanced settings/ }));
    expect(screen.getByLabelText('Sample rate')).toBeTruthy();
    await save();
    expect(mUpdate).toHaveBeenCalledWith('h1', expect.objectContaining({ traces: { enabled: true } }));
  });

  it('asks before leaving with unsaved changes', async () => {
    const router = renderAt(`${BASE}/h1`);
    await userEvent.type(await screen.findByLabelText('URL'), 'x');
    await userEvent.click(screen.getByText('away'));
    expect(await screen.findByText('Unsaved changes')).toBeTruthy();
    expect(router.state.location.pathname).toBe(`${BASE}/h1`);
  });

  it('Test is off while there are unsaved changes and back on when the value is restored', async () => {
    renderAt(`${BASE}/h1`);
    const url = await screen.findByLabelText('URL');
    const test = screen.getByRole('button', { name: 'Test' });
    expect(test).toHaveProperty('disabled', false);
    await userEvent.type(url, 'x');
    expect(test).toHaveProperty('disabled', true);
    expect(screen.getByText(/Save your changes to test them/)).toBeTruthy();
    await userEvent.type(url, '{backspace}');
    expect(test).toHaveProperty('disabled', false);
  });

  it('translates the outcome and shows the raw detail only when it helps', async () => {
    mTest.mockResolvedValueOnce({ ok: true, code: 'reachable', status: 200, message: 'Webhook responded successfully.' })
      .mockResolvedValueOnce({ ok: false, code: 'unreachable', message: 'fetch failed' })
      .mockResolvedValueOnce({ ok: false, code: 'brand_new', message: 'something new' })
      .mockRejectedValueOnce(new Error('Forbidden'));
    renderAt(`${BASE}/h1`);
    const test = await screen.findByRole('button', { name: 'Test' });
    await userEvent.click(test);
    expect((await screen.findByRole('status')).textContent).toBe('The destination answered.');
    await userEvent.click(test);
    expect((await screen.findByRole('alert')).textContent).toBe('Destination not reachable.fetch failed');
    await userEvent.click(test);
    expect((await screen.findByRole('alert')).textContent).toContain('something new');
    await userEvent.click(test);
    expect(await screen.findByText('Forbidden')).toBeTruthy();
  });

  it('keeps a saved Datadog site outside the list as it is', async () => {
    mGet.mockResolvedValue({ id: 'd1', type: 'datadog', enabled: true, apiKey: '********', site: 'bogus.example' });
    renderAt(`${BASE}/d1`);
    expect(await screen.findByRole('combobox', { name: 'Site' })).toHaveProperty('textContent', expect.stringContaining('bogus.example'));
  });

  it('unknown id: error and a way back', async () => {
    mGet.mockRejectedValue(Object.assign(new Error('Integration "nope" not found'), { code: 'integration_not_found' }));
    renderAt(`${BASE}/nope`);
    expect((await screen.findByRole('alert')).textContent).toBe('This integration does not exist or has been deleted.');
    expect(screen.getByRole('button', { name: /Integrations/ })).toBeTruthy();
  });

  it('without settings:write: message and no request', async () => {
    renderAt(`${BASE}/h1`, false);
    expect(await screen.findByText(/don't have permission/)).toBeTruthy();
    expect(mGet).not.toHaveBeenCalled();
  });
});
