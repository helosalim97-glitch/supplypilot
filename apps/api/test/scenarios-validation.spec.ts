import { HttpScenarioSimulator } from '../src/scenarios/scenario-worker.client';
import { WorkerUnavailableError } from '../src/reorders/reorder-worker.client';
import { ValidationError } from '../src/http/api-error';
import {
  InvalidSimulationError,
  parseCreateScenario,
  parseNewVersion,
  parsePage,
  parseRunScenario,
  parseWorkerSimulation,
} from '../src/scenarios/scenarios.validation';

const ORG = '0b7e1c9a-3f2d-4c1e-8a6b-000000000001';
const SKU_A = '1c2d3e4f-0000-4000-8000-00000000000a';
const SKU_B = '1c2d3e4f-0000-4000-8000-00000000000b';
const WH = '1c2d3e4f-0000-4000-8000-000000000002';

function fields(fn: () => unknown): string[] {
  try {
    fn();
  } catch (error) {
    if (error instanceof ValidationError) return (error.details ?? []).map((d) => d.field);
    throw error;
  }
  throw new Error('expected a validation error');
}

describe('scenario request validation', () => {
  it('parses a new scenario and sorts per-SKU multipliers', () => {
    const input = parseCreateScenario({
      name: '  Holiday spike ',
      adjustments: {
        demandMultiplier: 1.5,
        skuDemandMultipliers: [
          { skuId: SKU_B, multiplier: 3 },
          { skuId: SKU_A.toUpperCase(), multiplier: 0 },
        ],
      },
      settings: { demandWindowDays: 30 },
    });
    expect(input).toEqual({
      name: 'Holiday spike',
      description: null,
      adjustments: {
        demandMultiplier: 1.5,
        skuDemandMultipliers: [
          { skuId: SKU_A, multiplier: 0 },
          { skuId: SKU_B, multiplier: 3 },
        ],
        leadTimeShiftDays: 0,
      },
      settings: { demandWindowDays: 30 },
      note: null,
    });
  });

  it('needs a name and an adjustment that changes something', () => {
    expect(fields(() => parseCreateScenario({ adjustments: { demandMultiplier: 1 } }))).toEqual(['name', 'adjustments']);
    expect(fields(() => parseCreateScenario({ name: 'x' }))).toEqual(['adjustments']);
    expect(fields(() => parseCreateScenario('x'))).toEqual(['body']);
  });

  it.each([
    [{ demandMultiplier: 10.5 }, 'adjustments.demandMultiplier'],
    [{ demandMultiplier: -1 }, 'adjustments.demandMultiplier'],
    [{ leadTimeShiftDays: 121 }, 'adjustments.leadTimeShiftDays'],
    [{ leadTimeShiftDays: '2' }, 'adjustments.leadTimeShiftDays'],
    [{ growth: 2 }, 'adjustments.growth'],
    [{ skuDemandMultipliers: {} }, 'adjustments.skuDemandMultipliers'],
    [{ skuDemandMultipliers: [{ skuId: 'nope', multiplier: 2 }] }, 'adjustments.skuDemandMultipliers[0].skuId'],
    [{ skuDemandMultipliers: [{ skuId: SKU_A, multiplier: 11 }] }, 'adjustments.skuDemandMultipliers[0].multiplier'],
    [
      { skuDemandMultipliers: [{ skuId: SKU_A, multiplier: 2 }, { skuId: SKU_A, multiplier: 3 }] },
      'adjustments.skuDemandMultipliers[1].skuId',
    ],
  ])('rejects adjustments %j', (adjustments, field) => {
    expect(fields(() => parseCreateScenario({ name: 'x', adjustments }))).toEqual([field]);
  });

  it('checks run settings with the reorder-run bounds, prefixed', () => {
    const body = { name: 'x', adjustments: { demandMultiplier: 2 }, settings: { serviceLevel: 2, foo: 1 } };
    expect(fields(() => parseCreateScenario(body)).sort()).toEqual(['settings.foo', 'settings.serviceLevel']);
    expect(fields(() => parseCreateScenario({ ...body, settings: [] }))).toEqual(['settings']);
  });

  it('needs the base version for a new version', () => {
    expect(parseNewVersion({ baseVersion: 2, adjustments: { leadTimeShiftDays: -3 } })).toMatchObject({
      baseVersion: 2,
      adjustments: { leadTimeShiftDays: -3 },
      settings: {},
    });
    expect(fields(() => parseNewVersion({ adjustments: { leadTimeShiftDays: 3 } }))).toEqual(['baseVersion']);
    expect(fields(() => parseNewVersion({ baseVersion: 1.5, adjustments: { leadTimeShiftDays: 3 } }))).toEqual(['baseVersion']);
  });

  it('parses run requests', () => {
    expect(parseRunScenario(undefined)).toEqual({ version: null, asOf: null });
    expect(parseRunScenario({ version: 3, asOf: '2026-11-30T18:00:00Z' })).toEqual({ version: 3, asOf: '2026-11-30T18:00:00Z' });
    expect(fields(() => parseRunScenario({ version: 0, asOf: '2026-11-30T18:00:00' }))).toEqual(['version', 'asOf']);
  });

  it('parses paging', () => {
    expect(parsePage({})).toEqual({ limit: 50, offset: 0 });
    expect(parsePage({ limit: '5', offset: '10' })).toEqual({ limit: 5, offset: 10 });
    expect(fields(() => parsePage({ limit: '0', sort: 'x' }))).toEqual(['sort', 'limit']);
  });
});

const simulation = () => ({
  organizationId: ORG,
  asOf: '2026-11-30T18:00:00Z',
  parameters: { demandWindowDays: 90 },
  adjustments: { demandMultiplier: 2, skuDemandMultipliers: [], leadTimeShiftDays: 0 },
  summary: {
    pairs: 1,
    skipped: 0,
    baselineReorders: 0,
    scenarioReorders: 1,
    newlyReorder: 1,
    noLongerReorder: 0,
    baselineOrderUnits: 0,
    scenarioOrderUnits: 40,
    baselineStockoutRisks: 0,
    scenarioStockoutRisks: 0,
  },
  pairs: [{ skuId: SKU_A, warehouseId: WH, change: 'newly_reorder' }],
  skipped: [],
  resultDigest: 'c'.repeat(64),
});

describe('worker simulation answers', () => {
  it('accepts a well-formed answer', () => {
    const parsed = parseWorkerSimulation(simulation(), ORG);
    expect(parsed).toMatchObject({ asOf: '2026-11-30T18:00:00Z', resultDigest: 'c'.repeat(64) });
    expect(parsed.summary.scenarioOrderUnits).toBe(40);
    expect(parsed.pairs).toHaveLength(1);
  });

  it.each([
    ['another tenant', { organizationId: 'x' }],
    ['a bad digest', { resultDigest: 'abc' }],
    ['a negative count', { summary: { ...simulation().summary, scenarioOrderUnits: -1 } }],
    ['counts that do not match', { summary: { ...simulation().summary, pairs: 2 } }],
    ['a pair without UUIDs', { pairs: [{ skuId: 'x', warehouseId: WH }] }],
    ['a missing list', { skipped: undefined }],
  ])('refuses %s', (_label, patch) => {
    expect(() => parseWorkerSimulation({ ...simulation(), ...patch }, ORG)).toThrow(InvalidSimulationError);
  });
});

describe('HttpScenarioSimulator', () => {
  const config = { url: 'http://worker.test:8001', serviceToken: 's'.repeat(40), timeoutMs: 1000 };
  const json = (status: number, payload: unknown) =>
    new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
  const request = {
    adjustments: { demandMultiplier: 2, skuDemandMultipliers: [], leadTimeShiftDays: 0 },
    settings: { demandWindowDays: 30 },
    asOf: '2026-11-30T18:00:00Z',
  };

  it('posts settings, asOf and adjustments with the service token', async () => {
    const fetchFn = jest.fn(async () => json(200, simulation()));
    const simulator = new HttpScenarioSimulator(config, fetchFn as unknown as typeof fetch);
    await expect(simulator.simulate(ORG, request)).resolves.toMatchObject({ resultDigest: 'c'.repeat(64) });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`http://worker.test:8001/v1/organizations/${ORG}/scenario-simulations`);
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${'s'.repeat(40)}`);
    expect(JSON.parse(init.body as string)).toEqual({
      demandWindowDays: 30,
      asOf: '2026-11-30T18:00:00Z',
      adjustments: request.adjustments,
    });
  });

  it.each([
    ['not configured', { ...config, serviceToken: null }, async () => json(200, simulation())],
    ['unreachable', config, async () => Promise.reject(new TypeError('fetch failed'))],
    ['an error status', config, async () => json(422, { error: { code: 'validation_failed' } })],
    ['a malformed answer', config, async () => json(200, { ...simulation(), summary: null })],
  ])('reports the worker as unavailable when %s', async (_label, cfg, impl) => {
    const simulator = new HttpScenarioSimulator(cfg as typeof config, jest.fn(impl) as unknown as typeof fetch);
    await expect(simulator.simulate(ORG, request)).rejects.toBeInstanceOf(WorkerUnavailableError);
  });
});
