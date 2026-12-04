/**
 * Runs explanation generation and review against a real PostgreSQL database,
 * so migration 0014's constraints, the composite proposal FK, the guard
 * trigger and the budget query are exercised for real. The model is the
 * deterministic mock.
 *
 * Skipped unless TEST_DATABASE_URL is set; migrates into a throwaway schema
 * (see inventory-ledger.db.spec.ts).
 */
import { join } from 'node:path';
import { Pool } from 'pg';
import { ExplanationModel, MockExplanationModel } from '../src/explanations/explanation-model';
import { ExplanationNotDraftError, ExplanationsRepository } from '../src/explanations/explanations.repository';
import { ExplanationRejectedError, ExplanationsService } from '../src/explanations/explanations.service';
import { runMigrations } from '../src/migrations/runner';
import { PurchasingRepository } from '../src/purchasing/purchasing.repository';
import { ReordersRepository } from '../src/reorders/reorders.repository';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseUrl ? describe : describe.skip;

jest.setTimeout(30_000);

describeDb('reorder explanations on PostgreSQL', () => {
  const schema = `explanations_test_${process.pid}_${Date.now()}`;
  let admin: Pool;
  let pool: Pool;
  let reorders: ReordersRepository;
  let repo: ExplanationsRepository;
  let organizationId: string;
  let otherOrganizationId: string;
  let manager: string;
  let proposalId: string;
  let otherProposalId: string;

  async function insertId(sql: string, values: unknown[]): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(sql, values);
    return rows[0].id;
  }

  const service = (budget = 50_000, model: ExplanationModel = new MockExplanationModel()) =>
    new ExplanationsService(reorders, repo, model, { model: 'mock', dailyTokenBudget: budget, maxOutputTokens: 800 }, () => new Date());

  async function seedProposal(org: string, code: string): Promise<string> {
    const supplier = await insertId(
      `INSERT INTO suppliers (organization_id, code, name) VALUES ($1, 'ACME', 'Acme Packaging') RETURNING id`,
      [org],
    );
    const warehouse = await insertId(
      `INSERT INTO warehouses (organization_id, code, name) VALUES ($1, 'WH1', 'Main warehouse') RETURNING id`,
      [org],
    );
    const sku = await insertId(
      `INSERT INTO skus (organization_id, code, name, unit, unit_cost_cents, preferred_supplier_id)
       VALUES ($1, $2, 'Synthetic box', 'each', 85, $3) RETURNING id`,
      [org, code, supplier],
    );
    await reorders.applyRun(org, manager, {
      calculatedAt: '2026-12-04T08:00:00Z',
      parameters: { demandWindowDays: 90 },
      skipped: [],
      candidates: [
        {
          skuId: sku,
          warehouseId: warehouse,
          supplierId: supplier,
          suggestedQty: 51,
          onHand: 10,
          onOrder: 0,
          reorderPoint: 28,
          safetyStock: 2,
          orderUpTo: 61,
          warnings: ['short_demand_history'],
          digest: 'a'.repeat(64),
          evidence: { meanDailyDemand: 4, demandDays: 60, leadTimeDays: 6.4, leadTimeSource: 'observed', serviceLevel: 0.95 },
        },
      ],
    });
    const { proposals } = await reorders.list(org, { status: 'pending', skuId: sku, warehouseId: null, limit: 1, offset: 0 });
    return proposals[0].id;
  }

  beforeAll(async () => {
    admin = new Pool({ connectionString: databaseUrl, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: databaseUrl, max: 8, options: `-c search_path=${schema},public` });
    await runMigrations(pool, join(__dirname, '..', 'migrations'));
    reorders = new ReordersRepository(pool, new PurchasingRepository(pool));
    repo = new ExplanationsRepository(pool);

    organizationId = await insertId(`INSERT INTO organizations (slug, name) VALUES ('north', 'North') RETURNING id`, []);
    otherOrganizationId = await insertId(`INSERT INTO organizations (slug, name) VALUES ('south', 'South') RETURNING id`, []);
    manager = await insertId(
      `INSERT INTO users (email, display_name) VALUES ('manager@north.example.test', 'Synthetic manager') RETURNING id`,
      [],
    );
    proposalId = await seedProposal(organizationId, 'BOX-1');
    otherProposalId = await seedProposal(otherOrganizationId, 'BOX-9');
  });

  afterAll(async () => {
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });

  it('stores a draft once and reuses it for the same facts, with an audit event', async () => {
    const first = await service().generate(organizationId, proposalId, manager);
    expect(first).toMatchObject({ reused: false, explanation: { status: 'draft', proposalId } });
    const points = first!.explanation.points!;
    expect(points.length).toBeGreaterThan(2);
    expect(points.at(-1)).toEqual({
      text: 'Check before approving: short demand history.',
      evidence: ['warning.short_demand_history'],
    });

    const again = await service().generate(organizationId, proposalId, manager);
    expect(again).toMatchObject({ reused: true, explanation: { id: first!.explanation.id } });
    expect(await repo.listForProposal(organizationId, proposalId)).toHaveLength(1);

    const { rows } = await pool.query(
      `SELECT action, details->>'status' AS status FROM audit_events
        WHERE entity_type = 'reorder_explanation' AND entity_id = $1`,
      [first!.explanation.id],
    );
    expect(rows).toEqual([{ action: 'reorder_explanation.generated', status: 'draft' }]);
  });

  it('keeps every organization to its own proposals', async () => {
    expect(await service().generate(organizationId, otherProposalId, manager)).toBeNull();
    expect(await repo.listForProposal(organizationId, otherProposalId)).toEqual([]);
    // The composite FK refuses an explanation that points at another organization's proposal.
    await expect(
      repo.create(organizationId, manager, {
        proposalId: otherProposalId,
        status: 'draft',
        modelName: 'mock',
        modelVersion: '1',
        promptVersion: 'reorder-explanation/v1',
        proposalDigest: 'a'.repeat(64),
        evidence: [],
        evidenceDigest: 'b'.repeat(64),
        points: [],
        failureCodes: [],
        inputTokens: 0,
        outputTokens: 0,
      }),
    ).rejects.toMatchObject({ code: '23503' });
  });

  it('stores failed replies with codes only, counts their tokens and stops at the budget', async () => {
    const broken = new (class extends ExplanationModel {
      readonly name = 'mock';
      readonly version = 'broken';
      async generate() {
        return { text: 'not json at all', inputTokens: 400, outputTokens: 5 };
      }
    })();
    const before = await repo.tokensUsedSince(organizationId, new Date(Date.now() - 3_600_000));
    await expect(service(50_000, broken).generate(organizationId, proposalId, manager)).rejects.toBeInstanceOf(
      ExplanationRejectedError,
    );
    const [failed] = await repo.listForProposal(organizationId, proposalId);
    expect(failed).toMatchObject({ status: 'failed', points: null, failureCodes: ['invalid_json'] });
    expect(JSON.stringify(failed)).not.toContain('not json');
    expect(await repo.tokensUsedSince(organizationId, new Date(Date.now() - 3_600_000))).toBe(before + 405);
    expect(await repo.tokensUsedSince(otherOrganizationId, new Date(Date.now() - 3_600_000))).toBe(0);

    await expect(service(before + 405, broken).generate(organizationId, proposalId, manager)).rejects.toMatchObject({
      name: 'ExplanationBudgetExhaustedError',
    });
  });

  it('reviews a draft once, and never edits or deletes explanations', async () => {
    const draft = (await repo.listForProposal(organizationId, proposalId)).find((e) => e.status === 'draft')!;
    const dismissed = await repo.review(organizationId, proposalId, draft.id, manager, { decision: 'dismiss', note: 'Too vague' });
    expect(dismissed).toMatchObject({ status: 'dismissed', reviewedBy: manager, reviewNote: 'Too vague' });
    await expect(
      repo.review(organizationId, proposalId, draft.id, manager, { decision: 'accept', note: null }),
    ).rejects.toBeInstanceOf(ExplanationNotDraftError);
    expect(await repo.review(otherOrganizationId, proposalId, draft.id, manager, { decision: 'accept', note: null })).toBeNull();

    // A dismissed explanation isn't reused: asking again makes a new draft.
    const fresh = await service().generate(organizationId, proposalId, manager);
    expect(fresh).toMatchObject({ reused: false, explanation: { status: 'draft' } });

    const failed = (await repo.listForProposal(organizationId, proposalId)).find((e) => e.status === 'failed')!;
    await expect(
      pool.query(`UPDATE reorder_explanations SET status = 'accepted', reviewed_by = $2, reviewed_at = now() WHERE id = $1`, [
        failed.id,
        manager,
      ]),
    ).rejects.toMatchObject({ code: '55000' });
    await expect(
      pool.query(`UPDATE reorder_explanations SET points = '[]'::jsonb WHERE id = $1`, [fresh!.explanation.id]),
    ).rejects.toMatchObject({ code: '55000' });
    await expect(pool.query('DELETE FROM reorder_explanations WHERE id = $1', [draft.id])).rejects.toMatchObject({
      code: '55000',
    });
    await expect(
      pool.query(`UPDATE reorder_explanations SET status = 'accepted' WHERE id = $1`, [fresh!.explanation.id]),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
