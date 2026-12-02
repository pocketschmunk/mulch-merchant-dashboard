BEGIN;
CREATE TABLE IF NOT EXISTS mulch_sandbox_cart_quotes (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE CASCADE,
  quote_ciphertext text NOT NULL CHECK (length(quote_ciphertext) BETWEEN 1 AND 90000),
  quote_hash text NOT NULL CHECK (quote_hash ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  redacted_at timestamptz,
  UNIQUE (id, store_id, owner_id),
  CHECK (expires_at > created_at),
  CHECK (redacted_at IS NULL OR quote_ciphertext='redacted')
);
CREATE INDEX IF NOT EXISTS mulch_sandbox_cart_quotes_store ON mulch_sandbox_cart_quotes(store_id, created_at);
CREATE TABLE IF NOT EXISTS mulch_sandbox_cart_checkouts (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  quote_id uuid,
  quote_hash text CHECK (quote_hash ~ '^[a-f0-9]{64}$'),
  cart_input_ciphertext text CHECK (length(cart_input_ciphertext) BETWEEN 1 AND 90000),
  buyer_token_hash text NOT NULL CHECK (buyer_token_hash ~ '^[a-f0-9]{64}$'),
  buyer_expires_at timestamptz NOT NULL,
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]+$' AND account_id <> 'biz_9mMz04b8KEJcd7'),
  state text NOT NULL DEFAULT 'draft' CHECK (state IN ('draft','creating','checkout_ready','payment_received','payment_verified','order_creating','order_uncertain','order_created','blocked')),
  pay_request_id uuid,
  pay_started_at timestamptz,
  checkout_configuration_id text UNIQUE CHECK (checkout_configuration_id ~ '^ch_[A-Za-z0-9]+$'),
  variant_id text CHECK (variant_id ~ '^plan_[A-Za-z0-9]+$'),
  purchase_url text,
  payment_id text UNIQUE CHECK (payment_id ~ '^pay_[A-Za-z0-9]+$'),
  payment_verified_at timestamptz,
  order_write_started_at timestamptz,
  order_id text UNIQUE CHECK (order_id ~ '^gid://shopify/Order/[0-9]+$'),
  order_data jsonb,
  safe_message text CHECK (length(safe_message) <= 500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  redacted_at timestamptz,
  UNIQUE (store_id, request_id),
  FOREIGN KEY (quote_id,store_id,owner_id) REFERENCES mulch_sandbox_cart_quotes(id,store_id,owner_id) ON DELETE CASCADE,
  CHECK ((quote_id IS NULL) = (quote_hash IS NULL)),
  CHECK (pay_started_at IS NULL OR (quote_id IS NOT NULL AND pay_request_id IS NOT NULL)),
  CHECK (order_write_started_at IS NULL OR (payment_id IS NOT NULL AND payment_verified_at IS NOT NULL)),
  CHECK (order_data IS NULL OR (jsonb_typeof(order_data)='object' AND order_data->>'test'='true')),
  CHECK (state <> 'order_created' OR (order_id IS NOT NULL AND order_data IS NOT NULL AND order_write_started_at IS NOT NULL)),
  CHECK (redacted_at IS NULL OR (cart_input_ciphertext IS NULL AND purchase_url IS NULL AND (order_data IS NULL OR order_data='{"test":true,"redacted":true}'::jsonb)))
);
CREATE INDEX IF NOT EXISTS mulch_sandbox_cart_checkouts_store ON mulch_sandbox_cart_checkouts(store_id,created_at);
CREATE INDEX IF NOT EXISTS mulch_sandbox_cart_checkouts_pending ON mulch_sandbox_cart_checkouts(updated_at) WHERE payment_id IS NOT NULL AND state <> 'order_created' AND redacted_at IS NULL;
CREATE TABLE IF NOT EXISTS mulch_sandbox_cart_webhooks (
  webhook_id text PRIMARY KEY CHECK (webhook_id ~ '^[A-Za-z0-9_-]{1,128}$'),
  event_hash text NOT NULL CHECK (event_hash ~ '^[a-f0-9]{64}$'),
  checkout_id uuid NOT NULL REFERENCES mulch_sandbox_cart_checkouts(id) ON DELETE CASCADE,
  payment_id text NOT NULL CHECK (payment_id ~ '^pay_[A-Za-z0-9]+$'),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS mulch_sandbox_cart_webhooks_checkout ON mulch_sandbox_cart_webhooks(checkout_id);
CREATE OR REPLACE FUNCTION mulch_sandbox_cart_quote_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.redacted_at IS NULL AND NEW.redacted_at IS NOT NULL AND NEW.quote_ciphertext='redacted'
    AND ROW(NEW.id,NEW.store_id,NEW.owner_id,NEW.quote_hash,NEW.expires_at,NEW.created_at)
      IS NOT DISTINCT FROM ROW(OLD.id,OLD.store_id,OLD.owner_id,OLD.quote_hash,OLD.expires_at,OLD.created_at) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Sandbox cart quotes are immutable' USING ERRCODE='23514';
END;
$$;
DROP TRIGGER IF EXISTS mulch_sandbox_cart_quote_immutable ON mulch_sandbox_cart_quotes;
CREATE TRIGGER mulch_sandbox_cart_quote_immutable BEFORE UPDATE ON mulch_sandbox_cart_quotes FOR EACH ROW EXECUTE FUNCTION mulch_sandbox_cart_quote_immutable();
CREATE OR REPLACE FUNCTION mulch_sandbox_cart_attempt_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.redacted_at IS NOT NULL THEN RAISE EXCEPTION 'Redacted sandbox cart cannot be restored' USING ERRCODE='23514'; END IF;
  IF NEW.redacted_at IS NOT NULL THEN
    IF NEW.cart_input_ciphertext IS NULL AND NEW.purchase_url IS NULL
      AND NEW.order_data IS NOT DISTINCT FROM (CASE WHEN OLD.order_data IS NULL THEN NULL ELSE '{"test":true,"redacted":true}'::jsonb END)
      AND ROW(NEW.id,NEW.store_id,NEW.owner_id,NEW.request_id,NEW.request_hash,NEW.buyer_token_hash,NEW.buyer_expires_at,NEW.account_id,
        NEW.quote_id,NEW.quote_hash,NEW.pay_request_id,NEW.pay_started_at,NEW.checkout_configuration_id,NEW.variant_id,
        NEW.payment_id,NEW.payment_verified_at,NEW.order_write_started_at,NEW.order_id,NEW.state,NEW.created_at)
      IS NOT DISTINCT FROM ROW(OLD.id,OLD.store_id,OLD.owner_id,OLD.request_id,OLD.request_hash,OLD.buyer_token_hash,OLD.buyer_expires_at,OLD.account_id,
        OLD.quote_id,OLD.quote_hash,OLD.pay_request_id,OLD.pay_started_at,OLD.checkout_configuration_id,OLD.variant_id,
        OLD.payment_id,OLD.payment_verified_at,OLD.order_write_started_at,OLD.order_id,OLD.state,OLD.created_at) THEN RETURN NEW; END IF;
    RAISE EXCEPTION 'Sandbox cart redaction cannot change replay bindings' USING ERRCODE='23514';
  END IF;
  IF ROW(NEW.id,NEW.store_id,NEW.owner_id,NEW.request_id,NEW.request_hash,NEW.buyer_token_hash,NEW.buyer_expires_at,NEW.account_id)
    IS DISTINCT FROM ROW(OLD.id,OLD.store_id,OLD.owner_id,OLD.request_id,OLD.request_hash,OLD.buyer_token_hash,OLD.buyer_expires_at,OLD.account_id)
    OR (OLD.pay_started_at IS NOT NULL AND ROW(NEW.quote_id,NEW.quote_hash,NEW.cart_input_ciphertext,NEW.pay_request_id,NEW.pay_started_at)
      IS DISTINCT FROM ROW(OLD.quote_id,OLD.quote_hash,OLD.cart_input_ciphertext,OLD.pay_request_id,OLD.pay_started_at))
    OR (OLD.order_write_started_at IS NOT NULL AND NEW.order_write_started_at IS DISTINCT FROM OLD.order_write_started_at)
    OR (OLD.payment_id IS NOT NULL AND NEW.payment_id IS DISTINCT FROM OLD.payment_id)
    OR (OLD.checkout_configuration_id IS NOT NULL AND ROW(NEW.checkout_configuration_id,NEW.variant_id,NEW.purchase_url)
      IS DISTINCT FROM ROW(OLD.checkout_configuration_id,OLD.variant_id,OLD.purchase_url))
    OR (OLD.state='order_created' AND ROW(NEW.state,NEW.order_id,NEW.order_data) IS DISTINCT FROM ROW(OLD.state,OLD.order_id,OLD.order_data)) THEN
    RAISE EXCEPTION 'Sandbox cart attempt bindings are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS mulch_sandbox_cart_attempt_immutable ON mulch_sandbox_cart_checkouts;
CREATE TRIGGER mulch_sandbox_cart_attempt_immutable BEFORE UPDATE ON mulch_sandbox_cart_checkouts FOR EACH ROW EXECUTE FUNCTION mulch_sandbox_cart_attempt_immutable();
INSERT INTO mulch_schema_migrations(version) VALUES(5) ON CONFLICT(version) DO NOTHING;
COMMIT;
