import { describe, it, expect, vi, afterEach } from 'vitest';

const { mockApi, mockAsk } = vi.hoisted(() => ({ mockApi: vi.fn(), mockAsk: vi.fn() }));
vi.mock('../api.js', () => ({
  api: mockApi,
  ApiError: class ApiError extends Error { constructor(public status: number, message: string) { super(message); this.name = 'ApiError'; } },
}));
vi.mock('../prompt.js', () => ({ ask: mockAsk }));
vi.mock('../store.js', () => ({ getCurrentAccount: vi.fn().mockResolvedValue({ alias: 't', serverUrl: 'http://x', email: 'a@b', token: 'j', expiresAt: Date.now() + 1e6 }) }));

import { makeMcpGatewayCommand } from './mcp-gateway.js';
import type { McpGatewayView } from '@routerly/shared';

afterEach(() => { vi.restoreAllMocks(); mockApi.mockReset(); mockAsk.mockReset(); });
const run = (...args: string[]) => { const c = makeMcpGatewayCommand(); c.exitOverride(); return c.parseAsync(args, { from: 'user' }); };
const out = () => { const l: string[] = []; vi.spyOn(console, 'log').mockImplementation((...a) => l.push(a.join(' '))); return l; };

const gw: McpGatewayView = { id: 'main', label: 'Main', enabled: true, access: 'secrets', servers: ['demo'], exposes: { demo: ['echo'] }, createdAt: 'x', endpoint: 'http://rt/mcp/gateways/main', secrets: [{ id: 's1', name: 'Claude', snippet: 'sk-rt-mcpgw-ab', createdAt: 'x', usage: [] }] };

describe('routerly mcp-gateway', () => {
  it('add creates a gateway with secrets access (no open flag exists on add)', async () => {
    mockApi.mockResolvedValue(gw);
    out();
    await run('add', 'main', '--label', 'Main');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/mcp-gateways', { id: 'main', label: 'Main' });
  });

  it('show prints the endpoint and the secrets without any value', async () => {
    mockApi.mockResolvedValue(gw);
    const lines = out();
    await run('show', 'main');
    const text = lines.join('\n');
    expect(text).toContain('http://rt/mcp/gateways/main');
    expect(text).toContain('Claude');
  });

  it('expose adds to the current exposure; unexpose removes the server when empty', async () => {
    mockApi.mockResolvedValueOnce(gw).mockResolvedValue({});
    out();
    await run('expose', 'main', 'demo/add');
    expect(mockApi).toHaveBeenLastCalledWith('PUT', '/api/mcp-gateways/main', { exposes: { demo: ['echo', 'add'] } });
    mockApi.mockReset(); mockApi.mockResolvedValueOnce(gw).mockResolvedValue({});
    await run('unexpose', 'main', 'demo/echo');
    expect(mockApi).toHaveBeenLastCalledWith('PUT', '/api/mcp-gateways/main', { exposes: {} });
  });

  it('open warns and needs a confirmation: refused answer changes nothing, --yes confirms', async () => {
    const lines = out();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    mockAsk.mockResolvedValue({ ok: false });
    await run('open', 'main');
    expect(mockApi).not.toHaveBeenCalled();
    expect(lines.join('\n')).toContain('anyone who can reach');
    mockApi.mockResolvedValue({});
    await run('open', 'main', '--yes');
    expect(mockApi).toHaveBeenCalledWith('PUT', '/api/mcp-gateways/main', { access: 'open', confirmOpen: true });
  });

  it('secret add sends scope and limit, and prints the value once', async () => {
    mockApi.mockResolvedValue({ secret: { id: 's2', name: 'Cursor', snippet: 'sk-rt-mcpgw-zz', createdAt: 'x' }, value: 'sk-rt-mcpgw-THEVALUE' });
    const lines = out();
    await run('secret', 'add', 'main', 'Cursor', '--tool', 'demo/echo', '--limit', 'calls:period:hourly:5', '--limit', 'calls:rolling:1:minute:2');
    expect(mockApi).toHaveBeenCalledWith('POST', '/api/mcp-gateways/main/secrets', {
      name: 'Cursor', scope: { demo: ['echo'] }, limits: [{ metric: 'calls', windowType: 'period', period: 'hourly', value: 5 }, { metric: 'calls', windowType: 'rolling', rollingAmount: 1, rollingUnit: 'minute', value: 2 }],
    });
    expect(lines.join('\n')).toContain('sk-rt-mcpgw-THEVALUE');
  });

  it('secret edit replaces or clears limits; a metric other than calls is refused', async () => {
    mockApi.mockResolvedValue({});
    out();
    await run('secret', 'edit', 'main', 's1', '--limit', 'calls:period:daily:3');
    expect(mockApi).toHaveBeenLastCalledWith('PUT', '/api/mcp-gateways/main/secrets/s1', { limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: 3 }] });
    await run('secret', 'edit', 'main', 's1', '--clear-limits');
    expect(mockApi).toHaveBeenLastCalledWith('PUT', '/api/mcp-gateways/main/secrets/s1', { limits: [] });
    mockApi.mockClear();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('exit'); });
    await expect(run('secret', 'edit', 'main', 's1', '--limit', 'cost:period:daily:3')).rejects.toThrow('exit');
    expect(mockApi).not.toHaveBeenCalled();
  });

  it('secret list shows the consumption of each limit', async () => {
    mockApi.mockResolvedValue({ ...gw, secrets: [{ ...gw.secrets[0]!, limits: [{ metric: 'calls', windowType: 'period', period: 'daily', value: 3 }], usage: [{ metric: 'calls', window: 'daily', value: 3, current: 3, remaining: 0, resetsAt: '2026-11-26T00:00:00.000Z' }] }] });
    const lines = out();
    await run('secret', 'list', 'main');
    expect(lines.join('\n')).toMatch(/3 calls \/ daily: 3 used, resets .*reached/s);
  });

  it('secret list never prints a value; revoke deletes by id', async () => {
    mockApi.mockResolvedValue(gw);
    const lines = out();
    await run('secret', 'list', 'main');
    expect(lines.join('\n')).not.toMatch(/sk-rt-mcpgw-[0-9a-f]{20}/);
    mockApi.mockReset(); mockApi.mockResolvedValue(undefined);
    await run('secret', 'revoke', 'main', 's1');
    expect(mockApi).toHaveBeenCalledWith('DELETE', '/api/mcp-gateways/main/secrets/s1');
  });

  describe('server add|remove', () => {
    const noMember: McpGatewayView = { ...gw, servers: [], exposes: {} };
    const errs = () => vi.spyOn(console, 'error').mockImplementation(() => {});
    const exit = () => vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit'); }) as never);

    it('add PUTs the membership and says tools stay off; already member does nothing', async () => {
      mockApi.mockResolvedValueOnce(noMember).mockResolvedValue({});
      const lines = out();
      await run('server', 'add', 'main', 'demo');
      expect(mockApi).toHaveBeenLastCalledWith('PUT', '/api/mcp-gateways/main/servers/demo');
      expect(lines.join('\n')).toContain('stay off');
      mockApi.mockReset(); mockApi.mockResolvedValue(gw);
      await run('server', 'add', 'main', 'demo');
      expect(mockApi).toHaveBeenCalledTimes(1);
      expect(lines.join('\n')).toContain('already a member');
    });

    it('remove asks confirmation naming exposed tools, then DELETEs; refusal changes nothing', async () => {
      mockApi.mockResolvedValue(gw);
      out();
      mockAsk.mockResolvedValue({ ok: false });
      await run('server', 'remove', 'main', 'demo');
      expect(mockAsk.mock.calls[0]![0][0].message).toContain('1 tool is exposed');
      expect(mockApi).toHaveBeenCalledTimes(1);
      await run('server', 'remove', 'main', 'demo', '--yes');
      expect(mockApi).toHaveBeenLastCalledWith('DELETE', '/api/mcp-gateways/main/servers/demo');
    });

    it('remove of a non member and expose on a non member fail with an indication', async () => {
      mockApi.mockResolvedValue(noMember);
      const e = errs(); exit();
      await expect(run('server', 'remove', 'main', 'demo', '--yes')).rejects.toThrow('exit');
      expect(e.mock.calls.join('\n')).toContain('not a member');
      await expect(run('expose', 'main', 'demo/echo')).rejects.toThrow('exit');
      expect(e.mock.calls.join('\n')).toContain('routerly mcp-gateway server add main demo');
      expect(mockApi).not.toHaveBeenCalledWith('PUT', '/api/mcp-gateways/main', expect.anything());
    });

    it('show lists the members; a role without mcpgw:manage gets the 403 message', async () => {
      mockApi.mockResolvedValue(gw);
      const lines = out();
      await run('show', 'main');
      expect(lines.join('\n')).toContain('Servers:  demo');
      const { ApiError } = await import('../api.js');
      mockApi.mockReset(); mockApi.mockResolvedValueOnce(noMember).mockRejectedValue(new ApiError(403, 'Forbidden: mcpgw:manage'));
      const e = errs(); exit();
      await expect(run('server', 'add', 'main', 'demo')).rejects.toThrow('exit');
      expect(e.mock.calls.join('\n')).toContain('mcpgw:manage');
    });
  });
});
