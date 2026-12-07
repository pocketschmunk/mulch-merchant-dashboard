import { createHash } from 'node:crypto';
import { FeeEngine } from '../../fee-service/src/engine.js';
import { decimalMinor, minor, POLICY_VERSION } from '../../fee-service/src/policy.js';
import { fail } from './security.js';

const ROOT = 'biz_ErfFBxmtTYn871';
const PRODUCTION = 'biz_9mMz04b8KEJcd7';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ACCOUNT = /^biz_[A-Za-z0-9]{1,100}$/;
const PAYMENT = /^pay_[A-Za-z0-9]{1,128}$/;
const CHECKOUT = /^ch_[A-Za-z0-9]{1,128}$/;
const HASH = /^[a-f0-9]{64}$/;
const plain = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const safeError = (code, message, status = 409) => fail(code, message, status);
const decimal = (value, label) => {
  try { return decimalMinor(value).toString(); }
  catch { safeError('sandbox_cart_fee_quote_invalid', `The authoritative ${label} is invalid.`); }
};

function identity(attempt, fee) {
  if (!plain(attempt) || !plain(fee)) safeError('sandbox_cart_fee_binding_invalid', 'The frozen sandbox fee binding is required.');
  for (const key of ['id', 'store_id', 'owner_id', 'quote_id']) {
    if (!UUID.test(attempt[key] || '')) safeError('sandbox_cart_fee_binding_invalid', 'The frozen sandbox fee identity is invalid.');
  }
  if (!HASH.test(attempt.quote_hash || '') || attempt.payment_flow !== 'merchant-v1'
    || !ACCOUNT.test(attempt.account_id || '') || [ROOT, PRODUCTION].includes(attempt.account_id)
    || fee.checkout_id !== attempt.id || fee.store_id !== attempt.store_id || fee.owner_id !== attempt.owner_id
    || fee.account_id !== attempt.account_id || fee.parent_account_id !== ROOT || fee.quote_id !== attempt.quote_id
    || fee.quote_hash !== attempt.quote_hash || fee.policy_version !== POLICY_VERSION
    || (fee.payment_id != null && fee.payment_id !== attempt.payment_id)
    || (fee.payment_flow !== undefined && fee.payment_flow !== attempt.payment_flow)
    || (attempt.parent_account_id !== undefined && attempt.parent_account_id !== ROOT)
    || (attempt.policy_version !== undefined && attempt.policy_version !== POLICY_VERSION)) {
    safeError('sandbox_cart_fee_binding_invalid', 'The frozen sandbox fee binding is invalid.');
  }
  // The reservation can still have a null payment ID when the cart has its durable ID.
  return Object.freeze({ ...fee, ...attempt });
}

function quoteIdentity(attempt, quote, fee) {
  if (!plain(quote) || quote.ready !== true || quote.currencyCode !== 'USD'
    || typeof quote.total !== 'string' || typeof quote.tax !== 'string' || typeof quote.taxesIncluded !== 'boolean') {
    safeError('sandbox_cart_fee_quote_invalid', 'The frozen authoritative USD quote is invalid.');
  }
  let serialized;
  try { serialized = JSON.stringify(quote); } catch { serialized = null; }
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized) > 65536
    || createHash('sha256').update(serialized).digest('hex') !== attempt.quote_hash) {
    safeError('sandbox_cart_fee_binding_invalid', 'The frozen quote identity cannot be verified.');
  }
  const grossMinor = minor(fee.gross_minor, 'gross payment').toString();
  const taxMinor = minor(fee.tax_minor, 'tax amount').toString();
  minor(fee.fee_minor, 'expected sandbox fee');
  const quoteGross = decimal(quote.total, 'gross');
  const quoteTax = decimal(quote.tax, 'tax');
  if (grossMinor !== quoteGross || taxMinor !== quoteTax || BigInt(taxMinor) > BigInt(grossMinor)) {
    safeError('sandbox_cart_fee_binding_invalid', 'The frozen fee, gross, and normalized tax do not match.');
  }
  return Object.freeze({ id: attempt.quote_id, grossMinor, taxMinor,
    taxTreatment: quote.taxesIncluded ? 'inclusive' : 'exclusive' });
}

function receiptTime(value, code) {
  if (typeof value !== 'string'
    || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(value)) {
    safeError(code, 'A normalized authoritative receipt timestamp is required.');
  }
  const time = Date.parse(value), calendar = new Date(`${value.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(time) || !Number.isFinite(calendar.getTime())
    || calendar.toISOString().slice(0, 10) !== value.slice(0, 10) || time > Date.now()) {
    safeError(code, 'The authoritative receipt timestamp is invalid.');
  }
  return new Date(time).toISOString();
}

function paymentProof(attempt, quote, payment) {
  const code = 'sandbox_cart_payment_unverified';
  if (!plain(payment) || payment.id !== attempt.payment_id || !PAYMENT.test(payment.id || '')
    || payment.currencyCode !== 'USD' || payment.amount !== quote.total) {
    safeError(code, 'The sandbox cart payment is unverified. No TEST order was created.');
  }
  if (payment.status !== undefined && payment.status !== 'paid') safeError(code, 'The sandbox cart payment is not paid. No TEST order was created.');
  if (payment.substatus !== undefined && payment.substatus !== 'succeeded') safeError(code, 'The sandbox cart payment did not succeed. No TEST order was created.');
  // Native verification happens upstream; conflicting optional identities must not be discarded.
  const expected = { account_id: attempt.account_id, accountId: attempt.account_id,
    quote_id: attempt.quote_id, quoteId: attempt.quote_id, attempt_id: attempt.id, attemptId: attempt.id,
    store_id: attempt.store_id, storeId: attempt.store_id, parent_account_id: ROOT,
    variant_id: attempt.variant_id, environment: 'sandbox', provider: 'whop' };
  for (const [key, value] of Object.entries(expected)) {
    if (Object.hasOwn(payment, key) && payment[key] !== value) safeError(code, 'The native payment identity is invalid. No TEST order was created.');
  }
  if (Object.hasOwn(payment, 'checkout_configuration_id') && (!CHECKOUT.test(payment.checkout_configuration_id)
    || payment.checkout_configuration_id !== attempt.checkout_configuration_id)) {
    safeError(code, 'The native checkout identity is invalid. No TEST order was created.');
  }
  return Object.freeze({ id: payment.id, amount: payment.amount, currencyCode: 'USD',
    paidAt: receiptTime(payment.paidAt, code), environment: 'sandbox' });
}

function applicationFeeProof(actual, proof) {
  if (actual == null) return null;
  const code = 'sandbox_cart_fee_receipt_invalid';
  if (!plain(actual) || Object.keys(actual).length !== 2 || !Object.hasOwn(actual, 'amountMinor')
    || !Object.hasOwn(actual, 'collectedAt')) safeError(code, 'An exact authoritative provider fee receipt is required.');
  let amountMinor;
  try { amountMinor = minor(actual.amountMinor, 'actual sandbox fee').toString(); }
  catch { safeError(code, 'The authoritative application fee amount is invalid.'); }
  const collectedAt = receiptTime(actual.collectedAt, code);
  if (Date.parse(collectedAt) < Date.parse(proof.paidAt)) safeError(code, 'The provider fee collection timestamp predates payment.');
  return Object.freeze({ amountMinor, collectedAt });
}

function publicResult(result, attempt, quote, fee) {
  // FeeEngine.publicAttempt deliberately exposes snake_case ledger fields.
  const expected = result.fee_minor ?? fee.fee_minor;
  const actual = result.actual_fee_minor ?? fee.actual_fee_minor ?? null;
  const issue = result.issue ?? fee.issue_code ?? null;
  return Object.freeze({
    ready: result.status === 'succeeded' && fee.ready === true && actual === expected && issue === null,
    environment: 'sandbox', productionRevenue: false, moneyMode: 'fake',
    normalizedQuote: quote, paymentId: attempt.payment_id,
    expectedFeeMinor: expected, actualFeeMinor: actual,
    issue, engine: result,
  });
}

/**
 * Reconcile a verified merchant-child sandbox payment without charging, submitting,
 * calling a provider, or writing the production fee ledger. FeeEngine remains the
 * authority for identity, payment state, gross/tax/refund, and fee-proof decisions;
 * the adapter below only normalizes already-verified Whop evidence and maps the
 * existing sandbox ledger's capture/review/settle operations.
 */
export async function reconcileSandboxCartFee({ attempt, quote, fee, payment, fees } = {}) {
  if (!fees || typeof fees.get !== 'function' || typeof fees.capture !== 'function' || typeof fees.review !== 'function') {
    safeError('sandbox_cart_fees_unconfigured', 'The isolated sandbox fee ledger is unavailable.', 503);
  }
  const bound = identity(attempt, fee);
  fee = Object.freeze({ ...fee });
  const normalizedQuote = quoteIdentity(bound, quote, fee);
  const proof = paymentProof(bound, quote, payment);
  // No caller-owned payment/fee/quote values are read after the first await.
  const actual = applicationFeeProof(payment.applicationFee, proof);
  const ledger = Object.freeze({ get: fees.get.bind(fees), capture: fees.capture.bind(fees), review: fees.review.bind(fees) });
  let latest = fee;
  const project = current => ({ id: bound.id, store_id: bound.store_id, order_reference: null,
    status: current.issue_code != null ? 'review' : (current.ready ? 'succeeded' : 'pending'),
    payment_id: current.payment_id || bound.payment_id, quote_id: bound.quote_id, gross_minor: current.gross_minor,
    tax_minor: current.tax_minor, fee_minor: current.fee_minor, actual_fee_minor: current.actual_fee_minor,
    basis_points: current.basis_points, refunded_minor: '0', issue: current.issue_code ?? null, counted_at: current.counted_at });
  const enginePayment = Object.freeze({
    id: proof.id, accountId: bound.account_id, quoteId: bound.quote_id,
    attemptId: bound.id, storeId: bound.store_id, state: 'paid', paid: true, captured: true,
    grossMinor: fee.gross_minor, taxMinor: fee.tax_minor, refundedMinor: '0',
  });
  const adapter = {
    validateIntent() {},
    async payment() { return enginePayment; },
    async collectedFee() {
      return { paymentId: proof.id, accountId: bound.account_id, quoteId: bound.quote_id,
        attemptId: bound.id, storeId: bound.store_id, collectedFeeMinor: actual?.amountMinor ?? null };
    },
  };
  const repository = {
    async getAttempt() {
      latest = Object.freeze({ ...((await ledger.get(bound)) || latest) });
      return project(latest);
    },
    async getStore() { return { id: bound.store_id, account_id: bound.account_id, lifetime_minor: fee.lifetime_before_minor, earned_basis_points: fee.basis_points }; },
    async capture() { latest = Object.freeze({ ...(await ledger.capture(bound, proof, null)) }); },
    async recordActualFee(_id, actualFeeMinor) {
      latest = Object.freeze({ ...(await ledger.capture(bound, proof, { amountMinor: actualFeeMinor, collectedAt: actual.collectedAt })) });
    },
    async settle() {
      // recordActualFee already persisted native proof. Only FeeEngine can choose this path.
      return project(latest);
    },
    async review(_id, code) {
      latest = Object.freeze({ ...(await ledger.review(bound, code)) });
      return project(latest);
    },
  };
  const result = await new FeeEngine({ repository, adapter, vault: null }).reconcile(bound.id);
  latest = Object.freeze({ ...((await ledger.get(bound)) || latest) });
  return publicResult(result, bound, normalizedQuote, latest);
}
