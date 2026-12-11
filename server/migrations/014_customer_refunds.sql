BEGIN;
-- Operator-installed only; never run by application startup. Depends on 007.
-- This table records already-issued Whop refunds. It grants no provider/API rights.
CREATE TABLE IF NOT EXISTS mulch_customer_refunds (
  refund_id text PRIMARY KEY CHECK (refund_id ~ '^rf_[A-Za-z0-9]{1,100}$'),
  attempt_id uuid NOT NULL REFERENCES mulch_fee_attempts(id) ON DELETE RESTRICT,
  checkout_id uuid NOT NULL REFERENCES mulch_shopper_orders(checkout_id) ON DELETE RESTRICT,
  payment_id text NOT NULL CHECK (payment_id ~ '^pay_[A-Za-z0-9]{1,100}$'),
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$'),
  shop_id text NOT NULL CHECK (shop_id ~ '^gid://shopify/Shop/[1-9][0-9]{0,31}$'),
  shop_domain text NOT NULL CHECK (shop_domain ~ '^[a-z0-9][a-z0-9-]*\.myshopify\.com$'),
  shopify_order_id text NOT NULL CHECK (shopify_order_id ~ '^gid://shopify/Order/[1-9][0-9]{0,31}$'),
  original_transaction_id text NOT NULL CHECK (original_transaction_id ~ '^gid://shopify/OrderTransaction/[1-9][0-9]{0,31}$'),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL CHECK (currency='usd'),
  inventory_policy text NOT NULL DEFAULT 'no_restock' CHECK (inventory_policy='no_restock'),
  allocations jsonb NOT NULL CHECK (jsonb_typeof(allocations)='object'
    AND allocations ?& ARRAY['lines','goodsMinor','taxMinor','shippingMinor','otherMinor']
    AND jsonb_typeof(allocations->'lines')='array'),
  native_payload jsonb NOT NULL CHECK (jsonb_typeof(native_payload)='object'
    AND native_payload ?& ARRAY['input','key'] AND jsonb_typeof(native_payload->'input')='object'
    AND native_payload->'input' ?& ARRAY['orderId','currency','notify','allowOverRefunding','note','refundLineItems','transactions']
    AND native_payload->'input'->>'orderId'=shopify_order_id
    AND native_payload->'input'->>'currency'='USD'
    AND jsonb_typeof(native_payload->'input'->'refundLineItems')='array'
    AND native_payload->'input'->'transactions'='[]'::jsonb
    AND native_payload->'input'->>'notify'='false'
    AND native_payload->'input'->>'allowOverRefunding'='false'),
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','submitting','unknown','recorded','review')),
  issue text CHECK (issue IN ('native_outcome_unknown','native_rejected','native_proof_mismatch')),
  write_started_at timestamptz,
  shopify_refund_id text CHECK (shopify_refund_id ~ '^gid://shopify/Refund/[1-9][0-9]{0,31}$'),
  recorded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(shop_id,shopify_refund_id),
  CHECK ((shopify_refund_id IS NULL)=(recorded_at IS NULL)),
  CHECK (state<>'recorded' OR (shopify_refund_id IS NOT NULL AND issue IS NULL)),
  CHECK (state NOT IN ('submitting','unknown') OR write_started_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS mulch_customer_refunds_store ON mulch_customer_refunds(store_id,created_at,refund_id);
CREATE INDEX IF NOT EXISTS mulch_customer_refunds_attempt ON mulch_customer_refunds(attempt_id,refund_id);
CREATE OR REPLACE FUNCTION mulch_customer_refund_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'Customer refund accounting identity is permanent' USING ERRCODE='23514';
  END IF;
  IF (to_jsonb(NEW)-ARRAY['state','issue','write_started_at','shopify_refund_id','recorded_at','updated_at'])
    IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['state','issue','write_started_at','shopify_refund_id','recorded_at','updated_at'])
    OR (OLD.write_started_at IS NOT NULL AND NEW.write_started_at IS DISTINCT FROM OLD.write_started_at)
    OR (OLD.shopify_refund_id IS NOT NULL AND (NEW.shopify_refund_id IS DISTINCT FROM OLD.shopify_refund_id
      OR NEW.recorded_at IS DISTINCT FROM OLD.recorded_at)) THEN
    RAISE EXCEPTION 'Customer refund binding, allocation and submission marker are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='mulch_customer_refunds'::regclass
    AND tgname='mulch_customer_refund_immutable' AND NOT tgisinternal) THEN
    CREATE TRIGGER mulch_customer_refund_immutable BEFORE UPDATE OR DELETE ON mulch_customer_refunds
      FOR EACH ROW EXECUTE FUNCTION mulch_customer_refund_immutable();
  END IF;
END $$;
INSERT INTO mulch_schema_migrations(version) VALUES(14) ON CONFLICT(version) DO NOTHING;
COMMIT;
