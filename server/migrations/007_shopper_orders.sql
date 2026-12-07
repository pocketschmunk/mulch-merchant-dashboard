BEGIN;
-- Explicit operator installation only. No startup migration and no ledger updates.
CREATE TABLE IF NOT EXISTS mulch_shopper_orders (
  checkout_id uuid PRIMARY KEY REFERENCES mulch_shopper_checkouts(id) ON DELETE RESTRICT,
  attempt_id uuid NOT NULL UNIQUE REFERENCES mulch_fee_attempts(id) ON DELETE RESTRICT,
  payment_id text NOT NULL UNIQUE CHECK (payment_id ~ '^pay_[A-Za-z0-9]{1,100}$'),
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  shop_domain text NOT NULL CHECK (shop_domain ~ '^[a-z0-9][a-z0-9-]*\.myshopify\.com$'),
  shop_id text NOT NULL CHECK (shop_id ~ '^gid://shopify/Shop/[1-9][0-9]*$'),
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$'),
  checkout_tag text NOT NULL UNIQUE CHECK (checkout_tag='mulch-checkout-' || checkout_id::text),
  payload_hash text NOT NULL CHECK (payload_hash ~ '^[a-f0-9]{64}$'),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','submitting','unknown','recorded','review','blocked')),
  issue text CHECK (issue IN ('capture_pending','capture_review','identity_mismatch','snapshot_mismatch','refund_review',
    'native_access_unavailable','native_lookup_unavailable','native_lookup_ambiguous','native_proof_mismatch',
    'native_outcome_unknown','native_rejected','development_store_blocked','native_identity_mismatch')),
  write_started_at timestamptz,
  shopify_order_id text CHECK (shopify_order_id ~ '^gid://shopify/Order/[1-9][0-9]*$'),
  shopify_order_name text CHECK (shopify_order_name ~ '^#[0-9]{1,30}$'),
  recorded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(shop_id,shopify_order_id),
  CHECK ((shopify_order_id IS NULL)=(recorded_at IS NULL)),
  CHECK (state<>'recorded' OR (shopify_order_id IS NOT NULL AND issue IS NULL)),
  CHECK (state NOT IN ('submitting','unknown') OR write_started_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS mulch_shopper_orders_store ON mulch_shopper_orders(store_id,created_at);
CREATE OR REPLACE FUNCTION mulch_shopper_order_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'Shopper order identity is permanent' USING ERRCODE='23514';
  END IF;
  IF (to_jsonb(NEW)-ARRAY['state','issue','write_started_at','shopify_order_id','shopify_order_name','recorded_at','updated_at'])
      IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['state','issue','write_started_at','shopify_order_id','shopify_order_name','recorded_at','updated_at'])
    OR (OLD.write_started_at IS NOT NULL AND NEW.write_started_at IS DISTINCT FROM OLD.write_started_at)
    OR (OLD.shopify_order_id IS NOT NULL AND (NEW.shopify_order_id IS DISTINCT FROM OLD.shopify_order_id
      OR NEW.shopify_order_name IS DISTINCT FROM OLD.shopify_order_name OR NEW.recorded_at IS DISTINCT FROM OLD.recorded_at)) THEN
    RAISE EXCEPTION 'Original shopper order binding and write marker are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS mulch_shopper_order_immutable ON mulch_shopper_orders;
CREATE TRIGGER mulch_shopper_order_immutable BEFORE UPDATE OR DELETE ON mulch_shopper_orders
  FOR EACH ROW EXECUTE FUNCTION mulch_shopper_order_immutable();
INSERT INTO mulch_schema_migrations(version) VALUES(7) ON CONFLICT(version) DO NOTHING;
COMMIT;
