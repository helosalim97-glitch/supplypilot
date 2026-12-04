/**
 * The demo organization, as plain data. Everything is invented; emails use
 * example.com. Dates are relative to the day the seed runs (`today`, UTC
 * midnight), so lead-time and demand windows always contain the history.
 *
 * The plan is pure and deterministic: the same `today` gives the same rows.
 */
import { Role } from '../auth/roles';

export const DEMO_ORG_SLUG = 'harbor-pine-demo';
export const DEMO_ORG_NAME = 'Harbor & Pine Goods (demo)';

/** Daily issues cover this many days before `today` (the API's default demand window is 90). */
export const DEMAND_DAYS = 84;

const DAY_MS = 86_400_000;

export interface DemoUser {
  key: string;
  email: string;
  displayName: string;
  role: Role;
}

export interface DemoSku {
  code: string;
  name: string;
  unit: string;
  unitCostCents: number;
  reorderPoint: number;
  supplier: string;
  /** Mean units issued per day, per warehouse code. */
  demand: Record<string, number>;
  /** Stock wanted at the end of the history, per warehouse code. */
  endStock: Record<string, number>;
}

export interface PlannedMovement {
  sku: string;
  warehouse: string;
  type: 'receipt' | 'issue';
  /** Signed: receipts positive, issues negative. */
  delta: number;
  occurredAt: Date;
  reference: string;
  key: string;
}

export interface PlannedOrder {
  number: string;
  supplier: string;
  warehouse: string;
  lines: { sku: string; quantity: number }[];
  createdAt: Date;
  submittedAt: Date;
  /** Null for the order left waiting for approval. */
  approvedAt: Date | null;
  receivedAt: Date | null;
  expectedOn: string;
}

export interface DemoPlan {
  users: DemoUser[];
  warehouses: { code: string; name: string }[];
  suppliers: { code: string; name: string; email: string }[];
  skus: DemoSku[];
  orders: PlannedOrder[];
  movements: PlannedMovement[];
}

export const DEMO_USERS: DemoUser[] = [
  { key: 'owner', email: 'olivia.owner@example.com', displayName: 'Olivia (owner)', role: 'owner' },
  { key: 'manager', email: 'marco.manager@example.com', displayName: 'Marco (manager)', role: 'manager' },
  { key: 'buyer', email: 'bea.buyer@example.com', displayName: 'Bea (buyer)', role: 'buyer' },
  { key: 'viewer', email: 'victor.viewer@example.com', displayName: 'Victor (viewer)', role: 'viewer' },
];

const WAREHOUSES = [
  { code: 'MAIN', name: 'Main warehouse' },
  { code: 'NORTH', name: 'North depot' },
];

/**
 * Lead times in days, oldest delivery first, and the lead time each supplier
 * promises (used for the expected date). ERRATIC is deliberately unreliable.
 */
const SUPPLIERS = [
  { code: 'STEADY', name: 'Steady Parts Co.', email: 'orders@steady.example.com', promisedDays: 7,
    leadDays: [7, 7, 8, 7, 6, 7, 8, 7] },
  { code: 'SLOWBOAT', name: 'Slowboat Imports', email: 'sales@slowboat.example.com', promisedDays: 14,
    leadDays: [14, 15, 13, 14, 16, 14] },
  { code: 'ERRATIC', name: 'Erratic Supply Ltd.', email: 'hello@erratic.example.com', promisedDays: 10,
    leadDays: [5, 18, 9, 26, 7, 15] },
];

const SKUS: DemoSku[] = [
  { code: 'MUG-12', name: 'Ceramic mug 12 oz', unit: 'each', unitCostCents: 450, reorderPoint: 80,
    supplier: 'STEADY', demand: { MAIN: 6, NORTH: 3 }, endStock: { MAIN: 140, NORTH: 22 } },
  { code: 'FILTER-100', name: 'Paper coffee filters, pack of 100', unit: 'pack', unitCostCents: 180,
    reorderPoint: 120, supplier: 'STEADY', demand: { MAIN: 9, NORTH: 5 },
    endStock: { MAIN: 260, NORTH: 90 } },
  { code: 'TEA-EG', name: 'Earl grey tea 100 g', unit: 'each', unitCostCents: 620, reorderPoint: 60,
    supplier: 'SLOWBOAT', demand: { MAIN: 4, NORTH: 2 }, endStock: { MAIN: 35, NORTH: 48 } },
  { code: 'CANDLE-S', name: 'Soy candle, small', unit: 'each', unitCostCents: 750, reorderPoint: 40,
    supplier: 'SLOWBOAT', demand: { NORTH: 3 }, endStock: { NORTH: 70 } },
  { code: 'KETTLE-15', name: 'Stovetop kettle 1.5 l', unit: 'each', unitCostCents: 2400,
    reorderPoint: 15, supplier: 'ERRATIC', demand: { MAIN: 1 }, endStock: { MAIN: 6 } },
  { code: 'TOWEL-LIN', name: 'Linen tea towel', unit: 'each', unitCostCents: 520, reorderPoint: 30,
    supplier: 'ERRATIC', demand: { MAIN: 2 }, endStock: { MAIN: 55 } },
];

/** Small deterministic wobble (−2…+2) so demand isn't a flat line. */
function wobble(seed: string, day: number): number {
  let h = 2166136261;
  for (const ch of `${seed}:${day}`) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return (h % 5) - 2;
}

function addDays(base: Date, days: number, hourUtc = 0): Date {
  return new Date(base.getTime() + days * DAY_MS + hourUtc * 3_600_000);
}

function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** UTC midnight of the given instant. */
export function utcDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

export function buildDemoPlan(today: Date): DemoPlan {
  const day0 = utcDay(today);
  const orders: PlannedOrder[] = [];
  const movements: PlannedMovement[] = [];
  let number = 0;
  const nextNumber = () => `PO-${String(++number).padStart(6, '0')}`;

  // Delivered history: one order every 24 days per supplier, each to MAIN, all received
  // before the demand window starts, alternating between the supplier's SKUs. Together the
  // orders for a SKU bring in about 80% of what the demand window issues.
  for (const [s, supplier] of SUPPLIERS.entries()) {
    const own = SKUS.filter((k) => k.supplier === supplier.code && k.demand.MAIN !== undefined);
    supplier.leadDays.forEach((lead, i) => {
      const approvedAt = addDays(day0, -300 + s * 3 + i * 24, 9);
      const receivedAt = addDays(approvedAt, lead);
      const sku = own[i % own.length];
      const ordersForSku = supplier.leadDays.filter((_, j) => j % own.length === i % own.length).length;
      const quantity = Math.max(1, Math.round((sku.demand.MAIN * DEMAND_DAYS * 0.8) / ordersForSku));
      const order: PlannedOrder = {
        number: nextNumber(),
        supplier: supplier.code,
        warehouse: 'MAIN',
        lines: [{ sku: sku.code, quantity }],
        createdAt: addDays(approvedAt, 0, -3),
        submittedAt: addDays(approvedAt, 0, -2),
        approvedAt,
        receivedAt,
        expectedOn: isoDate(addDays(utcDay(approvedAt), supplier.promisedDays)),
      };
      orders.push(order);
      movements.push({
        sku: sku.code, warehouse: 'MAIN', type: 'receipt', delta: quantity, occurredAt: receivedAt,
        reference: order.number, key: `demo:po:${order.number}:1`,
      });
    });
  }

  // Daily issues in the demand window.
  const issued = new Map<string, number>();
  for (const sku of SKUS) {
    for (const [warehouse, mean] of Object.entries(sku.demand)) {
      let total = 0;
      for (let d = DEMAND_DAYS; d >= 1; d--) {
        const units = Math.max(0, mean + (mean >= 3 ? wobble(`${sku.code}/${warehouse}`, d) : 0));
        if (units === 0) continue;
        total += units;
        movements.push({
          sku: sku.code, warehouse, type: 'issue', delta: -units, occurredAt: addDays(day0, -d, 15),
          reference: 'Sales', key: `demo:issue:${sku.code}:${warehouse}:${d}`,
        });
      }
      issued.set(`${sku.code}/${warehouse}`, total);
    }
  }

  // Opening stock, a year back, sized so the history ends at `endStock`.
  for (const sku of SKUS) {
    for (const [warehouse, end] of Object.entries(sku.endStock)) {
      const received = movements
        .filter((m) => m.type === 'receipt' && m.sku === sku.code && m.warehouse === warehouse)
        .reduce((sum, m) => sum + m.delta, 0);
      const opening = end + (issued.get(`${sku.code}/${warehouse}`) ?? 0) - received;
      if (opening < 0) throw new Error(`demo plan: no opening stock left for ${sku.code}/${warehouse}`);
      if (opening === 0) continue;
      movements.push({
        sku: sku.code, warehouse, type: 'receipt', delta: opening, occurredAt: addDays(day0, -365, 8),
        reference: 'Opening count', key: `demo:opening:${sku.code}:${warehouse}`,
      });
    }
  }

  // One order waiting for a manager: two lines for the North depot.
  const submittedAt = addDays(day0, -1, 10);
  orders.push({
    number: nextNumber(),
    supplier: 'STEADY',
    warehouse: 'NORTH',
    lines: [{ sku: 'MUG-12', quantity: 60 }, { sku: 'FILTER-100', quantity: 120 }],
    createdAt: addDays(submittedAt, 0, -1),
    submittedAt,
    approvedAt: null,
    receivedAt: null,
    expectedOn: isoDate(addDays(day0, 7)),
  });

  movements.sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.key.localeCompare(b.key));

  return {
    users: DEMO_USERS,
    warehouses: WAREHOUSES,
    suppliers: SUPPLIERS.map(({ code, name, email }) => ({ code, name, email })),
    skus: SKUS,
    orders,
    movements,
  };
}

/** Running balance per SKU and warehouse after each movement; throws on a negative balance. */
export function finalBalances(plan: DemoPlan): Map<string, number> {
  const balances = new Map<string, number>();
  for (const m of plan.movements) {
    const key = `${m.sku}/${m.warehouse}`;
    const next = (balances.get(key) ?? 0) + m.delta;
    if (next < 0) throw new Error(`demo plan: ${key} goes negative at ${m.occurredAt.toISOString()}`);
    balances.set(key, next);
  }
  return balances;
}
