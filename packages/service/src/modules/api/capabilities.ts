import { z } from 'zod';
import { normalizeCapabilities, type ModelCapabilities } from '@routerly/shared';

/**
 * Management-API input for a model's capabilities. `functionCalling` is the legacy name of `tools`.
 * `decision` (ROUT-1105) is declared by the operator on any provider whose endpoint answers the decision
 * questions over chat; a decision provider (TypeSafe) forces it on in resolve.ts, whatever is stored.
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

/**
 * The stored form of validated capabilities: canonical `tools`; `decision` only when declared true (never stored
 * as false, so "off" is the absence of the flag and the model is a chat model again). Empty means "none declared".
 */
export function toStoredCapabilities(input: z.infer<typeof capabilitiesSchema>): ModelCapabilities | undefined {
  const { decision, ...rest } = normalizeCapabilities(input as ModelCapabilities);
  const stored = decision === true ? { ...rest, decision: true } : rest;
  return Object.keys(stored).length > 0 ? stored : undefined;
}
