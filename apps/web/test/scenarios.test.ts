import { describe, expect, it } from 'vitest';
import {
  describeAdjustments,
  filterPairs,
  readPair,
  signed,
  sortPairs,
  summaryRows,
  type ScenarioRunSummary,
} from '@/lib/scenarios';

function rawPair(
  skuCode: string,
  change: string,
  baselineQty: number,
  scenarioQty: number,
  stockoutRisk = false,
): Record<string, unknown> {
  return {
    skuId: `id-${skuCode}`,
    skuCode,
    warehouseId: 'wh-1',
    warehouseCode: 'MAIN',
    supplierId: 'sup-1',
    onHand: 10,
    onOrder: 0,
    demandMultiplier: 1.5,
    leadTimeSampleCount: 4,
    baseline: { shouldReorder: baselineQty > 0, suggestedOrderQty: baselineQty, reorderPoint: 12, safetyStock: 4, orderUpTo: 30, daysOfCover: 5, meanDailyDemand: 2, leadTimeDays: 4, warnings: [] },
    scenario: { shouldReorder: scenarioQty > 0, suggestedOrderQty: scenarioQty, reorderPoint: 18, safetyStock: 6, orderUpTo: 45, daysOfCover: 3.3, meanDailyDemand: 3, leadTimeDays: 4, warnings: [] },
    change,
    stockoutRisk,
  };
}

describe('describeAdjustments', () => {
  it('lists each change in plain words', () => {
    expect(
      describeAdjustments({
        demandMultiplier: 1.25,
        skuDemandMultipliers: [{ skuId: 'a', multiplier: 2 }],
        leadTimeShiftDays: -3,
      }),
    ).toEqual(['Demand × 1.25 for every SKU', 'Own demand multiplier for 1 SKU', 'Lead times −3 days']);
    expect(
      describeAdjustments({
        demandMultiplier: 1,
        skuDemandMultipliers: [
          { skuId: 'a', multiplier: 2 },
          { skuId: 'b', multiplier: 0 },
        ],
        leadTimeShiftDays: 10,
      }),
    ).toEqual(['Own demand multiplier for 2 SKUs', 'Lead times +10 days']);
  });

  it('says when a version changes nothing', () => {
    expect(describeAdjustments({ demandMultiplier: 1, skuDemandMultipliers: [], leadTimeShiftDays: 0 })).toEqual([
      'No changes (same as the baseline)',
    ]);
  });
});

describe('readPair', () => {
  it('reads both sides of the comparison', () => {
    const pair = readPair(rawPair('SKU-1', 'newly_reorder', 0, 35, true));
    expect(pair).toMatchObject({
      skuCode: 'SKU-1',
      warehouseCode: 'MAIN',
      change: 'newly_reorder',
      stockoutRisk: true,
      baseline: { shouldReorder: false, suggestedOrderQty: 0, meanDailyDemand: 2 },
      scenario: { shouldReorder: true, suggestedOrderQty: 35, reorderPoint: 18 },
    });
  });

  it('survives a malformed entry', () => {
    const pair = readPair({ change: 'maybe', baseline: 'x', stockoutRisk: 'yes' });
    expect(pair.change).toBeNull();
    expect(pair.stockoutRisk).toBe(false);
    expect(pair.baseline).toEqual({
      shouldReorder: false,
      suggestedOrderQty: 0,
      reorderPoint: null,
      safetyStock: null,
      daysOfCover: null,
      meanDailyDemand: null,
      leadTimeDays: null,
    });
    expect(pair.skuCode).toBe('?');
  });
});

describe('sortPairs / filterPairs', () => {
  const pairs = [
    rawPair('D', 'no_reorder', 0, 0),
    rawPair('C', 'still_reorder', 10, 12),
    rawPair('B', 'still_reorder', 10, 40),
    rawPair('A', 'still_reorder', 10, 11, true),
    rawPair('E', 'no_longer_reorder', 20, 0),
    rawPair('F', 'newly_reorder', 0, 5),
  ].map(readPair);

  it('puts changes first, then risks, then the biggest differences', () => {
    expect(sortPairs(pairs).map((p) => p.skuCode)).toEqual(['F', 'E', 'A', 'B', 'C', 'D']);
  });

  it('does not reorder the input array', () => {
    sortPairs(pairs);
    expect(pairs[0].skuCode).toBe('D');
  });

  it('filters by change type', () => {
    expect(filterPairs(pairs, 'still_reorder').map((p) => p.skuCode)).toEqual(['C', 'B', 'A']);
    expect(filterPairs(pairs, null)).toHaveLength(6);
  });
});

describe('summaryRows', () => {
  it('shows signed differences', () => {
    const summary: ScenarioRunSummary = {
      pairs: 12,
      skipped: 2,
      baselineReorders: 3,
      scenarioReorders: 5,
      newlyReorder: 2,
      noLongerReorder: 0,
      baselineOrderUnits: 400,
      scenarioOrderUnits: 280,
      baselineStockoutRisks: 1,
      scenarioStockoutRisks: 1,
    };
    expect(summaryRows(summary).map((r) => [r.baseline, r.scenario, r.delta])).toEqual([
      [3, 5, '+2'],
      [400, 280, '−120'],
      [1, 1, '±0'],
    ]);
    expect(signed(-1)).toBe('−1');
  });
});
