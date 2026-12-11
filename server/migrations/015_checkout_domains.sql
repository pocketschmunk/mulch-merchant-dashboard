BEGIN;
-- Explicit operator installation only. No startup migration, grants, store
-- reassignment, ledger/payment changes, DNS changes or provider actions.
CREATE TABLE IF NOT EXISTS mulch_checkout_domains (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL UNIQUE REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  shop_domain text NOT NULL CHECK (shop_domain ~ '^[a-z0-9][a-z0-9-]*\.myshopify\.com$'),
  shop_id text NOT NULL CHECK (shop_id ~ '^gid://shopify/Shop/[1-9][0-9]*$'),
  primary_domain text NOT NULL CHECK (length(primary_domain) BETWEEN 3 AND 253 AND primary_domain=lower(primary_domain)),
  hostname text NOT NULL UNIQUE CHECK (length(hostname) BETWEEN 3 AND 253 AND hostname=lower(hostname)
    AND hostname ~ '^[a-z0-9][a-z0-9.-]+[a-z0-9]$'),
  render_service_id text NOT NULL CHECK (render_service_id='srv-dc3mffl9el5s738v1960'),
  render_owner_id text NOT NULL CHECK (render_owner_id='tea-dbtall6k1f9s73bbkdog'),
  canonical_target text NOT NULL CHECK (canonical_target ~ '^[a-z0-9][a-z0-9-]*\.onrender\.com$'),
  challenge text NOT NULL CHECK (challenge ~ '^mulch-checkout-v1=[0-9a-f-]{36}:[A-Za-z0-9_-]{43}$'),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','verified','blocked','disabled')),
  issue text CHECK (issue IN ('ownership_required','dns_target_mismatch','domain_registration_required',
    'registration_unknown','render_unverified','tls_unhealthy','verification_unavailable','binding_changed','disabled')),
  provider_domain_id text CHECK (length(provider_domain_id) BETWEEN 1 AND 200),
  registration_started_at timestamptz,
  verification_nonce uuid,
  next_check_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  last_checked_at timestamptz,
  verified_until timestamptz,
  ssl_not_before timestamptz,
  ssl_not_after timestamptz,
  ssl_fingerprint text CHECK (ssl_fingerprint ~ '^([0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$'),
  disabled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (challenge LIKE 'mulch-checkout-v1=' || id::text || ':%'),
  CHECK ((disabled_at IS NULL)=(state<>'disabled')),
  CHECK (verified_until IS NULL OR (last_checked_at IS NOT NULL AND verified_until>last_checked_at
    AND verified_until<=last_checked_at+interval '5 minutes')),
  CHECK (state<>'verified' OR (provider_domain_id IS NOT NULL AND issue IS NULL AND verified_until IS NOT NULL
    AND ssl_not_before IS NOT NULL AND ssl_not_after>=verified_until AND ssl_not_before<=last_checked_at
    AND ssl_fingerprint IS NOT NULL AND verification_nonce IS NULL))
);
CREATE INDEX IF NOT EXISTS mulch_checkout_domains_health ON mulch_checkout_domains(state,verified_until);
CREATE OR REPLACE FUNCTION mulch_checkout_domain_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN
    RAISE EXCEPTION 'Checkout domain reservations are permanent' USING ERRCODE='23514';
  END IF;
  IF (to_jsonb(NEW)-ARRAY['state','issue','provider_domain_id','registration_started_at','verification_nonce',
      'next_check_at','last_checked_at','verified_until','ssl_not_before','ssl_not_after','ssl_fingerprint','disabled_at','updated_at'])
    IS DISTINCT FROM (to_jsonb(OLD)-ARRAY['state','issue','provider_domain_id','registration_started_at','verification_nonce',
      'next_check_at','last_checked_at','verified_until','ssl_not_before','ssl_not_after','ssl_fingerprint','disabled_at','updated_at'])
    OR (OLD.provider_domain_id IS NOT NULL AND NEW.provider_domain_id IS DISTINCT FROM OLD.provider_domain_id)
    OR (OLD.registration_started_at IS NOT NULL AND NEW.registration_started_at IS DISTINCT FROM OLD.registration_started_at)
    OR (OLD.disabled_at IS NOT NULL AND (NEW.disabled_at IS DISTINCT FROM OLD.disabled_at OR NEW.state<>'disabled')) THEN
    RAISE EXCEPTION 'Original checkout domain and exact-store bindings are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='mulch_checkout_domains'::regclass
    AND tgname='mulch_checkout_domain_immutable' AND NOT tgisinternal) THEN
    CREATE TRIGGER mulch_checkout_domain_immutable BEFORE UPDATE OR DELETE ON mulch_checkout_domains
      FOR EACH ROW EXECUTE FUNCTION mulch_checkout_domain_immutable();
  END IF;
END $$;
-- Consent is recorded only after the existing checkout runtime authenticates
-- the newly created checkout capability. A capability obtained elsewhere does
-- not silently consent to this custom-domain flow. No bearer token is stored.
CREATE TABLE IF NOT EXISTS mulch_checkout_domain_buyer_consents (
  checkout_id uuid PRIMARY KEY,
  domain_id uuid NOT NULL REFERENCES mulch_checkout_domains(id) ON DELETE RESTRICT,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  shop_domain text NOT NULL,
  policy_version text NOT NULL CHECK (policy_version='mulch-domain-checkout-2026-12-10'),
  capability_hash text NOT NULL CHECK (capability_hash ~ '^[0-9a-f]{64}$'),
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE OR REPLACE FUNCTION mulch_checkout_domain_consent_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Checkout domain buyer consent receipts are immutable' USING ERRCODE='23514';
END;
$$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='mulch_checkout_domain_buyer_consents'::regclass
    AND tgname='mulch_checkout_domain_consent_immutable' AND NOT tgisinternal) THEN
    CREATE TRIGGER mulch_checkout_domain_consent_immutable BEFORE UPDATE OR DELETE ON mulch_checkout_domain_buyer_consents
      FOR EACH ROW EXECUTE FUNCTION mulch_checkout_domain_consent_immutable();
  END IF;
END $$;
INSERT INTO mulch_schema_migrations(version) VALUES(15) ON CONFLICT(version) DO NOTHING;
COMMIT;
