import { createHash } from 'node:crypto';
import { AppError, fail } from './security.js';
import { decimalMinor } from '../../fee-service/src/policy.js';
import { SANDBOX_WHOP_BASE, SANDBOX_WHOP_VERSION, SANDBOX_ORIGIN, sandboxPurchaseUrl } from './sandbox-whop.js';

export const SANDBOX_CART_FLOW = 'mulch-sandbox-cart-v1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const QUOTE_HASH = /^[a-f0-9]{64}$/;
const PRODUCTION_ACCOUNT = 'biz_9mMz04b8KEJcd7';
const PRODUCTION_PLANS = new Set(['plan_GcWXKubnKvKib', 'plan_HchAp18dt8rm5']);
const BODY_LIMIT = 262144;

function metadataBinding(attempt) {
  if (typeof attempt?.id !== 'string' || !UUID.test(attempt.id) || typeof attempt?.store_id !== 'string' || !UUID.test(attempt.store_id)
    || typeof attempt?.quote_hash !== 'string' || !QUOTE_HASH.test(attempt.quote_hash)) {
    fail('sandbox_cart_attempt_invalid', 'The cart attempt requires checkout/store UUIDs and its immutable lowercase SHA-256 quote hash.', 409);
  }
}
export function cartCheckoutMetadata(attempt) {
  metadataBinding(attempt);
  // Deliberately never spread attempt/quote: buyer capabilities, addresses,
  // emails and cart contents must not be transmitted as metadata or return URLs.
  return {
    mulch_flow: SANDBOX_CART_FLOW, mulch_environment: 'sandbox',
    mulch_checkout_id: attempt.id, mulch_store_id: attempt.store_id,
    mulch_quote_hash: attempt.quote_hash,
  };
}
export function matchingCartMetadata(value, attempt) {
  try {
    const expected = cartCheckoutMetadata(attempt);
    return !!value && typeof value === 'object' && !Array.isArray(value)
      && Object.getPrototypeOf(value) === Object.prototype
      && Object.keys(value).length === Object.keys(expected).length
      && Object.entries(expected).every(([key, field]) => value[key] === field);
  } catch { return false; }
}
function quoteSnapshot(quote) {
  if (!quote || typeof quote !== 'object' || Array.isArray(quote) || quote.ready !== true || quote.currencyCode !== 'USD'
    || typeof quote.total !== 'string' || !/^(0|[1-9]\d{0,12})\.\d{2}$/.test(quote.total)
    || !Array.isArray(quote.lines) || quote.lines.length === 0) {
    fail('sandbox_cart_quote_invalid', 'A ready USD cart quote with canonical two-decimal total and cart lines is required.', 409);
  }
  const grossMinor = decimalMinor(quote.total);
  if (grossMinor < 50n || grossMinor > 50000n) {
    fail('sandbox_cart_quote_invalid', 'Sandbox cart gross must be between USD0.50 and USD500.00.', 409);
  }
  let serialized;
  try { serialized = JSON.stringify(quote); } catch { /* Fail closed for non-JSON/cyclic quotes. */ }
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized) > BODY_LIMIT) {
    fail('sandbox_cart_quote_invalid', 'The immutable cart quote must be bounded JSON.', 409);
  }
  return { amount: quote.total, grossMinor, fingerprint: createHash('sha256').update(serialized).digest('hex') };
}
function exactDecimal(value, expected) {
  try {
    if (!(typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value)))) return false;
    // No rounding/toFixed or multiplication of provider floats: parse their
    // decimal representation into integer cents and compare exact integers.
    return decimalMinor(String(value)) === expected;
  } catch { return false; }
}
function money(value, expected, nullable = false) {
  if (nullable && value === null && expected === 0n) return true;
  try {
    return !!value && value.currency === 'usd' && value.decimals === 2
      && typeof value.amount === 'string' && decimalMinor(value.amount) === expected;
  } catch { return false; }
}
function optionalZero(value, key) {
  return !Object.hasOwn(value, key) || money(value[key], 0n, true);
}
function invalidCheckout(reason) {
  fail('sandbox_cart_checkout_invalid', `Whop did not verify the exact one-time sandbox cart offer: ${reason}.`, 502);
}
function validateCheckout(value, bound) {
  const variant = value?.variant;
  if (value?.account_id !== bound.account_id) invalidCheckout('account mismatch');
  if (!/^ch_[A-Za-z0-9]+$/.test(value?.id || '') || (bound.checkout_configuration_id && value.id !== bound.checkout_configuration_id)) invalidCheckout('checkout ID mismatch');
  if (value.mode !== 'payment' || !matchingCartMetadata(value.metadata, bound)) invalidCheckout('mode or cart metadata mismatch');
  if (!/^plan_[A-Za-z0-9]+$/.test(variant?.id || '') || PRODUCTION_PLANS.has(variant.id)
    || (bound.variant_id && variant.id !== bound.variant_id)) invalidCheckout('variant ID mismatch');
  if (variant.billing_type !== 'one_time' || variant.currency !== 'usd' || !exactDecimal(variant.initial_price, bound.grossMinor)) invalidCheckout('billing, currency or exact gross mismatch');
  if ((Object.hasOwn(variant, 'account_id') && variant.account_id !== bound.account_id)
    || (variant.account != null && variant.account.id !== bound.account_id)) invalidCheckout('variant account mismatch');
  if ((variant.trial_period_days != null && variant.trial_period_days !== 0)
    || (variant.billing_period != null && variant.billing_period !== 0)
    || (variant.renewal_price != null && !exactDecimal(variant.renewal_price, 0n))) invalidCheckout('recurring or trial terms');
  // Native payment-mode checkouts may return null here; variant.currency above
  // remains the mandatory price currency. Reject any non-null conflicting value.
  if (value.currency != null && value.currency !== 'usd') invalidCheckout('checkout currency mismatch');
  if (Object.hasOwn(value, 'redirect_url') && value.redirect_url !== `${SANDBOX_ORIGIN}/checkout/sandbox/${bound.id}`) invalidCheckout('buyer return URL mismatch');
  const purchaseUrl = sandboxPurchaseUrl(value.purchase_url);
  // The shared guard allows only Whop's sandbox origin. Bind its documented
  // /checkout/ch_* path as well, and never accept a token/query-bearing URL.
  const url = new URL(purchaseUrl);
  if (url.search || ![ `/checkout/${value.id}`, `/checkout/${value.id}/` ].includes(url.pathname)) invalidCheckout('purchase URL checkout mismatch');
  return { id: value.id, variantId: variant.id, purchaseUrl };
}
function invalidPayment(reason) {
  fail('sandbox_cart_payment_unverified', `The sandbox cart payment is unverified: ${reason}. No Shopify order was created.`, 409);
}
function verifyPayment(value, bound) {
  if (value?.id !== bound.payment_id || value.account_id !== bound.account_id
    || value.checkout_configuration_id !== bound.checkout_configuration_id || value.variant_id !== bound.variant_id) invalidPayment('payment/account/checkout/variant mismatch');
  if (value.currency !== 'usd' || value.status !== 'paid' || value.substatus !== 'succeeded'
    || value.billing_reason !== 'one_time') invalidPayment('not a succeeded one-time USD payment');
  if (!matchingCartMetadata(value.metadata, bound)) invalidPayment('cart metadata or quote hash mismatch');
  if (typeof value.paid_at !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value.paid_at)
    || !Number.isFinite(Date.parse(value.paid_at))) invalidPayment('missing valid paid timestamp');
  if (!money(value.total, bound.grossMinor) || !money(value.subtotal, bound.grossMinor)
    || !money(value.amount_charged, bound.grossMinor)) invalidPayment('exact cart gross mismatch or buyer fee');
  if (!money(value.tax_amount, 0n, true)) invalidPayment('Whop-native tax is not zero');
  if (!money(value.refunded_amount, 0n, true)) invalidPayment('payment was refunded');
  // Official native payment docs: amount_charged = total + buyer fees, while
  // surcharge is also represented as its own line. Newer optional fields are
  // guarded if present, without changing the fixed 2026-11-25 API pin.
  // https://docs.whop.com/api-reference/payments/retrieve-payment
  if (!optionalZero(value, 'surcharge')) invalidPayment('buyer card surcharge');
  if (!optionalZero(value, 'presentment_tax_amount')) invalidPayment('presentment tax');
  if (!optionalZero(value, 'presentment_refunded_amount') || !optionalZero(value, 'tax_refunded_amount')
    || value.refunded_at != null) invalidPayment('refund evidence');
  if (Object.hasOwn(value, 'presentment_total') && !money(value.presentment_total, bound.grossMinor)) invalidPayment('presentment gross mismatch');
  if (!Array.isArray(value.line_items) || value.line_items.length !== 1
    || value.line_items[0]?.variant_id !== bound.variant_id || value.line_items[0]?.quantity !== 1
    || !money(value.line_items[0]?.subtotal, bound.grossMinor)
    || !optionalZero(value.line_items[0], 'discount_amount')) invalidPayment('expected one exact-gross plan line with quantity one');
  return { id: value.id, amount: bound.amount, currencyCode: 'USD', paidAt: new Date(value.paid_at).toISOString(), environment: 'sandbox' };
}
function safeProviderReason(text, config) {
  let problem; try { problem = JSON.parse(text)?.error; } catch { /* Arbitrary bodies are never displayed. */ }
  let reason = typeof problem?.message === 'string' ? problem.message : '';
  for (const secret of [config.apiKey, config.webhookSecret]) if (typeof secret === 'string' && secret) reason = reason.split(secret).join('[redacted]');
  return reason.replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+/gi, '[URL omitted]')
    .replace(/[^\s@]+@[^\s@]+/g, '[email omitted]')
    .replace(/\b(?:biz|pay|plan|ch|ws|mber|tok|token|key|secret)_[A-Za-z0-9_+/=-]+/g, '[redacted]')
    .replace(/[A-Za-z0-9_+/=\-]{32,}/g, '[redacted]')
    .replace(/\s+/g, ' ').trim().slice(0, 240);
}
function withAbort(promise, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
async function responseText(res, signal) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = []; let size = 0; let complete = false;
  try {
    while (true) {
      const { done, value } = await withAbort(reader.read(), signal);
      if (done) { complete = true; return Buffer.concat(chunks).toString('utf8'); }
      const chunk = Buffer.from(value); size += chunk.length;
      if (size > BODY_LIMIT) throw new Error('Sandbox response body limit.');
      chunks.push(chunk);
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    try { reader.releaseLock(); } catch { /* A canceled read may still be settling. */ }
  }
}

/**
 * config must be the prevalidated result of sandboxWhopConfiguration(env).
 * This module never reads env or touches merchant billing, fee collection,
 * subscriptions, production, the old fixed-price flow, or buyer capabilities.
 * Parent must authenticate/authorize the buyer and persist an immutable quote
 * plus its SHA-256 hash before calling: the in-memory retry guard supplements,
 * but cannot replace, database immutability across processes/restarts.
 */
export function createSandboxCartWhop(config, fetcher = fetch) {
  const settings = Object.freeze({ configured: config?.configured, accountId: config?.accountId, apiKey: config?.apiKey, webhookSecret: config?.webhookSecret });
  const attempts = new Map();
  function bind(attempt, payment = false) {
    // Consume the shared configuration guard's result, and additionally reject
    // an attempted account substitution even if configured was true.
    if (settings.configured !== true || typeof settings.accountId !== 'string' || !/^biz_[A-Za-z0-9]+$/.test(settings.accountId)
      || settings.accountId === PRODUCTION_ACCOUNT || typeof settings.apiKey !== 'string' || settings.apiKey.length < 16
      || !/^ws_[A-Za-z0-9_-]{16,256}$/.test(settings.webhookSecret || '')) {
      fail('sandbox_cart_unconfigured', 'The isolated sandbox customer cart checkout is not configured.', 503);
    }
    metadataBinding(attempt);
    if (attempt.account_id !== settings.accountId) fail('sandbox_cart_attempt_invalid', 'The cart account must equal the configured sandbox customer account.', 409);
    for (const [field, pattern] of [['checkout_configuration_id', /^ch_[A-Za-z0-9]+$/], ['variant_id', /^plan_[A-Za-z0-9]+$/], ['payment_id', /^pay_[A-Za-z0-9]+$/]]) {
      if ((payment || attempt[field] != null) && (typeof attempt[field] !== 'string' || !pattern.test(attempt[field]))) {
        fail('sandbox_cart_attempt_invalid', 'The cart attempt has invalid native provider bindings.', 409);
      }
    }
    if (PRODUCTION_PLANS.has(attempt.variant_id)) fail('sandbox_cart_attempt_invalid', 'A production plan cannot be used for a sandbox cart.', 409);
    const quote = quoteSnapshot(attempt.quote);
    const bound = Object.freeze({ id: attempt.id, store_id: attempt.store_id, quote_hash: attempt.quote_hash, account_id: settings.accountId,
      checkout_configuration_id: attempt.checkout_configuration_id, variant_id: attempt.variant_id, payment_id: attempt.payment_id,
      amount: quote.amount, grossMinor: quote.grossMinor });
    const fingerprint = createHash('sha256').update(JSON.stringify([bound.store_id, bound.account_id, bound.quote_hash, quote.fingerprint])).digest('hex');
    if (attempts.has(bound.id) && attempts.get(bound.id) !== fingerprint) {
      fail('sandbox_cart_attempt_changed', 'The existing cart attempt and quote are immutable. Retry the same request; do not rotate its idempotency key.', 409);
    }
    // Record before any provider operation, including an error or timeout.
    attempts.set(bound.id, fingerprint);
    return bound;
  }
  async function request(method, path, body, idempotency, deadline = Date.now() + 14000) {
    if (!((method === 'POST' && path === '/checkout_configurations') || (method === 'GET' && /^\/payments\/pay_[A-Za-z0-9]+$/.test(path)))) throw new TypeError('Unexpected sandbox cart API operation.');
    if (!Number.isFinite(deadline) || deadline <= Date.now()) fail('sandbox_cart_provider_unavailable', 'The sandbox cart verification deadline has expired. No live fallback was used.', 503);
    const signal = AbortSignal.timeout(Math.max(1, Math.min(10000, Math.floor(deadline - Date.now()))));
    try {
      const res = await withAbort(fetcher(SANDBOX_WHOP_BASE + path, { method, redirect: 'error', signal, headers: {
        Authorization: `Bearer ${settings.apiKey}`, Accept: 'application/json', 'Api-Version-Date': SANDBOX_WHOP_VERSION,
        ...(body ? { 'Content-Type': 'application/json' } : {}), ...(idempotency ? { 'Idempotency-Key': idempotency } : {}),
      }, ...(body ? { body } : {}) }), signal);
      if (res.redirected || (res.status >= 300 && res.status < 400)) throw new Error('Sandbox redirect rejected.');
      const text = await responseText(res, signal);
      if (!res.ok) {
        const reason = safeProviderReason(text, settings);
        const hint = [401, 403].includes(res.status) ? ' Check sandbox authentication/permissions.' : '';
        fail('sandbox_cart_provider_rejected', `Whop rejected the sandbox cart request (HTTP ${res.status})${reason ? `: ${reason}` : '.'}${hint} The existing attempt is preserved; no live fallback was used.`, res.status === 429 || res.status >= 500 ? 503 : 502);
      }
      return JSON.parse(text);
    } catch (error) {
      if (error instanceof AppError) throw error;
      fail('sandbox_cart_provider_unavailable', 'Whop sandbox is unavailable. Retry the same cart request; no live fallback was used.', 503);
    }
  }
  async function create(attempt) {
    const bound = bind(attempt);
    // Only after canonical parsing, integer-cent bounds and immutability checks
    // is the exact quoted amount converted to the API's required JSON number.
    const initialPrice = Number(bound.amount);
    if (!exactDecimal(initialPrice, bound.grossMinor)) fail('sandbox_cart_quote_invalid', 'The quote cannot be represented as the exact native price.', 409);
    const body = JSON.stringify({
      account_id: bound.account_id, mode: 'payment',
      variant: { account_id: bound.account_id, title: 'Mulch sandbox cart',
        description: 'Fake cart payment only. No real goods, charge or fulfillment. Not a Mulch subscription.',
        billing_type: 'one_time', initial_price: initialPrice, currency: 'usd', visibility: 'hidden', release_method: 'buy_now',
        force_create_new_plan: true, stock: 1, unlimited_stock: false },
      payment_method_configuration: { enabled: ['card'], disabled: ['shop_pay'], include_platform_defaults: false },
      metadata: cartCheckoutMetadata(bound), redirect_url: `${SANDBOX_ORIGIN}/checkout/sandbox/${bound.id}`,
    });
    return validateCheckout(await request('POST', '/checkout_configurations', body, `mulch-sandbox-cart:${bound.id}:v1`), bound);
  }
  async function payment(attempt, deadline) {
    const bound = bind(attempt, true);
    return verifyPayment(await request('GET', `/payments/${bound.payment_id}`, null, null, deadline), bound);
  }
  return Object.freeze({ create, payment });
}
