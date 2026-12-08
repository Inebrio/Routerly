import { describe, it, expect } from 'vitest';
import { gatewayInfoOf } from './useGatewayUrl';
import type { ClientsResponse, ClientListItem } from '../api';

const answer = (baseUrl: string, extra: Partial<ClientsResponse> = {}): ClientsResponse => ({
  enabled: true,
  clients: [{ baseUrl } as ClientListItem],
  advertisedAddresses: [],
  ...extra,
});

// ROUT-1009: the one address every connection snippet in the dashboard is built from.
describe('gatewayInfoOf', () => {
  it('uses the Public URL the server answered with, without trailing slash', () => {
    expect(gatewayInfoOf(answer('https://routerly.example.com/', { baseUrlSource: 'publicUrl', baseUrlLoopback: false })))
      .toEqual({ url: 'https://routerly.example.com', source: 'publicUrl', loopback: false });
  });

  it('keeps the request address when no Public URL is set', () => {
    expect(gatewayInfoOf(answer('http://192.168.1.37:3000', { baseUrlSource: 'request', baseUrlLoopback: false })))
      .toEqual({ url: 'http://192.168.1.37:3000', source: 'request', loopback: false });
  });

  it('flags a loopback address so the page can warn, also from an older server without the flags', () => {
    expect(gatewayInfoOf(answer('http://localhost:3000'))).toEqual({ url: 'http://localhost:3000', source: 'request', loopback: true });
    expect(gatewayInfoOf(answer('http://127.0.0.1:3000')).loopback).toBe(true);
  });

  it('falls back to the browser origin when /api/clients did not answer or listed no client', () => {
    const origin = window.location.origin;
    expect(gatewayInfoOf(null).url).toBe(origin);
    expect(gatewayInfoOf(answer('', { clients: [] })).url).toBe(origin);
  });
});
