import { describe, expect, it } from 'vitest';
import {
  buildDecisionPayload,
  calculationSteps,
  canManageReorders,
  describeSkipReason,
  describeWarning,
  fmt,
  mapDecisionErrors,
  parseProposalListParams,
  pct,
  proposalApiQuery,
  proposalListHref,
  readEvidence,
  type ReorderProposal,
} from '@/lib/reorders';

function form(values: Record<string, string>): Pick<FormData, 'get'> {
  return { get: (name: string) => values[name] ?? null };
}

/** Evidence block as the API stores it (worker calculation + lead time + parameters). */
const evidence = {
  demandDays: 90,
  meanDailyDemand: 4.2,
  demandStdDev: 2.1,
  leadTimeDays: 7,
  leadTimeStdDev: 1.5,
  leadTimeSource: 'observed',
  serviceLevel: 0.95,
  z: 1.6449,
  leadTimeDemand: 29.4,
  leadTimeDemandStdDev: 9.03,
  rawOrderQty: 57,
  inventoryPosition: 40,
  daysOfCover: 9.5,
  leadTime: {
    sampleCount: 6,
    meanDays: 7,
    stdDevDays: 1.5,
    p50Days: 6.8,
    p90Days: 9.1,
    onTimeRate: 0.833,
    reliability: 'consistent',
  },
  parameters: {
    demandWindowDays: 90,
    demandFrom: '2026-09-03T00:00:00Z',
    leadTimeWindowDays: 365,
    serviceLevel: 0.95,
    reviewPeriodDays: 7,
  },
};

const proposal = {
  status: 'pending',
  unit: 'each',
  onHand: 40,
  onOrder: 0,
  safetyStock: 15,
  reorderPoint: 45,
  orderUpTo: 97,
  suggestedQty: 60,
  evidence,
} as unknown as ReorderProposal;

describe('readEvidence', () => {
  it('reads every field the page shows', () => {
    const e = readEvidence(evidence);
    expect(e.meanDailyDemand).toBe(4.2);
    expect(e.leadTime.reliability).toBe('consistent');
    expect(e.parameters.reviewPeriodDays).toBe(7);
    expect(e.daysOfCover).toBe(9.5);
  });

  it('turns missing or odd values into null instead of throwing', () => {
    const e = readEvidence({ z: 'high', leadTime: [1, 2], parameters: null, demandDays: Infinity });
    expect(e.z).toBeNull();
    expect(e.demandDays).toBeNull();
    expect(e.leadTime.sampleCount).toBeNull();
    expect(e.parameters.serviceLevel).toBeNull();
    expect(readEvidence(null).meanDailyDemand).toBeNull();
  });
});

describe('calculationSteps', () => {
  it('fills the formulas with the proposal numbers and keeps stored results', () => {
    const steps = calculationSteps(proposal, readEvidence(evidence));
    expect(steps.map((s) => s.label)).toEqual([
      'Safety stock',
      'Reorder point',
      'Order up to',
      'Inventory position',
      'Suggested order',
    ]);
    expect(steps[0]).toMatchObject({ worked: '⌈1.6449 × √(7 × 2.1² + 4.2² × 1.5²)⌉', result: '15' });
    expect(steps[1]).toMatchObject({ worked: '⌈4.2 × 7⌉ + 15', result: '45' });
    expect(steps[2]).toMatchObject({ worked: '⌈4.2 × (7 + 7)⌉ + 15', result: '97' });
    expect(steps[3]).toMatchObject({ worked: '40 + 0', result: '40' });
    expect(steps[4]).toMatchObject({ worked: '97 − 40 = 57', result: '60 each' });
  });

  it('falls back to on hand + on order and dashes when evidence is missing', () => {
    const steps = calculationSteps({ ...proposal, onHand: 3, onOrder: 5 }, readEvidence({}));
    expect(steps[3].result).toBe('8');
    expect(steps[1].worked).toBe('⌈— × —⌉ + 15');
  });
});

describe('formatting', () => {
  it('drops trailing zeros and shows dashes for null', () => {
    expect(fmt(7)).toBe('7');
    expect(fmt(4.2, 3)).toBe('4.2');
    expect(fmt(1234.5678)).toBe('1,234.57');
    expect(fmt(null)).toBe('—');
    expect(pct(0.833)).toBe('83.3%');
    expect(pct(null)).toBe('—');
  });

  it('explains known codes and humanizes unknown ones', () => {
    expect(describeWarning('nominal_lead_time')).toMatch(/not observed/);
    expect(describeWarning('brand_new_code')).toBe('Brand new code');
    expect(describeSkipReason('above_reorder_point')).toBe('Stock is above the reorder point');
    expect(describeSkipReason('quantity_too_large')).toMatch(/per-line limit/);
  });
});

describe('roles', () => {
  it('lets managers and owners run checks and decide', () => {
    expect(canManageReorders('viewer')).toBe(false);
    expect(canManageReorders('buyer')).toBe(false);
    expect(canManageReorders('manager')).toBe(true);
    expect(canManageReorders('owner')).toBe(true);
  });
});

describe('proposal list params', () => {
  it('defaults to pending and accepts all/statuses', () => {
    expect(parseProposalListParams({})).toEqual({ status: 'pending', offset: 0 });
    expect(parseProposalListParams({ status: 'all' })).toEqual({ status: null, offset: 0 });
    expect(parseProposalListParams({ status: 'approved', offset: '30' })).toEqual({
      status: 'approved',
      offset: 25,
    });
    expect(parseProposalListParams({ status: 'drop table', offset: '-1' })).toEqual({
      status: 'pending',
      offset: 0,
    });
  });

  it('round-trips through the URL and builds the API query', () => {
    const base = '/orgs/o/reorders';
    expect(proposalListHref(base, { status: 'pending', offset: 0 })).toBe(base);
    expect(proposalListHref(base, { status: null, offset: 25 })).toBe(`${base}?status=all&offset=25`);
    const parsed = parseProposalListParams(
      Object.fromEntries(new URLSearchParams('status=all&offset=25')),
    );
    expect(parsed).toEqual({ status: null, offset: 25 });
    expect(proposalApiQuery(parsed)).toBe('limit=25&offset=25');
    expect(proposalApiQuery({ status: 'rejected', offset: 0 })).toBe('limit=25&offset=0&status=rejected');
  });
});

describe('buildDecisionPayload', () => {
  it('approves the suggestion when quantity is blank', () => {
    expect(buildDecisionPayload('approve', form({ quantity: ' ', reason: '' }))).toEqual({
      payload: { decision: 'approve' },
    });
  });

  it('passes an override quantity, date and comment', () => {
    expect(
      buildDecisionPayload(
        'approve',
        form({ quantity: '72', expectedOn: '2026-12-15', reason: ' round to pallets ' }),
      ),
    ).toEqual({
      payload: { decision: 'approve', quantity: 72, expectedOn: '2026-12-15', reason: 'round to pallets' },
    });
  });

  it('rejects bad quantities and dates', () => {
    expect(buildDecisionPayload('approve', form({ quantity: '0' }))).toEqual({
      errors: { quantity: 'Enter a whole number from 1 to 1,000,000' },
    });
    expect(buildDecisionPayload('approve', form({ quantity: '2.5', expectedOn: '2026-02-30' }))).toEqual({
      errors: {
        quantity: 'Enter a whole number from 1 to 1,000,000',
        expectedOn: 'Enter a date as YYYY-MM-DD',
      },
    });
  });

  it('needs a reason to reject and ignores approval-only fields', () => {
    expect(buildDecisionPayload('reject', form({ reason: '  ' }))).toEqual({
      errors: { reason: 'A reason is required to reject a proposal' },
    });
    expect(buildDecisionPayload('reject', form({ reason: 'Seasonal drop', quantity: 'x' }))).toEqual({
      payload: { decision: 'reject', reason: 'Seasonal drop' },
    });
    expect(buildDecisionPayload('reject', form({ reason: 'x'.repeat(501) }))).toEqual({
      errors: { reason: 'At most 500 characters' },
    });
  });

  it('maps API field errors back to the form', () => {
    expect(
      mapDecisionErrors([
        { field: 'quantity', message: 'too big' },
        { field: 'decision', message: 'bad' },
        { field: 'body', message: 'odd' },
      ]),
    ).toEqual({ quantity: 'too big', form: 'bad; odd' });
  });
});
