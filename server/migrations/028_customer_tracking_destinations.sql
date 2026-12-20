BEGIN;
-- Explicit additive installation; no original payment or tracking receipt changes.
CREATE TABLE IF NOT EXISTS mulch_tracking_destinations (
  id uuid PRIMARY KEY,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  request_id uuid NOT NULL,
  provider text NOT NULL CHECK(provider IN ('meta','google','google_ads')),
  destination_id text NOT NULL CHECK(length(destination_id) BETWEEN 1 AND 100),
  mode text NOT NULL CHECK(mode IN ('server','browser','both')),
  config jsonb NOT NULL CHECK(jsonb_typeof(config)='object' AND octet_length(config::text)<=2000),
  config_hash text NOT NULL CHECK(config_hash ~ '^[a-f0-9]{64}$'),
  credentials_ciphertext text CHECK(length(credentials_ciphertext) BETWEEN 20 AND 12000),
  enabled boolean NOT NULL DEFAULT true,
  validation_state text NOT NULL DEFAULT 'local_valid' CHECK(validation_state IN ('local_valid','verified_read','payload_valid','rejected','unknown')),
  checked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  disconnected_at timestamptz,
  UNIQUE(store_id,request_id), UNIQUE(store_id,id),
  CHECK((provider='meta') OR mode<>'both'),
  CHECK(provider<>'google_ads' OR (mode='browser' AND credentials_ciphertext IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS mulch_tracking_destination_current ON mulch_tracking_destinations(store_id,provider) WHERE disconnected_at IS NULL;
CREATE INDEX IF NOT EXISTS mulch_tracking_destination_owner ON mulch_tracking_destinations(owner_id,store_id,created_at);
CREATE OR REPLACE FUNCTION mulch_tracking_destination_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'tracking destination identity is immutable'; END IF;
  IF TG_OP='INSERT' AND NOT EXISTS(SELECT 1 FROM mulch_app_stores WHERE id=NEW.store_id AND owner_id=NEW.owner_id) THEN
    RAISE EXCEPTION 'tracking destination owner mismatch';
  END IF;
  IF TG_OP='UPDATE' AND (NEW.id,NEW.store_id,NEW.owner_id,NEW.request_id,NEW.provider,NEW.destination_id,NEW.mode,NEW.config,NEW.config_hash,NEW.credentials_ciphertext,NEW.created_at)
    IS DISTINCT FROM (OLD.id,OLD.store_id,OLD.owner_id,OLD.request_id,OLD.provider,OLD.destination_id,OLD.mode,OLD.config,OLD.config_hash,OLD.credentials_ciphertext,OLD.created_at) THEN
    RAISE EXCEPTION 'tracking destination identity is immutable';
  END IF;
  IF TG_OP='UPDATE' AND OLD.disconnected_at IS NOT NULL AND (NEW.disconnected_at IS DISTINCT FROM OLD.disconnected_at OR NEW.enabled) THEN
    RAISE EXCEPTION 'disconnected tracking destination cannot reactivate';
  END IF;
  RETURN NEW;
END $$;
DO $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='mulch_tracking_destination_identity') THEN
    CREATE TRIGGER mulch_tracking_destination_identity BEFORE INSERT OR UPDATE OR DELETE ON mulch_tracking_destinations FOR EACH ROW EXECUTE FUNCTION mulch_tracking_destination_guard();
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS mulch_tracking_outbox_destinations (
  job_id uuid PRIMARY KEY REFERENCES mulch_tracking_outbox(id) ON DELETE RESTRICT,
  store_id uuid NOT NULL,
  destination_id uuid NOT NULL,
  FOREIGN KEY(store_id,destination_id) REFERENCES mulch_tracking_destinations(store_id,id) ON DELETE RESTRICT
);
CREATE OR REPLACE FUNCTION mulch_tracking_outbox_destination_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'tracking outbox destination is immutable'; END IF;
  IF NOT EXISTS(SELECT 1 FROM mulch_tracking_outbox o JOIN mulch_tracking_destinations d ON d.id=NEW.destination_id
    WHERE o.id=NEW.job_id AND o.store_id=NEW.store_id AND d.store_id=NEW.store_id AND o.provider=d.provider AND o.destination_id=d.destination_id) THEN
    RAISE EXCEPTION 'tracking outbox destination mismatch';
  END IF;
  RETURN NEW;
END $$;
DO $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='mulch_tracking_outbox_destination_identity') THEN
    CREATE TRIGGER mulch_tracking_outbox_destination_identity BEFORE INSERT OR UPDATE OR DELETE ON mulch_tracking_outbox_destinations FOR EACH ROW EXECUTE FUNCTION mulch_tracking_outbox_destination_guard();
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS mulch_tracking_session_ads (
  session_id uuid PRIMARY KEY,
  store_id uuid NOT NULL,
  google_ads boolean NOT NULL,
  browser_tags boolean NOT NULL,
  FOREIGN KEY(store_id,session_id) REFERENCES mulch_tracking_sessions(store_id,id) ON DELETE RESTRICT
);
CREATE OR REPLACE FUNCTION mulch_tracking_ads_consent_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'tracking Ads consent is immutable; revoke the original session instead'; END $$;
DO $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='mulch_tracking_ads_consent_identity') THEN
    CREATE TRIGGER mulch_tracking_ads_consent_identity BEFORE UPDATE OR DELETE ON mulch_tracking_session_ads FOR EACH ROW EXECUTE FUNCTION mulch_tracking_ads_consent_guard();
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS mulch_tracking_browser_receipts (
  event_id uuid NOT NULL REFERENCES mulch_tracking_events(id) ON DELETE RESTRICT,
  store_id uuid NOT NULL,
  session_id uuid NOT NULL,
  provider text NOT NULL CHECK(provider IN ('meta','google','google_ads')),
  destination_id uuid NOT NULL,
  reserved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  -- A reservation is NOT provider acceptance. A lost browser response is never replayed.
  PRIMARY KEY(event_id,provider),
  FOREIGN KEY(store_id,session_id) REFERENCES mulch_tracking_sessions(store_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(store_id,destination_id) REFERENCES mulch_tracking_destinations(store_id,id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS mulch_tracking_browser_receipt_store ON mulch_tracking_browser_receipts(store_id,reserved_at);
CREATE OR REPLACE FUNCTION mulch_tracking_browser_receipt_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'tracking browser receipt is immutable'; END IF;
  IF NOT EXISTS(SELECT 1 FROM mulch_tracking_events WHERE id=NEW.event_id AND store_id=NEW.store_id AND session_id=NEW.session_id) THEN
    RAISE EXCEPTION 'tracking browser receipt ownership mismatch';
  END IF;
  RETURN NEW;
END $$;
DO $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname='mulch_tracking_browser_receipt_identity') THEN
    CREATE TRIGGER mulch_tracking_browser_receipt_identity BEFORE INSERT OR UPDATE OR DELETE ON mulch_tracking_browser_receipts FOR EACH ROW EXECUTE FUNCTION mulch_tracking_browser_receipt_guard();
  END IF;
END $$;
INSERT INTO mulch_schema_migrations(version) VALUES(28) ON CONFLICT(version) DO NOTHING;
COMMIT;
