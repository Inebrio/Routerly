import type { TFunction } from 'i18next';
import { COMPACTOR_CATALOG, type CompactorPolicyId } from '@routerly/shared';

export type TraceWordGroup = 'optimizerOutcome' | 'optimizerReason' | 'compactorOutcome' | 'compactorReason' | 'rewriteReason';

/** Only codes have words: an error message or a free sentence of the service reads as it is. */
const CODE = /^[a-z][a-z-]*$/;

/** The words of an outcome or reason code of the trace (ROUT-1071); a code with no words reads as it is. */
export function traceWord(t: TFunction, group: TraceWordGroup, value: unknown): string {
  const code = String(value ?? '');
  return CODE.test(code) ? t(`common.trace.${group}.${code}`, { defaultValue: code }) : code;
}

/** Loss class of an optimizer or compactor policy, with the words of the Compactor tab. */
export const classWord = (t: TFunction, klass: unknown): string => t(`routers.compactor.class.${String(klass)}`, { defaultValue: String(klass) });

/** Name of a compactor policy, as the Compactor tab writes it; an id not in the catalog reads as it is. */
export const policyWord = (t: TFunction, id: string): string =>
  t(`routers.compactor.policy.${id}.label`, { defaultValue: COMPACTOR_CATALOG[id as CompactorPolicyId]?.label ?? id });
