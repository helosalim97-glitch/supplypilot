/** Demand scenarios as the API exposes them (camelCase, ISO timestamps). */

import type { ReorderRunSettings } from '../reorders/reorders.models';

/** What a scenario changes; omitted values change nothing. */
export interface ScenarioAdjustments {
  /** Applied to every SKU's observed daily demand (0–10). */
  demandMultiplier: number;
  /** Per-SKU multipliers that replace `demandMultiplier` for that SKU. */
  skuDemandMultipliers: { skuId: string; multiplier: number }[];
  /** Added to each preferred supplier's observed mean lead time (−120 to 120 days). */
  leadTimeShiftDays: number;
}

export interface ScenarioVersion {
  version: number;
  adjustments: ScenarioAdjustments;
  settings: ReorderRunSettings;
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
  /** Newest first. */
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

/** A stored run without the per-pair detail. */
export interface ScenarioRunListItem {
  id: string;
  organizationId: string;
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

/** The worker's answer, already checked by `parseWorkerSimulation`. */
export interface WorkerSimulation {
  asOf: string;
  parameters: Record<string, unknown>;
  summary: ScenarioRunSummary;
  pairs: Record<string, unknown>[];
  skipped: Record<string, unknown>[];
  resultDigest: string;
}

export interface CreateScenarioInput {
  name: string;
  description: string | null;
  adjustments: ScenarioAdjustments;
  settings: ReorderRunSettings;
  note: string | null;
}

export interface NewVersionInput {
  /** The version the change was based on; must still be the latest. */
  baseVersion: number;
  adjustments: ScenarioAdjustments;
  settings: ReorderRunSettings;
  note: string | null;
}

export interface RunScenarioInput {
  /** Defaults to the latest version. */
  version: number | null;
  /** Read the facts as of this time instead of now (for replaying a demo). */
  asOf: string | null;
}

export interface ScenarioRow {
  id: string;
  organization_id: string;
  name: string;
  description: string | null;
  latest_version: number;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

export interface ScenarioVersionRow {
  version: number;
  adjustments: ScenarioAdjustments;
  settings: ReorderRunSettings;
  note: string | null;
  created_by: string;
  created_at: Date;
}

export interface ScenarioRunRow {
  id: string;
  organization_id: string;
  scenario_id: string;
  version: number;
  as_of: Date;
  result_digest: string;
  summary: ScenarioRunSummary;
  run_by: string;
  created_at: Date;
  parameters?: Record<string, unknown>;
  adjustments?: ScenarioAdjustments;
  pairs?: Record<string, unknown>[];
  skipped?: Record<string, unknown>[];
}

export function toScenario(row: ScenarioRow): DemandScenario {
  return {
    id: row.id,
    organizationId: row.organization_id,
    name: row.name,
    description: row.description,
    latestVersion: row.latest_version,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

export function toVersion(row: ScenarioVersionRow): ScenarioVersion {
  return {
    version: row.version,
    adjustments: row.adjustments,
    settings: row.settings,
    note: row.note,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
  };
}

export function toRunListItem(row: ScenarioRunRow): ScenarioRunListItem {
  return {
    id: row.id,
    organizationId: row.organization_id,
    scenarioId: row.scenario_id,
    version: row.version,
    asOf: row.as_of.toISOString(),
    resultDigest: row.result_digest,
    summary: row.summary,
    runBy: row.run_by,
    createdAt: row.created_at.toISOString(),
  };
}

export function toRun(row: ScenarioRunRow): ScenarioRun {
  return {
    ...toRunListItem(row),
    parameters: row.parameters ?? {},
    adjustments: row.adjustments as ScenarioAdjustments,
    pairs: row.pairs ?? [],
    skipped: row.skipped ?? [],
  };
}
