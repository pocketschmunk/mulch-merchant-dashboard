BEGIN;
-- Operator-installed only. No grants, DNS/provider calls, plan changes or startup
-- installation. Preserve every original permanent domain/unknown-write marker.
CREATE UNIQUE INDEX IF NOT EXISTS mulch_checkout_domain_provisioning_binding
  ON mulch_checkout_domains(id,store_id,owner_id,shop_domain,hostname,render_service_id,render_owner_id,canonical_target);
CREATE TABLE IF NOT EXISTS mulch_checkout_domain_provisioning_operations (
  id uuid PRIMARY KEY,
  domain_id uuid NOT NULL,
  store_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  shop_domain text NOT NULL,
  hostname text NOT NULL,
  render_service_id text NOT NULL CHECK(render_service_id='srv-dc3mffl9el5s738v1960'),
  render_owner_id text NOT NULL CHECK(render_owner_id='tea-dbtall6k1f9s73bbkdog'),
  canonical_target text NOT NULL,
  operation text NOT NULL CHECK(operation IN ('register','verify')),
  claim_hash text NOT NULL CHECK(claim_hash ~ '^[0-9a-f]{64}$'),
  dns_proof_hash text NOT NULL CHECK(dns_proof_hash ~ '^[0-9a-f]{64}$'),
  merchant_confirmed boolean NOT NULL CHECK(merchant_confirmed=true),
  cost_acknowledged boolean NOT NULL CHECK(cost_acknowledged=true),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(domain_id,operation),
  UNIQUE(hostname,operation),
  UNIQUE(id,domain_id,store_id,owner_id,shop_domain,hostname,render_service_id,render_owner_id,canonical_target,operation),
  FOREIGN KEY(domain_id,store_id,owner_id,shop_domain,hostname,render_service_id,render_owner_id,canonical_target)
    REFERENCES mulch_checkout_domains(id,store_id,owner_id,shop_domain,hostname,render_service_id,render_owner_id,canonical_target) ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS mulch_checkout_domain_provisioning_receipts (
  operation_id uuid PRIMARY KEY,
  domain_id uuid NOT NULL,
  store_id uuid NOT NULL,
  owner_id uuid NOT NULL,
  shop_domain text NOT NULL,
  hostname text NOT NULL,
  render_service_id text NOT NULL,
  render_owner_id text NOT NULL,
  canonical_target text NOT NULL,
  operation text NOT NULL,
  provider_domain_id text NOT NULL CHECK(provider_domain_id ~ '^[A-Za-z0-9_-]{1,200}$'),
  outcome text NOT NULL CHECK((operation='register' AND outcome='registered') OR (operation='verify' AND outcome='verification_triggered')),
  observed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(domain_id,operation),
  FOREIGN KEY(operation_id,domain_id,store_id,owner_id,shop_domain,hostname,render_service_id,render_owner_id,canonical_target,operation)
    REFERENCES mulch_checkout_domain_provisioning_operations(id,domain_id,store_id,owner_id,shop_domain,hostname,render_service_id,render_owner_id,canonical_target,operation) ON DELETE RESTRICT
);
CREATE OR REPLACE FUNCTION mulch_checkout_domain_provisioning_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Original domain provisioning intents and native acceptance receipts are immutable' USING ERRCODE='23514';
END;
$$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='mulch_checkout_domain_provisioning_operations'::regclass
    AND tgname='mulch_checkout_domain_operation_immutable' AND NOT tgisinternal) THEN
    CREATE TRIGGER mulch_checkout_domain_operation_immutable BEFORE UPDATE OR DELETE ON mulch_checkout_domain_provisioning_operations
      FOR EACH ROW EXECUTE FUNCTION mulch_checkout_domain_provisioning_immutable();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='mulch_checkout_domain_provisioning_receipts'::regclass
    AND tgname='mulch_checkout_domain_receipt_immutable' AND NOT tgisinternal) THEN
    CREATE TRIGGER mulch_checkout_domain_receipt_immutable BEFORE UPDATE OR DELETE ON mulch_checkout_domain_provisioning_receipts
      FOR EACH ROW EXECUTE FUNCTION mulch_checkout_domain_provisioning_immutable();
  END IF;
END $$;
INSERT INTO mulch_schema_migrations(version) VALUES(29) ON CONFLICT(version) DO NOTHING;
COMMIT;
