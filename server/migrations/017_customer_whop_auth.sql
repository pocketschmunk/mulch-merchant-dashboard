BEGIN;
-- Optional owner-reviewed installation only; never run on server boot. No provider
-- permissions, financial gates, payments, entitlements or existing keys change.
CREATE TABLE IF NOT EXISTS mulch_customer_auth_flows (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  checkout_id uuid NOT NULL REFERENCES mulch_shopper_checkouts(id) ON DELETE RESTRICT,
  offer_id uuid NOT NULL REFERENCES mulch_app_resources(id) ON DELETE RESTRICT,
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id <> 'biz_9mMz04b8KEJcd7'),
  shop_id text NOT NULL,
  shop_domain text NOT NULL,
  app_id text NOT NULL CHECK (app_id ~ '^app_[A-Za-z0-9]{1,100}$'),
  cookie_hash text NOT NULL UNIQUE CHECK (cookie_hash ~ '^[a-f0-9]{64}$'),
  csrf_hash text NOT NULL CHECK (csrf_hash ~ '^[a-f0-9]{64}$'),
  capability_hash text NOT NULL CHECK (capability_hash ~ '^[a-f0-9]{64}$'),
  state_hash text UNIQUE CHECK (state_hash ~ '^[a-f0-9]{64}$'),
  nonce_hash text CHECK (nonce_hash ~ '^[a-f0-9]{64}$'),
  private_ciphertext text NOT NULL CHECK (octet_length(private_ciphertext) <= 30000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at AND expires_at <= created_at + interval '10 minutes'),
  started_at timestamptz,
  consumed_at timestamptz,
  CHECK ((state_hash IS NULL) = (nonce_hash IS NULL)),
  CHECK ((state_hash IS NULL) = (started_at IS NULL))
);
CREATE TABLE IF NOT EXISTS mulch_customer_auth_sessions (
  id uuid PRIMARY KEY,
  flow_id uuid NOT NULL UNIQUE REFERENCES mulch_customer_auth_flows(id) ON DELETE RESTRICT,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  checkout_id uuid NOT NULL REFERENCES mulch_shopper_checkouts(id) ON DELETE RESTRICT,
  offer_id uuid NOT NULL REFERENCES mulch_app_resources(id) ON DELETE RESTRICT,
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id <> 'biz_9mMz04b8KEJcd7'),
  shop_id text NOT NULL,
  shop_domain text NOT NULL,
  app_id text NOT NULL CHECK (app_id ~ '^app_[A-Za-z0-9]{1,100}$'),
  subject text NOT NULL CHECK (subject ~ '^user_[A-Za-z0-9]{1,100}$'),
  cookie_hash text NOT NULL UNIQUE CHECK (cookie_hash ~ '^[a-f0-9]{64}$'),
  csrf_hash text NOT NULL CHECK (csrf_hash ~ '^[a-f0-9]{64}$'),
  capability_hash text NOT NULL CHECK (capability_hash ~ '^[a-f0-9]{64}$'),
  private_ciphertext text NOT NULL CHECK (octet_length(private_ciphertext) <= 30000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at AND expires_at <= created_at + interval '1 hour'),
  revoked_at timestamptz
);
CREATE TABLE IF NOT EXISTS mulch_customer_setup_intents (
  id uuid PRIMARY KEY,
  session_id uuid NOT NULL REFERENCES mulch_customer_auth_sessions(id) ON DELETE RESTRICT,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  checkout_id uuid NOT NULL REFERENCES mulch_shopper_checkouts(id) ON DELETE RESTRICT,
  offer_id uuid NOT NULL REFERENCES mulch_app_resources(id) ON DELETE RESTRICT,
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id <> 'biz_9mMz04b8KEJcd7'),
  subject text NOT NULL CHECK (subject ~ '^user_[A-Za-z0-9]{1,100}$'),
  request_id uuid NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  terms_hash text NOT NULL CHECK (terms_hash ~ '^[a-f0-9]{64}$'),
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  allow_off_session boolean NOT NULL CHECK (allow_off_session = true),
  native_id text UNIQUE CHECK (native_id ~ '^sint_[A-Za-z0-9]{1,100}$'),
  member_id text CHECK (member_id ~ '^mber_[A-Za-z0-9]{1,100}$'),
  payment_method_id text CHECK (payment_method_id ~ '^payt_[A-Za-z0-9]{1,100}$'),
  idempotency_key uuid NOT NULL UNIQUE,
  api_date text NOT NULL CHECK (api_date = '2026-11-23-3'),
  return_url text NOT NULL CHECK (return_url ~ '^https://'),
  state text NOT NULL CHECK (state IN ('reserved','submitting','unknown','processing','requires_action','succeeded','canceled','review','rejected')),
  submitted_at timestamptz,
  read_count integer NOT NULL DEFAULT 0 CHECK (read_count BETWEEN 0 AND 12),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(checkout_id,offer_id,subject),
  UNIQUE(store_id,subject,request_id),
  CHECK (state <> 'succeeded' OR (native_id IS NOT NULL AND member_id IS NOT NULL AND payment_method_id IS NOT NULL)),
  CHECK (native_id IS NULL OR submitted_at IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS mulch_customer_auth_sessions_expiry ON mulch_customer_auth_sessions(expires_at) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS mulch_customer_auth_flows_expiry ON mulch_customer_auth_flows(expires_at) WHERE consumed_at IS NULL;
-- Prevent accidental rebinding or erasing uncertainty through a replacement command.
CREATE OR REPLACE FUNCTION mulch_customer_setup_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Customer setup history cannot be deleted'; END IF;
  IF (NEW.id,NEW.session_id,NEW.store_id,NEW.owner_id,NEW.checkout_id,NEW.offer_id,NEW.account_id,NEW.subject,
      NEW.request_id,NEW.request_hash,NEW.terms_hash,NEW.accepted_at,NEW.allow_off_session,NEW.idempotency_key,NEW.api_date,NEW.return_url)
    IS DISTINCT FROM
     (OLD.id,OLD.session_id,OLD.store_id,OLD.owner_id,OLD.checkout_id,OLD.offer_id,OLD.account_id,OLD.subject,
      OLD.request_id,OLD.request_hash,OLD.terms_hash,OLD.accepted_at,OLD.allow_off_session,OLD.idempotency_key,OLD.api_date,OLD.return_url)
    OR (OLD.submitted_at IS NOT NULL AND NEW.submitted_at IS DISTINCT FROM OLD.submitted_at)
    OR (OLD.native_id IS NOT NULL AND NEW.native_id IS DISTINCT FROM OLD.native_id)
    OR (OLD.member_id IS NOT NULL AND NEW.member_id IS DISTINCT FROM OLD.member_id)
    OR (OLD.payment_method_id IS NOT NULL AND NEW.payment_method_id IS DISTINCT FROM OLD.payment_method_id)
    OR NEW.read_count < OLD.read_count
    OR (OLD.state <> 'reserved' AND NEW.state='reserved')
    OR (OLD.state IN ('succeeded','canceled','review','rejected') AND NEW.state IS DISTINCT FROM OLD.state)
  THEN RAISE EXCEPTION 'Customer setup binding is immutable'; END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS mulch_customer_setup_immutable ON mulch_customer_setup_intents;
CREATE TRIGGER mulch_customer_setup_immutable BEFORE UPDATE OR DELETE ON mulch_customer_setup_intents
  FOR EACH ROW EXECUTE FUNCTION mulch_customer_setup_immutable();
INSERT INTO mulch_schema_migrations(version) VALUES (17) ON CONFLICT DO NOTHING;
COMMIT;
