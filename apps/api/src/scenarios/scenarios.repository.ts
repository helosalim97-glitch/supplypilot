import { Inject, Injectable } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { PG_POOL } from '../database/database.module';
import type { Queryable } from '../purchasing/purchasing.repository';
import {
  toRun,
  toRunListItem,
  toScenario,
  toVersion,
  type CreateScenarioInput,
  type DemandScenario,
  type DemandScenarioDetail,
  type NewVersionInput,
  type ScenarioRun,
  type ScenarioRunListItem,
  type ScenarioRunRow,
  type ScenarioRow,
  type ScenarioVersion,
  type ScenarioVersionRow,
  type WorkerSimulation,
} from './scenarios.models';

/** Another scenario in the organization already uses this name. */
export class ScenarioNameTakenError extends Error {
  constructor() {
    super('A scenario with this name already exists');
    this.name = 'ScenarioNameTakenError';
  }
}

/** Someone saved a newer version since the caller read the scenario. */
export class StaleScenarioVersionError extends Error {
  constructor(readonly latestVersion: number) {
    super(`The scenario has changed; the latest version is ${latestVersion}`);
    this.name = 'StaleScenarioVersionError';
  }
}

const UNIQUE_VIOLATION = '23505';
const SCENARIO_COLUMNS = `id, organization_id, name, description, latest_version, created_by, created_at, updated_at`;
const VERSION_COLUMNS = `version, adjustments, settings, note, created_by, created_at`;
const RUN_COLUMNS = `r.id, r.organization_id, r.scenario_id, r.version, r.as_of, r.result_digest, r.summary,
       r.run_by, r.created_at`;

/**
 * Demand scenarios, their versions and run snapshots. Every query is scoped
 * by organization id.
 *
 * Adding a version locks the scenario row and checks the caller's
 * `baseVersion`, so two people editing the same scenario can't silently
 * overwrite each other. Versions and snapshots are append-only (enforced by
 * triggers in migration 0013).
 */
@Injectable()
export class ScenariosRepository {
  constructor(@Inject(PG_POOL) private readonly pool: Pick<Pool, 'query' | 'connect'>) {}

  async list(organizationId: string, limit: number, offset: number): Promise<{ scenarios: DemandScenario[]; hasMore: boolean }> {
    const { rows } = await this.pool.query<ScenarioRow>(
      `SELECT ${SCENARIO_COLUMNS} FROM demand_scenarios
        WHERE organization_id = $1
        ORDER BY updated_at DESC, id
        LIMIT $2 OFFSET $3`,
      [organizationId, limit + 1, offset],
    );
    return { scenarios: rows.slice(0, limit).map(toScenario), hasMore: rows.length > limit };
  }

  async find(organizationId: string, id: string): Promise<DemandScenarioDetail | null> {
    return this.detail(this.pool, organizationId, id);
  }

  async findVersion(organizationId: string, id: string, version: number): Promise<ScenarioVersion | null> {
    const { rows } = await this.pool.query<ScenarioVersionRow>(
      `SELECT ${VERSION_COLUMNS} FROM demand_scenario_versions
        WHERE organization_id = $1 AND scenario_id = $2 AND version = $3`,
      [organizationId, id, version],
    );
    return rows[0] ? toVersion(rows[0]) : null;
  }

  async create(organizationId: string, actorId: string, input: CreateScenarioInput): Promise<DemandScenarioDetail> {
    return this.transaction(async (client) => {
      let id: string;
      try {
        const { rows } = await client.query<{ id: string }>(
          `INSERT INTO demand_scenarios (organization_id, name, description, created_by)
           VALUES ($1, $2, $3, $4) RETURNING id`,
          [organizationId, input.name, input.description, actorId],
        );
        id = rows[0].id;
      } catch (error) {
        if ((error as { code?: string }).code === UNIQUE_VIOLATION) throw new ScenarioNameTakenError();
        throw error;
      }
      await this.insertVersion(client, organizationId, id, 1, actorId, input);
      await this.audit(client, organizationId, id, actorId, 'demand_scenario.created', { version: 1 });
      return (await this.detail(client, organizationId, id)) as DemandScenarioDetail;
    });
  }

  /** Adds version `baseVersion + 1`; null for an unknown scenario. */
  async addVersion(
    organizationId: string,
    id: string,
    actorId: string,
    input: NewVersionInput,
  ): Promise<DemandScenarioDetail | null> {
    return this.transaction(async (client) => {
      const { rows } = await client.query<{ latest_version: number }>(
        `SELECT latest_version FROM demand_scenarios WHERE organization_id = $1 AND id = $2 FOR UPDATE`,
        [organizationId, id],
      );
      if (!rows[0]) return null;
      const latest = rows[0].latest_version;
      if (input.baseVersion !== latest) throw new StaleScenarioVersionError(latest);
      const version = latest + 1;
      await this.insertVersion(client, organizationId, id, version, actorId, input);
      await client.query(
        `UPDATE demand_scenarios SET latest_version = $3 WHERE organization_id = $1 AND id = $2`,
        [organizationId, id, version],
      );
      await this.audit(client, organizationId, id, actorId, 'demand_scenario.version_added', {
        version,
        baseVersion: latest,
      });
      return (await this.detail(client, organizationId, id)) as DemandScenarioDetail;
    });
  }

  /**
   * Stores a run of one version as a snapshot. When this version was already
   * run over the same facts (same digest) the earlier snapshot is returned
   * with `replayed: true` and nothing is added.
   */
  async saveRun(
    organizationId: string,
    id: string,
    version: number,
    actorId: string,
    simulation: WorkerSimulation,
  ): Promise<{ run: ScenarioRun; replayed: boolean }> {
    return this.transaction(async (client) => {
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO scenario_runs
           (organization_id, scenario_id, version, as_of, result_digest, parameters, summary, pairs,
            skipped, run_by)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9::jsonb, $10)
         ON CONFLICT (organization_id, scenario_id, version, result_digest) DO NOTHING
         RETURNING id`,
        [
          organizationId,
          id,
          version,
          simulation.asOf,
          simulation.resultDigest,
          JSON.stringify(simulation.parameters),
          JSON.stringify(simulation.summary),
          JSON.stringify(simulation.pairs),
          JSON.stringify(simulation.skipped),
          actorId,
        ],
      );
      if (rows[0]) {
        await this.audit(client, organizationId, id, actorId, 'demand_scenario.run', {
          version,
          runId: rows[0].id,
          resultDigest: simulation.resultDigest,
          summary: simulation.summary,
        });
        return { run: (await this.readRun(client, organizationId, id, rows[0].id)) as ScenarioRun, replayed: false };
      }
      const existing = await client.query<{ id: string }>(
        `SELECT id FROM scenario_runs
          WHERE organization_id = $1 AND scenario_id = $2 AND version = $3 AND result_digest = $4`,
        [organizationId, id, version, simulation.resultDigest],
      );
      return {
        run: (await this.readRun(client, organizationId, id, existing.rows[0].id)) as ScenarioRun,
        replayed: true,
      };
    });
  }

  async listRuns(
    organizationId: string,
    id: string,
    limit: number,
    offset: number,
  ): Promise<{ runs: ScenarioRunListItem[]; hasMore: boolean }> {
    const { rows } = await this.pool.query<ScenarioRunRow>(
      `SELECT ${RUN_COLUMNS} FROM scenario_runs r
        WHERE r.organization_id = $1 AND r.scenario_id = $2
        ORDER BY r.created_at DESC, r.id
        LIMIT $3 OFFSET $4`,
      [organizationId, id, limit + 1, offset],
    );
    return { runs: rows.slice(0, limit).map(toRunListItem), hasMore: rows.length > limit };
  }

  async findRun(organizationId: string, id: string, runId: string): Promise<ScenarioRun | null> {
    return this.readRun(this.pool, organizationId, id, runId);
  }

  private async insertVersion(
    client: Queryable,
    organizationId: string,
    id: string,
    version: number,
    actorId: string,
    input: Pick<CreateScenarioInput, 'adjustments' | 'settings' | 'note'>,
  ): Promise<void> {
    await client.query(
      `INSERT INTO demand_scenario_versions
         (organization_id, scenario_id, version, adjustments, settings, note, created_by)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7)`,
      [organizationId, id, version, JSON.stringify(input.adjustments), JSON.stringify(input.settings), input.note, actorId],
    );
  }

  private async detail(db: Queryable, organizationId: string, id: string): Promise<DemandScenarioDetail | null> {
    const scenario = await db.query<ScenarioRow>(
      `SELECT ${SCENARIO_COLUMNS} FROM demand_scenarios WHERE organization_id = $1 AND id = $2`,
      [organizationId, id],
    );
    if (!scenario.rows[0]) return null;
    const versions = await db.query<ScenarioVersionRow>(
      `SELECT ${VERSION_COLUMNS} FROM demand_scenario_versions
        WHERE organization_id = $1 AND scenario_id = $2
        ORDER BY version DESC`,
      [organizationId, id],
    );
    return { ...toScenario(scenario.rows[0]), versions: versions.rows.map(toVersion) };
  }

  private async readRun(db: Queryable, organizationId: string, id: string, runId: string): Promise<ScenarioRun | null> {
    const { rows } = await db.query<ScenarioRunRow>(
      `SELECT ${RUN_COLUMNS}, r.parameters, v.adjustments, r.pairs, r.skipped
         FROM scenario_runs r
         JOIN demand_scenario_versions v
           ON v.organization_id = r.organization_id AND v.scenario_id = r.scenario_id AND v.version = r.version
        WHERE r.organization_id = $1 AND r.scenario_id = $2 AND r.id = $3`,
      [organizationId, id, runId],
    );
    return rows[0] ? toRun(rows[0]) : null;
  }

  private async audit(
    client: Queryable,
    organizationId: string,
    scenarioId: string,
    actorId: string,
    action: string,
    details: Record<string, unknown>,
  ): Promise<void> {
    await client.query(
      `INSERT INTO audit_events (organization_id, entity_type, entity_id, action, actor_id, details)
       VALUES ($1, 'demand_scenario', $2, $3, $4, $5::jsonb)`,
      [organizationId, scenarioId, action, actorId, JSON.stringify(details)],
    );
  }

  private async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
