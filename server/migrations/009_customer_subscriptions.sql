BEGIN;
-- Operator-installed only. No startup migration, provider calls, access grants or ledger resets.
CREATE TABLE IF NOT EXISTS mulch_customer_subscriptions (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL,
  request_id uuid NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  offer_id uuid NOT NULL,
  offer_version integer NOT NULL CHECK (offer_version>0),
  initial_checkout_id uuid NOT NULL UNIQUE REFERENCES mulch_shopper_checkouts(id) ON DELETE RESTRICT,
  provider text NOT NULL CHECK (provider='whop'),
  environment text NOT NULL CHECK (environment='production'),
  api_date text NOT NULL,
  parent_account_id text NOT NULL CHECK (parent_account_id='biz_9mMz04b8KEJcd7'),
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id<>parent_account_id),
  shop_id text NOT NULL CHECK (shop_id ~ '^gid://shopify/Shop/[1-9][0-9]*$'),
  shop_domain text NOT NULL,
  product_id text NOT NULL CHECK (product_id ~ '^prod_[A-Za-z0-9]{1,100}$'),
  customer_subject text NOT NULL CHECK (customer_subject ~ '^user_[A-Za-z0-9]{1,100}$'),
  member_id text NOT NULL CHECK (member_id ~ '^mber_[A-Za-z0-9]{1,100}$'),
  setup_intent_id text NOT NULL UNIQUE CHECK (setup_intent_id ~ '^sint_[A-Za-z0-9]{1,100}$'),
  payment_method_id text NOT NULL CHECK (payment_method_id ~ '^payt_[A-Za-z0-9]{1,100}$'),
  terms jsonb NOT NULL CHECK (jsonb_typeof(terms)='object'),
  terms_hash text NOT NULL CHECK (terms_hash ~ '^[a-f0-9]{64}$'),
  snapshot_ciphertext text NOT NULL,
  accepted_at timestamptz NOT NULL,
  state text NOT NULL DEFAULT 'enrolled' CHECK (state IN ('enrolled','active','paused','canceling','canceled','failed','review')),
  current_cycle integer NOT NULL DEFAULT 0 CHECK (current_cycle BETWEEN 0 AND 120),
  next_renewal_at timestamptz,
  canceled_at timestamptz,
  issue text CHECK (issue IN ('payment_failed','outcome_unknown','payment_review','renewal_terms_changed','renewal_authority_unavailable','missed_renewal_window','cycle_limit','reconciliation_exhausted','identity_mismatch')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(store_id,customer_subject,request_id)
);
CREATE TABLE IF NOT EXISTS mulch_customer_subscription_cycles (
  id uuid PRIMARY KEY,
  subscription_id uuid NOT NULL REFERENCES mulch_customer_subscriptions(id) ON DELETE RESTRICT,
  cycle_number integer NOT NULL CHECK (cycle_number BETWEEN 0 AND 120),
  due_at timestamptz NOT NULL,
  checkout_id uuid UNIQUE REFERENCES mulch_shopper_checkouts(id) ON DELETE RESTRICT,
  submission_started_at timestamptz,
  payment_id text UNIQUE CHECK (payment_id ~ '^pay_[A-Za-z0-9]{1,100}$'),
  attempt_id uuid UNIQUE REFERENCES mulch_fee_attempts(id) ON DELETE RESTRICT,
  state text NOT NULL DEFAULT 'planned' CHECK (state IN ('planned','submitting','pending','unknown','paid','failed','review')),
  reconcile_count integer NOT NULL DEFAULT 0 CHECK (reconcile_count BETWEEN 0 AND 12),
  next_check_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(subscription_id,cycle_number),
  CHECK (state<>'paid' OR (payment_id IS NOT NULL AND attempt_id IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS mulch_customer_subscriptions_due ON mulch_customer_subscriptions(next_renewal_at,id) WHERE state='active';
CREATE INDEX IF NOT EXISTS mulch_customer_subscription_cycles_pending ON mulch_customer_subscription_cycles(next_check_at,id) WHERE state IN ('submitting','pending','unknown');
CREATE OR REPLACE FUNCTION mulch_customer_subscriptions_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Customer subscription identity is permanent' USING ERRCODE='23514'; END IF;
  IF (to_jsonb(NEW)-ARRAY['state','current_cycle','next_renewal_at','canceled_at','issue','updated_at']) IS DISTINCT FROM
     (to_jsonb(OLD)-ARRAY['state','current_cycle','next_renewal_at','canceled_at','issue','updated_at'])
     OR NEW.current_cycle<OLD.current_cycle
     OR (OLD.canceled_at IS NOT NULL AND NEW.canceled_at IS DISTINCT FROM OLD.canceled_at)
     OR (OLD.state IN ('canceled','failed','review') AND NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'Customer subscription terms and terminal state are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END; $$;
DROP TRIGGER IF EXISTS mulch_customer_subscriptions_immutable ON mulch_customer_subscriptions;
CREATE TRIGGER mulch_customer_subscriptions_immutable BEFORE UPDATE OR DELETE ON mulch_customer_subscriptions FOR EACH ROW EXECUTE FUNCTION mulch_customer_subscriptions_immutable();
CREATE OR REPLACE FUNCTION mulch_customer_subscription_cycles_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Customer subscription cycle is permanent' USING ERRCODE='23514'; END IF;
  IF NEW.id<>OLD.id OR NEW.subscription_id<>OLD.subscription_id OR NEW.cycle_number<>OLD.cycle_number OR NEW.due_at<>OLD.due_at
     OR NEW.created_at<>OLD.created_at OR NEW.reconcile_count<OLD.reconcile_count
     OR (OLD.checkout_id IS NOT NULL AND NEW.checkout_id IS DISTINCT FROM OLD.checkout_id)
     OR (OLD.submission_started_at IS NOT NULL AND NEW.submission_started_at IS DISTINCT FROM OLD.submission_started_at)
     OR (OLD.payment_id IS NOT NULL AND NEW.payment_id IS DISTINCT FROM OLD.payment_id)
     OR (OLD.attempt_id IS NOT NULL AND NEW.attempt_id IS DISTINCT FROM OLD.attempt_id)
     OR (OLD.state IN ('paid','failed','review') AND NEW IS DISTINCT FROM OLD) THEN
    RAISE EXCEPTION 'Customer subscription cycle identity and outcome are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END; $$;
DROP TRIGGER IF EXISTS mulch_customer_subscription_cycles_immutable ON mulch_customer_subscription_cycles;
CREATE TRIGGER mulch_customer_subscription_cycles_immutable BEFORE UPDATE OR DELETE ON mulch_customer_subscription_cycles FOR EACH ROW EXECUTE FUNCTION mulch_customer_subscription_cycles_immutable();
INSERT INTO mulch_schema_migrations(version) VALUES(9) ON CONFLICT(version) DO NOTHING;
COMMIT;
