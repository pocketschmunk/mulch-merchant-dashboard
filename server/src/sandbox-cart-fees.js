import { createHash } from 'node:crypto';
import { POLICY_VERSION, feeFor, minor as integerMinor } from '@mulch/merchant-fees/src/policy.js';
import { fail, uuid } from './security.js';
import { requireSandboxMerchantCardEvidence } from './sandbox-merchant-onboarding.js';
import { sandboxCartPaymentInValidity } from './sandbox-cart-validity.js';

const ROOT = 'biz_ErfFBxmtTYn871';
const PRODUCTION = 'biz_9mMz04b8KEJcd7';
const ACCOUNT = /^biz_[A-Za-z0-9]{1,100}$/;
const HASH = /^[a-f0-9]{64}$/;
const MONEY = /^(0|[1-9][0-9]{0,12})\.[0-9]{2}$/;
const plain = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const date = value => value == null ? null : new Date(value).toISOString();
const conflict = () => fail('sandbox_cart_fee_binding_conflict', 'The frozen sandbox fee binding cannot be changed or reused.', 409);
function money(value) {
  if (typeof value !== 'string' || !MONEY.test(value)) fail('sandbox_cart_fee_quote_invalid', 'Canonical native USD cents are required.', 409);
  return integerMinor(BigInt(value.replace('.', '')).toString());
}
function timestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value))) {
    fail('sandbox_cart_fee_receipt_invalid', 'A normalized authoritative receipt timestamp is required.', 409);
  }
  const calendar = new Date(`${value.slice(0,10)}T00:00:00.000Z`);
  if (!Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0,10) !== value.slice(0,10) || value.slice(11,13) === '24') {
    fail('sandbox_cart_fee_receipt_invalid', 'The authoritative receipt must contain a real calendar date and time.', 409);
  }
  return Date.parse(value);
}
function child(account) {
  if (!ACCOUNT.test(account || '') || account === ROOT || account === PRODUCTION) conflict();
}
function identity(attempt) {
  uuid(attempt?.id); uuid(attempt?.store_id); uuid(attempt?.owner_id);
  return { id: attempt.id, store_id: attempt.store_id, owner_id: attempt.owner_id, account_id: attempt.account_id,
    quote_id: attempt.quote_id, quote_hash: attempt.quote_hash,
    parent_account_id: attempt.parent_account_id, policy_version: attempt.policy_version, payment_id: attempt.payment_id, payment_flow: attempt.payment_flow };
}
function exact(attempt, row) {
  child(attempt.account_id);
  if (row.checkout_id !== attempt.id || row.store_id !== attempt.store_id || row.owner_id !== attempt.owner_id
    || row.account_id !== attempt.account_id || row.quote_id !== attempt.quote_id || row.quote_hash !== attempt.quote_hash
    || row.parent_account_id !== ROOT || (attempt.parent_account_id !== undefined && attempt.parent_account_id !== ROOT)
    || attempt.payment_flow !== 'merchant-v1'
    || (attempt.policy_version !== undefined && attempt.policy_version !== row.policy_version)) conflict();
}
function sameCart(attempt, cart) {
  if (!cart || cart.redacted_at || cart.id !== attempt.id || cart.store_id !== attempt.store_id || cart.owner_id !== attempt.owner_id
    || cart.account_id !== attempt.account_id || cart.quote_id !== attempt.quote_id || cart.quote_hash !== attempt.quote_hash
    || cart.payment_flow !== 'merchant-v1' || attempt.payment_flow !== cart.payment_flow) conflict();
}
function nativeQuote(quote, attempt) {
  let serialized;
  try { serialized = JSON.stringify(quote); } catch { /* Fail closed without echoing native private mappings. */ }
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized) > 65536 || !HASH.test(attempt.quote_hash || '')
    || createHash('sha256').update(serialized).digest('hex') !== attempt.quote_hash) conflict();
  const q = JSON.parse(serialized); // Freeze before the first await; never persist private native quote JSON here.
  if (!plain(q) || q.version !== 1 || q.currencyCode !== 'USD' || q.ready !== true || typeof q.taxesIncluded !== 'boolean'
    || (q.policyVersion !== undefined && q.policyVersion !== POLICY_VERSION)
    || !Array.isArray(q.lines) || q.lines.length < 1 || q.lines.length > 10) {
    fail('sandbox_cart_fee_quote_invalid', 'A ready immutable native USD quote is required.', 409);
  }
  const subtotal = money(q.subtotal), shipping = money(q.shipping), tax = money(q.tax), gross = money(q.total), discounts = money(q.totalDiscounts);
  let lineTotal = 0n, lineDiscount = 0n;
  for (const line of q.lines) {
    if (!plain(line) || !Number.isSafeInteger(line.quantity) || line.quantity < 1 || line.quantity > 20) fail('sandbox_cart_fee_quote_invalid', 'The native line calculation is invalid.', 409);
    const original = money(line.originalUnitPrice) * BigInt(line.quantity), discounted = money(line.discountedTotal);
    if (original <= 0n || discounted > original) fail('sandbox_cart_fee_quote_invalid', 'The native line calculation is invalid.', 409);
    lineTotal += discounted; lineDiscount += original - discounted;
  }
  let shippingDiscount = 0n;
  if (q.shippingLine != null) {
    const original = money(q.shippingLine.originalPrice), discounted = money(q.shippingLine.discountedPrice);
    if (discounted > original || discounted !== shipping) fail('sandbox_cart_fee_quote_invalid', 'The native shipping calculation is invalid.', 409);
    shippingDiscount = original - discounted;
  } else if (shipping !== 0n) fail('sandbox_cart_fee_quote_invalid', 'The native shipping calculation is missing.', 409);
  if (gross < 50n || gross > 50000n || tax > gross || lineTotal !== subtotal || discounts !== lineDiscount + shippingDiscount
    || gross !== subtotal + shipping + (q.taxesIncluded ? 0n : tax)) {
    fail('sandbox_cart_fee_quote_invalid', 'The tax-inclusive, shipping-inclusive, discounted native total or sandbox bounds are invalid.', 409);
  }
  return { gross: gross.toString(), tax: tax.toString() };
}
function view(row) {
  if (!row) return null;
  return { ...row, paid_at: date(row.paid_at), collected_at: date(row.collected_at), counted_at: date(row.counted_at),
    created_at: date(row.created_at), updated_at: date(row.updated_at), environment: 'sandbox', productionRevenue: false,
    ready: row.payment_id !== null && row.counted_at !== null && row.actual_fee_minor === row.fee_minor && row.collected_at !== null && row.issue_code === null };
}

/**
 * INTERNAL ONLY; no routes, provider calls, activation flags, startup work, or production ledger writes.
 * createSandboxCartFees({pool,models}) exposes:
 * - reserve(attempt, quote, binding, {requestId}={}): exact decrypted native quote + fresh paymentTestBinding result;
 *   returns the durable snake_case fee row (all money is integer-cent strings), environment and ready.
 *   The parent MUST pass requestId for its merchant-v1 flow: fee/slot and the first creating-state,
 *   pay_request_id/pay_started_at marker commit atomically. A started retry keeps the original key/time.
 *   Omitting options is only a pure-ledger internal seam, never the parent's provider creation path.
 *   Missing binding fails before DB work. The parent alone enables/chooses the NEW child flow.
 * - get(attempt, client=pool): exact frozen cart binding; null for legacy/no ledger, never creates.
 * - capture(attempt, paymentProof, actualFee): ONLY after the parent's raw signature and native
 *   payment verification. proof={id,amount:'10.00',currencyCode:'USD',paidAt:ISO}; attempt.payment_id
 *   must already be durable. actualFee=null means uncollected; otherwise the authoritative exact
 *   provider fee is {amountMinor:'28',collectedAt:ISO}. Returns a fee row with ready=false until settled.
 * - summary(row): owned store row {id,owner_id}; read-only sandbox totals, never production revenue.
 * - review(attempt, code): bounded internal issue code; never clears/releases an unresolved slot.
 * No buyer/quote-expiry cancellation: an uncertain POST retains its slot indefinitely. This service
 * only writes the explicitly requested first payment marker, never order state/readiness, root carts,
 * or refund reversals. The parent reloads its durable cart after reserve and before provider I/O.
 */
export function createSandboxCartFees({ pool, models } = {}) {
  async function transaction(work) {
    if (!pool || typeof pool.connect !== 'function') fail('sandbox_cart_fees_unconfigured', 'The isolated sandbox ledger is unavailable.', 503);
    const client = await pool.connect();
    try {
      await client.query('BEGIN'); await client.query("SET LOCAL lock_timeout='5s'");
      const result = await work(client); await client.query('COMMIT'); return result;
    } catch (error) {
      await client.query('ROLLBACK');
      if (error.code === '23505') fail('sandbox_cart_fee_payment_conflict', 'A payment or child binding already belongs to another sandbox attempt.', 409);
      throw error;
    } finally { client.release(); }
  }
  async function current(attempt, client) {
    const row = await models.storeRow(attempt.owner_id, attempt.store_id, client, true);
    if (row.id !== attempt.store_id || row.owner_id !== attempt.owner_id || row.consent !== true) {
      fail('sandbox_cart_fee_consent_required', 'The currently paid store owner must accept this fee policy before fee reservation.', 409);
    }
    // Lock the actual consent as well as Models' s/e rows; concurrent revocation cannot publish a fee.
    if (!(await client.query('SELECT id FROM mulch_app_consents WHERE store_id=$1 AND user_id=$2 AND policy_version=$3 FOR SHARE',
      [attempt.store_id,attempt.owner_id,POLICY_VERSION])).rows.length) fail('sandbox_cart_fee_consent_required', 'Current fee policy consent is required.', 409);
    return row;
  }
  async function store(attempt, client) {
    const row = (await client.query('SELECT * FROM mulch_sandbox_cart_fee_stores WHERE store_id=$1 FOR UPDATE', [attempt.store_id])).rows[0];
    if (!row || row.owner_id !== attempt.owner_id || row.account_id !== attempt.account_id || row.parent_account_id !== ROOT) conflict();
    return row;
  }
  async function get(attempt, client = pool) {
    const a = identity(attempt);
    const found = (await client.query('SELECT * FROM mulch_sandbox_cart_fees WHERE checkout_id=$1', [a.id])).rows[0];
    if (!found) return null; // Legacy carts, including root carts, remain outside this ledger.
    exact(a, found); return view(found);
  }
  async function markPayment(a, cart, client, requestId) {
    if (requestId === undefined || cart.pay_started_at) return; // Never replace an existing key/time, even after expiry.
    if (cart.state !== 'draft' || cart.payment_id || cart.checkout_configuration_id || cart.order_write_started_at) conflict();
    const marked = await client.query(`UPDATE mulch_sandbox_cart_checkouts c SET state='creating',pay_request_id=$2,
      pay_started_at=clock_timestamp(),updated_at=clock_timestamp() WHERE c.id=$1 AND c.state='draft' AND c.pay_started_at IS NULL
      AND c.redacted_at IS NULL AND EXISTS (SELECT 1 FROM mulch_sandbox_cart_quotes q WHERE q.id=c.quote_id
        AND q.store_id=c.store_id AND q.owner_id=c.owner_id AND q.quote_hash=c.quote_hash AND q.redacted_at IS NULL
        AND q.expires_at>clock_timestamp()) RETURNING c.id`, [a.id,requestId]);
    if (marked.rows.length !== 1) fail('sandbox_cart_fee_quote_expired', 'The native quote expired before the atomic payment reservation. No new fee, slot or marker was committed.', 409);
  }
  async function reserve(attempt, quote, binding, options = {}) {
    if (!plain(options) || Object.keys(options).some(key => key !== 'requestId')) fail('sandbox_cart_fee_options_invalid', 'Only an optional payment request identifier is accepted.', 409);
    const requestId = options.requestId; if (requestId !== undefined) uuid(requestId);
    const a = identity(attempt); child(a.account_id); uuid(a.quote_id);
    // This object is supplied ONLY by the parent's fresh current paid/native child binding check.
    if (a.payment_flow !== 'merchant-v1' || !plain(binding) || binding.store_id !== a.store_id || binding.owner_id !== a.owner_id || binding.account_id !== a.account_id
      || binding.parent_account_id !== ROOT || (a.parent_account_id !== undefined && a.parent_account_id !== ROOT)
      || (a.policy_version !== undefined && a.policy_version !== POLICY_VERSION)) conflict();
    if (!models || typeof models.storeRow !== 'function') fail('sandbox_cart_fees_unconfigured', 'The current paid store lease verifier is required.', 503);
    const amounts = nativeQuote(quote, a);
    return transaction(async client => {
      await current(a, client);
      const merchant = (await client.query('SELECT * FROM mulch_sandbox_merchant_accounts WHERE store_id=$1 FOR UPDATE', [a.store_id])).rows[0];
      if (!merchant || merchant.state !== 'bound' || merchant.owner_id !== a.owner_id || merchant.account_id !== a.account_id || merchant.parent_account_id !== ROOT) conflict();
      await client.query('INSERT INTO mulch_sandbox_cart_fee_stores(store_id,owner_id,account_id,parent_account_id) VALUES($1,$2,$3,$4) ON CONFLICT(store_id) DO NOTHING',
        [a.store_id,a.owner_id,a.account_id,ROOT]);
      const s = await store(a, client);
      const cart = (await client.query('SELECT * FROM mulch_sandbox_cart_checkouts WHERE id=$1 FOR UPDATE', [a.id])).rows[0]; sameCart(a, cart);
      const previous = (await client.query('SELECT * FROM mulch_sandbox_cart_fees WHERE checkout_id=$1 FOR UPDATE', [a.id])).rows[0];
      const firstNativeReservation = requestId !== undefined && !cart.pay_started_at;
      if (firstNativeReservation) requireSandboxMerchantCardEvidence(merchant,await current(a,client));
      if (previous) {
        exact(a, previous);
        if (previous.gross_minor !== amounts.gross || previous.tax_minor !== amounts.tax || previous.policy_version !== POLICY_VERSION) conflict();
        await current(a, client);
        await markPayment(a,cart,client,requestId);
        if (firstNativeReservation) requireSandboxMerchantCardEvidence(merchant,await current(a,client));
        return view(previous); // No recalculation or expiry-driven release, including after restart.
      }
      if (s.pending_checkout_id !== null) fail('sandbox_cart_fee_pending', 'Another sandbox checkout holds this store fee slot. Reconcile that exact attempt first.', 409);
      if (cart.payment_id || cart.checkout_configuration_id || cart.order_write_started_at) conflict();
      const quoteRow = (await client.query('SELECT id FROM mulch_sandbox_cart_quotes WHERE id=$1 AND store_id=$2 AND owner_id=$3 AND quote_hash=$4 AND redacted_at IS NULL AND expires_at>clock_timestamp() FOR SHARE',
        [a.quote_id,a.store_id,a.owner_id,a.quote_hash])).rows[0];
      if (!quoteRow) fail('sandbox_cart_fee_quote_expired', 'A fresh owned native quote is required before publishing the first fee reservation.', 409);
      const calculation = feeFor({ lifetimeMinor: s.lifetime_minor, grossMinor: amounts.gross, earnedBasisPoints: s.earned_bp });
      await current(a, client); // Wall-clock lease/consent recheck after every acquired lock, before publication.
      const fee = (await client.query(`INSERT INTO mulch_sandbox_cart_fees(checkout_id,store_id,owner_id,account_id,parent_account_id,quote_id,quote_hash,
        gross_minor,tax_minor,fee_minor,basis_points,lifetime_before_minor,policy_version) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [a.id,a.store_id,a.owner_id,a.account_id,ROOT,a.quote_id,a.quote_hash,amounts.gross,amounts.tax,calculation.feeMinor,calculation.basisPoints,calculation.lifetimeBeforeMinor,POLICY_VERSION])).rows[0];
      await client.query('UPDATE mulch_sandbox_cart_fee_stores SET pending_checkout_id=$2,updated_at=clock_timestamp() WHERE store_id=$1', [a.store_id,a.id]);
      await markPayment(a,cart,client,requestId);
      // Final SQL wall-clock check closes a lease/quote expiry occurring during INSERT/UPDATE work.
      const publishable = (await client.query(`SELECT 1 FROM mulch_entitlements e JOIN mulch_app_consents c ON c.store_id=e.store_id AND c.user_id=e.user_id
        JOIN mulch_sandbox_cart_quotes q ON q.id=$4 AND q.store_id=e.store_id AND q.owner_id=e.user_id
        WHERE e.store_id=$1 AND e.user_id=$2 AND c.policy_version=$3 AND e.active=true AND e.status='active'
        AND e.verification_expires_at>clock_timestamp() AND e.paid_until>clock_timestamp() AND q.expires_at>clock_timestamp() AND q.redacted_at IS NULL`,
      [a.store_id,a.owner_id,POLICY_VERSION,a.quote_id])).rows.length > 0;
      if (!publishable) fail('sandbox_cart_fee_lease_expired', 'The paid lease or quote expired before fee publication. No fee reservation was committed.', 409);
      if (firstNativeReservation) requireSandboxMerchantCardEvidence(merchant,await current(a,client));
      return view(fee);
    });
  }
  async function capture(attempt, paymentProof, actualFee = null) {
    const a = identity(attempt); child(a.account_id);
    if (!plain(paymentProof) || !/^pay_[A-Za-z0-9]{1,128}$/.test(paymentProof.id || '') || paymentProof.id !== a.payment_id
      || paymentProof.currencyCode !== 'USD' || (paymentProof.environment !== undefined && paymentProof.environment !== 'sandbox')) {
      fail('sandbox_cart_fee_receipt_invalid', 'The normalized native payment must match this signed sandbox attempt.', 409);
    }
    const payment = { id: paymentProof.id, amount: money(paymentProof.amount).toString(), paidAt: timestamp(paymentProof.paidAt) };
    let actual = null;
    if (actualFee !== null) {
      if (!plain(actualFee) || Object.keys(actualFee).length !== 2 || !Object.hasOwn(actualFee,'amountMinor') || !Object.hasOwn(actualFee,'collectedAt')) {
        fail('sandbox_cart_fee_receipt_invalid', 'An exact authoritative provider fee receipt is required.', 409);
      }
      actual = { amount: integerMinor(actualFee.amountMinor, 'actual sandbox fee').toString(), collectedAt: timestamp(actualFee.collectedAt) };
      if (actual.collectedAt < payment.paidAt || actual.collectedAt > Date.now()) fail('sandbox_cart_fee_receipt_invalid', 'The provider fee collection timestamp is invalid.', 409);
    }
    return transaction(async client => {
      const s = await store(a, client);
      const cart = (await client.query('SELECT * FROM mulch_sandbox_cart_checkouts WHERE id=$1 FOR UPDATE', [a.id])).rows[0]; sameCart(a, cart);
      const fee = (await client.query('SELECT * FROM mulch_sandbox_cart_fees WHERE checkout_id=$1 FOR UPDATE', [a.id])).rows[0];
      if (!fee) fail('sandbox_cart_fee_missing', 'No isolated child-cart fee reservation exists.', 409);
      exact(a, fee);
      const quoteRow = (await client.query(`SELECT * FROM mulch_sandbox_cart_quotes WHERE id=$1 AND store_id=$2 AND owner_id=$3
        AND quote_hash=$4 AND redacted_at IS NULL FOR SHARE`, [fee.quote_id,cart.store_id,cart.owner_id,cart.quote_hash])).rows[0];
      if (cart.payment_id !== payment.id || payment.amount !== fee.gross_minor
        || !sandboxCartPaymentInValidity(cart, quoteRow, payment.paidAt)
        || (fee.payment_id !== null && (fee.payment_id !== payment.id || new Date(fee.paid_at).getTime() !== payment.paidAt))) {
        fail('sandbox_cart_fee_receipt_invalid', 'The payment receipt differs from the immutable sandbox cart, gross, or validity window.', 409);
      }
      if (!fee.counted_at) {
        if (s.pending_checkout_id !== a.id || s.lifetime_minor !== fee.lifetime_before_minor) conflict();
        await client.query('UPDATE mulch_sandbox_cart_fees SET payment_id=$2,paid_at=$3,counted_at=clock_timestamp(),updated_at=clock_timestamp() WHERE checkout_id=$1',
          [a.id,payment.id,new Date(payment.paidAt).toISOString()]);
        await client.query('UPDATE mulch_sandbox_cart_fee_stores SET lifetime_minor=lifetime_minor+$2::bigint,earned_bp=LEAST(earned_bp,$3),updated_at=clock_timestamp() WHERE store_id=$1',
          [a.store_id,fee.gross_minor,fee.basis_points]);
      }
      if (actual !== null) {
        const settled = fee.actual_fee_minor === fee.fee_minor && fee.collected_at !== null;
        if (settled && (actual.amount !== fee.actual_fee_minor || actual.collectedAt !== new Date(fee.collected_at).getTime())) {
          fail('sandbox_cart_fee_receipt_conflict', 'A confirmed provider fee receipt cannot be replaced.', 409);
        }
        if (!settled) {
          if (s.pending_checkout_id !== a.id) conflict();
          const matches = actual.amount === fee.fee_minor;
          await client.query('UPDATE mulch_sandbox_cart_fees SET actual_fee_minor=$2,collected_at=$3,issue_code=$4,updated_at=clock_timestamp() WHERE checkout_id=$1',
            [a.id,actual.amount,new Date(actual.collectedAt).toISOString(),matches ? null : 'fee_mismatch']);
          if (matches) {
            const released = await client.query('UPDATE mulch_sandbox_cart_fee_stores SET pending_checkout_id=NULL,updated_at=clock_timestamp() WHERE store_id=$1 AND pending_checkout_id=$2 RETURNING store_id', [a.store_id,a.id]);
            if (released.rows.length !== 1) conflict();
          }
        }
      }
      return get(a, client);
    });
  }
  async function summary(row) {
    uuid(row?.id); uuid(row?.owner_id);
    const result = (await pool.query(`SELECT s.*, COALESCE(f.expected_fee_minor,0)::text AS expected_fee_minor,
      COALESCE(f.collected_fee_minor,0)::text AS collected_fee_minor, COALESCE(f.refunded_minor,0)::text AS refunded_minor,
      COALESCE(f.captured_count,0)::int AS captured_count, COALESCE(f.review_required,false) AS review_required
      FROM mulch_sandbox_cart_fee_stores s LEFT JOIN LATERAL (
        SELECT SUM(fee_minor) AS expected_fee_minor,
          SUM(CASE WHEN actual_fee_minor=fee_minor AND collected_at IS NOT NULL THEN actual_fee_minor ELSE 0 END) AS collected_fee_minor,
          SUM(refunded_minor) AS refunded_minor, COUNT(*) FILTER (WHERE counted_at IS NOT NULL) AS captured_count,
          BOOL_OR(issue_code IS NOT NULL) AS review_required FROM mulch_sandbox_cart_fees WHERE store_id=s.store_id
      ) f ON true WHERE s.store_id=$1 AND s.owner_id=$2`, [row.id,row.owner_id])).rows[0];
    if (row.account_id !== undefined && result && row.account_id !== result.account_id) conflict();
    return { environment: 'sandbox', productionRevenue: false, moneyMode: 'fake', policyVersion: POLICY_VERSION,
      storeId: row.id, lifetimeGrossMinor: result?.lifetime_minor || '0', earnedBasisPoints: result?.earned_bp ?? 280,
      expectedFeeMinor: result?.expected_fee_minor || '0', collectedFeeMinor: result?.collected_fee_minor || '0',
      refundedMinor: result?.refunded_minor || '0', capturedCount: result?.captured_count || 0,
      pendingCheckoutId: result?.pending_checkout_id || null, reviewRequired: result?.review_required === true,
      message: 'Isolated fake-money sandbox ledger. Not production revenue; refunds do not reduce lifetime gross or increase an earned rate.' };
  }
  async function review(attempt, code) {
    const a = identity(attempt); child(a.account_id);
    if (typeof code !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/.test(code)) fail('sandbox_cart_fee_issue_invalid', 'A bounded internal issue code is required.', 409);
    return transaction(async client => {
      await store(a, client);
      const fee = (await client.query('SELECT * FROM mulch_sandbox_cart_fees WHERE checkout_id=$1 FOR UPDATE', [a.id])).rows[0];
      if (!fee) fail('sandbox_cart_fee_missing', 'No isolated sandbox fee reservation exists.', 409);
      exact(a, fee);
      await client.query('UPDATE mulch_sandbox_cart_fees SET issue_code=$2,updated_at=clock_timestamp() WHERE checkout_id=$1', [a.id,code]);
      return get(a, client);
    });
  }
  return Object.freeze({ reserve, get, capture, summary, review });
}
