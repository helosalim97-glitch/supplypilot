-- Demand scenario sandbox: "what if demand or lead times changed?" without
-- touching real proposals or orders.
--
-- A scenario is a named sandbox. Its adjustments (demand multipliers, lead
-- time shift) and run settings live in numbered versions that are never
-- edited: changing a scenario adds version n + 1. Running a version asks the
-- forecasting worker to compare the observed reorder picture with the
-- adjusted one and keeps the answer as an immutable snapshot, tagged with a
-- digest of the facts and results. Rerunning a version over unchanged data
-- yields the same digest and returns the existing snapshot.
--
--   demand_scenarios 1──n demand_scenario_versions 1──n scenario_runs

CREATE TABLE demand_scenarios (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid        NOT NULL REFERENCES organizations (id),
  name            text        NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  description     text        CHECK (length(btrim(description)) BETWEEN 1 AND 1000),
  latest_version  integer     NOT NULL DEFAULT 1 CHECK (latest_version >= 1),
  created_by      uuid        NOT NULL REFERENCES users (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);

CREATE UNIQUE INDEX demand_scenarios_name_key ON demand_scenarios (organization_id, lower(name));
CREATE INDEX demand_scenarios_list_idx ON demand_scenarios (organization_id, updated_at DESC, id);

CREATE TRIGGER demand_scenarios_set_updated_at BEFORE UPDATE ON demand_scenarios
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE demand_scenario_versions (
  organization_id uuid        NOT NULL,
  scenario_id     uuid        NOT NULL,
  version         integer     NOT NULL CHECK (version >= 1),
  -- { demandMultiplier, skuDemandMultipliers: [{ skuId, multiplier }], leadTimeShiftDays }
  adjustments     jsonb       NOT NULL CHECK (jsonb_typeof(adjustments) = 'object'),
  -- Run settings (demand window, service level, ...); {} = worker defaults.
  settings        jsonb       NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(settings) = 'object'),
  note            text        CHECK (length(btrim(note)) BETWEEN 1 AND 500),
  created_by      uuid        NOT NULL REFERENCES users (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, scenario_id, version),
  CONSTRAINT demand_scenario_versions_scenario_fk FOREIGN KEY (organization_id, scenario_id)
    REFERENCES demand_scenarios (organization_id, id)
);

CREATE TABLE scenario_runs (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid        NOT NULL,
  scenario_id     uuid        NOT NULL,
  version         integer     NOT NULL,
  -- The worker's run time; the facts were read up to this moment.
  as_of           timestamptz NOT NULL,
  result_digest   text        NOT NULL CHECK (result_digest ~ '^[0-9a-f]{64}$'),
  parameters      jsonb       NOT NULL CHECK (jsonb_typeof(parameters) = 'object'),
  summary         jsonb       NOT NULL CHECK (jsonb_typeof(summary) = 'object'),
  -- Per-pair baseline vs scenario answers and the skipped pairs.
  pairs           jsonb       NOT NULL CHECK (jsonb_typeof(pairs) = 'array'),
  skipped         jsonb       NOT NULL CHECK (jsonb_typeof(skipped) = 'array'),
  run_by          uuid        NOT NULL REFERENCES users (id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  -- Same version over the same facts = the same snapshot.
  UNIQUE (organization_id, scenario_id, version, result_digest),
  CONSTRAINT scenario_runs_version_fk FOREIGN KEY (organization_id, scenario_id, version)
    REFERENCES demand_scenario_versions (organization_id, scenario_id, version)
);

CREATE INDEX scenario_runs_list_idx ON scenario_runs (organization_id, scenario_id, created_at DESC, id);

-- Versions and snapshots are history: never edited, never deleted.
CREATE FUNCTION reject_scenario_history_change() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME
    USING ERRCODE = 'object_not_in_prerequisite_state';
END;
$$;

CREATE TRIGGER demand_scenario_versions_append_only BEFORE UPDATE OR DELETE ON demand_scenario_versions
  FOR EACH ROW EXECUTE FUNCTION reject_scenario_history_change();
CREATE TRIGGER demand_scenario_versions_no_truncate BEFORE TRUNCATE ON demand_scenario_versions
  FOR EACH STATEMENT EXECUTE FUNCTION reject_scenario_history_change();
CREATE TRIGGER scenario_runs_append_only BEFORE UPDATE OR DELETE ON scenario_runs
  FOR EACH ROW EXECUTE FUNCTION reject_scenario_history_change();
CREATE TRIGGER scenario_runs_no_truncate BEFORE TRUNCATE ON scenario_runs
  FOR EACH STATEMENT EXECUTE FUNCTION reject_scenario_history_change();

-- A scenario row only ever moves its pointer one version forward, to a
-- version that exists, and is never deleted.
CREATE FUNCTION guard_demand_scenario() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'demand scenarios are never deleted'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF (NEW.id, NEW.organization_id, NEW.name, NEW.description, NEW.created_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.organization_id, OLD.name, OLD.description, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'only a scenario''s latest version can change'
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF NEW.latest_version <> OLD.latest_version + 1 THEN
    RAISE EXCEPTION 'scenario version must move from % to %', OLD.latest_version, OLD.latest_version + 1
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM demand_scenario_versions
                  WHERE organization_id = NEW.organization_id AND scenario_id = NEW.id
                    AND version = NEW.latest_version) THEN
    RAISE EXCEPTION 'scenario version % does not exist', NEW.latest_version
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER demand_scenarios_guard BEFORE UPDATE OR DELETE ON demand_scenarios
  FOR EACH ROW EXECUTE FUNCTION guard_demand_scenario();
