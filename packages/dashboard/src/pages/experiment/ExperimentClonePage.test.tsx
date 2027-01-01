import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import i18n from '../../i18n';

let perms: string[] = [];
vi.mock('../../AuthContext', () => ({ useAuth: () => ({ can: (p: string) => perms.includes(p) }) }));
vi.mock('../../utils/clipboard', () => ({ writeToClipboard: vi.fn() }));
vi.mock('../../api', () => ({ getExperiments: vi.fn(), cloneExperiment: vi.fn() }));

import { getExperiments, cloneExperiment } from '../../api';
import { ExperimentClonePage } from './ExperimentClonePage';

const getE = vi.mocked(getExperiments) as unknown as ReturnType<typeof vi.fn>;
const clone = vi.mocked(cloneExperiment) as unknown as ReturnType<typeof vi.fn>;
const mk = (o: Record<string, unknown> = {}) => ({ id: 'e1', name: 'Cheap vs premium', rotation: 'sticky', variants: [], tokens: [], createdAt: '2026-07-01T00:00:00.000Z', ...o });

function open(base = 'e1') {
  const router = createMemoryRouter([
    { path: '/dashboard/routers/experiments/new/clone', element: <ExperimentClonePage /> },
    { path: '/dashboard/routers/experiments', element: <div>list page</div> },
    { path: '/dashboard/routers/experiments/:id', element: <div>opened</div> },
  ], { initialEntries: [`/dashboard/routers/experiments/new/clone?base=${base}`] });
  render(<RouterProvider router={router} />);
  return router;
}
const nameInput = async () => (await screen.findByLabelText('Name')) as HTMLInputElement;
const cloneBtn = () => screen.getByRole('button', { name: 'Clone' }) as HTMLButtonElement;

describe('ExperimentClonePage', () => {
  beforeEach(() => { perms = ['experiments:manage']; void i18n.changeLanguage('en'); getE.mockResolvedValue([mk()]); clone.mockResolvedValue({ id: 'c1', token: 'tok-1' }); });
  afterEach(() => { vi.clearAllMocks(); void i18n.changeLanguage('en'); });

  it('proposes the translated name and says what is and is not copied', async () => {
    await i18n.changeLanguage('it');
    open();
    expect(((await screen.findByLabelText('Nome')) as HTMLInputElement).value).toBe('Copia di Cheap vs premium');
    expect(screen.getByRole('status').textContent).toContain('punteggi del giudice');
  });

  it('numbers the proposed name up when taken', async () => {
    getE.mockResolvedValue([mk(), mk({ id: 'e2', name: 'Cheap vs premium copy' })]);
    open();
    expect((await nameInput()).value).toBe('Cheap vs premium copy 2');
  });

  it('makes one call with the explicit name, shows the new token once, then opens the copy', async () => {
    const router = open();
    fireEvent.change(await nameInput(), { target: { value: 'My copy' } });
    fireEvent.click(cloneBtn());
    expect(await screen.findByText('tok-1')).toBeTruthy();
    expect(clone).toHaveBeenCalledTimes(1);
    expect(clone).toHaveBeenCalledWith('e1', { name: 'My copy' });
    fireEvent.click(screen.getByRole('button', { name: /Go to experiment/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/dashboard/routers/experiments/c1'));
  });

  it('puts a name taken on the field', async () => {
    clone.mockRejectedValueOnce(Object.assign(new Error('taken'), { status: 409, fields: [{ path: 'name', message: 'Name already used' }] }));
    open();
    await nameInput();
    fireEvent.click(cloneBtn());
    expect(await screen.findByText('Name already used')).toBeTruthy();
  });

  it('shows another refusal (router or judge model gone) as an alert, nothing opened', async () => {
    clone.mockRejectedValueOnce(Object.assign(new Error('Model "m" cannot be selected'), { status: 400, code: 'model_not_selectable', fields: [{ path: 'judge.modelId', message: 'disabled' }] }));
    open();
    await nameInput();
    fireEvent.click(cloneBtn());
    expect((await screen.findByRole('alert')).textContent).toContain('cannot be selected');
  });

  it('without experiments:manage: Clone disabled and the permission named, nothing written', async () => {
    perms = ['experiments:read'];
    open();
    await nameInput();
    expect(cloneBtn().disabled).toBe(true);
    expect(screen.getByText(/experiments:manage/)).toBeTruthy();
    expect(clone).not.toHaveBeenCalled();
  });

  it('source missing from the list: error and a button to the list', async () => {
    const router = open('nope');
    expect((await screen.findByRole('alert')).textContent).toBe('The original no longer exists.');
    fireEvent.click(screen.getAllByRole('button', { name: /Back to/ }).slice(-1)[0]!);
    await waitFor(() => expect(router.state.location.pathname).toBe('/dashboard/routers/experiments'));
  });

  it('list that does not load: error, no field, no Clone', async () => {
    getE.mockRejectedValue(new Error('down'));
    open();
    expect((await screen.findByRole('alert')).textContent).toBe('Could not load the original.');
    expect(screen.queryByLabelText('Name')).toBeNull();
  });

  it('copy gone while sending: source-gone state', async () => {
    clone.mockRejectedValueOnce(Object.assign(new Error('Experiment not found'), { status: 404, code: 'experiment_not_found' }));
    open();
    await nameInput();
    await act(async () => { fireEvent.click(cloneBtn()); });
    expect((await screen.findByRole('alert')).textContent).toBe('The original no longer exists.');
  });

  it('a router of the experiment gone (404): its sentence, not "original gone", the form stays', async () => {
    clone.mockRejectedValueOnce(Object.assign(new Error('A router of the experiment no longer exists'), { status: 404, code: 'router_not_found' }));
    open();
    await nameInput();
    await act(async () => { fireEvent.click(cloneBtn()); });
    expect((await screen.findByRole('alert')).textContent).toBe('A router of the experiment no longer exists');
    expect(cloneBtn().disabled).toBe(false);
  });
});
