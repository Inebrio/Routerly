import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RouterCreateForm } from './RouterFormShared';

const { create, navigate, copy, blocker, auth } = vi.hoisted(() => ({
  auth: { denied: [] as string[] },
  create: vi.fn(),
  navigate: vi.fn(),
  copy: vi.fn(),
  blocker: { blocked: false, proceed: vi.fn(), reset: vi.fn() },
}));

vi.mock('../../api', () => ({ createRouter: create }));
vi.mock('../../AuthContext', () => ({ useAuth: () => ({ can: (p: string) => !auth.denied.includes(p) }) }));
vi.mock('react-router-dom', () => ({ useNavigate: () => navigate }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../utils/clipboard', () => ({ writeToClipboard: copy }));
vi.mock('../../hooks/useUnsavedChanges', () => ({
  useUnsavedChanges: () => ({ isBlocked: blocker.blocked, proceed: blocker.proceed, reset: blocker.reset }),
  UnsavedChangesModal: ({ onConfirm, onCancel }: { onConfirm: () => void; onCancel: () => void }) => (
    <div><button onClick={onConfirm}>confirm leave</button><button onClick={onCancel}>cancel leave</button></div>
  ),
}));

beforeEach(() => {
  vi.clearAllMocks();
  blocker.blocked = false;
  auth.denied = [];
});

function form(kind: 'router' | 'passthrough' = 'router') {
  return render(<RouterCreateForm kind={kind} buildExtraPayload={() => ({ slug: 'test' })}
    afterCreatePath={(id) => '/routers/' + id} submitLabel="Create"><div>Extra field</div></RouterCreateForm>);
}

function enterName() {
  fireEvent.change(screen.getByPlaceholderText('routers.general.form.routerNamePlaceholder'), { target: { value: 'My router' } });
}

describe('shared router creation form', () => {
  it('submits the name and advanced settings then navigates without a token', async () => {
    create.mockResolvedValueOnce({ id: 'r1' });
    form();
    expect(screen.getByText('Extra field')).toBeTruthy();
    enterName();
    fireEvent.click(screen.getByText('common.advancedSettings'));
    fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '1200' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByText('Create'));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/routers/r1'));
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ name: 'My router', timeoutMs: 1200, traceContent: true, slug: 'test', models: [] }));
    expect(create.mock.calls[0]![0]).not.toHaveProperty('kind');
  });

  it('creates a router with quota models last on by default, and sends false when the switch is turned off (ROUT-1059)', async () => {
    create.mockResolvedValue({ id: 'r3' });
    const first = form();
    enterName();
    const sw = screen.getByRole('switch', { name: 'routers.general.form.quotaLastResortToggle' });
    expect((sw as HTMLInputElement).checked).toBe(true);
    fireEvent.click(screen.getByText('Create'));
    await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({ quotaLastResort: true })));
    first.unmount();
    form();
    enterName();
    fireEvent.click(screen.getByRole('switch', { name: 'routers.general.form.quotaLastResortToggle' }));
    fireEvent.click(screen.getByText('Create'));
    await waitFor(() => expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ quotaLastResort: false })));
  });

  it('sends no quota flag for a passthrough router', async () => {
    create.mockResolvedValueOnce({ id: 'r4', token: 'x' });
    form('passthrough');
    enterName();
    expect(screen.queryByRole('switch', { name: 'routers.general.form.quotaLastResortToggle' })).toBeNull();
    fireEvent.click(screen.getByText('Create'));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0]).not.toHaveProperty('quotaLastResort');
  });

  it('reveals the token once, copies it, and proceeds', async () => {
    create.mockResolvedValueOnce({ id: 'r2', token: 'test-token-value' });
    copy.mockResolvedValueOnce(undefined);
    form('passthrough');
    enterName();
    fireEvent.click(screen.getByText('Create'));
    expect(await screen.findByText('test-token-value')).toBeTruthy();
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ kind: 'passthrough' }));
    fireEvent.click(screen.getByText('routers.general.tokenReveal.copy'));
    await waitFor(() => expect(copy).toHaveBeenCalledWith('test-token-value'));
    expect(await screen.findByText('routers.general.tokenReveal.copied')).toBeTruthy();
    fireEvent.click(screen.getByText('routers.general.tokenReveal.goToRouter'));
    expect(navigate).toHaveBeenCalledWith('/routers/r2');
  });

  it('shows creation errors and allows a retry', async () => {
    create.mockRejectedValueOnce(new Error('Could not create router'));
    form();
    enterName();
    fireEvent.click(screen.getByText('Create'));
    expect(await screen.findByText('Could not create router')).toBeTruthy();
  });

  it('shows clipboard errors during token reveal', async () => {
    create.mockResolvedValueOnce({ id: 'r2', token: 'test-token-value' });
    copy.mockRejectedValueOnce(new Error('clipboard denied'));
    form();
    enterName();
    fireEvent.click(screen.getByText('Create'));
    await screen.findByText('test-token-value');
    fireEvent.click(screen.getByText('routers.general.tokenReveal.copy'));
    await waitFor(() => expect(copy).toHaveBeenCalled());
    expect(await screen.findByText('routers.general.errors.copyFailed')).toBeTruthy();
  });

  it('forwards unsaved-change confirmation and cancellation', () => {
    blocker.blocked = true;
    form();
    fireEvent.click(screen.getByText('cancel leave'));
    fireEvent.click(screen.getByText('confirm leave'));
    expect(blocker.reset).toHaveBeenCalled();
    expect(blocker.proceed).toHaveBeenCalled();
  });
});

// ROUT-1071: both inhibitions can be set at creation, off by default (nothing is sent while off).
describe('router creation: cache and price inhibitions (ROUT-1071)', () => {
  const cache = 'routers.general.form.inhibitCacheRewritesToggle';
  const price = 'routers.general.form.inhibitCostlierModelsToggle';
  const sw = (name: string) => screen.getByRole('switch', { name }) as HTMLInputElement;

  it('sends no inhibition while both are off', async () => {
    create.mockResolvedValueOnce({ id: 'r1' });
    form();
    enterName();
    expect(screen.queryByRole('switch', { name: cache })).toBeNull();
    fireEvent.click(screen.getByText('common.advancedSettings'));
    expect(sw(cache).checked).toBe(false);
    expect(sw(price).checked).toBe(false);
    fireEvent.click(screen.getByText('Create'));
    await waitFor(() => expect(create).toHaveBeenCalled());
    expect(create.mock.calls[0]![0]).not.toHaveProperty('inhibitCacheRewrites');
    expect(create.mock.calls[0]![0]).not.toHaveProperty('inhibitCostlierModels');
  });

  it('sends true for the inhibitions turned on', async () => {
    create.mockResolvedValueOnce({ id: 'r1' });
    form();
    enterName();
    fireEvent.click(screen.getByText('common.advancedSettings'));
    fireEvent.click(sw(cache));
    fireEvent.click(sw(price));
    fireEvent.click(screen.getByText('Create'));
    await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({ inhibitCacheRewrites: true, inhibitCostlierModels: true })));
  });

  it('locks the cache switch without optimizers:manage', () => {
    auth.denied = ['optimizers:manage'];
    form();
    fireEvent.click(screen.getByText('common.advancedSettings'));
    expect(sw(cache).disabled).toBe(true);
    expect(sw(price).disabled).toBe(false);
  });

  it('offers neither switch on a passthrough router', () => {
    form('passthrough');
    fireEvent.click(screen.getByText('common.advancedSettings'));
    expect(screen.queryByRole('switch', { name: cache })).toBeNull();
    expect(screen.queryByRole('switch', { name: price })).toBeNull();
  });
});
