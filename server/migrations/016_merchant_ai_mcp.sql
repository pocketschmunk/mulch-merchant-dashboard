BEGIN;
-- Optional, explicitly installed migration. Does not enable providers, grant
-- privileges, change entitlement checks or touch financial/order records.
CREATE TABLE IF NOT EXISTS mulch_merchant_ai_tokens (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id),
  owner_id uuid NOT NULL REFERENCES mulch_users(id),
  shop_domain text NOT NULL,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  scopes text[] NOT NULL CHECK (cardinality(scopes) BETWEEN 1 AND 5 AND scopes <@ ARRAY['store.summary','fees.read','analytics.read','orders.read','shopify.read']::text[]),
  consent_version text NOT NULL CHECK (consent_version = 'merchant-readonly-v1'),
  consent_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL CHECK (expires_at > created_at),
  revoked_at timestamptz,
  UNIQUE(id,store_id)
);
CREATE INDEX IF NOT EXISTS mulch_merchant_ai_tokens_store_idx ON mulch_merchant_ai_tokens(store_id,owner_id,created_at DESC);
CREATE TABLE IF NOT EXISTS mulch_merchant_mcp_sessions (
  session_hash text PRIMARY KEY CHECK (session_hash ~ '^[0-9a-f]{64}$'),
  token_id uuid NOT NULL,
  store_id uuid NOT NULL,
  protocol_version text NOT NULL CHECK (protocol_version IN ('2025-06-18','2025-03-26')),
  initialized boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  ended_at timestamptz,
  FOREIGN KEY(token_id,store_id) REFERENCES mulch_merchant_ai_tokens(id,store_id)
);
CREATE INDEX IF NOT EXISTS mulch_merchant_mcp_sessions_token_idx ON mulch_merchant_mcp_sessions(token_id,expires_at);
CREATE TABLE IF NOT EXISTS mulch_merchant_ai_limits (
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id),
  kind text NOT NULL CHECK (kind IN ('read-minute','rpc-minute','ai-minute','ai-day','initialize-hour')),
  bucket timestamptz NOT NULL,
  requests integer NOT NULL CHECK (requests >= 0),
  units integer NOT NULL CHECK (units >= 0),
  PRIMARY KEY(store_id,kind,bucket)
);
INSERT INTO mulch_schema_migrations(version) VALUES (16) ON CONFLICT DO NOTHING;
COMMIT;
