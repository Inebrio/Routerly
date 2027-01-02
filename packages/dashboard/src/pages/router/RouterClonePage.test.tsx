import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import i18n from '../../i18n';

let perms: string[] = [];
vi.mock('../../AuthContext', () => ({ useAuth: () => ({ can: (p: string) => perms.includes(p) }) }));
vi.mock('../../utils/clipboard', () => ({ writeToClipboard: vi.fn() }));
vi.mock('../../api', () => ({ getRouters: vi.fn(), cloneRouter: vi.fn() }));

import { getRouters, cloneRouter } from '../../api';
import { RouterClonePage } from './RouterClonePage';

const getR = vi.mocked(getRouters) as unknown as ReturnType<typeof vi.fn>;
const clone = vi.mocked(cloneRouter) as unknown as ReturnType<typeof vi.fn>;
const WRITE = ['router:write', 'optimizers:manage', 'trace:capture'];
const mk = (o: Record<string, unknown> = {}) => ({ id: 'r1', name: 'Main', kind: 'router', models: [{ modelId: 'openai/gpt-4o' }], optimizersEnabled: false, optimizers: { steps: [] }, compactor: { enabled: false }, ...o });

function open(base = 'r1') {
  const router = createMemoryRouter([
    { path: '/dashboard/routers/new/clone', element: <RouterClonePage /> },
    { path: '/dashboard/routers', element: <div>list page</div> },
    { path: '/dashboard/routers/:id', element: <div>opened</div> },
  ], { initialEntries: [`/dashboard/routers/new/clone?base=${base}`] });
  render(<RouterProvider router={router} />);
  return router;
}
const nameInput = async () => (await screen.findByLabelText('Name')) as HTMLInputElement;
const cloneBtn = () => screen.getByRole('button', { name: 'Clone' }) as HTMLButtonElement;

describe('RouterClonePage', () => {
  beforeEach(() => { perms = WRITE; void i18n.changeLanguage('en'); getR.mockResolvedValue([mk()]); clone.mockResolvedValue({ id: 'c1', token: 'tok-1' }); });
  afterEach(() => { vi.clearAllMocks(); void i18n.changeLanguage('en'); });

  it('proposes the translated name and says what is and is not copied', async () => {
    await i18n.changeLanguage('it');
    open();
    expect(((await screen.findByLabelText('Nome')) as HTMLInputElement).value).toBe('Copia di Main');
    const notice = screen.getByRole('status').textContent!;
    expect(notice).toContain('gruppi di spesa');
    expect(notice).toContain('limiti dei token');
  });

  it('names spend groups and token limits among what is not copied (en)', async () => {
    open();
    await nameInput();
    const notice = screen.getByRole('status').textContent!;
    expect(notice).toContain('spend groups');
    expect(notice).toContain('token limits');
  });

  it('makes one call, POST clone with the explicit name, and shows the new token once', async () => {
    const router = open();
    fireEvent.change(await nameInput(), { target: { value: 'My copy' } });
    fireEvent.click(cloneBtn());
    expect(await screen.findByText('tok-1')).toBeTruthy();
    expect(clone).toHaveBeenCalledTimes(1);
    expect(clone).toHaveBeenCalledWith('r1', { name: 'My copy' });
    fireEvent.click(screen.getByRole('button', { name: /Go to router/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/dashboard/routers/c1'));
  });

  it('takes the names of the same scope only', async () => {
    getR.mockResolvedValue([mk(), mk({ id: 'r2', name: 'Main copy' }), mk({ id: 'p1', name: 'Main copy 2', kind: 'passthrough' })]);
    open();
    expect((await nameInput()).value).toBe('Main copy 2');
  });

  it('puts the name taken by an invisible router on the field', async () => {
    clone.mockRejectedValueOnce(Object.assign(new Error('taken'), { status: 409, fields: [{ path: 'name', message: 'Name already used' }] }));
    open();
    await nameInput();
    fireEvent.click(cloneBtn());
    expect(await screen.findByText('Name already used')).toBeTruthy();
  });

  it('passthrough with only the placeholder model: no token block, opens the copy', async () => {
    getR.mockResolvedValue([mk({ kind: 'passthrough', models: [{ modelId: PASSTHROUGH }] })]);
    clone.mockResolvedValueOnce({ id: 'c2' });
    const router = open();
    await nameInput();
    expect(screen.getByRole('status').textContent).toContain('needs no token');
    fireEvent.click(cloneBtn());
    await waitFor(() => expect(router.state.location.pathname).toBe('/dashboard/routers/c2'));
    expect(screen.queryByText(/Go to router/)).toBeNull();
  });

  it('passthrough with a real model announces the new token', async () => {
    getR.mockResolvedValue([mk({ kind: 'passthrough', models: [{ modelId: PASSTHROUGH }, { modelId: 'openai/gpt-4o' }] })]);
    open();
    await nameInput();
    expect(screen.getByRole('status').textContent).toContain('new token');
  });

  it.each([
    ['optimizers on', { optimizersEnabled: true }, ['router:write', 'trace:capture'], 'optimizers:manage'],
    ['trace content', { traceContent: true }, ['router:write', 'optimizers:manage'], 'trace:capture'],
    ['read only', {}, ['router:read'], 'router:write'],
  ])('%s: Clone disabled and the permission named, nothing written', async (_n, extra, have, missing) => {
    perms = have;
    getR.mockResolvedValue([mk(extra)]);
    open();
    await nameInput();
    expect(cloneBtn().disabled).toBe(true);
    expect(screen.getByText(new RegExp(missing))).toBeTruthy();
    expect(clone).not.toHaveBeenCalled();
  });

  it('everything off with only router:write: Clone is enabled', async () => {
    perms = ['router:write'];
    open();
    await nameInput();
    expect(cloneBtn().disabled).toBe(false);
  });

  it('keeps a 300-character name whole', async () => {
    const long = 'x'.repeat(300);
    getR.mockResolvedValue([mk({ name: long })]);
    open();
    expect((await nameInput()).value).toBe(`${long} copy`);
    fireEvent.click(cloneBtn());
    await waitFor(() => expect(clone).toHaveBeenCalledWith('r1', { name: `${long} copy` }));
  });

  it('source missing from the list: error and a button to the list', async () => {
    const router = open('nope');
    expect((await screen.findByRole('alert')).textContent).toBe('The original no longer exists.');
    fireEvent.click(screen.getAllByRole('button', { name: /Back to/ }).slice(-1)[0]!);
    await waitFor(() => expect(router.state.location.pathname).toBe('/dashboard/routers'));
  });

  it('list that does not load: error, no field, no Clone', async () => {
    getR.mockRejectedValue(new Error('down'));
    open();
    expect((await screen.findByRole('alert')).textContent).toBe('Could not load the original.');
    expect(screen.queryByLabelText('Name')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Clone' })).toBeNull();
  });

  it('copy gone while sending: source-gone state', async () => {
    clone.mockRejectedValueOnce(Object.assign(new Error('Router not found'), { status: 404, code: 'router_not_found' }));
    open();
    await nameInput();
    await act(async () => { fireEvent.click(cloneBtn()); });
    expect((await screen.findByRole('alert')).textContent).toBe('The original no longer exists.');
  });
});

const PASSTHROUGH = '__passthrough__';
