import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useEffect, useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { RouterLayout, useRouter } from './RouterLayout';

vi.mock('../../api', () => ({
  getRouters: vi.fn(),
}));

vi.mock('../../AuthContext', () => ({ useAuth: vi.fn() }));

import { getRouters } from '../../api';
import { useAuth } from '../../AuthContext';
const mockUseAuth = vi.mocked(useAuth);
const setPerms = (perms: string[]) =>
  mockUseAuth.mockReturnValue({ can: (p: string) => perms.includes(p) } as unknown as ReturnType<typeof useAuth>);
const mockGetRouters = vi.mocked(getRouters);

const mockRouter = {
  id: 'proj-1',
  name: 'My Router',
  models: [],
  tokens: [],
};

function renderLayout(path: string, routerId: string | undefined = 'proj-1') {
  const route = routerId
    ? `/dashboard/routers/${routerId}/general`
    : `/dashboard/routers/new`;
  return render(
    <MemoryRouter initialEntries={[path || route]}>
      <Routes>
        <Route path="/dashboard/routers/new" element={<RouterLayout />}>
          <Route path="" element={<div>New router content</div>} />
        </Route>
        <Route path="/dashboard/routers/:id" element={<RouterLayout />}>
          <Route path="general" element={<div data-testid="tab-general">General Tab</div>} />
          <Route path="routing" element={<div>Routing Tab</div>} />
          <Route path="security" element={<div>Security Tab</div>} />
          <Route path="token" element={<div>Token Tab</div>} />
          <Route path="users" element={<div>Users Tab</div>} />
        </Route>
        <Route path="/dashboard/routers" element={<div>Routers list</div>} />
      </Routes>
    </MemoryRouter>
  );
}

beforeEach(() => {
  setPerms(['optimizers:read', 'report:read']);
  mockGetRouters.mockResolvedValue([mockRouter] as never);
});

afterEach(() => vi.clearAllMocks());

describe('RouterLayout — loading state', () => {
  it('shows spinner while loading', () => {
    // Return a never-resolving promise to stay in loading state
    mockGetRouters.mockReturnValue(new Promise(() => {}));
    renderLayout('/dashboard/routers/proj-1/general');
    expect(document.querySelector('.spinner')).toBeTruthy();
  });
});

describe('RouterLayout — loaded state', () => {
  it('renders router name in heading', async () => {
    renderLayout('/dashboard/routers/proj-1/general');
    await waitFor(() => expect(screen.getByText('My Router')).toBeTruthy());
  });

  it('renders router ID below heading', async () => {
    renderLayout('/dashboard/routers/proj-1/general');
    await waitFor(() => expect(screen.getByText('proj-1')).toBeTruthy());
  });

  it('renders all 8 tabs, Dashboard first, Connect last (ROUT-883)', async () => {
    renderLayout('/dashboard/routers/proj-1/general');
    await waitFor(() => {
      expect(screen.getByText('Dashboard')).toBeTruthy();
      expect(screen.getByText('General')).toBeTruthy();
      expect(screen.getByText('Routing')).toBeTruthy();
      expect(screen.getByText('Security')).toBeTruthy();
      expect(screen.getByText('Token')).toBeTruthy();
      expect(screen.getByText('Users')).toBeTruthy();
      const labels = Array.from(document.querySelectorAll('a:not(.btn), [title="Save the router first to unlock this tab"]'))
        .map(el => el.textContent?.trim());
      expect(labels.slice(0, 2)).toEqual(['Dashboard', 'General']);
      expect(labels.filter(l => ['Connect', 'Users'].includes(l ?? ''))).toEqual(['Users', 'Connect']);
    });
  });

  it('has no Usage/Test tabs; the header links to Usage, and no link to the Playground', async () => {
    renderLayout('/dashboard/routers/proj-1/general');
    await waitFor(() => expect(screen.getByText('Usage').closest('a')!.getAttribute('href')).toBe('/dashboard/usage?router=proj-1'));
    expect(screen.queryByText('Playground')).toBeNull();
    expect(screen.queryByText('Test')).toBeNull();
    expect(document.querySelectorAll('a[href*="/dashboard/test"], a[href$="/test"], a[href$="/usage"]').length).toBe(0);
  });

  it('hides the Usage link without report:read', async () => {
    setPerms(['optimizers:read']);
    renderLayout('/dashboard/routers/proj-1/general');
    await waitFor(() => expect(screen.getByText('General')).toBeTruthy());
    expect(screen.queryByText('Usage')).toBeNull();
    expect(screen.queryByText('Playground')).toBeNull();
  });

  it('shows Clone next to Usage with router:write, pointing at the clone page', async () => {
    setPerms(['optimizers:read', 'report:read', 'router:write']);
    renderLayout('/dashboard/routers/proj-1/general');
    const link = await screen.findByRole('link', { name: /Clone/ });
    expect(link.getAttribute('href')).toBe('/dashboard/routers/new/clone?base=proj-1');
    expect(link.className).toContain('btn-secondary');
  });

  it('hides Clone without router:write', async () => {
    renderLayout('/dashboard/routers/proj-1/general');
    await waitFor(() => expect(screen.getByText('General')).toBeTruthy());
    expect(screen.queryByRole('link', { name: /Clone/ })).toBeNull();
  });

  it('marks Dashboard active on the bare router URL', async () => {
    render(
      <MemoryRouter initialEntries={['/dashboard/routers/proj-1']}>
        <Routes>
          <Route path="/dashboard/routers/:id" element={<RouterLayout />}>
            <Route index element={<div>Dashboard Tab</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    );
    await waitFor(() => {
      const tab = screen.getByText('Dashboard').closest('a')!;
      expect(tab.className).toContain('active');
    });
  });

  it('renders the outlet content for general tab', async () => {
    renderLayout('/dashboard/routers/proj-1/general');
    await waitFor(() => expect(screen.getByTestId('tab-general')).toBeTruthy());
  });
});

describe('RouterLayout — new router (no id)', () => {
  it('shows "New router" heading on the router creation route', () => {
    // no API call for new router
    render(
      <MemoryRouter initialEntries={['/dashboard/routers/new/router']}>
        <Routes>
          <Route path="/dashboard/routers/new/router" element={<RouterLayout />}>
            <Route index element={<div>New content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    );
    expect(screen.getByText('New router')).toBeTruthy();
    expect(mockGetRouters).not.toHaveBeenCalled();
  });

  it('shows "New orchestrator" heading on the orchestrator creation route', () => {
    render(
      <MemoryRouter initialEntries={['/dashboard/routers/new/orchestrator']}>
        <Routes>
          <Route path="/dashboard/routers/new/orchestrator" element={<RouterLayout />}>
            <Route index element={<div>New content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    );
    expect(screen.getByText('New orchestrator')).toBeTruthy();
  });

  it('disabled tabs show cursor:not-allowed title', () => {
    render(
      <MemoryRouter initialEntries={['/dashboard/routers/new/router']}>
        <Routes>
          <Route path="/dashboard/routers/new/router" element={<RouterLayout />}>
            <Route index element={<div />} />
          </Route>
        </Routes>
      </MemoryRouter>
    );
    // Disabled tabs render as <div title="Save the router first to unlock this tab">
    const disabledTabs = document.querySelectorAll('[title="Save the router first to unlock this tab"]');
    expect(disabledTabs.length).toBeGreaterThan(0);
  });

  it('hides the Dashboard tab: a router with no traffic has nothing to show', () => {
    render(
      <MemoryRouter initialEntries={['/dashboard/routers/new/router']}>
        <Routes>
          <Route path="/dashboard/routers/new/router" element={<RouterLayout />}>
            <Route index element={<div />} />
          </Route>
        </Routes>
      </MemoryRouter>
    );
    expect(screen.queryByText('Dashboard')).toBeNull();
  });
});

describe('RouterLayout — error state', () => {
  it('shows error when getRouters rejects', async () => {
    mockGetRouters.mockRejectedValueOnce(new Error('Network error'));
    renderLayout('/dashboard/routers/proj-1/general');
    await waitFor(() => expect(screen.getByText('Network error')).toBeTruthy());
  });

  it('shows "Router not found" when router not in list', async () => {
    mockGetRouters.mockResolvedValueOnce([{ id: 'other', name: 'Other', models: [] }] as never);
    renderLayout('/dashboard/routers/proj-1/general');
    await waitFor(() => expect(screen.getByText('Router not found')).toBeTruthy());
  });

  it('shows Back to Routers button in error state', async () => {
    mockGetRouters.mockRejectedValueOnce(new Error('fail'));
    renderLayout('/dashboard/routers/proj-1/general');
    await waitFor(() => expect(screen.getByRole('button', { name: /Back to Routers/i })).toBeTruthy());
  });
});

describe('RouterLayout — "Loading..." while router not yet in state', () => {
  it('shows "Loading..." in header during fetch', () => {
    mockGetRouters.mockReturnValue(new Promise(() => {}));
    renderLayout('/dashboard/routers/proj-1/general');
    // spinner shown, not the heading text yet
    expect(document.querySelector('.spinner')).toBeTruthy();
  });
});

describe('RouterLayout — back button navigation', () => {
  it('clicking back button navigates to /dashboard/routers', async () => {
    renderLayout('/dashboard/routers/proj-1/general');
    await waitFor(() => screen.getByTitle('Back to routers'));
    await userEvent.click(screen.getByTitle('Back to routers'));
    // After navigation, Routers list should be rendered
    await waitFor(() => expect(screen.getByText('Routers list')).toBeTruthy());
  });
});

describe('RouterLayout — active tab highlighting', () => {
  it('currentTab matches last path segment', async () => {
    renderLayout('/dashboard/routers/proj-1/general');
    await waitFor(() => screen.getByText('General'));
    // The General tab link should show primary color (active). We check it's a NavLink, not a div.
    // NavLink is rendered only for non-disabled tabs.
    const links = document.querySelectorAll('a');
    const generalLink = Array.from(links).find(a => a.textContent?.includes('General'));
    expect(generalLink).toBeTruthy();
  });
});

describe('RouterLayout — error state Back button click', () => {
  it('clicking Back to Routers in error state navigates to routers list', async () => {
    mockGetRouters.mockRejectedValueOnce(new Error('fail'));
    renderLayout('/dashboard/routers/proj-1/general');
    await waitFor(() => screen.getByRole('button', { name: /Back to Routers/i }));
    await userEvent.click(screen.getByRole('button', { name: /Back to Routers/i }));
    await waitFor(() => expect(screen.getByText('Routers list')).toBeTruthy());
  });
});

describe('useRouter hook', () => {
  it('returns outlet context when used inside RouterLayout', async () => {
    // Render a child that calls useRouter() so the hook body executes
    function Consumer() {
      const { router } = useRouter();
      return <div data-testid="proj-name">{router?.name ?? 'none'}</div>;
    }
    render(
      <MemoryRouter initialEntries={['/dashboard/routers/proj-1/general']}>
        <Routes>
          <Route path="/dashboard/routers/:id" element={<RouterLayout />}>
            <Route path="general" element={<Consumer />} />
          </Route>
        </Routes>
      </MemoryRouter>
    );
    await waitFor(() => expect(screen.getByTestId('proj-name').textContent).toBe('My Router'));
  });
});

describe('RouterLayout — compactor tab (ROUT-755)', () => {
  it('shows the Compactor tab for a router with optimizers:read', async () => {
    mockGetRouters.mockResolvedValue([{ ...mockRouter, kind: 'router' }] as never);
    renderLayout('/dashboard/routers/proj-1/general');
    await waitFor(() => expect(screen.getByText('Compactor')).toBeTruthy());
  });

  it('hides it without optimizers:read', async () => {
    setPerms([]);
    mockGetRouters.mockResolvedValue([{ ...mockRouter, kind: 'router' }] as never);
    renderLayout('/dashboard/routers/proj-1/general');
    await waitFor(() => expect(screen.getByText('General')).toBeTruthy());
    expect(screen.queryByText('Compactor')).toBeNull();
  });

  it('hides it for passthrough and orchestrator routers', async () => {
    for (const kind of ['passthrough', 'orchestrator']) {
      mockGetRouters.mockResolvedValue([{ ...mockRouter, kind }] as never);
      const { unmount } = renderLayout('/dashboard/routers/proj-1/general');
      await waitFor(() => expect(screen.getByText('General')).toBeTruthy());
      expect(screen.queryByText('Compactor')).toBeNull();
      unmount();
    }
  });
});

describe('RouterLayout — call settings tab (ROUT-841)', () => {
  it('shows Call settings for kind router only', async () => {
    mockGetRouters.mockResolvedValue([{ ...mockRouter, kind: 'router' }] as never);
    const { unmount } = renderLayout('/dashboard/routers/proj-1/general');
    await waitFor(() => expect(screen.getByText('Call settings')).toBeTruthy());
    unmount();
    mockGetRouters.mockResolvedValue([{ ...mockRouter, kind: 'passthrough' }] as never);
    renderLayout('/dashboard/routers/proj-1/general');
    await waitFor(() => expect(screen.getByText('General')).toBeTruthy());
    expect(screen.queryByText('Call settings')).toBeNull();
  });
});

describe('RouterLayout — rewrite tab (ROUT-562)', () => {
  it('shows the Rewrite tab for a router with optimizers:read, hides it otherwise', async () => {
    mockGetRouters.mockResolvedValue([{ ...mockRouter, kind: 'router' }] as never);
    const { unmount } = renderLayout('/dashboard/routers/proj-1/general');
    await waitFor(() => expect(screen.getByText('Rewrite')).toBeTruthy());
    unmount();
    setPerms([]);
    renderLayout('/dashboard/routers/proj-1/general');
    await waitFor(() => expect(screen.getByText('General')).toBeTruthy());
    expect(screen.queryByText('Rewrite')).toBeNull();
  });

  it('hides it for passthrough and orchestrator routers', async () => {
    for (const kind of ['passthrough', 'orchestrator']) {
      mockGetRouters.mockResolvedValue([{ ...mockRouter, kind }] as never);
      const { unmount } = renderLayout('/dashboard/routers/proj-1/general');
      await waitFor(() => expect(screen.getByText('General')).toBeTruthy());
      expect(screen.queryByText('Rewrite')).toBeNull();
      unmount();
    }
  });
});

describe('RouterLayout — Connect tab position (ROUT-883)', () => {
  it('is the last tab, after Users', async () => {
    renderLayout('/dashboard/routers/proj-1/general');
    await waitFor(() => expect(screen.getByText('General')).toBeTruthy());
    const hrefs = screen.getAllByRole('tab').map(tab => tab.getAttribute('href'));
    expect(hrefs[hrefs.length - 1]).toBe('/dashboard/routers/proj-1/connect');
    expect(hrefs[hrefs.length - 2]).toBe('/dashboard/routers/proj-1/users');
  });
});

describe('RouterLayout — reloadRouter (ROUT-1254)', () => {
  // A tab with local state: remounting resets it to 0.
  let mounts = 0;
  function ReloadingTab() {
    const { router, reloadRouter } = useRouter();
    const [clicks, setClicks] = useState(0);
    useEffect(() => { mounts++; }, []);
    return (
      <div>
        <span data-testid="name">{router?.name}</span>
        <span data-testid="clicks">{clicks}</span>
        <button onClick={() => setClicks(c => c + 1)}>edit</button>
        <button onClick={() => void reloadRouter()}>reload</button>
      </div>
    );
  }
  const renderReloading = () => render(
    <MemoryRouter initialEntries={['/dashboard/routers/proj-1/general']}>
      <Routes>
        <Route path="/dashboard/routers/:id" element={<RouterLayout />}>
          <Route path="general" element={<ReloadingTab />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
  beforeEach(() => { mounts = 0; });

  it('reads the router again and remounts the tab, dropping its local state', async () => {
    renderReloading();
    await screen.findByText('My Router', { selector: '[data-testid="name"]' });
    await userEvent.click(screen.getByRole('button', { name: 'edit' }));
    expect(screen.getByTestId('clicks')).toHaveTextContent('1');
    expect(mounts).toBe(1);
    mockGetRouters.mockResolvedValueOnce([{ ...mockRouter, name: 'Changed elsewhere' }] as never);
    await userEvent.click(screen.getByRole('button', { name: 'reload' }));
    await waitFor(() => expect(screen.getByTestId('name')).toHaveTextContent('Changed elsewhere'));
    expect(mockGetRouters).toHaveBeenCalledTimes(2);
    expect(screen.getByTestId('clicks')).toHaveTextContent('0');
    expect(mounts).toBe(2);
  });

  it('a failed reload shows the error and keeps the tab as it was', async () => {
    renderReloading();
    await screen.findByText('My Router', { selector: '[data-testid="name"]' });
    await userEvent.click(screen.getByRole('button', { name: 'edit' }));
    mockGetRouters.mockRejectedValueOnce(new Error('offline'));
    await userEvent.click(screen.getByRole('button', { name: 'reload' }));
    expect(await screen.findByText('The current data could not be read. Try again.')).toHaveClass('form-error');
    expect(screen.getByTestId('clicks')).toHaveTextContent('1');
    expect(mounts).toBe(1);
  });

  it('a router deleted meanwhile shows Router not found', async () => {
    renderReloading();
    await screen.findByText('My Router', { selector: '[data-testid="name"]' });
    mockGetRouters.mockResolvedValueOnce([] as never);
    await userEvent.click(screen.getByRole('button', { name: 'reload' }));
    expect(await screen.findByText('Router not found')).toBeTruthy();
  });
});
