import { Inject, Injectable, Logger } from '@nestjs/common';
import type { ExplanationConfig } from '../config';
import { ReordersRepository } from '../reorders/reorders.repository';
import { checkExplanationOutput, type OutputIssue } from './citations';
import { buildExplanationInput, evidenceDigest } from './evidence';
import { ExplanationModel, PROMPT_VERSION, SYSTEM_PROMPT } from './explanation-model';
import type { ReorderExplanation } from './explanations.models';
import { ExplanationsRepository } from './explanations.repository';

export const EXPLANATION_CONFIG = Symbol('EXPLANATION_CONFIG');
export const EXPLANATION_CLOCK = Symbol('EXPLANATION_CLOCK');

export type Clock = () => Date;

/** The organization spent its daily token budget; nothing was sent to the model. */
export class ExplanationBudgetExhaustedError extends Error {
  constructor(
    readonly used: number,
    readonly budget: number,
  ) {
    super(`Today's explanation budget is used up (${used} of ${budget} tokens); try again after 00:00 UTC`);
    this.name = 'ExplanationBudgetExhaustedError';
  }
}

/** The model replied, but the reply failed the checks; it was stored as `failed`. */
export class ExplanationRejectedError extends Error {
  constructor(
    readonly explanation: ReorderExplanation,
    readonly issues: OutputIssue[],
  ) {
    super('The model reply did not pass the citation checks and was not used');
    this.name = 'ExplanationRejectedError';
  }
}

export type GenerateResult = { explanation: ReorderExplanation; reused: boolean } | null;

/**
 * Explains a stored reorder proposal in words:
 *
 * 1. the facts are built from the proposal by ordinary code (`evidence.ts`);
 * 2. an existing draft/accepted explanation of the same facts is reused;
 * 3. the organization's daily token budget is checked;
 * 4. the model gets only those facts and the cleaned names, nothing else;
 * 5. the reply is checked (`citations.ts`) and stored as a draft, or as
 *    `failed` with the issue codes. The raw reply is never stored or logged.
 *
 * Nothing here changes the proposal; the draft is advice for a reviewer.
 */
@Injectable()
export class ExplanationsService {
  private readonly logger = new Logger(ExplanationsService.name);

  constructor(
    private readonly reorders: ReordersRepository,
    private readonly explanations: ExplanationsRepository,
    private readonly model: ExplanationModel,
    @Inject(EXPLANATION_CONFIG) private readonly config: ExplanationConfig,
    @Inject(EXPLANATION_CLOCK) private readonly now: Clock,
  ) {}

  /** Null when the proposal doesn't exist in this organization. */
  async generate(organizationId: string, proposalId: string, actorId: string): Promise<GenerateResult> {
    const proposal = await this.reorders.find(organizationId, proposalId);
    if (!proposal) return null;

    const input = buildExplanationInput(proposal);
    const digest = evidenceDigest(input);
    const key = {
      proposalId,
      proposalDigest: proposal.inputsDigest,
      evidenceDigest: digest,
      modelName: this.model.name,
      modelVersion: this.model.version,
      promptVersion: PROMPT_VERSION,
    };
    const existing = await this.explanations.findReusable(organizationId, key);
    if (existing) return { explanation: existing, reused: true };

    const now = this.now();
    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const used = await this.explanations.tokensUsedSince(organizationId, dayStart);
    if (used >= this.config.dailyTokenBudget) {
      throw new ExplanationBudgetExhaustedError(used, this.config.dailyTokenBudget);
    }

    const reply = await this.model.generate({
      promptVersion: PROMPT_VERSION,
      system: SYSTEM_PROMPT,
      input,
      maxOutputTokens: this.config.maxOutputTokens,
    });
    const check = checkExplanationOutput(reply.text, input.evidence, input.subject, this.config.maxOutputTokens * 8);
    const inputTokens = Math.max(0, Math.round(reply.inputTokens));
    const outputTokens = Math.max(0, Math.round(reply.outputTokens));
    const failureCodes = check.ok ? [] : [...new Set(check.issues.map((issue) => issue.code))];

    const explanation = await this.explanations.create(organizationId, actorId, {
      ...key,
      status: check.ok ? 'draft' : 'failed',
      evidence: input.evidence,
      points: check.ok ? check.points : null,
      failureCodes,
      inputTokens,
      outputTokens,
    });
    this.logger.log(
      `explanation ${explanation.id} org=${organizationId} proposal=${proposalId} ` +
        `model=${this.model.name}@${this.model.version} status=${explanation.status} ` +
        `tokens=${inputTokens + outputTokens}${failureCodes.length ? ` issues=${failureCodes.join(',')}` : ''}`,
    );
    if (!check.ok) throw new ExplanationRejectedError(explanation, check.issues);
    return { explanation, reused: false };
  }
}
