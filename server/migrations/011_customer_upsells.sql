BEGIN;
-- Explicit authorized installer only. Startup/controller code never executes DDL.
-- No existing table, privilege, fee engine, completion queue or provider binding is changed.
CREATE TABLE IF NOT EXISTS mulch_customer_upsell_publications (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  shop_domain text NOT NULL CHECK (shop_domain ~ '^[a-z0-9][a-z0-9-]*\.myshopify\.com$'),
  shop_id text NOT NULL CHECK (shop_id ~ '^gid://shopify/Shop/[1-9][0-9]*$'),
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id<>'biz_9mMz04b8KEJcd7'),
  kind text NOT NULL CHECK (kind IN ('post_purchase','retention')),
  offer_id uuid NOT NULL REFERENCES mulch_app_resources(id) ON DELETE RESTRICT,
  offer_version integer NOT NULL CHECK (offer_version>0),
  config_hash text NOT NULL CHECK (config_hash ~ '^[a-f0-9]{64}$'),
  terms jsonb NOT NULL CHECK (jsonb_typeof(terms)='object' AND octet_length(terms::text)<=16000),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(store_id,offer_id,offer_version),
  CHECK ((kind='post_purchase' AND terms ?& ARRAY['discountPercent','productId','variantId','quantity','unitPriceMinor','title'] AND terms->>'discountPercent'='0'
      AND terms->>'productId' ~ '^gid://shopify/Product/[1-9][0-9]{0,19}$'
      AND terms->>'variantId' ~ '^gid://shopify/ProductVariant/[1-9][0-9]{0,19}$'
      AND terms->>'quantity' ~ '^([1-9]|1[0-9]|20)$'
      AND terms->>'unitPriceMinor' ~ '^[1-9][0-9]{0,15}$')
    OR (kind='retention' AND terms ?& ARRAY['discountPercent','title'] AND terms->>'discountPercent' ~ '^([1-9]|[1-8][0-9]|90)$'))
);
CREATE TABLE IF NOT EXISTS mulch_customer_upsell_acceptances (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  shop_domain text NOT NULL CHECK (shop_domain ~ '^[a-z0-9][a-z0-9-]*\.myshopify\.com$'),
  shop_id text NOT NULL CHECK (shop_id ~ '^gid://shopify/Shop/[1-9][0-9]*$'),
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id<>'biz_9mMz04b8KEJcd7'),
  kind text NOT NULL CHECK (kind IN ('post_purchase','retention')),
  source_id uuid NOT NULL,
  offer_id uuid NOT NULL REFERENCES mulch_app_resources(id) ON DELETE RESTRICT,
  publication_id uuid NOT NULL REFERENCES mulch_customer_upsell_publications(id) ON DELETE RESTRICT,
  offer_version integer NOT NULL CHECK (offer_version>0),
  capability_hash text NOT NULL CHECK (capability_hash ~ '^[a-f0-9]{64}$'),
  capability_expires_at timestamptz NOT NULL,
  child_checkout_id uuid UNIQUE REFERENCES mulch_shopper_checkouts(id) ON DELETE RESTRICT,
  prepared_ciphertext text CHECK (octet_length(prepared_ciphertext)<=150000),
  consent_hash text CHECK (consent_hash ~ '^[a-f0-9]{64}$'),
  confirmation_token_hash text CHECK (confirmation_token_hash ~ '^[a-f0-9]{64}$'),
  accepted_at timestamptz,
  submission_started_at timestamptz,
  state text NOT NULL DEFAULT 'preparing' CHECK (state IN ('preparing','prepared','submitting','pending','unknown','review','failed','succeeded')),
  result jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(result)='object' AND octet_length(result::text)<=16000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- One original/intent + offer can never mint a second charge, even after a resource edit.
  UNIQUE(kind,source_id,offer_id),
  CHECK (capability_expires_at>created_at AND capability_expires_at<=created_at+interval '15 minutes'),
  CHECK (kind<>'retention' OR (child_checkout_id IS NULL AND confirmation_token_hash IS NULL)),
  CHECK (state='preparing' OR prepared_ciphertext IS NOT NULL),
  CHECK (kind<>'post_purchase' OR state='preparing' OR child_checkout_id IS NOT NULL),
  CHECK ((accepted_at IS NULL)=(consent_hash IS NULL) AND (accepted_at IS NULL)=(submission_started_at IS NULL)),
  CHECK (kind<>'post_purchase' OR (submission_started_at IS NULL)=(confirmation_token_hash IS NULL))
);
CREATE INDEX IF NOT EXISTS mulch_customer_upsell_acceptance_store ON mulch_customer_upsell_acceptances(store_id,created_at);
CREATE TABLE IF NOT EXISTS mulch_customer_upsell_rate_limits (
  key_hash text NOT NULL CHECK (key_hash ~ '^[a-f0-9]{64}$'),
  window_start bigint NOT NULL,
  hits integer NOT NULL CHECK (hits>0),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY(key_hash,window_start)
);
CREATE INDEX IF NOT EXISTS mulch_customer_upsell_rate_limits_expiry ON mulch_customer_upsell_rate_limits(expires_at);
CREATE OR REPLACE FUNCTION mulch_customer_upsell_publication_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'Customer offer publication identity is permanent' USING ERRCODE='23514';
  END IF;
  IF (to_jsonb(NEW)-'enabled') IS DISTINCT FROM (to_jsonb(OLD)-'enabled') OR (NOT OLD.enabled AND NEW.enabled) THEN
    RAISE EXCEPTION 'Publish a new resource version; revoked publication cannot be reenabled' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION mulch_customer_upsell_acceptance_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'Customer acceptance identity is permanent' USING ERRCODE='23514';
  END IF;
  IF (to_jsonb(NEW)-ARRAY['child_checkout_id','prepared_ciphertext','consent_hash','confirmation_token_hash','accepted_at','submission_started_at','state','result','updated_at'])
      IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['child_checkout_id','prepared_ciphertext','consent_hash','confirmation_token_hash','accepted_at','submission_started_at','state','result','updated_at'])
    OR (OLD.child_checkout_id IS NOT NULL AND NEW.child_checkout_id IS DISTINCT FROM OLD.child_checkout_id)
    OR (OLD.prepared_ciphertext IS NOT NULL AND NEW.prepared_ciphertext IS DISTINCT FROM OLD.prepared_ciphertext)
    OR (OLD.consent_hash IS NOT NULL AND NEW.consent_hash IS DISTINCT FROM OLD.consent_hash)
    OR (OLD.confirmation_token_hash IS NOT NULL AND NEW.confirmation_token_hash IS DISTINCT FROM OLD.confirmation_token_hash)
    OR (OLD.accepted_at IS NOT NULL AND NEW.accepted_at IS DISTINCT FROM OLD.accepted_at)
    OR (OLD.submission_started_at IS NOT NULL AND NEW.submission_started_at IS DISTINCT FROM OLD.submission_started_at)
    OR (OLD.state IN ('succeeded','failed','review') AND NEW.state<>OLD.state) THEN
    RAISE EXCEPTION 'Original acceptance, consent and submission marker are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='mulch_customer_upsell_publication_immutable' AND tgrelid='mulch_customer_upsell_publications'::regclass) THEN
    CREATE TRIGGER mulch_customer_upsell_publication_immutable BEFORE UPDATE OR DELETE ON mulch_customer_upsell_publications
      FOR EACH ROW EXECUTE FUNCTION mulch_customer_upsell_publication_immutable();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='mulch_customer_upsell_acceptance_immutable' AND tgrelid='mulch_customer_upsell_acceptances'::regclass) THEN
    CREATE TRIGGER mulch_customer_upsell_acceptance_immutable BEFORE UPDATE OR DELETE ON mulch_customer_upsell_acceptances
      FOR EACH ROW EXECUTE FUNCTION mulch_customer_upsell_acceptance_immutable();
  END IF;
END $$;
INSERT INTO mulch_schema_migrations(version) VALUES(11) ON CONFLICT(version) DO NOTHING;
COMMIT;
