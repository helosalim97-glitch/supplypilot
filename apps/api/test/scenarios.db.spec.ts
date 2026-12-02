/**
 * Runs the scenario repository against a real PostgreSQL database, so the
 * constraints and append-only triggers from migration 0013, the
 * case-insensitive name index and the version lock are exercised for real.
 *
 * Skipped unless TEST_DATABASE_URL is set; migrates into a throwaway schema
 * (see inventory-ledger.db.spec.ts).
 */
import { join } from 'node:path';
import { Pool } from 'pg';
import { runMigrations } from '../src/migrations/runner';
import type { CreateScenarioInput, WorkerSimulation } from '../src/scenarios/scenarios.models';
import {
  ScenarioNameTakenError,
  ScenariosRepository,
  StaleScenarioVersionError,
} from '../src/scenarios/scenarios.repository';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseUrl ? describe : describe.skip;

jest.setTimeout(30_000);

const SKU = '1c2d3e4f-0000-4000-8000-00000000000a';
const WH = '1c2d3e4f-0000-4000-8000-000000000002';

describeDb('demand scenarios on PostgreSQL', () => {
  const schema = `scenarios_test_${process.pid}_${Date.now()}`;
  let admin: Pool;
  let pool: Pool;
  let repo: ScenariosRepository;
  let organizationId: string;
  let otherOrganizationId: string;
  let manager: string;

  async function insertId(sql: string, values: unknown[] = []): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(sql, values);
    return rows[0].id;
  }

  const input = (name: string): CreateScenarioInput => ({
    name,
    description: 'Synthetic demand spike',
    adjustments: { demandMultiplier: 2, skuDemandMultipliers: [], leadTimeShiftDays: 0 },
    settings: { demandWindowDays: 30 },
    note: null,
  });

  const simulation = (digest: string, units = 40): WorkerSimulation => ({
    asOf: '2026-11-30T18:00:00Z',
    parameters: { demandWindowDays: 30, serviceLevel: 0.95 },
    summary: {
      pairs: 1,
      skipped: 0,
      baselineReorders: 0,
      scenarioReorders: 1,
      newlyReorder: 1,
      noLongerReorder: 0,
      baselineOrderUnits: 0,
      scenarioOrderUnits: units,
      baselineStockoutRisks: 0,
      scenarioStockoutRisks: 0,
    },
    pairs: [{ skuId: SKU, warehouseId: WH, change: 'newly_reorder' }],
    skipped: [],
    resultDigest: digest,
  });

  beforeAll(async () => {
    admin = new Pool({ connectionString: databaseUrl, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: databaseUrl, max: 8, options: `-c search_path=${schema},public` });
    await runMigrations(pool, join(__dirname, '..', 'migrations'));
    repo = new ScenariosRepository(pool);
    organizationId = await insertId(`INSERT INTO organizations (slug, name) VALUES ('north-trading', 'North Trading') RETURNING id`);
    otherOrganizationId = await insertId(`INSERT INTO organizations (slug, name) VALUES ('south-trading', 'South Trading') RETURNING id`);
    manager = await insertId(
      `INSERT INTO users (email, display_name) VALUES ('manager@north.example.test', 'Synthetic manager') RETURNING id`,
    );
  });

  afterAll(async () => {
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });

  it('creates a scenario at version 1 and refuses a second one with the same name', async () => {
    const created = await repo.create(organizationId, manager, input('Holiday spike'));
    expect(created).toMatchObject({ name: 'Holiday spike', latestVersion: 1, createdBy: manager });
    expect(created.versions).toEqual([
      expect.objectContaining({ version: 1, settings: { demandWindowDays: 30 }, adjustments: input('x').adjustments }),
    ]);
    await expect(repo.create(organizationId, manager, input('HOLIDAY SPIKE'))).rejects.toBeInstanceOf(ScenarioNameTakenError);
    // Names are per organization.
    await expect(repo.create(otherOrganizationId, manager, input('Holiday spike'))).resolves.toMatchObject({ latestVersion: 1 });
    expect(await repo.find(otherOrganizationId, created.id)).toBeNull();
  });

  it('adds versions only on top of the latest one, also under concurrency', async () => {
    const { id } = await repo.create(organizationId, manager, input('Supplier delay'));
    const change = (baseVersion: number, shift: number) => ({
      baseVersion,
      adjustments: { demandMultiplier: 1, skuDemandMultipliers: [], leadTimeShiftDays: shift },
      settings: {},
      note: `shift ${shift}`,
    });
    const results = await Promise.allSettled([1, 2, 3, 4, 5, 6].map((n) => repo.addVersion(organizationId, id, manager, change(1, n))));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(StaleScenarioVersionError);
    }
    const detail = await repo.find(organizationId, id);
    expect(detail?.latestVersion).toBe(2);
    expect(detail?.versions.map((v) => v.version)).toEqual([2, 1]);
    await expect(repo.addVersion(organizationId, id, manager, change(1, 9))).rejects.toMatchObject({ latestVersion: 2 });
    expect(await repo.addVersion(otherOrganizationId, id, manager, change(2, 9))).toBeNull();

    const audit = await pool.query(
      `SELECT action FROM audit_events WHERE entity_type = 'demand_scenario' AND entity_id = $1 ORDER BY occurred_at`,
      [id],
    );
    expect(audit.rows.map((r) => r.action)).toEqual(['demand_scenario.created', 'demand_scenario.version_added']);
  });

  it('stores snapshots once per version and digest', async () => {
    const { id } = await repo.create(organizationId, manager, input('Snapshot test'));
    const first = await repo.saveRun(organizationId, id, 1, manager, simulation('a'.repeat(64)));
    expect(first.replayed).toBe(false);
    expect(first.run).toMatchObject({ version: 1, resultDigest: 'a'.repeat(64), summary: { scenarioOrderUnits: 40 } });
    expect(first.run.adjustments).toEqual(input('x').adjustments);
    expect(first.run.pairs).toEqual([{ skuId: SKU, warehouseId: WH, change: 'newly_reorder' }]);

    const again = await Promise.all([1, 2, 3, 4].map(() => repo.saveRun(organizationId, id, 1, manager, simulation('a'.repeat(64)))));
    expect(again.every((r) => r.replayed && r.run.id === first.run.id)).toBe(true);

    const changed = await repo.saveRun(organizationId, id, 1, manager, simulation('b'.repeat(64), 44));
    expect(changed.replayed).toBe(false);
    const { runs } = await repo.listRuns(organizationId, id, 10, 0);
    expect(runs.map((r) => r.resultDigest)).toEqual(['b'.repeat(64), 'a'.repeat(64)]);
    expect(runs[0]).not.toHaveProperty('pairs');
    expect(await repo.findRun(otherOrganizationId, id, first.run.id)).toBeNull();

    // A run must name a version that exists.
    await expect(repo.saveRun(organizationId, id, 7, manager, simulation('c'.repeat(64)))).rejects.toMatchObject({ code: '23503' });
  });

  it('keeps versions, snapshots and scenarios append-only', async () => {
    const { id } = await repo.create(organizationId, manager, input('Guarded'));
    await repo.saveRun(organizationId, id, 1, manager, simulation('e'.repeat(64)));
    const reject = (sql: string) => expect(pool.query(sql, [id])).rejects.toMatchObject({ code: '55000' });
    await reject(`UPDATE demand_scenario_versions SET note = 'edited' WHERE scenario_id = $1`);
    await reject(`DELETE FROM demand_scenario_versions WHERE scenario_id = $1`);
    await reject(`UPDATE scenario_runs SET summary = '{}' WHERE scenario_id = $1`);
    await reject(`DELETE FROM scenario_runs WHERE scenario_id = $1`);
    await reject(`UPDATE demand_scenarios SET name = 'Renamed' WHERE id = $1`);
    await reject(`UPDATE demand_scenarios SET latest_version = 3 WHERE id = $1`);
    await reject(`DELETE FROM demand_scenarios WHERE id = $1`);
    // Moving to a version that was never saved.
    await expect(pool.query(`UPDATE demand_scenarios SET latest_version = 2 WHERE id = $1`, [id])).rejects.toMatchObject({
      code: '23503',
    });
    await expect(pool.query(`TRUNCATE scenario_runs`)).rejects.toMatchObject({ code: '55000' });
  });

  it('enforces the column checks', async () => {
    const { id } = await repo.create(organizationId, manager, input('Checks'));
    await expect(repo.create(organizationId, manager, { ...input(' '), name: '   ' })).rejects.toMatchObject({ code: '23514' });
    await expect(repo.saveRun(organizationId, id, 1, manager, simulation('not-a-digest'))).rejects.toMatchObject({ code: '23514' });
    await expect(
      pool.query(
        `INSERT INTO demand_scenario_versions (organization_id, scenario_id, version, adjustments, created_by)
         VALUES ($1, $2, 2, '[]', $3)`,
        [organizationId, id, manager],
      ),
    ).rejects.toMatchObject({ code: '23514' });
    // A version can't point at another organization's scenario.
    await expect(
      pool.query(
        `INSERT INTO demand_scenario_versions (organization_id, scenario_id, version, adjustments, created_by)
         VALUES ($1, $2, 2, '{}', $3)`,
        [otherOrganizationId, id, manager],
      ),
    ).rejects.toMatchObject({ code: '23503' });
  });
});
