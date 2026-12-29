BEGIN;
-- Additive, explicit operator installation. No fee, payment, plan or original terms updates.
CREATE TABLE IF NOT EXISTS mulch_customer_retention_quotes (
  id uuid PRIMARY KEY,
  intent_id uuid NOT NULL REFERENCES mulch_customer_offer_cancellation_intents(id) ON DELETE RESTRICT,
  publication_id uuid NOT NULL REFERENCES mulch_customer_upsell_publications(id) ON DELETE RESTRICT,
  offer_id uuid NOT NULL REFERENCES mulch_app_resources(id) ON DELETE RESTRICT,
  offer_version integer NOT NULL CHECK (offer_version>0),
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  subscription_id uuid NOT NULL REFERENCES mulch_customer_subscriptions(id) ON DELETE RESTRICT,
  cycle_number integer NOT NULL CHECK (cycle_number BETWEEN 1 AND 120),
  shop_domain text NOT NULL,
  shop_id text NOT NULL CHECK (shop_id ~ '^gid://shopify/Shop/[1-9][0-9]*$'),
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$' AND account_id<>'biz_9mMz04b8KEJcd7'),
  subscription_terms_hash text NOT NULL CHECK (subscription_terms_hash ~ '^[a-f0-9]{64}$'),
  terms_hash text NOT NULL CHECK (terms_hash ~ '^[a-f0-9]{64}$'),
  discount_percent integer NOT NULL CHECK (discount_percent BETWEEN 1 AND 90),
  basis_points integer NOT NULL CHECK (basis_points BETWEEN 1 AND 9999),
  proof_ciphertext text NOT NULL CHECK (octet_length(proof_ciphertext)<=150000),
  due_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(id,store_id,owner_id,subscription_id,cycle_number),
  CHECK (expires_at>created_at AND expires_at<=created_at+interval '15 minutes' AND expires_at<=due_at)
);
CREATE TABLE IF NOT EXISTS mulch_customer_retention_agreements (
  id uuid PRIMARY KEY REFERENCES mulch_customer_upsell_acceptances(id) ON DELETE RESTRICT,
  quote_id uuid NOT NULL UNIQUE REFERENCES mulch_customer_retention_quotes(id) ON DELETE RESTRICT,
  intent_id uuid NOT NULL UNIQUE REFERENCES mulch_customer_offer_cancellation_intents(id) ON DELETE RESTRICT,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  subscription_id uuid NOT NULL REFERENCES mulch_customer_subscriptions(id) ON DELETE RESTRICT,
  cycle_number integer NOT NULL CHECK (cycle_number BETWEEN 1 AND 120),
  terms_hash text NOT NULL CHECK (terms_hash ~ '^[a-f0-9]{64}$'),
  consent_hash text NOT NULL CHECK (consent_hash ~ '^[a-f0-9]{64}$'),
  accepted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(subscription_id,cycle_number),
  UNIQUE(id,store_id,owner_id,subscription_id,cycle_number),
  FOREIGN KEY(quote_id,store_id,owner_id,subscription_id,cycle_number)
    REFERENCES mulch_customer_retention_quotes(id,store_id,owner_id,subscription_id,cycle_number) ON DELETE RESTRICT
);
CREATE TABLE IF NOT EXISTS mulch_customer_retention_consumptions (
  agreement_id uuid PRIMARY KEY REFERENCES mulch_customer_retention_agreements(id) ON DELETE RESTRICT,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  subscription_id uuid NOT NULL REFERENCES mulch_customer_subscriptions(id) ON DELETE RESTRICT,
  cycle_number integer NOT NULL CHECK (cycle_number BETWEEN 1 AND 120),
  cycle_id uuid NOT NULL UNIQUE REFERENCES mulch_customer_subscription_cycles(id) ON DELETE RESTRICT,
  checkout_id uuid NOT NULL UNIQUE REFERENCES mulch_shopper_checkouts(id) ON DELETE RESTRICT,
  snapshot_config_hash text NOT NULL CHECK (snapshot_config_hash ~ '^[a-f0-9]{64}$'),
  consumed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(subscription_id,cycle_number),
  FOREIGN KEY(agreement_id,store_id,owner_id,subscription_id,cycle_number)
    REFERENCES mulch_customer_retention_agreements(id,store_id,owner_id,subscription_id,cycle_number) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS mulch_customer_retention_quotes_owner ON mulch_customer_retention_quotes(store_id,owner_id,subscription_id,cycle_number);
CREATE INDEX IF NOT EXISTS mulch_customer_retention_agreements_owner ON mulch_customer_retention_agreements(store_id,owner_id,subscription_id,cycle_number);
CREATE OR REPLACE FUNCTION mulch_customer_retention_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Retention quote, consent and single-cycle consumption identity are immutable' USING ERRCODE='23514';
END $$;
CREATE OR REPLACE FUNCTION mulch_customer_retention_owned_insert() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE q mulch_customer_retention_quotes; s mulch_customer_subscriptions; a mulch_customer_upsell_acceptances;
  c mulch_customer_subscription_cycles; k mulch_shopper_checkouts; delivery_conflict boolean;
BEGIN
  SELECT * INTO s FROM mulch_customer_subscriptions WHERE id=NEW.subscription_id FOR UPDATE;
  IF NOT FOUND OR s.store_id<>NEW.store_id OR s.owner_id<>NEW.owner_id THEN
    RAISE EXCEPTION 'Retention subscription ownership mismatch' USING ERRCODE='23514';
  END IF;
  IF TG_TABLE_NAME='mulch_customer_retention_quotes' THEN
    q=NEW;
  ELSE
    SELECT quotes.* INTO q FROM mulch_customer_retention_quotes quotes
      WHERE quotes.id=CASE WHEN TG_TABLE_NAME='mulch_customer_retention_agreements' THEN (to_jsonb(NEW)->>'quote_id')::uuid
        ELSE (SELECT quote_id FROM mulch_customer_retention_agreements WHERE id=(to_jsonb(NEW)->>'agreement_id')::uuid) END;
    IF NOT FOUND THEN RAISE EXCEPTION 'Retention quote missing' USING ERRCODE='23514'; END IF;
  END IF;
  IF s.account_id<>q.account_id OR s.shop_id<>q.shop_id OR s.shop_domain<>q.shop_domain OR s.terms_hash<>q.subscription_terms_hash
    OR s.state<>'active' OR s.canceled_at IS NOT NULL OR s.issue IS NOT NULL
    OR NOT EXISTS(SELECT 1 FROM mulch_app_stores WHERE id=s.store_id AND owner_id=s.owner_id AND shop_domain=s.shop_domain)
    OR NOT EXISTS(SELECT 1 FROM mulch_customer_upsell_publications p JOIN mulch_app_resources r ON r.id=p.offer_id AND r.store_id=p.store_id
      WHERE p.id=q.publication_id AND p.enabled AND p.kind='retention' AND p.offer_id=q.offer_id AND p.offer_version=q.offer_version
        AND r.version=q.offer_version AND r.kind='cancel-flow' AND (r.config->>'retentionDiscountPercent')::integer=q.discount_percent
        AND p.store_id=q.store_id AND p.owner_id=q.owner_id AND p.account_id=q.account_id AND p.shop_id=q.shop_id AND p.shop_domain=q.shop_domain)
  THEN RAISE EXCEPTION 'Current Premium retention publication and subscription binding required' USING ERRCODE='23514'; END IF;
  -- Separate delivery consent cannot silently replace the address/total quoted here.
  -- Both features lock the subscription row, so a race fails closed before money.
  IF to_regclass('mulch_customer_delivery_acceptances') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS(SELECT 1 FROM mulch_customer_delivery_acceptances a JOIN mulch_customer_delivery_seeds d ON d.delivery_id=a.delivery_id WHERE a.subscription_id=$1 AND d.cycle_number=$2)'
      INTO delivery_conflict USING NEW.subscription_id,NEW.cycle_number;
    IF delivery_conflict THEN RAISE EXCEPTION 'Conflicting delivery and retention consents require a combined fresh quote' USING ERRCODE='23514'; END IF;
  END IF;
  IF to_regclass('mulch_customer_delivery_consumptions') IS NOT NULL THEN
    EXECUTE 'SELECT EXISTS(SELECT 1 FROM mulch_customer_delivery_consumptions WHERE subscription_id=$1 AND cycle_number=$2)'
      INTO delivery_conflict USING NEW.subscription_id,NEW.cycle_number;
    IF delivery_conflict THEN RAISE EXCEPTION 'Delivery already consumed this cycle' USING ERRCODE='23514'; END IF;
  END IF;
  IF TG_TABLE_NAME IN ('mulch_customer_retention_quotes','mulch_customer_retention_agreements') THEN
    IF s.current_cycle+1<>q.cycle_number OR date_trunc('milliseconds',s.next_renewal_at) IS DISTINCT FROM date_trunc('milliseconds',q.due_at) OR q.expires_at<=clock_timestamp()
      OR EXISTS(SELECT 1 FROM mulch_customer_subscription_cycles WHERE subscription_id=s.id AND cycle_number=q.cycle_number)
      OR NOT EXISTS(SELECT 1 FROM mulch_customer_offer_cancellation_intents i WHERE i.id=q.intent_id AND i.subscription_id=s.id
        AND i.store_id=s.store_id AND i.owner_id=s.owner_id AND i.cycle_number=q.cycle_number AND i.expires_at>=q.expires_at)
    THEN RAISE EXCEPTION 'Retention is only available before the unsubmitted next cycle' USING ERRCODE='23514'; END IF;
  END IF;
  IF TG_TABLE_NAME='mulch_customer_retention_agreements' THEN
    SELECT * INTO a FROM mulch_customer_upsell_acceptances WHERE id=NEW.id;
    IF NOT FOUND OR a.kind<>'retention' OR a.store_id<>NEW.store_id OR a.owner_id<>NEW.owner_id OR a.source_id<>q.intent_id
      OR a.publication_id<>q.publication_id OR a.offer_id<>q.offer_id OR a.offer_version<>q.offer_version
      OR a.account_id<>q.account_id OR a.shop_id<>q.shop_id OR a.shop_domain<>q.shop_domain
      OR a.submission_started_at IS NULL OR a.accepted_at IS NULL OR a.consent_hash IS DISTINCT FROM NEW.consent_hash
      OR NEW.terms_hash<>q.terms_hash OR NEW.intent_id<>q.intent_id
    THEN RAISE EXCEPTION 'Exact durable customer consent required' USING ERRCODE='23514'; END IF;
  ELSIF TG_TABLE_NAME='mulch_customer_retention_consumptions' THEN
    SELECT * INTO c FROM mulch_customer_subscription_cycles WHERE id=NEW.cycle_id FOR UPDATE;
    SELECT * INTO k FROM mulch_shopper_checkouts WHERE id=NEW.checkout_id;
    IF c.id IS NULL OR k.id IS NULL OR c.subscription_id<>NEW.subscription_id OR c.cycle_number<>NEW.cycle_number
      OR date_trunc('milliseconds',c.due_at) IS DISTINCT FROM date_trunc('milliseconds',q.due_at) OR c.submission_started_at IS NOT NULL OR c.checkout_id IS DISTINCT FROM NEW.checkout_id
      OR k.request_id<>c.id OR k.store_id<>NEW.store_id OR k.owner_id<>NEW.owner_id OR k.account_id<>q.account_id OR k.shop_id<>q.shop_id
      OR k.config_hash<>NEW.snapshot_config_hash OR k.command_hash IS NOT NULL OR k.engine_input_ciphertext IS NOT NULL
      OR s.current_cycle+1<>NEW.cycle_number OR date_trunc('milliseconds',s.next_renewal_at) IS DISTINCT FROM date_trunc('milliseconds',q.due_at)
      OR clock_timestamp()>q.due_at+interval '24 hours'
    THEN RAISE EXCEPTION 'One exact fresh pre-submission cycle checkout required' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END $$;
DO $$ DECLARE name text; BEGIN
  FOREACH name IN ARRAY ARRAY['mulch_customer_retention_quotes','mulch_customer_retention_agreements','mulch_customer_retention_consumptions'] LOOP
    IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname=name || '_immutable' AND tgrelid=name::regclass) THEN
      EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION mulch_customer_retention_immutable()',name || '_immutable',name);
    END IF;
    IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname=name || '_owned' AND tgrelid=name::regclass) THEN
      EXECUTE format('CREATE TRIGGER %I BEFORE INSERT ON %I FOR EACH ROW EXECUTE FUNCTION mulch_customer_retention_owned_insert()',name || '_owned',name);
    END IF;
  END LOOP;
END $$;
INSERT INTO mulch_schema_migrations(version) VALUES(26) ON CONFLICT(version) DO NOTHING;
COMMIT;
