import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render as rtlRender, screen, fireEvent, act, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { ReactElement } from 'react';
import i18n from '../i18n';
import * as api from '../api';
import type { ProviderReadStatus, QuotaWindowStatus } from '@routerly/shared';
import { ConnectionQuotaSection } from './ConnectionQuotaSection';
import { localTime } from '../utils/localTime';

const t = i18n.t.bind(i18n);
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: MemoryRouter });
const NOW = new Date('2026-03-10T12:00:00.000Z');
const win = (o: Partial<QuotaWindowStatus> = {}): QuotaWindowStatus => ({
  window: 'unified-5h', kind: 'session', unit: 'percent', limit: 100, used: 42, remaining: 58,
  resetsAt: '2026-03-10T15:00:00.000Z', readAt: '2026-03-10T11:00:00.000Z', origin: 'header', stale: false, ...o,
});
const inMin = (m: number) => new Date(NOW.getTime() + m * 60_000).toISOString();
/** Matches the innermost element whose whole text is `s`: values sit in their own <bdi>, so the sentence spans several nodes. */
const whole = (s: string) => (_: string, el: Element | null) =>
  el?.textContent === s && !Array.from(el.children).some(c => c.textContent === s);

beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); vi.setSystemTime(NOW); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('localTime', () => {
  it('shows only the time today and the date too on another day', () => {
    const today = localTime('2026-03-10T15:30:00.000Z', 'en', NOW);
    expect(today).toBe(new Date('2026-03-10T15:30:00.000Z').toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit' }));
    const week = localTime('2026-03-17T15:30:00.000Z', 'en', NOW);
    expect(week).not.toBe(today);
    expect(week).toContain('17');
  });
});

describe('ConnectionQuotaSection', () => {
  it('percent window: bar, percentage, remaining, local reset time and origin', async () => {
    vi.spyOn(api, 'getConnectionQuota').mockResolvedValue({ windows: [win()], weights: [], pause: null });
    render(<ConnectionQuotaSection connectionId="c1" label="Claude" canResume={false} />);
    expect(await screen.findByText('5-hour session')).toBeTruthy();
    const bar = screen.getByRole('progressbar');
    expect(bar.getAttribute('aria-valuenow')).toBe('42');
    expect(screen.getByText(whole(t('connections.quota.usedPercent', { percent: '42' })))).toBeTruthy();
    expect(screen.getByText(whole(t('connections.quota.remaining', { value: '58%' })))).toBeTruthy();
    expect(screen.getByText(whole(t('connections.quota.resetsIn', { relative: 'in 3 hours', time: localTime('2026-03-10T15:00:00.000Z', 'en', NOW) })))).toBeTruthy();
    expect(screen.getByText(t('connections.form.quota.live.origin_header'))).toBeTruthy();
    expect(screen.queryByText(t('connections.form.quota.live.stale'))).toBeNull();
  });

  it('requests and tokens: used of limit with unit and percentage; limit 0 shows values only; stale badge', async () => {
    vi.spyOn(api, 'getConnectionQuota').mockResolvedValue({ windows: [
      win({ window: 'requests', unit: 'requests', limit: 50, used: 10, remaining: 40, origin: 'measured', stale: true }),
      win({ window: 'tokens', unit: 'tokens', limit: 200000, used: 50000, remaining: 150000 }),
      (({ resetsAt: _noReset, ...w }) => w)(win({ window: 'monthly', unit: 'units', limit: 0, used: 7, remaining: 0 })),
    ], weights: [], pause: null });
    render(<ConnectionQuotaSection connectionId="c1" label="Claude" canResume={false} />);
    expect(await screen.findByText(whole(t('connections.quota.usedOf', { used: '10', limit: '50', unit: t('connections.form.quota.live.unit_requests'), percent: '20' })))).toBeTruthy();
    expect(screen.getByText(whole(t('connections.quota.usedOf', { used: (50000).toLocaleString('en'), limit: (200000).toLocaleString('en'), unit: t('connections.form.quota.live.unit_tokens'), percent: '25' })))).toBeTruthy();
    expect(screen.getByText(whole(t('connections.quota.usedOnly', { used: '7', unit: t('connections.form.quota.live.unit_units') })))).toBeTruthy();
    expect(screen.getAllByRole('progressbar')).toHaveLength(2);
    expect(screen.getAllByText(t('connections.form.quota.live.stale'))).toHaveLength(1);
  });

  it('an empty prepaid balance reads as used up, with 0 left (ROUT-1366)', async () => {
    const { resetsAt: _noReset, ...w } = win({ window: 'balance', kind: 'balance', unit: 'usd', limit: 0, used: 0, remaining: 0, origin: 'provider' });
    vi.spyOn(api, 'getConnectionQuota').mockResolvedValue({ windows: [w], weights: [], pause: null });
    render(<ConnectionQuotaSection connectionId="c1" label="DeepSeek" canResume={false} />);
    expect(await screen.findByText('Prepaid balance')).toBeTruthy();
    expect(screen.getByText(t('common.limitRows.reached'))).toBeTruthy();
    expect(screen.getByText(whole(t('connections.quota.remaining', { value: `0 ${t('connections.form.quota.live.unit_usd')}` })))).toBeTruthy();
  });

  it('no window: says no readings, never a 0% bar', async () => {
    vi.spyOn(api, 'getConnectionQuota').mockResolvedValue({ windows: [], weights: [], pause: null });
    render(<ConnectionQuotaSection connectionId="c1" label="Claude" canResume={false} />);
    expect(await screen.findByText(t('connections.quota.empty'))).toBeTruthy();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByText(/0%/)).toBeNull();
  });

  it('read error: an error message, no readings', async () => {
    vi.spyOn(api, 'getConnectionQuota').mockRejectedValue(new Error('boom'));
    render(<ConnectionQuotaSection connectionId="c1" label="Claude" canResume={false} />);
    expect((await screen.findByRole('alert')).textContent).toBe(t('connections.form.quota.live.error'));
    expect(screen.queryByText(t('connections.quota.empty'))).toBeNull();
  });

  it('connection pause: notice with end time, window and origin; no resume button without resilience:manage', async () => {
    vi.spyOn(api, 'getConnectionQuota').mockResolvedValue({ windows: [win()], weights: [],
      pause: { until: inMin(90), window: 'unified-5h', source: 'provider', scope: 'connection' } });
    render(<ConnectionQuotaSection connectionId="c1" label="Claude" canResume={false} />);
    const notice = await screen.findByTestId('connection-pause');
    expect(notice.textContent).toContain(t('connections.quota.pause.connection', { time: localTime(inMin(90), 'en', NOW) }));
    expect(notice.textContent).toContain('5-hour session');
    expect(notice.textContent).toContain(t('resilience.trace.origins.provider'));
    expect(screen.queryByRole('button', { name: t('connections.quota.pause.resume') })).toBeNull();
  });

  it('models pause: lists the paused models; a 7-day end shows its date', async () => {
    const until = new Date(NOW.getTime() + 7 * 86_400_000).toISOString();
    vi.spyOn(api, 'getConnectionQuota').mockResolvedValue({ windows: [], weights: [],
      pause: { until, window: 'unified-7d_opus', source: 'provider', scope: 'models', modelIds: ['opus-a', 'opus-b'] } });
    render(<ConnectionQuotaSection connectionId="c1" label="Claude" canResume={false} />);
    const notice = await screen.findByTestId('connection-pause');
    expect(notice.textContent).toContain(t('connections.quota.pause.models', { time: localTime(until, 'en', NOW), models: 'opus-a, opus-b' }));
    expect(localTime(until, 'en', NOW)).toContain('17');
  });

  it('a pause already over in the answer shows no notice; a running one disappears at its end', async () => {
    const spy = vi.spyOn(api, 'getConnectionQuota')
      .mockResolvedValueOnce({ windows: [], weights: [], pause: { until: inMin(-1), source: 'provider', scope: 'connection' } });
    const r = render(<ConnectionQuotaSection connectionId="c1" label="Claude" canResume={false} />);
    await screen.findByText(t('connections.quota.empty'));
    expect(screen.queryByTestId('connection-pause')).toBeNull();
    r.unmount();
    spy.mockResolvedValueOnce({ windows: [], weights: [], pause: { until: inMin(1), source: 'provider', scope: 'connection' } })
      .mockResolvedValueOnce({ windows: [], weights: [], pause: null });
    render(<ConnectionQuotaSection connectionId="c1" label="Claude" canResume={false} />);
    await screen.findByTestId('connection-pause');
    // A hidden tab does not poll: only the timer at the end of the pause reads again.
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    await act(async () => { vi.advanceTimersByTime(61_000); });
    await waitFor(() => expect(screen.queryByTestId('connection-pause')).toBeNull());
    expect(spy).toHaveBeenCalledTimes(3);
  });

  it('Resume now asks for confirmation, ends the pause of the connection and its models, then reloads', async () => {
    const pause = { until: inMin(90), source: 'provider' as const, scope: 'connection' as const };
    const q = vi.spyOn(api, 'getConnectionQuota')
      .mockResolvedValueOnce({ windows: [], weights: [], pause })
      .mockResolvedValueOnce({ windows: [], weights: [], pause: null });
    const reset = vi.spyOn(api, 'resetResilience').mockResolvedValue({ ok: true, modelIds: [] });
    const onResumed = vi.fn();
    render(<ConnectionQuotaSection connectionId="c1" label="Claude" canResume onResumed={onResumed} />);
    fireEvent.click(await screen.findByRole('button', { name: t('connections.quota.pause.resume') }));
    expect(screen.getByText(t('connections.quota.pause.confirm', { label: 'Claude' }))).toBeTruthy();
    expect(reset).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole('button', { name: t('connections.quota.pause.resume') }).slice(-1)[0]!);
    await waitFor(() => expect(reset).toHaveBeenCalledWith({ level: 'connection', id: 'c1', includeModels: true }));
    await waitFor(() => expect(screen.queryByTestId('connection-pause')).toBeNull());
    expect(q).toHaveBeenCalledTimes(2);
    expect(onResumed).toHaveBeenCalled();
  });

  it('a failed resume shows the error, keeps the button enabled and reads the quota again', async () => {
    const pause = { until: inMin(90), source: 'provider' as const, scope: 'connection' as const };
    const q = vi.spyOn(api, 'getConnectionQuota').mockResolvedValue({ windows: [], weights: [], pause });
    vi.spyOn(api, 'resetResilience').mockRejectedValue(Object.assign(new Error('Forbidden: resilience:manage'), { status: 403 }));
    render(<ConnectionQuotaSection connectionId="c1" label="Claude" canResume />);
    fireEvent.click(await screen.findByRole('button', { name: t('connections.quota.pause.resume') }));
    fireEvent.click(screen.getAllByRole('button', { name: t('connections.quota.pause.resume') }).slice(-1)[0]!);
    expect((await screen.findByRole('alert')).textContent).toBe('Forbidden: resilience:manage');
    await waitFor(() => expect(q).toHaveBeenCalledTimes(2));
    expect((screen.getByRole('button', { name: t('connections.quota.pause.resume') }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('a used-up window says «Limit reached» next to the value; the bar keeps the accent colour', async () => {
    vi.spyOn(api, 'getConnectionQuota').mockResolvedValue({ windows: [
      win({ used: 100, remaining: 0 }),
      win({ window: 'unified-7d' }),
    ], weights: [], pause: null });
    render(<ConnectionQuotaSection connectionId="c1" label="Claude" canResume={false} />);
    expect(await screen.findAllByText(t('common.limitRows.reached'))).toHaveLength(1);
    const [full, part] = screen.getAllByRole('progressbar');
    expect(full!.closest('.card')!.textContent).toContain(t('common.limitRows.reached'));
    expect(part!.closest('.card')!.textContent).not.toContain(t('common.limitRows.reached'));
    for (const bar of [full!, part!]) expect((bar.firstElementChild as HTMLElement).style.background).toBe('var(--accent)');
  });

  it('a stale reading says «non aggiornata» in Italian, never «scaduto»', async () => {
    await i18n.changeLanguage('it');
    try {
      vi.spyOn(api, 'getConnectionQuota').mockResolvedValue({ windows: [win({ origin: 'declared', stale: true })], weights: [], pause: null });
      render(<ConnectionQuotaSection connectionId="c1" label="Claude" canResume={false} />);
      const badge = await screen.findByText('non aggiornata');
      expect(badge.className).toContain('badge-warning');
      expect(screen.queryByText(/scadut/)).toBeNull();
    } finally { await i18n.changeLanguage('en'); }
  });

  it('RTL: model ids sit in a left-to-right <bdi>, the end time and the numbers in their own <bdi>', async () => {
    const until = inMin(90);
    vi.spyOn(api, 'getConnectionQuota').mockResolvedValue({ windows: [win({ window: 'requests', unit: 'requests', limit: 50, used: 10, remaining: 40 })], weights: [],
      pause: { until, window: 'unified-7d_opus', source: 'provider', scope: 'models', modelIds: ['opus-a', 'opus-b'] } });
    render(<ConnectionQuotaSection connectionId="c1" label="Claude" canResume={false} />);
    const notice = await screen.findByTestId('connection-pause');
    const isolated = Array.from(notice.querySelectorAll('bdi'));
    expect(isolated.find(b => b.textContent === 'opus-a, opus-b')?.getAttribute('dir')).toBe('ltr');
    expect(isolated.some(b => b.textContent === localTime(until, 'en', NOW))).toBe(true);
    const usage = screen.getByText(whole(t('connections.quota.usedOf', { used: '10', limit: '50', unit: t('connections.form.quota.live.unit_requests'), percent: '20' })));
    expect(Array.from(usage.querySelectorAll('bdi')).map(b => b.textContent)).toEqual(['10', '50', t('connections.form.quota.live.unit_requests'), '20']);
    expect(screen.getByText(whole(t('connections.quota.remaining', { value: `40 ${t('connections.form.quota.live.unit_requests')}` }))).querySelector('bdi')?.textContent)
      .toBe(`40 ${t('connections.form.quota.live.unit_requests')}`);
  });
});

describe('ConnectionQuotaSection live provider read', () => {
  const read = (o: Partial<ProviderReadStatus> = {}): ProviderReadStatus =>
    ({ state: 'ok', lastReadAt: '2026-03-10T11:59:00.000Z', nextReadAt: null, errorCategory: null, supported: true, ...o });
  const answer = (windows: QuotaWindowStatus[], providerRead = read()) => ({ windows, weights: [], pause: null, providerRead });
  const section = (canRefresh = true, id = 'c1') =>
    <ConnectionQuotaSection connectionId={id} label="Claude" canResume={false} canRefresh={canRefresh} />;
  const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const refresh = () => screen.queryByRole('button', { name: t('connections.quota.read.refresh') });

  it('shows the new value within the interval, without reloading the page', async () => {
    vi.spyOn(api, 'getConnectionQuota').mockResolvedValueOnce(answer([win()])).mockResolvedValue(answer([win({ used: 55, remaining: 45 })]));
    render(section());
    expect((await screen.findByRole('progressbar')).getAttribute('aria-valuenow')).toBe('42');
    await tick(20_000);
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('55');
  });

  it('a failed update keeps the last readings and says so', async () => {
    vi.spyOn(api, 'getConnectionQuota').mockResolvedValueOnce(answer([win()])).mockRejectedValue(new Error('down'));
    render(section());
    await screen.findByRole('progressbar');
    await tick(20_000);
    expect(screen.getByRole('progressbar')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toBe(t('connections.quota.read.updateFailed'));
  });

  it('a slow answer for another connection is not shown', async () => {
    let slow: (v: ReturnType<typeof answer>) => void = () => {};
    vi.spyOn(api, 'getConnectionQuota').mockImplementation(id => id === 'c1'
      ? new Promise(r => { slow = r; }) : Promise.resolve(answer([win({ used: 7, remaining: 93 })])));
    const r = render(section());
    r.rerender(section(true, 'c2'));
    await screen.findByRole('progressbar');
    await act(async () => slow(answer([win()])));
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('7');
  });

  it.each([
    ['ok', 'ok'], ['stale', 'stale'], ['unavailable', 'unavailable'], ['disabled', 'disabled'], ['unsupported', 'unsupported'],
  ] as const)('says the %s state in words, also with no window', async (state, key) => {
    vi.spyOn(api, 'getConnectionQuota').mockResolvedValue(answer([], read({ state, supported: state !== 'unsupported' })));
    render(section());
    const time = localTime('2026-03-10T11:59:00.000Z', 'en', NOW);
    expect((await screen.findByTestId('quota-read-state')).textContent).toContain(t(`connections.quota.read.${key}`, { time }));
    expect(!!refresh()).toBe(state !== 'disabled' && state !== 'unsupported');
  });

  it('a read that is off on a provider with no endpoint says there is no endpoint, with no link to turn it on', async () => {
    vi.spyOn(api, 'getConnectionQuota').mockResolvedValue(answer([], read({ state: 'disabled', supported: false })));
    render(section());
    expect((await screen.findByTestId('quota-read-state')).textContent).toContain(t('connections.quota.read.unsupported'));
    expect(screen.queryByRole('link', { name: t('connections.quota.read.turnOn') })).toBeNull();
  });

  it('an off read links to the connection form for whoever may change it', async () => {
    vi.spyOn(api, 'getConnectionQuota').mockResolvedValue(answer([], read({ state: 'disabled' })));
    render(section());
    expect((await screen.findByRole('link', { name: t('connections.quota.read.turnOn') })).getAttribute('href')).toBe('/dashboard/connections/c1/edit');
  });

  it.each(['auth', 'scope', 'timeout', 'network', 'invalid_response', 'rate_limited'] as const)('names the %s error', async errorCategory => {
    vi.spyOn(api, 'getConnectionQuota').mockResolvedValue(answer([], read({ state: 'stale', errorCategory })));
    render(section());
    const reason = t(`connections.quota.read.error.${errorCategory}`);
    expect(reason).not.toContain('connections.');
    expect((await screen.findByTestId('quota-read-state')).textContent).toContain(reason);
  });

  it('without connections:manage: bars and state, no refresh and no link', async () => {
    vi.spyOn(api, 'getConnectionQuota').mockResolvedValue(answer([win()], read({ state: 'disabled' })));
    render(section(false));
    await screen.findByRole('progressbar');
    expect(refresh()).toBeNull();
    expect(screen.queryByRole('link', { name: t('connections.quota.read.turnOn') })).toBeNull();
  });

  it('Refresh now shows what it read, says when it is too soon and when it fails', async () => {
    vi.spyOn(api, 'getConnectionQuota').mockResolvedValue(answer([win()]));
    const post = vi.spyOn(api, 'refreshConnectionQuota')
      .mockResolvedValueOnce({ read: true, providerRead: read(), windows: [win({ used: 80, remaining: 20 })] })
      .mockResolvedValueOnce({ read: false, providerRead: read(), windows: [win()] })
      .mockRejectedValueOnce(new Error(''));
    render(section());
    await screen.findByRole('progressbar');
    await act(async () => { fireEvent.click(refresh()!); });
    expect(post).toHaveBeenCalledWith('c1');
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('80');
    await act(async () => { fireEvent.click(refresh()!); });
    expect(screen.getByText(t('connections.quota.read.tooSoon'))).toBeTruthy();
    await act(async () => { fireEvent.click(refresh()!); });
    expect(screen.getByRole('alert').textContent).toBe(t('connections.quota.read.refreshFailed'));
  });
});

describe('ConnectionQuotaSection with onlyQuota (ROUT-1398)', () => {
  const rolling = win({ window: 'requests', kind: 'rolling' });
  const section = () => <ConnectionQuotaSection connectionId="c1" label="Claude" canResume={false} onlyQuota />;

  it('draws nothing while loading, on an error and with per-minute limits only', async () => {
    const get = vi.spyOn(api, 'getConnectionQuota').mockRejectedValueOnce(new Error('404'))
      .mockResolvedValue({ windows: [rolling], weights: [], pause: null });
    const { container } = render(section());
    expect(container.innerHTML).toBe('');
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(container.innerHTML).toBe('');
    await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
    expect(get).toHaveBeenCalledTimes(2);
    expect(container.innerHTML).toBe('');
  });

  it.each([
    ['a weekly window', { windows: [win({ window: 'unified-7d', kind: 'weekly' })], pause: null }],
    ['the provider read on', { windows: [], providerRead: { state: 'unavailable' as const, supported: true }, pause: null }],
    ['an active pause', { windows: [], pause: { until: inMin(30), scope: 'connection' as const, source: 'retry-after' as const } }],
  ])('shows the section with %s', async (_, data) => {
    vi.spyOn(api, 'getConnectionQuota').mockResolvedValue({ weights: [], ...data } as never);
    render(section());
    expect(await screen.findByRole('heading', { name: t('connections.quota.title') })).toBeTruthy();
  });
});
