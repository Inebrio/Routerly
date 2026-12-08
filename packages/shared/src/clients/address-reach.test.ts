import { describe, it, expect } from 'vitest';
import { mcpAddressReach, needsAllowHttp } from './address-reach.js';

describe('mcpAddressReach', () => {
  it.each([
    ['http://localhost:3000', 'loopback'],
    ['http://localhost', 'loopback'],
    ['http://127.0.0.1:3000', 'loopback'],
    ['http://127.0.0.2', 'loopback'],
    ['http://[::1]:3000', 'loopback'],
    // Unspecified addresses are not reachable from other machines either.
    ['http://0.0.0.0:3000', 'loopback'],
    ['http://[::]:3000', 'loopback'],
    ['http://[::ffff:127.0.0.1]:3000', 'loopback'],
  ])('loopback: %s', (url, want) => {
    expect(mcpAddressReach(url)).toBe(want);
  });

  it.each([
    ['http://10.0.0.5', 'private'],
    ['http://172.16.5.5', 'private'],
    ['http://172.31.255.1', 'private'],
    ['http://192.168.1.10', 'private'],
    ['http://169.254.1.1', 'private'],
    // CGNAT range, used by Tailscale: reachable inside the tailnet only.
    ['http://100.64.0.1', 'private'],
    ['http://100.127.255.1', 'private'],
    ['http://routerly.local', 'private'],
    ['http://myserver', 'private'],
    ['http://[fc00::1]', 'private'],
    ['http://[fd12::1]', 'private'],
    ['http://[fe80::1]', 'private'],
    ['https://192.168.1.10', 'private'],
    // Private class does not depend on the protocol.
    ['http://[::ffff:192.168.1.1]', 'private'],
  ])('private: %s', (url, want) => {
    expect(mcpAddressReach(url)).toBe(want);
  });

  it.each([
    ['http://172.15.0.1', 'insecure'], // outside 172.16/12
    ['http://172.32.0.1', 'insecure'],
    ['http://100.128.0.1', 'insecure'], // outside 100.64/10
    ['http://[2001:4860:4860::8888]', 'insecure'],
    ['http://routerly.example.com', 'insecure'], // plain http to a public host
  ])('insecure: %s', (url, want) => {
    expect(mcpAddressReach(url)).toBe(want);
  });

  it.each([
    ['https://routerly.example.com', 'public'],
    ['https://[2001:4860:4860::8888]', 'public'],
  ])('public: %s', (url, want) => {
    expect(mcpAddressReach(url)).toBe(want);
  });

  it('is case-insensitive on scheme and host', () => {
    expect(mcpAddressReach('HTTPS://Routerly.Example.COM')).toBe('public');
    expect(mcpAddressReach('HTTP://LOCALHOST:3000')).toBe('loopback');
    expect(mcpAddressReach('http://Routerly.Local')).toBe('private');
  });

  it('throws on an invalid URL, for the caller to turn into a message', () => {
    expect(() => mcpAddressReach('not a url')).toThrow();
    expect(() => mcpAddressReach('localhost:3000')).toThrow();
    expect(() => mcpAddressReach('ftp://routerly.example.com')).toThrow();
    expect(() => mcpAddressReach('')).toThrow();
  });
});

describe('needsAllowHttp', () => {
  // Aligned with mcp-remote 0.18.0: only http to exactly localhost, 127.0.0.1
  // or [::1] skips the --allow-http flag. Everything else over http needs it.
  it.each([
    ['http://192.168.1.10', true],
    ['http://0.0.0.0:3000', true],
    ['http://127.0.0.2', true],
    ['http://127.0.0.2:3000', true],
    ['http://routerly.local', true],
    ['http://routerly.example.com', true],
    ['http://[::ffff:192.168.1.1]', true],
  ])('needs the flag for %s', (url, want) => {
    expect(needsAllowHttp(url)).toBe(want);
  });

  it.each([
    ['https://routerly.example.com', false],
    ['http://localhost', false],
    ['http://localhost:3000', false],
    ['http://127.0.0.1:3000', false],
    ['http://[::1]:3000', false],
    ['https://[::1]:3000', false],
  ])('does not need the flag for %s', (url, want) => {
    expect(needsAllowHttp(url)).toBe(want);
  });

  it('throws on an invalid URL', () => {
    expect(() => needsAllowHttp('not a url')).toThrow();
  });
});