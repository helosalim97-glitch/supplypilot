import { Inject, Injectable } from '@nestjs/common';
import type { Pool, PoolClient } from 'pg';
import { PG_POOL } from '../database/database.module';
import {
  toReorderExplanation,
  type ExplanationKey,
  type ExplanationStatus,
  type NewExplanation,
  type ReorderExplanation,
  type ReorderExplanationRow,
  type ReviewInput,
} from './explanations.models';

/** Only drafts can be accepted or dismissed. */
export class ExplanationNotDraftError extends Error {
  constructor(readonly status: ExplanationStatus) {
    super(`Only draft explanations can be reviewed (status: ${status})`);
    this.name = 'ExplanationNotDraftError';
  }
}

const COLUMNS = `id, organization_id, proposal_id, status, model_name, model_version, prompt_version,
  proposal_digest, evidence, evidence_digest, points, failure_codes, input_tokens, output_tokens,
  requested_by, reviewed_by, reviewed_at, review_note, created_at, updated_at`;

/** Reorder explanations; every query is scoped by organization id. */
@Injectable()
export class ExplanationsRepository {
  constructor(@Inject(PG_POOL) private readonly pool: Pick<Pool, 'query' | 'connect'>) {}

  /** Newest first. */
  async listForProposal(organizationId: string, proposalId: string): Promise<ReorderExplanation[]> {
    const { rows } = await this.pool.query<ReorderExplanationRow>(
      `SELECT ${COLUMNS} FROM reorder_explanations
        WHERE organization_id = $1 AND proposal_id = $2
        ORDER BY created_at DESC, id
        LIMIT 50`,
      [organizationId, proposalId],
    );
    return rows.map(toReorderExplanation);
  }

  async find(organizationId: string, proposalId: string, id: string): Promise<ReorderExplanation | null> {
    const { rows } = await this.pool.query<ReorderExplanationRow>(
      `SELECT ${COLUMNS} FROM reorder_explanations
        WHERE organization_id = $1 AND proposal_id = $2 AND id = $3`,
      [organizationId, proposalId, id],
    );
    return rows[0] ? toReorderExplanation(rows[0]) : null;
  }

  /**
   * A draft or accepted explanation made from the same facts by the same
   * model and prompt, if any; asking again returns it instead of spending
   * tokens on the same answer. Dismissed and failed ones don't count.
   */
  async findReusable(organizationId: string, key: ExplanationKey): Promise<ReorderExplanation | null> {
    const { rows } = await this.pool.query<ReorderExplanationRow>(
      `SELECT ${COLUMNS} FROM reorder_explanations
        WHERE organization_id = $1 AND proposal_id = $2 AND proposal_digest = $3
          AND evidence_digest = $4 AND model_name = $5 AND model_version = $6 AND prompt_version = $7
          AND status IN ('draft', 'accepted')
        ORDER BY created_at DESC, id
        LIMIT 1`,
      [
        organizationId,
        key.proposalId,
        key.proposalDigest,
        key.evidenceDigest,
        key.modelName,
        key.modelVersion,
        key.promptVersion,
      ],
    );
    return rows[0] ? toReorderExplanation(rows[0]) : null;
  }

  /** Tokens the organization's explanations used since `since` (failed attempts included). */
  async tokensUsedSince(organizationId: string, since: Date): Promise<number> {
    const { rows } = await this.pool.query<{ used: string }>(
      `SELECT COALESCE(sum(input_tokens + output_tokens), 0)::text AS used
         FROM reorder_explanations
        WHERE organization_id = $1 AND created_at >= $2`,
      [organizationId, since],
    );
    return Number(rows[0]?.used ?? 0);
  }

  async create(organizationId: string, actorId: string, input: NewExplanation): Promise<ReorderExplanation> {
    return this.transaction(async (client) => {
      const { rows } = await client.query<ReorderExplanationRow>(
        `INSERT INTO reorder_explanations
           (organization_id, proposal_id, status, model_name, model_version, prompt_version,
            proposal_digest, evidence, evidence_digest, points, failure_codes,
            input_tokens, output_tokens, requested_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10::jsonb, $11, $12, $13, $14)
         RETURNING ${COLUMNS}`,
        [
          organizationId,
          input.proposalId,
          input.status,
          input.modelName,
          input.modelVersion,
          input.promptVersion,
          input.proposalDigest,
          JSON.stringify(input.evidence),
          input.evidenceDigest,
          input.points === null ? null : JSON.stringify(input.points),
          input.failureCodes,
          input.inputTokens,
          input.outputTokens,
          actorId,
        ],
      );
      const explanation = toReorderExplanation(rows[0]);
      await this.audit(client, organizationId, explanation.id, actorId, 'reorder_explanation.generated', {
        proposalId: input.proposalId,
        status: input.status,
        model: `${input.modelName}@${input.modelVersion}`,
        promptVersion: input.promptVersion,
        tokens: input.inputTokens + input.outputTokens,
        failureCodes: input.failureCodes,
      });
      return explanation;
    });
  }

  /** Accepts or dismisses a draft under a row lock; null when it doesn't exist in this organization. */
  async review(
    organizationId: string,
    proposalId: string,
    id: string,
    actorId: string,
    input: ReviewInput,
  ): Promise<ReorderExplanation | null> {
    return this.transaction(async (client) => {
      const current = await client.query<{ status: ExplanationStatus }>(
        `SELECT status FROM reorder_explanations
          WHERE organization_id = $1 AND proposal_id = $2 AND id = $3
          FOR UPDATE`,
        [organizationId, proposalId, id],
      );
      if (current.rows.length === 0) return null;
      const from = current.rows[0].status;
      if (from !== 'draft') throw new ExplanationNotDraftError(from);
      const to = input.decision === 'accept' ? 'accepted' : 'dismissed';
      const { rows } = await client.query<ReorderExplanationRow>(
        `UPDATE reorder_explanations
            SET status = $4, reviewed_by = $5, reviewed_at = now(), review_note = $6
          WHERE organization_id = $1 AND proposal_id = $2 AND id = $3
          RETURNING ${COLUMNS}`,
        [organizationId, proposalId, id, to, actorId, input.note],
      );
      await client.query(
        `INSERT INTO audit_events
           (organization_id, entity_type, entity_id, action, actor_id, from_status, to_status, reason, details)
         VALUES ($1, 'reorder_explanation', $2, $3, $4, $5, $6, $7, $8::jsonb)`,
        [
          organizationId,
          id,
          `reorder_explanation.${to}`,
          actorId,
          from,
          to,
          input.note,
          JSON.stringify({ proposalId }),
        ],
      );
      return toReorderExplanation(rows[0]);
    });
  }

  private async audit(
    client: PoolClient,
    organizationId: string,
    id: string,
    actorId: string,
    action: string,
    details: Record<string, unknown>,
  ): Promise<void> {
    await client.query(
      `INSERT INTO audit_events (organization_id, entity_type, entity_id, action, actor_id, details)
       VALUES ($1, 'reorder_explanation', $2, $3, $4, $5::jsonb)`,
      [organizationId, id, action, actorId, JSON.stringify(details)],
    );
  }

  private async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }
}
