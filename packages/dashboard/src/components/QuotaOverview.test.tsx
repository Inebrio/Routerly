import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, act, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { QuotaWindowStatus } from '@routerly/shared';
import i18n from '../i18n';
import { QuotaOverview } from './QuotaOverview';
import { getConnectionsQuota } from '../api';

const denied = vi.hoisted(() => [] as string[]);
vi.mock('../AuthContext', () => ({ useAuth: () => ({ can: (p: string) => !denied.includes(p) }) }));
vi.mock('../api', () => ({ getConnectionsQuota: vi.fn() }));
const get = vi.mocked(getConnectionsQuota as (id?: string) => Promise<unknown>);

const t = i18n.t.bind(i18n);
const win = (used: number, o: Partial<QuotaWindowStatus> = {}): QuotaWindowStatus => ({
  window: 'unified-5h', kind: 'session', unit: 'percent', limit: 100, used, remaining: 100 - used,
  readAt: '2026-03-10T11:00:00.000Z', origin: 'header', stale: false, ...o,
});
const conn = (id: string, o: Record<string, unknown> = {}) => ({ id, label: id, providerId: 'anthropic', enabled: true, windows: [win(10)], ...o });
const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const tick = () => act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
const view = (routerId?: string, notice?: string) => (
  <MemoryRouter><QuotaOverview {...(routerId ? { routerId } : {})} {...(notice ? { notice: <p>{notice}</p> } : {})} /></MemoryRouter>
);
const names = () => screen.queryAllByTestId(/^quota-card-/).map(c => c.getAttribute('data-testid')!.slice('quota-card-'.length));

beforeEach(() => { vi.useFakeTimers(); get.mockReset(); denied.length = 0; });
afterEach(() => { vi.useRealTimers(); });

describe('QuotaOverview', () => {
  it('shows each connection with quota, linked, with its bars', async () => {
    get.mockResolvedValue([conn('claude'), conn('payg', { windows: [win(1, { kind: 'rolling', window: 'requests' })] })]);
    render(view());
    await flush();
    expect(get).toHaveBeenCalledWith(undefined);
    expect(screen.getByRole('heading', { name: t('connections.quota.title') })).toBeTruthy();
    expect(names()).toEqual(['claude']);
    expect(screen.getByRole('link', { name: 'claude' }).getAttribute('href')).toBe('/dashboard/connections/claude');
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('10');
  });

  it('says disabled and paused as the connection list does', async () => {
    get.mockResolvedValue([conn('off', { enabled: false, pause: { until: new Date(Date.now() + 3_600_000).toISOString(), scope: 'connection' } })]);
    render(view());
    await flush();
    const card = screen.getByTestId('quota-card-off');
    expect(card.textContent).toContain(t('connections.list.status.disabled'));
    expect(card.querySelector('.badge-warning')).toBeTruthy();
  });

  it('asks nothing and shows nothing without connections:read, or router:read on a router', async () => {
    denied.push('connections:read');
    const { container, unmount } = render(view());
    await flush();
    expect(container.innerHTML).toBe('');
    unmount();
    denied.splice(0, 1, 'router:read');
    render(view('r1'));
    await flush();
    expect(get).not.toHaveBeenCalled();
  });

  it('without router:read the overview block is still there', async () => {
    denied.push('router:read');
    get.mockResolvedValue([conn('claude')]);
    render(view());
    await flush();
    expect(names()).toEqual(['claude']);
  });

  it('draws no block when there is nothing to show, nor its notice', async () => {
    get.mockResolvedValue([]);
    const { container } = render(view('r1', 'warning-here'));
    await flush();
    expect(container.innerHTML).toBe('');
  });

  it('shows the notice with the block', async () => {
    get.mockResolvedValue([conn('claude')]);
    render(view('r1', 'warning-here'));
    await flush();
    expect(screen.getByText('warning-here')).toBeTruthy();
  });

  it('orders by the least quota left, unknown last, then by name', async () => {
    get.mockResolvedValue([
      conn('b-unknown', { windows: [win(0, { unit: 'units', limit: 0, remaining: 0 })] }),
      conn('z-tight', { windows: [win(90)] }),
      conn('c-loose', { windows: [win(5)] }),
      conn('a-loose', { windows: [win(5)] }),
      conn('a-unread', { windows: [], providerRead: { state: 'unavailable', supported: true } }),
    ]);
    render(view());
    await flush();
    expect(names()).toEqual(['z-tight', 'a-loose', 'c-loose', 'a-unread', 'b-unknown']);
  });

  it('pages 12 at a time, polling keeps the page and a shorter list brings the last one', async () => {
    const many = Array.from({ length: 13 }, (_, i) => conn(`c${String(i).padStart(2, '0')}`));
    get.mockResolvedValue(many);
    render(view());
    await flush();
    expect(names()).toHaveLength(12);
    fireEvent.click(screen.getByText(t('common.pagination.next')));
    expect(names()).toEqual(['c12']);
    await tick();
    expect(names()).toEqual(['c12']);
    get.mockResolvedValue(many.slice(0, 3));
    await tick();
    expect(names()).toEqual(['c00', 'c01', 'c02']);
  });

  it('updates by itself', async () => {
    get.mockResolvedValueOnce([conn('claude')]).mockResolvedValue([conn('claude', { windows: [win(55)] })]);
    render(view());
    await flush();
    await tick();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('55');
  });

  it('says when the first read fails', async () => {
    get.mockRejectedValue(new Error('down'));
    render(view());
    await flush();
    expect(screen.getByRole('alert').textContent).toBe(t('connections.form.quota.live.error'));
  });

  it('keeps the last values and says the update failed', async () => {
    get.mockResolvedValueOnce([conn('claude')]).mockRejectedValue(new Error('down'));
    render(view());
    await flush();
    await tick();
    expect(names()).toEqual(['claude']);
    expect(screen.getByRole('alert').textContent).toBe(t('connections.quota.read.updateFailed'));
  });

  it('never shows the previous router, not even when its answer comes late', async () => {
    let late!: (v: unknown) => void;
    get.mockImplementation(id => id === 'r1' ? new Promise(res => { late = res; }) : Promise.resolve([conn('second')]));
    const { rerender } = render(view('r1'));
    await flush();
    rerender(view('r2'));
    await flush();
    await act(async () => { late([conn('first')]); });
    expect(names()).toEqual(['second']);
  });
});
