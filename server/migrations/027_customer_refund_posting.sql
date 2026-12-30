BEGIN;
-- Operator-installed after 014/023. No existing receipts or payment identities change.
CREATE TABLE IF NOT EXISTS mulch_customer_refund_posting_intents (
  refund_id text PRIMARY KEY CHECK (refund_id ~ '^rf_[A-Za-z0-9]{1,100}$'),
  attempt_id uuid NOT NULL REFERENCES mulch_fee_attempts(id) ON DELETE RESTRICT,
  checkout_id uuid NOT NULL REFERENCES mulch_shopper_orders(checkout_id) ON DELETE RESTRICT,
  payment_id text NOT NULL CHECK (payment_id ~ '^pay_[A-Za-z0-9]{1,100}$'),
  store_id uuid NOT NULL REFERENCES mulch_app_stores(id) ON DELETE RESTRICT,
  owner_id uuid NOT NULL REFERENCES mulch_users(id) ON DELETE RESTRICT,
  account_id text NOT NULL CHECK (account_id ~ '^biz_[A-Za-z0-9]{1,100}$'),
  shop_id text NOT NULL CHECK (shop_id ~ '^gid://shopify/Shop/[1-9][0-9]{0,31}$'),
  shop_domain text NOT NULL CHECK (shop_domain ~ '^[a-z0-9][a-z0-9-]*\.myshopify\.com$'),
  shopify_order_id text NOT NULL CHECK (shopify_order_id ~ '^gid://shopify/Order/[1-9][0-9]{0,31}$'),
  original_transaction_id text NOT NULL CHECK (original_transaction_id ~ '^gid://shopify/OrderTransaction/[1-9][0-9]{0,31}$'),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL DEFAULT 'usd' CHECK (currency='usd'),
  reference text NOT NULL,
  intent_hash text NOT NULL CHECK (intent_hash ~ '^[a-f0-9]{64}$'),
  command jsonb NOT NULL,
  component_limits jsonb NOT NULL,
  write_started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(shop_id,reference),
  CHECK ((jsonb_typeof(command)='object'
    AND command->'binding'->>'attemptId'=attempt_id::text AND command->'binding'->>'checkoutId'=checkout_id::text
    AND command->'binding'->>'storeId'=store_id::text AND command->'binding'->>'ownerId'=owner_id::text
    AND command->'binding'->>'paymentId'=payment_id AND command->'binding'->>'accountId'=account_id
    AND command->'binding'->>'shopId'=shop_id AND command->'binding'->>'shopDomain'=shop_domain
    AND command->'refund'->>'id'=refund_id AND command->'refund'->>'paymentId'=payment_id
    AND command->'refund'->>'accountId'=account_id AND command->'refund'->>'amountMinor'=amount_minor::text
    AND command->'refund'->>'originalMinor'=amount_minor::text AND command->'refund'->>'status'='succeeded'
    AND command->'refund'->'networkInitiated'='false'::jsonb
    AND command->'payload'->>'key' ~ '^[a-f0-9]{64}$'
    AND reference='mulch-whop-refund:'||store_id::text||':'||refund_id
    AND command->'payload'->'input'->>'note'=reference
    AND command->'payload'->'input'->>'orderId'=shopify_order_id
    AND command->'payload'->'input'->>'currency'='USD'
    AND command->'payload'->'input'->'notify'='false'::jsonb
    AND command->'payload'->'input'->'allowOverRefunding'='false'::jsonb
    AND jsonb_array_length(command->'payload'->'input'->'transactions')=1
    AND command->'payload'->'input'->'transactions'->0->>'orderId'=shopify_order_id
    AND command->'payload'->'input'->'transactions'->0->>'parentId'=original_transaction_id
    AND command->'payload'->'input'->'transactions'->0->>'gateway'='Whop'
    AND command->'payload'->'input'->'transactions'->0->>'kind'='REFUND'
    AND ((command->'payload'->'input'->'transactions'->0->>'amount')::numeric*100)=amount_minor
    AND command->'originalSale'->>'id'=original_transaction_id
    AND command->'originalSale'->>'kind'='SALE' AND command->'originalSale'->>'status'='SUCCESS'
    AND command->'originalSale'->>'gateway'='Whop' AND command->'originalSale'->>'authorizationCode'=payment_id
    AND command->'originalSale'->'manualPaymentGateway'='true'::jsonb AND command->'originalSale'->'test'='false'::jsonb
    AND jsonb_typeof(command->'allocations'->'lines')='array'
    AND jsonb_typeof(command->'payload'->'input'->'refundLineItems')='array'
    AND command->>'whopRefundedMinor' ~ '^(0|[1-9][0-9]{0,17})$'
    AND command->>'nativeRefundedMinor' ~ '^(0|[1-9][0-9]{0,17})$'
    AND jsonb_typeof(component_limits->'lines')='array') IS TRUE)
);
CREATE INDEX IF NOT EXISTS mulch_customer_refund_posting_intents_owner ON mulch_customer_refund_posting_intents(store_id,owner_id,write_started_at,refund_id);
CREATE INDEX IF NOT EXISTS mulch_customer_refund_posting_intents_attempt ON mulch_customer_refund_posting_intents(attempt_id,refund_id);
CREATE TABLE IF NOT EXISTS mulch_customer_refund_posting_receipts (
  refund_id text PRIMARY KEY REFERENCES mulch_customer_refund_posting_intents(refund_id) ON DELETE RESTRICT,
  shop_id text NOT NULL,
  shopify_refund_id text NOT NULL CHECK (shopify_refund_id ~ '^gid://shopify/Refund/[1-9][0-9]{0,31}$'),
  receipt jsonb NOT NULL,
  receipt_hash text NOT NULL CHECK (receipt_hash ~ '^[a-f0-9]{64}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(shop_id,shopify_refund_id),
  CHECK ((receipt->>'shopifyRefundId'=shopify_refund_id AND receipt->'moneyMovement'='false'::jsonb
    AND receipt->'nativeMutation'='true'::jsonb AND receipt->'inventoryMutation'='false'::jsonb
    AND receipt->'nativeFinancialPostingVerified'='true'::jsonb
    AND receipt->>'refundId'=refund_id AND receipt->>'intentHash' ~ '^[a-f0-9]{64}$'
    AND receipt->>'amountMinor' ~ '^[1-9][0-9]{0,17}$'
    AND receipt->>'orderRefundedMinor' ~ '^[1-9][0-9]{0,17}$'
    AND receipt->>'whopRefundedMinor' ~ '^[1-9][0-9]{0,17}$'
    AND jsonb_typeof(receipt->'transactions')='array' AND jsonb_array_length(receipt->'transactions')>0) IS TRUE)
);
CREATE OR REPLACE FUNCTION mulch_customer_refund_posting_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE original mulch_fee_attempts%ROWTYPE; intent mulch_customer_refund_posting_intents%ROWTYPE;
  prior bigint; component text; allocated bigint; used bigint; item jsonb; cap bigint; seen text[] := '{}'; tx jsonb; total bigint := 0;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Refund posting identity, one-write marker and receipts are permanent' USING ERRCODE='23514';
  END IF;
  IF TG_TABLE_NAME='mulch_customer_refund_posting_receipts' THEN
    SELECT * INTO intent FROM mulch_customer_refund_posting_intents WHERE refund_id=NEW.refund_id FOR UPDATE;
    IF NOT FOUND OR NEW.shop_id IS DISTINCT FROM intent.shop_id OR NEW.receipt->>'intentHash' IS DISTINCT FROM intent.intent_hash
      OR EXISTS (SELECT 1 FROM mulch_customer_refund_reconciliations WHERE shop_id=NEW.shop_id AND shopify_refund_id=NEW.shopify_refund_id)
      OR NEW.receipt->>'refundId' IS DISTINCT FROM intent.refund_id
      OR NEW.receipt->>'reference' IS DISTINCT FROM intent.reference
      OR NEW.receipt->>'originalTransactionId' IS DISTINCT FROM intent.original_transaction_id
      OR NEW.receipt->>'amountMinor' IS DISTINCT FROM intent.amount_minor::text
      OR NEW.receipt->'allocations' IS DISTINCT FROM intent.command->'allocations'
      OR (NEW.receipt->>'orderRefundedMinor')::bigint < intent.amount_minor
      OR (NEW.receipt->>'orderRefundedMinor')::bigint > (NEW.receipt->>'whopRefundedMinor')::bigint THEN
      RAISE EXCEPTION 'Exact immutable posting intent and monetary proof required' USING ERRCODE='23514';
    END IF;
    FOR tx IN SELECT value FROM jsonb_array_elements(NEW.receipt->'transactions') LOOP
      IF (tx->>'id') IS NULL OR (tx->>'id')=ANY(seen) OR tx->>'id' !~ '^gid://shopify/OrderTransaction/[1-9][0-9]{0,31}$'
        OR tx->>'parentId' IS DISTINCT FROM intent.original_transaction_id OR tx->>'gateway' IS DISTINCT FROM 'Whop'
        OR tx->>'kind' IS DISTINCT FROM 'REFUND' OR tx->>'status' IS DISTINCT FROM 'SUCCESS'
        OR tx->'manualPaymentGateway' IS DISTINCT FROM 'true'::jsonb OR tx->'test' IS DISTINCT FROM 'false'::jsonb
        OR (tx->>'amountMinor') IS NULL OR tx->>'amountMinor' !~ '^[1-9][0-9]{0,17}$' THEN
        RAISE EXCEPTION 'Successful original manual monetary refund transaction required' USING ERRCODE='23514';
      END IF;
      seen := array_append(seen,tx->>'id'); total := total+(tx->>'amountMinor')::bigint;
    END LOOP;
    SELECT * INTO original FROM mulch_fee_attempts WHERE id=intent.attempt_id FOR UPDATE;
    IF total<>intent.amount_minor OR (NEW.receipt->>'whopRefundedMinor')::bigint>original.refunded_minor
      OR (NEW.receipt->>'whopRefundedMinor')::bigint>original.gross_minor
      OR NOT EXISTS (SELECT 1 FROM mulch_app_stores WHERE id=intent.store_id AND owner_id=intent.owner_id AND shop_domain=intent.shop_domain) THEN
      RAISE EXCEPTION 'Exact refund amount and current original ownership required' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END IF;
  SELECT * INTO original FROM mulch_fee_attempts WHERE id=NEW.attempt_id FOR UPDATE;
  IF NOT FOUND OR original.store_id::text IS DISTINCT FROM NEW.store_id::text OR original.payment_id IS DISTINCT FROM NEW.payment_id
    OR (NEW.command->'originalSale'->'amountSet'->'shopMoney'->>'currencyCode') IS DISTINCT FROM 'USD'
    OR (NEW.command->'originalSale'->'amountSet'->'presentmentMoney'->>'currencyCode') IS DISTINCT FROM 'USD'
    OR ((NEW.command->'originalSale'->'amountSet'->'shopMoney'->>'amount')::numeric*100) IS DISTINCT FROM original.gross_minor::numeric
    OR ((NEW.command->'originalSale'->'amountSet'->'presentmentMoney'->>'amount')::numeric*100) IS DISTINCT FROM original.gross_minor::numeric
    OR original.counted_at IS NULL OR NOT EXISTS (SELECT 1 FROM mulch_shopper_orders WHERE checkout_id=NEW.checkout_id
      AND attempt_id=NEW.attempt_id AND store_id=NEW.store_id AND owner_id=NEW.owner_id AND payment_id=NEW.payment_id
      AND account_id=NEW.account_id AND shop_id=NEW.shop_id AND shop_domain=NEW.shop_domain
      AND shopify_order_id=NEW.shopify_order_id AND state='recorded')
    OR NOT EXISTS (SELECT 1 FROM mulch_app_stores WHERE id=NEW.store_id AND owner_id=NEW.owner_id AND shop_domain=NEW.shop_domain)
    OR NOT EXISTS (SELECT 1 FROM mulch_merchant_whop_accounts WHERE store_id=NEW.store_id AND owner_id=NEW.owner_id
      AND account_id=NEW.account_id AND shop_id=NEW.shop_id AND shop_domain=NEW.shop_domain AND state='bound'
      AND parent_account_id='biz_9mMz04b8KEJcd7' AND external_id='mulch-store:'||NEW.store_id::text)
    OR EXISTS (SELECT 1 FROM mulch_customer_refunds WHERE attempt_id=NEW.attempt_id AND write_started_at IS NOT NULL AND state<>'recorded') THEN
    RAISE EXCEPTION 'Original counted order, current owner and resolved legacy outcome required' USING ERRCODE='23514';
  END IF;
  SELECT COALESCE(sum(amount_minor),0) INTO prior FROM (
    SELECT refund_id,amount_minor FROM mulch_customer_refund_posting_intents WHERE attempt_id=NEW.attempt_id
    UNION ALL SELECT refund_id,amount_minor FROM mulch_customer_refund_reconciliations WHERE attempt_id=NEW.attempt_id
      AND refund_id NOT IN (SELECT refund_id FROM mulch_customer_refund_posting_intents WHERE attempt_id=NEW.attempt_id)
  ) records WHERE refund_id<>NEW.refund_id;
  IF EXISTS (SELECT 1 FROM mulch_customer_refund_reconciliations WHERE refund_id=NEW.refund_id)
    OR prior+NEW.amount_minor>original.gross_minor OR prior+NEW.amount_minor>original.refunded_minor
    OR (NEW.command->>'whopRefundedMinor')::bigint>original.refunded_minor
    OR (NEW.command->>'nativeRefundedMinor')::bigint+NEW.amount_minor>(NEW.command->>'whopRefundedMinor')::bigint THEN
    RAISE EXCEPTION 'Cumulative posting exceeds confirmed original refund evidence' USING ERRCODE='23514';
  END IF;
  total := 0;
  FOREACH component IN ARRAY ARRAY['goodsMinor','taxMinor','shippingMinor','otherMinor'] LOOP
    IF (NEW.command->'allocations'->>component) IS NULL OR NEW.command->'allocations'->>component !~ '^(0|[1-9][0-9]{0,17})$' THEN
      RAISE EXCEPTION 'Nonnegative exact monetary allocations required' USING ERRCODE='23514';
    END IF;
    allocated := (NEW.command->'allocations'->>component)::bigint; total := total+allocated;
    IF component<>'otherMinor' THEN
      SELECT COALESCE(sum((a->>component)::bigint),0) INTO used FROM (
        SELECT command->'allocations' a FROM mulch_customer_refund_posting_intents WHERE attempt_id=NEW.attempt_id AND refund_id<>NEW.refund_id
        UNION ALL SELECT allocations a FROM mulch_customer_refund_reconciliations WHERE attempt_id=NEW.attempt_id
          AND refund_id<>NEW.refund_id AND refund_id NOT IN (SELECT refund_id FROM mulch_customer_refund_posting_intents WHERE attempt_id=NEW.attempt_id)
      ) prior_allocations;
      cap := (NEW.component_limits->>component)::bigint;
      IF cap IS NULL OR allocated+used>cap OR cap<0 OR cap>original.gross_minor
        OR (component='taxMinor' AND cap>original.tax_minor) THEN
        RAISE EXCEPTION 'Cumulative original component bound exceeded' USING ERRCODE='23514';
      END IF;
    END IF;
  END LOOP;
  IF total<>NEW.amount_minor THEN RAISE EXCEPTION 'Exact monetary allocation required' USING ERRCODE='23514'; END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(NEW.command->'allocations'->'lines') LOOP
    IF item->>'lineItemId' IS NULL OR item->>'lineItemId'=ANY(seen) OR (item->>'quantity') IS NULL OR item->>'quantity' !~ '^[1-9][0-9]{0,5}$' THEN
      RAISE EXCEPTION 'Unique positive line allocations required' USING ERRCODE='23514';
    END IF;
    seen := array_append(seen,item->>'lineItemId');
    SELECT (value->>'quantity')::bigint INTO cap FROM jsonb_array_elements(NEW.component_limits->'lines') WHERE value->>'lineItemId'=item->>'lineItemId';
    SELECT COALESCE(sum((l->>'quantity')::bigint),0) INTO used FROM (
      SELECT command->'allocations' a FROM mulch_customer_refund_posting_intents WHERE attempt_id=NEW.attempt_id AND refund_id<>NEW.refund_id
      UNION ALL SELECT allocations a FROM mulch_customer_refund_reconciliations WHERE attempt_id=NEW.attempt_id AND refund_id<>NEW.refund_id
        AND refund_id NOT IN (SELECT refund_id FROM mulch_customer_refund_posting_intents WHERE attempt_id=NEW.attempt_id)
    ) p CROSS JOIN LATERAL jsonb_array_elements(a->'lines') l WHERE l->>'lineItemId'=item->>'lineItemId';
    IF cap IS NULL OR used+(item->>'quantity')::bigint>cap THEN RAISE EXCEPTION 'Original quantity bound exceeded' USING ERRCODE='23514'; END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.command->'payload'->'input'->'refundLineItems') l
      WHERE l->>'restockType' IS DISTINCT FROM 'NO_RESTOCK' OR l ? 'locationId') THEN
    RAISE EXCEPTION 'Inventory changes are not authorized' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='mulch_customer_refund_posting_intents'::regclass AND tgname='mulch_customer_refund_posting_guard' AND NOT tgisinternal) THEN
    CREATE TRIGGER mulch_customer_refund_posting_guard BEFORE INSERT OR UPDATE OR DELETE ON mulch_customer_refund_posting_intents FOR EACH ROW EXECUTE FUNCTION mulch_customer_refund_posting_guard();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='mulch_customer_refund_posting_receipts'::regclass AND tgname='mulch_customer_refund_posting_guard' AND NOT tgisinternal) THEN
    CREATE TRIGGER mulch_customer_refund_posting_guard BEFORE INSERT OR UPDATE OR DELETE ON mulch_customer_refund_posting_receipts FOR EACH ROW EXECUTE FUNCTION mulch_customer_refund_posting_guard();
  END IF;
END $$;
-- Old reconciliation remains read-only and immutable. New inserts cannot bypass
-- reserved postings or assign a monetary native refund twice across the tables.
CREATE OR REPLACE FUNCTION mulch_customer_refund_cross_posting_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE original mulch_fee_attempts%ROWTYPE; prior bigint;
BEGIN
  SELECT * INTO original FROM mulch_fee_attempts WHERE id=NEW.attempt_id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM mulch_customer_refund_posting_intents WHERE refund_id=NEW.refund_id)
    OR EXISTS (SELECT 1 FROM mulch_customer_refund_posting_receipts WHERE shop_id=NEW.shop_id AND shopify_refund_id=NEW.shopify_refund_id) THEN
    RAISE EXCEPTION 'A posting intent or monetary native refund cannot be reconciled twice' USING ERRCODE='23514';
  END IF;
  SELECT COALESCE(sum(amount_minor),0) INTO prior FROM (
    SELECT refund_id,amount_minor FROM mulch_customer_refund_posting_intents WHERE attempt_id=NEW.attempt_id
    UNION ALL SELECT refund_id,amount_minor FROM mulch_customer_refund_reconciliations WHERE attempt_id=NEW.attempt_id
  ) records WHERE refund_id<>NEW.refund_id;
  IF NOT FOUND OR prior+NEW.amount_minor>original.gross_minor OR prior+NEW.amount_minor>original.refunded_minor THEN
    RAISE EXCEPTION 'Cumulative receipts and reserved postings exceed original confirmed money' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='mulch_customer_refund_reconciliations'::regclass AND tgname='mulch_customer_refund_cross_posting_guard' AND NOT tgisinternal) THEN
    CREATE TRIGGER mulch_customer_refund_cross_posting_guard BEFORE INSERT ON mulch_customer_refund_reconciliations FOR EACH ROW EXECUTE FUNCTION mulch_customer_refund_cross_posting_guard();
  END IF;
END $$;
INSERT INTO mulch_schema_migrations(version) VALUES(27) ON CONFLICT(version) DO NOTHING;
COMMIT;
