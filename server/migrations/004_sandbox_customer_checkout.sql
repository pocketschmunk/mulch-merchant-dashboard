BEGIN;
CREATE TABLE IF NOT EXISTS mulch_sandbox_customer_checkouts (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id),
  owner_id uuid NOT NULL REFERENCES mulch_users(id),
  request_id uuid NOT NULL,
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]+$' AND account_id <> 'biz_9mMz04b8KEJcd7'),
  state text NOT NULL DEFAULT 'creating' CHECK (state IN ('creating','checkout_ready','payment_received','payment_verified','order_creating','order_uncertain','order_created','blocked')),
  checkout_configuration_id text UNIQUE,
  variant_id text,
  purchase_url text,
  payment_id text UNIQUE,
  payment_verified_at timestamptz,
  order_write_started_at timestamptz,
  order_id text UNIQUE,
  order_data jsonb,
  safe_message text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (store_id, request_id),
  CHECK (checkout_configuration_id IS NULL OR checkout_configuration_id ~ '^ch_[A-Za-z0-9]+$'),
  CHECK (variant_id IS NULL OR variant_id ~ '^plan_[A-Za-z0-9]+$'),
  CHECK (payment_id IS NULL OR payment_id ~ '^pay_[A-Za-z0-9]+$'),
  CHECK (order_id IS NULL OR order_id ~ '^gid://shopify/Order/[0-9]+$'),
  CHECK (order_data IS NULL OR order_data->>'test'='true')
);
CREATE INDEX IF NOT EXISTS mulch_sandbox_customer_checkouts_store ON mulch_sandbox_customer_checkouts(store_id,created_at);
CREATE TABLE IF NOT EXISTS mulch_sandbox_customer_webhooks (
  webhook_id text PRIMARY KEY CHECK (length(webhook_id) BETWEEN 1 AND 128),
  event_hash text NOT NULL CHECK (event_hash ~ '^[a-f0-9]{64}$'),
  checkout_id uuid NOT NULL REFERENCES mulch_sandbox_customer_checkouts(id),
  payment_id text NOT NULL CHECK (payment_id ~ '^pay_[A-Za-z0-9]+$'),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
INSERT INTO mulch_schema_migrations(version) VALUES(4) ON CONFLICT(version) DO NOTHING;
COMMIT;
