/*
 * Reorder proposal shapes and the helpers the reorder pages share. Free of
 * I/O so the pages, the server actions and the tests use one definition.
 *
 * The evidence block is stored by the API as the worker sent it, so it is
 * read defensively: a missing or odd value shows as "—" instead of breaking
 * the page.
 */

import { satisfiesRole, type Role } from './purchase-orders';

export const PROPOSAL_STATUSES = ['pending', 'approved', 'rejected', 'superseded'] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export function isProposalStatus(value: unknown): value is ProposalStatus {
  return typeof value === 'string' && (PROPOSAL_STATUSES as readonly string[]).includes(value);
}

export const PROPOSAL_STATUS_LABELS: Record<ProposalStatus, string> = {
  pending: 'Awaiting decision',
  approved: 'Approved',
  rejected: 'Rejected',
  superseded: 'Superseded',
};

export interface ReorderProposal {
  id: string;
  organizationId: string;
  status: ProposalStatus;
  skuId: string;
  skuCode: string;
  skuName: string;
  unit: string;
  warehouseId: string;
  warehouseCode: string;
  supplierId: string;
  supplierCode: string;
  suggestedQty: number;
  onHand: number;
  onOrder: number;
  reorderPoint: number;
  safetyStock: number;
  orderUpTo: number;
  evidence: Record<string, unknown>;
  warnings: string[];
  inputsDigest: string;
  calculatedAt: string;
  createdBy: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionReason: string | null;
  approvedQty: number | null;
  purchaseOrderId: string | null;
  purchaseOrderNumber: string | null;
  supersededAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SkippedPair {
  skuId: string;
  skuCode: string;
  warehouseId: string;
  warehouseCode: string;
  reason: string;
}

export interface ReorderRunResult {
  calculatedAt: string;
  parameters: Record<string, unknown>;
  created: number;
  unchanged: number;
  superseded: number;
  skipped: SkippedPair[];
}

/** Managers and above start runs and decide proposals (the API checks again). */
export function canManageReorders(role: Role): boolean {
  return satisfiesRole(role, 'manager');
}

const WARNING_TEXT: Record<string, string> = {
  short_demand_history: 'Fewer days of demand history than the window asks for',
  nominal_lead_time: 'Lead time is not observed from receipts, so its spread is unknown',
  no_demand: 'No units were issued in the demand window',
  out_of_stock: 'Nothing on hand right now',
};

/** Worker warning code → sentence; unknown codes are shown as words. */
export function describeWarning(code: string): string {
  return WARNING_TEXT[code] ?? humanize(code);
}

const SKIP_TEXT: Record<string, string> = {
  no_preferred_supplier: 'No preferred supplier',
  supplier_archived: 'Preferred supplier is archived',
  no_lead_time_history: 'No received orders to measure lead time from',
  no_demand: 'No demand in the window',
  above_reorder_point: 'Stock is above the reorder point',
  quantity_too_large: 'Suggested quantity is above the per-line limit',
};

export function describeSkipReason(code: string): string {
  return SKIP_TEXT[code] ?? humanize(code);
}

function humanize(code: string): string {
  const words = code.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

/* ---------- evidence ---------- */

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function obj(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export interface LeadTimeEvidence {
  sampleCount: number | null;
  meanDays: number | null;
  stdDevDays: number | null;
  p50Days: number | null;
  p90Days: number | null;
  onTimeRate: number | null;
  reliability: string | null;
}

export interface ReorderEvidence {
  demandDays: number | null;
  meanDailyDemand: number | null;
  demandStdDev: number | null;
  leadTimeDays: number | null;
  leadTimeStdDev: number | null;
  leadTimeSource: string | null;
  serviceLevel: number | null;
  z: number | null;
  leadTimeDemand: number | null;
  rawOrderQty: number | null;
  inventoryPosition: number | null;
  daysOfCover: number | null;
  leadTime: LeadTimeEvidence;
  parameters: {
    demandWindowDays: number | null;
    demandFrom: string | null;
    leadTimeWindowDays: number | null;
    serviceLevel: number | null;
    reviewPeriodDays: number | null;
  };
}

export function readEvidence(raw: unknown): ReorderEvidence {
  const e = obj(raw);
  const lt = obj(e.leadTime);
  const p = obj(e.parameters);
  return {
    demandDays: num(e.demandDays),
    meanDailyDemand: num(e.meanDailyDemand),
    demandStdDev: num(e.demandStdDev),
    leadTimeDays: num(e.leadTimeDays),
    leadTimeStdDev: num(e.leadTimeStdDev),
    leadTimeSource: str(e.leadTimeSource),
    serviceLevel: num(e.serviceLevel),
    z: num(e.z),
    leadTimeDemand: num(e.leadTimeDemand),
    rawOrderQty: num(e.rawOrderQty),
    inventoryPosition: num(e.inventoryPosition),
    daysOfCover: num(e.daysOfCover),
    leadTime: {
      sampleCount: num(lt.sampleCount),
      meanDays: num(lt.meanDays),
      stdDevDays: num(lt.stdDevDays),
      p50Days: num(lt.p50Days),
      p90Days: num(lt.p90Days),
      onTimeRate: num(lt.onTimeRate),
      reliability: str(lt.reliability),
    },
    parameters: {
      demandWindowDays: num(p.demandWindowDays),
      demandFrom: str(p.demandFrom),
      leadTimeWindowDays: num(p.leadTimeWindowDays),
      serviceLevel: num(p.serviceLevel),
      reviewPeriodDays: num(p.reviewPeriodDays),
    },
  };
}

/** Number for display; `null` → "—". Trailing zeros are dropped. */
export function fmt(value: number | null, digits = 2): string {
  if (value === null) return '—';
  return Number(value.toFixed(digits)).toLocaleString('en-US', { maximumFractionDigits: digits });
}

/** 0.953 → "95.3%". */
export function pct(value: number | null): string {
  return value === null ? '—' : `${fmt(value * 100, 1)}%`;
}

export interface CalculationStep {
  label: string;
  formula: string;
  /** The formula with this proposal's numbers filled in. */
  worked: string;
  result: string;
}

/**
 * The arithmetic behind a proposal, step by step, so a reviewer can check
 * it by hand. Results are the stored ones; the worked lines use the rounded
 * evidence, so they can differ from the result in the last decimal before
 * rounding up.
 */
export function calculationSteps(p: ReorderProposal, e: ReorderEvidence): CalculationStep[] {
  const d = fmt(e.meanDailyDemand, 3);
  const sd = fmt(e.demandStdDev, 3);
  const L = fmt(e.leadTimeDays);
  const sL = fmt(e.leadTimeStdDev);
  const R = fmt(e.parameters.reviewPeriodDays);
  const position = e.inventoryPosition ?? p.onHand + p.onOrder;
  return [
    {
      label: 'Safety stock',
      formula: 'SS = ⌈z × √(L × σd² + d² × σL²)⌉',
      worked: `⌈${fmt(e.z, 4)} × √(${L} × ${sd}² + ${d}² × ${sL}²)⌉`,
      result: `${p.safetyStock}`,
    },
    {
      label: 'Reorder point',
      formula: 'ROP = ⌈d × L⌉ + SS',
      worked: `⌈${d} × ${L}⌉ + ${p.safetyStock}`,
      result: `${p.reorderPoint}`,
    },
    {
      label: 'Order up to',
      formula: 'S = ⌈d × (L + R)⌉ + SS',
      worked: `⌈${d} × (${L} + ${R})⌉ + ${p.safetyStock}`,
      result: `${p.orderUpTo}`,
    },
    {
      label: 'Inventory position',
      formula: 'on hand + on order',
      worked: `${p.onHand} + ${p.onOrder}`,
      result: `${position}`,
    },
    {
      label: 'Suggested order',
      formula: 'S − position, rounded up to whole packs and the minimum order',
      worked: `${p.orderUpTo} − ${position} = ${fmt(e.rawOrderQty)}`,
      result: `${p.suggestedQty} ${p.unit}`,
    },
  ];
}

/* ---------- list URL ---------- */

export const PROPOSAL_PAGE_SIZE = 25;

export interface ProposalListParams {
  status: ProposalStatus | null;
  offset: number;
}

type SearchParams = Record<string, string | string[] | undefined>;

function first(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

/** Defaults to pending proposals; `status=all` shows every status. */
export function parseProposalListParams(searchParams: SearchParams): ProposalListParams {
  const raw = first(searchParams.status);
  const status = raw === 'all' ? null : isProposalStatus(raw) ? raw : 'pending';
  const offsetRaw = first(searchParams.offset) ?? '';
  const offset = /^\d{1,6}$/.test(offsetRaw) ? Number(offsetRaw) : 0;
  return { status, offset: offset - (offset % PROPOSAL_PAGE_SIZE) };
}

export function proposalListHref(base: string, params: ProposalListParams): string {
  const query = new URLSearchParams();
  if (params.status !== 'pending') query.set('status', params.status ?? 'all');
  if (params.offset > 0) query.set('offset', String(params.offset));
  const qs = query.toString();
  return qs ? `${base}?${qs}` : base;
}

/** Query string for `GET /v1/organizations/:orgId/reorders`. */
export function proposalApiQuery(params: ProposalListParams): string {
  const query = new URLSearchParams({
    limit: String(PROPOSAL_PAGE_SIZE),
    offset: String(params.offset),
  });
  if (params.status) query.set('status', params.status);
  return query.toString();
}

/* ---------- decision form ---------- */

export interface DecisionPayload {
  decision: 'approve' | 'reject';
  reason?: string;
  quantity?: number;
  expectedOn?: string;
}

export type FieldErrors = Record<string, string>;

const MAX_LINE_QUANTITY = 1_000_000;

function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/**
 * Turns the approve/reject form into the API body. Blank quantity means
 * "order the suggestion"; a reason is required to reject.
 */
export function buildDecisionPayload(
  decision: 'approve' | 'reject',
  form: Pick<FormData, 'get'>,
): { payload: DecisionPayload } | { errors: FieldErrors } {
  const errors: FieldErrors = {};
  const value = (name: string) => {
    const raw = form.get(name);
    return typeof raw === 'string' ? raw.trim() : '';
  };
  const payload: DecisionPayload = { decision };

  const reason = value('reason');
  if (reason.length > 500) errors.reason = 'At most 500 characters';
  else if (reason !== '') payload.reason = reason;
  else if (decision === 'reject') errors.reason = 'A reason is required to reject a proposal';

  if (decision === 'approve') {
    const quantity = value('quantity');
    if (quantity !== '') {
      if (!/^\d{1,7}$/.test(quantity) || Number(quantity) < 1 || Number(quantity) > MAX_LINE_QUANTITY) {
        errors.quantity = `Enter a whole number from 1 to ${MAX_LINE_QUANTITY.toLocaleString('en-US')}`;
      } else {
        payload.quantity = Number(quantity);
      }
    }
    const expectedOn = value('expectedOn');
    if (expectedOn !== '') {
      if (isCalendarDate(expectedOn)) payload.expectedOn = expectedOn;
      else errors.expectedOn = 'Enter a date as YYYY-MM-DD';
    }
  }

  return Object.keys(errors).length > 0 ? { errors } : { payload };
}

/** Maps the API's field errors back to the form; unknown fields go to `form`. */
export function mapDecisionErrors(details: { field: string; message: string }[]): FieldErrors {
  const errors: FieldErrors = {};
  for (const { field, message } of details) {
    const key = ['reason', 'quantity', 'expectedOn'].includes(field) ? field : 'form';
    errors[key] = errors[key] ? `${errors[key]}; ${message}` : message;
  }
  return errors;
}
