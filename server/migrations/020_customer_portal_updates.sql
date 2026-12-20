BEGIN;
-- Operator installation only. No charges, provider writes, credentials, grants,
-- auto-installation, cadence changes, terms rewrites or billed order changes.
-- Engine must seed actual fulfillment dates (not infer them from paid due_at),
-- then consume these rows before sealing a renewal checkout under the SAME lock.
CREATE TABLE IF NOT EXISTS mulch_customer_portal_deliveries (
  id uuid PRIMARY KEY,
  subscription_id uuid NOT NULL REFERENCES mulch_customer_subscriptions(id) ON DELETE RESTRICT,
  cycle_number integer NOT NULL CHECK (cycle_number BETWEEN 1 AND 120),
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL,
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id <> 'biz_9mMz04b8KEJcd7'),
  customer_subject text NOT NULL CHECK (customer_subject ~ '^user_[A-Za-z0-9]{1,100}$'),
  delivery_at timestamptz NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  state text NOT NULL DEFAULT 'scheduled' CHECK (state IN ('scheduled','billed','fulfilled','canceled')),
  -- Existing Vault AES-256-GCM envelope, AAD mulch-customer-portal-delivery:<id>.
  -- Contains {address}; never plaintext customer addresses or provider objects.
  address_ciphertext text NOT NULL CHECK (octet_length(address_ciphertext) <= 30000
    AND address_ciphertext ~ '^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'),
  billed_at timestamptz,
  order_reference text CHECK (octet_length(order_reference) <= 200),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(subscription_id,cycle_number),
  CHECK (state NOT IN ('billed','fulfilled') OR billed_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS mulch_customer_portal_deliveries_customer
  ON mulch_customer_portal_deliveries(store_id,customer_subject,subscription_id,cycle_number);
CREATE TABLE IF NOT EXISTS mulch_customer_portal_delivery_receipts (
  action_id uuid PRIMARY KEY REFERENCES mulch_portal_actions(id) ON DELETE RESTRICT,
  subscription_id uuid NOT NULL REFERENCES mulch_customer_subscriptions(id) ON DELETE RESTRICT,
  delivery_id uuid NOT NULL REFERENCES mulch_customer_portal_deliveries(id) ON DELETE RESTRICT,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL,
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id <> 'biz_9mMz04b8KEJcd7'),
  customer_subject text NOT NULL CHECK (customer_subject ~ '^user_[A-Za-z0-9]{1,100}$'),
  input_hash text NOT NULL CHECK (input_hash ~ '^[a-f0-9]{64}$'),
  result_ciphertext text NOT NULL CHECK (octet_length(result_ciphertext) <= 30000
    AND result_ciphertext ~ '^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'),
  result_hash text NOT NULL CHECK (result_hash ~ '^[a-f0-9]{64}$'),
  committed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS mulch_customer_portal_delivery_receipts_subscription
  ON mulch_customer_portal_delivery_receipts(store_id,subscription_id,committed_at);
CREATE OR REPLACE FUNCTION mulch_customer_portal_delivery_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s mulch_customer_subscriptions%ROWTYPE; c mulch_customer_subscription_cycles%ROWTYPE;
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Delivery history is permanent' USING ERRCODE='23514'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('mulch-customer-subscription:' || NEW.subscription_id::text,0));
  SELECT * INTO STRICT s FROM mulch_customer_subscriptions WHERE id=NEW.subscription_id FOR UPDATE;
  IF NEW.store_id<>s.store_id OR NEW.owner_id<>s.owner_id OR NEW.account_id<>s.account_id
    OR NEW.customer_subject<>s.customer_subject THEN
    RAISE EXCEPTION 'Delivery customer binding is permanent' USING ERRCODE='23514';
  END IF;
  IF TG_OP='INSERT' THEN
    IF NEW.cycle_number<=s.current_cycle OR NEW.state<>'scheduled' OR NEW.version<>1
      OR NEW.delivery_at<=clock_timestamp() OR NEW.billed_at IS NOT NULL OR NEW.order_reference IS NOT NULL
      OR s.state IN ('canceling','canceled','failed','review') OR s.canceled_at IS NOT NULL THEN
      RAISE EXCEPTION 'Only future unbilled deliveries can be scheduled' USING ERRCODE='23514';
    END IF;
  ELSE
    -- No address writes until the independent fresh-pricing/consent contract is
    -- implemented. Even date-only writes cannot change any identity or snapshot.
    IF (to_jsonb(NEW)-ARRAY['delivery_at','version','state','billed_at','order_reference','updated_at'])
      IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['delivery_at','version','state','billed_at','order_reference','updated_at'])
      OR (OLD.state IN ('fulfilled','canceled') AND NEW IS DISTINCT FROM OLD)
      OR (OLD.billed_at IS NOT NULL AND (NEW.billed_at IS DISTINCT FROM OLD.billed_at
        OR NEW.delivery_at IS DISTINCT FROM OLD.delivery_at OR NEW.version<>OLD.version
        OR NEW.order_reference IS DISTINCT FROM OLD.order_reference OR NEW.state NOT IN ('billed','fulfilled')))
      OR (OLD.order_reference IS NOT NULL AND NEW.order_reference IS DISTINCT FROM OLD.order_reference) THEN
      RAISE EXCEPTION 'Billed deliveries and address snapshots are immutable' USING ERRCODE='23514';
    END IF;
    IF NEW.delivery_at IS DISTINCT FROM OLD.delivery_at OR NEW.version<>OLD.version THEN
      IF OLD.state<>'scheduled' OR NEW.state<>'scheduled' OR OLD.billed_at IS NOT NULL OR OLD.order_reference IS NOT NULL
        OR NEW.billed_at IS NOT NULL OR NEW.order_reference IS NOT NULL OR NEW.version<>OLD.version+1
        OR OLD.delivery_at<=clock_timestamp() OR NEW.delivery_at<=clock_timestamp()
        OR NEW.cycle_number<=s.current_cycle OR s.state IN ('canceling','canceled','failed','review') OR s.canceled_at IS NOT NULL THEN
        RAISE EXCEPTION 'Only future unbilled dates can change' USING ERRCODE='23514';
      END IF;
    END IF;
  END IF;
  -- Once a checkout has been sealed, even a planned but order-bound cycle is
  -- immutable. No changes to cycles/checkouts/attempts/money are made here.
  IF TG_OP='INSERT' OR NEW.delivery_at IS DISTINCT FROM OLD.delivery_at OR NEW.version<>OLD.version THEN
    SELECT * INTO c FROM mulch_customer_subscription_cycles
      WHERE subscription_id=NEW.subscription_id AND cycle_number=NEW.cycle_number FOR SHARE;
    IF FOUND AND (c.state<>'planned' OR c.checkout_id IS NOT NULL OR c.submission_started_at IS NOT NULL
      OR c.payment_id IS NOT NULL OR c.attempt_id IS NOT NULL) THEN
      RAISE EXCEPTION 'An ordered or submitted cycle cannot be edited' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE FUNCTION mulch_customer_portal_delivery_receipt_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Delivery action receipts are immutable' USING ERRCODE='23514'; END IF;
  IF NOT EXISTS (SELECT 1 FROM mulch_portal_actions a JOIN mulch_customer_portal_deliveries d ON d.id=a.delivery_id
    WHERE a.id=NEW.action_id AND a.type='delivery' AND a.subscription_id=NEW.subscription_id
      AND d.id=NEW.delivery_id AND d.subscription_id=NEW.subscription_id AND a.store_id=NEW.store_id AND d.store_id=NEW.store_id
      AND d.owner_id=NEW.owner_id AND a.account_id=NEW.account_id AND d.account_id=NEW.account_id
      AND a.customer_key=NEW.customer_subject AND d.customer_subject=NEW.customer_subject) THEN
    RAISE EXCEPTION 'Delivery receipt must match its reserved customer action' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='mulch_customer_portal_delivery_guard'
    AND tgrelid='mulch_customer_portal_deliveries'::regclass) THEN
    CREATE TRIGGER mulch_customer_portal_delivery_guard BEFORE INSERT OR UPDATE OR DELETE ON mulch_customer_portal_deliveries
      FOR EACH ROW EXECUTE FUNCTION mulch_customer_portal_delivery_guard();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname='mulch_customer_portal_delivery_receipt_guard'
    AND tgrelid='mulch_customer_portal_delivery_receipts'::regclass) THEN
    CREATE TRIGGER mulch_customer_portal_delivery_receipt_guard BEFORE INSERT OR UPDATE OR DELETE ON mulch_customer_portal_delivery_receipts
      FOR EACH ROW EXECUTE FUNCTION mulch_customer_portal_delivery_receipt_guard();
  END IF;
END $$;
INSERT INTO mulch_schema_migrations(version) VALUES(20) ON CONFLICT(version) DO NOTHING;
COMMIT;
