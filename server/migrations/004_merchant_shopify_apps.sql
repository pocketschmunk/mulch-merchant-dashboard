BEGIN;
-- Explicit opt-in installation only; normal startup never applies this migration.
-- Public app IDs are permanently owned by one exact tenant/store/domain, including
-- after uninstall/redaction. No credential or token is stored in this binding.
CREATE TABLE IF NOT EXISTS mulch_shopify_app_bindings (
  client_id text PRIMARY KEY CHECK (client_id ~ '^[A-Za-z0-9_-]{16,128}$'),
  store_id uuid NOT NULL REFERENCES mulch_shopify_connections(store_id),
  owner_id uuid NOT NULL REFERENCES mulch_users(id),
  shop_domain text NOT NULL CHECK (shop_domain ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (client_id,store_id,owner_id,shop_domain)
);
CREATE OR REPLACE FUNCTION mulch_shopify_app_binding_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Shopify app identity bindings are permanent' USING ERRCODE='23514';
END;
$$;
DROP TRIGGER IF EXISTS mulch_shopify_app_binding_immutable ON mulch_shopify_app_bindings;
CREATE TRIGGER mulch_shopify_app_binding_immutable BEFORE UPDATE OR DELETE ON mulch_shopify_app_bindings
  FOR EACH ROW EXECUTE FUNCTION mulch_shopify_app_binding_immutable();
-- Pending and active generations coexist. Replacing a pending generation does
-- not overwrite the active secret or token AAD. Retired secrets are wiped.
CREATE TABLE IF NOT EXISTS mulch_shopify_app_credentials (
  store_id uuid NOT NULL REFERENCES mulch_shopify_connections(store_id),
  generation integer NOT NULL CHECK (generation>0),
  client_id text NOT NULL,
  owner_id uuid NOT NULL,
  shop_domain text NOT NULL,
  secret_ciphertext text CHECK (octet_length(secret_ciphertext)<=1024),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (store_id,generation),
  FOREIGN KEY (client_id,store_id,owner_id,shop_domain)
    REFERENCES mulch_shopify_app_bindings(client_id,store_id,owner_id,shop_domain)
);
ALTER TABLE mulch_shopify_connections ADD COLUMN IF NOT EXISTS active_merchant_generation integer;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='mulch_shopify_connections'::regclass AND conname='mulch_shopify_active_merchant_app_fk') THEN
    ALTER TABLE mulch_shopify_connections ADD CONSTRAINT mulch_shopify_active_merchant_app_fk
      FOREIGN KEY (store_id,active_merchant_generation) REFERENCES mulch_shopify_app_credentials(store_id,generation);
  END IF;
END $$;
INSERT INTO mulch_schema_migrations(version) VALUES (4) ON CONFLICT DO NOTHING;
COMMIT;
