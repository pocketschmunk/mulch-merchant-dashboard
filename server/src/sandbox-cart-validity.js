// Server-owned DB proof only. Never pass a browser or payment-provider proof here.
export const SANDBOX_QUOTE_REVALIDATION_MS = 600000;
const KEYS = ['version', 'quoteId', 'quoteHash', 'accountId', 'originalExpiresAt', 'checkedAt', 'expiresAt'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH = /^[a-f0-9]{64}$/;
const plain = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
function dbTime(value) {
  if (!(value instanceof Date) && typeof value !== 'string') return NaN;
  return new Date(value).getTime();
}
function canonicalTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return NaN;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}
function quoteBound(cart, quote) {
  return cart != null && quote != null && cart.redacted_at == null && quote.redacted_at == null
    && UUID.test(cart.quote_id || '') && HASH.test(cart.quote_hash || '')
    && quote.id === cart.quote_id && quote.store_id === cart.store_id && quote.owner_id === cart.owner_id
    && quote.quote_hash === cart.quote_hash && Number.isFinite(dbTime(quote.expires_at));
}

/** Returns only a strictly valid interval from the current full DB cart + original quote row. */
export function validatedSandboxQuoteRevalidation(cart, quote, now = Date.now()) {
  if (!Number.isFinite(now) || !quoteBound(cart, quote) || cart.payment_flow !== 'merchant-v1'
    || !/^biz_[A-Za-z0-9]{1,100}$/.test(cart.account_id || '')
    || ['biz_ErfFBxmtTYn871', 'biz_9mMz04b8KEJcd7'].includes(cart.account_id)
    || !cart.cart_input_ciphertext || cart.cart_input_ciphertext === 'redacted'
    || !plain(cart.order_data) || cart.order_data.redacted === true) return null;
  const proof = cart.order_data.sandboxQuoteRevalidation;
  if (!plain(proof) || Object.keys(proof).length !== KEYS.length || KEYS.some(key => !Object.hasOwn(proof, key))
    || proof.version !== 1 || proof.quoteId !== cart.quote_id || proof.quoteHash !== cart.quote_hash
    || proof.accountId !== cart.account_id) return null;
  const original = canonicalTime(proof.originalExpiresAt), checked = canonicalTime(proof.checkedAt), expires = canonicalTime(proof.expiresAt);
  const started = dbTime(cart.pay_started_at), cap = dbTime(cart.buyer_expires_at);
  if (![original, checked, expires, started, cap].every(Number.isFinite)
    || original !== dbTime(quote.expires_at) || started > original || checked < original || checked > now
    || expires - checked !== SANDBOX_QUOTE_REVALIDATION_MS || expires > cap) return null;
  return { ...proof };
}

/** Original window OR the strict new interval. The expired gap is never covered retroactively. */
export function sandboxCartPaymentInValidity(cart, quote, paidAt, now = Date.now()) {
  if (!quoteBound(cart, quote) || !Number.isFinite(paidAt) || !Number.isFinite(now) || paidAt > now) return false;
  const started = dbTime(cart.pay_started_at), original = dbTime(quote.expires_at);
  if (!Number.isFinite(started) || paidAt < started) return false;
  if (paidAt <= original) return true; // Legacy and original-window behavior remain independent of any proof.
  const interval = validatedSandboxQuoteRevalidation(cart, quote, now);
  return interval !== null && paidAt >= Date.parse(interval.checkedAt) && paidAt <= Date.parse(interval.expiresAt);
}

export function effectiveSandboxQuoteExpiresAt(cart, quote, now = Date.now()) {
  const interval = validatedSandboxQuoteRevalidation(cart, quote, now);
  return interval ? interval.expiresAt : new Date(quote.expires_at).toISOString();
}
