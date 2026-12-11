BEGIN;
-- Explicit installation only; the controller probes capability on older installs.
-- No provider calls, core resource changes, grants, deletions or financial writes.
CREATE TABLE IF NOT EXISTS mulch_engagement_publications (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  resource_id uuid NOT NULL REFERENCES mulch_app_resources(id) ON DELETE RESTRICT,
  kind text NOT NULL CHECK (kind IN ('buy-link','survey','experiment','checkout-design')),
  resource_version integer NOT NULL CHECK (resource_version>0),
  snapshot jsonb NOT NULL CHECK (jsonb_typeof(snapshot)='object' AND octet_length(snapshot::text)<=65536),
  dependencies jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(dependencies)='object' AND octet_length(dependencies::text)<=2000),
  enabled boolean NOT NULL DEFAULT true,
  published_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  CHECK (enabled=(revoked_at IS NULL)),
  UNIQUE(store_id,id)
);
CREATE UNIQUE INDEX IF NOT EXISTS mulch_engagement_one_published ON mulch_engagement_publications(store_id,resource_id) WHERE enabled;
CREATE INDEX IF NOT EXISTS mulch_engagement_publications_store ON mulch_engagement_publications(store_id,published_at DESC);
CREATE TABLE IF NOT EXISTS mulch_engagement_visitors (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  capability_hash text NOT NULL CHECK (capability_hash ~ '^[a-f0-9]{64}$'),
  consent_version text NOT NULL CHECK (consent_version='mulch-engagement-v1'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  CHECK (expires_at>created_at AND expires_at<=created_at+interval '7 days'),
  UNIQUE(store_id,id)
);
CREATE TABLE IF NOT EXISTS mulch_engagement_assignments (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  visitor_id uuid NOT NULL,
  experiment_resource_id uuid NOT NULL REFERENCES mulch_app_resources(id) ON DELETE RESTRICT,
  experiment_publication_id uuid NOT NULL,
  design_publication_id uuid NOT NULL,
  variant text NOT NULL CHECK (variant IN ('A','B')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(store_id,visitor_id) REFERENCES mulch_engagement_visitors(store_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(store_id,experiment_publication_id) REFERENCES mulch_engagement_publications(store_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(store_id,design_publication_id) REFERENCES mulch_engagement_publications(store_id,id) ON DELETE RESTRICT,
  UNIQUE(store_id,experiment_resource_id,visitor_id),
  UNIQUE(store_id,id)
);
CREATE TABLE IF NOT EXISTS mulch_engagement_launches (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  visitor_id uuid NOT NULL,
  link_publication_id uuid NOT NULL,
  assignment_id uuid,
  request_id uuid NOT NULL UNIQUE,
  items jsonb NOT NULL CHECK (jsonb_typeof(items)='array' AND jsonb_array_length(items)=1 AND octet_length(items::text)<=300),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(store_id,visitor_id) REFERENCES mulch_engagement_visitors(store_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(store_id,link_publication_id) REFERENCES mulch_engagement_publications(store_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(store_id,assignment_id) REFERENCES mulch_engagement_assignments(store_id,id) ON DELETE RESTRICT,
  UNIQUE(store_id,visitor_id,link_publication_id),
  UNIQUE(store_id,id)
);
CREATE TABLE IF NOT EXISTS mulch_engagement_answers (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  visitor_id uuid NOT NULL,
  survey_publication_id uuid NOT NULL,
  answer_index integer NOT NULL CHECK (answer_index BETWEEN 0 AND 19),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(store_id,visitor_id) REFERENCES mulch_engagement_visitors(store_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(store_id,survey_publication_id) REFERENCES mulch_engagement_publications(store_id,id) ON DELETE RESTRICT,
  UNIQUE(store_id,visitor_id,survey_publication_id)
);
CREATE TABLE IF NOT EXISTS mulch_engagement_outcomes (
  checkout_id uuid PRIMARY KEY REFERENCES mulch_shopper_checkouts(id) ON DELETE RESTRICT,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  launch_id uuid NOT NULL,
  assignment_id uuid,
  attempt_id uuid NOT NULL REFERENCES mulch_fee_attempts(id) ON DELETE RESTRICT,
  gross_minor bigint NOT NULL CHECK (gross_minor>0),
  currency text NOT NULL CHECK (currency='usd'),
  paid_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(store_id,launch_id) REFERENCES mulch_engagement_launches(store_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(store_id,assignment_id) REFERENCES mulch_engagement_assignments(store_id,id) ON DELETE RESTRICT,
  UNIQUE(store_id,launch_id)
);
CREATE TABLE IF NOT EXISTS mulch_engagement_rate_limits (
  key_hash text NOT NULL CHECK (key_hash ~ '^[a-f0-9]{64}$'),
  window_start bigint NOT NULL,
  hits integer NOT NULL CHECK (hits>0),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY(key_hash,window_start)
);
CREATE INDEX IF NOT EXISTS mulch_engagement_limits_expiry ON mulch_engagement_rate_limits(expires_at);
CREATE OR REPLACE FUNCTION mulch_engagement_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'Engagement consent, assignment, answer and outcome evidence is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION mulch_engagement_publication_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR (to_jsonb(NEW)-ARRAY['enabled','revoked_at']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['enabled','revoked_at'])
    OR (OLD.enabled=false AND NEW.enabled=true) OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
    RAISE EXCEPTION 'Publish a new snapshot; an existing publication can only be revoked' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
DO $$ DECLARE tab text; BEGIN
  FOREACH tab IN ARRAY ARRAY['mulch_engagement_visitors','mulch_engagement_assignments','mulch_engagement_launches','mulch_engagement_answers','mulch_engagement_outcomes'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname=tab||'_immutable' AND tgrelid=to_regclass(tab)) THEN
      EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION mulch_engagement_immutable()',tab||'_immutable',tab);
    END IF;
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='mulch_engagement_publication_immutable' AND tgrelid='mulch_engagement_publications'::regclass) THEN
    CREATE TRIGGER mulch_engagement_publication_immutable BEFORE UPDATE OR DELETE ON mulch_engagement_publications FOR EACH ROW EXECUTE FUNCTION mulch_engagement_publication_immutable();
  END IF;
END $$;
INSERT INTO mulch_schema_migrations(version) VALUES(12) ON CONFLICT(version) DO NOTHING;
COMMIT;
