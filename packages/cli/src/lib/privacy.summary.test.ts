import { describe, it, expect, vi } from 'vitest';
import { printPrivacyDiagnostics } from './privacy.js';

const diag = (summary: unknown) => ({
  requirements: { effective: { zeroRetention: true }, router: { zeroRetention: true }, active: true },
  destinations: [],
  summary,
}) as never;

describe('printPrivacyDiagnostics summary', () => {
  it('warns when no destination is eligible', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    printPrivacyDiagnostics('r', diag({ candidates: 2, eligibleCandidates: 0, otherExcluded: 0, blocking: true }));
    expect(log.mock.calls.flat().join('\n')).toMatch(/No destination is eligible.*503/);
    log.mockRestore();
  });
  it('reports the eligible count otherwise', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    printPrivacyDiagnostics('r', diag({ candidates: 2, eligibleCandidates: 1, otherExcluded: 0, blocking: false }));
    expect(log.mock.calls.flat().join('\n')).toMatch(/1 of 2 destinations/);
    log.mockRestore();
  });
});
