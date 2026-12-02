BEGIN;
-- Fake-money sandbox accounting only. No production fee or analytics writes.
-- The one authorized additive cart column defaults every existing root cart to its old flow.
ALTER TABLE mulch_sandbox_cart_checkouts ADD COLUMN IF NOT EXISTS payment_flow text NOT NULL DEFAULT 'parent-v1';
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='mulch_sandbox_cart_payment_flow_check' AND conrelid='mulch_sandbox_cart_checkouts'::regclass) THEN
    ALTER TABLE mulch_sandbox_cart_checkouts ADD CONSTRAINT mulch_sandbox_cart_payment_flow_check CHECK (payment_flow IN ('parent-v1','merchant-v1'));
  END IF;
END $$;
CREATE OR REPLACE FUNCTION mulch_sandbox_cart_payment_flow_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.payment_flow IS DISTINCT FROM OLD.payment_flow THEN
    RAISE EXCEPTION 'Sandbox cart payment flow is permanently immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='mulch_sandbox_cart_payment_flow_immutable' AND tgrelid='mulch_sandbox_cart_checkouts'::regclass) THEN
    CREATE TRIGGER mulch_sandbox_cart_payment_flow_immutable BEFORE UPDATE ON mulch_sandbox_cart_checkouts FOR EACH ROW EXECUTE FUNCTION mulch_sandbox_cart_payment_flow_immutable();
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS mulch_sandbox_cart_fee_stores (
  store_id uuid PRIMARY KEY REFERENCES mulch_app_stores(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE CASCADE,
  account_id text NOT NULL UNIQUE CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id NOT IN ('biz_ErfFBxmtTYn871','biz_9mMz04b8KEJcd7')),
  parent_account_id text NOT NULL CHECK (parent_account_id='biz_ErfFBxmtTYn871'),
  lifetime_minor bigint NOT NULL DEFAULT 0 CHECK (lifetime_minor >= 0),
  earned_bp integer NOT NULL DEFAULT 280 CHECK (earned_bp IN (280,150,50)),
  -- References the existing cart, not the fee table: deliberately noncircular.
  pending_checkout_id uuid REFERENCES mulch_sandbox_cart_checkouts(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (store_id,owner_id,account_id,parent_account_id),
  FOREIGN KEY (store_id,owner_id) REFERENCES mulch_sandbox_merchant_accounts(store_id,owner_id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS mulch_sandbox_cart_fees (
  checkout_id uuid PRIMARY KEY REFERENCES mulch_sandbox_cart_checkouts(id) ON DELETE CASCADE,
  store_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id NOT IN ('biz_ErfFBxmtTYn871','biz_9mMz04b8KEJcd7')),
  parent_account_id text NOT NULL CHECK (parent_account_id='biz_ErfFBxmtTYn871'),
  quote_id uuid NOT NULL,
  quote_hash text NOT NULL CHECK (quote_hash ~ '^[a-f0-9]{64}$'),
  currency_code text NOT NULL DEFAULT 'USD' CHECK (currency_code='USD'),
  gross_minor bigint NOT NULL CHECK (gross_minor BETWEEN 50 AND 50000),
  tax_minor bigint NOT NULL CHECK (tax_minor >= 0 AND tax_minor <= gross_minor),
  fee_minor bigint NOT NULL CHECK (fee_minor > 0 AND fee_minor < gross_minor),
  basis_points integer NOT NULL CHECK (basis_points IN (280,150,50)),
  lifetime_before_minor bigint NOT NULL CHECK (lifetime_before_minor >= 0 AND lifetime_before_minor <= 9223372036854775807 - gross_minor),
  policy_version text NOT NULL CHECK (policy_version='mulch-2026-11-24-280-150-50'),
  payment_id text UNIQUE CHECK (payment_id ~ '^pay_[A-Za-z0-9]{1,128}$'),
  paid_at timestamptz,
  actual_fee_minor bigint CHECK (actual_fee_minor >= 0),
  collected_at timestamptz,
  counted_at timestamptz,
  issue_code text CHECK (issue_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  refunded_minor bigint NOT NULL DEFAULT 0 CHECK (refunded_minor BETWEEN 0 AND gross_minor),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (store_id,owner_id,account_id,parent_account_id) REFERENCES mulch_sandbox_cart_fee_stores(store_id,owner_id,account_id,parent_account_id) ON DELETE CASCADE,
  FOREIGN KEY (quote_id,store_id,owner_id) REFERENCES mulch_sandbox_cart_quotes(id,store_id,owner_id) ON DELETE CASCADE,
  CHECK (fee_minor=(gross_minor * basis_points + 5000) / 10000),
  CHECK ((payment_id IS NULL) = (paid_at IS NULL)),
  CHECK ((payment_id IS NULL) = (counted_at IS NULL)),
  CHECK ((actual_fee_minor IS NULL) = (collected_at IS NULL)),
  CHECK (actual_fee_minor IS NULL OR payment_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS mulch_sandbox_cart_fees_store ON mulch_sandbox_cart_fees(store_id,created_at);

CREATE OR REPLACE FUNCTION mulch_sandbox_cart_fee_store_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF ROW(NEW.store_id,NEW.owner_id,NEW.account_id,NEW.parent_account_id,NEW.created_at)
      IS DISTINCT FROM ROW(OLD.store_id,OLD.owner_id,OLD.account_id,OLD.parent_account_id,OLD.created_at)
      OR NEW.lifetime_minor < OLD.lifetime_minor OR NEW.earned_bp > OLD.earned_bp
      OR (OLD.pending_checkout_id IS NOT NULL AND NEW.pending_checkout_id IS NOT NULL AND NEW.pending_checkout_id <> OLD.pending_checkout_id) THEN
      RAISE EXCEPTION 'Sandbox fee store binding, lifetime and earned tier cannot be reversed or rekeyed' USING ERRCODE='23514';
    END IF;
  END IF;
  IF TG_OP='INSERT' AND NOT EXISTS (SELECT 1 FROM mulch_sandbox_merchant_accounts m WHERE m.store_id=NEW.store_id AND m.owner_id=NEW.owner_id
    AND m.account_id=NEW.account_id AND m.parent_account_id=NEW.parent_account_id AND m.state='bound') THEN
    RAISE EXCEPTION 'Sandbox fee store requires an exact bound child merchant' USING ERRCODE='23514';
  END IF;
  IF NEW.pending_checkout_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM mulch_sandbox_cart_checkouts c
    WHERE c.id=NEW.pending_checkout_id AND c.store_id=NEW.store_id AND c.owner_id=NEW.owner_id AND c.account_id=NEW.account_id) THEN
    RAISE EXCEPTION 'Sandbox pending checkout binding differs' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION mulch_sandbox_cart_fee_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='INSERT' THEN
    IF NOT EXISTS (SELECT 1 FROM mulch_sandbox_cart_checkouts c WHERE c.id=NEW.checkout_id AND c.store_id=NEW.store_id
      AND c.owner_id=NEW.owner_id AND c.account_id=NEW.account_id AND c.quote_id=NEW.quote_id AND c.quote_hash=NEW.quote_hash
      AND c.payment_flow='merchant-v1' AND c.redacted_at IS NULL) THEN
      RAISE EXCEPTION 'Sandbox fee calculation requires the exact cart quote and child binding' USING ERRCODE='23514';
    END IF;
  ELSE
    IF ROW(NEW.checkout_id,NEW.store_id,NEW.owner_id,NEW.account_id,NEW.parent_account_id,NEW.quote_id,NEW.quote_hash,
      NEW.currency_code,NEW.gross_minor,NEW.tax_minor,NEW.fee_minor,NEW.basis_points,NEW.lifetime_before_minor,NEW.policy_version,NEW.created_at)
      IS DISTINCT FROM ROW(OLD.checkout_id,OLD.store_id,OLD.owner_id,OLD.account_id,OLD.parent_account_id,OLD.quote_id,OLD.quote_hash,
      OLD.currency_code,OLD.gross_minor,OLD.tax_minor,OLD.fee_minor,OLD.basis_points,OLD.lifetime_before_minor,OLD.policy_version,OLD.created_at)
      OR (OLD.payment_id IS NOT NULL AND ROW(NEW.payment_id,NEW.paid_at,NEW.counted_at) IS DISTINCT FROM ROW(OLD.payment_id,OLD.paid_at,OLD.counted_at))
      OR (OLD.actual_fee_minor=OLD.fee_minor AND OLD.collected_at IS NOT NULL
        AND ROW(NEW.actual_fee_minor,NEW.collected_at) IS DISTINCT FROM ROW(OLD.actual_fee_minor,OLD.collected_at))
      OR NEW.refunded_minor < OLD.refunded_minor THEN
      RAISE EXCEPTION 'Sandbox fee calculation and captured receipt are immutable' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='mulch_sandbox_cart_fee_store_guard' AND tgrelid='mulch_sandbox_cart_fee_stores'::regclass) THEN
    CREATE TRIGGER mulch_sandbox_cart_fee_store_guard BEFORE INSERT OR UPDATE ON mulch_sandbox_cart_fee_stores FOR EACH ROW EXECUTE FUNCTION mulch_sandbox_cart_fee_store_guard();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='mulch_sandbox_cart_fee_guard' AND tgrelid='mulch_sandbox_cart_fees'::regclass) THEN
    CREATE TRIGGER mulch_sandbox_cart_fee_guard BEFORE INSERT OR UPDATE ON mulch_sandbox_cart_fees FOR EACH ROW EXECUTE FUNCTION mulch_sandbox_cart_fee_guard();
  END IF;
END $$;
INSERT INTO mulch_schema_migrations(version) VALUES(7) ON CONFLICT(version) DO NOTHING;
COMMIT;
