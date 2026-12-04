import { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { AuthRepository } from '../src/auth/auth.repository';
import type { Role } from '../src/auth/roles';
import { TenantGuard } from '../src/auth/tenant.guard';
import type { ExplanationConfig } from '../src/config';
import {
  ExplanationModel,
  MockExplanationModel,
  ModelUnavailableError,
  type ExplanationRequest,
  type ModelReply,
} from '../src/explanations/explanation-model';
import { ExplanationsController } from '../src/explanations/explanations.controller';
import type { NewExplanation, ReorderExplanation } from '../src/explanations/explanations.models';
import { ExplanationNotDraftError, ExplanationsRepository } from '../src/explanations/explanations.repository';
import { EXPLANATION_CLOCK, EXPLANATION_CONFIG, ExplanationsService } from '../src/explanations/explanations.service';
import { configureApp } from '../src/http/configure-app';
import type { ReorderProposal } from '../src/reorders/reorders.models';
import { ReordersRepository } from '../src/reorders/reorders.repository';

const ORG_NORTH = '0b7e1c9a-3f2d-4c1e-8a6b-000000000001';
const ORG_SOUTH = '0b7e1c9a-3f2d-4c1e-8a6b-000000000002';
const PROPOSAL = '3d4e5f60-0000-4000-8000-000000000001';
const EXPLANATION = '4e5f6071-0000-4000-8000-000000000001';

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

const proposal = (): ReorderProposal => ({
  id: PROPOSAL,
  organizationId: ORG_NORTH,
  status: 'pending',
  skuId: '1c2d3e4f-0000-4000-8000-000000000001',
  skuCode: 'BOX-S',
  skuName: 'Corrugated box, small',
  unit: 'each',
  warehouseId: '1c2d3e4f-0000-4000-8000-000000000002',
  warehouseCode: 'WH1',
  supplierId: '1c2d3e4f-0000-4000-8000-000000000003',
  supplierCode: 'ACME',
  suggestedQty: 51,
  onHand: 10,
  onOrder: 0,
  reorderPoint: 28,
  safetyStock: 2,
  orderUpTo: 61,
  evidence: { meanDailyDemand: 4, demandDays: 90, leadTimeDays: 6.4, serviceLevel: 0.95 },
  warnings: [],
  inputsDigest: 'a'.repeat(64),
  calculatedAt: '2026-11-27T10:00:00.000Z',
  createdBy: 'u-north-manager',
  decidedBy: null,
  decidedAt: null,
  decisionReason: null,
  approvedQty: null,
  purchaseOrderId: null,
  purchaseOrderNumber: null,
  supersededAt: null,
  createdAt: '2026-11-27T10:00:01.000Z',
  updatedAt: '2026-11-27T10:00:01.000Z',
});

const stored = (input: NewExplanation, actor: string): ReorderExplanation => ({
  id: EXPLANATION,
  organizationId: ORG_NORTH,
  proposalId: input.proposalId,
  status: input.status,
  model: { name: input.modelName, version: input.modelVersion },
  promptVersion: input.promptVersion,
  proposalDigest: input.proposalDigest,
  evidence: input.evidence,
  evidenceDigest: input.evidenceDigest,
  points: input.points,
  failureCodes: input.failureCodes,
  usage: { inputTokens: input.inputTokens, outputTokens: input.outputTokens },
  requestedBy: actor,
  reviewedBy: null,
  reviewedAt: null,
  reviewNote: null,
  createdAt: '2026-12-04T09:00:00.000Z',
  updatedAt: '2026-12-04T09:00:00.000Z',
});

/** Mock model whose reply a test can replace. */
class ScriptedModel extends ExplanationModel {
  readonly name = 'mock';
  readonly version = '1';
  reply: ((req: ExplanationRequest) => Promise<ModelReply>) | null = null;
  readonly calls: ExplanationRequest[] = [];
  private readonly mock = new MockExplanationModel();

  async generate(req: ExplanationRequest): Promise<ModelReply> {
    this.calls.push(req);
    return this.reply ? this.reply(req) : this.mock.generate(req);
  }
}

describe('reorder explanations API', () => {
  let app: INestApplication;
  let model: ScriptedModel;
  let config: ExplanationConfig;
  let reorders: { find: jest.Mock };
  let repo: {
    listForProposal: jest.Mock;
    find: jest.Mock;
    findReusable: jest.Mock;
    tokensUsedSince: jest.Mock;
    create: jest.Mock;
    review: jest.Mock;
  };
  let created: ReorderExplanation | null;

  beforeEach(async () => {
    created = null;
    model = new ScriptedModel();
    config = { model: 'mock', dailyTokenBudget: 50_000, maxOutputTokens: 800 };
    reorders = {
      find: jest.fn(async (org: string, id: string) => (org === ORG_NORTH && id === PROPOSAL ? proposal() : null)),
    };
    repo = {
      listForProposal: jest.fn(async (org: string) => (org === ORG_NORTH && created ? [created] : [])),
      find: jest.fn(async (org: string, p: string, id: string) =>
        org === ORG_NORTH && p === PROPOSAL && id === EXPLANATION ? created : null,
      ),
      findReusable: jest.fn(async () => null),
      tokensUsedSince: jest.fn(async () => 0),
      create: jest.fn(async (_org: string, actor: string, input: NewExplanation) => {
        created = stored(input, actor);
        return created;
      }),
      review: jest.fn(),
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [ExplanationsController],
      providers: [
        TenantGuard,
        ExplanationsService,
        { provide: AuthRepository, useValue: fakeAuthRepository() },
        { provide: ReordersRepository, useValue: reorders },
        { provide: ExplanationsRepository, useValue: repo },
        { provide: ExplanationModel, useValue: model },
        { provide: EXPLANATION_CONFIG, useFactory: () => config },
        { provide: EXPLANATION_CLOCK, useValue: () => new Date('2026-12-04T15:30:00Z') },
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
  const base = (org = ORG_NORTH, p = PROPOSAL) => `/v1/organizations/${org}/reorders/${p}/explanations`;

  it('stores a cited draft from the facts of the proposal', async () => {
    const res = await server().post(base()).set(as('u-north-manager')).expect(201);
    expect(res.body.data).toMatchObject({
      status: 'draft',
      model: { name: 'mock', version: '1' },
      promptVersion: 'reorder-explanation/v1',
      proposalDigest: 'a'.repeat(64),
      evidenceDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      failureCodes: [],
      requestedBy: 'u-north-manager',
    });
    expect(res.body.data.points[0]).toEqual({
      text: 'Ordering 51 brings the inventory position from 10 towards the order-up-to level of 61.',
      evidence: ['proposal.suggested_qty', 'stock.position', 'calc.order_up_to'],
    });
    expect(res.body.data.usage.inputTokens).toBeGreaterThan(0);
    // The model got only this proposal's facts and names.
    expect(model.calls).toHaveLength(1);
    expect(Object.keys(model.calls[0].input)).toEqual(['subject', 'evidence']);
    expect(JSON.stringify(model.calls[0].input)).not.toContain(ORG_NORTH);
    expect(repo.tokensUsedSince).toHaveBeenCalledWith(ORG_NORTH, new Date('2026-12-04T00:00:00Z'));
  });

  it('returns an existing explanation of the same facts without calling the model', async () => {
    await server().post(base()).set(as('u-north-manager')).expect(201);
    repo.findReusable.mockResolvedValueOnce(created);
    const res = await server().post(base()).set(as('u-north-manager')).expect(200);
    expect(res.headers['idempotent-replayed']).toBe('true');
    expect(res.body.data.id).toBe(EXPLANATION);
    expect(model.calls).toHaveLength(1);
    expect(repo.findReusable.mock.calls[1][1]).toMatchObject({
      proposalId: PROPOSAL,
      proposalDigest: 'a'.repeat(64),
      modelName: 'mock',
      promptVersion: 'reorder-explanation/v1',
    });
  });

  it('stores a reply that fails the checks as failed and answers 502 with the issue codes', async () => {
    model.reply = async () => ({
      text: JSON.stringify({ points: [{ text: 'Order 900 now.', evidence: ['proposal.suggested_qty'] }] }),
      inputTokens: 300,
      outputTokens: 20,
    });
    const res = await server().post(base()).set(as('u-north-manager')).expect(502);
    expect(res.body.error).toMatchObject({
      code: 'model_output_invalid',
      details: [{ field: 'points[0].text', message: 'unsupported_number' }],
    });
    expect(res.body.error.message).toContain(EXPLANATION);
    expect(JSON.stringify(res.body)).not.toContain('900');
    expect(repo.create.mock.calls[0][2]).toMatchObject({
      status: 'failed',
      points: null,
      failureCodes: ['unsupported_number'],
      inputTokens: 300,
      outputTokens: 20,
    });
  });

  it('answers 503 and stores nothing when the model is unavailable', async () => {
    model.reply = async () => {
      throw new ModelUnavailableError();
    };
    const res = await server().post(base()).set(as('u-north-manager')).expect(503);
    expect(res.body.error.code).toBe('model_unavailable');
    expect(repo.create).not.toHaveBeenCalled();
  });

  it('answers 429 once the daily token budget is spent, without calling the model', async () => {
    repo.tokensUsedSince.mockResolvedValueOnce(50_000);
    const res = await server().post(base()).set(as('u-north-manager')).expect(429);
    expect(res.body.error.code).toBe('explanation_budget_exhausted');
    expect(model.calls).toHaveLength(0);
  });

  it('only lets managers ask for explanations; any member reads them', async () => {
    await server().post(base()).set(as('u-north-viewer')).expect(403);
    await server().post(base()).set(as('u-north-buyer')).expect(403);
    await server().post(base()).set(as('u-north-manager')).expect(201);
    const list = await server().get(base()).set(as('u-north-viewer')).expect(200);
    expect(list.body.data.map((e: ReorderExplanation) => e.id)).toEqual([EXPLANATION]);
    await server().get(`${base()}/${EXPLANATION}`).set(as('u-north-viewer')).expect(200);
  });

  it('hides other organizations and unknown proposals', async () => {
    await server().post(base(ORG_SOUTH)).set(as('u-north-manager')).expect(403);
    await server().post(base(ORG_SOUTH)).set(as('u-south-manager')).expect(404);
    expect(reorders.find).toHaveBeenCalledWith(ORG_SOUTH, PROPOSAL);
    await server().post(base(ORG_NORTH, 'not-a-uuid')).set(as('u-north-manager')).expect(404);
    await server().get(`${base()}/${EXPLANATION}`).set(as('u-north-viewer')).expect(404);
    expect(model.calls).toHaveLength(0);
  });

  it('reviews drafts: accept or dismiss with an optional note, 409 once reviewed', async () => {
    repo.review.mockImplementationOnce(async () => ({ id: EXPLANATION, status: 'accepted' }));
    const res = await server()
      .post(`${base()}/${EXPLANATION}/review`)
      .set(as('u-north-manager'))
      .send({ decision: 'accept', note: '  Matches the numbers  ' })
      .expect(200);
    expect(res.body.data.status).toBe('accepted');
    expect(repo.review).toHaveBeenCalledWith(ORG_NORTH, PROPOSAL, EXPLANATION, 'u-north-manager', {
      decision: 'accept',
      note: 'Matches the numbers',
    });

    repo.review.mockRejectedValueOnce(new ExplanationNotDraftError('accepted'));
    const again = await server()
      .post(`${base()}/${EXPLANATION}/review`)
      .set(as('u-north-manager'))
      .send({ decision: 'dismiss' })
      .expect(409);
    expect(again.body.error.code).toBe('explanation_not_draft');

    repo.review.mockResolvedValueOnce(null);
    await server().post(`${base()}/${EXPLANATION}/review`).set(as('u-north-manager')).send({ decision: 'dismiss' }).expect(404);

    const bad = await server()
      .post(`${base()}/${EXPLANATION}/review`)
      .set(as('u-north-manager'))
      .send({ decision: 'apply', note: '', extra: 1 })
      .expect(422);
    expect(bad.body.error.details.map((d: { field: string }) => d.field).sort()).toEqual(['decision', 'extra', 'note']);
    await server().post(`${base()}/${EXPLANATION}/review`).set(as('u-north-viewer')).send({ decision: 'accept' }).expect(403);
  });
});
