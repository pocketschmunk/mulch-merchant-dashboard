BEGIN;
-- Explicit operator installation only. Local schedule receipts, not provider
-- acceptance, payment authority, new enrollment, delivery editing or fee changes.
-- This adds only its own table/function/trigger/index and migration marker.
CREATE TABLE IF NOT EXISTS mulch_customer_subscription_portal_changes (
  action_id uuid PRIMARY KEY,
  subscription_id uuid NOT NULL REFERENCES mulch_customer_subscriptions(id) ON DELETE RESTRICT,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL,
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id<>'biz_9mMz04b8KEJcd7'),
  customer_subject text NOT NULL CHECK (customer_subject ~ '^user_[A-Za-z0-9]{1,100}$'),
  type text NOT NULL CHECK (type IN ('cancel','pause','resume')),
  input_hash text NOT NULL CHECK (input_hash ~ '^[a-f0-9]{64}$'),
  -- Exact safe normalized result at mutation time. Never reconstructed from
  -- current subscription state, which may have changed since this action.
  result jsonb NOT NULL CHECK (jsonb_typeof(result)='object' AND octet_length(result::text)<=16000),
  result_hash text NOT NULL CHECK (result_hash ~ '^[a-f0-9]{64}$'),
  committed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((result->>'verified') IS NOT DISTINCT FROM 'true'
    AND (result->>'actionId') IS NOT DISTINCT FROM action_id::text
    AND (result->>'storeId') IS NOT DISTINCT FROM store_id::text
    AND (result->>'customerId') IS NOT DISTINCT FROM customer_subject
    AND (result->>'accountId') IS NOT DISTINCT FROM account_id
    AND (result->'subscription'->>'verified') IS NOT DISTINCT FROM 'true'
    AND (result->'subscription'->>'id') IS NOT DISTINCT FROM subscription_id::text
    AND (result->'subscription'->>'storeId') IS NOT DISTINCT FROM store_id::text
    AND (result->'subscription'->>'customerId') IS NOT DISTINCT FROM customer_subject
    AND (result->'subscription'->>'accountId') IS NOT DISTINCT FROM account_id)
);
CREATE INDEX IF NOT EXISTS mulch_customer_subscription_portal_changes_subscription
  ON mulch_customer_subscription_portal_changes(store_id,subscription_id,committed_at);
CREATE OR REPLACE FUNCTION mulch_customer_subscription_portal_changes_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Customer subscription portal action receipts are immutable' USING ERRCODE='23514';
END;
$$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
    WHERE tgname='mulch_customer_subscription_portal_changes_immutable'
      AND tgrelid='mulch_customer_subscription_portal_changes'::regclass) THEN
    CREATE TRIGGER mulch_customer_subscription_portal_changes_immutable
      BEFORE UPDATE OR DELETE ON mulch_customer_subscription_portal_changes
      FOR EACH ROW EXECUTE FUNCTION mulch_customer_subscription_portal_changes_immutable();
  END IF;
END $$;
INSERT INTO mulch_schema_migrations(version) VALUES(18) ON CONFLICT(version) DO NOTHING;
COMMIT;
