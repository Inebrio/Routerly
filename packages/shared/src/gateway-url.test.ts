import { describe, it, expect } from 'vitest';
import { resolveGatewayUrl, isLoopbackUrl } from './gateway-url.js';

describe('resolveGatewayUrl', () => {
  it('uses the configured publicUrl, without trailing slashes', () => {
    expect(resolveGatewayUrl({ publicUrl: 'https://gw.example.com//', proto: 'http', host: '10.0.0.1:3000' }))
      .toEqual({ url: 'https://gw.example.com', source: 'publicUrl', loopback: false });
  });

  it('falls back to the request origin when publicUrl is empty or absent', () => {
    expect(resolveGatewayUrl({ publicUrl: '', proto: 'http', host: '192.168.1.37:3000' }))
      .toEqual({ url: 'http://192.168.1.37:3000', source: 'request', loopback: false });
    expect(resolveGatewayUrl({ proto: 'http', host: '192.168.1.37:3000' }).url).toBe('http://192.168.1.37:3000');
  });

  it('prefers valid x-forwarded-proto/host, first value of a list', () => {
    expect(resolveGatewayUrl({ proto: 'http', host: 'internal:3000', forwardedProto: 'https, http', forwardedHost: 'routerly.example.com, proxy' }).url)
      .toBe('https://routerly.example.com');
  });

  it('ignores invalid forwarded headers', () => {
    expect(resolveGatewayUrl({ proto: 'http', host: '192.168.1.37:3000', forwardedProto: 'javascript', forwardedHost: 'evil.com/path?x' }).url)
      .toBe('http://192.168.1.37:3000');
    expect(resolveGatewayUrl({ proto: 'http', host: '192.168.1.37:3000', forwardedHost: 'a b' }).url).toBe('http://192.168.1.37:3000');
  });

  it('accepts bracketed IPv6 hosts', () => {
    expect(resolveGatewayUrl({ proto: 'http', host: '[::1]:3000' })).toEqual({ url: 'http://[::1]:3000', source: 'request', loopback: true });
  });

  it('flags loopback addresses', () => {
    for (const host of ['localhost:3000', '127.0.0.1:3000', 'LOCALHOST', '127.0.0.5']) {
      expect(resolveGatewayUrl({ proto: 'http', host }).loopback).toBe(true);
    }
    expect(resolveGatewayUrl({ publicUrl: 'http://localhost:3000' }).loopback).toBe(true);
    expect(resolveGatewayUrl({ proto: 'http', host: 'localhost.example.com' }).loopback).toBe(false);
  });

  it('defaults to http and localhost when the request gives nothing usable', () => {
    expect(resolveGatewayUrl({ host: 'bad host' })).toEqual({ url: 'http://localhost', source: 'request', loopback: true });
  });
});

describe('isLoopbackUrl', () => {
  it('reads the host of a URL', () => {
    expect(isLoopbackUrl('http://[::1]:3000/x')).toBe(true);
    expect(isLoopbackUrl('https://gw.example.com')).toBe(false);
    expect(isLoopbackUrl('not a url')).toBe(false);
  });
});
