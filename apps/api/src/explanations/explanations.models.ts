import type { ExplanationPoint, OutputIssueCode } from './citations';
import type { EvidenceItem } from './evidence';

export const EXPLANATION_STATUSES = ['draft', 'accepted', 'dismissed', 'failed'] as const;
export type ExplanationStatus = (typeof EXPLANATION_STATUSES)[number];

export const EXPLANATION_REVIEW_DECISIONS = ['accept', 'dismiss'] as const;
export type ExplanationReviewDecision = (typeof EXPLANATION_REVIEW_DECISIONS)[number];

export interface ReorderExplanation {
  id: string;
  organizationId: string;
  proposalId: string;
  status: ExplanationStatus;
  model: { name: string; version: string };
  promptVersion: string;
  proposalDigest: string;
  evidence: EvidenceItem[];
  evidenceDigest: string;
  /** Null when the model's reply failed the checks. */
  points: ExplanationPoint[] | null;
  failureCodes: OutputIssueCode[];
  usage: { inputTokens: number; outputTokens: number };
  requestedBy: string;
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ReorderExplanationRow {
  id: string;
  organization_id: string;
  proposal_id: string;
  status: ExplanationStatus;
  model_name: string;
  model_version: string;
  prompt_version: string;
  proposal_digest: string;
  evidence: EvidenceItem[];
  evidence_digest: string;
  points: ExplanationPoint[] | null;
  failure_codes: OutputIssueCode[];
  input_tokens: number;
  output_tokens: number;
  requested_by: string;
  reviewed_by: string | null;
  reviewed_at: Date | null;
  review_note: string | null;
  created_at: Date;
  updated_at: Date;
}

export function toReorderExplanation(row: ReorderExplanationRow): ReorderExplanation {
  return {
    id: row.id,
    organizationId: row.organization_id,
    proposalId: row.proposal_id,
    status: row.status,
    model: { name: row.model_name, version: row.model_version },
    promptVersion: row.prompt_version,
    proposalDigest: row.proposal_digest,
    evidence: row.evidence,
    evidenceDigest: row.evidence_digest,
    points: row.points,
    failureCodes: row.failure_codes,
    usage: { inputTokens: row.input_tokens, outputTokens: row.output_tokens },
    requestedBy: row.requested_by,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at ? row.reviewed_at.toISOString() : null,
    reviewNote: row.review_note,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/** What a generation attempt stores. */
export interface NewExplanation {
  proposalId: string;
  status: 'draft' | 'failed';
  modelName: string;
  modelVersion: string;
  promptVersion: string;
  proposalDigest: string;
  evidence: EvidenceItem[];
  evidenceDigest: string;
  points: ExplanationPoint[] | null;
  failureCodes: OutputIssueCode[];
  inputTokens: number;
  outputTokens: number;
}

/** Identifies a reply the model would give again for the same facts. */
export interface ExplanationKey {
  proposalId: string;
  proposalDigest: string;
  evidenceDigest: string;
  modelName: string;
  modelVersion: string;
  promptVersion: string;
}

export interface ReviewInput {
  decision: ExplanationReviewDecision;
  note: string | null;
}
