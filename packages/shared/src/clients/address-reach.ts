/**
 * Classifies a Routerly address for the MCP client snippets and warnings
 * (ROUT-1285). Shared so the CLI, the dashboard and the generator agree on
 * what "reachable from another machine" means.
 */
export type AddressReach = 'loopback' | 'private' | 'insecure' | 'public';

function parseHttpUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`invalid url: ${url}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`invalid url: ${url}`);
  }
  return parsed;
}

function classifyIpv4(ip: string): 'loopback' | 'private' | 'public' {
  const a = ip.split('.').map(Number) as [number, number, number, number];
  if (a[0] === 127 || a[0] === 0) return 'loopback'; // 127.0.0.0/8, and 0.0.0.0 (unspecified)
  if (a[0] === 10) return 'private';
  if (a[0] === 172 && a[1] >= 16 && a[1] <= 31) return 'private';
  if (a[0] === 192 && a[1] === 168) return 'private';
  if (a[0] === 169 && a[1] === 254) return 'private';
  if (a[0] === 100 && a[1] >= 64 && a[1] <= 127) return 'private'; // CGNAT, Tailscale
  return 'public';
}

function classifyIpv6(host: string): 'loopback' | 'private' | 'public' {
  const h = host.toLowerCase();
  // The URL parser strips the brackets, so ::1 and :: arrive bare.
  if (h === '::1' || h === '::') return 'loopback';
  const mapped = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(h);
  if (mapped) return classifyIpv4(mapped[1]!);
  // The URL parser serializes IPv4-mapped hosts as hex groups: [::ffff:7f00:1].
  const hexMapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(h);
  if (hexMapped) {
    const v4 = [parseInt(hexMapped[1]!, 16) >> 8, parseInt(hexMapped[1]!, 16) & 0xff, parseInt(hexMapped[2]!, 16) >> 8, parseInt(hexMapped[2]!, 16) & 0xff].join('.');
    return classifyIpv4(v4);
  }
  const first = h.split(':')[0] ?? '';
  if (/^f[cd]/.test(first)) return 'private'; // fc00::/7
  if (/^fe[89ab]/.test(first)) return 'private'; // fe80::/10
  return 'public';
}

function classifyHost(hostname: string): 'loopback' | 'private' | 'public' {
  let h = hostname.toLowerCase(); // URL lowercases already; belt and braces
  // WHATWG serializes IPv6 hosts with brackets: [::1] → ::1.
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h === 'localhost') return 'loopback';
  if (h.includes(':')) return classifyIpv6(h);
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) return classifyIpv4(h);
  if (h.endsWith('.local')) return 'private'; // mDNS
  if (!h.includes('.')) return 'private'; // a bare name never resolves off-machine
  return 'public';
}

/**
 * Where a client pointed at `url` can reach Routerly from:
 * `loopback`/`private` — only this machine or the local network;
 * `insecure` — public but plain http; `public` — the whole point.
 * Throws on an invalid URL so the caller can print its own message.
 */
export function mcpAddressReach(url: string): AddressReach {
  const parsed = parseHttpUrl(url);
  const cls = classifyHost(parsed.hostname);
  if (cls !== 'public') return cls;
  return parsed.protocol === 'http:' ? 'insecure' : 'public';
}

/**
 * Whether a snippet for `url` needs mcp-remote's `--allow-http` flag. Aligned
 * with mcp-remote 0.18.0's own exemption list: http to exactly `localhost`,
 * `127.0.0.1` or `[::1]` skips it, everything else over http needs the flag
 * (127.0.0.2, 0.0.0.0 and *.local included). Deliberately NOT mcpAddressReach:
 * the tool's exemption set is narrower than the classification.
 */
export function needsAllowHttp(url: string): boolean {
  const parsed = parseHttpUrl(url);
  if (parsed.protocol !== 'http:') return false;
  let host = parsed.hostname.toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  return !(host === 'localhost' || host === '127.0.0.1' || host === '::1');
}