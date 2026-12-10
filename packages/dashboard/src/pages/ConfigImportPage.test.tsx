import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../api', () => ({ previewConfigImport: vi.fn(), importConfig: vi.fn(), getModels: vi.fn(), getProfiles: vi.fn(), getRouters: vi.fn() }));
vi.mock('../AuthContext', () => ({ useAuth: vi.fn() }));

import { ConfigImportPage } from './ConfigImportPage';
import { previewConfigImport, importConfig, getModels, getProfiles, getRouters } from '../api';
import { useAuth } from '../AuthContext';

type Fn = (...a: unknown[]) => Promise<unknown>;
const mPreview = vi.mocked(previewConfigImport as Fn);
const mImport = vi.mocked(importConfig as Fn);

const doc = { format: 'routerly-config', version: 1, sections: ['routers'], routers: [{ id: 'r1', name: 'Main' }, { id: 'r2', name: 'Second' }] };
const withSecrets = { ...doc, secrets: { data: 'x' } };

const preview = (items: Record<string, unknown>[], baseRevision = 'rev1') => {
  const counts = { create: 0, update: 0, unchanged: 0, conflict: 0 } as Record<string, number>;
  for (const i of items) counts[i.action as string]! += 1;
  return { items, counts, baseRevision, secrets: 'none' };
};
const ITEMS = [
  { section: 'routers', id: 'new', name: 'Fresh', action: 'create' },
  { section: 'routers', id: 'r1', name: 'Main', action: 'update', changes: [{ field: 'name', before: 'Old', after: 'Main' }] },
  { section: 'routers', id: 'r2', name: 'Second', action: 'update', changes: [{ field: 'timeoutMs', before: 1000, after: 2000 }], tokens: { add: 1, skipped: [{ id: 't', code: 'token_in_use' }] } },
  { section: 'routers', id: 'same', name: 'Same', action: 'unchanged' },
  { section: 'routers', id: 'bad', name: 'Broken', action: 'conflict', code: 'reference_missing', detail: [{ path: 'models[0].modelId', message: 'english', ref: { section: 'models', id: 'gone/model' } }] },
];

function renderPage(permissions = ['config:import', 'config:secrets']) {
  vi.mocked(useAuth).mockReturnValue({ can: (p: string) => permissions.includes(p) } as unknown as ReturnType<typeof useAuth>);
  render(<MemoryRouter><ConfigImportPage /></MemoryRouter>);
}
const choose = async (content: unknown, name = 'config.json') => {
  const text = typeof content === 'string' ? content : JSON.stringify(content);
  await userEvent.upload(screen.getByLabelText('Configuration file') as HTMLInputElement, new File([text], name, { type: 'application/json' }));
};
const button = (name: string) => screen.getByRole('button', { name });
const compute = async () => { await userEvent.click(button('Preview')); };
const open = async (items = ITEMS as Record<string, unknown>[]) => {
  mPreview.mockResolvedValue(preview(items));
  renderPage();
  await choose(doc);
  await compute();
  await screen.findByRole('button', { name: 'Import another file' });
};
const apiError = (status: number, code: string, extra: Record<string, unknown> = {}) => Object.assign(new Error('english from the service'), { status, code, ...extra });
const row = (name: string) => screen.getByText(name).closest('[role="row"]') as HTMLElement;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getModels as Fn).mockResolvedValue([]);
  vi.mocked(getProfiles as Fn).mockResolvedValue([]);
  vi.mocked(getRouters as Fn).mockResolvedValue([]);
});

describe('ConfigImportPage', () => {
  it('shows every element with its outcome and detail in words, without an accordion', async () => {
    await open();
    expect(mPreview).toHaveBeenCalledWith({ document: doc });
    expect(within(row('Fresh')).getByText('To create')).toBeTruthy();
    expect(row('Main').textContent).toContain('Old → Main');
    expect(row('Second').textContent).toContain('Tokens to add: 1');
    expect(row('Second').textContent).toContain('Tokens left out because they are already in use: 1');
    expect(within(row('Same')).getByText('Unchanged')).toBeTruthy();
    expect(row('Broken').textContent).toContain('neither in the file nor on this instance: gone/model (Models)');
    expect(row('Broken').textContent).not.toContain('english');
    expect(document.querySelector('details')).toBeNull();
  });

  it('asks only for the lists the role can read', async () => {
    mPreview.mockResolvedValue(preview(ITEMS));
    renderPage(['config:import', 'router:read']);
    await choose(doc);
    await compute();
    await screen.findByRole('button', { name: 'Import another file' });
    expect(getRouters).toHaveBeenCalled();
    expect(getModels).not.toHaveBeenCalled();
    expect(getProfiles).not.toHaveBeenCalled();
  });

  it('names a model with its upstream id and its connection from the file, never with a generated id', async () => {
    mPreview.mockResolvedValue(preview([{ section: 'models', id: 'a1b2', action: 'create' }]));
    renderPage();
    await choose({ ...doc, sections: ['connections', 'models'], connections: [{ id: 'c1', label: 'OpenAI production' }], models: [{ id: 'a1b2', connectionId: 'c1', upstreamModelId: 'gpt-4.1' }] });
    await compute();
    expect(within(row('gpt-4.1')).getByText('OpenAI production')).toBeTruthy();
    expect(row('gpt-4.1').textContent).not.toContain('a1b2');
  });

  it('reads a file whose section is not a list, or holds nulls, without breaking', async () => {
    mPreview.mockResolvedValue(preview([{ section: 'routers', id: 'r9', action: 'create' }]));
    renderPage(['config:import', 'connections:read', 'profiles:read', 'router:read']);
    await choose({ ...doc, routers: 'no', models: [null], profiles: {} });
    await compute();
    expect(await screen.findByText('r9')).toBeTruthy();
    // The names are read after the preview: let that finish, so a failure there fails this test.
    await waitFor(() => expect(getRouters).toHaveBeenCalled());
    await new Promise(r => setTimeout(r, 0));
  });

  it('keeps by default; the chosen replacements travel as resolutions', async () => {
    mImport.mockResolvedValue({ outcome: 'success', applied: [{ section: 'routers', id: 'new', name: 'Fresh', steps: ['POST'] }], skipped: [{ section: 'routers', id: 'r2', name: 'Second', reason: 'update_needs_replace' }], tokensSkipped: [], rolledBack: [], notRolledBack: [], backups: ['/srv/backup/routers.json'], counts: { applied: 1, skipped: 1, unchanged: 1 } });
    await open();
    await userEvent.click(within(row('Main')).getByRole('radio', { name: 'Replace' }));
    await userEvent.click(button('Apply'));
    expect(mImport).toHaveBeenCalledWith({ document: doc, baseRevision: 'rev1', onConflict: 'skip', resolutions: { 'routers:r1': 'replace' } });
    expect(await screen.findByText('Import completed')).toBeTruthy();
    expect(row('Fresh').textContent).toContain('Created');
    expect(row('Second').textContent).toContain('Kept as it is');
    expect(screen.getByText('/srv/backup/routers.json')).toBeTruthy();
    expect(screen.getByText('Unchanged elements: 1')).toBeTruthy();
  });

  it('one command chooses for all the different elements', async () => {
    mImport.mockResolvedValue({ outcome: 'success', applied: [], skipped: [], tokensSkipped: [], rolledBack: [], notRolledBack: [], backups: [], counts: { unchanged: 0 } });
    await open();
    await userEvent.click(within(screen.getByRole('radiogroup', { name: 'For all the different elements' })).getByRole('radio', { name: 'Replace' }));
    await userEvent.click(button('Apply'));
    expect(mImport).toHaveBeenCalledWith(expect.objectContaining({ resolutions: { 'routers:r1': 'replace', 'routers:r2': 'replace' } }));
  });

  it('nothing to apply: kept differences disable Apply, an equal instance hides it', async () => {
    await open([ITEMS[1]!]);
    expect(button('Apply')).toHaveProperty('disabled', true);
    expect(screen.getByText(/Nothing to apply: choose Replace/)).toBeTruthy();
    document.body.innerHTML = '';
    await open([ITEMS[3]!]);
    expect(screen.queryByRole('button', { name: 'Apply' })).toBeNull();
    expect(screen.getByText('This instance already matches the file: there is nothing to apply.')).toBeTruthy();
  });

  it('refuses a file that is not an export, or of another version, before any call', async () => {
    renderPage();
    await choose('not json');
    expect(screen.getByRole('alert').textContent).toBe('This is not a Routerly configuration file.');
    await choose({ hello: 1 }, 'b.json');
    expect(screen.getByRole('alert').textContent).toBe('This is not a Routerly configuration file.');
    await choose({ ...doc, version: 2 }, 'c.json');
    expect(screen.getByRole('alert').textContent).toBe('This file uses a format that this instance does not read.');
    expect(button('Preview')).toHaveProperty('disabled', true);
    expect(mPreview).not.toHaveBeenCalled();
  });

  it('refuses a file over the limit before sending it', async () => {
    renderPage();
    await choose(`{"pad":"${'x'.repeat(10 * 1024 * 1024)}"}`);
    expect(screen.getByRole('alert').textContent).toBe('The file is larger than 10 MB.');
  });

  it('a file chosen again, also with the same name, drops the old preview', async () => {
    await open();
    await choose(doc);
    expect(screen.queryByText('Fresh')).toBeNull();
    await compute();
    expect(await screen.findByText('Fresh')).toBeTruthy();
    expect(mPreview).toHaveBeenCalledTimes(2);
  });

  it('asks the passphrase of a file with secrets, and says when it is wrong', async () => {
    mPreview.mockRejectedValue(apiError(422, 'config_import_bad_passphrase'));
    renderPage();
    await choose(withSecrets);
    expect(button('Preview')).toHaveProperty('disabled', true);
    await userEvent.type(screen.getByLabelText('Passphrase of the file'), 'wrong passphrase');
    await compute();
    expect(mPreview).toHaveBeenCalledWith({ document: withSecrets, passphrase: 'wrong passphrase' });
    expect((await screen.findByRole('alert')).textContent).toBe('Wrong passphrase, or the file was changed after the export.');
    await userEvent.click(screen.getByRole('switch', { name: 'Import without the secrets' }));
    mPreview.mockResolvedValue(preview([ITEMS[0]!]));
    await compute();
    expect(mPreview).toHaveBeenLastCalledWith({ document: withSecrets, ignoreSecrets: true });
  });

  it('without config:secrets the secrets are left out, and the page says so', async () => {
    mPreview.mockResolvedValue(preview([ITEMS[0]!]));
    renderPage(['config:import']);
    await choose(withSecrets);
    expect(screen.queryByLabelText('Passphrase of the file')).toBeNull();
    expect(screen.getByText(/Your role cannot import them/)).toBeTruthy();
    await compute();
    expect(mPreview).toHaveBeenCalledWith({ document: withSecrets, ignoreSecrets: true });
  });

  it('without config:import it only says so', () => {
    renderPage([]);
    expect(screen.getByText("You don't have permission to export or import the configuration.")).toBeTruthy();
    expect(screen.queryByLabelText('Configuration file')).toBeNull();
  });

  it('a stale preview asks to compute it again, with the choices reset', async () => {
    mImport.mockRejectedValue(apiError(409, 'config_import_stale'));
    await open();
    await userEvent.click(within(row('Main')).getByRole('radio', { name: 'Replace' }));
    await userEvent.click(button('Apply'));
    expect((await screen.findByRole('alert')).textContent).toContain('The configuration changed after the preview');
    expect(screen.queryByText('Fresh')).toBeNull();
    mPreview.mockResolvedValue(preview(ITEMS, 'rev2'));
    await userEvent.click(button('Compute the preview again'));
    await screen.findByText('Fresh');
    expect(within(row('Main')).getByRole('radio', { name: 'Keep current' }).getAttribute('aria-checked')).toBe('true');
  });

  it('a failed import reports what stayed, from the body of the refusal', async () => {
    mImport.mockRejectedValue(apiError(422, 'config_import_failed', { body: {
      error: 'config_import_failed', outcome: 'partial', applied: [], skipped: [], tokensSkipped: [], backups: [], counts: { unchanged: 0 },
      failed: { section: 'routers', id: 'new', name: 'Fresh', step: 'POST', status: 400, error: { error: 'validation_failed', message: 'name: too long' } },
      rolledBack: [{ section: 'routers', id: 'r1' }],
      notRolledBack: [{ section: 'routers', id: 'r2', reason: 'changed_since_import' }],
    } }));
    await open();
    await userEvent.click(button('Apply'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('some changes could not be undone');
    expect(alert.textContent).toContain('Stopped at Fresh (step POST, status 400)');
    expect(alert.textContent).toContain('name: too long');
    expect(row('Second').textContent).toContain('Changed by someone else in the meantime');
    expect(screen.getByText('Undone (1)')).toBeTruthy();
  });

  it.each([
    [413, 'payload_too_large', {}, 'The file is larger than 10 MB.'],
    [429, 'config_transfer_busy', {}, 'Another export or import is in progress. Try again in a moment.'],
    [422, 'config_import_unsupported', {}, 'This file uses a format that this instance does not read.'],
    [403, 'forbidden', { fields: [{ path: 'document.sections.routers', message: 'requires router:read' }] }, 'Your role cannot read these parts of the configuration: Routers'],
    [403, 'forbidden', {}, 'english from the service'],
    [400, 'validation_failed', { fields: [{ path: 'document.routers', message: 'x' }] }, 'The file is damaged: document.routers'],
    [500, 'config_backup_failed', {}, 'The safety copy of the configuration could not be written. Nothing was imported.'],
  ])('answer %i %s shows its message', async (status, code, extra, text) => {
    mPreview.mockRejectedValue(apiError(status, code, extra));
    renderPage();
    await choose(doc);
    await compute();
    expect((await screen.findByRole('alert')).textContent).toBe(text);
  });

  it('does not send twice', async () => {
    let done!: (v: unknown) => void;
    mPreview.mockReturnValue(new Promise(r => { done = r; }));
    renderPage();
    await choose(doc);
    await compute();
    expect(button('Working…')).toHaveProperty('disabled', true);
    done(preview([ITEMS[0]!]));
    await waitFor(() => expect(screen.getByText('Fresh')).toBeTruthy());
    expect(mPreview).toHaveBeenCalledTimes(1);
  });
});
