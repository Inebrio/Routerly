import type { ProviderId } from '@routerly/shared';
import type { ModelCapabilities } from '@routerly/shared';
import { AlterableRegistry } from '../../core/hooks/registry.js';

/**
 * What a provider needs changed in an otherwise verbatim request (ROUT-713). Every field is a
 * documented provider limitation (see docs/reference/provider-compatibility.md); absent = forward as is.
 */
export interface CompatProfile {
  /** JSON Schema keywords the provider rejects in tool `parameters`; removed before sending. */
  schemaDropKeywords?: string[];
  /**
   * The provider wants the earlier assistant turns' reasoning back in `field` (ROUT-704): it is restored
   * from what the gateway remembered. If a turn with tool calls still lacks it, the request has tools and
   * the provider rejects that (`disableWith` set), `disableWith` is merged in and the client's
   * `clientFields` are removed, whatever the client asked for (ROUT-1057). A plain text turn without it
   * is accepted (DeepSeek, real calls of ROUT-673) and changes nothing.
   */
  reasoningPassback?: {
    field: string;
    clientFields: string[];
    disableWith?: Record<string, unknown>;
    /** Only for models with `capabilities.thinking`: for the others the history is sent without reasoning (ROUT-1046). */
    onlyWithThinking?: boolean;
    /** The gateway restores only turns with tool calls (ROUT-1046). */
    toolTurnsOnly?: boolean;
  };
  /**
   * Models (upstream id matching `modelPattern`) that reject function tools sent with a reasoning effort (ROUT-669,
   * ROUT-1127). With tools in the request the effort is overridden, whatever the client or the router asked:
   * `value` set = that effort is sent (`reasoning` and `reasoning_summary` are removed); `value` absent = an
   * effort other than `none` is removed. The first matching rule applies. `none` itself is never stripped.
   */
  toolsEffort?: { modelPattern: string; value?: string }[];
  /**
   * A 400 on chat completions that points a function-tool request to `/v1/responses` is retried there once,
   * and the model is remembered (ROUT-998). No model list: the provider's own answer decides.
   */
  responsesFallback?: boolean;
  /** Top-level request params the provider rejects. */
  dropParams?: string[];
  /**
   * Top-level params the provider needs to answer in its documented format (ROUT-975). Set only where the client
   * did not send them: a client value always wins, and the router never turns on a feature the client did not ask for.
   */
  bodyDefaults?: Record<string, unknown>;
}

export interface ProviderDescriptor {
  id: ProviderId;
  label: string;
  protocol: 'openai' | 'anthropic' | 'gemini' | 'custom' | 'decision';
  supportLevel: 'native' | 'compatible' | 'oauth' | 'web';
  nativeCapabilities: ModelCapabilities;
  compat?: CompatProfile;
  /**
   * API hosts of this provider. A `custom` connection pointing at one of them gets this
   * provider's `compat` profile (the same server, whatever the connection is called).
   */
  hosts?: string[];
}

const providerDescriptorRegistry = new AlterableRegistry<ProviderDescriptor>();

// OpenAI protocol (13 providers)
providerDescriptorRegistry.contribute({
  id: 'openai',
  value: {
    id: 'openai',
    label: 'OpenAI',
    protocol: 'openai',
    supportLevel: 'native',
    nativeCapabilities: {
      vision: true,
      tools: true,
      json: true,
    },
    // gpt-5.5 and gpt-5.6+/gpt-6+ answer 400 to function tools on chat completions with a reasoning effort (ROUT-669,
    // ROUT-1127): gpt-5.6+ always get 'none', gpt-5.5 gets no effort. A model that rejects 'none' too goes to /v1/responses (ROUT-998)
    compat: {
      responsesFallback: true,
      toolsEffort: [
        { modelPattern: '^(gpt-5\\.[6-9]|gpt-[6-9])', value: 'none' },
        { modelPattern: '^gpt-5\\.5' },
      ],
    },
    hosts: ['api.openai.com'],
  },
});

providerDescriptorRegistry.contribute({
  id: 'azure-openai',
  value: {
    id: 'azure-openai',
    label: 'Azure OpenAI',
    protocol: 'openai',
    supportLevel: 'native',
    nativeCapabilities: {
      vision: true,
      tools: true,
      json: true,
    },
  },
});

providerDescriptorRegistry.contribute({
  id: 'deepseek',
  value: {
    id: 'deepseek',
    label: 'DeepSeek',
    protocol: 'openai',
    supportLevel: 'native',
    nativeCapabilities: {
      tools: true,
      json: true,
    },
    hosts: ['api.deepseek.com'],
    // https://api-docs.deepseek.com/guides/thinking_mode
    // `pattern`: real 400 "is not a regex" on `^[^\\0]*$` via /v1/chat/completions (ROUT-703).
    compat: { schemaDropKeywords: ['pattern'], reasoningPassback: { field: 'reasoning_content', clientFields: ['thinking', 'reasoning', 'reasoning_effort'], disableWith: { thinking: { type: 'disabled' } } } },
  },
});

providerDescriptorRegistry.contribute({
  id: 'groq',
  value: {
    id: 'groq',
    label: 'Groq',
    protocol: 'openai',
    supportLevel: 'native',
    nativeCapabilities: {
      tools: true,
      json: true,
    },
  },
});

providerDescriptorRegistry.contribute({
  id: 'together',
  value: {
    id: 'together',
    label: 'Together AI',
    protocol: 'openai',
    supportLevel: 'native',
    nativeCapabilities: {
      tools: true,
    },
  },
});

providerDescriptorRegistry.contribute({
  id: 'deepinfra',
  value: {
    id: 'deepinfra',
    label: 'DeepInfra',
    protocol: 'openai',
    supportLevel: 'native',
    nativeCapabilities: {
      tools: true,
    },
  },
});

// MiniMax (ROUT-975): OpenAI-compatible API on the shared CustomAdapter. The reasoning comes back in
// `reasoning_content` only with `reasoning_split: true`; the gateway hands it back on tool turns.
// https://platform.minimax.io/docs/api-reference/text-openai-api
providerDescriptorRegistry.contribute({
  id: 'minimax',
  value: {
    id: 'minimax',
    label: 'MiniMax',
    protocol: 'openai',
    supportLevel: 'native',
    nativeCapabilities: {
      vision: true,
      tools: true,
    },
    hosts: ['api.minimax.io'],
    compat: {
      bodyDefaults: { reasoning_split: true },
      reasoningPassback: { field: 'reasoning_content', clientFields: ['reasoning_split', 'thinking'] },
    },
  },
});

providerDescriptorRegistry.contribute({
  id: 'perplexity',
  value: {
    id: 'perplexity',
    label: 'Perplexity',
    protocol: 'openai',
    supportLevel: 'native',
    nativeCapabilities: {
      tools: true,
    },
  },
});

providerDescriptorRegistry.contribute({
  id: 'xai',
  value: {
    id: 'xai',
    label: 'xAI',
    protocol: 'openai',
    supportLevel: 'native',
    nativeCapabilities: {
      tools: true,
      json: true,
    },
  },
});

providerDescriptorRegistry.contribute({
  id: 'mistral',
  value: {
    id: 'mistral',
    label: 'Mistral',
    protocol: 'openai',
    supportLevel: 'native',
    nativeCapabilities: {
      tools: true,
      json: true,
    },
  },
});

providerDescriptorRegistry.contribute({
  id: 'cohere',
  value: {
    id: 'cohere',
    label: 'Cohere',
    protocol: 'openai',
    supportLevel: 'native',
    nativeCapabilities: {
      tools: true,
    },
  },
});

providerDescriptorRegistry.contribute({
  id: 'zerogpu',
  value: {
    id: 'zerogpu',
    label: 'ZeroGPU',
    protocol: 'openai',
    supportLevel: 'native',
    nativeCapabilities: {
      tools: true,
    },
  },
});

// Ollama's /v1 reads and answers the reasoning of an assistant message in `reasoning` only; `thinking` and
// `reasoning_content` are ignored without an error (ollama/ollama openai/openai.go, ROUT-1046).
const OLLAMA_COMPAT: CompatProfile = { reasoningPassback: { field: 'reasoning', clientFields: [], onlyWithThinking: true, toolTurnsOnly: true } };

providerDescriptorRegistry.contribute({
  id: 'ollama',
  value: {
    id: 'ollama',
    label: 'Ollama',
    protocol: 'openai',
    supportLevel: 'native',
    nativeCapabilities: {},
    compat: OLLAMA_COMPAT,
  },
});

providerDescriptorRegistry.contribute({
  id: 'ollama-cloud',
  value: {
    id: 'ollama-cloud',
    label: 'Ollama Cloud',
    protocol: 'openai',
    supportLevel: 'native',
    nativeCapabilities: {},
    hosts: ['ollama.com'],
    compat: OLLAMA_COMPAT,
  },
});

providerDescriptorRegistry.contribute({
  id: 'custom',
  value: {
    id: 'custom',
    label: 'Custom',
    protocol: 'openai',
    supportLevel: 'compatible',
    nativeCapabilities: {},
  },
});

providerDescriptorRegistry.contribute({
  id: 'omniroute',
  value: {
    id: 'omniroute',
    label: 'OmniRoute',
    protocol: 'openai',
    supportLevel: 'compatible',
    nativeCapabilities: {},
  },
});

providerDescriptorRegistry.contribute({
  id: 'openai-oauth',
  value: {
    id: 'openai-oauth',
    label: 'OpenAI (OAuth)',
    protocol: 'openai',
    supportLevel: 'oauth',
    nativeCapabilities: {
      vision: true,
      tools: true,
      json: true,
    },
    // The Responses API validates `pattern` with its own regex engine and rejects valid ECMA patterns (ROUT-703).
    compat: { schemaDropKeywords: ['pattern'] },
  },
});

providerDescriptorRegistry.contribute({
  id: 'github-copilot',
  value: {
    id: 'github-copilot',
    label: 'GitHub Copilot',
    protocol: 'openai',
    supportLevel: 'oauth',
    nativeCapabilities: {
      vision: true,
      tools: true,
      json: true,
    },
  },
});

providerDescriptorRegistry.contribute({
  id: 'openai-web',
  value: {
    id: 'openai-web',
    label: 'OpenAI (Web)',
    protocol: 'openai',
    supportLevel: 'web',
    nativeCapabilities: {
      vision: true,
    },
  },
});

// Anthropic protocol (4 providers)
providerDescriptorRegistry.contribute({
  id: 'anthropic',
  value: {
    id: 'anthropic',
    label: 'Anthropic',
    protocol: 'anthropic',
    supportLevel: 'native',
    nativeCapabilities: {
      thinking: true,
      vision: true,
      tools: true,
      json: true,
    },
  },
});

providerDescriptorRegistry.contribute({
  id: 'anthropic-oauth',
  value: {
    id: 'anthropic-oauth',
    label: 'Anthropic (OAuth)',
    protocol: 'anthropic',
    supportLevel: 'oauth',
    nativeCapabilities: {
      thinking: true,
      vision: true,
      tools: true,
      json: true,
    },
  },
});

providerDescriptorRegistry.contribute({
  id: 'anthropic-web',
  value: {
    id: 'anthropic-web',
    label: 'Anthropic (Web)',
    protocol: 'anthropic',
    supportLevel: 'web',
    nativeCapabilities: {
      vision: true,
    },
  },
});

providerDescriptorRegistry.contribute({
  id: 'bedrock',
  value: {
    id: 'bedrock',
    label: 'AWS Bedrock',
    protocol: 'anthropic',
    supportLevel: 'native',
    nativeCapabilities: {
      vision: true,
      tools: true,
      json: true,
    },
  },
});

// Gemini protocol (2 providers)
providerDescriptorRegistry.contribute({
  id: 'gemini',
  value: {
    id: 'gemini',
    label: 'Google Gemini',
    protocol: 'gemini',
    supportLevel: 'native',
    nativeCapabilities: {
      vision: true,
      tools: true,
      json: true,
    },
  },
});

providerDescriptorRegistry.contribute({
  id: 'vertex',
  value: {
    id: 'vertex',
    label: 'Google Vertex AI',
    protocol: 'gemini',
    supportLevel: 'native',
    nativeCapabilities: {
      vision: true,
      tools: true,
      json: true,
    },
  },
});

providerDescriptorRegistry.contribute({
  id: 'typesafe',
  value: {
    id: 'typesafe',
    label: 'TypeSafe AI',
    protocol: 'decision',
    supportLevel: 'native',
    nativeCapabilities: { decision: true },
  },
});

export function getProviderDescriptor(id: ProviderId): ProviderDescriptor | undefined {
  return providerDescriptorRegistry.get(id);
}

/** Compat profile for a model: its provider's, or for `custom` the one of the known host it points at. */
export function getCompatProfile(provider: ProviderId, endpoint?: string): CompatProfile | undefined {
  const own = getProviderDescriptor(provider)?.compat;
  if (own || provider !== 'custom' || !endpoint) return own;
  let host: string;
  try { host = new URL(endpoint).hostname.toLowerCase(); } catch { return undefined; }
  return providerDescriptorRegistry.ordered().find(d => d.hosts?.includes(host))?.compat;
}

export function isKnownProvider(id: ProviderId): boolean {
  return providerDescriptorRegistry.get(id) !== undefined;
}

export { providerDescriptorRegistry };
