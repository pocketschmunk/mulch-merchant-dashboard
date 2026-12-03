BEGIN;
-- Explicit additive source migration. No fee/readiness/customer-payment tables are changed.
CREATE TABLE IF NOT EXISTS mulch_merchant_whop_accounts (
  store_id uuid PRIMARY KEY REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  parent_account_id text NOT NULL CHECK (parent_account_id='biz_9mMz04b8KEJcd7'),
  external_id text NOT NULL UNIQUE CHECK (external_id='mulch-store:' || store_id::text),
  email text NOT NULL CHECK (length(email)<=254 AND email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'),
  country text NOT NULL CHECK (country ~ '^[A-Z]{2}$'),
  store_country text NOT NULL CHECK (store_country ~ '^[A-Z]{2}$'),
  shop_domain text NOT NULL CHECK (shop_domain ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$'),
  shop_id text NOT NULL CHECK (shop_id ~ '^gid://shopify/Shop/[0-9]+$'),
  app_origin text NOT NULL CHECK (app_origin ~ '^https://[a-z0-9.-]+\.[a-z]{2,63}$'),
  account_id text UNIQUE CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id<>'biz_9mMz04b8KEJcd7'),
  state text NOT NULL DEFAULT 'provisioning' CHECK (state IN ('provisioning','bound','blocked')),
  create_request jsonb NOT NULL CHECK (jsonb_typeof(create_request)='object' AND octet_length(create_request::text)<=4096),
  idempotency_key text NOT NULL UNIQUE CHECK (idempotency_key='mulch-merchant-whop-v1:' || store_id::text),
  create_started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  issue_code text CHECK (issue_code IN ('provider_unavailable','provider_rejected','provider_conflict','evidence_invalid','link_invalid','binding_changed','access_changed')),
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(evidence)='object' AND octet_length(evidence::text)<=20000),
  last_checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (store_id,owner_id),
  CHECK (state<>'bound' OR account_id IS NOT NULL),
  CHECK (create_request=jsonb_build_object('email',email,'title','Mulch ' || left(store_id::text,8),'country',country,
    'external_id',external_id,'metadata',jsonb_build_object('mulch_store_id',store_id::text),'send_customer_emails',false))
);
CREATE TABLE IF NOT EXISTS mulch_merchant_whop_links (
  nonce_hash text PRIMARY KEY CHECK (nonce_hash ~ '^[a-f0-9]{64}$'),
  store_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  session_hash text NOT NULL CHECK (session_hash ~ '^[a-f0-9]{64}$'),
  use_case text NOT NULL CHECK (use_case IN ('account_onboarding','payouts_portal')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL,
  returned_at timestamptz,
  FOREIGN KEY (store_id,owner_id) REFERENCES mulch_merchant_whop_accounts(store_id,owner_id) ON DELETE RESTRICT,
  CHECK (expires_at>created_at AND expires_at<=created_at+interval '15 minutes')
);
CREATE INDEX IF NOT EXISTS mulch_merchant_whop_links_expiry ON mulch_merchant_whop_links(store_id,expires_at);
CREATE OR REPLACE FUNCTION mulch_merchant_whop_binding_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'Merchant account mapping is permanent' USING ERRCODE='23514';
  END IF;
  IF ROW(NEW.store_id,NEW.owner_id,NEW.parent_account_id,NEW.external_id,NEW.email,NEW.country,NEW.store_country,NEW.shop_domain,NEW.shop_id,
    NEW.app_origin,NEW.create_request,NEW.idempotency_key,NEW.create_started_at,NEW.created_at)
    IS DISTINCT FROM ROW(OLD.store_id,OLD.owner_id,OLD.parent_account_id,OLD.external_id,OLD.email,OLD.country,OLD.store_country,OLD.shop_domain,OLD.shop_id,
    OLD.app_origin,OLD.create_request,OLD.idempotency_key,OLD.create_started_at,OLD.created_at)
    OR (OLD.account_id IS NOT NULL AND NEW.account_id IS DISTINCT FROM OLD.account_id)
    OR (OLD.state='blocked' AND NEW.state<>'blocked') THEN
    RAISE EXCEPTION 'Merchant identity and provisioning intent are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS mulch_merchant_whop_binding_immutable ON mulch_merchant_whop_accounts;
CREATE TRIGGER mulch_merchant_whop_binding_immutable BEFORE UPDATE OR DELETE ON mulch_merchant_whop_accounts
  FOR EACH ROW EXECUTE FUNCTION mulch_merchant_whop_binding_immutable();
CREATE OR REPLACE FUNCTION mulch_merchant_whop_link_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.nonce_hash,NEW.store_id,NEW.owner_id,NEW.session_hash,NEW.use_case,NEW.created_at)
    IS DISTINCT FROM ROW(OLD.nonce_hash,OLD.store_id,OLD.owner_id,OLD.session_hash,OLD.use_case,OLD.created_at)
    OR NEW.expires_at>OLD.expires_at
    OR (OLD.returned_at IS NOT NULL AND NEW.returned_at IS DISTINCT FROM OLD.returned_at) THEN
    RAISE EXCEPTION 'Merchant callback cannot be reassigned or renewed' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS mulch_merchant_whop_link_immutable ON mulch_merchant_whop_links;
CREATE TRIGGER mulch_merchant_whop_link_immutable BEFORE UPDATE ON mulch_merchant_whop_links
  FOR EACH ROW EXECUTE FUNCTION mulch_merchant_whop_link_immutable();
INSERT INTO mulch_schema_migrations(version) VALUES(5) ON CONFLICT(version) DO NOTHING;
COMMIT;
