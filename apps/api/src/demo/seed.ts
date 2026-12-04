import { createHash, randomBytes } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { hashToken } from '../auth/auth.repository';
import { buildDemoPlan, DEMO_ORG_NAME, DEMO_ORG_SLUG, DEMO_USERS, type DemoPlan } from './demo-plan';

export interface DemoSeedResult {
  organizationId: string;
  /** False when the organization already existed and only the tokens were renewed. */
  created: boolean;
  /** One fresh token per demo user. Shown once; only hashes are stored. */
  tokens: { email: string; role: string; token: string }[];
  counts: { skus: number; purchaseOrders: number; inventoryEvents: number };
}

const TOKEN_LABEL = 'demo seed';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * Creates the demo organization (users, catalog, a year of stock history and
 * delivered purchase orders, one order waiting for approval) in one
 * transaction. Running it again writes no demo data twice: it revokes the
 * earlier demo tokens and issues new ones.
 */
export async function seedDemo(pool: Pool, now: Date = new Date()): Promise<DemoSeedResult> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Two seeds started at once must not both create the organization.
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('supplypilot:demo-seed'))`);
    const existing = await client.query<{ id: string }>(
      'SELECT id FROM organizations WHERE slug = $1',
      [DEMO_ORG_SLUG],
    );
    let organizationId: string;
    const created = existing.rows.length === 0;
    if (created) {
      organizationId = await createOrganization(client, buildDemoPlan(now));
    } else {
      organizationId = existing.rows[0].id;
    }
    const tokens = await renewTokens(client, organizationId);
    const counts = await countRows(client, organizationId);
    await client.query('COMMIT');
    return { organizationId, created, tokens, counts };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function one(client: PoolClient, sql: string, params: unknown[]): Promise<string> {
  const { rows } = await client.query<{ id: string }>(sql, params);
  return rows[0].id;
}

async function createOrganization(client: PoolClient, plan: DemoPlan): Promise<string> {
  const org = await one(client, 'INSERT INTO organizations (slug, name) VALUES ($1, $2) RETURNING id',
    [DEMO_ORG_SLUG, DEMO_ORG_NAME]);

  const users = new Map<string, string>();
  for (const user of plan.users) {
    // Users are global; reuse one left over from an earlier, deleted demo organization.
    const id = await one(client,
      `INSERT INTO users (email, display_name) VALUES ($1, $2)
       ON CONFLICT (email) DO UPDATE SET display_name = EXCLUDED.display_name
       RETURNING id`, [user.email, user.displayName]);
    await client.query('INSERT INTO memberships (organization_id, user_id, role) VALUES ($1, $2, $3)',
      [org, id, user.role]);
    users.set(user.key, id);
  }
  const buyer = users.get('buyer') as string;
  const manager = users.get('manager') as string;

  const warehouses = new Map<string, string>();
  for (const w of plan.warehouses) {
    warehouses.set(w.code, await one(client,
      'INSERT INTO warehouses (organization_id, code, name) VALUES ($1, $2, $3) RETURNING id',
      [org, w.code, w.name]));
  }
  const suppliers = new Map<string, string>();
  for (const s of plan.suppliers) {
    suppliers.set(s.code, await one(client,
      `INSERT INTO suppliers (organization_id, code, name, contact_email)
       VALUES ($1, $2, $3, $4) RETURNING id`, [org, s.code, s.name, s.email]));
  }
  const skus = new Map<string, { id: string; cost: number }>();
  for (const k of plan.skus) {
    const id = await one(client,
      `INSERT INTO skus (organization_id, code, name, unit, unit_cost_cents, reorder_point,
                         preferred_supplier_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [org, k.code, k.name, k.unit, k.unitCostCents, k.reorderPoint, suppliers.get(k.supplier)]);
    skus.set(k.code, { id, cost: k.unitCostCents });
  }

  // Stock history, oldest first, so the balance trigger never sees a negative balance.
  const events = new Map<string, string>();
  for (const m of plan.movements) {
    const id = await one(client,
      `INSERT INTO inventory_events
         (organization_id, sku_id, warehouse_id, event_type, quantity_delta, reference,
          idempotency_key, request_hash, created_by, occurred_at, recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10) RETURNING id`,
      [org, skus.get(m.sku)?.id, warehouses.get(m.warehouse), m.type, m.delta, m.reference, m.key,
        sha256(m.key), buyer, m.occurredAt]);
    events.set(m.key, id);
  }

  const audit = (orderId: string, action: string, actor: string, at: Date,
    from: string | null, to: string | null, details: object = {}) =>
    client.query(
      `INSERT INTO audit_events (organization_id, entity_type, entity_id, action, actor_id,
                                 from_status, to_status, details, occurred_at)
       VALUES ($1, 'purchase_order', $2, $3, $4, $5, $6, $7::jsonb, $8)`,
      [org, orderId, action, actor, from, to, JSON.stringify(details), at]);

  for (const o of plan.orders) {
    const orderId = await one(client,
      `INSERT INTO purchase_orders (organization_id, number, supplier_id, warehouse_id, expected_on,
                                    created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
      [org, o.number, suppliers.get(o.supplier), warehouses.get(o.warehouse), o.expectedOn, buyer,
        o.createdAt]);
    const lineIds: string[] = [];
    for (const [i, line] of o.lines.entries()) {
      const sku = skus.get(line.sku) as { id: string; cost: number };
      lineIds.push(await one(client,
        `INSERT INTO purchase_order_lines (organization_id, purchase_order_id, line_number, sku_id,
                                           quantity_ordered, unit_cost_cents)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [org, orderId, i + 1, sku.id, line.quantity, sku.cost]));
    }
    await audit(orderId, 'purchase_order.created', buyer, o.createdAt, null, null);

    await client.query(
      `UPDATE purchase_orders SET status = 'submitted', submitted_by = $2, submitted_at = $3
        WHERE id = $1`, [orderId, buyer, o.submittedAt]);
    await audit(orderId, 'purchase_order.submitted', buyer, o.submittedAt, 'draft', 'submitted');
    if (o.approvedAt === null) continue;

    await client.query(
      `UPDATE purchase_orders SET status = 'approved', decided_by = $2, decided_at = $3
        WHERE id = $1`, [orderId, manager, o.approvedAt]);
    await audit(orderId, 'purchase_order.approved', manager, o.approvedAt, 'submitted', 'approved');
    if (o.receivedAt === null) continue;

    const receiptKey = `demo:receipt:${o.number}`;
    const receiptId = await one(client,
      `INSERT INTO purchase_order_receipts (organization_id, purchase_order_id, reference,
                                            idempotency_key, request_hash, received_by,
                                            received_at, recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $7) RETURNING id`,
      [org, orderId, `Delivery note ${o.number}`, receiptKey, sha256(receiptKey), buyer, o.receivedAt]);
    let units = 0;
    for (const [i, line] of o.lines.entries()) {
      await client.query(
        `INSERT INTO purchase_order_receipt_lines (organization_id, receipt_id, purchase_order_line_id,
                                                   quantity, inventory_event_id)
         VALUES ($1, $2, $3, $4, $5)`,
        [org, receiptId, lineIds[i], line.quantity, events.get(`demo:po:${o.number}:${i + 1}`)]);
      await client.query('UPDATE purchase_order_lines SET quantity_received = $2 WHERE id = $1',
        [lineIds[i], line.quantity]);
      units += line.quantity;
    }
    await client.query(`UPDATE purchase_orders SET status = 'received' WHERE id = $1`, [orderId]);
    await audit(orderId, 'purchase_order.goods_received', buyer, o.receivedAt, 'approved', 'received',
      { receiptId, unitsReceived: units, receiptLineCount: o.lines.length, totalUnitsReceived: units });
  }

  await client.query(
    'INSERT INTO purchase_order_numbers (organization_id, last_number) VALUES ($1, $2)',
    [org, plan.orders.length]);
  return org;
}

async function renewTokens(client: PoolClient, organizationId: string): Promise<DemoSeedResult['tokens']> {
  const { rows } = await client.query<{ id: string; email: string; role: string }>(
    `SELECT u.id, u.email::text, m.role FROM memberships m JOIN users u ON u.id = m.user_id
      WHERE m.organization_id = $1 AND u.email = ANY($2::citext[])
      ORDER BY array_position($2::text[], u.email::text)`,
    [organizationId, DEMO_USERS.map((u) => u.email)]);
  const tokens: DemoSeedResult['tokens'] = [];
  for (const user of rows) {
    await client.query(
      `UPDATE api_tokens SET revoked_at = now()
        WHERE user_id = $1 AND label = $2 AND revoked_at IS NULL`, [user.id, TOKEN_LABEL]);
    const token = `sp_demo_${randomBytes(24).toString('base64url')}`;
    await client.query(
      `INSERT INTO api_tokens (user_id, token_hash, label, expires_at)
       VALUES ($1, $2, $3, now() + interval '30 days')`, [user.id, hashToken(token), TOKEN_LABEL]);
    tokens.push({ email: user.email, role: user.role, token });
  }
  return tokens;
}

async function countRows(client: PoolClient, organizationId: string): Promise<DemoSeedResult['counts']> {
  const { rows } = await client.query<{ skus: number; orders: number; events: number }>(
    `SELECT (SELECT count(*) FROM skus WHERE organization_id = $1)::int AS skus,
            (SELECT count(*) FROM purchase_orders WHERE organization_id = $1)::int AS orders,
            (SELECT count(*) FROM inventory_events WHERE organization_id = $1)::int AS events`,
    [organizationId]);
  return { skus: rows[0].skus, purchaseOrders: rows[0].orders, inventoryEvents: rows[0].events };
}
