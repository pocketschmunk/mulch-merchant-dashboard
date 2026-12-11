BEGIN;
-- Operator installation only, never server boot. Standalone customer sign-in:
-- no checkout/enrollment links, provider writes, portal capability or card grant.
-- Existing merchant bindings, portal tables and financial gates are unchanged.
CREATE TABLE IF NOT EXISTS mulch_customer_portal_auth_flows (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  account_id text NOT NULL REFERENCES mulch_merchant_whop_accounts(account_id) ON DELETE RESTRICT
    CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id <> 'biz_9mMz04b8KEJcd7'),
  shop_id text NOT NULL CHECK (shop_id ~ '^gid://shopify/Shop/[1-9][0-9]*$'),
  shop_domain text NOT NULL CHECK (shop_domain ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$'),
  parent_account_id text NOT NULL CHECK (parent_account_id = 'biz_9mMz04b8KEJcd7'),
  external_id text NOT NULL CHECK (external_id = 'mulch-store:' || store_id::text),
  app_id text NOT NULL CHECK (app_id = 'app_kvKMQEHEskWmPe'),
  cookie_hash text NOT NULL UNIQUE CHECK (cookie_hash ~ '^[a-f0-9]{64}$'),
  state_hash text NOT NULL UNIQUE CHECK (state_hash ~ '^[a-f0-9]{64}$'),
  nonce_hash text NOT NULL UNIQUE CHECK (nonce_hash ~ '^[a-f0-9]{64}$'),
  policy_version text NOT NULL CHECK (policy_version = 'mulch-customer-portal-2026-12-10'),
  -- AES-256-GCM vault envelope with domain-separated AAD; contains PKCE verifier.
  private_ciphertext text NOT NULL CHECK (octet_length(private_ciphertext) <= 30000
    AND private_ciphertext ~ '^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at AND expires_at <= created_at + interval '10 minutes'),
  consumed_at timestamptz,
  FOREIGN KEY (store_id,owner_id) REFERENCES mulch_merchant_whop_accounts(store_id,owner_id) ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS mulch_customer_portal_auth_sessions (
  id uuid PRIMARY KEY,
  flow_id uuid NOT NULL UNIQUE REFERENCES mulch_customer_portal_auth_flows(id) ON DELETE RESTRICT,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  account_id text NOT NULL REFERENCES mulch_merchant_whop_accounts(account_id) ON DELETE RESTRICT
    CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id <> 'biz_9mMz04b8KEJcd7'),
  shop_id text NOT NULL CHECK (shop_id ~ '^gid://shopify/Shop/[1-9][0-9]*$'),
  shop_domain text NOT NULL CHECK (shop_domain ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$'),
  parent_account_id text NOT NULL CHECK (parent_account_id = 'biz_9mMz04b8KEJcd7'),
  external_id text NOT NULL CHECK (external_id = 'mulch-store:' || store_id::text),
  app_id text NOT NULL CHECK (app_id = 'app_kvKMQEHEskWmPe'),
  subject text NOT NULL CHECK (subject ~ '^user_[A-Za-z0-9]{1,100}$'),
  cookie_hash text NOT NULL UNIQUE CHECK (cookie_hash ~ '^[a-f0-9]{64}$'),
  csrf_hash text NOT NULL UNIQUE CHECK (csrf_hash ~ '^[a-f0-9]{64}$'),
  -- Only token/openid grant and independent CSRF; never raw userinfo or PII.
  private_ciphertext text NOT NULL CHECK (octet_length(private_ciphertext) <= 30000
    AND private_ciphertext ~ '^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at AND expires_at <= created_at + interval '1 hour'),
  revoked_at timestamptz,
  FOREIGN KEY (store_id,owner_id) REFERENCES mulch_merchant_whop_accounts(store_id,owner_id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS mulch_customer_portal_auth_flows_expiry
  ON mulch_customer_portal_auth_flows(expires_at) WHERE consumed_at IS NULL;
CREATE INDEX IF NOT EXISTS mulch_customer_portal_auth_sessions_expiry
  ON mulch_customer_portal_auth_sessions(expires_at) WHERE revoked_at IS NULL;
-- Durable bounded rate limiting reuses migration010's mulch_portal_rate_limits.
INSERT INTO mulch_schema_migrations(version) VALUES(19) ON CONFLICT(version) DO NOTHING;
COMMIT;
