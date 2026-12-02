/*
 * Demand scenario shapes and the helpers the scenario pages share. Free of
 * I/O. Per-pair results come from the worker via the API as stored JSON, so
 * they are read defensively.
 */

export interface ScenarioAdjustments {
  demandMultiplier: number;
  skuDemandMultipliers: { skuId: string; multiplier: number }[];
  leadTimeShiftDays: number;
}

export interface ScenarioSettings {
  demandWindowDays?: number;
  leadTimeWindowDays?: number;
  serviceLevel?: number;
  reviewPeriodDays?: number;
}

export interface ScenarioVersion {
  version: number;
  adjustments: ScenarioAdjustments;
  settings: ScenarioSettings;
  note: string | null;
  createdBy: string;
  createdAt: string;
}

export interface DemandScenario {
  id: string;
  organizationId: string;
  name: string;
  description: string | null;
  latestVersion: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface DemandScenarioDetail extends DemandScenario {
  versions: ScenarioVersion[];
}

export interface ScenarioRunSummary {
  pairs: number;
  skipped: number;
  baselineReorders: number;
  scenarioReorders: number;
  newlyReorder: number;
  noLongerReorder: number;
  baselineOrderUnits: number;
  scenarioOrderUnits: number;
  baselineStockoutRisks: number;
  scenarioStockoutRisks: number;
}

export interface ScenarioRunListItem {
  id: string;
  scenarioId: string;
  version: number;
  asOf: string;
  resultDigest: string;
  summary: ScenarioRunSummary;
  runBy: string;
  createdAt: string;
}

export interface ScenarioRun extends ScenarioRunListItem {
  parameters: Record<string, unknown>;
  adjustments: ScenarioAdjustments;
  pairs: Record<string, unknown>[];
  skipped: Record<string, unknown>[];
}

/** Plain-language list of what a version changes. */
export function describeAdjustments(adjustments: ScenarioAdjustments): string[] {
  const lines: string[] = [];
  if (adjustments.demandMultiplier !== 1) {
    lines.push(`Demand × ${adjustments.demandMultiplier} for every SKU`);
  }
  if (adjustments.skuDemandMultipliers.length > 0) {
    const n = adjustments.skuDemandMultipliers.length;
    lines.push(`Own demand multiplier for ${n} SKU${n === 1 ? '' : 's'}`);
  }
  if (adjustments.leadTimeShiftDays !== 0) {
    const days = adjustments.leadTimeShiftDays;
    lines.push(`Lead times ${days > 0 ? '+' : '−'}${Math.abs(days)} days`);
  }
  return lines.length > 0 ? lines : ['No changes (same as the baseline)'];
}

export const PAIR_CHANGES = ['newly_reorder', 'no_longer_reorder', 'still_reorder', 'no_reorder'] as const;
export type PairChange = (typeof PAIR_CHANGES)[number];

export function isPairChange(value: unknown): value is PairChange {
  return typeof value === 'string' && (PAIR_CHANGES as readonly string[]).includes(value);
}

export const PAIR_CHANGE_LABELS: Record<PairChange, string> = {
  newly_reorder: 'Needs a reorder',
  no_longer_reorder: 'No longer needs one',
  still_reorder: 'Reorder in both',
  no_reorder: 'No reorder in either',
};

export interface PairSide {
  shouldReorder: boolean;
  suggestedOrderQty: number;
  reorderPoint: number | null;
  safetyStock: number | null;
  daysOfCover: number | null;
  meanDailyDemand: number | null;
  leadTimeDays: number | null;
}

export interface ScenarioPair {
  skuId: string;
  skuCode: string;
  warehouseCode: string;
  onHand: number;
  onOrder: number;
  demandMultiplier: number | null;
  baseline: PairSide;
  scenario: PairSide;
  change: PairChange | null;
  stockoutRisk: boolean;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function obj(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function side(raw: unknown): PairSide {
  const s = obj(raw);
  return {
    shouldReorder: s.shouldReorder === true,
    suggestedOrderQty: num(s.suggestedOrderQty) ?? 0,
    reorderPoint: num(s.reorderPoint),
    safetyStock: num(s.safetyStock),
    daysOfCover: num(s.daysOfCover),
    meanDailyDemand: num(s.meanDailyDemand),
    leadTimeDays: num(s.leadTimeDays),
  };
}

export function readPair(raw: Record<string, unknown>): ScenarioPair {
  const text = (v: unknown) => (typeof v === 'string' ? v : '?');
  return {
    skuId: text(raw.skuId),
    skuCode: text(raw.skuCode),
    warehouseCode: text(raw.warehouseCode),
    onHand: num(raw.onHand) ?? 0,
    onOrder: num(raw.onOrder) ?? 0,
    demandMultiplier: num(raw.demandMultiplier),
    baseline: side(raw.baseline),
    scenario: side(raw.scenario),
    change: isPairChange(raw.change) ? raw.change : null,
    stockoutRisk: raw.stockoutRisk === true,
  };
}

const CHANGE_ORDER: Record<PairChange, number> = {
  newly_reorder: 0,
  no_longer_reorder: 1,
  still_reorder: 2,
  no_reorder: 3,
};

/**
 * Pairs that changed first, then stock-out risks, then by the size of the
 * quantity difference, then by SKU/warehouse code so the order is stable.
 */
export function sortPairs(pairs: ScenarioPair[]): ScenarioPair[] {
  const delta = (p: ScenarioPair) =>
    Math.abs(p.scenario.suggestedOrderQty - p.baseline.suggestedOrderQty);
  return [...pairs].sort(
    (a, b) =>
      (a.change ? CHANGE_ORDER[a.change] : 9) - (b.change ? CHANGE_ORDER[b.change] : 9) ||
      Number(b.stockoutRisk) - Number(a.stockoutRisk) ||
      delta(b) - delta(a) ||
      a.skuCode.localeCompare(b.skuCode) ||
      a.warehouseCode.localeCompare(b.warehouseCode),
  );
}

/** Keeps the pairs with one change type, or all of them for `null`. */
export function filterPairs(pairs: ScenarioPair[], change: PairChange | null): ScenarioPair[] {
  return change ? pairs.filter((p) => p.change === change) : pairs;
}

export interface SummaryRow {
  label: string;
  baseline: number;
  scenario: number;
  /** Signed difference, e.g. "+3", "−120", "±0". */
  delta: string;
}

export function signed(value: number): string {
  if (value === 0) return '±0';
  return value > 0 ? `+${value}` : `−${Math.abs(value)}`;
}

export function summaryRows(summary: ScenarioRunSummary): SummaryRow[] {
  const row = (label: string, baseline: number, scenario: number): SummaryRow => ({
    label,
    baseline,
    scenario,
    delta: signed(scenario - baseline),
  });
  return [
    row('SKU/warehouse pairs to reorder', summary.baselineReorders, summary.scenarioReorders),
    row('Units to order', summary.baselineOrderUnits, summary.scenarioOrderUnits),
    row('Pairs at stock-out risk', summary.baselineStockoutRisks, summary.scenarioStockoutRisks),
  ];
}
