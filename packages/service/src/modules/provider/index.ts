import { defineModule } from '../../core/index.js';
import { PROVIDER_REGISTRY } from '../../core/tokens.js';
import { startReasoningStore, stopReasoningStore } from './compat/reasoning-replay.js';
import { getProviderAdapter } from './registry.js';

/**
 * Provider module: owns the real hook-based dispatcher (registry.ts) and
 * exposes its getProviderAdapter behind the PROVIDER_REGISTRY DI token.
 * Other files still import registry.ts directly by path; this module
 * additionally makes it reachable through the container.
 */
export const providerModule = defineModule({
  manifest: { id: 'provider', version: '0.6.1', dependsOn: { config: '^0.6.1' } },
  register({ container }) {
    container.register(PROVIDER_REGISTRY, { getProviderAdapter });
  },

  // The reasoning store survives restarts. Not in `routerly mcp serve`: a second process on the same
  // home would overwrite the file of the running service.
  start() {
    if (process.env['ROUTERLY_MCP_STDIO'] !== '1') startReasoningStore();
  },

  async stop() {
    await stopReasoningStore();
  },
});
