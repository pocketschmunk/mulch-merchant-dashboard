BEGIN;
-- Operator-installed only. No provider activity, payment activation, access grant,
-- backfill of paid outcomes, ledger/order changes or startup installation.
ALTER TABLE mulch_customer_subscriptions ADD COLUMN IF NOT EXISTS trial_ends_at timestamptz;
ALTER TABLE mulch_customer_subscriptions DROP CONSTRAINT IF EXISTS mulch_customer_subscriptions_state_check;
ALTER TABLE mulch_customer_subscriptions ADD CONSTRAINT mulch_customer_subscriptions_state_check
  CHECK (state IN ('enrolled','trialing','active','paused','canceling','canceled','failed','review'));
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='mulch_subscription_trial_terms_check'
    AND conrelid='mulch_customer_subscriptions'::regclass) THEN
    ALTER TABLE mulch_customer_subscriptions ADD CONSTRAINT mulch_subscription_trial_terms_check CHECK (
      (COALESCE((terms->>'trialDays')::integer,0)=0 AND trial_ends_at IS NULL AND state<>'trialing')
      OR (COALESCE((terms->>'trialDays')::integer,0) BETWEEN 1 AND 90
        AND trial_ends_at IS NOT NULL
        AND trial_ends_at=accepted_at+((terms->>'trialDays')::integer*interval '24 hours')
        AND terms->>'trialChargeMinor'='0' AND terms->>'trialCreatesOrder'='false'
        AND (state<>'trialing' OR (current_cycle=0 AND next_renewal_at=trial_ends_at AND canceled_at IS NULL)))
    );
  END IF;
END $$;
ALTER TABLE mulch_customer_subscription_cycles DROP CONSTRAINT IF EXISTS mulch_customer_subscription_cycles_state_check;
ALTER TABLE mulch_customer_subscription_cycles ADD CONSTRAINT mulch_customer_subscription_cycles_state_check
  CHECK (state IN ('planned','trial','submitting','pending','unknown','paid','failed','review'));
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='mulch_subscription_trial_cycle_check'
    AND conrelid='mulch_customer_subscription_cycles'::regclass) THEN
    ALTER TABLE mulch_customer_subscription_cycles ADD CONSTRAINT mulch_subscription_trial_cycle_check CHECK (
      state<>'trial' OR (cycle_number=0 AND checkout_id IS NULL AND submission_started_at IS NULL
        AND payment_id IS NULL AND attempt_id IS NULL AND reconcile_count=0)
    );
  END IF;
END $$;
-- Existing subscription trigger automatically keeps the newly added trial end
-- immutable. Extend the existing cycle trigger to keep trial receipts terminal.
CREATE OR REPLACE FUNCTION mulch_customer_subscription_cycles_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Customer subscription cycle is permanent' USING ERRCODE='23514'; END IF;
  IF NEW.id<>OLD.id OR NEW.subscription_id<>OLD.subscription_id OR NEW.cycle_number<>OLD.cycle_number OR NEW.due_at<>OLD.due_at
     OR NEW.created_at<>OLD.created_at OR NEW.reconcile_count<OLD.reconcile_count
     OR (OLD.checkout_id IS NOT NULL AND NEW.checkout_id IS DISTINCT FROM OLD.checkout_id)
     OR (OLD.submission_started_at IS NOT NULL AND NEW.submission_started_at IS DISTINCT FROM OLD.submission_started_at)
     OR (OLD.payment_id IS NOT NULL AND NEW.payment_id IS DISTINCT FROM OLD.payment_id)
     OR (OLD.attempt_id IS NOT NULL AND NEW.attempt_id IS DISTINCT FROM OLD.attempt_id)
     OR (OLD.state IN ('trial','paid','failed','review') AND NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'Customer subscription cycle identity and outcome are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END; $$;
CREATE INDEX IF NOT EXISTS mulch_customer_subscriptions_trial_due
  ON mulch_customer_subscriptions(next_renewal_at,id) WHERE state='trialing';
INSERT INTO mulch_schema_migrations(version) VALUES(21) ON CONFLICT(version) DO NOTHING;
COMMIT;
