import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { render as rtlRender, screen, fireEvent, within } from '@testing-library/react';
import type { PrivacyMetadata, RouterPrivacyDiagnostics } from '@routerly/shared';
import i18n from '../i18n';
import {
  PrivacyMetadataEditor, privacyForSave, privacyMetadataInvalid, claimText,
} from './PrivacyMetadataEditor';
import {
  PrivacyRequirementsEditor, PrivacyEligibilityTable, privacyRequirementsForSave, privacyRequirementsText,
} from './PrivacyRequirementsEditor';

const t = i18n.t.bind(i18n);
const render = (ui: React.ReactElement) => rtlRender(<MemoryRouter>{ui}</MemoryRouter>);
const claim = { value: 'zero', source: 'verified' as const, verifiedAt: '2026-05-01' };

describe('privacyForSave', () => {
  it('returns null for undefined and for an empty object', () => {
    expect(privacyForSave(undefined)).toBeNull();
    expect(privacyForSave({})).toBeNull();
  });
  it('strips blank expiresAt and reference, keeps filled ones', () => {
    const v = { retention: { ...claim, expiresAt: '', reference: '' }, training: { value: 'excluded', source: 'operator' as const, verifiedAt: '2026-01-01', expiresAt: '2027-01-01', reference: 'doc' } } as PrivacyMetadata;
    expect(privacyForSave(v)).toEqual({
      retention: claim,
      training: { value: 'excluded', source: 'operator', verifiedAt: '2026-01-01', expiresAt: '2027-01-01', reference: 'doc' },
    });
  });
});

describe('privacyMetadataInvalid', () => {
  it('accepts undefined and a valid claim', () => {
    expect(privacyMetadataInvalid(undefined)).toBe(false);
    expect(privacyMetadataInvalid({ retention: claim } as PrivacyMetadata)).toBe(false);
  });
  it.each([
    ['bad region code', { region: { ...claim, value: 'EU West' } }],
    ['missing verifiedAt', { retention: { ...claim, verifiedAt: '' } }],
    ['unparseable verifiedAt', { retention: { ...claim, verifiedAt: 'nope' } }],
    ['unparseable expiresAt', { retention: { ...claim, expiresAt: 'nope' } }],
    ['reference over 500 chars', { retention: { ...claim, reference: 'x'.repeat(501) } }],
  ])('rejects %s', (_n, v) => {
    expect(privacyMetadataInvalid(v as unknown as PrivacyMetadata)).toBe(true);
  });
});

describe('privacyRequirementsForSave / Text', () => {
  it('returns null when nothing is required', () => {
    expect(privacyRequirementsForSave(undefined)).toBeNull();
    expect(privacyRequirementsForSave({ zeroRetention: false, regions: [], verifiedOnly: false })).toBeNull();
  });
  it('keeps only active requirements', () => {
    expect(privacyRequirementsForSave({ zeroRetention: true, noTraining: false, regions: ['eu'], verifiedOnly: true }))
      .toEqual({ zeroRetention: true, regions: ['eu'], verifiedOnly: true });
  });
  it('summarises, with the empty text when none', () => {
    expect(privacyRequirementsText(t, null)).toBe(t('privacy.requirements.none'));
    expect(privacyRequirementsText(t, { zeroRetention: true, regions: ['eu', 'ch'] })).toContain('eu, ch');
  });
});

describe('claimText', () => {
  it('renders region raw and appends expiry', () => {
    expect(claimText(t, 'region', { value: 'eu-west-1', source: 'verified', verifiedAt: '2026-01-01', expiresAt: '2027-01-01T00:00:00Z' }))
      .toContain('eu-west-1');
    expect(claimText(t, 'region', { value: 'eu', source: 'verified', verifiedAt: '2026-01-01', expiresAt: '2027-01-01T00:00:00Z' }))
      .toContain('2027-01-01');
  });
});

describe('PrivacyMetadataEditor', () => {
  it('shows only the value controls for undeclared properties', () => {
    render(<PrivacyMetadataEditor value={undefined} onChange={vi.fn()} />);
    expect(screen.getByTestId('privacy-metadata-editor')).toBeInTheDocument();
    expect(screen.queryAllByLabelText(new RegExp(t('privacy.field.verifiedAt')))).toHaveLength(0);
  });

  it('typing a region creates an operator claim dated today', () => {
    const onChange = vi.fn();
    render(<PrivacyMetadataEditor value={undefined} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText(`${t('privacy.property.region')} ${t('privacy.field.value')}`), { target: { value: 'eu-west-1' } });
    const arg = onChange.mock.calls[0]![0] as PrivacyMetadata;
    expect(arg.region).toMatchObject({ value: 'eu-west-1', source: 'operator' });
    expect(arg.region!.verifiedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('clearing the region value removes the claim', () => {
    const onChange = vi.fn();
    render(<PrivacyMetadataEditor value={{ region: { ...claim, value: 'eu' } } as PrivacyMetadata} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText(`${t('privacy.property.region')} ${t('privacy.field.value')}`), { target: { value: '' } });
    expect(onChange).toHaveBeenCalledWith({});
  });

  it('shows the region validation error for an invalid code', () => {
    render(<PrivacyMetadataEditor value={{ region: { ...claim, value: 'EU West' } } as PrivacyMetadata} onChange={vi.fn()} />);
    expect(screen.getByRole('alert')).toHaveTextContent(t('privacy.errors.region'));
  });

  it('shows the verified-on error when the date is missing', () => {
    render(<PrivacyMetadataEditor value={{ retention: { ...claim, verifiedAt: '' } } as PrivacyMetadata} onChange={vi.fn()} />);
    expect(screen.getByRole('alert')).toHaveTextContent(t('privacy.errors.verifiedAtRequired'));
  });

  it('editing the reference keeps the other fields', () => {
    const onChange = vi.fn();
    render(<PrivacyMetadataEditor value={{ retention: claim } as PrivacyMetadata} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText(`${t('privacy.property.retention')} ${t('privacy.field.reference')}`), { target: { value: 'DPA-1' } });
    expect(onChange).toHaveBeenCalledWith({ retention: { ...claim, reference: 'DPA-1' } });
  });

  it('read-only disables the inputs', () => {
    render(<PrivacyMetadataEditor value={{ retention: claim } as PrivacyMetadata} onChange={vi.fn()} readOnly />);
    expect(screen.getByLabelText(`${t('privacy.property.region')} ${t('privacy.field.value')}`)).toBeDisabled();
    expect(screen.getByLabelText(`${t('privacy.property.retention')} ${t('privacy.field.reference')}`)).toBeDisabled();
  });

  it('shows what an unset property inherits, or that nothing is inherited', () => {
    render(<PrivacyMetadataEditor value={undefined} onChange={vi.fn()} showInherited inherited={{ retention: claim } as PrivacyMetadata} />);
    expect(screen.getAllByText(t('privacy.metadata.inheritedNone'))).toHaveLength(2);
    expect(screen.getByText(/Zero retention|zero/i, { selector: 'div' })).toBeInTheDocument();
  });
});

describe('PrivacyRequirementsEditor', () => {
  it('toggling a checkbox emits the requirement', () => {
    const onChange = vi.fn();
    render(<PrivacyRequirementsEditor value={undefined} onChange={onChange} />);
    fireEvent.click(screen.getByLabelText(new RegExp(t('privacy.requirements.zeroRetention'))));
    expect(onChange).toHaveBeenCalledWith({ zeroRetention: true });
  });

  it('adds a region on Enter and ignores a duplicate', () => {
    const onChange = vi.fn();
    const { rerender } = render(<PrivacyRequirementsEditor value={undefined} onChange={onChange} />);
    const input = screen.getByLabelText(t('privacy.requirements.regions'));
    fireEvent.change(input, { target: { value: 'eu-west-1' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledWith({ regions: ['eu-west-1'] });
    onChange.mockClear();
    rerender(<PrivacyRequirementsEditor value={{ regions: ['eu-west-1'] }} onChange={onChange} />);
    fireEvent.change(screen.getByLabelText(t('privacy.requirements.regions')), { target: { value: 'eu-west-1' } });
    fireEvent.keyDown(screen.getByLabelText(t('privacy.requirements.regions')), { key: 'Enter' });
    expect(onChange).not.toHaveBeenCalled();
  });

  it('rejects an invalid region code with an alert and no change', () => {
    const onChange = vi.fn();
    render(<PrivacyRequirementsEditor value={undefined} onChange={onChange} />);
    const input = screen.getByLabelText(t('privacy.requirements.regions'));
    fireEvent.change(input, { target: { value: 'EU West' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByRole('alert')).toHaveTextContent(t('privacy.errors.regionInvalid'));
    expect(onChange).not.toHaveBeenCalled();
  });

  it('removing the last region drops the regions key', () => {
    const onChange = vi.fn();
    render(<PrivacyRequirementsEditor value={{ zeroRetention: true, regions: ['eu'] }} onChange={onChange} />);
    fireEvent.click(screen.getByLabelText(t('privacy.requirements.removeRegion', { region: 'eu' })));
    expect(onChange).toHaveBeenCalledWith({ zeroRetention: true });
  });

  it('read-only hides the region input and remove buttons and disables checkboxes', () => {
    render(<PrivacyRequirementsEditor value={{ regions: ['eu'] }} onChange={vi.fn()} readOnly />);
    expect(screen.queryByLabelText(t('privacy.requirements.regions'))).toBeNull();
    expect(screen.queryByLabelText(t('privacy.requirements.removeRegion', { region: 'eu' }))).toBeNull();
    screen.getAllByRole('checkbox').forEach(c => expect(c).toBeDisabled());
  });
});

describe('PrivacyEligibilityTable', () => {
  const dest = (over = {}) => ({ modelId: 'm1', role: 'candidate', eligible: true, reasons: [], claims: {}, ...over });
  const diag = (over: Record<string, unknown> = {}) => ({
    requirements: { effective: { zeroRetention: true }, active: true },
    destinations: [dest()],
    passthrough: false,
    ...over,
  }) as unknown as RouterPrivacyDiagnostics;

  it('shows the loading spinner', () => {
    const { container } = render(<PrivacyEligibilityTable diag={null} loading error="" />);
    expect(container.querySelector('.spinner')).not.toBeNull();
  });
  it('shows the error', () => {
    render(<PrivacyEligibilityTable diag={null} loading={false} error="boom" />);
    expect(screen.getByRole('alert')).toHaveTextContent('boom');
  });
  it('renders nothing without data', () => {
    const { container } = render(<PrivacyEligibilityTable diag={null} loading={false} error="" />);
    expect(container).toBeEmptyDOMElement();
  });
  it('shows the inactive notice when no requirements are active', () => {
    render(<PrivacyEligibilityTable diag={diag({ requirements: { effective: {}, active: false } })} loading={false} error="" />);
    expect(screen.getByText(t('privacy.eligibility.inactive'))).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
  });
  it('shows the empty state for a router without destinations', () => {
    render(<PrivacyEligibilityTable diag={diag({ destinations: [] })} loading={false} error="" />);
    expect(screen.getByText(t('privacy.eligibility.empty'))).toBeInTheDocument();
  });
  it('names the decision roles in words, not with the raw key (ROUT-894)', () => {
    render(<PrivacyEligibilityTable loading={false} error="" diag={diag({
      destinations: [dest({ role: 'decision-policy' }), dest({ modelId: 'm2', role: 'ranking-decision' })],
    })} />);
    expect(screen.getByRole('cell', { name: 'Decision policy' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'Decision-model ranking' })).toBeInTheDocument();
  });
  it('renders eligible and excluded rows with reasons and expired marker', () => {
    render(<PrivacyEligibilityTable loading={false} error="" diag={diag({
      destinations: [
        dest(),
        dest({ modelId: 'm2', eligible: false, reasons: ['retention_expired'], claims: { retention: { ...claim, expired: true } } }),
      ],
    })} />);
    const rows = screen.getAllByRole('row');
    expect(within(rows[1]!).getByText(t('privacy.eligibility.eligible'))).toBeInTheDocument();
    expect(within(rows[2]!).getByText(t('privacy.eligibility.excluded'))).toBeInTheDocument();
    expect(within(rows[2]!).getByText(t('privacy.reason.retention_expired'))).toBeInTheDocument();
    expect(within(rows[2]!).getByText(`· ${t('privacy.eligibility.expired')}`)).toBeInTheDocument();
  });
  it('warns before saving when no candidate is eligible, and links each excluded row to the model', () => {
    render(<PrivacyEligibilityTable loading={false} error="" diag={diag({
      summary: { candidates: 1, eligibleCandidates: 0, otherExcluded: 0, blocking: true },
      destinations: [dest({ modelId: 'm2', eligible: false, reasons: ['retention_unknown'] })],
    })} />);
    expect(screen.getByTestId('privacy-blocking')).toHaveTextContent(t('privacy.eligibility.blockingTitle'));
    expect(screen.getByRole('link', { name: t('privacy.eligibility.declare') })).toHaveAttribute('href', '/dashboard/models/m2');
  });
  it('shows how many destinations stay eligible when at least one does', () => {
    render(<PrivacyEligibilityTable loading={false} error="" diag={diag({
      summary: { candidates: 2, eligibleCandidates: 1, otherExcluded: 0, blocking: false },
    })} />);
    expect(screen.queryByTestId('privacy-blocking')).toBeNull();
    expect(screen.getByTestId('privacy-summary')).toHaveTextContent('1');
  });
  it('shows the passthrough warning', () => {
    render(<PrivacyEligibilityTable diag={diag({ passthrough: true })} loading={false} error="" />);
    expect(screen.getByRole('alert')).toHaveTextContent(/Passthrough forward is never eligible/);
  });
});

describe('PrivacyMetadataEditor guidance (ROUT-837)', () => {
  it('says it is a declaration and shows what to put in Source, Verified on, Expires on, Reference', () => {
    render(<PrivacyMetadataEditor value={{ retention: claim } as PrivacyMetadata} onChange={vi.fn()} />);
    const ed = screen.getByTestId('privacy-metadata-editor');
    for (const k of ['disclaimer', 'metadata.hint', 'field.sourceHint', 'field.verifiedAtHint', 'field.expiresHint', 'field.expiresDefault', 'field.referenceHint'])
      expect(ed).toHaveTextContent(t(`privacy.${k}`).slice(0, 40));
  });
  it('shows what an own claim overrides on the connection', () => {
    render(<PrivacyMetadataEditor value={{ retention: claim } as PrivacyMetadata} inherited={{ retention: { ...claim, value: 'retained' } } as PrivacyMetadata} showInherited onChange={vi.fn()} />);
    expect(screen.getByTestId('privacy-metadata-editor')).toHaveTextContent(t('privacy.metadata.inheritedOverride', { value: '' }).slice(0, 10));
  });
});
