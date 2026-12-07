BEGIN;
-- Explicit operator installation only; no startup migration or provider/ledger writes.
CREATE TABLE IF NOT EXISTS mulch_shopper_completion_jobs (
  id uuid PRIMARY KEY,
  event_id text NOT NULL UNIQUE CHECK (length(event_id) BETWEEN 1 AND 300),
  source text NOT NULL CHECK (source IN ('whop','internal')),
  event_type text NOT NULL CHECK (event_type IN ('payment.succeeded','payment.failed','mulch.checkout.reconcile')),
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id<>'biz_9mMz04b8KEJcd7'),
  payment_id text NOT NULL CHECK (payment_id ~ '^pay_[A-Za-z0-9]{1,100}$'),
  checkout_id uuid NOT NULL REFERENCES mulch_shopper_checkouts(id) ON DELETE RESTRICT,
  attempt_id uuid NOT NULL REFERENCES mulch_fee_attempts(id) ON DELETE RESTRICT,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  identity_hash text NOT NULL CHECK (identity_hash ~ '^[a-f0-9]{64}$'),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','running','completed','review')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 12),
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_until timestamptz,
  lease_token uuid,
  last_issue text CHECK (last_issue IN ('reconciliation_pending','processor_unavailable','retry_exhausted',
    'reconciliation_review','identity_mismatch','capture_review','snapshot_mismatch','refund_review',
    'native_access_unavailable','native_lookup_unavailable','native_lookup_ambiguous','native_proof_mismatch',
    'native_outcome_unknown','native_rejected','development_store_blocked','native_identity_mismatch')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  CHECK ((source='whop' AND event_type IN ('payment.succeeded','payment.failed')
      AND event_id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$')
    OR (source='internal' AND event_type='mulch.checkout.reconcile'
      AND event_id='internal:' || checkout_id::text || ':' || payment_id)),
  CHECK ((state='running')=(lease_until IS NOT NULL AND lease_token IS NOT NULL)),
  CHECK ((lease_until IS NULL)=(lease_token IS NULL)),
  CHECK ((state IN ('completed','review'))=(finished_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS mulch_shopper_completion_due ON mulch_shopper_completion_jobs(next_attempt_at,created_at)
  WHERE state='pending';
CREATE INDEX IF NOT EXISTS mulch_shopper_completion_expired ON mulch_shopper_completion_jobs(lease_until)
  WHERE state='running';
CREATE OR REPLACE FUNCTION mulch_shopper_completion_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'Shopper completion identity is permanent' USING ERRCODE='23514';
  END IF;
  IF (to_jsonb(NEW)-ARRAY['state','attempts','next_attempt_at','lease_until','lease_token','last_issue','updated_at','finished_at'])
      IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['state','attempts','next_attempt_at','lease_until','lease_token','last_issue','updated_at','finished_at'])
    OR NEW.attempts<OLD.attempts
    OR (OLD.state IN ('completed','review') AND NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'Shopper completion identity and terminal outcome are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS mulch_shopper_completion_immutable ON mulch_shopper_completion_jobs;
CREATE TRIGGER mulch_shopper_completion_immutable BEFORE UPDATE OR DELETE ON mulch_shopper_completion_jobs
  FOR EACH ROW EXECUTE FUNCTION mulch_shopper_completion_immutable();
INSERT INTO mulch_schema_migrations(version) VALUES(8) ON CONFLICT(version) DO NOTHING;
COMMIT;
