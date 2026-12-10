import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../api', () => ({ exportConfig: vi.fn() }));
vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));

import { ConfigTransferTab } from './ConfigTransferTab';
import { exportConfig } from '../api';
import { useAuth } from '../AuthContext';

type Fn = (...a: unknown[]) => Promise<unknown>;
const mExport = vi.mocked(exportConfig as Fn);

const READ = ['connections:read', 'spend-groups:read', 'profiles:read', 'router:read', 'experiments:read'];
const ADMIN = ['config:export', 'config:import', 'config:secrets', ...READ];
const OPERATOR = ['config:export', 'config:import', ...READ];
function renderAs(permissions: string[]) {
  vi.mocked(useAuth).mockReturnValue({ can: (p: string) => permissions.includes(p) } as unknown as ReturnType<typeof useAuth>);
  render(<MemoryRouter><ConfigTransferTab /></MemoryRouter>);
}
const download = () => screen.getByRole('button', { name: 'Download the file' });

let clicked: string[];
beforeEach(() => {
  vi.clearAllMocks();
  clicked = [];
  mExport.mockResolvedValue({ format: 'routerly-config', exportedAt: '2026-12-09T10:00:00.000Z' });
  URL.createObjectURL = vi.fn(() => 'blob:x');
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { clicked.push(this.download); });
});
afterEach(() => { vi.restoreAllMocks(); });

describe('ConfigTransferTab', () => {
  it('admin sees every section, both secret switches and the import link', () => {
    renderAs(ADMIN);
    expect(screen.getAllByRole('checkbox').map(c => c.closest('label')!.textContent)).toEqual(['Connections', 'Models', 'Spend groups', 'Profiles', 'Routers', 'Experiments']);
    expect(screen.getByRole('switch', { name: 'Router and experiment tokens' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Connection credentials' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Import a file' }).getAttribute('href')).toBe('/dashboard/settings/transfer/import');
  });

  it('operator exports and imports, with no secret switch', () => {
    renderAs(OPERATOR);
    expect(screen.queryByRole('switch')).toBeNull();
    expect(download()).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Import a file' })).toBeTruthy();
  });

  it('a role with neither permission only reads why', () => {
    renderAs(READ);
    expect(screen.getByText("You don't have permission to export or import the configuration.")).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('export only: no import; import only: no export', () => {
    renderAs(['config:export', ...READ]);
    expect(screen.queryByRole('link', { name: 'Import a file' })).toBeNull();
    expect(download()).toBeTruthy();
    document.body.innerHTML = '';
    renderAs(['config:import', ...READ]);
    expect(screen.queryByRole('button', { name: 'Download the file' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Import a file' })).toBeTruthy();
  });

  it('lists only the sections the role can read, and nothing to download without any', () => {
    renderAs(['config:export', 'router:read']);
    expect(screen.getAllByRole('checkbox')).toHaveLength(1);
    document.body.innerHTML = '';
    renderAs(['config:export']);
    expect(screen.getByText('Your role cannot read any part of the configuration.')).toBeTruthy();
    expect(download()).toHaveProperty('disabled', true);
  });

  it('downloads the chosen sections as a dated file', async () => {
    renderAs(ADMIN);
    await userEvent.click(screen.getByRole('checkbox', { name: 'Experiments' }));
    await userEvent.click(download());
    expect(mExport).toHaveBeenCalledWith({ sections: ['connections', 'models', 'spendGroups', 'profiles', 'routers'] });
    expect(clicked).toEqual(['routerly-config-2026-12-09.json']);
    expect(await screen.findByText('File downloaded: routerly-config-2026-12-09.json')).toBeTruthy();
  });

  it('secrets need a passphrase typed twice, counted like the service does, and cleared after the download', async () => {
    renderAs(ADMIN);
    await userEvent.click(screen.getByRole('switch', { name: 'Router and experiment tokens' }));
    const pass = screen.getByLabelText('Passphrase') as HTMLInputElement;
    const again = screen.getByLabelText('Repeat the passphrase') as HTMLInputElement;
    expect(pass.autocomplete).toBe('new-password');
    expect(download()).toHaveProperty('disabled', true);
    await userEvent.type(pass, '🔑🔑🔑🔑🔑🔑');
    expect(screen.getByText('Use at least 12 characters.')).toBeTruthy();
    await userEvent.type(pass, '🔑🔑🔑🔑🔑🔑');
    await userEvent.type(again, 'x');
    expect(screen.getByText('The two passphrases are different.')).toBeTruthy();
    await userEvent.clear(again);
    await userEvent.type(again, '🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑');
    await userEvent.click(download());
    expect(mExport).toHaveBeenCalledWith(expect.objectContaining({ includeTokens: true, passphrase: '🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑🔑' }));
    expect(mExport.mock.calls[0]![0]).not.toHaveProperty('includeCredentials');
    await screen.findByText(/File downloaded/);
    expect(pass.value).toBe('');
  });

  it('a secret switch goes away with the sections it needs', async () => {
    renderAs(ADMIN);
    await userEvent.click(screen.getByRole('switch', { name: 'Connection credentials' }));
    await userEvent.click(screen.getByRole('checkbox', { name: 'Connections' }));
    expect(screen.queryByRole('switch', { name: 'Connection credentials' })).toBeNull();
    expect(screen.queryByLabelText('Passphrase')).toBeNull();
    await userEvent.click(download());
    expect(mExport.mock.calls[0]![0]).not.toHaveProperty('includeCredentials');
  });

  it('says which stored credential cannot be read', async () => {
    mExport.mockRejectedValue(Object.assign(new Error('A stored credential cannot be decrypted on this instance'), {
      status: 422, code: 'config_credential_unreadable', fields: [{ path: 'connections.c-1', message: 'credential unreadable' }],
    }));
    renderAs(ADMIN);
    await userEvent.click(download());
    expect((await screen.findByRole('alert')).textContent).toContain('The credential of connection c-1 cannot be read');
  });
});
