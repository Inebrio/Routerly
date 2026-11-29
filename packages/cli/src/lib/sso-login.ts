import { createServer } from 'node:http';
import { spawn } from 'node:child_process';

/** Wait for the browser to come back on a loopback port after the IdP login (ROUT-626). Returns the one-time ticket. */
export async function ssoBrowserLogin(
  serverUrl: string,
  provider: string | undefined,
  onUrl: (url: string) => void,
  timeoutMs = 300_000,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const srv = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      const ticket = u.searchParams.get('sso_ticket');
      const error = u.searchParams.get('sso_message') ?? u.searchParams.get('sso_error');
      if (!ticket && !error) { res.statusCode = 404; res.end(); return; }
      res.setHeader('content-type', 'text/plain; charset=utf-8');
      res.end(ticket ? 'Login complete. You can close this tab and go back to the terminal.' : `Login failed: ${error}`);
      clearTimeout(timer);
      srv.close();
      if (ticket) resolve(ticket); else reject(new Error(error!));
    });
    const timer = setTimeout(() => { srv.close(); reject(new Error('timed out waiting for the browser login')); }, timeoutMs);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as { port: number }).port;
      const url = `${serverUrl}/api/auth/sso/start?return=${encodeURIComponent(`http://127.0.0.1:${port}/callback`)}${provider ? `&provider=${encodeURIComponent(provider)}` : ''}`;
      onUrl(url);
      const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
      try {
        const child = spawn(cmd, process.platform === 'win32' ? ['/c', 'start', '', url.replace(/&/g, '^&')] : [url], { stdio: 'ignore', detached: true });
        child.on('error', () => { /* no browser: the printed URL is enough */ });
        child.unref();
      } catch { /* same */ }
    });
  });
}
