import { createHash } from 'node:crypto';
import { AppError } from './security.js';
import { nativeShopifyDiagnostic, safeShopifyDiagnostic, safeOrderValidationMessage } from './sandbox-shopify-diagnostics.js';

export const SANDBOX_CART_CONTRACT = Object.freeze({
  shop: 'mulch-integration-test.myshopify.com', shopId: 'gid://shopify/Shop/84411351291',
  apiVersion: '2026-10', currencyCode: 'USD', gateway: 'mulch_whop_sandbox_external',
  maxLines: 10, maxQuantity: 20, maxGrossCents: 50000,
});
// Explicit fictional fixture, not a customer address. Parent approval is required before use.
export const SANDBOX_CART_TEST_DESTINATION = Object.freeze({
  address1: '123 Sandbox Test Street', city: 'Beverly Hills', provinceCode: 'CA', countryCode: 'US', zip: '90210',
});
// Shopify orderCreate can silently omit an address without lastName. Never accept a caller-supplied name.
export const SANDBOX_CART_TEST_RECIPIENT_LAST_NAME = 'Sandbox Test';
const C = SANDBOX_CART_CONTRACT;
const MARKER = 'mulch-whop-sandbox-cart';
const MAX_BYTES = 256 * 1024;
const MESSAGES = Object.freeze({
  sandbox_shopify_input_invalid: 'The bounded sandbox cart input is invalid.',
  sandbox_shopify_identity_invalid: 'The exact sandbox Shopify identity and USD currency could not be verified.',
  sandbox_shopify_scope_required: 'The required native sandbox Shopify scope is missing.',
  sandbox_shopify_deadline: 'The bounded sandbox Shopify deadline was reached.',
  sandbox_shopify_unavailable: 'The native sandbox Shopify response could not be verified.',
  sandbox_shopify_rejected: 'Shopify rejected the TEST order. No creation is implied.',
  sandbox_shopify_uncertain: 'The TEST order outcome is uncertain. Reconcile; do not resend the mutation.',
  sandbox_shopify_duplicate: 'Multiple native orders match this sandbox cart reference. Stop for review.',
  sandbox_shopify_conflict: 'A matching native order conflicts with the sandbox cart snapshot. Stop for review.',
  sandbox_cart_quote_invalid: 'The native quote snapshot or exact totals could not be verified.',
  sandbox_cart_variant_unavailable: 'A selected native variant is unavailable or outside this sandbox contract.',
  sandbox_cart_discount_invalid: 'A requested discount was not applied exactly by Shopify.',
  sandbox_cart_shipping_invalid: 'The selected native shipping rate could not be verified.',
  sandbox_cart_unsupported: 'This native discount, tax or bundle shape cannot be faithfully mapped to a TEST order.',
});
function err(code, details) {
  return new AppError(code, MESSAGES[code], code === 'sandbox_shopify_input_invalid' ? 400
    : ['sandbox_shopify_unavailable', 'sandbox_shopify_deadline'].includes(code) ? 503
      : code === 'sandbox_shopify_rejected' || code.startsWith('sandbox_cart_') ? 422 : 409, details);
}
function fail(code, details) { throw err(code, details); }
function plain(v) { return v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype; }
function fields(v, keys, code = 'sandbox_shopify_input_invalid') {
  if (!plain(v) || Object.keys(v).length !== keys.length || keys.some(k => !Object.hasOwn(v, k))) fail(code);
  return v;
}
function text(v, max = 255, code = 'sandbox_cart_quote_invalid') {
  if (typeof v !== 'string' || !v.trim() || v.length > max || /[\x00-\x1f\x7f<>]/.test(v)) fail(code);
  return v.trim();
}
function nullableText(v, max = 255) { return v === null ? null : text(v, max); }
function gid(v, type, code = 'sandbox_cart_quote_invalid') {
  if (typeof v !== 'string' || !new RegExp(`^gid://shopify/${type}/[1-9][0-9]{0,31}$`).test(v)) fail(code);
  return v;
}
function cents(v, code = 'sandbox_cart_quote_invalid') {
  if (typeof v !== 'string' || !/^(?:0|[1-9][0-9]{0,7})(?:\.[0-9]{1,8})?$/.test(v)) fail(code);
  const [whole, fraction = ''] = v.split('.');
  if (/[1-9]/.test(fraction.slice(2))) fail(code);
  const n = Number(whole) * 100 + Number(fraction.slice(0, 2).padEnd(2, '0'));
  if (!Number.isSafeInteger(n)) fail(code);
  return n;
}
function amount(n) { if (!Number.isSafeInteger(n) || n < 0) fail('sandbox_cart_quote_invalid'); return `${Math.floor(n / 100)}.${String(n % 100).padStart(2, '0')}`; }
function money(v) { if (!plain(v) || v.currencyCode !== 'USD') fail('sandbox_cart_quote_invalid'); return cents(v.amount); }
function bag(v) {
  const n = money(v?.shopMoney);
  if (money(v?.presentmentMoney) !== n) fail('sandbox_cart_quote_invalid');
  return n;
}
function moneyBag(v) { return { shopMoney: { amount: v, currencyCode: 'USD' }, presentmentMoney: { amount: v, currencyCode: 'USD' } }; }
function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function contextInput(v) {
  fields(v, ['shop', 'shopId', 'token', 'deadline']);
  if (v.shop !== C.shop || v.shopId !== C.shopId || typeof v.token !== 'string' || !/^[\x21-\x7e]{1,4096}$/.test(v.token)
    || !Number.isSafeInteger(v.deadline)) fail('sandbox_shopify_input_invalid');
  if (v.deadline <= Date.now()) fail('sandbox_shopify_deadline');
  return { ...v, deadline: Math.min(v.deadline, Date.now() + 30000) };
}
function destinationInput(v) {
  if (v === null) return null;
  fields(v, ['address1', 'city', 'provinceCode', 'countryCode', 'zip']);
  const out = { address1: text(v.address1, 120, 'sandbox_shopify_input_invalid'), city: text(v.city, 80, 'sandbox_shopify_input_invalid'),
    provinceCode: text(v.provinceCode, 8, 'sandbox_shopify_input_invalid'), countryCode: text(v.countryCode, 2, 'sandbox_shopify_input_invalid'),
    zip: text(v.zip, 16, 'sandbox_shopify_input_invalid') };
  if (!/^[A-Z]{2}$/.test(out.countryCode) || !/^[A-Z0-9-]{1,8}$/.test(out.provinceCode) || !/^[A-Za-z0-9 -]{1,16}$/.test(out.zip)) fail('sandbox_shopify_input_invalid');
  return out;
}
function codesInput(v, code = 'sandbox_shopify_input_invalid') {
  if (!Array.isArray(v) || v.length > 5 || v.some(x => typeof x !== 'string' || !/^[A-Za-z0-9_-]{1,50}$/.test(x))
    || new Set(v.map(x => x.toUpperCase())).size !== v.length) fail(code);
  return v.map(x => x.toUpperCase());
}
function cartInput(v) {
  fields(v, ['lines', 'discountCodes', 'destination', 'shippingRateHandle']);
  if (!Array.isArray(v.lines) || v.lines.length < 1 || v.lines.length > C.maxLines) fail('sandbox_shopify_input_invalid');
  const lines = v.lines.map(line => {
    fields(line, ['variantId', 'quantity']);
    gid(line.variantId, 'ProductVariant', 'sandbox_shopify_input_invalid');
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1 || line.quantity > C.maxQuantity) fail('sandbox_shopify_input_invalid');
    return { ...line };
  });
  if (new Set(lines.map(x => x.variantId)).size !== lines.length) fail('sandbox_shopify_input_invalid');
  const shippingRateHandle = v.shippingRateHandle === null ? null : text(v.shippingRateHandle, 1024, 'sandbox_shopify_input_invalid');
  return { lines, discountCodes: codesInput(v.discountCodes), destination: destinationInput(v.destination), shippingRateHandle };
}
export function sandboxCartCheckoutReference(checkoutId) {
  if (typeof checkoutId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(checkoutId)) fail('sandbox_shopify_input_invalid');
  return `mulch-sandbox-cart-${createHash('sha256').update(`mulch:sandbox-cart-native:v1:${C.shopId}:${checkoutId}`).digest('hex')}`;
}
export function sandboxCartCheckoutOrderTag(checkoutId) { return tag(sandboxCartCheckoutReference(checkoutId)); }
function tag(reference) { return `mulch-sbx-cart-${reference.slice(-64, -24)}`; } // 55 chars; 160-bit canonical digest tag.
const B = 'shopMoney { amount currencyCode } presentmentMoney { amount currencyCode }';
const T = `title rate channelLiable priceSet { ${B} }`;
const PRODUCT = 'id title status publishedAt isGiftCard tags requiresSellingPlan';
const VARIANT = `id title price taxable requiresComponents inventoryPolicy sellableOnlineQuantity
  inventoryItem { tracked requiresShipping } product { ${PRODUCT} }`;
export const SANDBOX_CART_IDENTITY_QUERY = `query MulchSandboxCartIdentity { shop { id myshopifyDomain currencyCode } currentAppInstallation { accessScopes { handle } } }`;
export const SANDBOX_CART_CATALOG_QUERY = `query MulchSandboxCartCatalog { productVariants(first: 50, query: "published_status:published") { nodes { ${VARIANT} } pageInfo { hasNextPage } } }`;
export const SANDBOX_CART_VARIANTS_QUERY = `query MulchSandboxCartVariants($ids: [ID!]!) { nodes(ids: $ids) { ... on ProductVariant { ${VARIANT} } } }`;
const SHIPPING = `title code source shippingRateHandle isRemoved originalPriceSet { ${B} } discountedPriceSet { ${B} } taxLines { ${T} }`;
export const SANDBOX_CART_CALCULATE_MUTATION = `mutation MulchSandboxCartCalculate($input: DraftOrderInput!) {
  draftOrderCalculate(input: $input) { userErrors { field message } calculatedDraftOrder {
    currencyCode presentmentCurrencyCode taxesIncluded discountCodes acceptAutomaticDiscounts
    alerts { __typename } warnings { __typename } transformerFingerprint appliedDiscount { valueType }
    subtotalPriceSet { ${B} } totalLineItemsPriceSet { ${B} } totalDiscountsSet { ${B} }
    totalShippingPriceSet { ${B} } totalTaxSet { ${B} } totalPriceSet { ${B} }
    taxLines { ${T} } availableShippingRates { handle title price { amount currencyCode } }
    shippingLine { ${SHIPPING} }
    platformDiscounts { code automaticDiscount bxgyDiscount discountClasses totalAmountPriceSet { ${B} } }
    lineItems { custom isGiftCard quantity requiresShipping taxable product { id title } variant { id }
      components { quantity } appliedDiscount { valueType } originalUnitPriceSet { ${B} } originalTotalSet { ${B} }
      discountedTotalSet { ${B} } totalDiscountSet { ${B} }
    }
  } }
}`;
const ALLOC = `discountAllocations { allocatedAmountSet { ${B} } discountApplication { __typename ... on DiscountCodeApplication { code } } }`;
const ORDER = `id test currencyCode presentmentCurrencyCode sourceIdentifier tags displayFinancialStatus displayFulfillmentStatus
  taxesIncluded requiresShipping cancelledAt edited estimatedTaxes
  totalPriceSet { ${B} } subtotalPriceSet { ${B} } totalTaxSet { ${B} } totalDiscountsSet { ${B} }
  currentTotalPriceSet { ${B} } currentSubtotalPriceSet { ${B} } currentTotalTaxSet { ${B} }
  currentShippingPriceSet { ${B} } currentTotalDiscountsSet { ${B} } totalOutstandingSet { ${B} } totalRefundedSet { ${B} }
  taxLines { ${T} } currentTaxLines { ${T} } discountCodes
  discountApplications(first: 2) { nodes { __typename ... on DiscountCodeApplication { code } } pageInfo { hasNextPage } }
  fulfillments(first: 1) { id } refunds(first: 1) { id }
  shippingAddress { address1 address2 city provinceCode countryCodeV2 zip firstName lastName company phone }
  shippingLines(first: 2) { nodes { ${SHIPPING} ${ALLOC} } pageInfo { hasNextPage } }
  lineItems(first: 11) { nodes { title quantity currentQuantity requiresShipping taxable isGiftCard sellingPlan { name }
    variant { id } product { id } originalUnitPriceSet { ${B} } originalTotalSet { ${B} } taxLines { ${T} } ${ALLOC}
  } pageInfo { hasNextPage } }
  transactions(first: 2) { test kind status gateway authorizationCode amountSet { ${B} } }`;
export const SANDBOX_CART_ORDER_LOOKUP_QUERY = `query MulchSandboxCartLookup($query: String!) { orders(first: 2, query: $query) { nodes { ${ORDER} } pageInfo { hasNextPage } } }`;
export const SANDBOX_CART_ORDER_CREATE_MUTATION = `mutation MulchSandboxCartOrderCreate($order: OrderCreateOrderInput!, $options: OrderCreateOptionsInput!) { orderCreate(order: $order, options: $options) { userErrors { code field message } order { ${ORDER} } } }`;

function nativeTaxes(v) {
  if (!Array.isArray(v) || v.length > 30) fail('sandbox_cart_quote_invalid');
  return v.map(x => {
    if (!plain(x) || typeof x.rate !== 'number' || !Number.isFinite(x.rate) || x.rate < 0 || x.rate > 1
      || !/^(?:0|1)(?:\.[0-9]{1,12})?$/.test(String(x.rate)) || ![null, true, false].includes(x.channelLiable)) fail('sandbox_cart_unsupported', { reason: 'tax_rate_or_liability' });
    return { title: text(x.title, 255), rate: String(x.rate), price: amount(bag(x.priceSet)), channelLiable: x.channelLiable };
  });
}
function taxKey(t) { return JSON.stringify([t.title, t.rate, t.channelLiable]); }
function groupedTaxes(lines) {
  const sums = new Map();
  for (const t of lines) { const k = taxKey(t); const old = sums.get(k); sums.set(k, { ...t, price: amount((old ? cents(old.price) : 0) + cents(t.price)) }); }
  return [...sums.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => v);
}
function equalTaxes(a, b) { return same(groupedTaxes(a), groupedTaxes(b)); }
function taxSum(v) { return v.reduce((sum, x) => sum + cents(x.price), 0); }
function attributeTaxes(all, shipping, lines) {
  const remaining = new Map(groupedTaxes(all).map(t => [taxKey(t), { ...t }]));
  for (const t of groupedTaxes(shipping)) {
    const key = taxKey(t); const current = remaining.get(key);
    if (!current || cents(current.price) < cents(t.price)) fail('sandbox_cart_quote_invalid');
    const n = cents(current.price) - cents(t.price);
    if (n === 0) remaining.delete(key); else current.price = amount(n);
  }
  const taxable = lines.filter(l => l.taxable);
  if (remaining.size && taxable.length !== 1) fail('sandbox_cart_unsupported', { reason: 'tax_allocation' });
  for (const l of lines) l.taxLines = l === taxable[0] ? [...remaining.values()] : [];
}
function nativeVariant(node, quantity = 1) {
  const p = node?.product;
  if (!plain(node) || !plain(p) || !['ACTIVE', 'DRAFT', 'ARCHIVED', 'UNLISTED'].includes(p.status)
    || typeof p.isGiftCard !== 'boolean' || typeof p.requiresSellingPlan !== 'boolean' || !Array.isArray(p.tags)
    || p.tags.length > 250 || p.tags.some(t => typeof t !== 'string' || t.length > 255)
    || typeof node.requiresComponents !== 'boolean' || typeof node.taxable !== 'boolean'
    || typeof node.inventoryItem?.tracked !== 'boolean' || typeof node.inventoryItem.requiresShipping !== 'boolean'
    || !['DENY', 'CONTINUE'].includes(node.inventoryPolicy) || !Number.isSafeInteger(node.sellableOnlineQuantity)) fail('sandbox_cart_quote_invalid');
  const publication = typeof p.publishedAt === 'string' ? Date.parse(p.publishedAt) : NaN;
  if (p.status !== 'ACTIVE' || !Number.isFinite(publication) || publication > Date.now() || p.isGiftCard
    || p.tags.some(t => t.toLowerCase().replace(/[^a-z0-9]/g, '').includes('giftcard'))
    || p.requiresSellingPlan || node.requiresComponents
    || (node.inventoryItem.tracked && node.inventoryPolicy === 'DENY' && node.sellableOnlineQuantity < quantity)) fail('sandbox_cart_variant_unavailable');
  const price = amount(cents(node.price));
  if (cents(price) <= 0 || cents(price) * quantity > C.maxGrossCents) fail('sandbox_cart_variant_unavailable');
  return { variantId: gid(node.id, 'ProductVariant'), productId: gid(p.id, 'Product'), title: text(p.title),
    variantTitle: text(node.title), price, currencyCode: 'USD', requiresShipping: node.inventoryItem.requiresShipping, taxable: node.taxable };
}
function shippingOptions(v) {
  if (!Array.isArray(v) || v.length > 50) fail('sandbox_cart_shipping_invalid');
  const options = v.map(x => ({ handle: text(x?.handle, 1024, 'sandbox_cart_shipping_invalid'), title: text(x?.title, 255, 'sandbox_cart_shipping_invalid'), price: amount(money(x?.price)) }));
  if (new Set(options.map(x => x.handle)).size !== options.length) fail('sandbox_cart_shipping_invalid');
  return options;
}
function nativeShipping(node) {
  if (node === null) return null;
  if (!plain(node) || node.isRemoved !== false) fail('sandbox_cart_shipping_invalid');
  const out = { handle: text(node.shippingRateHandle, 1024, 'sandbox_cart_shipping_invalid'), title: text(node.title),
    code: nullableText(node.code), source: nullableText(node.source), originalPrice: amount(bag(node.originalPriceSet)),
    discountedPrice: amount(bag(node.discountedPriceSet)), taxLines: nativeTaxes(node.taxLines) };
  if (cents(out.discountedPrice) > cents(out.originalPrice)) fail('sandbox_cart_shipping_invalid');
  return out;
}
function discountMapping(native, lines, shipping, codes, totalDiscounts) {
  if (!Array.isArray(native.platformDiscounts) || native.platformDiscounts.length > 5 || native.appliedDiscount !== null
    || native.acceptAutomaticDiscounts !== false) fail('sandbox_cart_unsupported', { reason: 'discount_shape' });
  const lineDiscount = lines.reduce((sum, l) => sum + cents(l.originalUnitPrice) * l.quantity - cents(l.discountedTotal), 0);
  const shippingDiscount = shipping ? cents(shipping.originalPrice) - cents(shipping.discountedPrice) : 0;
  if (lineDiscount + shippingDiscount !== totalDiscounts) fail('sandbox_cart_quote_invalid');
  if (!codes.length) {
    if (totalDiscounts || native.platformDiscounts.length) fail('sandbox_cart_unsupported', { reason: 'unrequested_discount' });
    return null;
  }
  if (codes.length !== 1 || native.platformDiscounts.length !== 1) fail('sandbox_cart_unsupported', { reason: 'multiple_discounts' });
  const d = native.platformDiscounts[0];
  if (!plain(d) || typeof d.code !== 'string' || d.code.toUpperCase() !== codes[0] || d.automaticDiscount !== false || d.bxgyDiscount !== false
    || !Array.isArray(d.discountClasses) || d.discountClasses.length !== 1 || bag(d.totalAmountPriceSet) !== totalDiscounts) fail('sandbox_cart_unsupported', { reason: 'discount_shape' });
  if (!totalDiscounts) fail('sandbox_cart_discount_invalid');
  if (lineDiscount > 0 && shippingDiscount === 0 && lines.length === 1 && ['PRODUCT', 'ORDER'].includes(d.discountClasses[0]))
    return { kind: 'items-fixed', code: codes[0], amount: amount(lineDiscount) };
  if (lineDiscount === 0 && shippingDiscount > 0 && shipping && cents(shipping.discountedPrice) === 0 && d.discountClasses[0] === 'SHIPPING')
    return { kind: 'shipping-free', code: codes[0], amount: amount(shippingDiscount) };
  fail('sandbox_cart_unsupported', { reason: 'discount_allocation' });
}
function normalizeCalculation(n, cart, variants, rates, selected = null) {
  if (!plain(n) || n.currencyCode !== 'USD' || n.presentmentCurrencyCode !== 'USD' || typeof n.taxesIncluded !== 'boolean'
    || !Array.isArray(n.alerts) || !Array.isArray(n.warnings) || n.alerts.length || n.warnings.length) fail('sandbox_cart_quote_invalid');
  if (n.transformerFingerprint !== null || !Array.isArray(n.lineItems) || n.lineItems.length !== cart.lines.length) fail('sandbox_cart_unsupported', { reason: 'bundle_or_lines' });
  const applied = codesInput(n.discountCodes, 'sandbox_cart_quote_invalid');
  if (!same([...applied].sort(), [...cart.discountCodes].sort())) fail('sandbox_cart_discount_invalid');
  const seen = new Set();
  const lines = n.lineItems.map(l => {
    const v = variants.find(x => x.variantId === l?.variant?.id);
    const input = cart.lines.find(x => x.variantId === l?.variant?.id);
    if (!v || !input || seen.has(v.variantId) || l.product?.id !== v.productId || l.product?.title !== v.title || l.quantity !== input.quantity
      || l.requiresShipping !== v.requiresShipping || l.taxable !== v.taxable || l.isGiftCard !== false || l.custom !== false) fail('sandbox_cart_quote_invalid');
    seen.add(v.variantId);
    if (!Array.isArray(l.components) || l.components.length || l.appliedDiscount !== null) fail('sandbox_cart_unsupported', { reason: 'custom_or_bundle_discount' });
    const original = bag(l.originalUnitPriceSet); const discounted = bag(l.discountedTotalSet);
    if (original !== cents(v.price) || bag(l.originalTotalSet) !== original * l.quantity || discounted > original * l.quantity
      || bag(l.totalDiscountSet) !== original * l.quantity - discounted) fail('sandbox_cart_quote_invalid');
    return { variantId: v.variantId, productId: v.productId, title: v.title, quantity: l.quantity,
      originalUnitPrice: amount(original), discountedTotal: amount(discounted), requiresShipping: l.requiresShipping, taxable: l.taxable, taxLines: [] };
  }).sort((a, b) => a.variantId.localeCompare(b.variantId));
  const requiresShipping = lines.some(l => l.requiresShipping);
  const shipping = nativeShipping(n.shippingLine);
  if (selected) {
    if (!requiresShipping || !shipping || shipping.handle !== selected.handle || shipping.title !== selected.title || shipping.originalPrice !== selected.price) fail('sandbox_cart_shipping_invalid');
    const freshOptions = shippingOptions(n.availableShippingRates);
    if (!freshOptions.some(r => same(r, selected))) fail('sandbox_cart_shipping_invalid');
  } else if (shipping !== null) fail('sandbox_cart_shipping_invalid');
  if (!requiresShipping && cart.shippingRateHandle !== null) fail('sandbox_cart_shipping_invalid');
  const subtotal = bag(n.subtotalPriceSet); const total = bag(n.totalPriceSet); const tax = bag(n.totalTaxSet);
  const totalDiscounts = bag(n.totalDiscountsSet); const ship = bag(n.totalShippingPriceSet);
  const gross = lines.reduce((sum, l) => sum + cents(l.originalUnitPrice) * l.quantity, 0);
  if (subtotal !== lines.reduce((sum, l) => sum + cents(l.discountedTotal), 0)) {
    if (Array.isArray(n.platformDiscounts) && n.platformDiscounts.length) fail('sandbox_cart_unsupported', { reason: 'order_discount_allocation' });
    fail('sandbox_cart_quote_invalid');
  }
  if (gross > C.maxGrossCents || gross !== bag(n.totalLineItemsPriceSet)
    || ship !== (shipping ? cents(shipping.discountedPrice) : 0) || total !== subtotal + ship + (n.taxesIncluded ? 0 : tax)
    || total > C.maxGrossCents || total <= 0 || n.taxesIncluded && tax > total) fail('sandbox_cart_quote_invalid');
  const taxLines = nativeTaxes(n.taxLines);
  if (taxSum(taxLines) !== tax) fail('sandbox_cart_quote_invalid');
  attributeTaxes(taxLines, shipping?.taxLines || [], lines);
  const discount = discountMapping(n, lines, shipping, applied, totalDiscounts);
  const result = { version: 1, currencyCode: 'USD', ready: !requiresShipping || selected !== null, taxesIncluded: n.taxesIncluded,
    subtotal: amount(subtotal), shipping: amount(ship), tax: amount(tax), total: amount(total), totalDiscounts: amount(totalDiscounts),
    lines, shippingLine: shipping, shippingOptions: rates, taxLines, discountCodes: applied, destination: cart.destination,
    _native: { apiVersion: C.apiVersion, discount } };
  if (Buffer.byteLength(JSON.stringify(result)) > 64 * 1024) fail('sandbox_cart_quote_invalid', { reason: 'quote_oversized' });
  return result;
}
function quoteInput(v) {
  fields(v, ['version', 'currencyCode', 'ready', 'taxesIncluded', 'subtotal', 'shipping', 'tax', 'total', 'totalDiscounts', 'lines', 'shippingLine', 'shippingOptions', 'taxLines', 'discountCodes', 'destination', '_native'], 'sandbox_cart_quote_invalid');
  // Clone once to prevent asynchronous caller mutation; parent supplies its immutable encrypted snapshot.
  let q;
  try { const serialized = JSON.stringify(v); if (Buffer.byteLength(serialized) > 64 * 1024) fail('sandbox_cart_quote_invalid'); q = JSON.parse(serialized); }
  catch { fail('sandbox_cart_quote_invalid'); }
  if (q.version !== 1 || q.currencyCode !== 'USD' || q.ready !== true || typeof q.taxesIncluded !== 'boolean'
    || !Array.isArray(q.lines) || q.lines.length < 1 || q.lines.length > C.maxLines) fail('sandbox_cart_quote_invalid');
  for (const l of q.lines) {
    fields(l, ['variantId', 'productId', 'title', 'quantity', 'originalUnitPrice', 'discountedTotal', 'requiresShipping', 'taxable', 'taxLines'], 'sandbox_cart_quote_invalid');
    gid(l.variantId, 'ProductVariant'); gid(l.productId, 'Product'); text(l.title);
    if (!Number.isSafeInteger(l.quantity) || l.quantity < 1 || l.quantity > C.maxQuantity || typeof l.requiresShipping !== 'boolean' || typeof l.taxable !== 'boolean'
      || cents(l.originalUnitPrice) <= 0 || cents(l.discountedTotal) > cents(l.originalUnitPrice) * l.quantity) fail('sandbox_cart_quote_invalid');
    validateTaxes(l.taxLines);
    if (!l.taxable && l.taxLines.length) fail('sandbox_cart_quote_invalid');
  }
  if (new Set(q.lines.map(l => l.variantId)).size !== q.lines.length) fail('sandbox_cart_quote_invalid');
  codesInput(q.discountCodes, 'sandbox_cart_quote_invalid'); validateTaxes(q.taxLines);
  q.destination = destinationInput(q.destination);
  // No arbitrary address may be written to a native TEST order.
  if (q.destination !== null && !same(q.destination, SANDBOX_CART_TEST_DESTINATION)) fail('sandbox_shopify_input_invalid');
  const shipping = q.shippingLine;
  if (shipping !== null) {
    fields(shipping, ['handle', 'title', 'code', 'source', 'originalPrice', 'discountedPrice', 'taxLines'], 'sandbox_cart_quote_invalid');
    text(shipping.handle, 1024); text(shipping.title); nullableText(shipping.code); nullableText(shipping.source); validateTaxes(shipping.taxLines);
    if (cents(shipping.discountedPrice) > cents(shipping.originalPrice) || q.destination === null) fail('sandbox_cart_quote_invalid');
  }
  if (q.lines.some(l => l.requiresShipping) !== (shipping !== null)) fail('sandbox_cart_quote_invalid');
  if (!Array.isArray(q.shippingOptions) || q.shippingOptions.length > 50) fail('sandbox_cart_quote_invalid');
  for (const r of q.shippingOptions) { fields(r, ['handle', 'title', 'price'], 'sandbox_cart_quote_invalid'); text(r.handle, 1024); text(r.title); cents(r.price); }
  if (new Set(q.shippingOptions.map(r => r.handle)).size !== q.shippingOptions.length
    || (shipping && !q.shippingOptions.some(r => r.handle === shipping.handle && r.title === shipping.title && r.price === shipping.originalPrice))) fail('sandbox_cart_quote_invalid');
  fields(q._native, ['apiVersion', 'discount'], 'sandbox_cart_quote_invalid');
  if (q._native.apiVersion !== C.apiVersion) fail('sandbox_cart_quote_invalid');
  const gross = q.lines.reduce((sum, l) => sum + cents(l.originalUnitPrice) * l.quantity, 0);
  const subtotal = q.lines.reduce((sum, l) => sum + cents(l.discountedTotal), 0);
  const ship = shipping ? cents(shipping.discountedPrice) : 0;
  const discount = gross - subtotal + (shipping ? cents(shipping.originalPrice) - ship : 0);
  if (gross > C.maxGrossCents || cents(q.subtotal) !== subtotal || cents(q.shipping) !== ship || cents(q.totalDiscounts) !== discount
    || cents(q.tax) !== taxSum(q.taxLines) || !equalTaxes(q.taxLines, [...q.lines.flatMap(l => l.taxLines), ...(shipping?.taxLines || [])])
    || cents(q.total) !== subtotal + ship + (q.taxesIncluded ? 0 : cents(q.tax)) || cents(q.total) > C.maxGrossCents || cents(q.total) <= 0
    || q.taxesIncluded && cents(q.tax) > cents(q.total)) fail('sandbox_cart_quote_invalid');
  const d = q._native.discount;
  if (d === null) { if (discount || q.discountCodes.length) fail('sandbox_cart_quote_invalid'); }
  else {
    fields(d, ['kind', 'code', 'amount'], 'sandbox_cart_quote_invalid');
    if (q.discountCodes.length !== 1 || d.code !== q.discountCodes[0] || cents(d.amount) !== discount || !discount
      || !(d.kind === 'items-fixed' && q.lines.length === 1 && gross - subtotal === discount && (!shipping || shipping.originalPrice === shipping.discountedPrice)
        || d.kind === 'shipping-free' && gross === subtotal && shipping && ship === 0 && cents(shipping.originalPrice) === discount)) fail('sandbox_cart_unsupported');
  }
  return q;
}
function validateTaxes(v) {
  if (!Array.isArray(v) || v.length > 30) fail('sandbox_cart_quote_invalid');
  for (const t of v) {
    fields(t, ['title', 'rate', 'price', 'channelLiable'], 'sandbox_cart_quote_invalid'); text(t.title);
    if (typeof t.rate !== 'string' || !/^(?:0|1)(?:\.[0-9]{1,12})?$/.test(t.rate) || Number(t.rate) > 1 || ![null, true, false].includes(t.channelLiable)) fail('sandbox_cart_quote_invalid');
    cents(t.price);
  }
}
function taxInputs(lines) { return lines.map(t => ({ title: t.title, rate: t.rate, channelLiable: t.channelLiable, priceSet: moneyBag(t.price) })); }
const INVENTORY_BEHAVIOURS = new Set(['BYPASS', 'DECREMENT_OBEYING_POLICY']);
function orderVariables(reference, q, inventoryBehaviour, paymentId) {
  const d = q._native.discount;
  const s = q.shippingLine;
  return { order: {
    test: true, currency: 'USD', presentmentCurrency: 'USD', financialStatus: 'PAID', taxesIncluded: q.taxesIncluded,
    sourceIdentifier: reference, tags: [MARKER, tag(reference)],
    lineItems: q.lines.map(l => ({ variantId: l.variantId, title: l.title, quantity: l.quantity, priceSet: moneyBag(l.originalUnitPrice),
      requiresShipping: l.requiresShipping, taxable: l.taxable, giftCard: false, taxLines: taxInputs(l.taxLines) })),
    shippingLines: s ? [{ title: s.title, ...(s.code !== null ? { code: s.code } : {}), ...(s.source !== null ? { source: s.source } : {}),
      priceSet: moneyBag(s.originalPrice), taxLines: taxInputs(s.taxLines) }] : [],
    ...(q.destination !== null ? { shippingAddress: { ...q.destination, lastName: SANDBOX_CART_TEST_RECIPIENT_LAST_NAME } } : {}),
    ...(d ? { discountCode: d.kind === 'items-fixed' ? { itemFixedDiscountCode: { code: d.code, amountSet: moneyBag(d.amount) } }
      : { freeShippingDiscountCode: { code: d.code } } } : {}),
    transactions: [{ test: true, kind: 'SALE', status: 'SUCCESS', gateway: C.gateway, amountSet: moneyBag(q.total),
      ...(paymentId === undefined ? {} : { authorizationCode: paymentId }) }],
  }, options: { sendReceipt: false, sendFulfillmentReceipt: false, inventoryBehaviour } };
}
function connection(v, max, code = 'sandbox_shopify_unavailable') {
  if (!plain(v) || !Array.isArray(v.nodes) || v.nodes.length > max || typeof v.pageInfo?.hasNextPage !== 'boolean') fail(code);
  return v;
}
function allocationSum(v, q) {
  if (!Array.isArray(v) || v.length > 5) fail('sandbox_cart_quote_invalid');
  return v.reduce((sum, a) => {
    if (!plain(a) || a.discountApplication?.__typename !== 'DiscountCodeApplication' || !q._native.discount
      || a.discountApplication.code !== q._native.discount.code) fail('sandbox_cart_quote_invalid');
    return sum + bag(a.allocatedAmountSet);
  }, 0);
}
function proveOrder(n, reference, q, paymentId) {
  gid(n?.id, 'Order');
  // One existing TEST order has an owner-confirmed manual address edit and an explicitly approved fixture repair.
  // This only recognizes the edited flag; every original/current amount, line, destination and TEST transaction stays mandatory.
  const approvedAddressRepair = n.id === 'gid://shopify/Order/19079357989115'
    && reference === 'mulch-sandbox-cart-58b076e5da24be098e4c096cae05062563479cbb1190560d18373ecd98bf46bb'
    && createHash('sha256').update(JSON.stringify(q)).digest('hex') === '7db38b007e0ad731840324560bda928bbf64ab82a55af03a011b1e35217e1760';
  if (n.test !== true || n.currencyCode !== 'USD' || n.presentmentCurrencyCode !== 'USD' || n.sourceIdentifier !== reference
    || !Array.isArray(n.tags) || !n.tags.includes(MARKER) || !n.tags.includes(tag(reference)) || n.displayFinancialStatus !== 'PAID'
    || n.displayFulfillmentStatus !== 'UNFULFILLED' || n.cancelledAt !== null || !(n.edited === false || n.edited === true && approvedAddressRepair) || n.estimatedTaxes !== false
    || n.taxesIncluded !== q.taxesIncluded || n.requiresShipping !== q.lines.some(l => l.requiresShipping)
    || !Array.isArray(n.fulfillments) || n.fulfillments.length || !Array.isArray(n.refunds) || n.refunds.length) fail('sandbox_cart_quote_invalid');
  for (const [key, expected] of Object.entries({ totalPriceSet: q.total, subtotalPriceSet: q.subtotal, totalTaxSet: q.tax, totalDiscountsSet: q.totalDiscounts,
    currentTotalPriceSet: q.total, currentSubtotalPriceSet: q.subtotal, currentTotalTaxSet: q.tax, currentTotalDiscountsSet: q.totalDiscounts,
    currentShippingPriceSet: q.shipping, totalOutstandingSet: '0.00', totalRefundedSet: '0.00' })) if (bag(n[key]) !== cents(expected)) fail('sandbox_cart_quote_invalid');
  if (!equalTaxes(nativeTaxes(n.taxLines), q.taxLines) || !equalTaxes(nativeTaxes(n.currentTaxLines), q.taxLines)
    || !same(codesInput(n.discountCodes, 'sandbox_cart_quote_invalid').sort(), [...q.discountCodes].sort())) fail('sandbox_cart_quote_invalid');
  const apps = connection(n.discountApplications, 2, 'sandbox_cart_quote_invalid');
  if (apps.pageInfo.hasNextPage || apps.nodes.length !== (q._native.discount ? 1 : 0)
    || apps.nodes.some(a => a?.__typename !== 'DiscountCodeApplication' || a.code !== q._native.discount?.code)) fail('sandbox_cart_quote_invalid');
  const items = connection(n.lineItems, 11, 'sandbox_cart_quote_invalid');
  if (items.pageInfo.hasNextPage || items.nodes.length !== q.lines.length) fail('sandbox_cart_quote_invalid');
  const seen = new Set();
  for (const l of items.nodes) {
    const expected = q.lines.find(x => x.variantId === l?.variant?.id);
    if (!expected || seen.has(expected.variantId) || l.product?.id !== expected.productId || l.title !== expected.title
      || l.quantity !== expected.quantity || l.currentQuantity !== expected.quantity || l.requiresShipping !== expected.requiresShipping
      || l.taxable !== expected.taxable || l.isGiftCard !== false || l.sellingPlan !== null
      || bag(l.originalUnitPriceSet) !== cents(expected.originalUnitPrice) || bag(l.originalTotalSet) !== cents(expected.originalUnitPrice) * expected.quantity
      || bag(l.originalTotalSet) - allocationSum(l.discountAllocations, q) !== cents(expected.discountedTotal)
      || !equalTaxes(nativeTaxes(l.taxLines), expected.taxLines)) fail('sandbox_cart_quote_invalid');
    seen.add(expected.variantId);
  }
  const shipping = connection(n.shippingLines, 2, 'sandbox_cart_quote_invalid');
  if (shipping.pageInfo.hasNextPage || shipping.nodes.length !== (q.shippingLine ? 1 : 0)) fail('sandbox_cart_quote_invalid');
  if (q.shippingLine) {
    const s = shipping.nodes[0]; const expected = q.shippingLine;
    if (s.title !== expected.title || s.code !== expected.code || s.source !== expected.source || s.isRemoved !== false
      || bag(s.originalPriceSet) !== cents(expected.originalPrice) || bag(s.discountedPriceSet) !== cents(expected.discountedPrice)
      || bag(s.originalPriceSet) - allocationSum(s.discountAllocations, q) !== cents(expected.discountedPrice)
      || !equalTaxes(nativeTaxes(s.taxLines), expected.taxLines)) fail('sandbox_cart_quote_invalid');
    // OrderCreateShippingLineInput has no shippingRateHandle: never invent that input or require Shopify to echo one.
  }
  if (q.destination === null) { if (n.shippingAddress !== null) fail('sandbox_cart_quote_invalid'); }
  else {
    const a = n.shippingAddress;
    if (!plain(a) || !same({ address1: a.address1, city: a.city, provinceCode: a.provinceCode, countryCode: a.countryCodeV2, zip: a.zip }, q.destination)
      || a.lastName !== SANDBOX_CART_TEST_RECIPIENT_LAST_NAME
      || ['address2', 'firstName', 'company', 'phone'].some(k => a[k] !== null && a[k] !== '')) fail('sandbox_cart_quote_invalid');
  }
  const tx = n.transactions?.[0];
  if (!Array.isArray(n.transactions) || n.transactions.length !== 1 || tx.test !== true || tx.kind !== 'SALE' || tx.status !== 'SUCCESS'
    || tx.gateway !== C.gateway || bag(tx.amountSet) !== cents(q.total)
    || paymentId !== undefined && tx.authorizationCode !== paymentId) fail('sandbox_cart_quote_invalid');
  return { id: n.id, name: `Sandbox order ${n.id.split('/').at(-1)}`, shop: C.shop, shopId: C.shopId, reference, sourceIdentifier: reference,
    test: true, currencyCode: 'USD', total: q.total, totalPrice: { amount: q.total, currencyCode: 'USD' },
    subtotalPrice: { amount: q.subtotal, currencyCode: 'USD' }, totalTax: { amount: q.tax, currencyCode: 'USD' },
    displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED',
    transaction: { test: true, kind: 'SALE', status: 'SUCCESS', gateway: C.gateway, amount: { amount: q.total, currencyCode: 'USD' } },
    source: 'shopify-sandbox-cart-test', noMoney: true, mulchPaymentVerified: false, shopifyFulfillmentVerified: false };
}
async function boundedResponse(response, signal, note) {
  if (!(response instanceof Response)) throw new Error('Invalid transport response');
  if (!response.ok) { note('http_rejected'); void response.body?.cancel().catch(() => {}); return new Response(null, { status: response.status, headers: response.headers }); }
  if (response.headers.get('x-shopify-api-version') !== C.apiVersion || !/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')
    || Number(response.headers.get('content-length')) > MAX_BYTES) {
    note(response.headers.get('x-shopify-api-version') !== C.apiVersion ? 'api_version_unverified'
      : Number(response.headers.get('content-length')) > MAX_BYTES ? 'response_oversized' : 'content_type_unverified');
    void response.body?.cancel().catch(() => {}); throw new Error('Unverified transport response');
  }
  const reader = response.body?.getReader(); if (!reader) throw new Error('Missing transport response');
  let size = 0; const chunks = []; const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    while (true) {
      signal.throwIfAborted(); const { done, value } = await reader.read(); if (done) break;
      size += value.length; if (size > MAX_BYTES) { note('response_oversized'); cancel(); throw new Error('Oversized transport response'); }
      chunks.push(Buffer.from(value));
    }
    signal.throwIfAborted();
  } finally { signal.removeEventListener('abort', cancel); reader.releaseLock(); }
  return new Response(Buffer.concat(chunks), { status: response.status, headers: response.headers });
}
export async function officialDefault(options) {
  const { createAdminApiClient } = await import('@shopify/admin-api-client');
  return createAdminApiClient(options);
}
function hasErrors(result) { return result?.errors !== undefined && result.errors !== null && (!Array.isArray(result.errors) || result.errors.length > 0); }
function data(result, stage) {
  if (hasErrors(result) || !plain(result?.data)) fail('sandbox_shopify_unavailable', nativeShopifyDiagnostic(result, stage));
  return result.data;
}
function userErrors(v) {
  if (!Array.isArray(v) || v.length > 250 || v.some(e => !plain(e) || typeof e.message !== 'string' || e.message.length > 8192
    || !(e.field === null || Array.isArray(e.field) && e.field.length <= 30 && e.field.every(p => typeof p === 'string' && p.length <= 255)))) return false;
  return true;
}
function validationMessage(errors, context, q) {
  // Suppress all provider prose for address-bearing input: arbitrary echoes may contain location/PII not recognized by generic scrubbers.
  if (q.destination !== null) return 'Native order validation rejected address-bearing sandbox input.';
  return errors.slice(0, 4).map(e => /address|customer|first.?name|last.?name|\bstreet\b|\bcity\b|\bzip\b|postal|province|country|phone/i.test(e.message)
    ? 'Native order validation rejected protected input.' : safeOrderValidationMessage(e.message, context.token)).filter(Boolean).join(' | ');
}
export function createSandboxCartShopify({ transportFactory = officialDefault } = {}) {
  if (typeof transportFactory !== 'function') fail('sandbox_shopify_input_invalid');
  async function request(context, operation, variables, stage, mutation = false) {
    const remaining = context.deadline - Date.now(); if (remaining <= 0) fail('sandbox_shopify_deadline');
    const controller = new AbortController(); const signal = controller.signal; const observed = { stage }; let timer; let networkCalls = 0;
    const code = mutation ? 'sandbox_shopify_uncertain' : 'sandbox_shopify_unavailable';
    const details = mutation ? { reference: context.reference, uncertain: true } : {};
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => { controller.abort(); reject(err(mutation ? code : 'sandbox_shopify_deadline', { ...details, stage, reason: 'deadline' })); }, Math.min(remaining, 7000)); });
    try {
      return await Promise.race([timeout, (async () => {
        const client = await transportFactory({ storeDomain: C.shop, apiVersion: C.apiVersion, accessToken: context.token, retries: 0, logger: () => {},
          customFetchApi: async (url, init) => {
            if (++networkCalls !== 1 || url !== `https://${C.shop}/admin/api/${C.apiVersion}/graphql.json` || init?.method !== 'POST'
              || new Headers(init.headers).get('X-Shopify-Access-Token') !== context.token) { observed.reason = 'transport_guard'; throw new Error('Transport guard'); }
            signal.throwIfAborted();
            const response = await fetch(url, { ...init, signal, redirect: 'error' }); observed.httpStatus = response.status;
            return boundedResponse(response, signal, reason => { observed.reason = reason; });
          },
        }, { signal, deadline: context.deadline });
        signal.throwIfAborted(); if (typeof client?.request !== 'function') throw new Error('Invalid SDK');
        const result = await client.request(operation, { variables, retries: 0 }); signal.throwIfAborted();
        if (hasErrors(result)) fail(code, { ...details, ...nativeShopifyDiagnostic(result, stage, observed) });
        if (Buffer.byteLength(JSON.stringify(result) || '') > MAX_BYTES) { observed.reason = 'response_oversized'; throw new Error('Oversized SDK result'); }
        return result;
      })()]);
    } catch (caught) {
      if (caught instanceof AppError && caught.code === 'sandbox_shopify_deadline') throw caught;
      const diagnostic = safeShopifyDiagnostic(caught instanceof AppError ? caught.details : observed);
      fail(code, { ...details, stage, reason: diagnostic.reason || 'transport_failed', ...diagnostic });
    } finally { clearTimeout(timer); controller.abort(); }
  }
  async function identity(context, kind) {
    const n = data(await request(context, SANDBOX_CART_IDENTITY_QUERY, {}, 'identity'), 'identity');
    if (n.shop?.id !== C.shopId || n.shop.myshopifyDomain !== C.shop || n.shop.currencyCode !== 'USD') fail('sandbox_shopify_identity_invalid', { stage: 'identity', reason: 'identity_mismatch' });
    const scopes = n.currentAppInstallation?.accessScopes;
    if (!Array.isArray(scopes) || scopes.some(s => typeof s?.handle !== 'string')) fail('sandbox_shopify_scope_required');
    const handles = new Set(scopes.map(s => s.handle));
    const required = kind === 'quote' ? [['read_products', 'write_products'], ['write_draft_orders']]
      : kind === 'catalog' ? [['read_products', 'write_products']] : kind === 'create' ? [['write_orders']] : [['read_orders', 'write_orders']];
    if (required.some(group => !group.some(s => handles.has(s)))) fail('sandbox_shopify_scope_required', { stage: 'identity', reason: 'scope_missing' });
  }
  async function catalog(value) {
    const context = contextInput(value); await identity(context, 'catalog');
    const n = data(await request(context, SANDBOX_CART_CATALOG_QUERY, {}, 'lookup'), 'lookup');
    const conn = connection(n.productVariants, 50); const variants = [];
    for (const node of conn.nodes) {
      try { variants.push(nativeVariant(node)); }
      catch (caught) { if (!(caught instanceof AppError) || caught.code !== 'sandbox_cart_variant_unavailable') throw caught; }
    }
    if (new Set(variants.map(v => v.variantId)).size !== variants.length) fail('sandbox_cart_quote_invalid');
    return { variants, truncated: conn.pageInfo.hasNextPage };
  }
  async function calculate(context, input) {
    const n = data(await request(context, SANDBOX_CART_CALCULATE_MUTATION, { input }, 'lookup'), 'lookup').draftOrderCalculate;
    if (!plain(n) || !userErrors(n.userErrors)) fail('sandbox_cart_quote_invalid');
    if (n.userErrors.length) fail('sandbox_cart_quote_invalid', { reason: 'native_calculation_rejected', userErrorCount: n.userErrors.length });
    return n.calculatedDraftOrder;
  }
  async function quote(value, valueCart) {
    const context = contextInput(value); const cart = cartInput(valueCart); await identity(context, 'quote');
    const nodes = data(await request(context, SANDBOX_CART_VARIANTS_QUERY, { ids: cart.lines.map(l => l.variantId) }, 'lookup'), 'lookup').nodes;
    if (!Array.isArray(nodes) || nodes.length !== cart.lines.length) fail('sandbox_cart_variant_unavailable');
    const variants = cart.lines.map(l => { const node = nodes.find(n => n?.id === l.variantId); if (!node) fail('sandbox_cart_variant_unavailable'); return nativeVariant(node, l.quantity); });
    if (new Set(nodes.map(n => n?.id)).size !== nodes.length || variants.reduce((sum, v, i) => sum + cents(v.price) * cart.lines[i].quantity, 0) > C.maxGrossCents) fail('sandbox_cart_quote_invalid');
    const needsShipping = variants.some(v => v.requiresShipping);
    if (cart.shippingRateHandle !== null && (!needsShipping || cart.destination === null)) fail('sandbox_cart_shipping_invalid');
    const input = { lineItems: cart.lines.map(l => ({ ...l })), presentmentCurrencyCode: 'USD', discountCodes: cart.discountCodes,
      acceptAutomaticDiscounts: false, taxExempt: false, useCustomerDefaultAddress: false,
      ...(cart.destination !== null ? { shippingAddress: { ...cart.destination } } : {}) };
    const first = await calculate(context, input);
    const rates = shippingOptions(first?.availableShippingRates);
    if (cart.shippingRateHandle === null) return normalizeCalculation(first, cart, variants, rates);
    const selected = rates.find(r => r.handle === cart.shippingRateHandle);
    if (!selected) fail('sandbox_cart_shipping_invalid');
    const second = await calculate(context, { ...input, shippingLine: { shippingRateHandle: selected.handle } });
    return normalizeCalculation(second, cart, variants, rates, selected);
  }
  function orderInput(value, intent) {
    const context = contextInput(value);
    const allowed = ['checkoutId', 'quote', 'inventoryBehaviour', 'paymentId'];
    if (!plain(intent) || Object.keys(intent).some(k => !allowed.includes(k)))
      fail('sandbox_shopify_input_invalid');
    if (typeof intent.checkoutId !== 'string' || !Object.hasOwn(intent, 'quote')) fail('sandbox_shopify_input_invalid');
    const inventoryBehaviour = intent.inventoryBehaviour === undefined ? 'BYPASS' : intent.inventoryBehaviour;
    if (!INVENTORY_BEHAVIOURS.has(inventoryBehaviour)) fail('sandbox_shopify_input_invalid');
    const paymentId = intent.paymentId;
    if (paymentId !== undefined && (typeof paymentId !== 'string' || !/^pay_[A-Za-z0-9]{1,100}$/.test(paymentId))) fail('sandbox_shopify_input_invalid');
    context.reference = sandboxCartCheckoutReference(intent.checkoutId);
    return { context, q: quoteInput(intent.quote), inventoryBehaviour, paymentId };
  }
  async function lookup(context, q, paymentId) {
    const query = `source_identifier:${context.reference} OR tag:${tag(context.reference)}`;
    const n = data(await request(context, SANDBOX_CART_ORDER_LOOKUP_QUERY, { query }, 'lookup'), 'lookup');
    const conn = connection(n.orders, 2);
    if (conn.nodes.length > 1 || conn.pageInfo.hasNextPage) fail('sandbox_shopify_duplicate', { reference: context.reference, stage: 'lookup', reason: 'duplicate' });
    if (!conn.nodes.length) return null;
    try { return proveOrder(conn.nodes[0], context.reference, q, paymentId); }
    catch { fail('sandbox_shopify_conflict', { reference: context.reference, stage: 'proof', reason: 'contract_mismatch' }); }
  }
  async function reconcile(value, intent) {
    const { context, q, paymentId } = orderInput(value, intent); await identity(context, 'reconcile'); return lookup(context, q, paymentId);
  }
  async function create(value, intent) {
    const { context, q, inventoryBehaviour, paymentId } = orderInput(value, intent); await identity(context, 'create');
    const prior = await lookup(context, q, paymentId); if (prior) return prior;
    // Parent must durably serialize/mark the first write before invoking create. Never call create after an uncertain attempt.
    const result = await request(context, SANDBOX_CART_ORDER_CREATE_MUTATION, orderVariables(context.reference, q, inventoryBehaviour, paymentId), 'create', true);
    const uncertain = () => fail('sandbox_shopify_uncertain', { reference: context.reference, uncertain: true, stage: 'proof', reason: 'invalid_response' });
    const payload = result?.data?.orderCreate;
    if (!plain(payload) || !userErrors(payload.userErrors)) uncertain();
    if (payload.userErrors.length) {
      if (payload.order !== null) uncertain();
      const diagnostic = nativeShopifyDiagnostic({ errors: payload.userErrors.map(e => ({ code: e.code, path: e.field, message: e.message })) }, 'create');
      fail('sandbox_shopify_rejected', { reference: context.reference, noCreation: true, userErrorCount: payload.userErrors.length,
        ...safeShopifyDiagnostic({ ...diagnostic, reason: 'user_errors', validationMessage: validationMessage(payload.userErrors, context, q) }) });
    }
    // Never trust a mutation response as success: reread by the original deterministic source reference.
    let readback;
    try { readback = await lookup(context, q, paymentId); } catch { uncertain(); }
    if (!readback) uncertain();
    return readback;
  }
  return Object.freeze({ catalog, quote, create, reconcile });
}
