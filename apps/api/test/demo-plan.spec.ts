import { buildDemoPlan, DEMAND_DAYS, finalBalances } from '../src/demo/demo-plan';
import { refuseUnsafeTarget } from '../src/demo/seed-cli';

const TODAY = new Date('2026-12-04T17:30:00Z');

describe('demo plan', () => {
  const plan = buildDemoPlan(TODAY);

  it('is deterministic for the same day', () => {
    expect(JSON.stringify(buildDemoPlan(new Date('2026-12-04T01:00:00Z')))).toBe(JSON.stringify(plan));
  });

  it('ends at the planned stock and never goes negative on the way', () => {
    const balances = finalBalances(plan);
    for (const sku of plan.skus) {
      for (const [warehouse, end] of Object.entries(sku.endStock)) {
        expect(balances.get(`${sku.code}/${warehouse}`)).toBe(end);
      }
    }
  });

  it('leaves at least one SKU below its reorder point, so a reorder check has work', () => {
    const balances = finalBalances(plan);
    const below = plan.skus.filter((s) =>
      Object.keys(s.endStock).some((w) => (balances.get(`${s.code}/${w}`) ?? 0) < s.reorderPoint));
    expect(below.map((s) => s.code)).toEqual(expect.arrayContaining(['KETTLE-15', 'TEA-EG']));
  });

  it('receives every delivered order before the demand window and in the past', () => {
    const windowStart = Date.UTC(2026, 11, 4) - DEMAND_DAYS * 86_400_000;
    const delivered = plan.orders.filter((o) => o.receivedAt !== null);
    expect(delivered).toHaveLength(20);
    for (const o of delivered) {
      expect(o.approvedAt!.getTime()).toBeLessThan(o.receivedAt!.getTime());
      expect(o.submittedAt.getTime()).toBeLessThan(o.approvedAt!.getTime());
      expect(o.receivedAt!.getTime()).toBeLessThan(windowStart);
    }
  });

  it('keeps exactly one order waiting for approval, with numbers in sequence', () => {
    const waiting = plan.orders.filter((o) => o.approvedAt === null);
    expect(waiting).toHaveLength(1);
    expect(waiting[0].lines).toHaveLength(2);
    expect(plan.orders.map((o) => o.number)).toEqual(
      plan.orders.map((_, i) => `PO-${String(i + 1).padStart(6, '0')}`));
  });

  it('uses unique idempotency keys that the API would accept', () => {
    const keys = plan.movements.map((m) => m.key);
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) expect(key).toMatch(/^[A-Za-z0-9._:-]{8,100}$/);
  });

  it('only uses example.com addresses', () => {
    for (const u of plan.users) expect(u.email).toMatch(/@example\.com$/);
    for (const s of plan.suppliers) expect(s.email).toMatch(/\.example\.com$/);
  });
});

describe('demo seed target check', () => {
  it('accepts local databases', () => {
    for (const host of ['localhost', '127.0.0.1', '[::1]']) {
      expect(() => refuseUnsafeTarget(`postgres://u:p@${host}:5432/db`, {}, [])).not.toThrow();
    }
  });

  it('refuses remote databases unless asked, and production always', () => {
    const remote = 'postgres://u:p@db.internal:5432/db';
    expect(() => refuseUnsafeTarget(remote, {}, [])).toThrow(/--allow-remote/);
    expect(() => refuseUnsafeTarget(remote, {}, ['--allow-remote'])).not.toThrow();
    expect(() => refuseUnsafeTarget('postgres://u:p@localhost/db', { NODE_ENV: 'production' }, []))
      .toThrow(/production/);
    expect(() => refuseUnsafeTarget('not a url', {}, [])).toThrow(/valid URL/);
  });
});
