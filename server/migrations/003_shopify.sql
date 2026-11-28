BEGIN;
-- Explicit additive installation only. Never applied by normal startup.
CREATE TABLE IF NOT EXISTS mulch_shopify_connections (
  store_id uuid PRIMARY KEY REFERENCES mulch_app_stores(id),
  owner_id uuid NOT NULL REFERENCES mulch_users(id),
  shop_domain text NOT NULL UNIQUE CHECK (shop_domain ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$'),
  shop_id text UNIQUE CHECK (shop_id ~ '^gid://shopify/Shop/[0-9]+$'),
  status text NOT NULL DEFAULT 'authorization_pending' CHECK (status IN ('authorization_pending','connected','reauthorization_required','uninstalled','redacted')),
  generation integer NOT NULL DEFAULT 1 CHECK (generation > 0),
  access_ciphertext text,
  refresh_ciphertext text,
  access_expires_at timestamptz,
  refresh_expires_at timestamptz,
  scopes text[] NOT NULL DEFAULT '{}',
  api_version text NOT NULL DEFAULT '2026-10' CHECK (api_version='2026-10'),
  snapshot_id uuid,
  sync_state text NOT NULL DEFAULT 'never' CHECK (sync_state IN ('never','running','completed','partial','error')),
  sync_started_at timestamptz,
  last_synced_at timestamptz,
  product_count integer NOT NULL DEFAULT 0 CHECK (product_count BETWEEN 0 AND 1000),
  order_count integer NOT NULL DEFAULT 0 CHECK (order_count BETWEEN 0 AND 1000),
  truncated boolean NOT NULL DEFAULT false,
  sync_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status='connected' AND access_ciphertext IS NOT NULL AND refresh_ciphertext IS NOT NULL
    AND access_expires_at IS NOT NULL AND refresh_expires_at IS NOT NULL AND shop_id IS NOT NULL)
    OR (status<>'connected' AND access_ciphertext IS NULL AND refresh_ciphertext IS NULL))
);
-- Tenant/provider identity survives uninstall and shop redaction. There is no
-- browser-delete or identity reassignment endpoint. Privacy handlers retain only
-- this minimal tenant-binding tombstone, never a provider body/customer identity.
CREATE TABLE IF NOT EXISTS mulch_shopify_oauth_states (
  state_hash text PRIMARY KEY CHECK (state_hash ~ '^[0-9a-f]{64}$'),
  user_id uuid NOT NULL REFERENCES mulch_users(id),
  session_hash text NOT NULL CHECK (session_hash ~ '^[0-9a-f]{64}$'),
  store_id uuid NOT NULL REFERENCES mulch_shopify_connections(store_id),
  shop_domain text NOT NULL,
  generation integer NOT NULL,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS mulch_shopify_states_expiry_idx ON mulch_shopify_oauth_states(expires_at);
CREATE INDEX IF NOT EXISTS mulch_shopify_states_store_idx ON mulch_shopify_oauth_states(store_id);
CREATE TABLE IF NOT EXISTS mulch_shopify_products (
  store_id uuid NOT NULL REFERENCES mulch_shopify_connections(store_id),
  snapshot_id uuid NOT NULL,
  id text NOT NULL CHECK (id ~ '^gid://shopify/Product/[0-9]+$'),
  data jsonb NOT NULL CHECK (jsonb_typeof(data)='object' AND octet_length(data::text)<=4096),
  PRIMARY KEY (store_id,snapshot_id,id)
);
CREATE TABLE IF NOT EXISTS mulch_shopify_orders (
  store_id uuid NOT NULL REFERENCES mulch_shopify_connections(store_id),
  snapshot_id uuid NOT NULL,
  id text NOT NULL CHECK (id ~ '^gid://shopify/Order/[0-9]+$'),
  data jsonb NOT NULL CHECK (jsonb_typeof(data)='object' AND octet_length(data::text)<=4096),
  PRIMARY KEY (store_id,snapshot_id,id)
);
CREATE TABLE IF NOT EXISTS mulch_shopify_webhook_receipts (
  webhook_id text PRIMARY KEY CHECK (length(webhook_id) BETWEEN 1 AND 128),
  shop_domain text NOT NULL,
  topic text NOT NULL CHECK (topic IN ('app/uninstalled','customers/data_request','customers/redact','shop/redact')),
  event_hash text NOT NULL CHECK (event_hash ~ '^[0-9a-f]{64}$'),
  received_at timestamptz NOT NULL DEFAULT now()
);
-- Suppression is durable across uninstall/reconnect. Only a keyed hash binding
-- exact shop/store/order is retained here, never a raw order/customer profile.
CREATE TABLE IF NOT EXISTS mulch_shopify_order_suppressions (
  store_id uuid NOT NULL REFERENCES mulch_shopify_connections(store_id),
  order_hash text NOT NULL CHECK (order_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (store_id,order_hash)
);
-- Request IDs/order GIDs are the minimal signed obligation metadata. Exports
-- contain only the captured whitelisted snapshot and are AES-GCM encrypted.
-- NULL store_id means no verified binding; it never grants merchant access.
CREATE TABLE IF NOT EXISTS mulch_shopify_privacy_requests (
  id uuid PRIMARY KEY,
  webhook_id text NOT NULL REFERENCES mulch_shopify_webhook_receipts(webhook_id),
  source text NOT NULL DEFAULT 'shopify-read-only' CHECK (source='shopify-read-only'),
  shop_domain text NOT NULL,
  shop_id text NOT NULL CHECK (shop_id ~ '^gid://shopify/Shop/[1-9][0-9]{0,31}$'),
  store_id uuid REFERENCES mulch_shopify_connections(store_id),
  request_id text NOT NULL CHECK (request_id ~ '^[1-9][0-9]{0,31}$'),
  request_hash text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
  requested_order_ids text[] NOT NULL CHECK (cardinality(requested_order_ids)<=1000),
  export_ciphertext text CHECK (octet_length(export_ciphertext)<=1398204),
  export_order_count integer NOT NULL CHECK (export_order_count BETWEEN 0 AND 1000),
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  deadline_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '30 days',
  status text NOT NULL DEFAULT 'pending_operator_action' CHECK (status IN ('pending_operator_action','fulfilled')),
  fulfilled_at timestamptz,
  purged_at timestamptz,
  UNIQUE (shop_domain,shop_id,request_id),
  CHECK ((status='fulfilled' AND fulfilled_at IS NOT NULL AND export_ciphertext IS NULL AND cardinality(requested_order_ids)=0)
    OR (status='pending_operator_action' AND fulfilled_at IS NULL)),
  CHECK (export_ciphertext IS NOT NULL OR export_order_count=0)
);
CREATE INDEX IF NOT EXISTS mulch_shopify_privacy_pending_idx ON mulch_shopify_privacy_requests(deadline_at) WHERE status='pending_operator_action';
INSERT INTO mulch_schema_migrations(version) VALUES (3) ON CONFLICT DO NOTHING;
COMMIT;
