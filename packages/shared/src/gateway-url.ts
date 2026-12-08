/**
 * The one rule for the address clients use to reach the gateway (ROUT-1282): the configured
 * publicUrl wins; otherwise the origin of the request, honouring a reverse proxy's
 * x-forwarded-proto/host when they are well formed.
 */
export interface GatewayUrlInput {
  publicUrl?: string | undefined;
  proto?: string | undefined;
  host?: string | undefined;
  forwardedProto?: string | undefined;
  forwardedHost?: string | undefined;
}

export interface GatewayUrl {
  url: string;
  source: 'publicUrl' | 'request';
  /** The address only works on the machine running Routerly (localhost, 127.x, ::1). */
  loopback: boolean;
}

const PROTO = /^https?$/i;
// hostname or IPv4, or bracketed IPv6, with an optional port: nothing that could carry a path or a second URL.
const HOST = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

const first = (v: string | undefined) => v?.split(',')[0]?.trim() || undefined;
const valid = (v: string | undefined, re: RegExp) => (v && re.test(v) ? v : undefined);

const isLoopbackHost = (hostname: string) => {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127\.\d+\.\d+\.\d+$/.test(h);
};

export function isLoopbackUrl(url: string): boolean {
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

export function resolveGatewayUrl(input: GatewayUrlInput): GatewayUrl {
  const publicUrl = input.publicUrl?.trim().replace(/\/+$/, '');
  if (publicUrl) return { url: publicUrl, source: 'publicUrl', loopback: isLoopbackUrl(publicUrl) };
  const proto = (valid(first(input.forwardedProto), PROTO) ?? valid(input.proto, PROTO) ?? 'http').toLowerCase();
  const host = valid(first(input.forwardedHost), HOST) ?? valid(input.host, HOST) ?? 'localhost';
  const url = `${proto}://${host}`;
  return { url, source: 'request', loopback: isLoopbackUrl(url) };
}
