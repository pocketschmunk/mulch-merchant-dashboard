import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { FeeEngine } from '@mulch/merchant-fees/src/engine.js';
import { WhopPaymentAdapter } from '@mulch/merchant-fees/src/whop-payment-adapter.js';
import { WhopProvider, API_VERSION_DATE } from '@mulch/merchant-fees/src/whop.js';
import { Vault } from '@mulch/merchant-fees/src/vault.js';
import { decimalMinor, major, minor, POLICY_VERSION } from '@mulch/merchant-fees/src/policy.js';
import { publicAttempt } from '@mulch/merchant-fees/src/repository.js';
import { object, uuid, integer, text, fail } from './security.js';
import { validateConfig } from './validation.js';
import { MERCHANT_WHOP_PARENT } from './merchant-whop.js';
import { discountedGoodsMinor, offerPricingIdentity, resolveOwnedOfferPricing } from './shopper-offer-pricing.js';
import { createCustomerUpsellPaymentAdapter } from './customer-upsells-provider.js';
import { nativeProductionApproved, productionPaymentApproved } from '@mulch/merchant-fees/src/payment-transport.js';
import { ORDER_ADDRESS_VERSION, orderAddressVersion } from './shopper-order-contract.js';
import { shopifyProvinceCode } from './shopify-address-regions.js';

export const SHOPPER_TABLES = Object.freeze({ reviews: 'mulch_shopper_checkout_reviews', checkouts: 'mulch_shopper_checkouts', rateLimits: 'mulch_shopper_rate_limits' });
const VARIANT = /^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]{0,19}$/;
const conflict = () => fail('shopper_checkout_changed', 'The original checkout or permanent store binding changed. Reconcile the original payment; do not replace it.', 409);
const blocked = () => fail('shopper_checkout_unavailable', 'Shopper payments require explicit production approval, dedicated credentials, current review and the installed checkout schema.', 503);
const expired = () => fail('shopper_checkout_expired', 'This cart expired. No new payment may be submitted.', 409);
const iso = value => value instanceof Date ? value.toISOString() : value;
const timestamp = value => typeof value === 'number' ? value : Date.parse(iso(value));
const canonical = value => value && typeof value === 'object' ? (Array.isArray(value) ? value.map(canonical)
  : Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))) : value;
const sha = value => createHash('sha256').update(value).digest('hex');
const sameHash = (a, b) => typeof a === 'string' && typeof b === 'string' && /^[a-f0-9]{64}$/.test(a)
  && /^[a-f0-9]{64}$/.test(b) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

export const SHOPPER_CART_QUERY = `query MulchShopperCart($ids: [ID!]!) {
  shop { id myshopifyDomain currencyCode taxesIncluded taxShipping }
  nodes(ids: $ids) { __typename ... on ProductVariant {
    id price taxable requiresComponents
    inventoryItem { requiresShipping }
    product { id title status requiresSellingPlan sellingPlanGroups(first: 1) { nodes { id } } }
  } }
}`;

/** Safe on older installations: never select a missing application table. */
export async function schemaReady(pool) {
  try {
    const found = (await pool.query(`SELECT to_regclass('mulch_schema_migrations') AS migrations,
      to_regclass('mulch_shopper_checkout_reviews') AS reviews, to_regclass('mulch_shopper_checkouts') AS checkouts,
      to_regclass('mulch_shopper_rate_limits') AS limits, to_regclass('mulch_fee_stores') AS stores,
      to_regclass('mulch_fee_attempts') AS attempts`)).rows[0];
    if (!found || ['migrations', 'reviews', 'checkouts', 'limits', 'stores', 'attempts'].some(key => !found[key])) return false;
    return (await pool.query('SELECT version FROM mulch_schema_migrations WHERE version=6')).rows.length === 1;
  } catch { return false; }
}

function address(input) {
  object(input, ['country', 'state', 'postal_code', 'city', 'line1', 'line2'], ['country', 'state', 'postal_code', 'city', 'line1']);
  const result = Object.fromEntries(Object.keys(input).sort().map(key => [key, text(input[key], key, key === 'country' ? 2 : 250, key === 'state' || key === 'line2')]));
  if (!/^[A-Z]{2}$/.test(result.country) || Object.values(result).some(value => /[\p{Cc}\p{Cf}]/u.test(value))) fail('invalid_input', 'A complete buyer address and uppercase country code are required.');
  return result;
}
function checkoutInput(input) {
  object(input, ['requestId', 'items', 'billing', 'shippingAddress', 'discountCode'], ['requestId', 'items', 'billing']);
  uuid(input.requestId);
  if (Object.hasOwn(input, 'discountCode')) fail('shopper_discount_unsupported', 'Discount codes are not supported by this reviewed one-time checkout.', 409);
  if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 10) fail('invalid_input', 'Use one to ten distinct variants.');
  const seen = new Set();
  const items = input.items.map(item => {
    object(item, ['variantId', 'quantity'], ['variantId', 'quantity']);
    if (typeof item.variantId !== 'string' || !VARIANT.test(item.variantId) || seen.has(item.variantId)) fail('invalid_input', 'Each item must have a distinct Shopify Variant GID.');
    seen.add(item.variantId);
    return { variantId: item.variantId, quantity: integer(item.quantity, 'Quantity', 1, 20) };
  }).sort((a, b) => a.variantId.localeCompare(b.variantId));
  object(input.billing, ['email', 'name', 'address'], ['email', 'name', 'address']);
  const email = text(input.billing.email, 'Email', 254).toLowerCase();
  const name = text(input.billing.name, 'Name', 250);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || /[\p{Cc}\p{Cf}]/u.test(name + email)) fail('invalid_input', 'Valid buyer contact details are required.');
  return { requestId: input.requestId.toLowerCase(), items, billing: { email, name, address: address(input.billing.address) },
    ...(input.shippingAddress ? { shippingAddress: address(input.shippingAddress) } : {}) };
}
function permanent(binding) {
  return Object.fromEntries(['storeId', 'ownerId', 'shopDomain', 'shopId', 'parentAccountId', 'accountId', 'email', 'registeredCountry'].map(key => [key, binding[key]]));
}
function validContext({ row, user, native, binding, assertCurrent }) {
  if (!row || user?.id !== row.owner_id || row.consent !== true || native?.shop !== row.shop_domain
    || !/^gid:\/\/shopify\/Shop\/[1-9][0-9]*$/.test(native?.shopId || '') || typeof native.read !== 'function'
    || typeof assertCurrent !== 'function' || binding?.storeId !== row.id || binding.ownerId !== row.owner_id
    || binding.shopDomain !== native.shop || binding.shopId !== native.shopId || binding.parentAccountId !== MERCHANT_WHOP_PARENT
    || !/^biz_[A-Za-z0-9]{1,100}$/.test(binding.accountId || '') || binding.accountId === MERCHANT_WHOP_PARENT
    || typeof binding.email !== 'string' || !/^[A-Z]{2}$/.test(binding.registeredCountry || '')
    || !Number.isFinite(native.deadline) || !Number.isFinite(timestamp(binding.expiresAt))
    || Math.min(native.deadline, timestamp(binding.expiresAt)) <= Date.now()) conflict();
}
function reviewSnapshot(review, context) {
  const { row, binding } = context;
  if (!review || review.enabled !== true || review.store_id !== row.id || review.owner_id !== row.owner_id
    || review.shop_domain !== binding.shopDomain || review.shop_id !== binding.shopId || review.account_id !== binding.accountId
    || !/^prod_[A-Za-z0-9]{1,100}$/.test(review.product_id || '') || typeof review.tax_code_id !== 'string'
    || !review.tax_code_id.length || review.tax_code_id.length > 200 || !['inclusive', 'exclusive'].includes(review.tax_mode)
    || !Array.isArray(review.allowed_variants) || review.allowed_variants.length < 1 || review.allowed_variants.length > 100
    || review.allowed_variants.some(id => typeof id !== 'string' || !VARIANT.test(id))
    || new Set(review.allowed_variants).size !== review.allowed_variants.length
    || timestamp(review.expires_at) <= Date.now() || !Number.isFinite(timestamp(review.expires_at))) {
    fail('shopper_review_required', 'A current exact-store product, tax and catalog review is required.', 409);
  }
  uuid(review.id); uuid(review.approved_by);
  return { id: review.id, store_id: review.store_id, owner_id: review.owner_id, shop_domain: review.shop_domain,
    shop_id: review.shop_id, account_id: review.account_id, product_id: review.product_id, tax_code_id: review.tax_code_id,
    tax_mode: review.tax_mode, allowed_variants: [...review.allowed_variants].sort(),
    shipping_resource_id: review.shipping_resource_id ?? null, shipping_version: review.shipping_version ?? null,
    expires_at: iso(review.expires_at), approved_by: review.approved_by, enabled: true };
}
function reviewProof(proof, context, cart) {
  if (proof?.approved !== true || proof.storeId !== context.row.id || proof.ownerId !== context.row.owner_id
    || proof.shopId !== context.binding.shopId || proof.accountId !== context.binding.accountId || proof.productId !== cart.productId
    || proof.reference !== `shopper-review:${cart.reviewId}` || !Number.isFinite(timestamp(proof.expiresAt))
    || timestamp(proof.expiresAt) <= Date.now()) fail('shopper_review_required', 'Current approved checkout review evidence is required.', 409);
  return timestamp(proof.expiresAt);
}

/** No constructor I/O, no fabricated merchant session, no default payment adapter.
 * Public router must additionally enforce APP_ORIGIN JSON mutations and token headers.
 */
export function createShopperCheckout({ pool, models, authority, review, provider, completion, orderWriteback, retentionPricing, env = {} } = {}) {
  const settings = Object.freeze({ ...env });
  const repository = models?.fees?.repository;
  const origin = (() => { try { const url = new URL(settings.APP_ORIGIN); return url.protocol === 'https:' && url.origin === settings.APP_ORIGIN
    && !url.username && !url.password && !url.port && !/^(localhost|127\.|\[)/.test(url.hostname) ? url.origin : null; } catch { return null; } })();
  const configured = settings.MULCH_SHOPPER_CHECKOUT_ENABLED === 'yes' && settings.MULCH_TRANSACTION_FEES_ENABLED === 'yes'
    && settings.WHOP_ENVIRONMENT === 'production' && settings.WHOP_PLATFORM_ACCOUNT_ID === MERCHANT_WHOP_PARENT
    && typeof settings.WHOP_API_KEY === 'string' && settings.WHOP_API_KEY.length > 0
    && settings.WHOP_API_KEY !== settings.MULCH_MERCHANT_WHOP_API_KEY && settings.WHOP_API_KEY !== settings.MULCH_BILLING_API_KEY
    && /^[a-fA-F0-9]{64}$/.test(settings.PAYLOAD_ENCRYPTION_KEY || '') && !/^0{64}$/.test(settings.PAYLOAD_ENCRYPTION_KEY)
    && productionPaymentApproved(settings) && !!origin && typeof authority?.withStore === 'function'
    && typeof review?.current === 'function' && typeof review?.verify === 'function' && !!repository
    && (nativeProductionApproved(settings) || typeof repository.paymentAuthorization?.withPayment === 'function')
    && provider instanceof WhopProvider && ['readProduct', 'verifyToken', 'quote', 'createPayment', 'payment', 'applicationFee', 'guard'].every(key => typeof provider[key] === 'function');
  const mac = (domain, value) => createHmac('sha256', Buffer.from(settings.PAYLOAD_ENCRYPTION_KEY, 'hex'))
    .update(`mulch-shopper-v1:${domain}\0`).update(typeof value === 'string' ? value : JSON.stringify(canonical(value))).digest('hex');
  const capability = id => Buffer.from(mac('buyer-capability', id), 'hex').toString('base64url');
  const checkoutUrl = id => `${origin}/checkout/shopper/${id}#token=${capability(id)}`;
  let vault;
  function privateOfferIdentity(value) {
    if (!Object.hasOwn(value, 'retentionAgreementId')) return offerPricingIdentity(value);
    object(value, ['offerId','offerVersion','retentionAgreementId'], ['offerId','offerVersion','retentionAgreementId']);
    uuid(value.retentionAgreementId);
    if (typeof retentionPricing !== 'function') fail('customer_retention_unavailable', 'The accepted retention pricing resolver is unavailable.', 503);
    return { ...offerPricingIdentity({ offerId: value.offerId, offerVersion: value.offerVersion }), retentionAgreementId: value.retentionAgreementId };
  }
  function deliveryMetadata(value) {
    object(value, ['subscriptionId','cycleNumber','deliveryId','deliveryVersion','requestedDeliveryAt'],
      ['subscriptionId','cycleNumber','deliveryId','deliveryVersion','requestedDeliveryAt']);
    uuid(value.subscriptionId); uuid(value.deliveryId);
    integer(value.cycleNumber, 'Delivery cycle', 1, 120); integer(value.deliveryVersion, 'Delivery version', 1, 2147483647);
    if (typeof value.requestedDeliveryAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.requestedDeliveryAt)
      || !Number.isFinite(Date.parse(value.requestedDeliveryAt)) || new Date(value.requestedDeliveryAt).toISOString() !== value.requestedDeliveryAt) {
      fail('invalid_input', 'A frozen exact requested delivery date is required.', 400);
    }
    return { ...value };
  }
  function pin() {
    if (!configured) blocked();
    // Reject transport mutation/reconnection: the saved route is Whop production only.
    if (provider.mode !== 'production' || provider.env.WHOP_API_KEY !== settings.WHOP_API_KEY
      || provider.env.WHOP_PLATFORM_ACCOUNT_ID !== MERCHANT_WHOP_PARENT || provider.env.WHOP_ENVIRONMENT !== 'production') blocked();
    provider.guard();
  }
  async function ready() {
    pin();
    if (!(await schemaReady(pool))) blocked();
    vault ??= new Vault(settings.PAYLOAD_ENCRYPTION_KEY);
  }
  async function transaction(work) {
    const client = await pool.connect();
    try { await client.query('BEGIN'); await client.query("SET LOCAL lock_timeout='5s'"); const result = await work(client); await client.query('COMMIT'); return result; }
    catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
  }
  function route(row) {
    if (row.provider !== 'whop' || row.environment !== 'production' || row.parent_account_id !== MERCHANT_WHOP_PARENT
      || row.api_date !== API_VERSION_DATE || row.payload_version !== 1) conflict();
  }
  function open(row) {
    route(row);
    const snapshot = vault.open(row.snapshot_ciphertext, `mulch-shopper-snapshot:${row.id}`);
    if (snapshot.cart.id !== row.id || snapshot.cart.storeId !== row.store_id || snapshot.cart.ownerId !== row.owner_id
      || snapshot.cart.accountId !== row.account_id || snapshot.cart.productId !== row.product_id || snapshot.cart.shopId !== row.shop_id
      || snapshot.cart.priceMinor !== String(row.price_minor) || snapshot.cart.grossMinor !== String(row.gross_minor)
      || snapshot.cart.taxMinor !== String(row.tax_minor) || snapshot.cart.overrideTaxType !== row.tax_mode
      || snapshot.cart.expiresAt !== iso(row.expires_at) || snapshot.cart.reviewId !== row.review_id
      || !sameHash(mac('binding', snapshot.binding), row.binding_hash) || !sameHash(mac('review', snapshot.review), row.review_hash)
      || !sameHash(mac('catalog', snapshot.catalog), row.cart_hash) || !sameHash(mac('config', snapshot.config), row.config_hash)) conflict();
    try { orderAddressVersion(snapshot.config); } catch { conflict(); }
    return snapshot;
  }
  async function authorize(id, token) {
    uuid(id); await ready();
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(token)) fail('not_found', 'Checkout not found.', 404);
    const row = (await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1', [id])).rows[0];
    // Use a dummy hash for unknown IDs, and never compare the bearer value directly.
    if (!sameHash(sha(token), row?.capability_hash ?? '0'.repeat(64)) || !row
      || !Number.isFinite(timestamp(row.capability_expires_at)) || timestamp(row.capability_expires_at) <= Date.now()) fail('not_found', 'Checkout not found or buyer access expired.', 404);
    route(row); return row;
  }
  async function consent(row, client = pool) {
    if (row.consent !== true) conflict();
    const found = await client.query('SELECT id FROM mulch_app_consents WHERE store_id=$1 AND user_id=$2 AND policy_version=$3', [row.id, row.owner_id, POLICY_VERSION]);
    if (found.rows.length !== 1) fail('shopper_consent_required', 'Current shared fee-policy consent is required.', 409);
    return found.rows[0].id;
  }
  async function catalog(context, approved, input, offerIdentity = null) {
    validContext(context);
    shopifyProvinceCode(input.billing.address.country, input.billing.address.state);
    if (input.shippingAddress) shopifyProvinceCode(input.shippingAddress.country, input.shippingAddress.state);
    if (input.items.some(item => !approved.allowed_variants.includes(item.variantId))) fail('shopper_variant_unreviewed', 'The cart contains an unreviewed variant.', 409);
    if (!input.shippingAddress || !approved.shipping_resource_id || !Number.isSafeInteger(approved.shipping_version)) {
      fail('shopper_shipping_required', 'This physical-goods checkout requires reviewed shipping and a shipping address.', 409);
    }
    const data = await context.native.read(SHOPPER_CART_QUERY, { ids: approved.allowed_variants });
    const shop = data?.shop;
    if (!shop || shop.id !== context.binding.shopId || shop.myshopifyDomain !== context.binding.shopDomain || shop.currencyCode !== 'USD'
      || typeof shop.taxesIncluded !== 'boolean' || typeof shop.taxShipping !== 'boolean'
      || (shop.taxesIncluded ? 'inclusive' : 'exclusive') !== approved.tax_mode || !Array.isArray(data.nodes)
      || data.nodes.length !== approved.allowed_variants.length) conflict();
    const variants = data.nodes.map(node => {
      if (node?.__typename !== 'ProductVariant' || !approved.allowed_variants.includes(node.id) || node.taxable !== true
        || node.requiresComponents !== false || node.inventoryItem?.requiresShipping !== true || node.product?.status !== 'ACTIVE'
        || node.product.requiresSellingPlan !== false || !Array.isArray(node.product.sellingPlanGroups?.nodes)
        || node.product.sellingPlanGroups.nodes.length !== 0 || !/^gid:\/\/shopify\/Product\/[1-9][0-9]*$/.test(node.product.id || '')) {
        fail('shopper_catalog_unsupported', 'Only reviewed ACTIVE, taxable, physical, nonbundle, one-time variants are supported.', 409);
      }
      const priceMinor = decimalMinor(node.price).toString();
      if (priceMinor === '0') fail('shopper_catalog_unsupported', 'Zero-price variants are not supported.', 409);
      return { id: node.id, productId: node.product.id, title: text(node.product.title, 'Product title', 300), priceMinor };
    }).sort((a, b) => a.id.localeCompare(b.id));
    if (new Set(variants.map(item => item.id)).size !== variants.length) conflict();
    const shipping = (await pool.query("SELECT * FROM mulch_app_resources WHERE id=$1 AND store_id=$2 AND kind='shipping'", [approved.shipping_resource_id, context.row.id])).rows[0];
      // Explicit review binds this exact resource/version; it need not claim a native deployment.
    if (!shipping || shipping.version !== approved.shipping_version || !['draft', 'configured', 'active'].includes(shipping.status)) conflict();
    const config = validateConfig('shipping', shipping.config, context.row.plan);
    const zone = config.zones.find(item => item.country === input.shippingAddress.country);
    if (!zone) fail('shopper_shipping_unsupported', 'No reviewed shipping zone supports this address.', 409);
    const goodsMinor = input.items.reduce((sum, item) => sum + minor(variants.find(v => v.id === item.variantId).priceMinor) * BigInt(item.quantity), 0n);
    const catalogSnapshot = { shop: { id: shop.id, domain: shop.myshopifyDomain, currency: 'USD', taxesIncluded: shop.taxesIncluded, taxShipping: shop.taxShipping }, variants, items: input.items };
    const offerPricing = !offerIdentity ? null : offerIdentity.retentionAgreementId
      ? await retentionPricing({ context, input, catalog: catalogSnapshot, identity: offerIdentity })
      : await resolveOwnedOfferPricing({ pool, context, input, catalog: catalogSnapshot, identity: offerIdentity });
    if (offerIdentity && (!offerPricing || offerPricing.offerId !== offerIdentity.offerId || offerPricing.offerVersion !== offerIdentity.offerVersion
      || offerIdentity.retentionAgreementId && (offerPricing.kind !== 'cancel-flow' || offerPricing.retentionAgreementId !== offerIdentity.retentionAgreementId))) conflict();
    const adjusted = discountedGoodsMinor(goodsMinor.toString(), offerPricing?.basisPoints ?? 0);
    const netGoodsMinor = minor(adjusted.goodsMinor);
    if (netGoodsMinor === 0n) fail('shopper_offer_zero_price_unsupported', 'A discounted merchandise purchase must retain a positive goods price. Free trials use the separate consented subscription schedule.', 409);
    const shippingMinor = zone.freeOverMinor !== '0' && netGoodsMinor >= minor(zone.freeOverMinor) ? 0n : minor(zone.rateMinor);
    // Whop quotes this reviewed basket as one taxable variant. Never tax exempt shipping by guessing a split.
    if (shippingMinor > 0n && !shop.taxShipping) fail('shopper_shipping_tax_unsupported', 'Tax-exempt shipping requires a separately reviewed implementation.', 409);
    const priceMinor = minor((netGoodsMinor + shippingMinor).toString()).toString(); major(priceMinor);
    return { catalog: catalogSnapshot,
      config: { orderAddressVersion: ORDER_ADDRESS_VERSION,
        shipping: { id: shipping.id, version: shipping.version, status: shipping.status, config }, plan: context.row.plan,
        ...(offerPricing ? { offerPricing: { ...offerPricing, ...adjusted } } : {}) },
      goodsMinor: netGoodsMinor.toString(), originalGoodsMinor: goodsMinor.toString(), discountMinor: adjusted.discountMinor,
      shippingMinor: shippingMinor.toString(), priceMinor };
  }
  async function product(context, approved) {
    pin();
    const value = await provider.readProduct(approved.product_id, context.binding.accountId, context.native.deadline);
    if (value?.id !== approved.product_id || value.accountId !== context.binding.accountId || value.taxCodeId !== approved.tax_code_id
      || value.collectShippingAddress !== true) conflict();
  }
  function paymentOperation(config, fallback = 'one_time') {
    if (config?.offerPricing?.retentionAgreementId) return 'retention';
    if (config?.offerPricing?.kind === 'subscription-rule') return 'subscription';
    if (config?.offerPricing?.kind === 'offer') return 'upsell';
    return config?.paymentOperation ?? fallback;
  }
  function paymentBinding(row, snapshot) {
    return { ownerId:row.owner_id,shopId:row.shop_id,shopDomain:snapshot.binding.shopDomain,
      parentAccountId:row.parent_account_id ?? MERCHANT_WHOP_PARENT,accountId:row.account_id,productId:row.product_id,
      reviewId:row.review_id,shippingResourceId:snapshot.review.shipping_resource_id ?? null,
      shippingVersion:snapshot.review.shipping_version ?? null };
  }
  async function paymentScope(row, snapshot, operation = paymentOperation(snapshot.config), attemptId) {
    if (!repository.paymentAuthorization) return;
    const input = { ...paymentBinding(row,snapshot),storeId:row.store_id,operation,
      ...(attemptId ? {attemptId} : {}),
      ...(snapshot.cart.grossMinor ? {grossMinor:snapshot.cart.grossMinor} : {}) };
    // The shared policy requires subscription AND retention scopes, with one
    // immutable retention receipt rather than a second subscription payment.
    await repository.paymentAuthorization.assertAllowed(input);
  }
  async function current(context, snapshot, checkoutRow, { readCatalog = true, skipInitialAssert = false, operation, attemptId } = {}) {
    const fresh = readCatalog && !skipInitialAssert ? await context.assertCurrent() : null;
    const active = fresh?.row ? { ...context, ...fresh, assertCurrent: context.assertCurrent } : context;
    validContext(active);
    if (!sameHash(mac('binding', permanent(active.binding)), checkoutRow.binding_hash)) conflict();
    let consentId, proofExpiry;
    if (readCatalog) {
      const approved = reviewSnapshot(await review.current(active.row), active);
      if (!sameHash(mac('review', approved), checkoutRow.review_hash)) conflict();
      const selectedOffer = snapshot.config.offerPricing;
      const [latest, , verifiedProof, verifiedConsent] = await Promise.all([
        catalog(active, approved, snapshot.input, selectedOffer ? { offerId: selectedOffer.offerId, offerVersion: selectedOffer.offerVersion,
          ...(selectedOffer.retentionAgreementId ? { retentionAgreementId: selectedOffer.retentionAgreementId } : {}) } : null),
        product(active, approved),
        review.verify(active.row, snapshot.cart, active.binding),
        consent(active.row),
      ]);
      if (snapshot.config.delivery) latest.config.delivery = deliveryMetadata(snapshot.config.delivery);
      if (snapshot.config.paymentOperation) latest.config.paymentOperation = snapshot.config.paymentOperation;
      if (!sameHash(mac('catalog', latest.catalog), checkoutRow.cart_hash) || !sameHash(mac('config', latest.config), checkoutRow.config_hash)
        || latest.priceMinor !== snapshot.cart.priceMinor) conflict();
      proofExpiry = reviewProof(verifiedProof, active, snapshot.cart);
      consentId = verifiedConsent;
    } else {
      const [currentReview, verifiedProof, verifiedConsent] = await Promise.all([
        review.current(active.row),
        review.verify(active.row, snapshot.cart, active.binding),
        consent(active.row),
      ]);
      const approved = reviewSnapshot(currentReview, active);
      if (!sameHash(mac('review', approved), checkoutRow.review_hash)) conflict();
      proofExpiry = reviewProof(verifiedProof, active, snapshot.cart);
      consentId = verifiedConsent;
    }
    if (Math.min(active.native.deadline, timestamp(active.binding.expiresAt), proofExpiry, timestamp(checkoutRow.expires_at)) <= Date.now()) expired();
    // Final owner/account assertion comes after all catalog/product/review/consent awaits.
    const final = await context.assertCurrent();
    const finalBinding = final?.binding ?? active.binding;
    if (!sameHash(mac('binding', permanent(finalBinding)), checkoutRow.binding_hash)) conflict();
    if (Math.min(active.native.deadline, timestamp(active.binding.expiresAt), proofExpiry, timestamp(checkoutRow.expires_at)) <= Date.now()) expired();
    await paymentScope(checkoutRow,snapshot,operation,attemptId);
    return consentId;
  }
  function quoteNative(native) {
    if (!['address', 'shipping_address'].includes(native?.located_by)) fail('shopper_location_unverified', 'Native tax must use the actual billing or shipping address.', 409);
    const adapter = new WhopPaymentAdapter({ provider, env: { PUBLIC_APP_ORIGIN: origin } });
    return adapter.normalizeQuote(native);
  }
  async function createCheckout(storeId, input, selectedOffer = null, requestedDelivery = null, requestedOperation = 'one_time') {
    uuid(storeId); const clean = checkoutInput(input); await ready();
    const offerIdentity = selectedOffer ? privateOfferIdentity(selectedOffer) : null;
    const delivery = requestedDelivery ? deliveryMetadata(requestedDelivery) : null;
    const requestHash = mac('create-request', { storeId, input: clean, ...(offerIdentity ? { offer: offerIdentity } : {}), ...(delivery ? { delivery } : {}) });
    // Serialize same-store/request before quote. A retry never refreshes or requotes its cart.
    return transaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`mulch-shopper:${storeId}:${clean.requestId}`]);
      const old = (await client.query('SELECT * FROM mulch_shopper_checkouts WHERE store_id=$1 AND request_id=$2', [storeId, clean.requestId])).rows[0];
      if (old) {
        if (!sameHash(old.request_hash, requestHash)) fail('shopper_request_conflict', 'A request ID cannot be reused for a changed cart or contact details.', 409);
        open(old);
        if (timestamp(old.capability_expires_at) <= Date.now()) fail('not_found', 'Buyer access expired.', 404);
        return { id: old.id, token: capability(old.id), checkoutUrl: checkoutUrl(old.id), summary: old.summary, expiresAt: iso(old.expires_at) };
      }
      return authority.withStore(storeId, async context => {
        validContext(context);
        const approved = reviewSnapshot(await review.current(context.row), context);
        const [priced] = await Promise.all([catalog(context, approved, clean, offerIdentity), product(context, approved)]);
        if (delivery) priced.config.delivery = delivery;
        if (repository.paymentAuthorization) priced.config.paymentOperation = paymentOperation(priced.config,requestedOperation);
        const id = randomUUID(), now = Date.now(), expiresAt = new Date(now + 15 * 60000).toISOString();
        const cart = { id, storeId, ownerId: context.row.owner_id, shopDomain: context.binding.shopDomain, shopId: context.binding.shopId,
          accountId: context.binding.accountId, parentAccountId: MERCHANT_WHOP_PARENT, currency: 'usd', priceMinor: priced.priceMinor,
          overrideTaxType: approved.tax_mode, productId: approved.product_id, productVerified: true, taxVerified: true,
          locationVerified: true, billingAddress: clean.billing.address, shippingAddress: clean.shippingAddress, expiresAt, reviewId: approved.id };
        const [, currentReview] = await Promise.all([consent(context.row), review.current(context.row)]);
        if (!sameHash(mac('review', reviewSnapshot(currentReview, context)), mac('review', approved))) conflict();
        await context.assertCurrent(); pin();
        if (Math.min(context.native.deadline, timestamp(context.binding.expiresAt), timestamp(approved.expires_at), timestamp(expiresAt)) <= Date.now()) expired();
        await paymentScope({store_id:storeId,owner_id:cart.ownerId,shop_id:cart.shopId,account_id:cart.accountId,
          product_id:cart.productId,review_id:cart.reviewId},{binding:permanent(context.binding),review:approved,config:priced.config,cart});
        const native = await provider.quote({ account_id: cart.accountId, variant: { product_id: cart.productId, currency: 'usd', billing_type: 'one_time',
          initial_price: major(cart.priceMinor), override_tax_type: cart.overrideTaxType, title: 'Mulch shopper order' },
          address: cart.billingAddress, shipping_address: cart.shippingAddress, presentment_currency: 'usd' }, `mulch-shopper-${id}-quote-base`);
        const quoted = quoteNative(native);
        new FeeEngine({ repository, adapter: null, vault: null }).validateQuote(quoted, cart.accountId);
        if (minor(quoted.grossMinor) !== minor(cart.priceMinor) + (cart.overrideTaxType === 'exclusive' ? minor(quoted.taxMinor) : 0n)) conflict();
        Object.assign(cart, { grossMinor: quoted.grossMinor, taxMinor: quoted.taxMinor });
        const snapshot = { input: clean, binding: permanent(context.binding), review: approved, catalog: priced.catalog, config: priced.config, cart };
        const row = { id, store_id: storeId, owner_id: cart.ownerId, request_id: clean.requestId, request_hash: requestHash,
          capability_hash: sha(capability(id)), capability_expires_at: new Date(now + 7 * 86400000).toISOString(), provider: 'whop', environment: 'production',
          parent_account_id: MERCHANT_WHOP_PARENT, account_id: cart.accountId, product_id: cart.productId, api_date: API_VERSION_DATE, payload_version: 1,
          shop_id: cart.shopId, review_id: approved.id, review_hash: mac('review', approved), binding_hash: mac('binding', snapshot.binding),
          cart_hash: mac('catalog', priced.catalog), config_hash: mac('config', priced.config), price_minor: cart.priceMinor,
          gross_minor: cart.grossMinor, tax_minor: cart.taxMinor, tax_mode: cart.overrideTaxType,
          summary: { storeName: context.row.name, currency: 'usd', goodsMinor: priced.goodsMinor, shippingMinor: priced.shippingMinor,
            ...(offerIdentity ? { originalGoodsMinor: priced.originalGoodsMinor, discountMinor: priced.discountMinor } : {}),
            priceMinor: cart.priceMinor, grossMinor: cart.grossMinor, taxMinor: cart.taxMinor, taxMode: cart.overrideTaxType, addedBuyerFeeMinor: '0',
            items: clean.items.map(item => ({ ...item, title: priced.catalog.variants.find(v => v.id === item.variantId).title,
              unitPriceMinor: priced.catalog.variants.find(v => v.id === item.variantId).priceMinor })), inventoryReserved: false },
          snapshot_ciphertext: vault.seal(snapshot, `mulch-shopper-snapshot:${id}`), expires_at: expiresAt, created_at: new Date(now).toISOString() };
        await current(context, snapshot, row, { skipInitialAssert: true });
        const keys = Object.keys(row);
        await client.query(`INSERT INTO mulch_shopper_checkouts(${keys.join(',')}) VALUES(${keys.map((_, index) => `$${index + 1}`).join(',')})`,
          keys.map(key => key === 'summary' ? JSON.stringify(row[key]) : row[key]));
        return { id, token: capability(id), checkoutUrl: checkoutUrl(id), summary: row.summary, expiresAt };
      });
    });
  }
  const create = (storeId, input) => createCheckout(storeId, input);
  const createWithOffer = (storeId, input, offer) => createCheckout(storeId, input, offer);
  const createForSubscription = (storeId, input, options = {}) => {
    object(options, ['offer','delivery'], []);
    return createCheckout(storeId, input, options.offer ?? null, options.delivery ?? null, 'subscription');
  };
  /** Private lifecycle pricing: a genuine native tax quote, not a checkout,
   * fee attempt, payment, order, enrollment or native Shopify order proof. */
  async function quoteForSubscription(storeId, input, selectedOffer = null) {
    uuid(storeId); const clean = checkoutInput(input); await ready();
    const selector = selectedOffer ? privateOfferIdentity(selectedOffer) : null;
    return authority.withStore(storeId, async context => {
      validContext(context);
      const approved = reviewSnapshot(await review.current(context.row), context);
      const [priced] = await Promise.all([catalog(context, approved, clean, selector), product(context, approved)]);
      if (repository.paymentAuthorization) priced.config.paymentOperation = paymentOperation(priced.config,'subscription');
      const id = randomUUID(), expiresAt = new Date(Date.now() + 15 * 60000).toISOString();
      const cart = { id, storeId, ownerId: context.row.owner_id, shopDomain: context.binding.shopDomain,
        shopId: context.binding.shopId, accountId: context.binding.accountId,
        parentAccountId: MERCHANT_WHOP_PARENT, currency: 'usd', priceMinor: priced.priceMinor,
        overrideTaxType: approved.tax_mode, productId: approved.product_id, productVerified: true,
        taxVerified: true, locationVerified: true, billingAddress: clean.billing.address,
        shippingAddress: clean.shippingAddress, expiresAt, reviewId: approved.id };
      await consent(context.row); await context.assertCurrent(); pin();
      if (Math.min(context.native.deadline, timestamp(context.binding.expiresAt), timestamp(approved.expires_at), timestamp(expiresAt)) <= Date.now()) expired();
      await paymentScope({store_id:storeId,owner_id:cart.ownerId,shop_id:cart.shopId,account_id:cart.accountId,
        product_id:cart.productId,review_id:cart.reviewId},{binding:permanent(context.binding),review:approved,config:priced.config,cart},paymentOperation(priced.config,'subscription'));
      const native = await provider.quote({ account_id: cart.accountId,
        variant: { product_id: cart.productId, currency: 'usd', billing_type: 'one_time',
        initial_price: major(cart.priceMinor), override_tax_type: cart.overrideTaxType, title: 'Mulch subscription review' },
        address: cart.billingAddress, shipping_address: cart.shippingAddress, presentment_currency: 'usd'
      }, `mulch-subscription-review-${id}`);
      const quoted = quoteNative(native);
      new FeeEngine({ repository, adapter: null, vault: null }).validateQuote(quoted, cart.accountId);
      if (minor(quoted.grossMinor) !== minor(cart.priceMinor) + (cart.overrideTaxType === 'exclusive' ? minor(quoted.taxMinor) : 0n)) conflict();
      Object.assign(cart, { grossMinor: quoted.grossMinor, taxMinor: quoted.taxMinor });
      const snapshot = { input: clean, binding: permanent(context.binding), review: approved,
        catalog: priced.catalog, config: priced.config, cart };
      const row = { id, store_id: storeId, owner_id: cart.ownerId, parent_account_id: MERCHANT_WHOP_PARENT,
        account_id: cart.accountId, product_id: cart.productId, shop_id: cart.shopId,
        review_id: approved.id, binding_hash: mac('binding', snapshot.binding), review_hash: mac('review', approved),
        cart_hash: mac('catalog', priced.catalog), config_hash: mac('config', priced.config), expires_at: expiresAt };
      await current(context, snapshot, row, { skipInitialAssert: true });
      const totals = { priceMinor: cart.priceMinor, grossMinor: cart.grossMinor, taxMinor: cart.taxMinor,
        goodsMinor: priced.goodsMinor, shippingMinor: priced.shippingMinor, discountMinor: priced.discountMinor,
        taxMode: cart.overrideTaxType, currency: 'usd' };
      return Object.freeze({ ...totals, storeId, ownerId: cart.ownerId, accountId: cart.accountId,
        shopId: cart.shopId, expiresAt, nativeQuoteVerified: true, shopifyOrderVerified: false,
        chargePerformed: false, quoteHash: mac('subscription-review', { storeId,
          items: clean.items, billingAddress: clean.billing.address, shippingAddress: clean.shippingAddress,
          pricing: priced.config.offerPricing ?? null, ...totals }) });
    });
  }
  async function attempt(row, client = pool) {
    const found = await client.query('SELECT * FROM mulch_fee_attempts WHERE store_id=$1 AND command_key=$2', [row.store_id, `mulch-checkout-${row.id}`]);
    if (found.rows.length > 1) conflict();
    const value = found.rows[0];
    if (value && (value.store_id !== row.store_id || value.order_reference !== `mulch-checkout:${row.id}`
      || !row.command_hash || value.request_hash !== row.command_hash)) conflict();
    return value ?? null;
  }
  async function ledgerIdentity(row) {
    const store = await repository.getStore(row.store_id);
    if (store.id !== row.store_id || store.merchant_id !== row.owner_id || store.account_id !== row.account_id || store.product_id !== row.product_id) conflict();
    return store;
  }
  async function recordAction(row, native) {
    const saved = await attempt(row);
    if (!saved?.payment_id || native.id !== saved.payment_id || native.account_id !== row.account_id || native.quote_id !== saved.quote_id
      || native.metadata?.mulch_attempt_id !== saved.id || native.metadata?.mulch_store_id !== row.store_id) return;
    if (typeof native.client_secret !== 'string' || native.client_secret.length < 1 || native.client_secret.length > 4096
      || /[\p{Cc}\p{Cf}]/u.test(native.client_secret)) return;
    const action = { paymentId: native.id, clientSecret: native.client_secret };
    await pool.query('UPDATE mulch_shopper_checkouts SET action_ciphertext=$2,updated_at=clock_timestamp() WHERE id=$1',
      [row.id, vault.seal(action, `mulch-shopper-action:${row.id}`)]);
  }
  function engine(row, snapshot, guard, serverAuthorization, operation = paymentOperation(snapshot.config)) {
    const guarded = {
      quote: async (body, key) => { if (!guard) blocked(); await guard('quote-before'); pin(); const native = await provider.quote(body, key); quoteNative(native); await guard('quote-after'); return native; },
      createPayment: async (body, key) => { if (!guard) blocked(); await guard('payment-post'); pin(); return provider.createPayment(body, key); },
      payment: async id => {
        const saved = await attempt(row); await ledgerIdentity(row);
        if (!saved?.payment_id || id !== saved.payment_id) conflict();
        pin();
        const native = await provider.payment(id);
        // Buyer-present card-on-file SCA is not a capture. Keep the shared fee
        // adapter unchanged and project this native action state as unpaid pending.
        const payment = intent?.savedBuyer && intent.credential?.offSession === false
          && native?.status === 'requires_action' && native.paid_at == null ? { ...native, status: 'pending' } : native;
        // Normalize first; only the original verified payment may supply an action secret.
        new WhopPaymentAdapter({ provider }).normalizePayment(payment);
        await recordAction(row, native); return payment;
      },
      applicationFee: async id => { const saved = await attempt(row); if (id !== saved?.payment_id) conflict(); await ledgerIdentity(row); pin(); return provider.applicationFee(id); }
    };
    const intent = row.engine_input_ciphertext ? vault.open(row.engine_input_ciphertext, `mulch-shopper-command:${row.id}`) : null;
    if (intent && !sameHash(mac('engine-command', intent), row.command_hash)) conflict();
    const adapter = intent?.savedBuyer ? createCustomerUpsellPaymentAdapter({ provider: guarded, env: { PUBLIC_APP_ORIGIN: origin },
      serverAuthorization: { credential: intent.credential, verifyBuyer: async () => {
        // A new quote/POST still requires genuine live buyer proof. Original
        // payment reads after browser expiry use only the sealed original identity.
        const proof = guard ? await serverAuthorization?.verifyBuyer?.() : intent.savedBuyer;
        if (!proof || ['subject','memberId','paymentMethodId','accountId'].some(k => proof[k] !== intent.savedBuyer[k])) conflict();
        return proof;
      } } }) : new WhopPaymentAdapter({ provider: guarded, env: { PUBLIC_APP_ORIGIN: origin } });
    const original = adapter.paymentPayload.bind(adapter);
    // Shopper-only override. Existing merchant adapter and ciphertext remain untouched.
    adapter.paymentPayload = (preparation, quote, calculation) => ({ ...original(preparation, quote, calculation), return_url: checkoutUrl(row.id) });
    return new FeeEngine({ repository, adapter, vault, paymentOperation:operation,paymentBinding:paymentBinding(row,snapshot) });
  }
  async function register(context, snapshot, row, consentId) {
    await repository.transaction(async client => {
      const latest = await models.storeRow(row.owner_id, row.store_id, client, true);
      if (latest.consent !== true || latest.shop_domain !== snapshot.binding.shopDomain) conflict();
      await client.query(`INSERT INTO mulch_fee_stores(id,merchant_id,shop_domain,login_email,country,account_id,product_id)
        VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(id) DO NOTHING`,
      [row.store_id, row.owner_id, snapshot.binding.shopDomain, snapshot.binding.email, snapshot.binding.registeredCountry, row.account_id, row.product_id]);
      const bound = (await client.query('SELECT * FROM mulch_fee_stores WHERE id=$1 FOR UPDATE', [row.store_id])).rows[0];
      if (!bound || bound.merchant_id !== row.owner_id || bound.shop_domain !== snapshot.binding.shopDomain || bound.login_email !== snapshot.binding.email
        || bound.country !== snapshot.binding.registeredCountry || (bound.account_id && bound.account_id !== row.account_id)
        || (bound.product_id && bound.product_id !== row.product_id) || bound.fee_review_required) conflict();
      if (!bound.pending_attempt_id) {
        const consentRow = await client.query('SELECT id FROM mulch_app_consents WHERE id=$1 AND store_id=$2 AND user_id=$3 AND policy_version=$4 FOR SHARE',
          [consentId, row.store_id, row.owner_id, POLICY_VERSION]);
        if (consentRow.rows.length !== 1 || Math.min(context.native.deadline, timestamp(context.binding.expiresAt), timestamp(row.expires_at)) <= Date.now()) conflict();
        await client.query(`UPDATE mulch_fee_stores SET account_id=$2,product_id=$3,access_verified=true,shopify_verified=true,
          store_review_approved=true,provider_verified=true,consent_reference=$4,consent_policy_version=$5,updated_at=clock_timestamp() WHERE id=$1`,
        [row.store_id, row.account_id, row.product_id, String(consentId), POLICY_VERSION]);
      } else if (bound.account_id !== row.account_id || bound.product_id !== row.product_id) conflict();
      // Lifetime, earned rate, review flags and unresolved serialization slot are never reset.
    });
  }
  async function publicState(row, known) {
    const latest = (await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1', [row.id])).rows[0];
    if (!latest) conflict();
    const saved = known ?? await attempt(latest);
    if (saved?.payment_id && typeof completion?.enqueueCheckout === 'function') {
      // Durable work, not a second payment or a Shopify mutation in a GET.
      // The signed provider webhook independently recovers a missed enqueue.
      try { await completion.enqueueCheckout(latest.id); } catch { /* Never turn a captured payment into a false failure. */ }
    }
    let status = saved?.status ?? (timestamp(row.expires_at) <= Date.now() ? 'expired' : 'ready');
    // Only common ledger verified capture + exact collected application fee is success.
    if (status === 'succeeded' && (!saved.counted_at || saved.gross_minor !== String(row.gross_minor) || saved.tax_minor !== String(row.tax_minor)
      || saved.actual_fee_minor !== saved.fee_minor)) status = 'review';
    let action;
    if (['pending', 'submitting', 'unknown'].includes(status) && latest.action_ciphertext) {
      const privateAction = vault.open(latest.action_ciphertext, `mulch-shopper-action:${row.id}`);
      if (privateAction.paymentId === saved?.payment_id) action = { clientSecret: privateAction.clientSecret };
    }
    return { id: row.id, summary: row.summary, status, expiresAt: iso(row.expires_at), ...(action ? { action } : {}) };
  }
  async function get(id, token) {
    const row = await authorize(id, token), snapshot = open(row), saved = await attempt(row);
    if (saved?.payment_id) {
      await ledgerIdentity(row);
      await engine(row, snapshot).reconcile(saved.id); // GET native original payment/fees only; no owner/cart/lease or POST.
    }
    return publicState(row);
  }
  /** Trusted durable queue only. No buyer capability, active browser session,
   * expired catalog lease or fresh charge/token is required to finish an already
   * submitted payment. All provider operations here are original-payment reads.
   */
  async function reconcileCompletion(job) {
    for (const key of ['checkoutId', 'attemptId', 'storeId']) uuid(job?.[key]);
    if (!['whop', 'internal'].includes(job.source) || !/^pay_[A-Za-z0-9]+$/.test(job.paymentId || '')
      || !/^biz_[A-Za-z0-9]+$/.test(job.accountId || '')) conflict();
    await ready();
    const row = (await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1', [job.checkoutId])).rows[0];
    if (!row || row.store_id !== job.storeId || row.account_id !== job.accountId) conflict();
    const snapshot = open(row), saved = await attempt(row);
    if (!saved || saved.id !== job.attemptId || (saved.payment_id && saved.payment_id !== job.paymentId)
      || !sameHash(saved.request_hash, row.command_hash)) conflict();
    await ledgerIdentity(row);
    let failure;
    try {
      const service = engine(row, snapshot);
      if (job.source === 'whop') {
        if (!['payment.succeeded', 'payment.failed'].includes(job.type) || typeof job.id !== 'string') conflict();
        const eventResult = await service.webhook({ id: job.id, type: job.type, kind: job.type === 'payment.succeeded' ? 'succeeded' : 'failed',
          accountId: row.account_id, paymentId: job.paymentId, attemptId: saved.id, storeId: row.store_id });
        if (eventResult?.duplicate) await service.reconcile(saved.id);
      } else {
        if (job.type !== 'mulch.checkout.reconcile' || saved.payment_id !== job.paymentId) conflict();
        await service.reconcile(saved.id);
      }
    } catch (error) { failure = error; }
    const latest = await attempt(row);
    // Capture and collected platform-fee evidence are separate. A delayed fee
    // read must not strand a genuinely paid physical order. The order controller
    // independently refuses changed identities, totals and refunded payments.
    let order = { state: 'not_required' };
    if (latest?.counted_at && typeof orderWriteback?.complete === 'function') order = await orderWriteback.complete(row.id);
    if (failure) throw failure;
    const paymentStatus = latest?.status ?? 'unknown';
    const review = paymentStatus === 'review' || order.state === 'review';
    return { paymentStatus, orderState: order.state, retry: !review && paymentStatus !== 'failed'
      && (paymentStatus !== 'succeeded' || order.state !== 'recorded'),
      ...(review ? { issue: order.state === 'review' ? 'shopify_order_review' : 'payment_fee_review' } : {}) };
  }
  async function pay(id, token, input) {
    object(input, ['confirmationToken'], ['confirmationToken']);
    if (typeof input.confirmationToken !== 'string' || !/^ctok_[A-Za-z0-9]{1,512}$/.test(input.confirmationToken)) fail('invalid_input', 'A one-time card confirmation token is required.');
    return payInternal(id, token, { credential: input.confirmationToken });
  }
  /** Server-only composition hook. Public pay still accepts ONLY a fresh ctok.
   * No browser-selected member/method IDs or merchant session confer authority. */
  async function payWithSavedMethod(id, token, serverAuthorization) {
    object(serverAuthorization, ['credential','verifyBuyer'], ['credential','verifyBuyer']);
    object(serverAuthorization.credential, ['memberId','paymentMethodId','offSession'], ['memberId','paymentMethodId','offSession']);
    if (serverAuthorization.credential.offSession !== false || typeof serverAuthorization.verifyBuyer !== 'function'
      || !/^mber_[A-Za-z0-9]{1,100}$/.test(serverAuthorization.credential.memberId || '')
      || !/^payt_[A-Za-z0-9]{1,100}$/.test(serverAuthorization.credential.paymentMethodId || '')) conflict();
    return payInternal(id, token, serverAuthorization);
  }
  async function payInternal(id, token, serverAuthorization) {
    const credential = serverAuthorization.credential;
    let row = await authorize(id, token); const snapshot = open(row); let saved = await attempt(row);
    if (!saved?.payment_id && orderAddressVersion(snapshot.config) !== ORDER_ADDRESS_VERSION) {
      // Never upgrade sealed originals or replay an uncertain legacy POST.
      // Submitted originals retain their markers and signed-webhook/read-only
      // reconciliation; only genuinely unsubmitted carts may be replaced.
      if (saved?.first_submit_at || saved?.counted_at) return publicState(row);
      fail('shopper_fresh_cart_required', 'This unsubmitted cart uses an older address format. Create a fresh cart before paying; no payment was submitted.', 409);
    }
    let intent;
    if (row.engine_input_ciphertext) {
      intent = vault.open(row.engine_input_ciphertext, `mulch-shopper-command:${id}`);
      if (!sameHash(mac('payment-credential', intent.credential), mac('payment-credential', credential)) || !sameHash(mac('engine-command', intent), row.command_hash)) conflict();
    }
    if (saved?.payment_id) { await engine(row, snapshot).reconcile(saved.id); return publicState(row); }
    if (saved && !['quoting', 'prepared', 'unknown', 'submitting'].includes(saved.status)) return publicState(row);
    if (timestamp(row.expires_at) <= Date.now()) expired();
    let operation = paymentOperation(snapshot.config);
    if (repository.paymentAuthorization && operation === 'one_time') {
      // An initial subscription may have originated as an ordinary cart. Its
      // actual durable enrollment, never a browser field, determines scope.
      const enrolled = await pool.query('SELECT id FROM mulch_customer_subscriptions WHERE initial_checkout_id=$1 AND store_id=$2 LIMIT 1',[row.id,row.store_id]);
      if (enrolled.rows.length) operation = 'subscription';
    }
    return authority.withStore(row.store_id, async context => {
      validContext(context);
      const scopedAuthorization = typeof credential === 'object' ? { ...serverAuthorization,
        verifyBuyer: () => serverAuthorization.verifyBuyer(context) } : serverAuthorization;
      const consentId = await current(context, snapshot, row, {operation,skipInitialAssert:true,...(saved ? {attemptId:saved.id} : {})});
      // A refused fresh token must not occupy the permanent command. Existing
      // attempts retain their exact command/key and never re-read a consumed token.
      let tokenProof;
      if (!saved && typeof credential === 'string') {
        pin(); tokenProof = await provider.verifyToken(credential, row.account_id, snapshot.cart.billingAddress, context.native.deadline);
      }
      // Recheck authority after token/buyer I/O and before sealing, using the same
      // bounded guard budget as before. Quote/POST guards remain unchanged.
      const guard = async stage => {
        const consent = await current(context, snapshot, row, { readCatalog: stage === 'payment-post',operation,
          ...(repository.paymentAuthorization ? {attemptId:(await attempt(row))?.id} : {}) });
        if (typeof credential === 'object') await scopedAuthorization.verifyBuyer();
        return consent;
      };
      let guarded = false;
      if (!intent) {
        let savedBuyer;
        if (typeof credential === 'object') {
          const proof = await scopedAuthorization.verifyBuyer();
          if (!proof || !/^user_[A-Za-z0-9]{1,100}$/.test(proof.subject || '') || proof.accountId !== row.account_id
            || proof.memberId !== credential.memberId || proof.paymentMethodId !== credential.paymentMethodId) conflict();
          savedBuyer = Object.fromEntries(['subject','memberId','paymentMethodId','accountId'].map(k => [k,proof[k]]));
          if (proof.methodVersion !== undefined) {
            if (proof.methodVersion !== 0) conflict();
            savedBuyer.methodVersion = 0;
          }
        }
        intent = { credential, ...(savedBuyer ? { savedBuyer } : {}), orderReference: `mulch-checkout:${id}`, priceMinor: snapshot.cart.priceMinor,
          expectedGrossMinor: snapshot.cart.grossMinor, expectedTaxMinor: snapshot.cart.taxMinor, taxTreatment: snapshot.cart.overrideTaxType,
          billingAddress: snapshot.cart.billingAddress, shippingAddress: snapshot.cart.shippingAddress };
        row = await transaction(async client => {
          const locked = (await client.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1 FOR UPDATE', [id])).rows[0];
          if (!locked || locked.snapshot_ciphertext !== row.snapshot_ciphertext || locked.request_hash !== row.request_hash
            || locked.capability_hash !== row.capability_hash || iso(locked.capability_expires_at) !== iso(row.capability_expires_at)) conflict();
          open(locked);
          const hash = mac('engine-command', intent);
          if (locked.engine_input_ciphertext) {
            if (!sameHash(locked.command_hash, hash)) conflict();
            const original = vault.open(locked.engine_input_ciphertext, `mulch-shopper-command:${id}`);
            if (!sameHash(mac('engine-command', original), locked.command_hash)) conflict();
            return locked;
          }
          // A lock wait cannot extend token, cart, capability or owner authority.
          // Never attach a replacement to an inconsistent historical attempt.
          if (await attempt(locked, client)) conflict();
          await guard(); guarded = true;
          validContext(context);
          if (Math.min(context.native.deadline, timestamp(context.binding.expiresAt), timestamp(snapshot.review.expires_at),
            timestamp(locked.expires_at), timestamp(locked.capability_expires_at)) <= Date.now()) expired();
          if (tokenProof?.expiresAt !== undefined && (!Number.isFinite(timestamp(tokenProof.expiresAt))
            || timestamp(tokenProof.expiresAt) <= Date.now())) fail('shopper_token_invalid', 'The buyer confirmation token expired before command sealing. No payment was submitted.', 409);
          const encrypted = vault.seal(intent, `mulch-shopper-command:${id}`);
          await client.query('UPDATE mulch_shopper_checkouts SET engine_input_ciphertext=$2,command_hash=$3,updated_at=clock_timestamp() WHERE id=$1', [id, encrypted, hash]);
          return { ...locked, engine_input_ciphertext: encrypted, command_hash: hash };
        });
      }
      if (!guarded) await guard();
      await register(context, snapshot, row, consentId);
      saved = await attempt(row);
      // A concurrent same-command winner may already have submitted or finished.
      // Recover only that original; do not prepare or POST another payment.
      if (saved?.payment_id) { await engine(row, snapshot).reconcile(saved.id); return publicState(row); }
      if (saved && !['quoting', 'prepared', 'unknown', 'submitting'].includes(saved.status)) return publicState(row);
      // Re-read the catalog/product at entry and immediately before POST. Every
      // quote still brackets current owner/account/review/consent/expiry checks.
      // This uses at most 16 scoped native reads, matching checkout authority's
      // bounded query budget rather than disabling its ownership guards.
      await engine(row, snapshot, guard, scopedAuthorization,operation).charge(row.store_id, `mulch-checkout-${id}`, intent, { requestHash: row.command_hash });
      return publicState(row);
    });
  }
  async function chargeForMerchant(session, storeRow, input) {
    object(input, ['checkoutId', 'confirmationToken'], ['checkoutId', 'confirmationToken']);
    uuid(input.checkoutId);
    if (session?.user?.id !== storeRow.owner_id) conflict();
    await ready();
    const row = (await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1 AND store_id=$2', [input.checkoutId, storeRow.id])).rows[0];
    if (!row || row.store_id !== storeRow.id || row.owner_id !== storeRow.owner_id) conflict();
    // Internal authorization does not expose or manufacture a buyer session. All
    // charge/retry guards and the HMAC command are the SAME path as buyer pay.
    await pay(row.id, capability(row.id), { confirmationToken: input.confirmationToken });
    const saved = await attempt(row.engine_input_ciphertext ? row : (await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1', [row.id])).rows[0]);
    if (!saved) conflict();
    return publicAttempt(saved); // No buyer capability, address or 3DS secret to merchants.
  }
  const checkoutAdapter = Object.freeze({ async resolve(session, storeRow, id) {
    uuid(id); await ready();
    if (session?.user?.id !== storeRow.owner_id) conflict();
    const row = (await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1 AND store_id=$2', [id, storeRow.id])).rows[0];
    if (!row || row.owner_id !== storeRow.owner_id) conflict();
    const { reviewId: _reviewId, ...cart } = open(row).cart;
    return cart;
  } });
  async function storeInfo(storeId) {
    uuid(storeId);
    const row = (await pool.query('SELECT name FROM mulch_app_stores WHERE id=$1', [storeId])).rows[0];
    if (!row) fail('not_found', 'Store not found.', 404);
    const installed = await schemaReady(pool);
    let available = false;
    if (configured && installed) { try {
      pin();
      if (repository.paymentAuthorization) await repository.paymentAuthorization.assertAllowed({storeId,operation:'one_time'});
      available = true;
    } catch { /* Honest blocked status; never activate a provider. */ } }
    // Public status never reveals account, owner, email or claims untested activation.
    return { storeName: row.name, sourceImplemented: true, paymentsEnabled: available, schemaReady: installed,
      message: available ? 'Checkout is configured; each cart still requires current store, catalog, tax and shipping verification.'
        : 'Shopper payments are blocked until explicit production configuration, review and schema installation are complete.' };
  }
  async function rateLimit(bucket, limit = 30, seconds = 60) {
    await ready(); text(bucket, 'Rate bucket', 1000); integer(limit, 'Rate limit', 1, 10000); integer(seconds, 'Rate window', 1, 86400);
    const window = Math.floor(Date.now() / (seconds * 1000));
    const found = (await pool.query(`INSERT INTO mulch_shopper_rate_limits(key_hash,window_start,hits,expires_at) VALUES($1,$2,1,$3)
      ON CONFLICT(key_hash,window_start) DO UPDATE SET hits=mulch_shopper_rate_limits.hits+1 RETURNING hits`,
    [mac('rate-limit', bucket), window, new Date((window + 2) * seconds * 1000).toISOString()])).rows[0];
    if (!found || found.hits > limit) fail('rate_limited', 'Too many checkout requests. Try again later.', 429);
  }
  return Object.freeze({ configured, storeInfo, create, createWithOffer, createForSubscription, quoteForSubscription, authorize, get, pay, payWithSavedMethod, chargeForMerchant, checkoutAdapter, rateLimit, reconcileCompletion, schemaReady: () => schemaReady(pool) });
}
export default createShopperCheckout;
