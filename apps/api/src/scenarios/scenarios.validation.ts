import { isUuid } from '../catalog/catalog.validation';
import { ValidationError, type FieldError } from '../http/api-error';
import { optionalText } from '../inventory/inventory.validation';
import type { ReorderRunSettings } from '../reorders/reorders.models';
import { parseRunSettings } from '../reorders/reorders.validation';
import type {
  CreateScenarioInput,
  NewVersionInput,
  RunScenarioInput,
  ScenarioAdjustments,
  ScenarioRunSummary,
  WorkerSimulation,
} from './scenarios.models';

type Body = Record<string, unknown>;

/** Same bounds as the worker. */
export const MAX_DEMAND_MULTIPLIER = 10;
export const MAX_LEAD_TIME_SHIFT_DAYS = 120;
export const MAX_SKU_OVERRIDES = 500;
export const MAX_NAME_LENGTH = 120;
export const MAX_DESCRIPTION_LENGTH = 1000;
export const MAX_NOTE_LENGTH = 500;
export const MAX_VERSION = 100_000;

function isObject(value: unknown): value is Body {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function rejectUnknown(body: Body, allowed: string[], errors: FieldError[], prefix = ''): void {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) errors.push({ field: `${prefix}${key}`, message: 'is not an allowed field' });
  }
}

function inRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

const ADJUSTMENT_FIELDS = ['demandMultiplier', 'skuDemandMultipliers', 'leadTimeShiftDays'];

/** `adjustments` of a scenario version; at least one field must change something. */
export function parseAdjustments(value: unknown, errors: FieldError[]): ScenarioAdjustments {
  const result: ScenarioAdjustments = { demandMultiplier: 1, skuDemandMultipliers: [], leadTimeShiftDays: 0 };
  if (!isObject(value)) {
    errors.push({ field: 'adjustments', message: 'must be a JSON object' });
    return result;
  }
  const before = errors.length;
  rejectUnknown(value, ADJUSTMENT_FIELDS, errors, 'adjustments.');

  if (value.demandMultiplier !== undefined) {
    if (inRange(value.demandMultiplier, 0, MAX_DEMAND_MULTIPLIER)) result.demandMultiplier = value.demandMultiplier;
    else errors.push({ field: 'adjustments.demandMultiplier', message: `must be a number from 0 to ${MAX_DEMAND_MULTIPLIER}` });
  }
  if (value.leadTimeShiftDays !== undefined) {
    if (inRange(value.leadTimeShiftDays, -MAX_LEAD_TIME_SHIFT_DAYS, MAX_LEAD_TIME_SHIFT_DAYS)) {
      result.leadTimeShiftDays = value.leadTimeShiftDays;
    } else {
      errors.push({
        field: 'adjustments.leadTimeShiftDays',
        message: `must be a number from -${MAX_LEAD_TIME_SHIFT_DAYS} to ${MAX_LEAD_TIME_SHIFT_DAYS}`,
      });
    }
  }
  const overrides = value.skuDemandMultipliers;
  if (overrides !== undefined) {
    if (!Array.isArray(overrides) || overrides.length > MAX_SKU_OVERRIDES) {
      errors.push({
        field: 'adjustments.skuDemandMultipliers',
        message: `must be a list of at most ${MAX_SKU_OVERRIDES} { skuId, multiplier } entries`,
      });
    } else {
      const seen = new Set<string>();
      overrides.forEach((entry, i) => {
        const path = `adjustments.skuDemandMultipliers[${i}]`;
        if (!isObject(entry)) {
          errors.push({ field: path, message: 'must be a JSON object' });
          return;
        }
        rejectUnknown(entry, ['skuId', 'multiplier'], errors, `${path}.`);
        const skuId = typeof entry.skuId === 'string' && isUuid(entry.skuId) ? entry.skuId.toLowerCase() : null;
        if (!skuId) errors.push({ field: `${path}.skuId`, message: 'must be a UUID' });
        else if (seen.has(skuId)) errors.push({ field: `${path}.skuId`, message: 'repeats an earlier SKU' });
        if (!inRange(entry.multiplier, 0, MAX_DEMAND_MULTIPLIER)) {
          errors.push({ field: `${path}.multiplier`, message: `must be a number from 0 to ${MAX_DEMAND_MULTIPLIER}` });
        }
        if (skuId && !seen.has(skuId) && inRange(entry.multiplier, 0, MAX_DEMAND_MULTIPLIER)) {
          result.skuDemandMultipliers.push({ skuId, multiplier: entry.multiplier });
        }
        if (skuId) seen.add(skuId);
      });
      // Stored sorted, so equal adjustments look equal.
      result.skuDemandMultipliers.sort((a, b) => (a.skuId < b.skuId ? -1 : a.skuId > b.skuId ? 1 : 0));
    }
  }
  if (
    errors.length === before &&
    result.demandMultiplier === 1 &&
    result.leadTimeShiftDays === 0 &&
    result.skuDemandMultipliers.every((o) => o.multiplier === 1)
  ) {
    errors.push({ field: 'adjustments', message: 'must change demand or lead time' });
  }
  return result;
}

function parseSettings(value: unknown, errors: FieldError[]): ReorderRunSettings {
  if (value === undefined || value === null) return {};
  try {
    return parseRunSettings(value);
  } catch (error) {
    if (!(error instanceof ValidationError)) throw error;
    for (const detail of error.details ?? []) {
      errors.push({ field: detail.field === 'body' ? 'settings' : `settings.${detail.field}`, message: detail.message });
    }
    return {};
  }
}

function requireObject(body: unknown): Body {
  if (!isObject(body)) throw new ValidationError([{ field: 'body', message: 'must be a JSON object' }]);
  return body;
}

/** Body of `POST .../scenarios`: `{ name, description?, adjustments, settings?, note? }`. */
export function parseCreateScenario(body: unknown): CreateScenarioInput {
  const input = requireObject(body);
  const errors: FieldError[] = [];
  rejectUnknown(input, ['name', 'description', 'adjustments', 'settings', 'note'], errors);
  const name = optionalText(input, 'name', MAX_NAME_LENGTH, errors);
  if (name === null && !errors.some((e) => e.field === 'name')) {
    errors.push({ field: 'name', message: `is required (at most ${MAX_NAME_LENGTH} characters)` });
  }
  const result: CreateScenarioInput = {
    name: name ?? '',
    description: optionalText(input, 'description', MAX_DESCRIPTION_LENGTH, errors),
    adjustments: parseAdjustments(input.adjustments, errors),
    settings: parseSettings(input.settings, errors),
    note: optionalText(input, 'note', MAX_NOTE_LENGTH, errors),
  };
  if (errors.length > 0) throw new ValidationError(errors);
  return result;
}

/** Body of `POST .../scenarios/:id/versions`: `{ baseVersion, adjustments, settings?, note? }`. */
export function parseNewVersion(body: unknown): NewVersionInput {
  const input = requireObject(body);
  const errors: FieldError[] = [];
  rejectUnknown(input, ['baseVersion', 'adjustments', 'settings', 'note'], errors);
  const base = input.baseVersion;
  const baseOk = typeof base === 'number' && Number.isInteger(base) && base >= 1 && base <= MAX_VERSION;
  if (!baseOk) errors.push({ field: 'baseVersion', message: 'must be the whole version number the change is based on' });
  const result: NewVersionInput = {
    baseVersion: baseOk ? base : 0,
    adjustments: parseAdjustments(input.adjustments, errors),
    settings: parseSettings(input.settings, errors),
    note: optionalText(input, 'note', MAX_NOTE_LENGTH, errors),
  };
  if (errors.length > 0) throw new ValidationError(errors);
  return result;
}

/** Body of `POST .../scenarios/:id/runs`: `{ version?, asOf? }`. */
export function parseRunScenario(body: unknown): RunScenarioInput {
  const input = body === undefined || body === null ? {} : requireObject(body);
  const errors: FieldError[] = [];
  rejectUnknown(input, ['version', 'asOf'], errors);
  let version: number | null = null;
  const v = input.version;
  if (v !== undefined && v !== null) {
    if (typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_VERSION) version = v;
    else errors.push({ field: 'version', message: 'must be a whole version number' });
  }
  let asOf: string | null = null;
  const a = input.asOf;
  if (a !== undefined && a !== null) {
    // An explicit offset, so the worker reads the same moment everywhere.
    const ok = typeof a === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+(Z|[+-]\d{2}:\d{2})$/.test(a) && !Number.isNaN(Date.parse(a));
    if (ok) asOf = a;
    else errors.push({ field: 'asOf', message: 'must be an ISO 8601 timestamp with a time zone offset' });
  }
  if (errors.length > 0) throw new ValidationError(errors);
  return { version, asOf };
}

/** The worker answered with something the API can't store. */
export class InvalidSimulationError extends Error {
  constructor(detail: string) {
    super(`Unexpected scenario-simulations response from the worker: ${detail}`);
    this.name = 'InvalidSimulationError';
  }
}

const SUMMARY_FIELDS: (keyof ScenarioRunSummary)[] = [
  'pairs',
  'skipped',
  'baselineReorders',
  'scenarioReorders',
  'newlyReorder',
  'noLongerReorder',
  'baselineOrderUnits',
  'scenarioOrderUnits',
  'baselineStockoutRisks',
  'scenarioStockoutRisks',
];
const MAX_PAIRS = 10_000;
const MAX_COUNT = 2_147_483_647;
const DIGEST = /^[0-9a-f]{64}$/;

/**
 * Checks the worker's answer before it becomes a snapshot: the tenant, the
 * digest, the summary counts and that every pair names SKUs and warehouses
 * by UUID. The per-pair numbers are stored as returned.
 */
export function parseWorkerSimulation(body: unknown, organizationId: string): WorkerSimulation {
  if (!isObject(body)) throw new InvalidSimulationError('body must be an object');
  if (body.organizationId !== organizationId) {
    throw new InvalidSimulationError('organizationId does not match the request');
  }
  const asOf = body.asOf;
  if (typeof asOf !== 'string' || asOf.length > 40 || Number.isNaN(Date.parse(asOf))) {
    throw new InvalidSimulationError('asOf must be a timestamp');
  }
  if (typeof body.resultDigest !== 'string' || !DIGEST.test(body.resultDigest)) {
    throw new InvalidSimulationError('resultDigest must be a SHA-256 hex digest');
  }
  if (!isObject(body.parameters)) throw new InvalidSimulationError('parameters must be an object');
  const rawSummary = body.summary;
  if (!isObject(rawSummary)) throw new InvalidSimulationError('summary must be an object');
  const summary = {} as ScenarioRunSummary;
  for (const field of SUMMARY_FIELDS) {
    const value = rawSummary[field];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_COUNT) {
      throw new InvalidSimulationError(`summary.${field} must be a whole number`);
    }
    summary[field] = value;
  }
  const list = (name: 'pairs' | 'skipped'): Record<string, unknown>[] => {
    const value = body[name];
    if (!Array.isArray(value) || value.length > MAX_PAIRS) throw new InvalidSimulationError(`${name} must be an array`);
    return value.map((entry, i) => {
      if (!isObject(entry)) throw new InvalidSimulationError(`${name}[${i}] must be an object`);
      for (const key of ['skuId', 'warehouseId']) {
        const id = entry[key];
        if (typeof id !== 'string' || !isUuid(id)) throw new InvalidSimulationError(`${name}[${i}].${key} must be a UUID`);
      }
      return entry;
    });
  };
  const pairs = list('pairs');
  const skipped = list('skipped');
  if (pairs.length !== summary.pairs || skipped.length !== summary.skipped) {
    throw new InvalidSimulationError('summary counts do not match the lists');
  }
  return { asOf, parameters: body.parameters, summary, pairs, skipped, resultDigest: body.resultDigest };
}

export const DEFAULT_PAGE_LIMIT = 50;
export const MAX_PAGE_LIMIT = 200;
const MAX_OFFSET = 100_000;

/** `limit` (1–200, default 50) and `offset` query parameters of the scenario lists. */
export function parsePage(query: unknown): { limit: number; offset: number } {
  const input = isObject(query) ? query : {};
  const errors: FieldError[] = [];
  for (const key of Object.keys(input)) {
    if (key !== 'limit' && key !== 'offset') errors.push({ field: key, message: 'is not an allowed query parameter' });
  }
  const read = (field: 'limit' | 'offset', min: number, max: number, fallback: number): number => {
    const value = input[field];
    if (value === undefined) return fallback;
    const n = typeof value === 'string' && /^\d{1,7}$/.test(value) ? Number(value) : NaN;
    if (n >= min && n <= max) return n;
    errors.push({ field, message: `must be a whole number from ${min} to ${max}` });
    return fallback;
  };
  const page = { limit: read('limit', 1, MAX_PAGE_LIMIT, DEFAULT_PAGE_LIMIT), offset: read('offset', 0, MAX_OFFSET, 0) };
  if (errors.length > 0) throw new ValidationError(errors);
  return page;
}
