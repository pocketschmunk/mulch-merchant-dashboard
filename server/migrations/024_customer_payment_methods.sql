BEGIN;
-- Additive, operator-installed only. No startup installation, provider calls,
-- credential/permission changes, payment enablement or original identity updates.
CREATE UNIQUE INDEX IF NOT EXISTS mulch_customer_subscriptions_method_owner
  ON mulch_customer_subscriptions(id,store_id,owner_id,account_id,customer_subject);
CREATE TABLE IF NOT EXISTS mulch_customer_method_intents (
  id uuid PRIMARY KEY,
  subscription_id uuid NOT NULL,
  store_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id <> 'biz_9mMz04b8KEJcd7'),
  customer_subject text NOT NULL CHECK (customer_subject ~ '^user_[A-Za-z0-9]{1,100}$'),
  request_id uuid NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  original_hash text NOT NULL CHECK (original_hash ~ '^[a-f0-9]{64}$'),
  base_version integer NOT NULL CHECK (base_version BETWEEN 0 AND 2147483645),
  native_id text UNIQUE CHECK (native_id ~ '^sint_[A-Za-z0-9]{1,100}$'),
  -- AES-GCM domain-separated envelope: exact original/version binding, explicit
  -- recurring consent, confirmation token, and SDK next-action client secret.
  private_ciphertext text NOT NULL CHECK (octet_length(private_ciphertext) <= 30000
    AND private_ciphertext ~ '^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'),
  result_ciphertext text CHECK (octet_length(result_ciphertext) <= 30000
    AND result_ciphertext ~ '^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'),
  state text NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','submitting','unknown','processing','requires_action','succeeded','canceled','conflict')),
  submitted_at timestamptz,
  read_count integer NOT NULL DEFAULT 0 CHECK (read_count BETWEEN 0 AND 24),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(store_id,customer_subject,request_id),
  UNIQUE(id,subscription_id,store_id,owner_id,account_id,customer_subject,original_hash),
  FOREIGN KEY(subscription_id,store_id,owner_id,account_id,customer_subject)
    REFERENCES mulch_customer_subscriptions(id,store_id,owner_id,account_id,customer_subject) ON DELETE RESTRICT,
  CHECK (state='reserved' OR submitted_at IS NOT NULL),
  CHECK (state NOT IN ('processing','requires_action','succeeded','canceled','conflict') OR native_id IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS mulch_customer_method_one_unresolved
  ON mulch_customer_method_intents(subscription_id) WHERE state NOT IN ('succeeded','canceled','conflict');
CREATE TABLE IF NOT EXISTS mulch_customer_method_receipts (
  id uuid PRIMARY KEY,
  intent_id uuid NOT NULL UNIQUE,
  subscription_id uuid NOT NULL,
  store_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  account_id text NOT NULL,
  customer_subject text NOT NULL,
  original_hash text NOT NULL,
  version integer NOT NULL CHECK (version BETWEEN 1 AND 2147483646),
  private_ciphertext text NOT NULL CHECK (octet_length(private_ciphertext) <= 30000
    AND private_ciphertext ~ '^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'),
  committed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(subscription_id,version),
  UNIQUE(id,subscription_id,store_id,owner_id,account_id,customer_subject,original_hash,version),
  FOREIGN KEY(intent_id,subscription_id,store_id,owner_id,account_id,customer_subject,original_hash)
    REFERENCES mulch_customer_method_intents(id,subscription_id,store_id,owner_id,account_id,customer_subject,original_hash) ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS mulch_customer_cycle_methods (
  id uuid PRIMARY KEY,
  cycle_id uuid NOT NULL UNIQUE REFERENCES mulch_customer_subscription_cycles(id) ON DELETE RESTRICT,
  subscription_id uuid NOT NULL,
  store_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  account_id text NOT NULL,
  customer_subject text NOT NULL,
  original_hash text NOT NULL CHECK (original_hash ~ '^[a-f0-9]{64}$'),
  version integer NOT NULL CHECK (version BETWEEN 0 AND 2147483646),
  receipt_id uuid,
  private_ciphertext text NOT NULL CHECK (octet_length(private_ciphertext) <= 30000
    AND private_ciphertext ~ '^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'),
  pinned_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(subscription_id,store_id,owner_id,account_id,customer_subject)
    REFERENCES mulch_customer_subscriptions(id,store_id,owner_id,account_id,customer_subject) ON DELETE RESTRICT,
  FOREIGN KEY(receipt_id,subscription_id,store_id,owner_id,account_id,customer_subject,original_hash,version)
    REFERENCES mulch_customer_method_receipts(id,subscription_id,store_id,owner_id,account_id,customer_subject,original_hash,version) ON DELETE RESTRICT,
  CHECK ((version=0 AND receipt_id IS NULL) OR (version>0 AND receipt_id IS NOT NULL))
);
CREATE OR REPLACE FUNCTION mulch_customer_method_intent_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Card setup identity is permanent' USING ERRCODE='23514'; END IF;
  IF (to_jsonb(NEW)-ARRAY['native_id','result_ciphertext','state','submitted_at','read_count','updated_at']) IS DISTINCT FROM
     (to_jsonb(OLD)-ARRAY['native_id','result_ciphertext','state','submitted_at','read_count','updated_at'])
     OR (OLD.native_id IS NOT NULL AND NEW.native_id IS DISTINCT FROM OLD.native_id)
     OR (OLD.submitted_at IS NOT NULL AND NEW.submitted_at IS DISTINCT FROM OLD.submitted_at)
     OR NEW.read_count<OLD.read_count
     OR (OLD.state IN ('succeeded','canceled','conflict') AND NEW IS DISTINCT FROM OLD)
     OR (OLD.state<>'reserved' AND NEW.state='reserved') THEN
    RAISE EXCEPTION 'Card setup binding and terminal outcomes are immutable' USING ERRCODE='23514';
  END IF;
  IF NEW.state='succeeded' AND NOT EXISTS(SELECT 1 FROM mulch_customer_method_receipts WHERE intent_id=NEW.id AND version=NEW.base_version+1) THEN
    RAISE EXCEPTION 'Successful replacement requires its committed exact-version receipt' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END; $$;
DO $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='mulch_customer_method_intent_immutable' AND tgrelid='mulch_customer_method_intents'::regclass) THEN
    CREATE TRIGGER mulch_customer_method_intent_immutable BEFORE UPDATE OR DELETE ON mulch_customer_method_intents FOR EACH ROW EXECUTE FUNCTION mulch_customer_method_intent_immutable();
  END IF;
END; $$;
CREATE OR REPLACE FUNCTION mulch_customer_method_receipt_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Card method receipt and cycle pin are immutable' USING ERRCODE='23514';
END; $$;
DO $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='mulch_customer_method_receipt_immutable' AND tgrelid='mulch_customer_method_receipts'::regclass) THEN
    CREATE TRIGGER mulch_customer_method_receipt_immutable BEFORE UPDATE OR DELETE ON mulch_customer_method_receipts FOR EACH ROW EXECUTE FUNCTION mulch_customer_method_receipt_immutable();
  END IF;
  IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='mulch_customer_cycle_method_immutable' AND tgrelid='mulch_customer_cycle_methods'::regclass) THEN
    CREATE TRIGGER mulch_customer_cycle_method_immutable BEFORE UPDATE OR DELETE ON mulch_customer_cycle_methods FOR EACH ROW EXECUTE FUNCTION mulch_customer_method_receipt_immutable();
  END IF;
END; $$;
CREATE OR REPLACE FUNCTION mulch_customer_method_receipt_binding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE intended mulch_customer_method_intents; prior integer;
BEGIN
  SELECT * INTO intended FROM mulch_customer_method_intents WHERE id=NEW.intent_id FOR UPDATE;
  SELECT COALESCE(max(version),0) INTO prior FROM mulch_customer_method_receipts WHERE subscription_id=NEW.subscription_id;
  IF intended.id IS NULL OR intended.native_id IS NULL OR intended.submitted_at IS NULL
     OR intended.state IN ('reserved','canceled','conflict','succeeded')
     OR NEW.version<>intended.base_version+1 OR prior<>intended.base_version THEN
    RAISE EXCEPTION 'Replacement must advance its exact original method version once' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END; $$;
DO $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='mulch_customer_method_receipt_binding' AND tgrelid='mulch_customer_method_receipts'::regclass) THEN
    CREATE TRIGGER mulch_customer_method_receipt_binding BEFORE INSERT ON mulch_customer_method_receipts FOR EACH ROW EXECUTE FUNCTION mulch_customer_method_receipt_binding();
  END IF;
END; $$;
CREATE OR REPLACE FUNCTION mulch_customer_cycle_method_binding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cycle mulch_customer_subscription_cycles;
BEGIN
  SELECT * INTO cycle FROM mulch_customer_subscription_cycles WHERE id=NEW.cycle_id FOR UPDATE;
  IF cycle.subscription_id IS DISTINCT FROM NEW.subscription_id OR cycle.submission_started_at IS NOT NULL
     OR cycle.payment_id IS NOT NULL OR cycle.attempt_id IS NOT NULL OR (cycle.cycle_number=0 AND NEW.version<>0) THEN
    RAISE EXCEPTION 'Method must be pinned before submission on its exact cycle' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END; $$;
DO $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='mulch_customer_cycle_method_binding' AND tgrelid='mulch_customer_cycle_methods'::regclass) THEN
    CREATE TRIGGER mulch_customer_cycle_method_binding BEFORE INSERT ON mulch_customer_cycle_methods FOR EACH ROW EXECUTE FUNCTION mulch_customer_cycle_method_binding();
  END IF;
END; $$;
INSERT INTO mulch_schema_migrations(version) VALUES(24) ON CONFLICT(version) DO NOTHING;
COMMIT;
