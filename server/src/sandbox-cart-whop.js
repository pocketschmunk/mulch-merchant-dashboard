import { createHash } from 'node:crypto';
import { AppError, fail } from './security.js';
import { decimalMinor, feeFor, POLICY_VERSION } from '../../fee-service/src/policy.js';
import { SANDBOX_WHOP_BASE, SANDBOX_WHOP_VERSION, SANDBOX_ORIGIN, sandboxPurchaseUrl } from './sandbox-whop.js';

export const SANDBOX_CART_FLOW = 'mulch-sandbox-cart-v1';
export const SANDBOX_MERCHANT_CART_FLOW = 'mulch-sandbox-merchant-cart-v1';
const PLATFORM_ACCOUNT = 'biz_ErfFBxmtTYn871';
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
function merchantFee(attempt) {
  if (attempt.payment_flow !== 'merchant-v1') return null;
  const fee = attempt.fee;
  if (!fee || fee.checkout_id !== attempt.id || fee.store_id !== attempt.store_id
    || fee.account_id !== attempt.account_id || fee.parent_account_id !== PLATFORM_ACCOUNT
    || fee.quote_hash !== attempt.quote_hash || fee.policy_version !== POLICY_VERSION
    || !/^biz_[A-Za-z0-9]+$/.test(fee.account_id || '') || [PLATFORM_ACCOUNT, PRODUCTION_ACCOUNT].includes(fee.account_id)) {
    fail('sandbox_cart_fee_binding_invalid', 'The frozen merchant account and fee binding are required.', 409);
  }
  const calculated = feeFor({ lifetimeMinor: fee.lifetime_before_minor, grossMinor: fee.gross_minor, earnedBasisPoints: fee.basis_points });
  if (calculated.feeMinor !== fee.fee_minor || calculated.basisPoints !== fee.basis_points) {
    fail('sandbox_cart_fee_binding_invalid', 'The frozen tax-inclusive fee calculation is invalid.', 409);
  }
  return { ...fee };
}
export function cartCheckoutMetadata(attempt) {
  metadataBinding(attempt);
  const fee = merchantFee(attempt);
  // Deliberately never spread attempt/quote: buyer capabilities, addresses,
  // emails and cart contents must not be transmitted as metadata or return URLs.
  return {
    mulch_flow: fee ? SANDBOX_MERCHANT_CART_FLOW : SANDBOX_CART_FLOW, mulch_environment: 'sandbox',
    mulch_checkout_id: attempt.id, mulch_store_id: attempt.store_id,
    mulch_quote_hash: attempt.quote_hash,
    ...(fee ? { mulch_platform_id: fee.parent_account_id, mulch_fee_policy: fee.policy_version,
      mulch_fee_minor: fee.fee_minor, mulch_fee_basis_points: String(fee.basis_points),
      mulch_gross_minor: fee.gross_minor } : {}),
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
  // Current API returns a VariantSummary, which omits the create-only fee input.
  // Reject any conflicting supplied value; omission is never collection proof.
  // Actual native payment-fees settlement remains mandatory before a TEST order.
  if (bound.fee && Object.hasOwn(variant, 'application_fee_amount')
    && !exactDecimal(variant.application_fee_amount, BigInt(bound.fee.fee_minor))) invalidCheckout('application fee mismatch');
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
  const settings = Object.freeze({ configured: config?.configured, accountId: config?.accountId, apiKey: config?.apiKey,
    webhookSecret: config?.webhookSecret, merchantFeesEnabled: config?.merchantFeesEnabled === true });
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
    const fee = merchantFee(attempt);
    if (fee ? (!settings.merchantFeesEnabled || settings.accountId !== PLATFORM_ACCOUNT) : attempt.account_id !== settings.accountId) {
      fail('sandbox_cart_attempt_invalid', 'The cart must use its configured sandbox platform or verified merchant fee binding.', 409);
    }
    for (const [field, pattern] of [['checkout_configuration_id', /^ch_[A-Za-z0-9]+$/], ['variant_id', /^plan_[A-Za-z0-9]+$/], ['payment_id', /^pay_[A-Za-z0-9]+$/]]) {
      if ((payment || attempt[field] != null) && (typeof attempt[field] !== 'string' || !pattern.test(attempt[field]))) {
        fail('sandbox_cart_attempt_invalid', 'The cart attempt has invalid native provider bindings.', 409);
      }
    }
    if (PRODUCTION_PLANS.has(attempt.variant_id)) fail('sandbox_cart_attempt_invalid', 'A production plan cannot be used for a sandbox cart.', 409);
    const quote = quoteSnapshot(attempt.quote);
    if (fee && (fee.gross_minor !== quote.grossMinor.toString() || decimalMinor(attempt.quote.tax).toString() !== fee.tax_minor)) {
      fail('sandbox_cart_fee_binding_invalid', 'The merchant fee must use the exact native gross and tax snapshot.', 409);
    }
    const bound = Object.freeze({ id: attempt.id, store_id: attempt.store_id, quote_hash: attempt.quote_hash,
      account_id: fee ? fee.account_id : settings.accountId, payment_flow: fee ? 'merchant-v1' : 'parent-v1', fee,
      checkout_configuration_id: attempt.checkout_configuration_id, variant_id: attempt.variant_id, payment_id: attempt.payment_id,
      amount: quote.amount, grossMinor: quote.grossMinor });
    const fingerprint = createHash('sha256').update(JSON.stringify([bound.store_id, bound.account_id, bound.quote_hash, quote.fingerprint,
      fee ? [fee.fee_minor, fee.basis_points, fee.lifetime_before_minor, fee.policy_version] : null])).digest('hex');
    if (attempts.has(bound.id) && attempts.get(bound.id) !== fingerprint) {
      fail('sandbox_cart_attempt_changed', 'The existing cart attempt and quote are immutable. Retry the same request; do not rotate its idempotency key.', 409);
    }
    // Record before any provider operation, including an error or timeout.
    attempts.set(bound.id, fingerprint);
    return bound;
  }
  async function request(method, path, body, idempotency, deadline = Date.now() + 14000) {
    if (!((method === 'POST' && path === '/checkout_configurations')
      || (method === 'GET' && /^\/payments\/pay_[A-Za-z0-9]+$/.test(path))
      || (settings.merchantFeesEnabled && method === 'GET' && /^\/payments\/pay_[A-Za-z0-9]+\/fees$/.test(path))
      || (settings.merchantFeesEnabled && method === 'GET' && /^\/checkout_configurations\?account_id=biz_[A-Za-z0-9]+&created_after=[A-Za-z0-9%.+-]+&first=100$/.test(path)))) throw new TypeError('Unexpected sandbox cart API operation.');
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
        force_create_new_plan: true, stock: 1, unlimited_stock: false,
        ...(bound.fee ? { application_fee_amount: Number(bound.fee.fee_minor) / 100 } : {}) },
      payment_method_configuration: { enabled: ['card'], disabled: ['shop_pay'], include_platform_defaults: false },
      metadata: cartCheckoutMetadata(bound), redirect_url: `${SANDBOX_ORIGIN}/checkout/sandbox/${bound.id}`,
    });
    const prefix = bound.fee ? 'mulch-sandbox-merchant-cart' : 'mulch-sandbox-cart';
    return validateCheckout(await request('POST', '/checkout_configurations', body, `${prefix}:${bound.id}:v1`), bound);
  }
  async function recover(attempt, deadline = Date.now() + 14000) {
    const bound = bind(attempt);
    const started = new Date(attempt.pay_started_at).getTime();
    if (!bound.fee || attempt.pay_started_at == null || !Number.isFinite(started) || started > Date.now()
      || typeof attempt.pay_request_id !== 'string' || !UUID.test(attempt.pay_request_id)) {
      fail('sandbox_cart_checkout_recovery_unverified', 'Only an already-started immutable merchant-child checkout can be recovered.', 409);
    }
    // One bounded complete page, with a small clock-skew margin. Any truncation
    // stops recovery; it never authorizes a POST fallback or manufactured uniqueness.
    const params = new URLSearchParams({ account_id: bound.account_id,
      created_after: new Date(started - 60000).toISOString(), first: '100' });
    const page = await request('GET', `/checkout_configurations?${params}`, null, null, deadline);
    if (!page || !Array.isArray(page.data) || page.data.length > 100 || page.page_info?.has_next_page !== false) {
      fail('sandbox_cart_checkout_recovery_unverified', 'The bounded child checkout listing was not complete. No checkout was replaced or created.', 502);
    }
    const ids = new Set(), matches = [];
    for (const row of page.data) {
      if (!row || row.account_id !== bound.account_id || !/^ch_[A-Za-z0-9]+$/.test(row.id || '') || ids.has(row.id)
        || !row.metadata || typeof row.metadata !== 'object' || Array.isArray(row.metadata)
        || Object.getPrototypeOf(row.metadata) !== Object.prototype) {
        fail('sandbox_cart_checkout_recovery_unverified', 'The child checkout listing contained unverifiable bindings. No POST was sent.', 502);
      }
      ids.add(row.id);
      if (row.metadata.mulch_checkout_id === bound.id && !matchingCartMetadata(row.metadata, bound)) {
        fail('sandbox_cart_checkout_recovery_unverified', 'An existing checkout conflicts with this frozen cart metadata. No POST was sent.', 409);
      }
      if (matchingCartMetadata(row.metadata, bound)) matches.push(row);
    }
    if (matches.length > 1) fail('sandbox_cart_checkout_recovery_unverified', 'Multiple native checkouts match this cart. No checkout was selected or created.', 409);
    if (!matches.length) return null;
    // Count full metadata matches BEFORE offer validation: a bad matching row
    // cannot be discarded to manufacture a single valid candidate.
    return validateCheckout(matches[0], bound);
  }
  async function payment(attempt, deadline) {
    const bound = bind(attempt, true);
    const proof = verifyPayment(await request('GET', `/payments/${bound.payment_id}`, null, null, deadline), bound);
    if (!bound.fee) return proof;
    const fees = await request('GET', `/payments/${bound.payment_id}/fees`, null, null, deadline);
    if (!Array.isArray(fees?.data) || fees.data.length > 100 || fees.page_info?.has_next_page !== false) invalidPayment('incomplete application fee evidence');
    const feeIds = new Set();
    for (const line of fees.data) {
      if (!line || typeof line !== 'object' || Array.isArray(line) || typeof line.origin !== 'string'
        || (Object.hasOwn(line,'id') && (typeof line.id !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{1,127}$/.test(line.id) || feeIds.has(line.id)))) invalidPayment('malformed or duplicate fee evidence');
      // PaymentFee's documented shape has no mandatory ID. If the provider
      // supplies one, it cannot be duplicated; never invent one for native rows.
      if (Object.hasOwn(line,'id')) feeIds.add(line.id);
    }
    const lines = fees.data.filter(line => line?.origin === 'application_fee');
    if (!lines.length || lines.some(line => line.collected_at == null)) return { ...proof, applicationFee: null };
    let amountMinor = 0n; let collectedAt = 0;
    for (const line of lines) {
      const iso = line.collected_at;
      if (typeof iso !== 'string' || !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(iso)) invalidPayment('application fee timestamp');
      const timestamp = Date.parse(iso), calendar = new Date(`${iso.slice(0,10)}T00:00:00Z`);
      if (!Number.isFinite(timestamp) || !Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0,10) !== iso.slice(0,10)
        || timestamp > Date.now()) invalidPayment('application fee timestamp');
      try { if (line.settlement_amount?.currency !== 'usd' || line.settlement_amount.decimals !== 2) throw new Error();
        amountMinor += decimalMinor(line.settlement_amount.amount); } catch { invalidPayment('application fee settlement money'); }
      collectedAt = Math.max(collectedAt, timestamp);
    }
    return { ...proof, applicationFee: { amountMinor: amountMinor.toString(), collectedAt: new Date(collectedAt).toISOString() } };
  }
  return Object.freeze({ create, payment, recover });
}
