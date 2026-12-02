import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AuthRepository } from '../src/auth/auth.repository';
import type { Role } from '../src/auth/roles';
import { TenantGuard } from '../src/auth/tenant.guard';
import { configureApp } from '../src/http/configure-app';
import { WorkerUnavailableError } from '../src/reorders/reorder-worker.client';
import { ScenarioSimulator } from '../src/scenarios/scenario-worker.client';
import { ScenariosController } from '../src/scenarios/scenarios.controller';
import type { DemandScenarioDetail, ScenarioRun, WorkerSimulation } from '../src/scenarios/scenarios.models';
import {
  ScenarioNameTakenError,
  ScenariosRepository,
  StaleScenarioVersionError,
} from '../src/scenarios/scenarios.repository';

const ORG_NORTH = '0b7e1c9a-3f2d-4c1e-8a6b-000000000001';
const ORG_SOUTH = '0b7e1c9a-3f2d-4c1e-8a6b-000000000002';
const SCENARIO = '4e5f6071-0000-4000-8000-000000000001';
const RUN = '4e5f6071-0000-4000-8000-0000000000aa';

const USERS: Record<string, { token: string; organizationId: string; role: Role }> = {
  'u-north-viewer': { token: 'north-viewer-token-0123456789', organizationId: ORG_NORTH, role: 'viewer' },
  'u-north-buyer': { token: 'north-buyer-token-0123456789', organizationId: ORG_NORTH, role: 'buyer' },
  'u-north-manager': { token: 'north-manager-token-01234567', organizationId: ORG_NORTH, role: 'manager' },
  'u-south-manager': { token: 'south-manager-token-01234567', organizationId: ORG_SOUTH, role: 'manager' },
};

function fakeAuthRepository() {
  const entries = Object.entries(USERS);
  return {
    findUserIdByToken: jest.fn(async (token: string) => entries.find(([, u]) => u.token === token)?.[0] ?? null),
    findRole: jest.fn(async (userId: string, organizationId: string) => {
      const user = USERS[userId];
      return user && user.organizationId === organizationId ? user.role : null;
    }),
    listMemberships: jest.fn(async () => []),
  };
}

const ADJUSTMENTS = { demandMultiplier: 2, skuDemandMultipliers: [], leadTimeShiftDays: 0 };

const scenario = (): DemandScenarioDetail => ({
  id: SCENARIO,
  organizationId: ORG_NORTH,
  name: 'Holiday spike',
  description: null,
  latestVersion: 2,
  createdBy: 'u-north-manager',
  createdAt: '2026-11-30T10:00:00.000Z',
  updatedAt: '2026-11-30T11:00:00.000Z',
  versions: [
    { version: 2, adjustments: { ...ADJUSTMENTS, demandMultiplier: 3 }, settings: { demandWindowDays: 30 }, note: null, createdBy: 'u-north-manager', createdAt: '2026-11-30T11:00:00.000Z' },
    { version: 1, adjustments: ADJUSTMENTS, settings: {}, note: null, createdBy: 'u-north-manager', createdAt: '2026-11-30T10:00:00.000Z' },
  ],
});

const SUMMARY = {
  pairs: 0,
  skipped: 0,
  baselineReorders: 0,
  scenarioReorders: 0,
  newlyReorder: 0,
  noLongerReorder: 0,
  baselineOrderUnits: 0,
  scenarioOrderUnits: 0,
  baselineStockoutRisks: 0,
  scenarioStockoutRisks: 0,
};

const SIMULATION: WorkerSimulation = {
  asOf: '2026-11-30T18:00:00Z',
  parameters: { demandWindowDays: 30 },
  summary: SUMMARY,
  pairs: [],
  skipped: [],
  resultDigest: 'd'.repeat(64),
};

const run = (version = 2): ScenarioRun => ({
  id: RUN,
  organizationId: ORG_NORTH,
  scenarioId: SCENARIO,
  version,
  asOf: '2026-11-30T18:00:00.000Z',
  resultDigest: 'd'.repeat(64),
  summary: SUMMARY,
  runBy: 'u-north-manager',
  createdAt: '2026-11-30T18:00:01.000Z',
  parameters: {},
  adjustments: ADJUSTMENTS,
  pairs: [],
  skipped: [],
});

describe('demand scenarios API', () => {
  let app: INestApplication;
  let repo: Record<string, jest.Mock>;
  let simulator: { simulate: jest.Mock };

  const mine = (org: string, id: string) => org === ORG_NORTH && id === SCENARIO;

  beforeEach(async () => {
    repo = {
      list: jest.fn(async (org: string) => ({ scenarios: org === ORG_NORTH ? [scenario()] : [], hasMore: false })),
      find: jest.fn(async (org: string, id: string) => (mine(org, id) ? scenario() : null)),
      create: jest.fn(async () => ({ ...scenario(), latestVersion: 1, versions: [scenario().versions[1]] })),
      addVersion: jest.fn(async (org: string, id: string) => (mine(org, id) ? scenario() : null)),
      saveRun: jest.fn(async (_org: string, _id: string, version: number) => ({ run: run(version), replayed: false })),
      listRuns: jest.fn(async () => ({ runs: [run()], hasMore: false })),
      findRun: jest.fn(async (org: string, id: string, runId: string) => (mine(org, id) && runId === RUN ? run() : null)),
    };
    simulator = { simulate: jest.fn(async () => SIMULATION) };
    const moduleRef = await Test.createTestingModule({
      controllers: [ScenariosController],
      providers: [
        TenantGuard,
        { provide: AuthRepository, useValue: fakeAuthRepository() },
        { provide: ScenariosRepository, useValue: repo },
        { provide: ScenarioSimulator, useValue: simulator },
      ],
    }).compile();
    app = configureApp(moduleRef.createNestApplication());
    await app.init();
  });

  afterEach(async () => {
    await app.close();
  });

  const server = () => request(app.getHttpServer());
  const as = (userId: string) => ({ Authorization: `Bearer ${USERS[userId].token}` });
  const base = (org = ORG_NORTH) => `/v1/organizations/${org}/scenarios`;

  it('lets any member read scenarios and snapshots', async () => {
    let res = await server().get(`${base()}?limit=10`).set(as('u-north-viewer')).expect(200);
    expect(res.body.page).toEqual({ limit: 10, offset: 0, hasMore: false });
    res = await server().get(`${base()}/${SCENARIO}`).set(as('u-north-viewer')).expect(200);
    expect(res.body.data.versions.map((v: { version: number }) => v.version)).toEqual([2, 1]);
    await server().get(`${base()}/${SCENARIO}/runs`).set(as('u-north-viewer')).expect(200);
    await server().get(`${base()}/${SCENARIO}/runs/${RUN}`).set(as('u-north-viewer')).expect(200);
  });

  it('keeps tenants apart', async () => {
    await server().get(base()).set(as('u-south-manager')).expect(403);
    await server().get(`${base(ORG_SOUTH)}/${SCENARIO}`).set(as('u-south-manager')).expect(404);
    await server().post(`${base(ORG_SOUTH)}/${SCENARIO}/runs`).set(as('u-south-manager')).send({}).expect(404);
    await server().get(`${base(ORG_SOUTH)}/${SCENARIO}/runs/${RUN}`).set(as('u-south-manager')).expect(404);
    await server().get(`${base()}/not-a-uuid`).set(as('u-north-viewer')).expect(404);
    await server().get(base()).expect(401);
    expect(simulator.simulate).not.toHaveBeenCalled();
  });

  it('lets only managers create, version and run scenarios', async () => {
    const body = { name: 'Holiday spike', adjustments: { demandMultiplier: 2 } };
    await server().post(base()).set(as('u-north-buyer')).send(body).expect(403);
    await server().post(`${base()}/${SCENARIO}/versions`).set(as('u-north-viewer')).send({ baseVersion: 2, adjustments: { demandMultiplier: 4 } }).expect(403);
    await server().post(`${base()}/${SCENARIO}/runs`).set(as('u-north-buyer')).send({}).expect(403);
    expect(repo.create).not.toHaveBeenCalled();

    const res = await server().post(base()).set(as('u-north-manager')).send(body).expect(201);
    expect(res.body.data.latestVersion).toBe(1);
    expect(repo.create).toHaveBeenCalledWith(ORG_NORTH, 'u-north-manager', {
      name: 'Holiday spike',
      description: null,
      adjustments: ADJUSTMENTS,
      settings: {},
      note: null,
    });
  });

  it('maps a duplicate name and a stale base version to 409', async () => {
    repo.create.mockRejectedValueOnce(new ScenarioNameTakenError());
    let res = await server().post(base()).set(as('u-north-manager')).send({ name: 'x', adjustments: { demandMultiplier: 2 } }).expect(409);
    expect(res.body.error.code).toBe('scenario_name_taken');

    repo.addVersion.mockRejectedValueOnce(new StaleScenarioVersionError(3));
    res = await server()
      .post(`${base()}/${SCENARIO}/versions`)
      .set(as('u-north-manager'))
      .send({ baseVersion: 2, adjustments: { demandMultiplier: 4 } })
      .expect(409);
    expect(res.body.error).toMatchObject({ code: 'stale_version', message: expect.stringContaining('3') });

    await server()
      .post(`${base()}/4e5f6071-0000-4000-8000-000000000099/versions`)
      .set(as('u-north-manager'))
      .send({ baseVersion: 1, adjustments: { demandMultiplier: 4 } })
      .expect(404);
  });

  it('validates before touching the repository', async () => {
    const res = await server().post(base()).set(as('u-north-manager')).send({ name: '', adjustments: {} }).expect(422);
    expect(res.body.error.details.map((d: { field: string }) => d.field)).toEqual(['name', 'adjustments']);
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('runs the latest version by default and stores a snapshot', async () => {
    const res = await server().post(`${base()}/${SCENARIO}/runs`).set(as('u-north-manager')).send({}).expect(201);
    expect(res.headers['idempotent-replayed']).toBeUndefined();
    expect(res.body.data.version).toBe(2);
    expect(simulator.simulate).toHaveBeenCalledWith(ORG_NORTH, {
      adjustments: { ...ADJUSTMENTS, demandMultiplier: 3 },
      settings: { demandWindowDays: 30 },
      asOf: null,
    });
    expect(repo.saveRun).toHaveBeenCalledWith(ORG_NORTH, SCENARIO, 2, 'u-north-manager', SIMULATION);
  });

  it('runs an older version as of a given time and reports replays', async () => {
    repo.saveRun.mockResolvedValueOnce({ run: run(1), replayed: true });
    const res = await server()
      .post(`${base()}/${SCENARIO}/runs`)
      .set(as('u-north-manager'))
      .send({ version: 1, asOf: '2026-11-30T18:00:00Z' })
      .expect(200);
    expect(res.headers['idempotent-replayed']).toBe('true');
    expect(simulator.simulate).toHaveBeenCalledWith(ORG_NORTH, { adjustments: ADJUSTMENTS, settings: {}, asOf: '2026-11-30T18:00:00Z' });

    await server().post(`${base()}/${SCENARIO}/runs`).set(as('u-north-manager')).send({ version: 9 }).expect(404);
  });

  it('answers 503 and stores nothing when the worker is unavailable', async () => {
    simulator.simulate.mockRejectedValueOnce(new WorkerUnavailableError('The forecasting worker could not be reached'));
    const res = await server().post(`${base()}/${SCENARIO}/runs`).set(as('u-north-manager')).send({}).expect(503);
    expect(res.body.error.code).toBe('worker_unavailable');
    expect(repo.saveRun).not.toHaveBeenCalled();
  });
});
