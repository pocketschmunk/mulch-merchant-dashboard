BEGIN;
-- Operator-installed only. No startup migration, ledger changes, deletion, or grants.
CREATE TABLE IF NOT EXISTS mulch_tracking_sessions (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  request_id uuid NOT NULL,
  token_hash text NOT NULL CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  origin text NOT NULL CHECK (length(origin) BETWEEN 8 AND 300 AND origin ~ '^https://[^/]+$'),
  publication_id uuid NOT NULL,
  policy_version text NOT NULL CHECK (policy_version='mulch-tracking-2026-12-10'),
  analytics boolean NOT NULL CHECK (analytics),
  google_analytics boolean NOT NULL,
  meta_ads boolean NOT NULL,
  ad_user_data boolean NOT NULL,
  ad_personalization boolean NOT NULL,
  user_agent text CHECK (octet_length(user_agent)<=512),
  consent_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  UNIQUE(store_id,request_id),
  UNIQUE(store_id,token_hash),
  UNIQUE(store_id,id),
  CHECK (expires_at>consent_at AND expires_at<=consent_at+interval '24 hours'),
  CHECK (NOT ad_personalization OR ad_user_data),
  CHECK (meta_ads OR user_agent IS NULL)
);
CREATE INDEX IF NOT EXISTS mulch_tracking_sessions_origin ON mulch_tracking_sessions(store_id,origin);
CREATE TABLE IF NOT EXISTS mulch_tracking_checkout_sessions (
  checkout_id uuid PRIMARY KEY REFERENCES mulch_shopper_checkouts(id) ON DELETE RESTRICT,
  store_id uuid NOT NULL,
  session_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(store_id,session_id) REFERENCES mulch_tracking_sessions(store_id,id) ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS mulch_tracking_events (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL,
  session_id uuid NOT NULL,
  event_key text NOT NULL CHECK (length(event_key) BETWEEN 1 AND 180),
  kind text NOT NULL CHECK (kind IN ('session','cart','checkout','payment_attempt','payment')),
  source text NOT NULL CHECK (source IN ('browser','verified-fee-ledger')),
  checkout_id uuid REFERENCES mulch_shopper_checkouts(id) ON DELETE RESTRICT,
  payment_id text CHECK (payment_id ~ '^pay_[A-Za-z0-9]{1,100}$'),
  gross_minor bigint CHECK (gross_minor>0),
  fee_minor bigint CHECK (fee_minor>=0 AND fee_minor<gross_minor),
  items jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(items)='array' AND octet_length(items::text)<=5000),
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(store_id,session_id) REFERENCES mulch_tracking_sessions(store_id,id) ON DELETE RESTRICT,
  UNIQUE(store_id,event_key),
  CHECK ((kind='payment')=(source='verified-fee-ledger')),
  CHECK ((kind='payment')=(payment_id IS NOT NULL AND gross_minor IS NOT NULL AND fee_minor IS NOT NULL)),
  CHECK (kind NOT IN ('checkout','payment_attempt','payment') OR checkout_id IS NOT NULL),
  CHECK (kind='payment' OR (payment_id IS NULL AND gross_minor IS NULL AND fee_minor IS NULL AND items='[]'::jsonb))
);
CREATE UNIQUE INDEX IF NOT EXISTS mulch_tracking_payment_once ON mulch_tracking_events(payment_id) WHERE kind='payment';
CREATE UNIQUE INDEX IF NOT EXISTS mulch_tracking_checkout_once ON mulch_tracking_events(checkout_id,kind) WHERE checkout_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS mulch_tracking_events_stats ON mulch_tracking_events(store_id,occurred_at,kind);
CREATE INDEX IF NOT EXISTS mulch_tracking_events_session ON mulch_tracking_events(session_id);
CREATE TABLE IF NOT EXISTS mulch_tracking_outbox (
  id uuid PRIMARY KEY,
  event_id uuid NOT NULL REFERENCES mulch_tracking_events(id) ON DELETE RESTRICT,
  store_id uuid NOT NULL,
  session_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('meta','google')),
  destination_id text NOT NULL CHECK (length(destination_id) BETWEEN 1 AND 100),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','sending','received','rejected','unknown','cancelled','exhausted')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 5),
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  started_at timestamptz,
  last_issue text CHECK (last_issue IN ('consent_revoked','publication_unavailable','destination_unavailable','expired','provider_rejected','provider_unknown','provider_retry','retry_exhausted')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(store_id,session_id) REFERENCES mulch_tracking_sessions(store_id,id) ON DELETE RESTRICT,
  UNIQUE(event_id,provider)
);
CREATE INDEX IF NOT EXISTS mulch_tracking_outbox_due ON mulch_tracking_outbox(next_attempt_at,created_at) WHERE state='pending';
CREATE INDEX IF NOT EXISTS mulch_tracking_outbox_store ON mulch_tracking_outbox(store_id,state);
CREATE INDEX IF NOT EXISTS mulch_tracking_outbox_history ON mulch_tracking_outbox(store_id,created_at);
CREATE INDEX IF NOT EXISTS mulch_tracking_outbox_stale ON mulch_tracking_outbox(started_at) WHERE state='sending';
CREATE TABLE IF NOT EXISTS mulch_tracking_rate_limits (
  key_hash text NOT NULL CHECK (key_hash ~ '^[a-f0-9]{64}$'),
  window_start bigint NOT NULL,
  hits integer NOT NULL CHECK (hits BETWEEN 1 AND 100001),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY(key_hash,window_start)
);
CREATE INDEX IF NOT EXISTS mulch_tracking_rates_expiry ON mulch_tracking_rate_limits(expires_at);
INSERT INTO mulch_schema_migrations(version) VALUES(13) ON CONFLICT(version) DO NOTHING;
COMMIT;
