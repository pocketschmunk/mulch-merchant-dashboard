BEGIN;
-- Explicit installation only; this migration approves no merchant and changes no payment switches.
CREATE TABLE IF NOT EXISTS mulch_merchant_payment_authorizations (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  shop_id text NOT NULL CHECK (shop_id ~ '^gid://shopify/Shop/[1-9][0-9]{0,19}$'),
  shop_domain text NOT NULL CHECK (shop_domain ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$'),
  parent_account_id text NOT NULL CHECK (parent_account_id ~ '^biz_[A-Za-z0-9]{1,100}$'),
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id<>parent_account_id),
  product_id text NOT NULL CHECK (product_id ~ '^prod_[A-Za-z0-9]{1,100}$'),
  review_id uuid NOT NULL REFERENCES mulch_shopper_checkout_reviews(id) ON DELETE RESTRICT,
  shipping_resource_id uuid REFERENCES mulch_app_resources(id) ON DELETE RESTRICT,
  shipping_version integer CHECK (shipping_version>0),
  scopes text[] NOT NULL CHECK (cardinality(scopes) BETWEEN 1 AND 4
    AND scopes <@ ARRAY['one_time','subscription','upsell','retention']::text[]
    AND array_position(scopes,NULL) IS NULL
    AND cardinality(scopes)=('one_time'=ANY(scopes))::int+('subscription'=ANY(scopes))::int
      +('upsell'=ANY(scopes))::int+('retention'=ANY(scopes))::int),
  mode text NOT NULL CHECK (mode IN ('verification','live')),
  currency text NOT NULL DEFAULT 'usd' CHECK (currency='usd'),
  approval_reference text NOT NULL CHECK (length(btrim(approval_reference)) BETWEEN 1 AND 200
    AND approval_reference !~ '[[:cntrl:]]'),
  approved_by uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  expires_at timestamptz NOT NULL CHECK (isfinite(expires_at)),
  max_gross_minor bigint NOT NULL CHECK (max_gross_minor>0),
  max_payments integer NOT NULL CHECK (max_payments BETWEEN 1 AND 100000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz CHECK (isfinite(revoked_at) AND revoked_at>=created_at),
  UNIQUE(id,store_id),
  CHECK ((shipping_resource_id IS NULL)=(shipping_version IS NULL)),
  CHECK (expires_at>created_at)
);
CREATE UNIQUE INDEX IF NOT EXISTS mulch_payment_authorization_one_current
  ON mulch_merchant_payment_authorizations(store_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS mulch_payment_authorization_history
  ON mulch_merchant_payment_authorizations(store_id,created_at DESC);
CREATE TABLE IF NOT EXISTS mulch_merchant_payment_reservations (
  attempt_id uuid PRIMARY KEY REFERENCES mulch_fee_attempts(id) ON DELETE RESTRICT,
  grant_id uuid NOT NULL,
  store_id uuid NOT NULL,
  operation text NOT NULL CHECK (operation IN ('one_time','subscription','upsell','retention')),
  gross_minor bigint NOT NULL CHECK (gross_minor>0),
  reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(grant_id,store_id) REFERENCES mulch_merchant_payment_authorizations(id,store_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS mulch_payment_reservation_grant ON mulch_merchant_payment_reservations(grant_id);
CREATE OR REPLACE FUNCTION mulch_payment_authorization_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'Payment approval history is permanent' USING ERRCODE='23514';
  END IF;
  IF (to_jsonb(NEW)-'revoked_at') IS DISTINCT FROM (to_jsonb(OLD)-'revoked_at')
    OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
    RAISE EXCEPTION 'Payment approval can only be revoked, never reassigned or renewed' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS mulch_payment_authorization_immutable ON mulch_merchant_payment_authorizations;
CREATE TRIGGER mulch_payment_authorization_immutable BEFORE UPDATE OR DELETE ON mulch_merchant_payment_authorizations
  FOR EACH ROW EXECUTE FUNCTION mulch_payment_authorization_immutable();
CREATE OR REPLACE FUNCTION mulch_payment_reservation_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE approval mulch_merchant_payment_authorizations%ROWTYPE;
DECLARE used_gross numeric;
DECLARE used_count bigint;
BEGIN
  IF TG_OP<>'INSERT' THEN
    RAISE EXCEPTION 'Payment budget receipts are permanent' USING ERRCODE='23514';
  END IF;
  SELECT * INTO approval FROM mulch_merchant_payment_authorizations WHERE id=NEW.grant_id AND store_id=NEW.store_id FOR UPDATE;
  IF NOT FOUND OR approval.revoked_at IS NOT NULL OR approval.expires_at<=clock_timestamp()
    OR NOT (NEW.operation=ANY(approval.scopes)) THEN
    RAISE EXCEPTION 'Payment approval is not current for this operation' USING ERRCODE='23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM mulch_fee_attempts WHERE id=NEW.attempt_id AND store_id=NEW.store_id::text
    AND (gross_minor IS NULL OR gross_minor=NEW.gross_minor)) THEN
    RAISE EXCEPTION 'Payment receipt must bind the original store attempt' USING ERRCODE='23514';
  END IF;
  SELECT COALESCE(sum(gross_minor),0),count(*) INTO used_gross,used_count
    FROM mulch_merchant_payment_reservations WHERE grant_id=NEW.grant_id;
  IF used_gross+NEW.gross_minor>approval.max_gross_minor OR used_count>=approval.max_payments THEN
    RAISE EXCEPTION 'Payment approval budget exhausted' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS mulch_payment_reservation_immutable ON mulch_merchant_payment_reservations;
CREATE TRIGGER mulch_payment_reservation_immutable BEFORE INSERT OR UPDATE OR DELETE ON mulch_merchant_payment_reservations
  FOR EACH ROW EXECUTE FUNCTION mulch_payment_reservation_immutable();
INSERT INTO mulch_schema_migrations(version) VALUES(30) ON CONFLICT(version) DO NOTHING;
COMMIT;
