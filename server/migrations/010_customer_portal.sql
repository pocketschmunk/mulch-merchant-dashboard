BEGIN;
-- Explicit installation only. Never run at startup or on a public request.
-- Independent of customer-subscriptions schema; customer/subscription identities
-- are verified by the injected adapter, never a user-provided email or native ID.
CREATE TABLE IF NOT EXISTS mulch_portal_access_links (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  customer_key text NOT NULL CHECK (customer_key ~ '^[A-Za-z0-9_.:-]{1,200}$'),
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id<>'biz_9mMz04b8KEJcd7'),
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (expires_at>created_at AND expires_at<=created_at+interval '15 minutes')
);
CREATE INDEX IF NOT EXISTS mulch_portal_links_customer ON mulch_portal_access_links(store_id,customer_key);
CREATE TABLE IF NOT EXISTS mulch_portal_sessions (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  customer_key text NOT NULL CHECK (customer_key ~ '^[A-Za-z0-9_.:-]{1,200}$'),
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id<>'biz_9mMz04b8KEJcd7'),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  csrf_hash text NOT NULL CHECK (csrf_hash ~ '^[a-f0-9]{64}$'),
  policy_version text NOT NULL CHECK (policy_version='mulch-customer-portal-2026-12-10'),
  consented_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (expires_at>created_at AND expires_at<=created_at+interval '1 hour')
);
CREATE INDEX IF NOT EXISTS mulch_portal_sessions_customer ON mulch_portal_sessions(store_id,customer_key);
CREATE TABLE IF NOT EXISTS mulch_portal_actions (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  customer_key text NOT NULL CHECK (customer_key ~ '^[A-Za-z0-9_.:-]{1,200}$'),
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id<>'biz_9mMz04b8KEJcd7'),
  subscription_id uuid NOT NULL,
  delivery_id uuid,
  request_id uuid NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  type text NOT NULL CHECK (type IN ('cancel','pause','resume','delivery')),
  expected_version integer CHECK (expected_version>0),
  state text NOT NULL CHECK (state IN ('submitting','unknown','succeeded','rejected')),
  -- Only safe projected result data. Never raw native payloads, links or tokens.
  result jsonb CHECK (result IS NULL OR (jsonb_typeof(result)='object' AND octet_length(result::text)<=16000)),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(store_id,customer_key,request_id),
  CHECK ((type='delivery')=(delivery_id IS NOT NULL)),
  CHECK ((type='delivery')=(expected_version IS NOT NULL)),
  CHECK ((state='succeeded')=(result IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS mulch_portal_one_unresolved_subscription
  ON mulch_portal_actions(store_id,subscription_id) WHERE state IN ('submitting','unknown');
CREATE INDEX IF NOT EXISTS mulch_portal_actions_customer ON mulch_portal_actions(store_id,customer_key,created_at);
CREATE TABLE IF NOT EXISTS mulch_portal_rate_limits (
  key_hash text NOT NULL CHECK (key_hash ~ '^[a-f0-9]{64}$'),
  window_start bigint NOT NULL,
  hits integer NOT NULL CHECK (hits>0),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY(key_hash,window_start)
);
CREATE INDEX IF NOT EXISTS mulch_portal_rate_limit_expiry ON mulch_portal_rate_limits(expires_at);
CREATE OR REPLACE FUNCTION mulch_portal_authority_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'Customer portal authority identity is permanent' USING ERRCODE='23514';
  END IF;
  IF TG_TABLE_NAME='mulch_portal_access_links' THEN
    IF (to_jsonb(NEW)-ARRAY['consumed_at','revoked_at']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['consumed_at','revoked_at'])
      OR (OLD.consumed_at IS NOT NULL AND NEW.consumed_at IS DISTINCT FROM OLD.consumed_at)
      OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
      RAISE EXCEPTION 'Customer portal link cannot be rebound or restored' USING ERRCODE='23514';
    END IF;
  ELSIF (to_jsonb(NEW)-'revoked_at') IS DISTINCT FROM (to_jsonb(OLD)-'revoked_at')
    OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
    RAISE EXCEPTION 'Customer portal session cannot be rebound or restored' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION mulch_portal_action_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'Customer portal action history is permanent' USING ERRCODE='23514';
  END IF;
  IF (to_jsonb(NEW)-ARRAY['state','result','updated_at']) IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['state','result','updated_at'])
    OR (OLD.state IN ('succeeded','rejected') AND to_jsonb(NEW) IS DISTINCT FROM to_jsonb(OLD))
    OR (OLD.state='unknown' AND NEW.state NOT IN ('unknown','succeeded'))
    OR (OLD.state='submitting' AND NEW.state NOT IN ('submitting','unknown','succeeded','rejected')) THEN
    RAISE EXCEPTION 'Customer portal command and terminal result are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
-- No DROP, deletion, role/grant expansion or changes to existing shared tables.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='mulch_portal_link_immutable' AND tgrelid='mulch_portal_access_links'::regclass) THEN
    CREATE TRIGGER mulch_portal_link_immutable BEFORE UPDATE OR DELETE ON mulch_portal_access_links FOR EACH ROW EXECUTE FUNCTION mulch_portal_authority_immutable();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='mulch_portal_session_immutable' AND tgrelid='mulch_portal_sessions'::regclass) THEN
    CREATE TRIGGER mulch_portal_session_immutable BEFORE UPDATE OR DELETE ON mulch_portal_sessions FOR EACH ROW EXECUTE FUNCTION mulch_portal_authority_immutable();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='mulch_portal_action_immutable' AND tgrelid='mulch_portal_actions'::regclass) THEN
    CREATE TRIGGER mulch_portal_action_immutable BEFORE UPDATE OR DELETE ON mulch_portal_actions FOR EACH ROW EXECUTE FUNCTION mulch_portal_action_immutable();
  END IF;
END $$;
INSERT INTO mulch_schema_migrations(version) VALUES(10) ON CONFLICT(version) DO NOTHING;
COMMIT;
