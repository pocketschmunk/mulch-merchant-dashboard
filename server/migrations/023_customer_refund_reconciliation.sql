BEGIN;
-- Operator-installed only, after 014. No application startup migration, grant,
-- provider mutation, money movement, inventory update or legacy receipt rewrite.
CREATE TABLE IF NOT EXISTS mulch_customer_refund_reconciliations (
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
  shopify_refund_id text NOT NULL CHECK (shopify_refund_id ~ '^gid://shopify/Refund/[1-9][0-9]{0,31}$'),
  original_transaction_id text NOT NULL CHECK (original_transaction_id ~ '^gid://shopify/OrderTransaction/[1-9][0-9]{0,31}$'),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency text NOT NULL CHECK (currency='usd'),
  inventory_policy text NOT NULL DEFAULT 'no_restock' CHECK (inventory_policy='no_restock'),
  allocations jsonb NOT NULL CHECK (jsonb_typeof(allocations)='object'
    AND allocations ?& ARRAY['lines','goodsMinor','taxMinor','shippingMinor','otherMinor']
    AND jsonb_typeof(allocations->'lines')='array'),
  intent_hash text NOT NULL CHECK (intent_hash ~ '^[a-f0-9]{64}$'),
  receipt jsonb NOT NULL CHECK ((jsonb_typeof(receipt)='object'
    AND receipt ?& ARRAY['identity','whopRefund','whopRefundedMinor','orderRefundedMinor','moneyMovement','nativeMutation','inventoryMutation']
    AND receipt->'moneyMovement'='false'::jsonb AND receipt->'nativeMutation'='false'::jsonb AND receipt->'inventoryMutation'='false'::jsonb
    AND receipt->'identity'->'version'='2'::jsonb
    AND receipt->'identity'->>'refundId'=refund_id AND receipt->'identity'->>'orderId'=shopify_order_id
    AND receipt->'identity'->>'amountMinor'=amount_minor::text AND receipt->'identity'->>'currency'=currency
    AND receipt->'identity'->>'inventoryPolicy'=inventory_policy
    AND receipt->'identity'->'binding'->>'attemptId'=attempt_id::text
    AND receipt->'identity'->'binding'->>'checkoutId'=checkout_id::text
    AND receipt->'identity'->'binding'->>'paymentId'=payment_id
    AND receipt->'identity'->'binding'->>'storeId'=store_id::text
    AND receipt->'identity'->'binding'->>'ownerId'=owner_id::text
    AND receipt->'identity'->'binding'->>'accountId'=account_id
    AND receipt->'identity'->'binding'->>'shopId'=shop_id
    AND receipt->'identity'->'binding'->>'shopDomain'=shop_domain
    AND receipt->'identity'->'nativeRefund'->>'id'=shopify_refund_id
    AND receipt->'identity'->'nativeRefund'->>'originalTransactionId'=original_transaction_id
    AND receipt->'identity'->'nativeRefund'->>'amountMinor'=amount_minor::text
    AND receipt->'identity'->'nativeRefund'->'allocations'=allocations
    AND jsonb_typeof(receipt->'identity'->'nativeRefund'->'transactions')='array'
    AND jsonb_array_length(receipt->'identity'->'nativeRefund'->'transactions')>0
    AND receipt->>'whopRefundedMinor' ~ '^(0|[1-9][0-9]{0,17})$'
    AND receipt->>'orderRefundedMinor' ~ '^(0|[1-9][0-9]{0,17})$'
    AND (receipt->>'orderRefundedMinor')::bigint >= amount_minor
    AND (receipt->>'whopRefundedMinor')::bigint >= (receipt->>'orderRefundedMinor')::bigint) IS TRUE),
  receipt_hash text NOT NULL CHECK (receipt_hash ~ '^[a-f0-9]{64}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(shop_id,shopify_refund_id)
);
CREATE INDEX IF NOT EXISTS mulch_customer_refund_reconciliations_store ON mulch_customer_refund_reconciliations(store_id,recorded_at,refund_id);
CREATE INDEX IF NOT EXISTS mulch_customer_refund_reconciliations_attempt ON mulch_customer_refund_reconciliations(attempt_id,refund_id);
CREATE OR REPLACE FUNCTION mulch_customer_refund_reconciliation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE original mulch_fee_attempts%ROWTYPE; prior bigint;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'Monetary refund reconciliation receipts are append-only and immutable' USING ERRCODE='23514';
  END IF;
  -- Serialize ONLY the local insert; never hold a transaction over provider I/O.
  SELECT * INTO original FROM mulch_fee_attempts WHERE id=NEW.attempt_id FOR UPDATE;
  IF NOT FOUND OR original.store_id::text IS DISTINCT FROM NEW.store_id::text OR original.payment_id IS DISTINCT FROM NEW.payment_id
    OR original.counted_at IS NULL THEN
    RAISE EXCEPTION 'Original counted payment is required' USING ERRCODE='23514';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM mulch_shopper_orders WHERE checkout_id=NEW.checkout_id AND attempt_id=NEW.attempt_id
    AND payment_id=NEW.payment_id AND store_id=NEW.store_id AND owner_id=NEW.owner_id AND account_id=NEW.account_id
    AND shop_id=NEW.shop_id AND shop_domain=NEW.shop_domain AND shopify_order_id=NEW.shopify_order_id AND state='recorded') THEN
    RAISE EXCEPTION 'Exact original recorded order is required' USING ERRCODE='23514';
  END IF;
  SELECT COALESCE(sum(amount_minor),0) INTO prior FROM mulch_customer_refund_reconciliations
    WHERE attempt_id=NEW.attempt_id AND refund_id<>NEW.refund_id;
  IF prior+NEW.amount_minor > original.gross_minor OR prior+NEW.amount_minor > (NEW.receipt->>'orderRefundedMinor')::bigint
    OR (NEW.receipt->>'whopRefundedMinor')::bigint > original.gross_minor
    OR (NEW.receipt->>'orderRefundedMinor')::bigint > original.gross_minor
    OR (NEW.receipt->>'whopRefundedMinor')::bigint > original.refunded_minor THEN
    RAISE EXCEPTION 'Cumulative refund receipts exceed independently counted payment refunds' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='mulch_customer_refund_reconciliations'::regclass
    AND tgname='mulch_customer_refund_reconciliation_guard' AND NOT tgisinternal) THEN
    CREATE TRIGGER mulch_customer_refund_reconciliation_guard BEFORE INSERT OR UPDATE OR DELETE ON mulch_customer_refund_reconciliations
      FOR EACH ROW EXECUTE FUNCTION mulch_customer_refund_reconciliation_guard();
  END IF;
END $$;
INSERT INTO mulch_schema_migrations(version) VALUES(23) ON CONFLICT(version) DO NOTHING;
COMMIT;
