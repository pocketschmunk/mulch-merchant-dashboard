BEGIN;
-- Operator installation only. No grants, cadence/terms/fee changes or money movement.
CREATE TABLE IF NOT EXISTS mulch_customer_delivery_seeds (
  delivery_id uuid PRIMARY KEY REFERENCES mulch_customer_portal_deliveries(id) ON DELETE RESTRICT,
  subscription_id uuid NOT NULL REFERENCES mulch_customer_subscriptions(id) ON DELETE RESTRICT,
  cycle_number integer NOT NULL CHECK(cycle_number BETWEEN 1 AND 120),
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL, account_id text NOT NULL, customer_subject text NOT NULL,
  input_hash text NOT NULL CHECK(input_hash ~ '^[a-f0-9]{64}$'),
  source text NOT NULL CHECK(source IN ('explicit-customer-fulfillment-date','accepted-subscription-delivery-policy')),
  policy_hash text CHECK(policy_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(subscription_id,cycle_number), CHECK((source='accepted-subscription-delivery-policy')=(policy_hash IS NOT NULL))
);
CREATE TABLE IF NOT EXISTS mulch_customer_delivery_proposals (
  id uuid PRIMARY KEY, request_id uuid NOT NULL,
  delivery_id uuid NOT NULL REFERENCES mulch_customer_delivery_seeds(delivery_id) ON DELETE RESTRICT,
  subscription_id uuid NOT NULL REFERENCES mulch_customer_subscriptions(id) ON DELETE RESTRICT,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL, account_id text NOT NULL, customer_subject text NOT NULL,
  expected_version integer NOT NULL CHECK(expected_version>0),
  input_hash text NOT NULL CHECK(input_hash ~ '^[a-f0-9]{64}$'),
  proposal_hash text NOT NULL CHECK(proposal_hash ~ '^[a-f0-9]{64}$'),
  quote_hash text NOT NULL CHECK(quote_hash ~ '^[a-f0-9]{64}$'),
  quote_ciphertext text NOT NULL CHECK(quote_ciphertext ~ '^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$' AND octet_length(quote_ciphertext)<=60000),
  delivery_at timestamptz NOT NULL,
  -- Vault AAD is mulch-customer-portal-delivery:<delivery_id>, allowing exact consented copy.
  address_ciphertext text NOT NULL CHECK(address_ciphertext ~ '^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$' AND octet_length(address_ciphertext)<=30000),
  prices jsonb NOT NULL CHECK(jsonb_typeof(prices)='object' AND octet_length(prices::text)<=2000),
  expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(store_id,customer_subject,request_id), CHECK(expires_at>created_at)
);
CREATE TABLE IF NOT EXISTS mulch_customer_delivery_acceptances (
  action_id uuid PRIMARY KEY REFERENCES mulch_portal_actions(id) ON DELETE RESTRICT,
  proposal_id uuid NOT NULL UNIQUE REFERENCES mulch_customer_delivery_proposals(id) ON DELETE RESTRICT,
  delivery_id uuid NOT NULL REFERENCES mulch_customer_portal_deliveries(id) ON DELETE RESTRICT,
  subscription_id uuid NOT NULL REFERENCES mulch_customer_subscriptions(id) ON DELETE RESTRICT,
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL, account_id text NOT NULL, customer_subject text NOT NULL,
  expected_version integer NOT NULL CHECK(expected_version>0),
  accepted_total_minor text NOT NULL CHECK(accepted_total_minor ~ '^(0|[1-9][0-9]{0,15})$'),
  accepted_quote_hash text NOT NULL CHECK(accepted_quote_hash ~ '^[a-f0-9]{64}$'),
  input_hash text NOT NULL CHECK(input_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), UNIQUE(delivery_id,expected_version)
);
CREATE TABLE IF NOT EXISTS mulch_customer_delivery_consumptions (
  id uuid PRIMARY KEY,
  delivery_id uuid NOT NULL UNIQUE REFERENCES mulch_customer_delivery_seeds(delivery_id) ON DELETE RESTRICT,
  subscription_id uuid NOT NULL REFERENCES mulch_customer_subscriptions(id) ON DELETE RESTRICT,
  cycle_id uuid NOT NULL UNIQUE REFERENCES mulch_customer_subscription_cycles(id) ON DELETE RESTRICT,
  cycle_number integer NOT NULL CHECK(cycle_number BETWEEN 1 AND 120),
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL, account_id text NOT NULL, customer_subject text NOT NULL,
  delivery_version integer NOT NULL CHECK(delivery_version>0), delivery_at timestamptz NOT NULL,
  address_ciphertext text NOT NULL CHECK(address_ciphertext ~ '^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$' AND octet_length(address_ciphertext)<=30000),
  prices jsonb NOT NULL CHECK(jsonb_typeof(prices)='object'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(), UNIQUE(subscription_id,cycle_number)
);
CREATE TABLE IF NOT EXISTS mulch_customer_delivery_checkouts (
  consumption_id uuid PRIMARY KEY REFERENCES mulch_customer_delivery_consumptions(id) ON DELETE RESTRICT,
  checkout_id uuid NOT NULL UNIQUE REFERENCES mulch_shopper_checkouts(id) ON DELETE RESTRICT,
  store_id uuid NOT NULL, owner_id uuid NOT NULL, account_id text NOT NULL, customer_subject text NOT NULL,
  snapshot_hash text NOT NULL CHECK(snapshot_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE TABLE IF NOT EXISTS mulch_customer_delivery_orders (
  consumption_id uuid PRIMARY KEY REFERENCES mulch_customer_delivery_consumptions(id) ON DELETE RESTRICT,
  checkout_id uuid NOT NULL UNIQUE REFERENCES mulch_customer_delivery_checkouts(checkout_id) ON DELETE RESTRICT,
  store_id uuid NOT NULL, owner_id uuid NOT NULL, account_id text NOT NULL, customer_subject text NOT NULL,
  shopify_order_id text NOT NULL CHECK(shopify_order_id ~ '^gid://shopify/Order/[1-9][0-9]*$'),
  payload_hash text NOT NULL CHECK(payload_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS mulch_customer_delivery_proposals_customer ON mulch_customer_delivery_proposals(store_id,customer_subject,delivery_id);
CREATE INDEX IF NOT EXISTS mulch_customer_delivery_consumptions_owner ON mulch_customer_delivery_consumptions(store_id,owner_id,account_id,subscription_id,cycle_number);
CREATE INDEX IF NOT EXISTS mulch_customer_delivery_orders_owner ON mulch_customer_delivery_orders(store_id,owner_id,account_id,checkout_id);

CREATE OR REPLACE FUNCTION mulch_customer_delivery_execution_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE d mulch_customer_portal_deliveries%ROWTYPE; s mulch_customer_subscriptions%ROWTYPE;
  c mulch_customer_subscription_cycles%ROWTYPE; p mulch_customer_delivery_proposals%ROWTYPE;
  x mulch_customer_delivery_consumptions%ROWTYPE;
BEGIN
  IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Delivery execution receipts are permanent' USING ERRCODE='23514'; END IF;
  IF TG_TABLE_NAME IN ('mulch_customer_delivery_checkouts','mulch_customer_delivery_orders') THEN
    SELECT * INTO STRICT x FROM mulch_customer_delivery_consumptions WHERE id=NEW.consumption_id;
    IF NEW.store_id<>x.store_id OR NEW.owner_id<>x.owner_id OR NEW.account_id<>x.account_id OR NEW.customer_subject<>x.customer_subject THEN
      RAISE EXCEPTION 'Delivery execution ownership is permanent' USING ERRCODE='23514'; END IF;
    SELECT * INTO STRICT c FROM mulch_customer_subscription_cycles WHERE id=x.cycle_id;
    IF c.checkout_id IS DISTINCT FROM NEW.checkout_id THEN RAISE EXCEPTION 'Delivery checkout must be the original cycle checkout' USING ERRCODE='23514'; END IF;
    IF NOT EXISTS(SELECT 1 FROM mulch_shopper_checkouts q WHERE q.id=NEW.checkout_id AND q.store_id=NEW.store_id
      AND q.owner_id=NEW.owner_id AND q.account_id=NEW.account_id AND q.request_id=x.cycle_id) THEN
      RAISE EXCEPTION 'Original cycle checkout ownership required' USING ERRCODE='23514'; END IF;
    IF TG_TABLE_NAME='mulch_customer_delivery_orders' THEN
      IF NOT EXISTS (
        SELECT 1 FROM mulch_shopper_orders o WHERE o.checkout_id=NEW.checkout_id AND o.state='recorded'
          AND o.store_id=NEW.store_id AND o.owner_id=NEW.owner_id AND o.account_id=NEW.account_id
          AND o.shopify_order_id=NEW.shopify_order_id AND o.payload_hash=NEW.payload_hash
          AND o.payment_id=c.payment_id AND o.attempt_id=c.attempt_id AND o.recorded_at IS NOT NULL
      ) THEN RAISE EXCEPTION 'Only recorded original Shopify orders consume delivery' USING ERRCODE='23514'; END IF;
    END IF;
    RETURN NEW;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('mulch-customer-subscription:' || NEW.subscription_id::text,0));
  SELECT * INTO STRICT s FROM mulch_customer_subscriptions WHERE id=NEW.subscription_id FOR UPDATE;
  SELECT * INTO STRICT d FROM mulch_customer_portal_deliveries WHERE id=NEW.delivery_id FOR UPDATE;
  IF d.subscription_id<>s.id OR NEW.store_id<>s.store_id OR NEW.owner_id<>s.owner_id OR NEW.account_id<>s.account_id
    OR NEW.customer_subject<>s.customer_subject OR d.store_id<>s.store_id OR d.owner_id<>s.owner_id
    OR d.account_id<>s.account_id OR d.customer_subject<>s.customer_subject THEN
    RAISE EXCEPTION 'Delivery execution ownership is permanent' USING ERRCODE='23514'; END IF;
  IF s.state NOT IN ('enrolled','trialing','active') OR s.canceled_at IS NOT NULL OR d.state<>'scheduled'
    OR d.billed_at IS NOT NULL OR d.order_reference IS NOT NULL OR d.delivery_at<=clock_timestamp()
    OR d.cycle_number<>s.current_cycle+1 THEN RAISE EXCEPTION 'Only exact future active deliveries can execute' USING ERRCODE='23514'; END IF;
  SELECT * INTO c FROM mulch_customer_subscription_cycles WHERE subscription_id=s.id AND cycle_number=d.cycle_number FOR SHARE;
  IF FOUND AND (c.state<>'planned' OR c.checkout_id IS NOT NULL OR c.submission_started_at IS NOT NULL OR c.payment_id IS NOT NULL OR c.attempt_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Submitted cycles are fenced' USING ERRCODE='23514'; END IF;
  IF EXISTS(SELECT 1 FROM mulch_customer_delivery_consumptions WHERE delivery_id=d.id) THEN
    RAISE EXCEPTION 'Consumed deliveries are fenced' USING ERRCODE='23514'; END IF;
  IF TG_TABLE_NAME='mulch_customer_delivery_seeds' THEN
    IF NEW.cycle_number<>d.cycle_number THEN RAISE EXCEPTION 'Seed cycle mismatch' USING ERRCODE='23514'; END IF;
  END IF;
  IF TG_TABLE_NAME IN ('mulch_customer_delivery_proposals','mulch_customer_delivery_acceptances') THEN
    IF NEW.expected_version<>d.version THEN RAISE EXCEPTION 'Delivery version changed' USING ERRCODE='23514'; END IF;
  END IF;
  IF TG_TABLE_NAME='mulch_customer_delivery_proposals' THEN
    IF NEW.delivery_at<=clock_timestamp() OR NEW.expires_at<=clock_timestamp() THEN RAISE EXCEPTION 'Expired delivery proposal' USING ERRCODE='23514'; END IF;
  END IF;
  IF TG_TABLE_NAME='mulch_customer_delivery_acceptances' THEN
    SELECT * INTO STRICT p FROM mulch_customer_delivery_proposals WHERE id=NEW.proposal_id;
    IF p.delivery_id<>d.id OR p.subscription_id<>s.id OR p.store_id<>NEW.store_id OR p.owner_id<>NEW.owner_id
      OR p.account_id<>NEW.account_id OR p.customer_subject<>NEW.customer_subject OR p.expected_version<>NEW.expected_version
      OR p.expires_at<=clock_timestamp() OR p.delivery_at<=clock_timestamp()
      OR p.proposal_hash<>NEW.accepted_quote_hash OR (p.prices->>'grossMinor') IS DISTINCT FROM NEW.accepted_total_minor
      OR NOT EXISTS(SELECT 1 FROM mulch_portal_actions a WHERE a.id=NEW.action_id AND a.type='delivery'
        AND a.store_id=NEW.store_id AND a.customer_key=NEW.customer_subject AND a.account_id=NEW.account_id
        AND a.subscription_id=s.id AND a.delivery_id=d.id AND a.expected_version=NEW.expected_version AND a.state='submitting') THEN
      RAISE EXCEPTION 'Exact buyer acceptance and reserved action required' USING ERRCODE='23514'; END IF;
  END IF;
  IF TG_TABLE_NAME='mulch_customer_delivery_consumptions' THEN
    IF c.id IS NULL OR NEW.cycle_id<>c.id OR NEW.cycle_number<>d.cycle_number OR NEW.delivery_version<>d.version OR NEW.delivery_at<>d.delivery_at
      OR NEW.address_ciphertext<>d.address_ciphertext THEN RAISE EXCEPTION 'Consumption must preserve exact future delivery' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END; $$;
DO $$ DECLARE tab text; BEGIN
  FOREACH tab IN ARRAY ARRAY['mulch_customer_delivery_seeds','mulch_customer_delivery_proposals','mulch_customer_delivery_acceptances',
    'mulch_customer_delivery_consumptions','mulch_customer_delivery_checkouts','mulch_customer_delivery_orders'] LOOP
    IF NOT EXISTS(SELECT 1 FROM pg_trigger WHERE tgname=tab || '_guard' AND tgrelid=tab::regclass) THEN
      EXECUTE format('CREATE TRIGGER %I BEFORE INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION mulch_customer_delivery_execution_guard()',tab || '_guard',tab);
    END IF;
  END LOOP;
END $$;

-- Narrow upgrade of migration020's guard: address replacement now requires an
-- immutable exact acceptance; existing billed identity and uncertainty fences stay.
CREATE OR REPLACE FUNCTION mulch_customer_portal_delivery_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE s mulch_customer_subscriptions%ROWTYPE; c mulch_customer_subscription_cycles%ROWTYPE; changing boolean;
BEGIN
  IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Delivery history is permanent' USING ERRCODE='23514'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('mulch-customer-subscription:' || NEW.subscription_id::text,0));
  SELECT * INTO STRICT s FROM mulch_customer_subscriptions WHERE id=NEW.subscription_id FOR UPDATE;
  IF NEW.store_id<>s.store_id OR NEW.owner_id<>s.owner_id OR NEW.account_id<>s.account_id OR NEW.customer_subject<>s.customer_subject THEN
    RAISE EXCEPTION 'Delivery customer binding is permanent' USING ERRCODE='23514'; END IF;
  IF TG_OP='INSERT' THEN
    changing:=true;
    IF NEW.cycle_number<>s.current_cycle+1 OR NEW.state<>'scheduled' OR NEW.version<>1 OR NEW.delivery_at<=clock_timestamp()
      OR NEW.billed_at IS NOT NULL OR NEW.order_reference IS NOT NULL OR s.state NOT IN ('enrolled','trialing','active') OR s.canceled_at IS NOT NULL THEN
      RAISE EXCEPTION 'Only exact future unbilled deliveries can be scheduled' USING ERRCODE='23514'; END IF;
  ELSE
    changing:=NEW.delivery_at IS DISTINCT FROM OLD.delivery_at OR NEW.version<>OLD.version OR NEW.address_ciphertext<>OLD.address_ciphertext;
    IF (to_jsonb(NEW)-ARRAY['delivery_at','address_ciphertext','version','state','billed_at','order_reference','updated_at']) IS DISTINCT FROM
      (to_jsonb(OLD)-ARRAY['delivery_at','address_ciphertext','version','state','billed_at','order_reference','updated_at'])
      OR (OLD.state IN ('fulfilled','canceled') AND NEW IS DISTINCT FROM OLD)
      OR (OLD.billed_at IS NOT NULL AND (NEW.billed_at IS DISTINCT FROM OLD.billed_at OR changing
        OR NEW.order_reference IS DISTINCT FROM OLD.order_reference OR NEW.state NOT IN ('billed','fulfilled')))
      OR (OLD.order_reference IS NOT NULL AND NEW.order_reference IS DISTINCT FROM OLD.order_reference) THEN
      RAISE EXCEPTION 'Billed delivery identity is permanent' USING ERRCODE='23514'; END IF;
    IF changing THEN
      IF OLD.state<>'scheduled' OR NEW.state<>'scheduled' OR OLD.billed_at IS NOT NULL OR OLD.order_reference IS NOT NULL
        OR NEW.billed_at IS NOT NULL OR NEW.order_reference IS NOT NULL OR NEW.version<>OLD.version+1
        OR OLD.delivery_at<=clock_timestamp() OR NEW.delivery_at<=clock_timestamp() OR NEW.cycle_number<>s.current_cycle+1
        OR s.state NOT IN ('enrolled','trialing','active') OR s.canceled_at IS NOT NULL
        OR EXISTS(SELECT 1 FROM mulch_customer_delivery_consumptions WHERE delivery_id=OLD.id) THEN
        RAISE EXCEPTION 'Only future unconsumed deliveries can change' USING ERRCODE='23514'; END IF;
      IF NEW.address_ciphertext<>OLD.address_ciphertext AND NOT EXISTS(
        SELECT 1 FROM mulch_customer_delivery_acceptances a JOIN mulch_customer_delivery_proposals p ON p.id=a.proposal_id
        WHERE a.delivery_id=OLD.id AND a.expected_version=OLD.version AND a.subscription_id=OLD.subscription_id
          AND a.store_id=OLD.store_id AND a.owner_id=OLD.owner_id AND a.account_id=OLD.account_id AND a.customer_subject=OLD.customer_subject
          AND p.address_ciphertext=NEW.address_ciphertext AND p.delivery_at=NEW.delivery_at AND p.expires_at>clock_timestamp()
      ) THEN RAISE EXCEPTION 'Fresh exact address acceptance required' USING ERRCODE='23514'; END IF;
    END IF;
  END IF;
  IF changing THEN
    SELECT * INTO c FROM mulch_customer_subscription_cycles WHERE subscription_id=NEW.subscription_id AND cycle_number=NEW.cycle_number FOR SHARE;
    IF FOUND AND (c.state<>'planned' OR c.checkout_id IS NOT NULL OR c.submission_started_at IS NOT NULL OR c.payment_id IS NOT NULL OR c.attempt_id IS NOT NULL) THEN
      RAISE EXCEPTION 'An ordered or submitted cycle cannot be edited' USING ERRCODE='23514'; END IF;
  END IF;
  RETURN NEW;
END; $$;
INSERT INTO mulch_schema_migrations(version) VALUES(25) ON CONFLICT(version) DO NOTHING;
COMMIT;
