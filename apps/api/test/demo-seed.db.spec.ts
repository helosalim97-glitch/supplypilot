/**
 * Seeds the demo organization into a throwaway schema on real PostgreSQL, so
 * the constraints, status transitions, balance and append-only triggers all
 * accept the demo history. Skipped unless TEST_DATABASE_URL is set.
 */
import { join } from 'node:path';
import { Pool } from 'pg';
import { AuthRepository } from '../src/auth/auth.repository';
import { buildDemoPlan, finalBalances } from '../src/demo/demo-plan';
import { seedDemo } from '../src/demo/seed';
import { runMigrations } from '../src/migrations/runner';

const databaseUrl = process.env.TEST_DATABASE_URL;
const describeDb = databaseUrl ? describe : describe.skip;

jest.setTimeout(60_000);

const NOW = new Date('2026-12-04T12:00:00Z');

describeDb('demo seed on PostgreSQL', () => {
  const schema = `demo_seed_test_${process.pid}_${Date.now()}`;
  let admin: Pool;
  let pool: Pool;

  beforeAll(async () => {
    admin = new Pool({ connectionString: databaseUrl, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: databaseUrl, max: 4, options: `-c search_path=${schema},public` });
    await runMigrations(pool, join(__dirname, '..', 'migrations'));
  });

  afterAll(async () => {
    await pool?.end();
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await admin.end();
    }
  });

  it('creates the organization once, even when two seeds start together', async () => {
    const [a, b] = await Promise.all([seedDemo(pool, NOW), seedDemo(pool, NOW)]);
    expect([a.created, b.created].sort()).toEqual([false, true]);
    expect(a.organizationId).toBe(b.organizationId);
    expect(a.counts).toEqual(b.counts);
    expect(a.counts).toEqual({ skus: 6, purchaseOrders: 21, inventoryEvents: expect.any(Number) });
  });

  it('matches the planned balances in stock_balances', async () => {
    const { rows } = await pool.query<{ key: string; on_hand: number }>(
      `SELECT k.code || '/' || w.code AS key, b.on_hand
         FROM stock_balances b JOIN skus k ON k.id = b.sku_id JOIN warehouses w ON w.id = b.warehouse_id`);
    expect(new Map(rows.map((r) => [r.key, Number(r.on_hand)]))).toEqual(finalBalances(buildDemoPlan(NOW)));
  });

  it('records delivered orders the way receiving does', async () => {
    const { rows } = await pool.query<{ status: string; n: number }>(
      'SELECT status, count(*)::int AS n FROM purchase_orders GROUP BY status ORDER BY status');
    expect(rows).toEqual([{ status: 'received', n: 20 }, { status: 'submitted', n: 1 }]);
    const mismatched = await pool.query(
      `SELECT l.id FROM purchase_order_lines l
         JOIN purchase_orders o ON o.id = l.purchase_order_id
         LEFT JOIN purchase_order_receipt_lines r ON r.purchase_order_line_id = l.id
         LEFT JOIN inventory_events e ON e.id = r.inventory_event_id
        WHERE o.status = 'received'
          AND (l.quantity_received <> l.quantity_ordered OR e.quantity_delta IS DISTINCT FROM l.quantity_ordered)`);
    expect(mismatched.rows).toEqual([]);
    const audit = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM audit_events WHERE action = 'purchase_order.goods_received'`);
    expect(audit.rows[0].n).toBe(20);
    const numbers = await pool.query<{ last_number: number }>('SELECT last_number FROM purchase_order_numbers');
    expect(numbers.rows).toEqual([{ last_number: 21 }]);
  });

  it('renews tokens on every run and revokes the earlier ones', async () => {
    const auth = new AuthRepository(pool);
    const first = await seedDemo(pool, NOW);
    const second = await seedDemo(pool, NOW);
    expect(second.created).toBe(false);
    expect(second.tokens.map((t) => t.role)).toEqual(['owner', 'manager', 'buyer', 'viewer']);
    for (const t of first.tokens) expect(await auth.findUserIdByToken(t.token)).toBeNull();
    for (const t of second.tokens) expect(await auth.findUserIdByToken(t.token)).not.toBeNull();
    const stored = await pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM api_tokens WHERE token_hash = ANY($1)`,
      [second.tokens.map((t) => t.token)]);
    expect(stored.rows[0].n).toBe(0);
  });
});
