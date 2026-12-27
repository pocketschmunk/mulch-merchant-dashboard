import { createHmac, timingSafeEqual } from 'node:crypto';
import { Vault } from '@mulch/merchant-fees/src/vault.js';
import { API_VERSION_DATE } from '@mulch/merchant-fees/src/whop.js';
import { MERCHANT_WHOP_PARENT } from './merchant-whop.js';
import { discountedGoodsMinor } from './shopper-offer-pricing.js';
import { shopifyProvinceCode } from './shopify-address-regions.js';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const VARIANT = /^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]{0,19}$/;
const canonical = value => value && typeof value === 'object' ? (Array.isArray(value) ? value.map(canonical)
  : Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))) : value;
const iso = value => value instanceof Date ? value.toISOString() : value;
const ORDER_ISSUES = new Set(['capture_pending','capture_review','identity_mismatch','snapshot_mismatch','refund_review',
  'native_access_unavailable','native_lookup_unavailable','native_lookup_ambiguous','native_proof_mismatch',
  'native_outcome_unknown','native_rejected','development_store_blocked','native_identity_mismatch']);
const ownedOrderIssues = new WeakMap();
/** Server-owned classification only: no message, cause, provider body or customer payload input. */
export class ShopperOrderIssue extends Error {
  constructor(code) {
    if (!ORDER_ISSUES.has(code)) throw new TypeError('Use a recognized shopper order issue.');
    super('Shopper order requires reconciliation.');
    Object.defineProperty(this, 'orderIssue', { value: code, enumerable: true });
    ownedOrderIssues.set(this, code);
  }
}
export function orderIssue(code) { return new ShopperOrderIssue(code); }
/** Reconstruct the closed classification, never propagate even a branded error's raw fields. */
export function safeOrderIssue(error) {
  const code = ownedOrderIssues.get(error);
  return code ? orderIssue(code) : null;
}
function check(ok, code = 'snapshot_mismatch') { if (!ok) throw orderIssue(code); }
function cents(value) { check(typeof value === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(value)); return BigInt(value); }
export function orderDecimal(value) { const amount = cents(value); return `${amount / 100n}.${String(amount % 100n).padStart(2, '0')}`; }
const money = value => ({ shopMoney: { amount: orderDecimal(value), currencyCode: 'USD' } });
export const checkoutTag = id => `mulch-checkout-${id}`;
export function snapshotMac(key, domain, value) {
  return createHmac('sha256', Buffer.from(key, 'hex')).update(`mulch-shopper-v1:${domain}\0`)
    .update(typeof value === 'string' ? value : JSON.stringify(canonical(value))).digest('hex');
}
const sameHash = (a, b) => typeof a === 'string' && typeof b === 'string' && /^[a-f0-9]{64}$/.test(a)
  && /^[a-f0-9]{64}$/.test(b) && timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
function validAddress(value) {
  check(value && /^[A-Z]{2}$/.test(value.country));
  for (const key of ['state','postal_code','city','line1']) check(typeof value[key] === 'string' && (key === 'state' || value[key].length > 0) && value[key].length <= 250);
  check(value.line2 === undefined || typeof value.line2 === 'string' && value.line2.length <= 250);
  check(!Object.values(value).some(v => typeof v !== 'string' || /[\p{Cc}\p{Cf}]/u.test(v)));
}
export const ORDER_ADDRESS_VERSION = 2;
/** Absence means the immutable legacy mapping, never an implicit upgrade. */
export function orderAddressVersion(config) {
  check(config && typeof config === 'object' && !Array.isArray(config));
  const version = Object.hasOwn(config, 'orderAddressVersion') ? config.orderAddressVersion : 1;
  check(version === 1 || version === ORDER_ADDRESS_VERSION);
  return version;
}
function address(value, name, version) {
  validAddress(value);
  // Shopify can silently omit addresses whose lastName is empty. Keep every
  // name token without inventing a surname; a mononym belongs in lastName.
  const tokens = version === ORDER_ADDRESS_VERSION ? name.trim().split(/\s+/u) : null;
  if (tokens) check(tokens[0].length > 0);
  return { firstName: tokens ? tokens.slice(0, -1).join(' ') : name, lastName: tokens ? tokens.at(-1) : '', address1: value.line1, address2: value.line2 ?? '', city: value.city,
    provinceCode: tokens ? shopifyProvinceCode(value.country, value.state) : value.state, zip: value.postal_code, countryCode: value.country };
}
/** Only durable counted capture from the common engine is proof. No browser/event amounts. */
export function verifyCapturedCheckout(row, attempt, store) {
  check(row && UUID.test(row.id) && UUID.test(row.store_id) && UUID.test(row.owner_id), 'identity_mismatch');
  check(row.provider === 'whop' && row.environment === 'production' && row.parent_account_id === MERCHANT_WHOP_PARENT
    && row.api_date === API_VERSION_DATE && row.payload_version === 1, 'identity_mismatch');
  if (!attempt) throw orderIssue('capture_pending');
  check(UUID.test(attempt.id) && attempt.store_id === row.store_id && attempt.command_key === `mulch-checkout-${row.id}`
    && attempt.order_reference === `mulch-checkout:${row.id}` && sameHash(attempt.request_hash, row.command_hash)
    && /^pay_[A-Za-z0-9]{1,100}$/.test(attempt.payment_id || '') && /^pq_[A-Za-z0-9]{1,100}$/.test(attempt.quote_id || ''), 'identity_mismatch');
  check(store && store.id === row.store_id && store.merchant_id === row.owner_id && store.account_id === row.account_id
    && store.product_id === row.product_id, 'identity_mismatch');
  if (!attempt.counted_at) throw orderIssue('capture_pending');
  check(Number.isFinite(Date.parse(iso(attempt.counted_at))) && Date.parse(iso(attempt.counted_at)) <= Date.now(), 'capture_review');
  check(['pending','succeeded','review'].includes(attempt.status) && (!attempt.issue || attempt.issue === 'application_fee_collection_mismatch')
    && (attempt.status !== 'review' || attempt.issue === 'application_fee_collection_mismatch'), 'capture_review');
  check(attempt.gross_minor === String(row.gross_minor) && attempt.tax_minor === String(row.tax_minor), 'capture_review');
  if (cents(String(attempt.refunded_minor)) !== 0n) throw orderIssue('refund_review');
  return { checkoutId: row.id, attemptId: attempt.id, paymentId: attempt.payment_id, storeId: row.store_id, ownerId: row.owner_id,
    shopDomain: store.shop_domain, shopId: row.shop_id, accountId: row.account_id };
}
/** Opens only the already encrypted checkout snapshot; never opens card/action/command payloads. */
export function openOrderSnapshot(row, key) {
  try {
    const snapshot = new Vault(key).open(row.snapshot_ciphertext, `mulch-shopper-snapshot:${row.id}`);
    const { cart, binding, catalog, review, config, input } = snapshot;
    check(cart && binding && catalog && review && config && input);
    orderAddressVersion(config);
    for (const [field, column] of Object.entries({ id:'id',storeId:'store_id',ownerId:'owner_id',accountId:'account_id',productId:'product_id',shopId:'shop_id',reviewId:'review_id' })) check(cart[field] === row[column]);
    check(cart.parentAccountId === row.parent_account_id && cart.currency === 'usd' && cart.overrideTaxType === row.tax_mode
      && ['inclusive','exclusive'].includes(row.tax_mode) && cart.expiresAt === iso(row.expires_at));
    for (const [field,column] of Object.entries({priceMinor:'price_minor',grossMinor:'gross_minor',taxMinor:'tax_minor'})) check(cart[field] === String(row[column]));
    for (const [domain,value] of Object.entries({ binding, review, catalog, config })) check(sameHash(snapshotMac(key,domain,value),row[domain === 'catalog' ? 'cart_hash' : `${domain}_hash`]));
    check(binding.storeId === row.store_id && binding.ownerId === row.owner_id && binding.shopId === row.shop_id
      && binding.shopDomain === cart.shopDomain && binding.accountId === row.account_id && binding.parentAccountId === row.parent_account_id);
    check(catalog.shop.id === row.shop_id && catalog.shop.domain === binding.shopDomain && catalog.shop.currency === 'USD'
      && catalog.shop.taxesIncluded === (row.tax_mode === 'inclusive') && typeof catalog.shop.taxShipping === 'boolean');
    check(review.id === row.review_id && review.store_id === row.store_id && review.owner_id === row.owner_id
      && review.account_id === row.account_id && review.shop_id === row.shop_id && review.shop_domain === binding.shopDomain
      && review.product_id === row.product_id && review.tax_mode === row.tax_mode);
    check(same(input.items,catalog.items) && same(input.billing.address,cart.billingAddress) && same(input.shippingAddress,cart.shippingAddress));
    check(Array.isArray(input.items) && input.items.length >= 1 && input.items.length <= 10 && Array.isArray(catalog.variants));
    const seen = new Set(); let goods = 0n;
    for (const item of input.items) {
      check(VARIANT.test(item.variantId) && !seen.has(item.variantId) && Number.isSafeInteger(item.quantity) && item.quantity >= 1 && item.quantity <= 20);
      seen.add(item.variantId);
      const variants = catalog.variants.filter(v => v.id === item.variantId);
      check(variants.length === 1 && review.allowed_variants.includes(item.variantId));
      check(cents(variants[0].priceMinor) > 0n); goods += cents(variants[0].priceMinor) * BigInt(item.quantity);
    }
    let discountMinor = '0';
    if (config.offerPricing) {
      const pricing = config.offerPricing;
      check(UUID.test(pricing.offerId) && Number.isSafeInteger(pricing.offerVersion) && pricing.offerVersion > 0
        && ['subscription-rule','offer','cancel-flow'].includes(pricing.kind) && Number.isSafeInteger(pricing.basisPoints)
        && pricing.basisPoints >= 0 && pricing.basisPoints <= 10000);
      if (pricing.kind === 'cancel-flow') check(UUID.test(pricing.retentionAgreementId) && UUID.test(pricing.retentionQuoteId)
        && UUID.test(pricing.subscriptionId) && /^[a-f0-9]{64}$/.test(pricing.retentionTermsHash)
        && Number.isSafeInteger(pricing.cycleNumber) && pricing.cycleNumber >= 1 && pricing.cycleNumber <= 120);
      check(catalog.variants.filter(v => input.items.some(i => i.variantId === v.id)).every(v => v.productId === pricing.productId));
      const adjusted = discountedGoodsMinor(goods.toString(), pricing.basisPoints);
      check(adjusted.originalGoodsMinor === pricing.originalGoodsMinor && adjusted.discountMinor === pricing.discountMinor
        && adjusted.goodsMinor === pricing.goodsMinor);
      discountMinor = adjusted.discountMinor;
      goods = cents(adjusted.goodsMinor);
    }
    const shipping = config.shipping;
    check(shipping.id === review.shipping_resource_id && shipping.version === review.shipping_version && shipping.config.currency === 'usd');
    const zones = shipping.config.zones.filter(z => z.country === input.shippingAddress.country); check(zones.length === 1);
    const zone = zones[0], rate = cents(zone.rateMinor), free = cents(zone.freeOverMinor);
    const shippingMinor = free > 0n && goods >= free ? 0n : rate;
    check(shippingMinor === 0n || catalog.shop.taxShipping === true);
    const price = cents(cart.priceMinor), gross = cents(cart.grossMinor), tax = cents(cart.taxMinor);
    check(goods + shippingMinor === price && price > 0n && tax <= gross
      && gross === price + (row.tax_mode === 'exclusive' ? tax : 0n));
    check(input.billing && typeof input.billing.name === 'string' && input.billing.name.length > 0 && input.billing.name.length <= 250
      && typeof input.billing.email === 'string' && input.billing.email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.billing.email)
      && !/[\p{Cc}\p{Cf}]/u.test(input.billing.name + input.billing.email));
    validAddress(input.billing.address); validAddress(input.shippingAddress);
    if (config.delivery) deliveryAttributes(config.delivery);
    return { ...snapshot, goodsMinor: goods.toString(), discountMinor, shippingMinor: shippingMinor.toString() };
  } catch { throw orderIssue('snapshot_mismatch'); }
}
function deliveryAttributes(value) {
  check(value && UUID.test(value.subscriptionId) && UUID.test(value.deliveryId)
    && Number.isSafeInteger(value.cycleNumber) && value.cycleNumber >= 1 && value.cycleNumber <= 120
    && Number.isSafeInteger(value.deliveryVersion) && value.deliveryVersion >= 1
    && typeof value.requestedDeliveryAt === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.requestedDeliveryAt)
    && Number.isFinite(Date.parse(value.requestedDeliveryAt)) && new Date(value.requestedDeliveryAt).toISOString() === value.requestedDeliveryAt);
  return { mulch_delivery_id: value.deliveryId, mulch_delivery_version: String(value.deliveryVersion),
    mulch_subscription_id: value.subscriptionId, mulch_subscription_cycle: String(value.cycleNumber),
    mulch_requested_delivery_at: value.requestedDeliveryAt };
}
/** Required Decimal rate is the aggregate effective rate, not a jurisdiction claim. */
function effectiveRate(tax, base) {
  if (tax === 0n) return '0'; check(base > 0n);
  const scale = 10n ** 18n, rounded = (tax * scale + base / 2n) / base;
  return `${rounded / scale}.${String(rounded % scale).padStart(18,'0')}`.replace(/0+$/,'').replace(/\.$/,'');
}
export function buildShopperOrderPayload(row, attempt, snapshot) {
  const { input, catalog, cart, shippingMinor } = snapshot;
  const addressVersion = orderAddressVersion(snapshot.config);
  const tax = cents(cart.taxMinor), price = cents(cart.priceMinor);
  const attrs = { mulch_checkout_id:row.id,mulch_attempt_id:attempt.id,mulch_payment_id:attempt.payment_id,
    mulch_store_id:row.store_id,mulch_account_id:row.account_id,mulch_shop_id:row.shop_id,mulch_quote_id:attempt.quote_id };
  if (snapshot.config.delivery) Object.assign(attrs, deliveryAttributes(snapshot.config.delivery));
  const discount = cents(snapshot.discountMinor ?? '0');
  return { order: {
    currency:'USD', presentmentCurrency:'USD', test:false, sourceIdentifier:`mulch-checkout:${row.id}`,
    tags:[checkoutTag(row.id)], customAttributes:Object.entries(attrs).map(([key,value]) => ({key,value})),
    email:input.billing.email, billingAddress:address(input.billing.address,input.billing.name,addressVersion),
    shippingAddress:address(input.shippingAddress,input.billing.name,addressVersion), taxesIncluded:row.tax_mode === 'inclusive',
    lineItems:input.items.map(item => ({variantId:item.variantId,quantity:item.quantity,requiresShipping:true,taxable:true,
      priceSet:money(catalog.variants.find(v => v.id === item.variantId).priceMinor)})),
    ...(discount > 0n ? { discountCode: { itemFixedDiscountCode: { code: `Mulch-${snapshot.config.offerPricing.offerId}-v${snapshot.config.offerPricing.offerVersion}`,
      amountSet: money(discount.toString()) } } } : {}),
    shippingLines:[{title:'Shipping',code:'mulch-frozen-shipping',priceSet:money(shippingMinor)}],
    taxLines:tax === 0n ? [] : [{title:'Captured tax',rate:effectiveRate(tax,price - (row.tax_mode === 'inclusive' ? tax : 0n)),priceSet:money(cart.taxMinor)}],
    transactions:[{kind:'SALE',status:'SUCCESS',gateway:'Whop',authorizationCode:attempt.payment_id,test:false,
      amountSet:money(cart.grossMinor),processedAt:iso(attempt.counted_at)}]
  }, options:{inventoryBehaviour:'DECREMENT_OBEYING_POLICY',sendReceipt:false,sendFulfillmentReceipt:false} };
}
export const SHOPPER_ORDER_FIELDS = `id name sourceIdentifier tags customAttributes { key value }
  test cancelledAt displayFinancialStatus taxesIncluded currencyCode email
  billingAddress { firstName lastName address1 address2 city provinceCode zip countryCodeV2 }
  shippingAddress { firstName lastName address1 address2 city provinceCode zip countryCodeV2 }
  totalPriceSet { shopMoney { amount currencyCode } } totalTaxSet { shopMoney { amount currencyCode } }
  currentTotalPriceSet { shopMoney { amount currencyCode } } currentTotalTaxSet { shopMoney { amount currencyCode } }
  totalDiscountsSet { shopMoney { amount currencyCode } } totalOutstandingSet { shopMoney { amount currencyCode } }
  totalReceivedSet { shopMoney { amount currencyCode } } totalRefundedSet { shopMoney { amount currencyCode } }
  lineItems(first: 11) { pageInfo { hasNextPage } nodes { variant { id } quantity currentQuantity requiresShipping taxable
    originalUnitPriceSet { shopMoney { amount currencyCode } } } }
  shippingLines(first: 2) { pageInfo { hasNextPage } nodes { code originalPriceSet { shopMoney { amount currencyCode } } } }
  transactions(first: 2) { id kind status gateway authorizationCode test amountSet { shopMoney { amount currencyCode } } }
  transactionsCount { count precision }`;
export const SHOPPER_ORDER_LOOKUP = `query MulchShopperPaidOrder($query: String!) {
  shop { id myshopifyDomain plan { partnerDevelopment } }
  orders(first: 2, query: $query) { pageInfo { hasNextPage } nodes { ${SHOPPER_ORDER_FIELDS} } }
}`;
function nativeCents(set) {
  check(set?.shopMoney?.currencyCode === 'USD' && typeof set.shopMoney.amount === 'string', 'native_proof_mismatch');
  const match = /^(0|[1-9][0-9]{0,15})(?:\.([0-9]+))?$/.exec(set.shopMoney.amount);
  check(match && !(match[2] || '').slice(2).match(/[1-9]/), 'native_proof_mismatch');
  return BigInt(match[1]) * 100n + BigInt(((match[2] || '') + '00').slice(0,2));
}
export function verifyNativeOrder(order, payload) {
  try {
    const expected = payload.order;
    check(/^gid:\/\/shopify\/Order\/[1-9][0-9]*$/.test(order?.id || ''), 'native_proof_mismatch');
    check(order.sourceIdentifier === expected.sourceIdentifier && order.test === false && order.cancelledAt === null
      && order.displayFinancialStatus === 'PAID' && order.taxesIncluded === expected.taxesIncluded && order.currencyCode === 'USD', 'native_proof_mismatch');
    check(Array.isArray(order.tags) && order.tags.includes(expected.tags[0]) && Array.isArray(order.customAttributes), 'native_proof_mismatch');
    for (const attribute of expected.customAttributes) {
      const matches = order.customAttributes.filter(a => a.key === attribute.key);
      check(matches.length === 1 && matches[0].value === attribute.value, 'native_proof_mismatch');
    }
    check(order.email === expected.email, 'native_proof_mismatch');
    for (const key of ['billingAddress','shippingAddress']) {
      const supplied = order[key], target = expected[key]; check(supplied, 'native_proof_mismatch');
      for (const field of ['firstName','lastName','address1','address2','city','provinceCode','zip']) check((supplied[field] ?? '') === target[field], 'native_proof_mismatch');
      check(supplied.countryCodeV2 === target.countryCode, 'native_proof_mismatch');
    }
    const gross = nativeCents(expected.transactions[0].amountSet), tax = expected.taxLines.reduce((sum,t) => sum + nativeCents(t.priceSet),0n);
    const discount = expected.discountCode?.itemFixedDiscountCode ? nativeCents(expected.discountCode.itemFixedDiscountCode.amountSet) : 0n;
    for (const [field,amount] of Object.entries({totalPriceSet:gross,currentTotalPriceSet:gross,totalTaxSet:tax,currentTotalTaxSet:tax,
      totalDiscountsSet:discount,totalOutstandingSet:0n,totalReceivedSet:gross,totalRefundedSet:0n})) check(nativeCents(order[field]) === amount, 'native_proof_mismatch');
    check(order.lineItems?.pageInfo?.hasNextPage === false && Array.isArray(order.lineItems.nodes)
      && order.lineItems.nodes.length === expected.lineItems.length, 'native_proof_mismatch');
    for (const line of expected.lineItems) {
      const matches = order.lineItems.nodes.filter(l => l.variant?.id === line.variantId);
      check(matches.length === 1 && matches[0].quantity === line.quantity && matches[0].currentQuantity === line.quantity
        && matches[0].requiresShipping === true && matches[0].taxable === true
        && nativeCents(matches[0].originalUnitPriceSet) === nativeCents(line.priceSet), 'native_proof_mismatch');
    }
    check(order.shippingLines?.pageInfo?.hasNextPage === false && Array.isArray(order.shippingLines.nodes)
      && order.shippingLines.nodes.length === 1 && order.shippingLines.nodes[0].code === expected.shippingLines[0].code
      && nativeCents(order.shippingLines.nodes[0].originalPriceSet) === nativeCents(expected.shippingLines[0].priceSet), 'native_proof_mismatch');
    check(order.transactionsCount?.count === 1 && order.transactionsCount.precision === 'EXACT'
      && Array.isArray(order.transactions) && order.transactions.length === 1, 'native_proof_mismatch');
    const transaction = order.transactions[0];
    check(/^gid:\/\/shopify\/OrderTransaction\/[1-9][0-9]*$/.test(transaction.id || '') && transaction.kind === 'SALE'
      && transaction.status === 'SUCCESS' && transaction.gateway === 'Whop' && transaction.test === false
      && transaction.authorizationCode === expected.transactions[0].authorizationCode && nativeCents(transaction.amountSet) === gross, 'native_proof_mismatch');
    return {shopifyOrderId:order.id,...(/^#[0-9]{1,30}$/.test(order.name || '') ? {shopifyOrderName:order.name} : {})};
  } catch { throw orderIssue('native_proof_mismatch'); }
}
