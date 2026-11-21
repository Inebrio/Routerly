import { z } from 'zod';
import { normalizeCapabilities, type ModelCapabilities } from '@routerly/shared';

/**
 * Management-API input for a model's capabilities. `functionCalling` is the legacy name of `tools`;
 * `decision` is accepted so a client can send back what it read, but it is derived from the provider.
 */
export const capabilitiesSchema = z.object({
  tools: z.boolean().optional(),
  functionCalling: z.boolean().optional(),
  thinking: z.boolean().optional(),
  vision: z.boolean().optional(),
  json: z.boolean().optional(),
  embedding: z.boolean().optional(),
  streaming: z.boolean().optional(),
  audio: z.boolean().optional(),
  reasoningEffort: z.boolean().optional(),
  verbosity: z.boolean().optional(),
  decision: z.boolean().optional(),
}).strict();

/** The stored form of validated capabilities: canonical `tools`, no derived `decision`; empty means "none declared". */
export function toStoredCapabilities(input: z.infer<typeof capabilitiesSchema>): ModelCapabilities | undefined {
  const { decision: _derived, ...rest } = normalizeCapabilities(input as ModelCapabilities);
  return Object.keys(rest).length > 0 ? rest : undefined;
}
