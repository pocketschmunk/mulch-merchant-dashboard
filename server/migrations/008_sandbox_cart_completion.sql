BEGIN;
-- Sandbox-only additive migration. The explicit sandbox installer owns applying it.
-- Existing carts retain the old BYPASS behaviour; a new cart may pin the obeying mode.
ALTER TABLE mulch_sandbox_cart_checkouts ADD COLUMN IF NOT EXISTS inventory_behaviour text NOT NULL DEFAULT 'BYPASS';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='mulch_sandbox_cart_inventory_behaviour_check'
    AND conrelid='mulch_sandbox_cart_checkouts'::regclass) THEN
    ALTER TABLE mulch_sandbox_cart_checkouts ADD CONSTRAINT mulch_sandbox_cart_inventory_behaviour_check
      CHECK (inventory_behaviour IN ('BYPASS','DECREMENT_OBEYING_POLICY'));
  END IF;
END $$;
-- Separate guard: do not replace the existing attempt/payment-flow/redaction guards.
CREATE OR REPLACE FUNCTION mulch_sandbox_cart_inventory_behaviour_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.inventory_behaviour IS DISTINCT FROM OLD.inventory_behaviour THEN
    RAISE EXCEPTION 'Sandbox cart inventory behaviour is permanently immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='mulch_sandbox_cart_inventory_behaviour_immutable'
    AND tgrelid='mulch_sandbox_cart_checkouts'::regclass) THEN
    CREATE TRIGGER mulch_sandbox_cart_inventory_behaviour_immutable BEFORE UPDATE ON mulch_sandbox_cart_checkouts
      FOR EACH ROW EXECUTE FUNCTION mulch_sandbox_cart_inventory_behaviour_immutable();
  END IF;
END $$;
ALTER TABLE mulch_sandbox_cart_checkouts ENABLE ALWAYS TRIGGER mulch_sandbox_cart_inventory_behaviour_immutable;

CREATE TABLE IF NOT EXISTS mulch_sandbox_cart_completion_jobs (
  id uuid PRIMARY KEY,
  event_id text NOT NULL UNIQUE REFERENCES mulch_sandbox_cart_webhooks(webhook_id) ON DELETE CASCADE
    CHECK (event_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  checkout_id uuid NOT NULL REFERENCES mulch_sandbox_cart_checkouts(id) ON DELETE CASCADE,
  payment_id text NOT NULL CHECK (payment_id ~ '^pay_[A-Za-z0-9]{1,128}$'),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','running','completed','review')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 12),
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_token uuid,
  lease_until timestamptz,
  last_issue text CHECK (last_issue IN ('reconciliation_pending','processor_unavailable','retry_exhausted','cart_blocked','order_uncertain')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  CHECK ((state='running') = (lease_token IS NOT NULL AND lease_until IS NOT NULL)),
  CHECK (state='running' OR (lease_token IS NULL AND lease_until IS NULL)),
  CHECK ((state IN ('completed','review')) = (finished_at IS NOT NULL))
);
-- No composite parent constraint is added: enqueue verifies and share-locks the
-- exact receipt.checkout_id/payment_id AND checkout.payment_id in the caller's
-- existing transaction before inserting this ID-only job.
CREATE INDEX IF NOT EXISTS mulch_sandbox_cart_completion_due
  ON mulch_sandbox_cart_completion_jobs(next_attempt_at,created_at) WHERE state IN ('pending','running');
CREATE INDEX IF NOT EXISTS mulch_sandbox_cart_completion_expired
  ON mulch_sandbox_cart_completion_jobs(lease_until) WHERE state='running';
CREATE INDEX IF NOT EXISTS mulch_sandbox_cart_completion_checkout ON mulch_sandbox_cart_completion_jobs(checkout_id);
INSERT INTO mulch_schema_migrations(version) VALUES(8) ON CONFLICT(version) DO NOTHING;
COMMIT;
