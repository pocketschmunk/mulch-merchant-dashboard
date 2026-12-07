import { createHash, createHmac, randomUUID, randomBytes, timingSafeEqual, createCipheriv, createDecipheriv } from 'node:crypto';
import { fail, uuid } from './security.js';
import { sandboxCustomerEnabled, sandboxWhopConfiguration, sandboxPurchaseUrl } from './sandbox-whop.js';
import { shopifyConfiguration } from './shopify-security.js';
import { createSandboxCartShopify, SANDBOX_CART_TEST_DESTINATION } from './sandbox-cart-shopify.js';
import { createSandboxCartWhop, matchingCartMetadata } from './sandbox-cart-whop.js';
import { createSandboxCartFees } from './sandbox-cart-fees.js';
import { reconcileSandboxCartFee } from './sandbox-cart-fee-engine.js';
import { createSandboxCartCompletion } from './sandbox-cart-completion.js';
import { POLICY_VERSION } from './fees.js';
import { requireSandboxMerchantCardEvidence } from './sandbox-merchant-onboarding.js';
import { SANDBOX_QUOTE_REVALIDATION_MS, validatedSandboxQuoteRevalidation, sandboxCartPaymentInValidity, effectiveSandboxQuoteExpiresAt } from './sandbox-cart-validity.js';

const OWNER = 'main@mulchcheckout.com';
const SHOP = 'mulch-integration-test.myshopify.com';
const SHOP_ID = 'gid://shopify/Shop/84411351291';
const LIMIT = 65536;
const HASH = /^[a-f0-9]{64}$/;
const CAPABILITY = /^[A-Za-z0-9_-]{43}$/;
const MONEY = /^(0|[1-9][0-9]{0,12})\.[0-9]{2}$/;
const messages = Object.freeze({
  draft: 'Fake cart sandbox only. A fresh native quote and signed current sandbox payment are required before any TEST order.',
  waiting: 'Waiting for a signed Whop sandbox payment notification. A browser return is not payment proof.',
  uncertain: 'The native TEST order outcome is uncertain. Reconciliation is read-only; never start a replacement purchase.',
  blocked: 'Current paid access, native payment, or the frozen quote could not be verified. No order success is implied.',
  creating: 'The existing sandbox payment checkout is being verified. Retry this same attempt; do not create a replacement.',
  unconfigured: 'The isolated sandbox cart requires the existing Shopify encryption key and separate sandbox payment configuration. Live payments remain disabled.',
});
const digest = value => createHash('sha256').update(value).digest('hex');
const plain = value => value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function fields(value, allowed, required = allowed) {
  if (!plain(value) || Object.keys(value).some(key => !allowed.includes(key)) || required.some(key => !Object.hasOwn(value, key))) {
    fail('sandbox_cart_input_invalid', 'Only the documented bounded sandbox cart fields are accepted.');
  }
}
function text(value, max = 255) {
  if (typeof value !== 'string' || value.length < 1 || value.length > max || value.trim() !== value || /[\p{Cc}\p{Cf}<>]/u.test(value)) {
    fail('sandbox_cart_input_invalid', 'A bounded plain sandbox cart field is required.');
  }
  return value;
}
function gid(value, type) {
  if (typeof value !== 'string' || !new RegExp(`^gid://shopify/${type}/[1-9][0-9]{0,31}$`).test(value)) fail('sandbox_cart_input_invalid', 'A native Shopify resource identifier is required.');
  return value;
}
function minor(value) {
  if (typeof value !== 'string' || !MONEY.test(value)) fail('sandbox_cart_quote_invalid', 'Native money must be nonnegative canonical USD cents.', 409);
  return BigInt(value.replace('.', ''));
}
function json(value) {
  let serialized;
  try { serialized = JSON.stringify(value); } catch { /* Never expose an arbitrary provider or customer input. */ }
  if (typeof serialized !== 'string' || Buffer.byteLength(serialized) > LIMIT) fail('sandbox_cart_quote_invalid', 'The encrypted sandbox snapshot exceeds 64 KiB or is invalid.', 409);
  return serialized;
}
function codes(value) {
  if (!Array.isArray(value) || value.length > 5 || value.some(code => typeof code !== 'string' || !/^[A-Za-z0-9_-]{1,50}$/.test(code))
    || new Set(value.map(code => code.toUpperCase())).size !== value.length) fail('sandbox_cart_input_invalid', 'At most five unique bounded discount codes are allowed.');
  return value.map(code => code.toUpperCase()).sort();
}
function destination(value) {
  if (value === null) return null;
  fields(value, ['address1', 'city', 'provinceCode', 'countryCode', 'zip']);
  // Never accept an actual customer, merchant address, name, email or phone.
  const out = Object.fromEntries(Object.keys(SANDBOX_CART_TEST_DESTINATION).map(key => [key, value[key]]));
  if (!same(out, SANDBOX_CART_TEST_DESTINATION)) fail('sandbox_cart_destination_invalid', 'Only the explicitly fictional sandbox destination is allowed. Do not enter real customer details.');
  return out;
}
export function validateSandboxCart(value) {
  fields(value, ['lines', 'discountCodes', 'destination', 'shippingRateHandle']);
  if (!Array.isArray(value.lines) || value.lines.length < 1 || value.lines.length > 10) fail('sandbox_cart_input_invalid', 'A cart requires one to ten unique native variant lines.');
  const lines = value.lines.map(line => {
    fields(line, ['variantId', 'quantity']);
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1 || line.quantity > 20) fail('sandbox_cart_input_invalid', 'Each variant quantity must be an integer from one to twenty.');
    return { variantId: gid(line.variantId, 'ProductVariant'), quantity: line.quantity };
  }).sort((a, b) => a.variantId.localeCompare(b.variantId));
  if (new Set(lines.map(line => line.variantId)).size !== lines.length) fail('sandbox_cart_input_invalid', 'Duplicate native variants are not allowed.');
  return { lines, discountCodes: codes(value.discountCodes), destination: destination(value.destination),
    shippingRateHandle: value.shippingRateHandle === null ? null : text(value.shippingRateHandle, 1024) };
}
function taxes(value) {
  if (!Array.isArray(value) || value.length > 30) fail('sandbox_cart_quote_invalid', 'The native tax breakdown is invalid.', 409);
  return value.map(line => {
    if (!plain(line) || typeof line.rate !== 'string' || !/^(?:0|1)(?:\.[0-9]{1,12})?$/.test(line.rate)
      || Number(line.rate) > 1 || ![null, true, false].includes(line.channelLiable)) fail('sandbox_cart_quote_invalid', 'The native tax breakdown is invalid.', 409);
    minor(line.price);
    return { title: text(line.title), rate: line.rate, price: line.price, channelLiable: line.channelLiable };
  });
}
function validateQuote(value, cart) {
  const q = JSON.parse(json(value)); // Snapshot before any await; preserve the entire native private mapping.
  if (!plain(q) || q.version !== 1 || q.currencyCode !== 'USD' || typeof q.ready !== 'boolean' || typeof q.taxesIncluded !== 'boolean'
    || !Array.isArray(q.lines) || q.lines.length !== cart.lines.length) fail('sandbox_cart_quote_invalid', 'A native USD cart calculation is required.', 409);
  for (const key of ['subtotal', 'shipping', 'tax', 'total', 'totalDiscounts']) minor(q[key]);
  const lines = q.lines.map(line => {
    if (!plain(line) || typeof line.requiresShipping !== 'boolean' || typeof line.taxable !== 'boolean') fail('sandbox_cart_quote_invalid', 'The native quote lines are invalid.', 409);
    gid(line.variantId, 'ProductVariant'); gid(line.productId, 'Product'); text(line.title);
    const expected = cart.lines.find(input => input.variantId === line.variantId);
    if (!expected || line.quantity !== expected.quantity || minor(line.originalUnitPrice) <= 0n
      || minor(line.discountedTotal) > minor(line.originalUnitPrice) * BigInt(line.quantity)) fail('sandbox_cart_quote_invalid', 'The native quote must match the requested variants and quantities.', 409);
    taxes(line.taxLines);
    return { variantId: line.variantId, quantity: line.quantity };
  }).sort((a, b) => a.variantId.localeCompare(b.variantId));
  if (!same(lines, cart.lines) || !same(codes(q.discountCodes), cart.discountCodes) || !same(destination(q.destination), cart.destination)) fail('sandbox_cart_quote_invalid', 'The native quote binding changed.', 409);
  taxes(q.taxLines);
  if (!Array.isArray(q.shippingOptions) || q.shippingOptions.length > 50) fail('sandbox_cart_quote_invalid', 'The native shipping options are invalid.', 409);
  for (const option of q.shippingOptions) { text(option?.handle, 1024); text(option?.title); minor(option?.price); }
  if (new Set(q.shippingOptions.map(option => option.handle)).size !== q.shippingOptions.length) fail('sandbox_cart_quote_invalid', 'The native shipping options are ambiguous.', 409);
  const shipping = q.shippingLine ?? null;
  if (shipping !== null) {
    if (!plain(shipping) || shipping.handle !== cart.shippingRateHandle || q.destination === null) fail('sandbox_cart_quote_invalid', 'The selected native shipping rate changed.', 409);
    text(shipping.handle, 1024); text(shipping.title); minor(shipping.originalPrice); minor(shipping.discountedPrice); taxes(shipping.taxLines);
    if (!q.shippingOptions.some(option => option.handle === shipping.handle && option.title === shipping.title && option.price === shipping.originalPrice)) fail('sandbox_cart_quote_invalid', 'The selected rate is not a native shipping option.', 409);
  }
  if (q.ready && q.lines.some(line => line.requiresShipping) && (shipping === null || q.destination === null)) fail('sandbox_cart_quote_invalid', 'Shipping must be natively calculated before payment.', 409);
  const sum = q.lines.reduce((total, line) => total + minor(line.discountedTotal), 0n);
  if (sum !== minor(q.subtotal) || minor(q.total) !== sum + minor(q.shipping) + (q.taxesIncluded ? 0n : minor(q.tax))
    || (q.ready && (minor(q.total) < 50n || minor(q.total) > 50000n))) fail('sandbox_cart_quote_invalid', 'The native total or sandbox amount bounds are invalid.', 409);
  return q;
}
function safeQuote(q, record) {
  return { id: record.id, expiresAt: new Date(record.expires_at).toISOString(), version: 1, currencyCode: 'USD', ready: q.ready,
    taxesIncluded: q.taxesIncluded, subtotal: q.subtotal, shipping: q.shipping, tax: q.tax, total: q.total, totalDiscounts: q.totalDiscounts,
    lines: q.lines.map(line => ({ variantId: line.variantId, productId: line.productId, title: line.title, quantity: line.quantity,
      originalUnitPrice: line.originalUnitPrice, discountedTotal: line.discountedTotal, requiresShipping: line.requiresShipping, taxable: line.taxable, taxLines: taxes(line.taxLines) })),
    shippingOptions: q.shippingOptions.map(option => ({ handle: option.handle, title: option.title, price: option.price })),
    ...(q.shippingLine ? { shippingLine: { handle: q.shippingLine.handle, title: q.shippingLine.title,
      originalPrice: q.shippingLine.originalPrice, discountedPrice: q.shippingLine.discountedPrice, taxLines: taxes(q.shippingLine.taxLines) } } : {}),
    taxLines: taxes(q.taxLines), discountCodes: [...q.discountCodes], destination: destination(q.destination) };
}
function orderProof(result, quote) {
  if (!plain(result) || result.test !== true || result.currencyCode !== 'USD' || result.total !== quote.total) fail('sandbox_cart_order_unverified', 'A normalized native TEST order proof is required.', 409);
  gid(result.id, 'Order');
  // Persist a whitelist, never native customer/address data or arbitrary provider payloads.
  return { id: result.id, name: typeof result.name === 'string' ? text(result.name) : `Sandbox order ${result.id.split('/').at(-1)}`,
    test: true, shop: SHOP, shopId: SHOP_ID, currencyCode: 'USD', total: quote.total, subtotal: quote.subtotal, shipping: quote.shipping, tax: quote.tax,
    ...(typeof result.reference === 'string' ? { reference: text(result.reference) } : {}),
    displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED', source: 'shopify-sandbox-cart-test' };
}

/**
 * Service signatures: process(id), receiveVerified(event), resumePending().
 * receiveVerified is INTERNAL ONLY: the parent must run its raw-body signature,
 * timestamp, account and allowed-flow verifier first. No client payment claims.
 * Native quote JSON remains exact; quote id/expiry are outside that snapshot.
 * Public start's exact shop Origin/CORS gate is the parent's responsibility.
 */
export function createSandboxCartCheckout({ pool, env = {}, models, shopify, entitlements, merchantOnboarding, adapter: suppliedAdapter, whop: suppliedWhop } = {}) {
  const enabled = sandboxCustomerEnabled(env);
  const paymentConfig = sandboxWhopConfiguration(env);
  const shopifyConfig = shopifyConfiguration(env);
  const configured = enabled && paymentConfig.configured === true && shopifyConfig.configured === true && Buffer.isBuffer(shopifyConfig.key) && shopifyConfig.key.length === 32;
  const merchantFlowRequested = env.MULCH_SANDBOX_MERCHANT_CART_ENABLED === 'yes';
  const merchantFlowEnabled = configured && merchantOnboarding?.configured === true
    && merchantFlowRequested
    && /^ws_[A-Za-z0-9_-]{16,256}$/.test(env.MULCH_SANDBOX_MERCHANT_WEBHOOK_SECRET || '')
    && env.MULCH_SANDBOX_MERCHANT_WEBHOOK_SECRET !== paymentConfig.webhookSecret;
  const fees = createSandboxCartFees({ pool, models });
  const key = configured ? shopifyConfig.key : null; // Existing key only, in RAM; no new credential or token encryption limit reuse.
  const adapter = suppliedAdapter || createSandboxCartShopify();
  const whop = suppliedWhop || createSandboxCartWhop({ ...paymentConfig, merchantFeesEnabled: merchantFlowEnabled });
  const inFlight = new Set();
  const sharedBridgeRequested = env.MULCH_SANDBOX_SHARED_BRIDGE_ENABLED === 'yes';
  const sharedBridgeEnabled = sharedBridgeRequested && merchantFlowEnabled;
  const completion = createSandboxCartCompletion({ pool, enabled: sharedBridgeEnabled, processJob: async job => {
    // The durable ID-only job is not payment authority. Correlate its original
    // signed receipt again before the existing locked native payment processor.
    const bound = await pool.query(`SELECT 1 FROM mulch_sandbox_cart_checkouts c
      JOIN mulch_sandbox_cart_webhooks w ON w.checkout_id=c.id AND w.payment_id=c.payment_id
      WHERE c.id=$1 AND c.payment_id=$2 AND w.webhook_id=$3 AND c.redacted_at IS NULL`,
    [job.checkoutId, job.paymentId, job.eventId]);
    if (bound.rows.length !== 1) fail('sandbox_cart_completion_conflict', 'The original signed sandbox payment binding is unavailable.', 409);
    return process(job.checkoutId);
  } });
  function ready() {
    if (!configured || (sharedBridgeRequested && !sharedBridgeEnabled)) fail('sandbox_cart_unconfigured', messages.unconfigured, 503);
  }
  function seal(value, storeId, id, purpose) {
    const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(`mulch-sandbox-cart:v1:${SHOP}:${storeId}:${id}:${purpose}`));
    const bytes = Buffer.concat([cipher.update(json(value), 'utf8'), cipher.final()]);
    return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), bytes.toString('base64')].join('.');
  }
  function open(encoded, storeId, id, purpose) {
    try {
      if (typeof encoded !== 'string' || encoded.length > 90000) throw new Error();
      const parts = encoded.split('.'); if (parts.length !== 4 || parts[0] !== 'v1') throw new Error();
      const [iv, tag, bytes] = parts.slice(1).map(part => { const b = Buffer.from(part, 'base64'); if (b.toString('base64') !== part) throw new Error(); return b; });
      if (iv.length !== 12 || tag.length !== 16 || bytes.length > LIMIT) throw new Error();
      const decipher = createDecipheriv('aes-256-gcm', key, iv); decipher.setAuthTag(tag);
      decipher.setAAD(Buffer.from(`mulch-sandbox-cart:v1:${SHOP}:${storeId}:${id}:${purpose}`));
      return JSON.parse(Buffer.concat([decipher.update(bytes), decipher.final()]).toString('utf8'));
    } catch { fail('sandbox_cart_snapshot_invalid', 'The encrypted immutable sandbox snapshot could not be verified.', 409); }
  }
  function token(attempt) { return createHmac('sha256', key).update(`mulch-sandbox-cart:buyer:v1:${attempt.store_id}:${attempt.id}`).digest('base64url'); }
  async function paid(row, client = pool) {
    ready(); uuid(row?.id); uuid(row?.owner_id);
    const user = (await client.query('SELECT id,email,name FROM mulch_users WHERE id=$1', [row.owner_id])).rows[0];
    if (user?.email?.toLowerCase() !== OWNER) fail('sandbox_cart_owner_restricted', 'Only the exact approved sandbox owner is allowed.', 403);
    const access = await entitlements.access(user); // Real current 60-second entitlement lease, not a historical row or client assertion.
    if (access?.hasAccess !== true) fail('subscription_required', 'A current paid owner membership is required.', 402);
    const current = await models.storeRow(user.id, row.id, client);
    if (current.owner_id !== user.id || current.shop_domain !== SHOP || row.shop_domain !== SHOP) fail('sandbox_cart_store_restricted', 'Only the current paid-bound exact sandbox shop is allowed.', 403);
    const connection = (await client.query('SELECT status FROM mulch_shopify_connections WHERE store_id=$1', [current.id])).rows[0];
    if (connection?.status === 'redacted') fail('sandbox_cart_redacted', 'This store binding was redacted. Cart data cannot be restored.', 409);
    return current;
  }
  async function byAttempt(attempt, client = pool) {
    if (!attempt) fail('sandbox_cart_not_found', 'Sandbox cart session not found.', 404);
    const row = await paid({ id: attempt.store_id, owner_id: attempt.owner_id, shop_domain: SHOP }, client);
    if (attempt.payment_flow === 'merchant-v1') {
      if (!merchantFlowEnabled) fail('sandbox_cart_not_found', 'Sandbox merchant cart session is disabled.', 404);
      const binding = await merchantOnboarding.binding(row, client);
      if (binding?.account_id !== attempt.account_id) fail('sandbox_cart_not_found', 'Sandbox merchant cart account binding is invalid.', 404);
    } else if (attempt.account_id !== paymentConfig.accountId) fail('sandbox_cart_not_found', 'Sandbox cart session not found.', 404);
    return row;
  }
  async function locked(id, work) {
    ready(); const client = await pool.connect(); let acquired = false;
    try {
      acquired = (await client.query('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS acquired', [`mulch-sandbox-cart:${id}`])).rows[0]?.acquired === true;
      if (!acquired) fail('sandbox_cart_busy', 'This cart attempt is already being processed. Retry the same session.', 409);
      return await work(client);
    } finally {
      let discard = false;
      if (acquired) { try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [`mulch-sandbox-cart:${id}`]); } catch { discard = true; } }
      client.release(discard);
    }
  }
  async function attempt(id, client = pool) {
    uuid(id); const a = (await client.query('SELECT *,pay_started_at::text AS pay_started_at_exact FROM mulch_sandbox_cart_checkouts WHERE id=$1', [id])).rows[0];
    if (!a || a.redacted_at || (a.payment_flow === 'merchant-v1' ? !merchantFlowEnabled : a.account_id !== paymentConfig.accountId)) fail('sandbox_cart_not_found', 'Sandbox cart session not found.', 404);
    return a;
  }
  async function buyer(id, suppliedToken, client = pool) {
    ready(); uuid(id);
    if (typeof suppliedToken !== 'string' || !CAPABILITY.test(suppliedToken) || Buffer.from(suppliedToken, 'base64url').toString('base64url') !== suppliedToken) fail('sandbox_cart_capability_invalid', 'Sandbox buyer session is invalid or expired.', 401);
    const a = await attempt(id, client); const suppliedHash = digest(suppliedToken);
    if (!HASH.test(a.buyer_token_hash) || !timingSafeEqual(Buffer.from(suppliedHash, 'hex'), Buffer.from(a.buyer_token_hash, 'hex'))
      || new Date(a.buyer_expires_at).getTime() <= Date.now()) fail('sandbox_cart_capability_invalid', 'Sandbox buyer session is invalid or expired.', 401);
    await byAttempt(a, client);
    return a;
  }
  async function loadQuote(a, client = pool, fresh = false) {
    if (!a.quote_id) return null;
    const record = (await client.query('SELECT * FROM mulch_sandbox_cart_quotes WHERE id=$1 AND store_id=$2 AND owner_id=$3', [a.quote_id,a.store_id,a.owner_id])).rows[0];
    if (!record || record.redacted_at || record.quote_hash !== a.quote_hash) fail('sandbox_cart_snapshot_invalid', 'The immutable quote binding could not be verified.', 409);
    const q = open(record.quote_ciphertext, record.store_id, record.id, 'quote');
    if (digest(json(q)) !== record.quote_hash) fail('sandbox_cart_snapshot_invalid', 'The immutable quote hash could not be verified.', 409);
    if (fresh && new Date(record.expires_at).getTime() <= Date.now()) fail('sandbox_cart_quote_expired', 'The native quote expired. Calculate a fresh quote before paying.', 409);
    return { quote: q, record };
  }
  function revalidationEligible(a) {
    if (a.payment_flow !== 'merchant-v1' || a.state !== 'checkout_ready' || !a.pay_started_at || !a.pay_request_id
      || !a.quote_id || !a.quote_hash || !a.cart_input_ciphertext || a.cart_input_ciphertext === 'redacted'
      || !/^ch_[A-Za-z0-9]+$/.test(a.checkout_configuration_id || '') || !/^plan_[A-Za-z0-9]+$/.test(a.variant_id || '')
      || a.redacted_at || a.payment_id || a.payment_verified_at || a.order_write_started_at || a.order_id
      || (a.order_data !== null && (!plain(a.order_data) || a.order_data.id || a.order_data.redacted === true))) return false;
    try {
      const url = new URL(sandboxPurchaseUrl(a.purchase_url));
      return !url.search && !url.hash && [`/checkout/${a.checkout_configuration_id}`, `/checkout/${a.checkout_configuration_id}/`].includes(url.pathname);
    } catch { return false; }
  }
  async function viewOf(a, client = pool) {
    const loaded = await loadQuote(a, client);
    const eligible = loaded?.quote.ready === true && revalidationEligible(a);
    const effectiveExpiry = loaded ? effectiveSandboxQuoteExpiresAt(a, loaded.record) : null;
    const hasRevalidation = plain(a.order_data) && Object.hasOwn(a.order_data, 'sandboxQuoteRevalidation');
    const canRevalidateQuote = eligible && !hasRevalidation && Date.parse(effectiveExpiry) <= Date.now()
      && new Date(a.buyer_expires_at).getTime() - Date.now() >= SANDBOX_QUOTE_REVALIDATION_MS;
    const cart = (a.state === 'draft' || eligible) && a.cart_input_ciphertext ? validateSandboxCart(open(a.cart_input_ciphertext, a.store_id, a.id, 'cart')) : null;
    const paymentPreparationStarted = a.state !== 'draft' || a.pay_started_at != null || a.pay_request_id != null
      || a.checkout_configuration_id != null || a.purchase_url != null || a.payment_id != null
      || a.order_write_started_at != null || a.order_id != null;
    let message = a.safe_message;
    if (a.payment_flow === 'merchant-v1' && !paymentPreparationStarted) {
      // Existing callers already enforce paid ownership/capability. This is a read,
      // not policy acceptance, fee reservation, native verification or payment I/O.
      const current = await models.storeRow(a.owner_id, a.store_id, client);
      if (current.consent !== true) message = 'The merchant must accept the current Mulch fee policy under Dashboard → Settings → Payments → Mulch per-sale policy before payment preparation. Card verification alone does not provide fee-policy consent. [sandbox_cart_fee_consent_required]';
    }
    return { id: a.id, state: a.state, expiresAt: new Date(a.buyer_expires_at).toISOString(), quote: loaded ? { ...safeQuote(loaded.quote, loaded.record), expiresAt: effectiveExpiry } : null,
      paymentPreparationStarted,
      ...(a.inventory_behaviour === 'DECREMENT_OBEYING_POLICY' ? { sharedFeeEngine: true, inventoryBehaviour: a.inventory_behaviour } : {}),
      ...(canRevalidateQuote ? { canRevalidateQuote: true } : {}),
      ...(cart ? { cart } : {}), ...(a.purchase_url ? { purchaseUrl: a.purchase_url } : {}),
      ...(a.payment_id ? { paymentId: a.payment_id } : {}), ...(a.state === 'order_created' && a.order_id && a.order_data?.id === a.order_id ? { order: a.order_data } : {}),
      ...(message ? { message } : {}) };
  }
  async function status(row) {
    if (!configured) return { enabled, configured: false, quoteReady: false, requiredScope: 'write_draft_orders', attempts: [], message: messages.unconfigured };
    let current;
    try { current = await paid(row); }
    catch (error) { if (error?.code === 'sandbox_cart_redacted') return { enabled: false, configured, quoteReady: false, requiredScope: 'write_draft_orders', attempts: [], message: 'This store binding and its cart data were redacted. They cannot be restored.' }; throw error; }
    const native = await shopify.status(current);
    const scope = native?.scopes || [];
    const rows = (await pool.query('SELECT * FROM mulch_sandbox_cart_checkouts WHERE store_id=$1 AND owner_id=$2 AND redacted_at IS NULL ORDER BY created_at DESC LIMIT 20', [current.id,current.owner_id])).rows;
    return { enabled, configured, quoteReady: native?.connected === true && native.shopId === SHOP_ID && ['read_products','write_draft_orders','write_orders'].every(s => scope.includes(s)),
      requiredScope: 'write_draft_orders', merchantFeeConfigured: merchantFlowEnabled,
      ...(merchantFlowEnabled ? { sandboxFees: await fees.summary(current) } : {}),
      attempts: await Promise.all(rows.map(a => viewOf(a))) };
  }
  async function catalog(row) {
    ready(); const current = await paid(row);
    const result = await shopify.withSandboxCartAccess(current, context => adapter.catalog(context), { quote: false });
    // Adapter catalog is documented as {variants,truncated}; native currency is verified by its identity read.
    if (!plain(result) || !Array.isArray(result.variants) || result.variants.length > 50) fail('sandbox_cart_catalog_invalid', 'A bounded native sandbox catalog is required.', 409);
    return { currencyCode: 'USD', variants: result.variants.map(v => ({ variantId: gid(v.variantId, 'ProductVariant'), productId: gid(v.productId, 'Product'),
      title: text(v.title), variantTitle: text(v.variantTitle), price: (minor(v.price), v.price), currencyCode: 'USD', requiresShipping: v.requiresShipping, taxable: v.taxable })),
      truncated: result.truncated === true };
  }
  async function calculate(row, cart, client = pool) {
    const current = await paid(row, client);
    const raw = await shopify.withSandboxCartAccess(current, context => adapter.quote(context, cart), { quote: true });
    const q = validateQuote(raw, cart);
    await paid(current, client); // Do not persist a quote after its paid binding was lost during provider I/O.
    const id = randomUUID(); const expires = new Date(Date.now() + 600000).toISOString();
    const record = (await client.query('INSERT INTO mulch_sandbox_cart_quotes(id,store_id,owner_id,quote_ciphertext,quote_hash,expires_at) VALUES($1,$2,$3,$4,$5,$6) RETURNING *',
      [id,current.id,current.owner_id,seal(q,current.id,id,'quote'),digest(json(q)),expires])).rows[0];
    return { quote: q, record };
  }
  async function quote(row, cartInput) {
    ready(); const cart = validateSandboxCart(cartInput); const result = await calculate(row, cart);
    return safeQuote(result.quote, result.record);
  }
  async function newDraft(row, requestId, requestHash, quoteId, cart, client) {
    let a = (await client.query('SELECT * FROM mulch_sandbox_cart_checkouts WHERE store_id=$1 AND request_id=$2', [row.id,requestId])).rows[0];
    if (a) {
      if (a.request_hash !== requestHash || a.owner_id !== row.owner_id) fail('sandbox_cart_request_conflict', 'The same request identifier cannot be used for a changed initial cart or quote.', 409);
      await byAttempt(a, client);
      return a; // Existing retry does not consume quota, even after the initial quote expires.
    }
    if (merchantFlowRequested && !merchantFlowEnabled) fail('sandbox_merchant_cart_unconfigured',
      'Merchant-child sandbox checkout requires its separate onboarding and signed child webhook configuration. No root-account fallback is allowed.', 503);
    if (sharedBridgeRequested && (!sharedBridgeEnabled || !(await completion.ready()))) {
      fail('sandbox_cart_completion_unavailable', 'The isolated shared-bridge schema must be installed before a new TEST checkout.', 503);
    }
    const count = (await client.query("SELECT count(*)::int AS count FROM mulch_sandbox_cart_checkouts WHERE store_id=$1 AND created_at>clock_timestamp()-interval '1 hour'", [row.id])).rows[0].count;
    if (count >= 30) fail('sandbox_cart_rate_limit', 'At most thirty new sandbox buyer sessions per store per hour are allowed.', 429);
    let record = null;
    if (quoteId) {
      record = (await client.query('SELECT * FROM mulch_sandbox_cart_quotes WHERE id=$1 AND store_id=$2 AND owner_id=$3', [quoteId,row.id,row.owner_id])).rows[0];
      if (!record) fail('sandbox_cart_quote_not_found', 'An owned immutable native quote is required.', 404);
      await loadQuote({ quote_id: quoteId,quote_hash: record.quote_hash,store_id: row.id,owner_id: row.owner_id }, client, true);
    }
    const id = randomUUID(); const identity = { id,store_id: row.id };
    const binding = merchantFlowEnabled ? await merchantOnboarding.paymentTestBinding(row, client) : null;
    const values = [id,row.id,row.owner_id,requestId,requestHash,record?.id || null,record?.quote_hash || null,cart ? seal(cart,row.id,id,'cart') : null,
      digest(token(identity)),new Date(Date.now()+7200000).toISOString(),binding ? binding.account_id : paymentConfig.accountId,messages.draft];
    const query = binding && sharedBridgeEnabled
      ? "INSERT INTO mulch_sandbox_cart_checkouts(id,store_id,owner_id,request_id,request_hash,quote_id,quote_hash,cart_input_ciphertext,buyer_token_hash,buyer_expires_at,account_id,safe_message,payment_flow,inventory_behaviour) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'merchant-v1','DECREMENT_OBEYING_POLICY') RETURNING *"
      : binding
      ? "INSERT INTO mulch_sandbox_cart_checkouts(id,store_id,owner_id,request_id,request_hash,quote_id,quote_hash,cart_input_ciphertext,buyer_token_hash,buyer_expires_at,account_id,safe_message,payment_flow) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'merchant-v1') RETURNING *"
      : 'INSERT INTO mulch_sandbox_cart_checkouts(id,store_id,owner_id,request_id,request_hash,quote_id,quote_hash,cart_input_ciphertext,buyer_token_hash,buyer_expires_at,account_id,safe_message) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *';
    a = (await client.query(query, values)).rows[0];
    return a;
  }
  async function create(row, input) {
    ready(); fields(input, ['quoteId','requestId']); uuid(input.quoteId); uuid(input.requestId);
    const current = await paid(row);
    return locked(`new:${current.id}`, async client => {
      const fresh = await paid(current, client);
      const a = await newDraft(fresh,input.requestId,digest(json({ kind: 'quote',quoteId: input.quoteId })),input.quoteId,null,client);
      return { ...(await viewOf(a,client)), customerUrl: `/checkout/sandbox/${a.id}#token=${token(a)}` };
    });
  }
  async function start(input) {
    ready(); fields(input, ['storeId','requestId','lines']); uuid(input.storeId); uuid(input.requestId);
    const cart = validateSandboxCart({ lines: input.lines,discountCodes: [],destination: null,shippingRateHandle: null });
    const raw = (await pool.query('SELECT id,owner_id,shop_domain FROM mulch_app_stores WHERE id=$1', [input.storeId])).rows[0];
    if (!raw) fail('sandbox_cart_not_found', 'Sandbox shop not found.', 404);
    const row = await paid(raw);
    return locked(`new:${row.id}`, async client => {
      const fresh = await paid(row,client);
      const a = await newDraft(fresh,input.requestId,digest(json({ kind: 'raw',lines: cart.lines })),null,cart,client);
      // Intentionally no native quote, shipping-zero assumption or Whop checkout during start.
      return { ...(await viewOf(a,client)), customerUrl: `/checkout/sandbox/${a.id}#token=${token(a)}` };
    });
  }
  async function view(id, suppliedToken) { ready(); return viewOf(await buyer(id,suppliedToken)); }
  async function revalidateQuote(initial, cart, suppliedToken, client) {
    // Only the existing explicit buyerQuote POST enters here. No calculate(), fee reservation,
    // provider checkout POST, mount/startup renewal or new native configuration is permitted.
    const a = (await client.query(`SELECT c.*,c.pay_started_at::text AS pay_started_at_exact,
      to_jsonb(c) AS frozen_row FROM mulch_sandbox_cart_checkouts c WHERE c.id=$1`, [initial.id])).rows[0];
    const loaded = await loadQuote(a, client);
    if (plain(a.order_data) && Object.hasOwn(a.order_data, 'sandboxQuoteRevalidation')) {
      const existing = loaded && validatedSandboxQuoteRevalidation(a, loaded.record);
      if (existing && revalidationEligible(a) && Date.parse(existing.expiresAt) > Date.now()) {
        const originalCart = validateSandboxCart(open(a.cart_input_ciphertext, a.store_id, a.id, 'cart'));
        if (!same(cart, originalCart)) fail('sandbox_cart_quote_revalidation_blocked', 'The original frozen cart must remain exactly unchanged.', 409);
        return viewOf(a, client); // Write-once idempotence: no refresh/native GET or interval change.
      }
      fail('sandbox_cart_quote_revalidation_blocked', 'The one recorded server interval is expired or invalid. It cannot be overwritten; delayed native payments retain their recorded validity.', 409);
    }
    if (!loaded?.quote.ready || !revalidationEligible(a)
      || Date.parse(effectiveSandboxQuoteExpiresAt(a, loaded.record)) > Date.now()) {
      fail('sandbox_cart_quote_frozen', 'Only an expired, unpaid, already prepared merchant checkout can explicitly revalidate its unchanged quote.', 409);
    }
    const originalCart = validateSandboxCart(open(a.cart_input_ciphertext, a.store_id, a.id, 'cart'));
    if (!same(cart, originalCart)) fail('sandbox_cart_quote_revalidation_blocked', 'The original frozen cart must remain exactly unchanged.', 409);
    if (new Date(a.buyer_expires_at).getTime() - Date.now() < SANDBOX_QUOTE_REVALIDATION_MS) {
      fail('sandbox_cart_quote_revalidation_cap', 'The immutable buyer session cannot fit a complete new ten-minute interval.', 409);
    }
    function bindingExact(binding, current, evidence = true) {
      if (current.consent !== true) fail('sandbox_cart_fee_consent_required', 'Current Mulch fee policy consent is required for quote revalidation.', 409);
      if (!binding || binding.store_id !== a.store_id || binding.owner_id !== a.owner_id || binding.account_id !== a.account_id
        || binding.parent_account_id !== paymentConfig.accountId || binding.external_id !== `mulch-store:${a.store_id}`
        || binding.shop_domain !== SHOP || binding.shop_id !== SHOP_ID || binding.state !== 'bound') {
        fail('sandbox_cart_quote_revalidation_blocked', 'The current paid merchant child binding changed. No validity was extended.', 409);
      }
      if (evidence) requireSandboxMerchantCardEvidence(binding, current);
    }
    async function currentBinding() {
      const current = await byAttempt(a, client);
      if (current.consent !== true) fail('sandbox_cart_fee_consent_required', 'Current Mulch fee policy consent is required for quote revalidation.', 409);
      bindingExact(await merchantOnboarding.paymentTestBinding(current, client), current);
      return current;
    }
    async function frozenDependencies(lock = false) {
      const fee = await fees.get(a, client); // Read-only original reservation: never reserve/recalculate/release.
      if (!fee || fee.payment_id !== null || fee.counted_at !== null || fee.actual_fee_minor !== null || fee.collected_at !== null) {
        fail('sandbox_cart_quote_revalidation_blocked', 'An unchanged unsettled original fee reservation is required.', 409);
      }
      const snapshot = (await client.query(`SELECT to_jsonb(f) AS fee,to_jsonb(s) AS slot,to_jsonb(m) AS merchant,to_jsonb(q) AS quote
        FROM mulch_sandbox_cart_fees f JOIN mulch_sandbox_cart_fee_stores s ON s.store_id=f.store_id
        JOIN mulch_sandbox_merchant_accounts m ON m.store_id=f.store_id AND m.owner_id=f.owner_id
        JOIN mulch_sandbox_cart_quotes q ON q.id=f.quote_id AND q.store_id=f.store_id AND q.owner_id=f.owner_id
        WHERE f.checkout_id=$1${lock ? ' FOR SHARE OF f,s,m,q' : ''}`, [a.id])).rows[0];
      if (!snapshot || snapshot.slot.pending_checkout_id !== a.id || snapshot.slot.owner_id !== a.owner_id
        || snapshot.slot.account_id !== a.account_id || snapshot.slot.parent_account_id !== paymentConfig.accountId
        || snapshot.quote.redacted_at !== null || snapshot.quote.quote_hash !== a.quote_hash) {
        fail('sandbox_cart_quote_revalidation_blocked', 'The original fee slot, quote or merchant binding changed.', 409);
      }
      return snapshot;
    }
    const beforeRefresh = await byAttempt(a, client);
    bindingExact(await merchantOnboarding.binding(beforeRefresh, client), beforeRefresh, false);
    const reserved = await frozenDependencies();
    if (typeof merchantOnboarding.connection !== 'function') {
      fail('sandbox_cart_quote_revalidation_blocked', 'The existing merchant refresh-only evidence API is required. No validity was extended.', 503);
    }
    // Existing saved-account refresh: native account/profile GETs + status persistence only.
    // Never Connect, a new account/link, a provider checkout POST, settings or activation.
    await merchantOnboarding.connection(beforeRefresh, 'refresh');
    const current = await currentBinding();
    const frozen = await frozenDependencies();
    if (!['fee', 'slot', 'quote'].every(key => same(reserved[key], frozen[key]))) {
      fail('sandbox_cart_quote_revalidation_blocked', 'The original fee, slot or quote changed during refresh.', 409);
    }
    const raw = await shopify.withSandboxCartAccess(current, context => adapter.quote(context, originalCart), { quote: true });
    const freshQuote = validateQuote(raw, originalCart);
    if (freshQuote.ready !== true || digest(json(freshQuote)) !== a.quote_hash) {
      fail('sandbox_cart_quote_revalidation_blocked', 'The full native quote, including its private mapping, changed. No validity was extended.', 409);
    }
    await buyer(a.id, suppliedToken, client);
    await currentBinding(); // Fresh paid/consent + native child eligibility AFTER the successful full hash check.
    await client.query('BEGIN');
    try {
      await client.query("SET LOCAL lock_timeout='5s'");
      const finalCurrent = await models.storeRow(a.owner_id, a.store_id, client, true);
      await byAttempt(a, client);
      if (!(await client.query('SELECT id FROM mulch_app_consents WHERE store_id=$1 AND user_id=$2 AND policy_version=$3 FOR SHARE',
        [a.store_id, a.owner_id, POLICY_VERSION])).rows.length) fail('sandbox_cart_fee_consent_required', 'Current fee policy consent is required.', 409);
      const finalFrozen = await frozenDependencies(true);
      bindingExact(finalFrozen.merchant, finalCurrent);
      if (!same(frozen, finalFrozen)) fail('sandbox_cart_quote_revalidation_blocked', 'A frozen fee, slot, quote or child binding changed during the native check.', 409);
      const connection = (await client.query('SELECT status FROM mulch_shopify_connections WHERE store_id=$1 FOR SHARE', [a.store_id])).rows[0];
      if (connection?.status === 'redacted') fail('sandbox_cart_redacted', 'This store binding was redacted.', 409);
      // checkedAt is issued only now, after all successful native/hash/current-binding checks.
      const checked = Date.now();
      if (new Date(a.buyer_expires_at).getTime() - checked < SANDBOX_QUOTE_REVALIDATION_MS) {
        fail('sandbox_cart_quote_revalidation_cap', 'The immutable buyer session cannot fit a complete new ten-minute interval.', 409);
      }
      const proof = { version: 1, quoteId: a.quote_id, quoteHash: a.quote_hash, accountId: a.account_id,
        originalExpiresAt: new Date(loaded.record.expires_at).toISOString(), checkedAt: new Date(checked).toISOString(),
        expiresAt: new Date(checked + SANDBOX_QUOTE_REVALIDATION_MS).toISOString() };
      const data = { ...(a.order_data || {}), sandboxQuoteRevalidation: proof };
      if (!validatedSandboxQuoteRevalidation({ ...a, order_data: data }, loaded.record, checked)) {
        fail('sandbox_cart_quote_revalidation_blocked', 'The strict server-owned quote interval could not be validated.', 409);
      }
      const message = 'The exact same full native quote hash was checked again. The existing checkout has a new ten-minute quote interval; no payment or TEST order is proved.';
      const saved = (await client.query(`UPDATE mulch_sandbox_cart_checkouts c SET order_data=$2::jsonb,safe_message=$3,updated_at=clock_timestamp()
        WHERE c.id=$1 AND to_jsonb(c)=$4::jsonb AND c.state='checkout_ready' AND c.payment_flow='merchant-v1'
        AND (c.order_data IS NULL OR NOT(c.order_data ? 'sandboxQuoteRevalidation'))
        AND c.pay_started_at=$5::timestamptz AND c.redacted_at IS NULL AND c.payment_id IS NULL AND c.payment_verified_at IS NULL
        AND c.order_write_started_at IS NULL AND c.order_id IS NULL AND c.buyer_expires_at>=$6::timestamptz
        AND $7::timestamptz<=clock_timestamp() AND EXISTS(SELECT 1 FROM mulch_entitlements e JOIN mulch_app_consents consent
          ON consent.store_id=e.store_id AND consent.user_id=e.user_id AND consent.policy_version=$8
          WHERE e.store_id=c.store_id AND e.user_id=c.owner_id AND e.active=true AND e.status='active'
          AND e.verification_expires_at>clock_timestamp() AND e.paid_until>clock_timestamp()) RETURNING c.*`,
      [a.id,json(data),message,json(a.frozen_row),a.pay_started_at_exact,proof.expiresAt,proof.checkedAt,POLICY_VERSION])).rows[0];
      if (!saved) fail('sandbox_cart_quote_revalidation_blocked', 'The frozen checkout, capability or paid lease changed before the server interval could be saved.', 409);
      await client.query('COMMIT');
      return viewOf(saved, client);
    } catch (error) { await client.query('ROLLBACK'); throw error; }
  }
  async function buyerQuote(id, input) {
    ready(); fields(input, ['token','cart']); const cart = validateSandboxCart(input.cart);
    await buyer(id,input.token);
    return locked(id, async client => {
      const a = await buyer(id,input.token,client);
      if (a.state === 'checkout_ready' && a.payment_flow === 'merchant-v1') return revalidateQuote(a, cart, input.token, client);
      if (a.state !== 'draft' || a.pay_started_at || a.payment_id) fail('sandbox_cart_quote_frozen', 'This payment attempt is frozen. Do not replace or refresh its quote.', 409);
      const row = await byAttempt(a,client); const result = await calculate(row,cart,client);
      const saved = (await client.query("UPDATE mulch_sandbox_cart_checkouts SET quote_id=$2,quote_hash=$3,cart_input_ciphertext=$4,updated_at=clock_timestamp() WHERE id=$1 AND state='draft' AND pay_started_at IS NULL RETURNING *",
        [id,result.record.id,result.record.quote_hash,seal(cart,a.store_id,a.id,'cart')])).rows[0];
      if (!saved) fail('sandbox_cart_quote_frozen', 'This payment attempt changed and is frozen.', 409);
      return viewOf(saved,client);
    });
  }
  async function recoverPrepared(a, client) {
    if (a.payment_flow !== 'merchant-v1' || a.state !== 'creating' || !a.pay_started_at || !a.pay_request_id
      || a.checkout_configuration_id || a.variant_id || a.purchase_url || a.payment_id || a.order_write_started_at || a.order_id) {
      fail('sandbox_cart_provider_unavailable', 'This attempt is not an unlinked started merchant checkout. No POST was sent.', 409);
    }
    await byAttempt(a, client);
    const loaded = await loadQuote(a, client); // Historical recovery never extends quote validity.
    const fee = await fees.get(a, client); // Never reserve or recalculate an existing fee.
    if (!loaded?.quote?.ready || !fee || typeof whop.recover !== 'function') fail('sandbox_cart_provider_unavailable', 'The frozen quote, fee or read-only recovery adapter is unavailable.', 503);
    const result = await whop.recover({ ...a, quote: loaded.quote, fee }, Date.now() + 14000);
    if (result === null) return viewOf(a, client); // No match is not permission to resend creation.
    if (!plain(result) || !/^ch_[A-Za-z0-9]+$/.test(result.id || '') || !/^plan_[A-Za-z0-9]+$/.test(result.variantId || '')) fail('sandbox_cart_provider_unavailable', 'The existing native checkout could not be verified.', 502);
    const url = new URL(sandboxPurchaseUrl(result.purchaseUrl));
    if (url.search || ![`/checkout/${result.id}`, `/checkout/${result.id}/`].includes(url.pathname)) fail('sandbox_cart_provider_unavailable', 'The existing checkout URL could not be verified.', 502);
    await byAttempt(a, client); // Current paid owner/binding immediately before linking.
    const saved = (await client.query(`UPDATE mulch_sandbox_cart_checkouts SET state='checkout_ready',checkout_configuration_id=$2,
      variant_id=$3,purchase_url=$4,safe_message=$5,updated_at=clock_timestamp() WHERE id=$1 AND state='creating'
      AND redacted_at IS NULL AND checkout_configuration_id IS NULL AND variant_id IS NULL AND purchase_url IS NULL
      AND payment_id IS NULL AND order_write_started_at IS NULL AND order_id IS NULL AND quote_id=$6 AND quote_hash=$7
      AND account_id=$8 AND pay_request_id=$9 AND pay_started_at=$10::timestamptz RETURNING *`,
    [a.id,result.id,result.variantId,url.href,messages.waiting,a.quote_id,a.quote_hash,a.account_id,a.pay_request_id,a.pay_started_at_exact])).rows[0];
    if (!saved) fail('sandbox_cart_provider_unavailable', 'The frozen checkout changed before read-only recovery completed.', 409);
    return viewOf(saved, client); // Link only; never payment/fee/order proof or processing.
  }
  async function pay(id, input) {
    ready(); fields(input, ['token','requestId']); uuid(input.requestId); await buyer(id,input.token);
    return locked(id, async client => {
      let a = await buyer(id,input.token,client);
      if (a.purchase_url || a.payment_id || a.order_write_started_at) return viewOf(a,client);
      if (a.state !== 'draft' && a.state !== 'creating') fail('sandbox_cart_pay_blocked', 'This attempt cannot start a new payment checkout.', 409);
      if (a.payment_flow === 'merchant-v1' && a.pay_started_at) return recoverPrepared(a, client);
      const loaded = await loadQuote(a,client,!a.pay_started_at);
      if (!loaded || loaded.quote.ready !== true || minor(loaded.quote.total) < 50n || minor(loaded.quote.total) > 50000n) fail('sandbox_cart_quote_not_ready', 'A fresh ready native USD quote is required before payment.', 409);
      let fee = null;
      if (a.payment_flow === 'merchant-v1') {
        const row = await byAttempt(a, client);
        const binding = await merchantOnboarding.paymentTestBinding(row, client);
        fee = await fees.reserve(a, loaded.quote, binding, { requestId: input.requestId });
        a = await attempt(id, client); // Fee and initial payment marker were committed together.
      }
      if (!a.pay_started_at) {
        await byAttempt(a,client);
        a = (await client.query("UPDATE mulch_sandbox_cart_checkouts a SET state='creating',pay_request_id=$2,pay_started_at=clock_timestamp(),safe_message=$3,updated_at=clock_timestamp() WHERE a.id=$1 AND a.state='draft' AND a.pay_started_at IS NULL AND a.redacted_at IS NULL AND EXISTS(SELECT 1 FROM mulch_sandbox_cart_quotes q WHERE q.id=a.quote_id AND q.quote_hash=a.quote_hash AND q.redacted_at IS NULL AND q.expires_at>clock_timestamp()) RETURNING a.*", [id,input.requestId,messages.creating])).rows[0];
        if (!a) fail('sandbox_cart_quote_expired', 'The quote expired or was revoked before payment reservation. No checkout was created.', 409);
      }
      try {
        // Never replace the quote/key/body after creating began, including an expired quote or lost response.
        const result = await whop.create({ ...a,quote: loaded.quote, ...(fee ? { fee } : {}) });
        if (!plain(result) || !/^ch_[A-Za-z0-9]+$/.test(result.id || '') || !/^plan_[A-Za-z0-9]+$/.test(result.variantId || '')) throw new Error('Unverified checkout');
        const url = new URL(sandboxPurchaseUrl(result.purchaseUrl));
        if (url.search || ![`/checkout/${result.id}`,`/checkout/${result.id}/`].includes(url.pathname)) throw new Error('Unverified checkout URL');
        const saved = (await client.query("UPDATE mulch_sandbox_cart_checkouts SET state='checkout_ready',checkout_configuration_id=$2,variant_id=$3,purchase_url=$4,safe_message=$5,updated_at=clock_timestamp() WHERE id=$1 RETURNING *", [id,result.id,result.variantId,url.href,messages.waiting])).rows[0];
        return viewOf(saved,client);
      } catch {
        await client.query('UPDATE mulch_sandbox_cart_checkouts SET safe_message=$2,updated_at=clock_timestamp() WHERE id=$1', [id,messages.creating]);
        fail('sandbox_cart_provider_unavailable', messages.creating, 503);
      }
    });
  }
  async function receiveVerified(event) {
    ready();
    if (!plain(event) || !/^[A-Za-z0-9_-]{1,128}$/.test(event.id || '') || !HASH.test(event.hash || '') || !/^pay_[A-Za-z0-9]+$/.test(event.paymentId || '')) fail('sandbox_cart_webhook_invalid', 'A verified signed sandbox payment envelope is required.', 401);
    uuid(event.checkoutId);
    if (sharedBridgeEnabled && !(await completion.ready())) fail('sandbox_cart_completion_unavailable', 'Durable sandbox completion is not ready.', 503);
    const received = await locked(event.checkoutId, async client => {
      const a = await attempt(event.checkoutId,client);
      const fee = a.payment_flow === 'merchant-v1' ? await fees.get(a, client) : null;
      if (a.payment_flow === 'merchant-v1') {
        // Signed captured-fund receipts survive a subsequently expired paid lease.
        // Intake is correlation only; process() repeats the current paid gate.
        const binding = (await client.query('SELECT account_id,parent_account_id,external_id FROM mulch_sandbox_merchant_accounts WHERE store_id=$1 AND owner_id=$2', [a.store_id,a.owner_id])).rows[0];
        if (binding?.account_id !== a.account_id || binding.parent_account_id !== paymentConfig.accountId
          || binding.external_id !== `mulch-store:${a.store_id}`) fail('sandbox_cart_webhook_binding_invalid', 'The signed event does not match the permanent sandbox merchant account.', 401);
      }
      if (!a.pay_started_at || !a.checkout_configuration_id || !matchingCartMetadata(event.metadata,{ ...a, ...(fee ? { fee } : {}) })
        || (event.accountId !== undefined && event.accountId !== a.account_id)
        || (event.checkoutConfigurationId !== undefined && event.checkoutConfigurationId !== a.checkout_configuration_id)) fail('sandbox_cart_webhook_binding_invalid', 'The signed event does not match this frozen sandbox payment session.', 401);
      if (a.payment_id && a.payment_id !== event.paymentId) fail('sandbox_cart_payment_conflict', 'A second payment requires manual review. No second TEST order is allowed.', 409);
      await client.query('BEGIN');
      try {
        // Separate event ledger, including collision checks against the untouched fixed flow.
        await client.query('LOCK TABLE mulch_sandbox_cart_webhooks IN SHARE ROW EXCLUSIVE MODE');
        const old = (await client.query('SELECT webhook_id FROM mulch_sandbox_customer_webhooks WHERE webhook_id=$1', [event.id])).rows[0];
        const previous = (await client.query('SELECT * FROM mulch_sandbox_cart_webhooks WHERE webhook_id=$1', [event.id])).rows[0];
        if (old || (previous && (previous.event_hash !== event.hash || previous.checkout_id !== a.id || previous.payment_id !== event.paymentId))) fail('sandbox_cart_webhook_conflict', 'The signed event identifier conflicts with a durable payment receipt.', 409);
        await client.query('INSERT INTO mulch_sandbox_cart_webhooks(webhook_id,event_hash,checkout_id,payment_id) VALUES($1,$2,$3,$4) ON CONFLICT(webhook_id) DO NOTHING', [event.id,event.hash,a.id,event.paymentId]);
        await client.query("UPDATE mulch_sandbox_cart_checkouts SET payment_id=$2,state=CASE WHEN order_write_started_at IS NULL AND state IN ('creating','checkout_ready','blocked') THEN 'payment_received' ELSE state END,updated_at=clock_timestamp() WHERE id=$1", [a.id,event.paymentId]);
        if (sharedBridgeEnabled) await completion.enqueue(client, { eventId: event.id, checkoutId: a.id, paymentId: event.paymentId });
        await client.query('COMMIT');
        return { accepted: true,duplicate: Boolean(previous) };
      } catch (error) { await client.query('ROLLBACK'); throw error; }
    });
    // Receipt, payment and job commit together before ACK. A lost wakeup or app
    // restart is recovered by the existing-process leased worker, not the buyer.
    if (sharedBridgeEnabled) completion.wake();
    else setImmediate(() => { void kick(event.checkoutId).catch(() => {}); });
    return received;
  }
  async function process(rowOrId, suppliedId) {
    const id = suppliedId === undefined ? rowOrId : suppliedId;
    ready(); uuid(id);
    return locked(id, async client => {
      const a = await attempt(id,client);
      if (suppliedId !== undefined && (rowOrId?.id !== a.store_id || rowOrId?.owner_id !== a.owner_id || rowOrId?.shop_domain !== SHOP)) {
        fail('sandbox_cart_not_found', 'Sandbox cart session not found.', 404);
      }
      const row = await byAttempt(a,client); // Fresh owner, entitlement access/refresh lease, and Models.storeRow binding on every run.
      if (suppliedId !== undefined && a.payment_flow === 'merchant-v1' && a.state === 'creating' && !a.payment_id) return recoverPrepared(a, client);
      if (a.state === 'order_created' || !a.payment_id) return viewOf(a,client);
      const signed = (await client.query('SELECT 1 FROM mulch_sandbox_cart_webhooks WHERE checkout_id=$1 AND payment_id=$2 LIMIT 1', [a.id,a.payment_id])).rows.length > 0;
      if (!signed) return viewOf(a,client); // A DB/client payment identifier without a signed receipt is never authority.
      try {
        const loaded = await loadQuote(a,client); if (!loaded || !loaded.quote.ready || !a.pay_started_at) throw new Error('Missing frozen quote');
        const fee = a.payment_flow === 'merchant-v1' ? await fees.get(a, client) : null;
        const payment = await whop.payment({ ...a,quote: loaded.quote, ...(fee ? { fee } : {}) },Date.now()+12000);
        const paidAt = Date.parse(payment?.paidAt);
        if (payment?.id !== a.payment_id || payment.amount !== loaded.quote.total || payment.currencyCode !== 'USD' || !Number.isFinite(paidAt)
          || !sandboxCartPaymentInValidity(a, loaded.record, paidAt)) fail('sandbox_cart_payment_stale', 'Payment did not occur during this frozen native quote validity. No TEST order will be created.', 409);
        await byAttempt(a,client);
        await client.query("UPDATE mulch_sandbox_cart_checkouts SET state=CASE WHEN order_write_started_at IS NULL THEN 'payment_verified' ELSE state END,payment_verified_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1", [id]);
        if (fee) {
          const collection = a.inventory_behaviour === 'DECREMENT_OBEYING_POLICY'
            ? await reconcileSandboxCartFee({ attempt: a, quote: loaded.quote, fee, payment, fees })
            : await fees.capture(a, payment, payment.applicationFee);
          if (collection.ready !== true) {
            await client.query('UPDATE mulch_sandbox_cart_checkouts SET safe_message=$2,updated_at=clock_timestamp() WHERE id=$1',
              [id, 'Waiting for verified sandbox application-fee collection. No TEST order success is implied.']);
            return viewOf(await attempt(id, client), client);
          }
        }
        const result = await shopify.withSandboxOrderAccess(row, async context => {
          await byAttempt(a,client); // Immediately before the guarded native call, not just at webhook intake/startup.
          const input = { checkoutId: id, quote: loaded.quote,
            ...(a.inventory_behaviour === 'DECREMENT_OBEYING_POLICY'
              ? { inventoryBehaviour: a.inventory_behaviour, paymentId: a.payment_id } : {}) };
          if (a.order_write_started_at) return adapter.reconcile(context,input);
          // Commit the irreversible write marker BEFORE invoking the adapter. Any failure afterwards is read-only forever.
          await client.query("UPDATE mulch_sandbox_cart_checkouts SET state='order_creating',order_write_started_at=clock_timestamp(),safe_message=$2,updated_at=clock_timestamp() WHERE id=$1 AND order_write_started_at IS NULL", [id,messages.uncertain]);
          return adapter.create(context,input);
        });
        const proof = orderProof(result,loaded.quote);
        if (a.inventory_behaviour === 'DECREMENT_OBEYING_POLICY') {
          proof.inventoryBehaviour = a.inventory_behaviour; // Requested policy, not a claim of observed stock delta.
          proof.paymentId = a.payment_id;
          proof.feeEngine = 'shared-reconcile-v1';
        }
        const saved = (await client.query("UPDATE mulch_sandbox_cart_checkouts SET state='order_created',order_id=$2,order_data=COALESCE(order_data,'{}'::jsonb)||$3::jsonb,safe_message=NULL,updated_at=clock_timestamp() WHERE id=$1 RETURNING *", [id,proof.id,json(proof)])).rows[0];
        return viewOf(saved,client);
      } catch {
        const latest = await attempt(id,client);
        const uncertain = Boolean(latest.order_write_started_at);
        const saved = (await client.query('UPDATE mulch_sandbox_cart_checkouts SET state=$2,safe_message=$3,updated_at=clock_timestamp() WHERE id=$1 RETURNING *', [id,uncertain ? 'order_uncertain' : 'blocked',uncertain ? messages.uncertain : messages.blocked])).rows[0];
        return viewOf(saved,client);
      }
    });
  }
  async function reconcile(id, input) {
    ready(); fields(input, ['token']); const a = await buyer(id,input.token);
    if (a.payment_flow === 'merchant-v1' && a.state === 'creating' && !a.payment_id) {
      return process({ id: a.store_id, owner_id: a.owner_id, shop_domain: SHOP }, id);
    }
    return process(id);
  }
  async function kick(id) {
    if (inFlight.has(id)) return;
    inFlight.add(id);
    try { await process(id); } finally { inFlight.delete(id); }
  }
  async function resumePending() {
    if (!configured) return { resumed: 0 };
    // Finite restart work only for already signed payment records: no Whop creation, fake purchase, or replacement write.
    const rows = (await pool.query("SELECT c.id FROM mulch_sandbox_cart_checkouts c WHERE c.redacted_at IS NULL AND c.payment_id IS NOT NULL AND c.state<>'order_created' AND EXISTS(SELECT 1 FROM mulch_sandbox_cart_webhooks w WHERE w.checkout_id=c.id AND w.payment_id=c.payment_id) ORDER BY c.updated_at LIMIT 5")).rows;
    for (const row of rows) { try { await kick(row.id); } catch { /* Fail closed on revoked paid leases and locked attempts. */ } }
    return { resumed: rows.length };
  }
  return Object.freeze({ enabled,configured,merchantFlowEnabled,sharedBridgeEnabled,completion,status,catalog,quote,create,start,view,buyerQuote,pay,receiveVerified,process,reconcile,resumePending });
}
