import { describe, it, expect, vi } from 'vitest';

vi.mock('../../config/loader.js', () => ({ readConfig: vi.fn() }));

import { readConfig } from '../../config/loader.js';
import { routersNowRefusingUnreadable } from './forwarded-formats-notice.js';

const guardrails = { detectInjection: true, rules: [] };

describe('routersNowRefusingUnreadable', () => {
  it('names the routers whose checks run, and switches nothing on', async () => {
    const routers = [
      { id: 'a', name: 'On', securityEnabled: true, guardrails, tokens: [], members: [], models: [] },
      { id: 'b', name: 'Off', guardrails, tokens: [], members: [], models: [] },
      { id: 'c', name: 'Orchestrator', kind: 'orchestrator', securityEnabled: true, guardrails, tokens: [], members: [], models: [] },
      { id: 'd', name: 'No rules', securityEnabled: true, tokens: [], members: [], models: [] },
    ];
    vi.mocked(readConfig).mockImplementation(async (key: string) => (key === 'routers' ? routers : []) as never);
    expect(await routersNowRefusingUnreadable()).toEqual(['On']);
    expect(routers[1]).not.toHaveProperty('securityEnabled');
  });
});
