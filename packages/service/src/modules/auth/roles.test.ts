import { describe, it, expect } from 'vitest';
import { ALL_PERMISSIONS, BUILT_IN_ROLES, getEffectiveRoles } from './roles.js';

describe('roles', () => {
  it('admin role holds every permission', () => {
    const admin = BUILT_IN_ROLES.find(r => r.id === 'admin')!;
    expect(admin.permissions).toEqual(ALL_PERMISSIONS);
  });

  it('getEffectiveRoles merges custom roles', () => {
    const custom = [{ id: 'qa', name: 'QA', permissions: ['report:read' as const] }];
    const all = getEffectiveRoles(custom);
    expect(all.map(r => r.id)).toEqual(['admin', 'viewer', 'operator', 'qa']);
  });

  it('custom role cannot shadow a built-in id', () => {
    const custom = [{ id: 'admin', name: 'Fake', permissions: [] }];
    const all = getEffectiveRoles(custom);
    expect(all.filter(r => r.id === 'admin')).toHaveLength(1);
    expect(all.find(r => r.id === 'admin')!.name).toBe('Admin');
  });

  it('admin includes connections permissions', () => {
    expect(ALL_PERMISSIONS).toContain('connections:read');
    expect(ALL_PERMISSIONS).toContain('connections:manage');
  });

  it('admin includes resilience permissions', () => {
    expect(ALL_PERMISSIONS).toContain('resilience:read');
    expect(ALL_PERMISSIONS).toContain('resilience:manage');
  });

  it('admin includes optimizers permissions', () => {
    expect(ALL_PERMISSIONS).toContain('optimizers:read');
    expect(ALL_PERMISSIONS).toContain('optimizers:manage');
  });

  it('spend-groups: admin and operator manage, viewer only reads', () => {
    const role = (id: string) => BUILT_IN_ROLES.find(r => r.id === id)!
    expect(ALL_PERMISSIONS).toContain('spend-groups:manage')
    expect(role('operator').permissions).toContain('spend-groups:manage')
    expect(role('viewer').permissions).toContain('spend-groups:read')
    expect(role('viewer').permissions).not.toContain('spend-groups:manage')
  })

  it('config transfer: admin has all three, operator exports and imports without secrets, viewer none', () => {
    const role = (id: string) => BUILT_IN_ROLES.find(r => r.id === id)!
    for (const p of ['config:export', 'config:secrets', 'config:import'] as const) expect(ALL_PERMISSIONS).toContain(p)
    expect(role('operator').permissions).toEqual(expect.arrayContaining(['config:export', 'config:import']))
    expect(role('operator').permissions).not.toContain('config:secrets')
    for (const p of ['config:export', 'config:secrets', 'config:import'] as const) expect(role('viewer').permissions).not.toContain(p)
  })

  it('admin includes experiments permissions', () => {
    expect(ALL_PERMISSIONS).toContain('experiments:read');
    expect(ALL_PERMISSIONS).toContain('experiments:manage');
  });

  it('viewer can read experiments but not manage them', () => {
    const viewer = BUILT_IN_ROLES.find(r => r.id === 'viewer')!;
    expect(viewer.permissions).toContain('experiments:read');
    expect(viewer.permissions).not.toContain('experiments:manage');
  });

  it('operator can read and manage experiments', () => {
    const operator = BUILT_IN_ROLES.find(r => r.id === 'operator')!;
    expect(operator.permissions).toContain('experiments:read');
    expect(operator.permissions).toContain('experiments:manage');
  });

  it('viewer can read optimizers but not manage them', () => {
    const viewer = BUILT_IN_ROLES.find(r => r.id === 'viewer')!;
    expect(viewer.permissions).toContain('optimizers:read');
    expect(viewer.permissions).not.toContain('optimizers:manage');
  });

  it('operator can read and manage optimizers', () => {
    const operator = BUILT_IN_ROLES.find(r => r.id === 'operator')!;
    expect(operator.permissions).toContain('optimizers:read');
    expect(operator.permissions).toContain('optimizers:manage');
  });

  it('carries no mcp permission: MCP is personal, gated by the owner\'s own permissions', () => {
    for (const role of BUILT_IN_ROLES) {
      expect(role.permissions.some(p => p.startsWith('mcp:'))).toBe(false);
    }
    expect(ALL_PERMISSIONS.some(p => p.startsWith('mcp:'))).toBe(false);
  });
});
