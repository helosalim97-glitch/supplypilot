import { createHash } from 'node:crypto';
import type { ReorderProposal } from '../reorders/reorders.models';

/**
 * The facts an explanation may talk about, computed by ordinary code from a
 * stored reorder proposal before any model is involved. Each fact has a
 * stable id; an explanation has to cite these ids, and every number it states
 * has to match one of the facts it cites.
 */
export interface EvidenceItem {
  id: string;
  label: string;
  value: number | string;
  unit: string | null;
}

/**
 * Names of the things the proposal is about. They are free text typed by
 * users, so they go to the model as quoted data (never as instructions), are
 * cleaned and shortened, and are never evidence that can be cited.
 */
export interface ExplanationSubject {
  skuCode: string;
  skuName: string;
  unit: string;
  warehouseCode: string;
  supplierCode: string;
}

export interface ExplanationInput {
  subject: ExplanationSubject;
  evidence: EvidenceItem[];
}

export const EVIDENCE_ID_PATTERN = /^[a-z][a-z_]*\.[a-z][a-z0-9_]*$/;
const WARNING_CODE_PATTERN = /^[a-z][a-z_]{0,39}$/;
const MAX_SUBJECT_LENGTH = 80;

/** Control and formatting characters (incl. bidi overrides) become spaces; runs of space collapse. */
export function cleanSubjectText(value: string): string {
  const cleaned = value
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(cleaned);
  return chars.length > MAX_SUBJECT_LENGTH ? `${chars.slice(0, MAX_SUBJECT_LENGTH - 1).join('')}…` : cleaned;
}

function obj(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

const LEAD_TIME_SOURCES = new Set(['observed', 'nominal']);
const RELIABILITY = new Set(['consistent', 'variable', 'erratic', 'insufficient_data']);

/**
 * Evidence for one proposal, in a fixed order. Values that are missing or
 * not plain numbers in the stored worker evidence are left out rather than
 * guessed; strings are only taken from known vocabularies.
 */
export function buildExplanationInput(proposal: ReorderProposal): ExplanationInput {
  const e = obj(proposal.evidence);
  const lt = obj(e.leadTime);
  const p = obj(e.parameters);
  const unit = cleanSubjectText(proposal.unit) || 'units';
  const items: EvidenceItem[] = [];
  const add = (id: string, label: string, value: number | string | null, itemUnit: string | null = null) => {
    if (value !== null) items.push({ id, label, value, unit: itemUnit });
  };

  add('proposal.suggested_qty', 'Suggested order quantity', proposal.suggestedQty, unit);
  add('stock.on_hand', 'On hand', proposal.onHand, unit);
  add('stock.on_order', 'On order', proposal.onOrder, unit);
  add('stock.position', 'Inventory position (on hand + on order)', num(e.inventoryPosition) ?? proposal.onHand + proposal.onOrder, unit);
  add('calc.reorder_point', 'Reorder point', proposal.reorderPoint, unit);
  add('calc.safety_stock', 'Safety stock', proposal.safetyStock, unit);
  add('calc.order_up_to', 'Order-up-to level', proposal.orderUpTo, unit);
  add('calc.days_of_cover', 'Days of cover at current demand', num(e.daysOfCover), 'days');
  add('demand.mean_daily', 'Mean daily demand', num(e.meanDailyDemand), `${unit}/day`);
  add('demand.std_dev', 'Standard deviation of daily demand', num(e.demandStdDev), `${unit}/day`);
  add('demand.days', 'Days of demand history', num(e.demandDays), 'days');
  add('lead_time.days', 'Lead time used', num(e.leadTimeDays), 'days');
  add('lead_time.std_dev', 'Lead time standard deviation', num(e.leadTimeStdDev), 'days');
  const source = typeof e.leadTimeSource === 'string' && LEAD_TIME_SOURCES.has(e.leadTimeSource) ? e.leadTimeSource : null;
  add('lead_time.source', 'Where the lead time comes from', source);
  add('lead_time.samples', 'Received orders the lead time is measured from', num(lt.sampleCount), 'orders');
  add('lead_time.p90', '90th percentile lead time', num(lt.p90Days), 'days');
  add('lead_time.on_time_rate', 'Share of orders received on time', num(lt.onTimeRate), 'ratio');
  const reliability = typeof lt.reliability === 'string' && RELIABILITY.has(lt.reliability) ? lt.reliability : null;
  add('lead_time.reliability', 'Supplier lead-time reliability', reliability);
  add('settings.service_level', 'Target service level', num(e.serviceLevel) ?? num(p.serviceLevel), 'ratio');
  add('settings.review_period_days', 'Review period', num(p.reviewPeriodDays), 'days');
  for (const code of [...new Set(proposal.warnings)].sort()) {
    if (WARNING_CODE_PATTERN.test(code)) add(`warning.${code}`, 'Calculation warning', code);
  }

  return {
    subject: {
      skuCode: cleanSubjectText(proposal.skuCode),
      skuName: cleanSubjectText(proposal.skuName),
      unit,
      warehouseCode: cleanSubjectText(proposal.warehouseCode),
      supplierCode: cleanSubjectText(proposal.supplierCode),
    },
    evidence: items,
  };
}

/** SHA-256 over the evidence as sent; equal digests mean the model saw the same facts. */
export function evidenceDigest(input: ExplanationInput): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}
