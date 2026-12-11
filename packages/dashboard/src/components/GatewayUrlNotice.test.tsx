import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const auth = vi.hoisted(() => ({ can: (_p: string): boolean => true }));
vi.mock('../AuthContext', () => ({ useAuth: () => auth }));
vi.mock('../api', () => ({ getClients: vi.fn() }));

import { getClients } from '../api';
import { GatewayUrlNotice } from './GatewayUrlNotice';
import { gatewayInfoOf, useGatewayInfo } from '../hooks/useGatewayUrl';

const res = (baseUrl: string, extra: object = {}) => ({ enabled: true, clients: [{ baseUrl }], advertisedAddresses: [], ...extra }) as never;

beforeEach(() => {
  vi.clearAllMocks();
  auth.can = () => true;
});

describe('gatewayInfoOf (ROUT-1283)', () => {
  it('takes address, source and loopback from GET /api/clients', () => {
    expect(gatewayInfoOf(res('http://192.168.1.37:3000/', { baseUrlSource: 'request', baseUrlLoopback: false })))
      .toEqual({ url: 'http://192.168.1.37:3000', source: 'request', loopback: false });
    expect(gatewayInfoOf(res('https://gw.example.com', { baseUrlSource: 'publicUrl', baseUrlLoopback: false })))
      .toEqual({ url: 'https://gw.example.com', source: 'publicUrl', loopback: false });
  });

  it('an older service without the new fields: loopback is computed from the address', () => {
    expect(gatewayInfoOf(res('http://localhost:3000')).loopback).toBe(true);
    expect(gatewayInfoOf(res('http://10.0.0.5:3000')).loopback).toBe(false);
  });

  it('no answer: the browser origin, with its loopback state', () => {
    expect(gatewayInfoOf(null)).toEqual({ url: window.location.origin, source: 'request', loopback: true });
  });
});

function Probe() {
  const info = useGatewayInfo();
  return <span data-testid="info">{info ? `${info.url}|${info.source}|${info.loopback}` : 'loading'}</span>;
}

describe('useGatewayInfo', () => {
  it('reads GET /api/clients once', async () => {
    vi.mocked(getClients).mockResolvedValue(res('http://192.168.1.37:3000', { baseUrlSource: 'request', baseUrlLoopback: false }));
    render(<Probe />);
    expect(screen.getByTestId('info').textContent).toBe('loading');
    await waitFor(() => expect(screen.getByTestId('info').textContent).toBe('http://192.168.1.37:3000|request|false'));
    expect(getClients).toHaveBeenCalledTimes(1);
  });

  it('falls back to the browser origin when the route fails (configurator off)', async () => {
    vi.mocked(getClients).mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
    render(<Probe />);
    await waitFor(() => expect(screen.getByTestId('info').textContent).toBe(`${window.location.origin}|request|true`));
  });
});

describe('GatewayUrlNotice', () => {
  const renderNotice = (loopback: boolean | undefined) =>
    render(<MemoryRouter><GatewayUrlNotice loopback={loopback} /></MemoryRouter>);

  it('is shown only for a loopback address', () => {
    renderNotice(false);
    expect(screen.queryByTestId('gateway-url-notice')).toBeNull();
    renderNotice(undefined);
    expect(screen.queryByTestId('gateway-url-notice')).toBeNull();
    renderNotice(true);
    expect(screen.getByTestId('gateway-url-notice').textContent).toContain('only works on the machine running Routerly');
  });

  it('links to Settings for who can change them', () => {
    renderNotice(true);
    const link = screen.getByRole('link', { name: 'public URL' });
    expect(link.getAttribute('href')).toBe('/dashboard/settings/general');
    // the global `a` rule hides links in running text: the shared class makes it visible
    expect(link.className).toBe('inline-link');
  });

  it('without settings:write: no link, asks an administrator', () => {
    auth.can = p => p !== 'settings:write';
    renderNotice(true);
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.getByTestId('gateway-url-notice').textContent).toContain('Ask an administrator to set the public URL (Settings › General)');
  });
});
