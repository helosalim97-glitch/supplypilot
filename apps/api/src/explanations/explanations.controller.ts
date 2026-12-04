import { Body, Controller, Get, HttpCode, HttpStatus, Param, Post, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { Auth, type AuthContext } from '../auth/auth.context';
import { RequireRole } from '../auth/require-role.decorator';
import { TenantGuard } from '../auth/tenant.guard';
import { isUuid } from '../catalog/catalog.validation';
import { ApiError, ValidationError, type FieldError } from '../http/api-error';
import { ModelUnavailableError } from './explanation-model';
import {
  EXPLANATION_REVIEW_DECISIONS,
  type ExplanationReviewDecision,
  type ReorderExplanation,
  type ReviewInput,
} from './explanations.models';
import { ExplanationNotDraftError, ExplanationsRepository } from './explanations.repository';
import {
  ExplanationBudgetExhaustedError,
  ExplanationRejectedError,
  ExplanationsService,
} from './explanations.service';

const MAX_NOTE_LENGTH = 500;

function notFound(what = 'Reorder proposal'): ApiError {
  return new ApiError(HttpStatus.NOT_FOUND, 'not_found', `${what} not found`);
}

/** Body of `POST …/explanations/:explanationId/review`: `{ decision, note? }`. */
export function parseReview(body: unknown): ReviewInput {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ValidationError([{ field: 'body', message: 'must be a JSON object' }]);
  }
  const input = body as Record<string, unknown>;
  const errors: FieldError[] = [];
  for (const key of Object.keys(input)) {
    if (key !== 'decision' && key !== 'note') errors.push({ field: key, message: 'is not an allowed field' });
  }
  const decision = input.decision;
  if (!(EXPLANATION_REVIEW_DECISIONS as readonly unknown[]).includes(decision)) {
    errors.push({ field: 'decision', message: `must be one of ${EXPLANATION_REVIEW_DECISIONS.join(', ')}` });
  }
  let note: string | null = null;
  if (input.note !== undefined && input.note !== null) {
    if (typeof input.note !== 'string' || input.note.trim().length === 0 || input.note.trim().length > MAX_NOTE_LENGTH) {
      errors.push({ field: 'note', message: `must be text of 1 to ${MAX_NOTE_LENGTH} characters` });
    } else {
      note = input.note.trim();
    }
  }
  if (errors.length > 0) throw new ValidationError(errors);
  return { decision: decision as ExplanationReviewDecision, note };
}

/**
 * AI explanations of one reorder proposal. Any member reads them; managers
 * ask for one (it spends the organization's token budget) and review drafts.
 * An explanation is advice only: accepting or dismissing it never changes
 * the proposal.
 */
@Controller('v1/organizations/:orgId/reorders/:proposalId/explanations')
@UseGuards(TenantGuard)
export class ExplanationsController {
  constructor(
    private readonly service: ExplanationsService,
    private readonly explanations: ExplanationsRepository,
  ) {}

  /** Newest first, at most 50. */
  @Get()
  @RequireRole('viewer')
  async list(
    @Auth() auth: AuthContext,
    @Param('proposalId') proposalId: string,
  ): Promise<{ data: ReorderExplanation[] }> {
    if (!isUuid(proposalId)) throw notFound();
    return { data: await this.explanations.listForProposal(orgOf(auth), proposalId) };
  }

  /**
   * 201 with a new draft; 200 + `Idempotent-Replayed: true` when a draft or
   * accepted explanation of the same facts exists. `502 model_output_invalid`
   * (stored as `failed`, issue codes in `details`), `503 model_unavailable`,
   * `429 explanation_budget_exhausted`.
   */
  @Post()
  @RequireRole('manager')
  async generate(
    @Auth() auth: AuthContext,
    @Param('proposalId') proposalId: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<{ data: ReorderExplanation }> {
    if (!isUuid(proposalId)) throw notFound();
    let result;
    try {
      result = await this.service.generate(orgOf(auth), proposalId, auth.userId);
    } catch (error) {
      if (error instanceof ModelUnavailableError) {
        throw new ApiError(HttpStatus.SERVICE_UNAVAILABLE, 'model_unavailable', error.message);
      }
      if (error instanceof ExplanationBudgetExhaustedError) {
        throw new ApiError(HttpStatus.TOO_MANY_REQUESTS, 'explanation_budget_exhausted', error.message);
      }
      if (error instanceof ExplanationRejectedError) {
        throw new ApiError(
          HttpStatus.BAD_GATEWAY,
          'model_output_invalid',
          `${error.message} (explanation ${error.explanation.id})`,
          error.issues.map((issue) => ({ field: issue.path, message: issue.code })),
        );
      }
      throw error;
    }
    if (!result) throw notFound();
    res.status(result.reused ? HttpStatus.OK : HttpStatus.CREATED);
    if (result.reused) res.setHeader('Idempotent-Replayed', 'true');
    return { data: result.explanation };
  }

  @Get(':explanationId')
  @RequireRole('viewer')
  async get(
    @Auth() auth: AuthContext,
    @Param('proposalId') proposalId: string,
    @Param('explanationId') explanationId: string,
  ): Promise<{ data: ReorderExplanation }> {
    const explanation =
      isUuid(proposalId) && isUuid(explanationId)
        ? await this.explanations.find(orgOf(auth), proposalId, explanationId)
        : null;
    if (!explanation) throw notFound('Explanation');
    return { data: explanation };
  }

  /** Accept or dismiss a draft; `409 explanation_not_draft` otherwise. */
  @Post(':explanationId/review')
  @HttpCode(HttpStatus.OK)
  @RequireRole('manager')
  async review(
    @Auth() auth: AuthContext,
    @Param('proposalId') proposalId: string,
    @Param('explanationId') explanationId: string,
    @Body() body: unknown,
  ): Promise<{ data: ReorderExplanation }> {
    if (!isUuid(proposalId) || !isUuid(explanationId)) throw notFound('Explanation');
    const input = parseReview(body);
    try {
      const explanation = await this.explanations.review(orgOf(auth), proposalId, explanationId, auth.userId, input);
      if (!explanation) throw notFound('Explanation');
      return { data: explanation };
    } catch (error) {
      if (error instanceof ExplanationNotDraftError) {
        throw new ApiError(HttpStatus.CONFLICT, 'explanation_not_draft', error.message);
      }
      throw error;
    }
  }
}

/** TenantGuard sets the organization on every `@RequireRole` route. */
function orgOf(auth: AuthContext): string {
  return auth.organizationId as string;
}
