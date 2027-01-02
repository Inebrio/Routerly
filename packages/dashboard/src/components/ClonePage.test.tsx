import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import i18n from '../i18n';
import { ClonePage } from './ClonePage';

vi.mock('../utils/clipboard', () => ({ writeToClipboard: vi.fn() }));

type Copy = { id: string; token?: string };
const apiError = (message: string, extra: Record<string, unknown> = {}) => Object.assign(new Error(message), extra);

function setup(opts: Partial<React.ComponentProps<typeof ClonePage>> = {}) {
  const onClone = vi.fn<(name: string) => Promise<Copy>>().mockResolvedValue({ id: 'c1' });
  const router = createMemoryRouter([
    { path: '/start', element: <ClonePage sourceName="Main" takenNames={[]} backPath="/list" backTitle="Back to list" openLabel="Open it"
        notice="what is copied" sourceGoneCode="router_not_found" onClone={onClone} openPath={id => `/open/${id}`} {...opts} /> },
    { path: '/list', element: <div>list page</div> },
    { path: '/open/:id', element: <div>opened</div> },
  ], { initialEntries: ['/start'] });
  render(<RouterProvider router={router} />);
  return { onClone, router };
}
const nameInput = () => screen.getByLabelText('Name') as HTMLInputElement;
const cloneBtn = () => screen.getByRole('button', { name: 'Clone' }) as HTMLButtonElement;

describe('ClonePage', () => {
  beforeEach(() => { void i18n.changeLanguage('en'); });
  afterEach(() => { void i18n.changeLanguage('en'); });

  it('proposes the name, shows the title and the notice from the caller', () => {
    setup();
    expect(screen.getByRole('heading').textContent).toBe('Clone Main');
    expect(nameInput().value).toBe('Main copy');
    expect(screen.getByText('what is copied')).toBeTruthy();
  });

  it('counts up when the proposed name is taken', () => {
    setup({ takenNames: ['main copy', 'Main copy 2'] });
    expect(nameInput().value).toBe('Main copy 3');
  });

  it.each([['it', 'Copia di X', 'Copia di X 2'], ['de', 'X Kopie', 'X Kopie 2'], ['ar', 'نسخة من X', 'نسخة من X 2'], ['en', 'X copy', 'X copy 2']])(
    'translates the proposed name in %s with the real catalog', async (lang, first, second) => {
      await i18n.changeLanguage(lang);
      const { unmount } = render(<RouterProvider router={createMemoryRouter([{ path: '/', element: <ClonePage sourceName="X" takenNames={[]} backPath="/" backTitle="b" openLabel="o" sourceGoneCode="router_not_found" onClone={vi.fn()} openPath={String} /> }])} />);
      expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe(first);
      unmount();
      render(<RouterProvider router={createMemoryRouter([{ path: '/', element: <ClonePage sourceName="X" takenNames={[first]} backPath="/" backTitle="b" openLabel="o" sourceGoneCode="router_not_found" onClone={vi.fn()} openPath={String} /> }])} />);
      expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe(second);
    });

  it('disables Clone and names the missing permission', () => {
    const { onClone } = setup({ missingPermission: 'optimizers:manage' });
    expect(cloneBtn().disabled).toBe(true);
    expect(screen.getByText(/optimizers:manage/)).toBeTruthy();
    fireEvent.submit(nameInput().closest('form')!);
    expect(onClone).not.toHaveBeenCalled();
  });

  it('disables Clone for an empty or blank name', () => {
    setup();
    fireEvent.change(nameInput(), { target: { value: '   ' } });
    expect(cloneBtn().disabled).toBe(true);
  });

  it('shows the name taken error on the field and keeps the name', async () => {
    const { onClone } = setup();
    onClone.mockRejectedValueOnce(apiError('A router named "Main copy" already exists', { status: 409, fields: [{ path: 'name', message: 'Name already used' }] }));
    fireEvent.click(cloneBtn());
    expect((await screen.findByText('Name already used')).textContent).toBe('Name already used');
    expect(nameInput().getAttribute('aria-invalid')).toBe('true');
    expect(nameInput().value).toBe('Main copy');
    fireEvent.change(nameInput(), { target: { value: 'Other' } });
    expect(screen.queryByText('Name already used')).toBeNull();
  });

  it('shows the source-gone state with a button to the list on the source-gone code', async () => {
    const { onClone, router } = setup();
    onClone.mockRejectedValueOnce(apiError('Router not found', { status: 404, code: 'router_not_found' }));
    fireEvent.click(cloneBtn());
    expect((await screen.findByRole('alert')).textContent).toBe('The original no longer exists.');
    expect(screen.queryByLabelText('Name')).toBeNull();
    fireEvent.click(screen.getAllByRole('button', { name: 'Back to list' }).slice(-1)[0]!);
    await waitFor(() => expect(router.state.location.pathname).toBe('/list'));
  });

  it('shows the service message when the router is not assigned (403)', async () => {
    const { onClone } = setup();
    onClone.mockRejectedValueOnce(apiError('Router not assigned', { status: 403, code: 'router_not_assigned' }));
    fireEvent.click(cloneBtn());
    expect((await screen.findByRole('alert')).textContent).toBe('Router not assigned');
  });

  it('sends one request on a double click', async () => {
    const { onClone } = setup();
    let release!: (c: Copy) => void;
    onClone.mockReturnValueOnce(new Promise(r => { release = r; }));
    const form = nameInput().closest('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(cloneBtn().disabled).toBe(true);
    await act(async () => { release({ id: 'c1' }); });
    expect(onClone).toHaveBeenCalledTimes(1);
  });

  it('opens the copy at once when there is no token', async () => {
    const { onClone, router } = setup();
    fireEvent.change(nameInput(), { target: { value: 'My own name' } });
    fireEvent.click(cloneBtn());
    await waitFor(() => expect(router.state.location.pathname).toBe('/open/c1'));
    expect(onClone).toHaveBeenCalledWith('My own name');
    // No leave confirmation although the name was edited.
    expect(screen.queryByText(/unsaved/i)).toBeNull();
  });

  it('shows the token once, then opens the copy with the label from the caller', async () => {
    const { onClone, router } = setup();
    onClone.mockResolvedValueOnce({ id: 'c1', token: 'tok-abc' });
    fireEvent.change(nameInput(), { target: { value: 'Edited' } });
    fireEvent.click(cloneBtn());
    expect(await screen.findByText('tok-abc')).toBeTruthy();
    expect(screen.queryByLabelText('Name')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Open it/ }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/open/c1'));
    expect(router.state.location.pathname).toBe('/open/c1');
  });

  it('leaves with the token shown without asking for confirmation', async () => {
    const { onClone, router } = setup();
    onClone.mockResolvedValueOnce({ id: 'c1', token: 'tok-abc' });
    fireEvent.change(nameInput(), { target: { value: 'Edited' } });
    fireEvent.click(cloneBtn());
    await screen.findByText('tok-abc');
    await act(async () => { await router.navigate('/list'); });
    expect(router.state.location.pathname).toBe('/list');
  });

  it('retries after a server error with the same name and makes one copy', async () => {
    const { onClone, router } = setup();
    onClone.mockRejectedValueOnce(apiError('boom', { status: 500 }));
    fireEvent.click(cloneBtn());
    expect((await screen.findByRole('alert')).textContent).toBe('boom');
    expect(nameInput().value).toBe('Main copy');
    expect(cloneBtn().disabled).toBe(false);
    fireEvent.click(cloneBtn());
    await waitFor(() => expect(router.state.location.pathname).toBe('/open/c1'));
    expect(onClone).toHaveBeenCalledTimes(2);
    expect(onClone.mock.calls.map(c => c[0])).toEqual(['Main copy', 'Main copy']);
  });

  it('shows a generic message when the network is down and allows another try', async () => {
    const { onClone } = setup();
    onClone.mockRejectedValueOnce(Object.assign(new Error(''), {}));
    fireEvent.click(cloneBtn());
    expect((await screen.findByRole('alert')).textContent).toBe(i18n.t('routers.general.errors.saveFailed'));
    expect(cloneBtn().disabled).toBe(false);
  });

  it('shows the service message on an unexpected 403 and keeps Clone usable', async () => {
    const { onClone } = setup();
    onClone.mockRejectedValueOnce(apiError('Required permission: trace:capture', { status: 403 }));
    fireEvent.click(cloneBtn());
    expect((await screen.findByRole('alert')).textContent).toBe('Required permission: trace:capture');
    expect(cloneBtn().disabled).toBe(false);
  });

  it('asks before leaving with an edited name, not with the proposed one', async () => {
    const { router } = setup();
    await act(async () => { await router.navigate('/list'); });
    expect(router.state.location.pathname).toBe('/list');
  });

  it('asks before leaving with an edited name', async () => {
    const { router } = setup();
    fireEvent.change(nameInput(), { target: { value: 'Edited' } });
    act(() => { void router.navigate('/list'); });
    expect(await screen.findByText(i18n.t('common.unsavedChanges.title'))).toBeTruthy();
    expect(router.state.location.pathname).toBe('/start');
  });

  it('shows the fatal message instead of the form', () => {
    setup({ fatal: 'Could not load the original.', sourceName: '' });
    expect(screen.getByRole('alert').textContent).toBe('Could not load the original.');
    expect(screen.queryByLabelText('Name')).toBeNull();
  });
});
