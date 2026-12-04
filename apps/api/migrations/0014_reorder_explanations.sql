-- AI explanations of reorder proposals.
--
-- The facts are computed first (from the stored proposal) and kept with the
-- explanation as `evidence`; the model only words them. A reply that passes
-- the output checks is stored as a `draft` with the cited points; a reply
-- that fails them is stored as `failed` with the issue codes only (never the
-- raw reply), so the tokens it used still count against the budget. A draft
-- is advice until a manager accepts or dismisses it; neither changes the
-- proposal. Explanations are never edited or deleted.
--
--   draft ──accept───▶ accepted
--     └────dismiss──▶ dismissed
--   failed (final)

CREATE TABLE reorder_explanations (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid        NOT NULL REFERENCES organizations (id),
  proposal_id     uuid        NOT NULL,
  status          text        NOT NULL
                  CHECK (status IN ('draft', 'accepted', 'dismissed', 'failed')),
  model_name      text        NOT NULL CHECK (model_name ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  model_version   text        NOT NULL CHECK (length(model_version) BETWEEN 1 AND 64),
  prompt_version  text        NOT NULL CHECK (prompt_version ~ '^[a-z0-9-]+/v[0-9]+$'),
  -- The proposal's inputs digest when the explanation was made.
  proposal_digest text        NOT NULL CHECK (proposal_digest ~ '^[0-9a-f]{64}$'),
  -- The facts the model was given, and their SHA-256.
  evidence        jsonb       NOT NULL CHECK (jsonb_typeof(evidence) = 'array'),
  evidence_digest text        NOT NULL CHECK (evidence_digest ~ '^[0-9a-f]{64}$'),
  -- `[{text, evidence: [id]}]`; null when the reply failed the checks.
  points          jsonb       CHECK (points IS NULL OR jsonb_typeof(points) = 'array'),
  failure_codes   text[]      NOT NULL DEFAULT '{}',
  input_tokens    integer     NOT NULL CHECK (input_tokens >= 0),
  output_tokens   integer     NOT NULL CHECK (output_tokens >= 0),
  requested_by    uuid        NOT NULL REFERENCES users (id),
  reviewed_by     uuid        REFERENCES users (id),
  reviewed_at     timestamptz,
  review_note     text        CHECK (length(btrim(review_note)) BETWEEN 1 AND 500),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  CONSTRAINT reorder_explanations_proposal_fk FOREIGN KEY (organization_id, proposal_id)
    REFERENCES reorder_proposals (organization_id, id),
  CONSTRAINT reorder_explanations_failed_points CHECK ((status = 'failed') = (points IS NULL)),
  CONSTRAINT reorder_explanations_failed_codes CHECK (
    (status = 'failed') = (cardinality(failure_codes) > 0)
  ),
  CONSTRAINT reorder_explanations_reviewed_pair CHECK ((reviewed_by IS NULL) = (reviewed_at IS NULL)),
  CONSTRAINT reorder_explanations_review_matches_status CHECK (
    (status IN ('accepted', 'dismissed')) = (reviewed_by IS NOT NULL)
  ),
  CONSTRAINT reorder_explanations_note_needs_review CHECK (review_note IS NULL OR reviewed_by IS NOT NULL)
);

CREATE INDEX reorder_explanations_proposal_idx
  ON reorder_explanations (organization_id, proposal_id, created_at DESC, id);
-- Daily token budget per organization.
CREATE INDEX reorder_explanations_org_time_idx ON reorder_explanations (organization_id, created_at);

CREATE TRIGGER reorder_explanations_set_updated_at BEFORE UPDATE ON reorder_explanations
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- Only a draft may change, and only by being accepted or dismissed; what the
-- model was given and what it said never change.
CREATE FUNCTION guard_reorder_explanation() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'reorder explanations are never deleted'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF OLD.status <> 'draft' OR NEW.status NOT IN ('accepted', 'dismissed') THEN
    RAISE EXCEPTION 'reorder explanation cannot move from % to %', OLD.status, NEW.status
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF (NEW.organization_id, NEW.proposal_id, NEW.model_name, NEW.model_version, NEW.prompt_version,
      NEW.proposal_digest, NEW.evidence, NEW.evidence_digest, NEW.points, NEW.failure_codes,
      NEW.input_tokens, NEW.output_tokens, NEW.requested_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.organization_id, OLD.proposal_id, OLD.model_name, OLD.model_version, OLD.prompt_version,
      OLD.proposal_digest, OLD.evidence, OLD.evidence_digest, OLD.points, OLD.failure_codes,
      OLD.input_tokens, OLD.output_tokens, OLD.requested_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a reorder explanation''s content cannot be edited'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER reorder_explanations_guard BEFORE UPDATE OR DELETE ON reorder_explanations
  FOR EACH ROW EXECUTE FUNCTION guard_reorder_explanation();
