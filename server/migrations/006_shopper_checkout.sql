BEGIN;
-- Explicit installer only. Dashboard boot must not run this migration.
CREATE OR REPLACE FUNCTION mulch_shopper_variant_ids_valid(ids text[]) RETURNS boolean
  LANGUAGE sql IMMUTABLE STRICT AS $$
  SELECT cardinality(ids) BETWEEN 1 AND 100
    AND NOT EXISTS (SELECT 1 FROM unnest(ids) AS v WHERE v IS NULL OR v !~ '^gid://shopify/ProductVariant/[1-9][0-9]{0,19}$')
    AND cardinality(ids)=(SELECT count(DISTINCT v) FROM unnest(ids) AS v)
$$;
CREATE TABLE IF NOT EXISTS mulch_shopper_checkout_reviews (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  shop_domain text NOT NULL CHECK (shop_domain ~ '^[a-z0-9][a-z0-9-]*\.myshopify\.com$'),
  shop_id text NOT NULL CHECK (shop_id ~ '^gid://shopify/Shop/[1-9][0-9]*$'),
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id<>'biz_9mMz04b8KEJcd7'),
  product_id text NOT NULL CHECK (product_id ~ '^prod_[A-Za-z0-9]{1,100}$'),
  tax_code_id text NOT NULL CHECK (length(tax_code_id) BETWEEN 1 AND 200),
  tax_mode text NOT NULL CHECK (tax_mode IN ('inclusive','exclusive')),
  allowed_variants text[] NOT NULL CHECK (mulch_shopper_variant_ids_valid(allowed_variants)),
  shipping_resource_id uuid REFERENCES mulch_app_resources(id) ON DELETE RESTRICT,
  shipping_version integer CHECK (shipping_version>0),
  expires_at timestamptz NOT NULL,
  approved_by uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((shipping_resource_id IS NULL)=(shipping_version IS NULL)),
  CHECK (expires_at>created_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS mulch_shopper_review_one_enabled ON mulch_shopper_checkout_reviews(store_id) WHERE enabled;
CREATE TABLE IF NOT EXISTS mulch_shopper_checkouts (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  request_id uuid NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  capability_hash text NOT NULL CHECK (capability_hash ~ '^[a-f0-9]{64}$'),
  capability_expires_at timestamptz NOT NULL,
  provider text NOT NULL CHECK (provider='whop'),
  environment text NOT NULL CHECK (environment='production'),
  parent_account_id text NOT NULL CHECK (parent_account_id='biz_9mMz04b8KEJcd7'),
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id<>parent_account_id),
  product_id text NOT NULL CHECK (product_id ~ '^prod_[A-Za-z0-9]{1,100}$'),
  api_date text NOT NULL CHECK (api_date='2026-11-23-3'),
  payload_version integer NOT NULL CHECK (payload_version=1),
  shop_id text NOT NULL CHECK (shop_id ~ '^gid://shopify/Shop/[1-9][0-9]*$'),
  review_id uuid NOT NULL REFERENCES mulch_shopper_checkout_reviews(id) ON DELETE RESTRICT,
  review_hash text NOT NULL CHECK (review_hash ~ '^[a-f0-9]{64}$'),
  binding_hash text NOT NULL CHECK (binding_hash ~ '^[a-f0-9]{64}$'),
  cart_hash text NOT NULL CHECK (cart_hash ~ '^[a-f0-9]{64}$'),
  config_hash text NOT NULL CHECK (config_hash ~ '^[a-f0-9]{64}$'),
  price_minor bigint NOT NULL CHECK (price_minor>0),
  gross_minor bigint NOT NULL CHECK (gross_minor>0),
  tax_minor bigint NOT NULL CHECK (tax_minor>=0 AND tax_minor<=gross_minor),
  tax_mode text NOT NULL CHECK (tax_mode IN ('inclusive','exclusive')),
  summary jsonb NOT NULL CHECK (jsonb_typeof(summary)='object' AND octet_length(summary::text)<=16000),
  snapshot_ciphertext text NOT NULL CHECK (octet_length(snapshot_ciphertext)<=150000),
  engine_input_ciphertext text CHECK (octet_length(engine_input_ciphertext)<=150000),
  command_hash text CHECK (command_hash ~ '^[a-f0-9]{64}$'),
  action_ciphertext text CHECK (octet_length(action_ciphertext)<=20000),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(store_id,request_id),
  CHECK (gross_minor=price_minor+CASE WHEN tax_mode='exclusive' THEN tax_minor ELSE 0 END),
  CHECK ((engine_input_ciphertext IS NULL)=(command_hash IS NULL)),
  CHECK (expires_at>created_at AND expires_at<=created_at+interval '15 minutes'),
  CHECK (capability_expires_at>=expires_at AND capability_expires_at<=created_at+interval '7 days')
);
CREATE INDEX IF NOT EXISTS mulch_shopper_checkouts_store ON mulch_shopper_checkouts(store_id,created_at);
CREATE TABLE IF NOT EXISTS mulch_shopper_rate_limits (
  key_hash text NOT NULL CHECK (key_hash ~ '^[a-f0-9]{64}$'),
  window_start bigint NOT NULL,
  hits integer NOT NULL CHECK (hits>0),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY(key_hash,window_start)
);
CREATE INDEX IF NOT EXISTS mulch_shopper_rate_limits_expiry ON mulch_shopper_rate_limits(expires_at);
CREATE OR REPLACE FUNCTION mulch_shopper_checkout_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'Shopper checkout identity is permanent' USING ERRCODE='23514';
  END IF;
  IF (to_jsonb(NEW)-ARRAY['engine_input_ciphertext','command_hash','action_ciphertext','updated_at'])
      IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['engine_input_ciphertext','command_hash','action_ciphertext','updated_at'])
    OR (OLD.engine_input_ciphertext IS NOT NULL AND NEW.engine_input_ciphertext IS DISTINCT FROM OLD.engine_input_ciphertext)
    OR (OLD.command_hash IS NOT NULL AND NEW.command_hash IS DISTINCT FROM OLD.command_hash) THEN
    RAISE EXCEPTION 'Shopper checkout and original payment command are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS mulch_shopper_checkout_immutable ON mulch_shopper_checkouts;
CREATE TRIGGER mulch_shopper_checkout_immutable BEFORE UPDATE OR DELETE ON mulch_shopper_checkouts
  FOR EACH ROW EXECUTE FUNCTION mulch_shopper_checkout_immutable();
-- Revocation is allowed; review evidence itself cannot silently be rewritten.
CREATE OR REPLACE FUNCTION mulch_shopper_review_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' OR (to_jsonb(NEW)-'enabled') IS DISTINCT FROM (to_jsonb(OLD)-'enabled') THEN
    RAISE EXCEPTION 'Create new review evidence instead of editing approval identity' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS mulch_shopper_review_immutable ON mulch_shopper_checkout_reviews;
CREATE TRIGGER mulch_shopper_review_immutable BEFORE UPDATE OR DELETE ON mulch_shopper_checkout_reviews
  FOR EACH ROW EXECUTE FUNCTION mulch_shopper_review_immutable();
INSERT INTO mulch_schema_migrations(version) VALUES(6) ON CONFLICT(version) DO NOTHING;
COMMIT;
