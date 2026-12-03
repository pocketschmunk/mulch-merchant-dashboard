import { fail, uuid } from './security.js';

const SHOP = 'mulch-integration-test.myshopify.com';
const SHOP_ID = 'gid://shopify/Shop/84411351291';
const PARENT = 'biz_ErfFBxmtTYn871';
const PERIODS = new Map([['7d', 7], ['30d', 30], ['90d', 90], ['365d', 365]]);
const date = value => value == null ? null : new Date(value).toISOString();

// Only binding metadata, receipt amounts and narrowly extracted native proof are
// read. In particular, neither ciphertext nor a complete order body leaves SQL.
const REPORT_SQL = `WITH scoped AS (
  SELECT c.id, c.created_at, c.state, c.payment_id AS cart_payment_id,
    c.payment_verified_at, c.order_write_started_at, c.order_id,
    COALESCE(c.order_data->'test' = 'true'::jsonb
      AND jsonb_typeof(c.order_data->'id')='string'
      AND c.order_data->>'id'=c.order_id
      AND c.order_data->>'shop'=$4 AND c.order_data->>'shopId'=$5
      AND c.order_data->>'currencyCode'='USD'
      AND jsonb_typeof(c.order_data->'total')='string'
      AND c.order_data->>'total'=(f.gross_minor / 100)::text || '.' || lpad((f.gross_minor % 100)::text,2,'0'), false) AS order_proof,
    CASE WHEN jsonb_typeof(c.order_data->'name')='string'
      AND length(c.order_data->>'name') BETWEEN 1 AND 255
      AND (c.order_data->>'name') !~ '[[:cntrl:]<>]'
      THEN c.order_data->>'name' ELSE NULL END AS order_name,
    f.checkout_id AS fee_id, f.payment_id AS fee_payment_id, f.paid_at, f.counted_at,
    f.gross_minor, f.fee_minor, f.basis_points, f.actual_fee_minor, f.collected_at,
    f.issue_code IS NOT NULL AS fee_issue,
    COALESCE(f.store_id=c.store_id AND f.owner_id=c.owner_id
      AND f.account_id=c.account_id AND f.parent_account_id=$3
      AND f.quote_id=c.quote_id AND f.quote_hash=c.quote_hash
      AND f.currency_code='USD'
      AND q.id=f.quote_id AND q.quote_hash=f.quote_hash AND q.redacted_at IS NULL
      AND fs.store_id=f.store_id AND fs.owner_id=f.owner_id
      AND fs.account_id=f.account_id AND fs.parent_account_id=f.parent_account_id, false) AS fee_matches
  FROM mulch_sandbox_merchant_accounts m
  JOIN mulch_app_stores s ON s.id=m.store_id AND s.owner_id=m.owner_id AND s.shop_domain=m.shop_domain
  JOIN mulch_sandbox_cart_checkouts c ON c.store_id=m.store_id AND c.owner_id=m.owner_id AND c.account_id=m.account_id
  LEFT JOIN mulch_sandbox_cart_fee_stores fs ON fs.store_id=m.store_id
  LEFT JOIN mulch_sandbox_cart_quotes q ON q.id=c.quote_id AND q.store_id=c.store_id AND q.owner_id=c.owner_id
  LEFT JOIN mulch_sandbox_cart_fees f ON f.checkout_id=c.id
  WHERE m.store_id=$1 AND m.owner_id=$2 AND m.parent_account_id=$3
    AND m.shop_domain=$4 AND m.shop_id=$5 AND m.state='bound'
    AND m.account_id NOT IN ($3, 'biz_9mMz04b8KEJcd7')
    AND c.payment_flow='merchant-v1' AND c.redacted_at IS NULL
    AND (c.quote_id IS NULL OR (q.id IS NOT NULL AND q.redacted_at IS NULL))
    -- A draft may precede creation of its fee store, but an existing fee store
    -- must match the current bound child; old child history never leaks through.
    AND (fs.store_id IS NULL OR (fs.owner_id=m.owner_id AND fs.account_id=m.account_id AND fs.parent_account_id=m.parent_account_id))
), receipts AS (
  SELECT id, created_at, state, cart_payment_id, payment_verified_at, order_write_started_at,
    order_id, order_proof, order_name, fee_id, fee_matches, fee_issue,
    gross_minor, fee_minor, basis_points, actual_fee_minor, collected_at, paid_at,
    (fee_matches AND fee_payment_id IS NOT NULL AND paid_at IS NOT NULL AND counted_at IS NOT NULL
      AND cart_payment_id=fee_payment_id) IS TRUE AS captured
  FROM scoped
), evidence AS (
  SELECT id, created_at, state, cart_payment_id, order_id, order_name, fee_matches,
    gross_minor, fee_minor, basis_points, actual_fee_minor, collected_at, paid_at, captured,
    (fee_id IS NOT NULL AND NOT fee_matches) OR fee_issue
      OR (cart_payment_id IS NOT NULL AND NOT captured)
      OR (payment_verified_at IS NOT NULL AND NOT captured)
      OR (fee_matches AND actual_fee_minor IS NOT NULL AND collected_at IS NOT NULL
        AND actual_fee_minor<>fee_minor) AS fee_review,
    (captured AND actual_fee_minor=fee_minor AND collected_at IS NOT NULL AND NOT fee_issue
      AND state='order_created' AND order_proof AND payment_verified_at IS NOT NULL
      AND order_write_started_at IS NOT NULL) IS TRUE AS test_order
  FROM receipts
), classified AS (
  SELECT id, created_at, state, cart_payment_id, order_id, order_name, fee_matches,
    gross_minor, fee_minor, basis_points, actual_fee_minor, collected_at, paid_at,
    captured, fee_review, test_order,
    fee_review OR state IN ('blocked','order_uncertain')
      OR (state='order_created' AND NOT test_order)
      OR (order_id IS NOT NULL AND NOT test_order) AS review_required,
    CASE WHEN captured THEN paid_at ELSE created_at END AS relevant_at
  FROM evidence
), period_rows AS (
  SELECT id, created_at, state, cart_payment_id, order_id, order_name, fee_matches,
    gross_minor, fee_minor, basis_points, actual_fee_minor, collected_at, paid_at,
    captured, fee_review, test_order, review_required, relevant_at
  FROM classified
  WHERE relevant_at >= transaction_timestamp()-($6::int*interval '1 day')
    AND relevant_at <= transaction_timestamp()
), page AS (
  SELECT id, created_at, state, cart_payment_id,
    CASE WHEN captured THEN paid_at ELSE NULL END AS paid_at,
    CASE WHEN fee_matches THEN gross_minor::text ELSE NULL END AS gross_minor,
    CASE WHEN fee_matches THEN fee_minor::text ELSE NULL END AS expected_fee_minor,
    CASE WHEN fee_matches AND actual_fee_minor IS NOT NULL AND collected_at IS NOT NULL
      THEN actual_fee_minor::text ELSE NULL END AS collected_fee_minor,
    CASE WHEN fee_matches THEN basis_points ELSE NULL END AS basis_points,
    CASE WHEN fee_review THEN 'review_required'
      WHEN NOT fee_matches THEN 'not_requested'
      WHEN NOT captured THEN 'awaiting_payment'
      WHEN actual_fee_minor IS NOT NULL AND collected_at IS NOT NULL AND actual_fee_minor<>fee_minor THEN 'review_required'
      WHEN actual_fee_minor=fee_minor AND collected_at IS NOT NULL THEN 'collected'
      ELSE 'pending' END AS fee_status,
    CASE WHEN test_order THEN order_id ELSE NULL END AS shopify_order_id,
    CASE WHEN test_order THEN order_name ELSE NULL END AS shopify_order_name,
    CASE WHEN review_required THEN 'review_required' WHEN test_order THEN 'created'
      WHEN captured OR state='order_creating' THEN 'pending' ELSE 'not_created' END AS order_status,
    review_required, relevant_at
  FROM period_rows ORDER BY relevant_at DESC, id DESC LIMIT 101
)
SELECT transaction_timestamp() AS generated_at,
  COUNT(*) FILTER (WHERE captured)::int AS captured_count,
  COUNT(*) FILTER (WHERE test_order)::int AS test_order_count,
  COUNT(*) FILTER (WHERE NOT captured)::int AS pending_count,
  COUNT(*) FILTER (WHERE review_required)::int AS review_count,
  COALESCE(SUM(gross_minor) FILTER (WHERE captured),0)::text AS captured_gross_minor,
  COALESCE(SUM(fee_minor) FILTER (WHERE captured),0)::text AS expected_fee_minor,
  COALESCE(SUM(actual_fee_minor) FILTER (WHERE captured AND collected_at IS NOT NULL),0)::text AS collected_fee_minor,
  COALESCE((SELECT jsonb_agg(to_jsonb(page) ORDER BY relevant_at DESC,id DESC) FROM page),'[]'::jsonb) AS items
FROM period_rows`;

/** Internal, default-off, read-only sandbox reporting. No provider refreshes. */
export function createSandboxSales({ pool, models, enabled } = {}) {
  const isEnabled = enabled === true;
  async function report(row, period = '30d') {
    if (!isEnabled) return null; // Must not even inspect dependencies when disabled.
    if (typeof period !== 'string' || !PERIODS.has(period)) fail('invalid_input', 'Period must be 7d, 30d, 90d or 365d.');
    // Do not query any foreign store, including a forged/stale supplied target.
    if (!row || row.shop_domain !== SHOP) return null;
    const storeId = uuid(row.id), ownerId = uuid(row.owner_id);
    if (!pool || typeof pool.connect !== 'function' || !models || typeof models.storeRow !== 'function') {
      fail('sandbox_sales_unavailable', 'The sandbox sales report is unavailable.', 503);
    }
    let client;
    try {
      client = await pool.connect();
      await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      await client.query("SET LOCAL statement_timeout='5s'");
      const current = await models.storeRow(ownerId, storeId, client);
      if (!current || current.id !== storeId || current.owner_id !== ownerId || current.shop_domain !== SHOP) {
        fail('not_found', 'The sandbox sales target is unavailable.', 404);
      }
      const result = (await client.query(REPORT_SQL, [storeId, ownerId, PARENT, SHOP, SHOP_ID, PERIODS.get(period)])).rows[0];
      const items = result.items.slice(0, 100).map(item => ({
        id: item.id, createdAt: date(item.created_at), state: item.state,
        paymentId: item.cart_payment_id, paidAt: date(item.paid_at),
        grossMinor: item.gross_minor, expectedFeeMinor: item.expected_fee_minor,
        collectedFeeMinor: item.collected_fee_minor, basisPoints: item.basis_points,
        feeStatus: item.fee_status, shopifyOrderId: item.shopify_order_id,
        shopifyOrderName: item.shopify_order_name, orderStatus: item.order_status,
        reviewRequired: item.review_required,
      }));
      await client.query('COMMIT');
      return {
        environment: 'sandbox', currencyCode: 'USD', period, generatedAt: date(result.generated_at),
        summary: {
          capturedCount: result.captured_count, testOrderCount: result.test_order_count,
          pendingCount: result.pending_count, reviewCount: result.review_count,
          capturedGrossMinor: result.captured_gross_minor, expectedFeeMinor: result.expected_fee_minor,
          collectedFeeMinor: result.collected_fee_minor,
        },
        items, hasMore: result.items.length > 100,
      };
    } catch (error) {
      if (client) { try { await client.query('ROLLBACK'); } catch { /* Never expose cleanup/SQL errors. */ } }
      if (error?.code === 'not_found') fail('not_found', 'The sandbox sales target is unavailable.', 404);
      fail('sandbox_sales_unavailable', 'The sandbox sales report is unavailable.', 503);
    } finally { client?.release(); }
  }
  return Object.freeze({ enabled: isEnabled, report });
}
