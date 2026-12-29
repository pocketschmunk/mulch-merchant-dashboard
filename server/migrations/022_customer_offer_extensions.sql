BEGIN;
-- Explicit parent/operator installer only. No activation switches, provider calls,
-- fees, orders, subscription terms, existing money or paid cycles are changed.
ALTER TABLE mulch_customer_upsell_acceptances ADD COLUMN IF NOT EXISTS payment_mode text NOT NULL DEFAULT 'confirmation_token';
DO $$ DECLARE constraint_name text; BEGIN
  -- Replace only the old publication zero-discount restriction, retaining every
  -- product/variant/quantity and full catalog price check in the new constraint.
  FOR constraint_name IN SELECT conname FROM pg_constraint
    WHERE conrelid='mulch_customer_upsell_publications'::regclass AND contype='c'
    AND pg_get_constraintdef(oid) LIKE '%discountPercent%' AND pg_get_constraintdef(oid) LIKE '%productId%'
  LOOP EXECUTE format('ALTER TABLE mulch_customer_upsell_publications DROP CONSTRAINT %I',constraint_name); END LOOP;
  IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='mulch_customer_upsell_publications'::regclass AND conname='mulch_customer_offer_pricing_terms') THEN
    ALTER TABLE mulch_customer_upsell_publications ADD CONSTRAINT mulch_customer_offer_pricing_terms CHECK (
      (kind='post_purchase' AND terms ?& ARRAY['discountPercent','productId','variantId','quantity','unitPriceMinor','title']
        AND terms->>'discountPercent' ~ '^(0|[1-9]|[1-8][0-9]|90)$'
        AND terms->>'productId' ~ '^gid://shopify/Product/[1-9][0-9]{0,19}$'
        AND terms->>'variantId' ~ '^gid://shopify/ProductVariant/[1-9][0-9]{0,19}$'
        AND terms->>'quantity' ~ '^([1-9]|1[0-9]|20)$' AND terms->>'unitPriceMinor' ~ '^[1-9][0-9]{0,15}$')
      OR (kind='retention' AND terms ?& ARRAY['discountPercent','title'] AND terms->>'discountPercent' ~ '^([1-9]|[1-8][0-9]|90)$'));
  END IF;
  -- Fresh-token historical acceptances keep their exact token hash requirement;
  -- saved-card consent binds encrypted prior authorization, never a fake ctok.
  FOR constraint_name IN SELECT conname FROM pg_constraint
    WHERE conrelid='mulch_customer_upsell_acceptances'::regclass AND contype='c'
    AND pg_get_constraintdef(oid) LIKE '%confirmation_token_hash%' AND pg_get_constraintdef(oid) LIKE '%submission_started_at%'
  LOOP EXECUTE format('ALTER TABLE mulch_customer_upsell_acceptances DROP CONSTRAINT %I',constraint_name); END LOOP;
  IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='mulch_customer_upsell_acceptances'::regclass AND conname='mulch_customer_offer_payment_mode') THEN
    ALTER TABLE mulch_customer_upsell_acceptances ADD CONSTRAINT mulch_customer_offer_payment_mode CHECK (
      (kind='post_purchase' AND payment_mode IN ('confirmation_token','saved_card'))
      OR (kind='retention' AND payment_mode IN ('none','confirmation_token')));
  END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='mulch_customer_upsell_acceptances'::regclass AND conname='mulch_customer_offer_submission_credential') THEN
    ALTER TABLE mulch_customer_upsell_acceptances ADD CONSTRAINT mulch_customer_offer_submission_credential CHECK (
      (kind<>'post_purchase') OR (payment_mode='confirmation_token' AND (submission_started_at IS NULL)=(confirmation_token_hash IS NULL))
      OR (payment_mode='saved_card' AND confirmation_token_hash IS NULL));
  END IF;
END $$;
-- Existing immutable acceptance trigger already freezes every unlisted field,
-- including payment_mode; it preserves ciphertext, consent and one-way markers.
CREATE TABLE IF NOT EXISTS mulch_customer_offer_cancellation_intents (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  subscription_id uuid NOT NULL REFERENCES mulch_customer_subscriptions(id) ON DELETE RESTRICT,
  cycle_number integer NOT NULL CHECK (cycle_number BETWEEN 1 AND 120),
  request_id uuid NOT NULL,
  capability_hash text NOT NULL CHECK (capability_hash ~ '^[a-f0-9]{64}$'),
  proof_ciphertext text NOT NULL CHECK (octet_length(proof_ciphertext)<=150000),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(store_id,request_id),
  CHECK (expires_at>created_at AND expires_at<=created_at+interval '15 minutes')
);
DO $$ DECLARE constraint_name text; BEGIN
  -- Expired, unaccepted review intents remain immutable audit records and must
  -- not permanently lock a customer out of reviewing retention for that cycle.
  -- Single-agreement uniqueness remains enforced on acceptance/discount tables.
  FOR constraint_name IN SELECT conname FROM pg_constraint
    WHERE conrelid='mulch_customer_offer_cancellation_intents'::regclass AND contype='u'
    AND pg_get_constraintdef(oid) LIKE '%subscription_id, cycle_number%'
  LOOP EXECUTE format('ALTER TABLE mulch_customer_offer_cancellation_intents DROP CONSTRAINT %I',constraint_name); END LOOP;
END $$;
CREATE INDEX IF NOT EXISTS mulch_customer_offer_cancellation_intents_cycle_idx
  ON mulch_customer_offer_cancellation_intents(subscription_id,cycle_number,created_at DESC);
CREATE TABLE IF NOT EXISTS mulch_customer_offer_retention_discounts (
  id uuid PRIMARY KEY REFERENCES mulch_customer_upsell_acceptances(id) ON DELETE RESTRICT,
  intent_id uuid NOT NULL UNIQUE REFERENCES mulch_customer_offer_cancellation_intents(id) ON DELETE RESTRICT,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  subscription_id uuid NOT NULL REFERENCES mulch_customer_subscriptions(id) ON DELETE RESTRICT,
  cycle_number integer NOT NULL CHECK (cycle_number BETWEEN 1 AND 120),
  discount_percent integer NOT NULL CHECK (discount_percent BETWEEN 1 AND 90),
  command_hash text NOT NULL CHECK (command_hash ~ '^[a-f0-9]{64}$'),
  proof_ciphertext text NOT NULL CHECK (octet_length(proof_ciphertext)<=150000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(subscription_id,cycle_number)
);
CREATE OR REPLACE FUNCTION mulch_customer_offer_extension_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Customer offer intent and accepted prospective pricing receipt are immutable' USING ERRCODE='23514';
END $$;
DO $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='mulch_customer_offer_intent_immutable' AND tgrelid='mulch_customer_offer_cancellation_intents'::regclass) THEN
    CREATE TRIGGER mulch_customer_offer_intent_immutable BEFORE UPDATE OR DELETE ON mulch_customer_offer_cancellation_intents
      FOR EACH ROW EXECUTE FUNCTION mulch_customer_offer_extension_immutable();
  END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='mulch_customer_offer_discount_immutable' AND tgrelid='mulch_customer_offer_retention_discounts'::regclass) THEN
    CREATE TRIGGER mulch_customer_offer_discount_immutable BEFORE UPDATE OR DELETE ON mulch_customer_offer_retention_discounts
      FOR EACH ROW EXECUTE FUNCTION mulch_customer_offer_extension_immutable();
  END IF;
END $$;
INSERT INTO mulch_schema_migrations(version) VALUES(22) ON CONFLICT(version) DO NOTHING;
COMMIT;
