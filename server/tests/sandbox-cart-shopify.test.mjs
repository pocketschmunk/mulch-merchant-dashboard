import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createSandboxCartShopify, SANDBOX_CART_CONTRACT as C, SANDBOX_CART_TEST_DESTINATION as DEST,
  SANDBOX_CART_TEST_RECIPIENT_LAST_NAME as RECIPIENT,
  sandboxCartCheckoutReference, sandboxCartCheckoutOrderTag,
  SANDBOX_CART_IDENTITY_QUERY as IDENTITY, SANDBOX_CART_CATALOG_QUERY as CATALOG,
  SANDBOX_CART_VARIANTS_QUERY as VARIANTS, SANDBOX_CART_CALCULATE_MUTATION as CALCULATE,
  SANDBOX_CART_ORDER_LOOKUP_QUERY as LOOKUP, SANDBOX_CART_ORDER_CREATE_MUTATION as CREATE,
} from '../src/sandbox-cart-shopify.js';
import { sandboxCheckoutReference, sandboxCheckoutOrderTag } from '../src/sandbox-shopify-orders.js';

const TOKEN = 'synthetic-offline-sandbox-token';
const CHECKOUT = '7b2eaf68-c485-4359-81f0-3b81e10e8e82';
const REF = sandboxCartCheckoutReference(CHECKOUT);
const TAG = sandboxCartCheckoutOrderTag(CHECKOUT);
const VID = 'gid://shopify/ProductVariant/101';
const context = overrides => ({ shop: C.shop, shopId: C.shopId, token: TOKEN, deadline: Date.now() + 30000, ...overrides });
const cart = overrides => ({ lines: [{ variantId: VID, quantity: 2 }], discountCodes: [], destination: null, shippingRateHandle: null, ...overrides });
const money = n => ({ shopMoney: { amount: String(n), currencyCode: 'USD' }, presentmentMoney: { amount: String(n), currencyCode: 'USD' } });
const dollars = cents => (cents / 100).toFixed(2);
const conn = nodes => ({ nodes, pageInfo: { hasNextPage: false } });
const tax = n => ({ title: 'Sandbox native tax', rate: 0.08, channelLiable: false, priceSet: money(dollars(n)) });
function identity(scopes = ['read_products', 'write_draft_orders', 'write_orders']) {
  return { data: { shop: { id: C.shopId, myshopifyDomain: C.shop, currencyCode: 'USD' }, currentAppInstallation: { accessScopes: scopes.map(handle => ({ handle })) } } };
}
function variant({ shipping = false, taxable = false, id = VID, price = '10.00', ...overrides } = {}) {
  return { id, title: 'Default Title', price, taxable, requiresComponents: false, inventoryPolicy: 'DENY', sellableOnlineQuantity: 25,
    inventoryItem: { tracked: true, requiresShipping: shipping },
    product: { id: `gid://shopify/Product/${id.split('/').at(-1)}`, title: 'Native sandbox product', status: 'ACTIVE', publishedAt: '2026-01-01T00:00:00Z',
      isGiftCard: false, tags: [], requiresSellingPlan: false }, ...overrides };
}
function calculation(input, variants, { included = false, modify } = {}) {
  const selected = Boolean(input.shippingLine);
  const code = input.discountCodes[0];
  const itemOff = code === 'SAVE' ? 200 : 0;
  const shippingOff = code === 'FREESHIP' && selected ? 500 : 0;
  const lines = input.lineItems.map((l, i) => {
    const v = variants.find(x => x.id === l.variantId); const gross = Math.round(Number(v.price) * 100) * l.quantity; const off = i === 0 ? itemOff : 0;
    return { custom: false, isGiftCard: false, quantity: l.quantity, requiresShipping: v.inventoryItem.requiresShipping, taxable: v.taxable,
      product: { id: v.product.id, title: v.product.title }, variant: { id: v.id }, components: [], appliedDiscount: null,
      originalUnitPriceSet: money(v.price), originalTotalSet: money(dollars(gross)), discountedTotalSet: money(dollars(gross - off)), totalDiscountSet: money(dollars(off)) };
  });
  const original = lines.reduce((s, l) => s + Number(l.originalTotalSet.shopMoney.amount) * 100, 0);
  const subtotal = original - itemOff;
  const ship = selected ? 500 - shippingOff : 0;
  const itemTax = lines.reduce((s, l) => s + (l.taxable ? Math.round(Number(l.discountedTotalSet.shopMoney.amount) * 100 * 0.08 / (included ? 1.08 : 1)) : 0), 0);
  const shipTax = selected && variants.some(v => v.taxable) ? Math.round(ship * 0.08 / (included ? 1.08 : 1)) : 0;
  const taxes = itemTax + shipTax;
  const discount = itemOff + shippingOff;
  const n = { currencyCode: 'USD', presentmentCurrencyCode: 'USD', taxesIncluded: included, acceptAutomaticDiscounts: false,
    alerts: [], warnings: [], transformerFingerprint: null, appliedDiscount: null, lineItems: lines,
    discountCodes: code === 'BAD' ? [] : input.discountCodes,
    subtotalPriceSet: money(dollars(subtotal)), totalLineItemsPriceSet: money(dollars(original)), totalDiscountsSet: money(dollars(discount)),
    totalShippingPriceSet: money(dollars(ship)), totalTaxSet: money(dollars(taxes)), totalPriceSet: money(dollars(subtotal + ship + (included ? 0 : taxes))),
    taxLines: taxes ? [tax(taxes)] : [], availableShippingRates: variants.some(v => v.inventoryItem.requiresShipping)
      ? [{ handle: 'native-rate-1', title: 'Native ground', price: { amount: '5.00', currencyCode: 'USD' } }] : [],
    shippingLine: selected ? { title: 'Native ground', code: 'GROUND', source: 'shopify', shippingRateHandle: 'native-rate-1', isRemoved: false,
      originalPriceSet: money('5.00'), discountedPriceSet: money(dollars(ship)), taxLines: shipTax ? [tax(shipTax)] : [] } : null,
    platformDiscounts: discount ? [{ code, automaticDiscount: false, bxgyDiscount: false,
      discountClasses: [itemOff ? 'PRODUCT' : 'SHIPPING'], totalAmountPriceSet: money(dollars(discount)) }] : [],
  };
  modify?.(n, input);
  return { data: { draftOrderCalculate: { userErrors: [], calculatedDraftOrder: n } } };
}
function orderFromQuote(q, overrides = {}) {
  const nativeTax = t => ({ title: t.title, rate: Number(t.rate), channelLiable: t.channelLiable, priceSet: money(t.price) });
  const allocations = n => n > 0 ? [{ allocatedAmountSet: money(dollars(n)), discountApplication: { __typename: 'DiscountCodeApplication', code: q.discountCodes[0] } }] : [];
  const s = q.shippingLine;
  return { id: 'gid://shopify/Order/999', test: true, currencyCode: 'USD', presentmentCurrencyCode: 'USD', sourceIdentifier: REF, tags: ['mulch-whop-sandbox-cart', TAG],
    displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED', taxesIncluded: q.taxesIncluded, requiresShipping: q.lines.some(l => l.requiresShipping),
    cancelledAt: null, edited: false, estimatedTaxes: false, fulfillments: [], refunds: [],
    totalPriceSet: money(q.total), subtotalPriceSet: money(q.subtotal), totalTaxSet: money(q.tax), totalDiscountsSet: money(q.totalDiscounts),
    currentTotalPriceSet: money(q.total), currentSubtotalPriceSet: money(q.subtotal), currentTotalTaxSet: money(q.tax),
    currentShippingPriceSet: money(q.shipping), currentTotalDiscountsSet: money(q.totalDiscounts), totalOutstandingSet: money('0.00'), totalRefundedSet: money('0.00'),
    taxLines: q.taxLines.map(nativeTax), currentTaxLines: q.taxLines.map(nativeTax), discountCodes: q.discountCodes,
    discountApplications: conn(q._native.discount ? [{ __typename: 'DiscountCodeApplication', code: q.discountCodes[0] }] : []),
    shippingAddress: q.destination ? { ...q.destination, countryCodeV2: q.destination.countryCode, address2: null, firstName: null, lastName: RECIPIENT, company: null, phone: null } : null,
    shippingLines: conn(s ? [{ title: s.title, code: s.code, source: s.source, shippingRateHandle: null, isRemoved: false,
      originalPriceSet: money(s.originalPrice), discountedPriceSet: money(s.discountedPrice), taxLines: s.taxLines.map(nativeTax),
      discountAllocations: allocations(Math.round((Number(s.originalPrice) - Number(s.discountedPrice)) * 100)) }] : []),
    lineItems: conn(q.lines.map(l => ({ title: l.title, quantity: l.quantity, currentQuantity: l.quantity, requiresShipping: l.requiresShipping, taxable: l.taxable,
      isGiftCard: false, sellingPlan: null, variant: { id: l.variantId }, product: { id: l.productId }, originalUnitPriceSet: money(l.originalUnitPrice),
      originalTotalSet: money(dollars(Math.round(Number(l.originalUnitPrice) * 100) * l.quantity)), taxLines: l.taxLines.map(nativeTax),
      discountAllocations: allocations(Math.round(Number(l.originalUnitPrice) * 100) * l.quantity - Math.round(Number(l.discountedTotal) * 100)) }))),
    transactions: [{ test: true, kind: 'SALE', status: 'SUCCESS', gateway: C.gateway, amountSet: money(q.total) }], ...overrides };
}
function harness({ variants = [variant()], shop = identity(), quoteOptions = {}, lookupNodes = [], handler } = {}) {
  const calls = []; const configs = []; let nativeQuote; let createdOrder;
  const adapter = createSandboxCartShopify({ transportFactory: async (config, seam) => {
    configs.push(config); assert.equal(config.apiVersion, '2026-10'); assert.equal(config.storeDomain, C.shop); assert.equal(config.accessToken, TOKEN);
    assert.equal(config.retries, 0); assert.ok(seam.signal instanceof AbortSignal);
    return { request: async (query, options) => {
      calls.push({ query, variables: options.variables }); assert.equal(options.retries, 0);
      if (handler) { const result = await handler(query, options.variables, seam); if (result !== undefined) {
        if (query === CREATE) createdOrder = result?.data?.orderCreate?.order;
        return result;
      } }
      if (query === IDENTITY) return shop;
      if (query === CATALOG) return { data: { productVariants: conn(variants) } };
      if (query === VARIANTS) return { data: { nodes: variants } };
      if (query === CALCULATE) return calculation(options.variables.input, variants, quoteOptions);
      if (query === LOOKUP) return { data: { orders: conn(lookupNodes.length ? lookupNodes : (createdOrder ? [createdOrder] : [])) } };
      if (query === CREATE) { createdOrder = orderFromQuote(nativeQuote); return { data: { orderCreate: { userErrors: [], order: createdOrder } } }; }
      throw new Error('Unexpected offline operation');
    } };
  } });
  return { adapter, calls, configs, setQuote(q) { nativeQuote = structuredClone(q); } };
}
const code = expected => e => e.code === expected && !JSON.stringify(e).includes(TOKEN) && !e.message.includes(TOKEN);
const count = (h, query) => h.calls.filter(c => c.query === query).length;
async function getQuote(h, input = cart()) { const q = await h.adapter.quote(context(), input); h.setQuote(q); return q; }

test('strict context/cart/ref bounds fail before transport, and references are separate from fixed adapter', async () => {
  const h = harness();
  for (const bad of [context({ shop: 'other.myshopify.com' }), context({ shopId: 'gid://shopify/Shop/1' }), context({ token: 'bad token' }), context({ customer: {} })])
    await assert.rejects(h.adapter.catalog(bad), code('sandbox_shopify_input_invalid'));
  for (const bad of [cart({ customer: {} }), cart({ discountCodes: ['A', 'a'] }), cart({ lines: [{ variantId: VID, quantity: 21 }] }),
    cart({ lines: [{ variantId: VID, quantity: 1 }, { variantId: VID, quantity: 2 }] }), cart({ lines: [{ variantId: VID, quantity: 1, sellingPlanId: 'x' }] }),
    cart({ destination: { ...DEST, firstName: 'Do not accept names' } }), cart({ destination: { ...DEST, lastName: RECIPIENT } }),
    cart({ destination: { ...DEST, lastName: 'Do not accept names' } }), cart({ lines: Array.from({ length: 11 }, (_, i) => ({ variantId: `gid://shopify/ProductVariant/${i + 1}`, quantity: 1 })) })])
    await assert.rejects(h.adapter.quote(context(), bad), code('sandbox_shopify_input_invalid'));
  assert.equal(h.calls.length, 0);
  assert.match(REF, /^mulch-sandbox-cart-[0-9a-f]{64}$/); assert.equal(TAG.length, 55); assert.ok(TAG.length <= 55);
  assert.notEqual(REF, sandboxCheckoutReference(CHECKOUT)); assert.notEqual(TAG, sandboxCheckoutOrderTag(CHECKOUT));
  assert.throws(() => sandboxCartCheckoutReference('tag:evil OR test:false'), code('sandbox_shopify_input_invalid'));
});

test('catalog uses active published native variants and strips provider extras; policy exclusions are not public', async () => {
  assert.match(CATALOG, /productVariants\(first: 50, query: "published_status:published"\)/);
  assert.equal(CATALOG.includes('product_status:'), false);
  const variants = [variant({ privateExtra: 'do-not-leak' }), variant({ id: 'gid://shopify/ProductVariant/102', product: { ...variant().product, isGiftCard: true } }),
    variant({ id: 'gid://shopify/ProductVariant/103', product: { ...variant().product, tags: ['gift-card'] } }),
    variant({ id: 'gid://shopify/ProductVariant/104', product: { ...variant().product, status: 'DRAFT' } }),
    variant({ id: 'gid://shopify/ProductVariant/105', product: { ...variant().product, publishedAt: null } }),
    variant({ id: 'gid://shopify/ProductVariant/106', product: { ...variant().product, requiresSellingPlan: true } }),
    variant({ id: 'gid://shopify/ProductVariant/107', requiresComponents: true }), variant({ id: 'gid://shopify/ProductVariant/108', sellableOnlineQuantity: 0 })];
  const h = harness({ variants }); const result = await h.adapter.catalog(context());
  assert.deepEqual(result, { variants: [{ variantId: VID, productId: variant().product.id, title: 'Native sandbox product', variantTitle: 'Default Title',
    price: '10.00', currencyCode: 'USD', requiresShipping: false, taxable: false }], truncated: false });
  assert.equal(JSON.stringify(result).includes('do-not-leak'), false);
  const truncated = harness({ handler: query => query === CATALOG ? { data: { productVariants: { ...conn([variant()]), pageInfo: { hasNextPage: true } } } } : undefined });
  assert.equal((await truncated.adapter.catalog(context())).truncated, true);
});

test('identity and native grant are freshly checked for each operation, before catalog/calculate/write', async () => {
  const badIdentity = identity(); badIdentity.data.shop.currencyCode = 'EUR'; const h = harness({ shop: badIdentity });
  await assert.rejects(h.adapter.quote(context(), cart()), code('sandbox_shopify_identity_invalid')); assert.equal(h.calls.length, 1);
  const noCalc = harness({ shop: identity(['read_products', 'write_orders']) });
  await assert.rejects(noCalc.adapter.quote(context(), cart()), code('sandbox_shopify_scope_required')); assert.equal(count(noCalc, CALCULATE), 0);
  const good = harness(); const q = await getQuote(good); const noWrite = harness({ shop: identity(['read_orders']) });
  await assert.rejects(noWrite.adapter.create(context(), { checkoutId: CHECKOUT, quote: q }), code('sandbox_shopify_scope_required')); assert.equal(count(noWrite, LOOKUP), 0);
  assert.equal(await noWrite.adapter.reconcile(context(), { checkoutId: CHECKOUT, quote: q }), null);
});

test('quote fetches fresh native variants and calculation, never creates/completes a draft; availability and gross stay bounded', async () => {
  const h = harness(); const q = await getQuote(h);
  assert.deepEqual(h.calls.map(c => c.query), [IDENTITY, VARIANTS, CALCULATE]);
  assert.deepEqual(h.calls[1].variables, { ids: [VID] });
  assert.deepEqual(h.calls[2].variables.input, { lineItems: [{ variantId: VID, quantity: 2 }], presentmentCurrencyCode: 'USD', discountCodes: [],
    acceptAutomaticDiscounts: false, taxExempt: false, useCustomerDefaultAddress: false });
  assert.equal(q.ready, true); assert.equal(q.total, '20.00'); assert.equal(q.shippingLine, null); assert.equal(q.tax, '0.00'); assert.equal(q.version, 1);
  assert.equal(/draftOrderCreate|draftOrderComplete|cartCreate/.test(CALCULATE), false);
  for (const v of [variant({ sellableOnlineQuantity: 1 }), variant({ price: '300.00' })]) {
    const blocked = harness({ variants: [v] });
    await assert.rejects(blocked.adapter.quote(context(), cart()), code('sandbox_cart_variant_unavailable')); assert.equal(count(blocked, CALCULATE), 0);
  }
});

test('ten native variant lines at quantity twenty and USD500 gross are supported, but aggregate over-limit never calculates', async () => {
  const variants = Array.from({ length: 10 }, (_, i) => variant({ id: `gid://shopify/ProductVariant/${i + 101}`, price: '2.50' }));
  const input = cart({ lines: variants.map(v => ({ variantId: v.id, quantity: 20 })) });
  const h = harness({ variants }); const q = await getQuote(h, input);
  assert.equal(q.lines.length, 10); assert.equal(q.total, '500.00');
  assert.equal((await h.adapter.create(context(), { checkoutId: CHECKOUT, quote: q })).total, '500.00');
  const over = harness({ variants: variants.map(v => ({ ...v, price: '2.51' })) });
  await assert.rejects(over.adapter.quote(context(), input), code('sandbox_cart_quote_invalid')); assert.equal(count(over, CALCULATE), 0);
});

test('shipping is two-phase: no handle is not ready, real available rate only, then native price and exact taxes', async () => {
  const h = harness({ variants: [variant({ shipping: true, taxable: true })] });
  const provisional = await getQuote(h, cart({ destination: { ...DEST } }));
  assert.equal(provisional.ready, false); assert.equal(provisional.shipping, '0.00'); assert.equal(provisional.shippingLine, null);
  assert.deepEqual(provisional.shippingOptions, [{ handle: 'native-rate-1', title: 'Native ground', price: '5.00' }]);
  await assert.rejects(h.adapter.create(context(), { checkoutId: CHECKOUT, quote: provisional }), code('sandbox_cart_quote_invalid'));
  const q = await getQuote(h, cart({ destination: { ...DEST }, shippingRateHandle: 'native-rate-1' }));
  assert.equal(q.ready, true); assert.equal(q.shipping, '5.00'); assert.equal(q.tax, '2.00'); assert.equal(q.total, '27.00');
  assert.equal(q.lines[0].taxLines[0].price, '1.60'); assert.equal(q.shippingLine.taxLines[0].price, '0.40');
  assert.deepEqual(h.calls.filter(c => c.query === CALCULATE).at(-1).variables.input.shippingLine, { shippingRateHandle: 'native-rate-1' });
  assert.equal((await h.adapter.create(context(), { checkoutId: CHECKOUT, quote: q })).total, '27.00');
  const nativeInput = h.calls.find(c => c.query === CREATE).variables.order;
  assert.equal(nativeInput.taxesIncluded, false);
  assert.deepEqual(nativeInput.lineItems[0].taxLines[0].priceSet, money('1.60'));
  assert.deepEqual(nativeInput.shippingLines[0].taxLines[0].priceSet, money('0.40'));
  assert.deepEqual(nativeInput.transactions[0].amountSet, money('27.00'));
  const invalid = harness({ variants: [variant({ shipping: true })] });
  await assert.rejects(invalid.adapter.quote(context(), cart({ destination: { ...DEST }, shippingRateHandle: 'invented' })), code('sandbox_cart_shipping_invalid'));
  assert.equal(count(invalid, CALCULATE), 1);
  const changed = harness({ variants: [variant({ shipping: true })], quoteOptions: { modify(n, input) { if (input.shippingLine) n.shippingLine.originalPriceSet = money('6.00'); } } });
  await assert.rejects(changed.adapter.quote(context(), cart({ destination: { ...DEST }, shippingRateHandle: 'native-rate-1' })), code('sandbox_cart_shipping_invalid'));
});

test('native discounts and included tax are preserved without changing original variant price', async () => {
  const h = harness({ variants: [variant({ taxable: true })], quoteOptions: { included: true } });
  const q = await getQuote(h, cart({ discountCodes: ['save'] }));
  assert.equal(q.taxesIncluded, true); assert.equal(q.subtotal, '18.00'); assert.equal(q.total, '18.00'); assert.equal(q.totalDiscounts, '2.00');
  assert.equal(q.lines[0].originalUnitPrice, '10.00'); assert.equal(q.lines[0].discountedTotal, '18.00');
  assert.equal(q.tax, '1.33'); assert.equal(q.lines[0].taxLines[0].price, '1.33');
  assert.deepEqual(q._native, { apiVersion: '2026-10', discount: { kind: 'items-fixed', code: 'SAVE', amount: '2.00' } });
  const result = await h.adapter.create(context(), { checkoutId: CHECKOUT, quote: q }); assert.equal(result.test, true); assert.equal(result.total, q.total);
  const input = h.calls.find(c => c.query === CREATE).variables;
  assert.equal(input.order.lineItems[0].variantId, VID); assert.deepEqual(input.order.lineItems[0].priceSet, money('10.00'));
  assert.deepEqual(input.order.discountCode, { itemFixedDiscountCode: { code: 'SAVE', amountSet: money('2.00') } });
  assert.deepEqual(input.order.lineItems[0].taxLines, q.lines[0].taxLines.map(t => ({ title: t.title, rate: t.rate, channelLiable: t.channelLiable, priceSet: money(t.price) })));
  assert.equal(Object.hasOwn(input.order, 'taxLines'), false); assert.equal(Object.hasOwn(input.order.lineItems[0], 'appliedDiscount'), false);
});

test('full native free-shipping code maps to supported input, original shipping price and native taxes remain explicit', async () => {
  const h = harness({ variants: [variant({ shipping: true, taxable: true })] });
  const q = await getQuote(h, cart({ discountCodes: ['FREESHIP'], destination: { ...DEST }, shippingRateHandle: 'native-rate-1' }));
  assert.equal(q.shipping, '0.00'); assert.equal(q.shippingLine.originalPrice, '5.00'); assert.equal(q.totalDiscounts, '5.00');
  assert.equal(q.tax, '1.60'); assert.equal(q.total, '21.60'); assert.deepEqual(q.shippingLine.taxLines, []);
  await h.adapter.create(context(), { checkoutId: CHECKOUT, quote: q });
  const v = h.calls.find(c => c.query === CREATE).variables;
  assert.deepEqual(v.order.discountCode, { freeShippingDiscountCode: { code: 'FREESHIP' } }); assert.deepEqual(v.order.shippingLines[0].priceSet, money('5.00'));
  assert.deepEqual(v.order.shippingLines[0].taxLines, []); assert.deepEqual(v.order.lineItems[0].taxLines[0].priceSet, money('1.60'));
  assert.deepEqual(v.order.shippingAddress, { ...DEST, lastName: 'Sandbox Test' }); assert.equal(Object.hasOwn(v.order.shippingLines[0], 'shippingRateHandle'), false);
});

test('single-line quantity twenty retains one fixed item discount and exact included line/shipping taxes', async () => {
  const h = harness({ variants: [variant({ shipping: true, taxable: true })], quoteOptions: { included: true } });
  const q = await getQuote(h, cart({ lines: [{ variantId: VID, quantity: 20 }], discountCodes: ['SAVE'], destination: { ...DEST }, shippingRateHandle: 'native-rate-1' }));
  const before = structuredClone(q);
  assert.equal(q.lines[0].quantity, 20); assert.equal(q.lines[0].originalUnitPrice, '10.00'); assert.equal(q.lines[0].discountedTotal, '198.00');
  assert.equal(q.totalDiscounts, '2.00'); assert.equal(q.subtotal, '198.00'); assert.equal(q.shipping, '5.00');
  assert.equal(q.taxesIncluded, true); assert.equal(q.tax, '15.04'); assert.equal(q.total, '203.00');
  assert.equal(q.lines[0].taxLines[0].price, '14.67'); assert.equal(q.shippingLine.taxLines[0].price, '0.37');
  assert.equal((await h.adapter.create(context(), { checkoutId: CHECKOUT, quote: q })).total, '203.00');
  const input = h.calls.find(c => c.query === CREATE).variables.order;
  assert.equal(input.lineItems[0].quantity, 20); assert.deepEqual(input.lineItems[0].priceSet, money('10.00'));
  assert.deepEqual(input.discountCode, { itemFixedDiscountCode: { code: 'SAVE', amountSet: money('2.00') } });
  assert.equal(input.taxesIncluded, true); assert.deepEqual(input.lineItems[0].taxLines[0].priceSet, money('14.67'));
  assert.deepEqual(input.shippingLines[0].priceSet, money('5.00')); assert.deepEqual(input.shippingLines[0].taxLines[0].priceSet, money('0.37'));
  assert.deepEqual(input.transactions[0].amountSet, money('203.00')); assert.equal(count(h, CREATE), 1);
  assert.deepEqual(q, before);
});

test('balanced partial-shipping, combined-class and order-only discount allocations are rejected before TEST creation', async () => {
  const shippingCart = discountCode => cart({ discountCodes: [discountCode], destination: { ...DEST }, shippingRateHandle: 'native-rate-1' });
  const cases = [
    { name: 'partial shipping discount', input: shippingCart('FREESHIP'), shipping: true, reason: 'discount_allocation', modify(n, input) {
      if (!input.shippingLine) return;
      n.shippingLine.discountedPriceSet = money('3.00'); n.totalShippingPriceSet = money('3.00');
      n.totalDiscountsSet = money('2.00'); n.platformDiscounts[0].totalAmountPriceSet = money('2.00'); n.totalPriceSet = money('23.00');
    } },
    { name: 'one code combining product and shipping discounts', input: shippingCart('SAVE'), shipping: true, reason: 'discount_shape', modify(n, input) {
      if (!input.shippingLine) return;
      n.shippingLine.discountedPriceSet = money('3.00'); n.totalShippingPriceSet = money('3.00');
      n.totalDiscountsSet = money('4.00'); n.platformDiscounts[0].totalAmountPriceSet = money('4.00'); n.totalPriceSet = money('21.00');
      n.platformDiscounts[0].discountClasses = ['PRODUCT', 'SHIPPING'];
    } },
    { name: 'order-level subtotal discount without line allocation', input: cart({ discountCodes: ['SAVE'] }), shipping: false, reason: 'order_discount_allocation', modify(n) {
      n.lineItems[0].discountedTotalSet = money('20.00'); n.lineItems[0].totalDiscountSet = money('0.00');
      n.platformDiscounts[0].discountClasses = ['ORDER'];
    } },
  ];
  for (const item of cases) {
    const h = harness({ variants: [variant({ shipping: item.shipping })], quoteOptions: { modify: item.modify } });
    await assert.rejects(h.adapter.quote(context(), item.input), e => code('sandbox_cart_unsupported')(e) && e.details.reason === item.reason, item.name);
    assert.equal(count(h, CALCULATE), item.shipping ? 2 : 1, item.name); assert.equal(count(h, CREATE), 0, item.name);
  }
});

test('native address mapping supplies a fixed fictional lastName; silent omission stays uncertain and the quote is unchanged', async () => {
  let q;
  const h = harness({ variants: [variant({ shipping: true })], handler(query, variables) {
    if (query !== CREATE) return undefined;
    const node = orderFromQuote(q);
    // Native-shaped regression: orderCreate returns an order and no errors but drops a nameless address.
    node.shippingAddress = variables.order.shippingAddress?.lastName ? node.shippingAddress : null;
    return { data: { orderCreate: { userErrors: [], order: node } } };
  } });
  q = await getQuote(h, cart({ destination: { ...DEST }, shippingRateHandle: 'native-rate-1' }));
  const before = JSON.stringify(q);
  assert.equal(RECIPIENT, 'Sandbox Test');
  assert.equal((await h.adapter.create(context(), { checkoutId: CHECKOUT, quote: q })).total, q.total);
  assert.equal(JSON.stringify(q), before);
  assert.deepEqual(q.destination, DEST);
  assert.equal(Object.hasOwn(q.destination, 'lastName'), false);
  assert.deepEqual(h.calls.find(c => c.query === CREATE).variables.order.shippingAddress, { ...DEST, lastName: 'Sandbox Test' });
  for (const change of [n => { n.shippingAddress = null; }, n => { n.shippingAddress.lastName = null; },
    n => { n.shippingAddress.lastName = ''; }, n => { n.shippingAddress.lastName = 'Different fictional name'; },
    n => { n.shippingAddress.firstName = 'Do not accept names'; }]) {
    const node = orderFromQuote(q); change(node);
    const existing = harness({ lookupNodes: [node] });
    await assert.rejects(existing.adapter.create(context(), { checkoutId: CHECKOUT, quote: q }), code('sandbox_shopify_conflict'));
    assert.equal(count(existing, CREATE), 0);
    const dropped = harness({ handler: query => query === CREATE ? { data: { orderCreate: { userErrors: [], order: node } } } : undefined });
    await assert.rejects(dropped.adapter.create(context(), { checkoutId: CHECKOUT, quote: q }), code('sandbox_shopify_uncertain'));
    assert.equal(count(dropped, CREATE), 1);
  }
});

test('missing/inconsistent money, skipped/automatic/multiple discounts, alerts and unallocatable taxes all fail closed', async () => {
  const cases = [
    { input: cart({ discountCodes: ['BAD'] }), expected: 'sandbox_cart_discount_invalid' },
    { modify: n => { delete n.totalTaxSet; }, expected: 'sandbox_cart_quote_invalid' },
    { modify: n => { n.totalPriceSet = money('20.01'); }, expected: 'sandbox_cart_quote_invalid' },
    { modify: n => { n.totalPriceSet.presentmentMoney.currencyCode = 'EUR'; }, expected: 'sandbox_cart_quote_invalid' },
    { modify: n => { n.lineItems[0].originalTotalSet = money('19.99'); }, expected: 'sandbox_cart_quote_invalid' },
    { modify: n => { n.warnings = [{ __typename: 'DraftOrderWarning' }]; }, expected: 'sandbox_cart_quote_invalid' },
    { modify: n => { n.acceptAutomaticDiscounts = true; }, expected: 'sandbox_cart_unsupported' },
    { input: cart({ discountCodes: ['SAVE', 'OTHER'] }), expected: 'sandbox_cart_unsupported' },
    { input: cart({ discountCodes: ['SAVE'] }), modify: n => { n.platformDiscounts[0].bxgyDiscount = true; }, expected: 'sandbox_cart_unsupported' },
    { modify: n => { n.lineItems[0].components = [{ quantity: 1 }]; }, expected: 'sandbox_cart_unsupported' },
  ];
  for (const item of cases) {
    const h = harness({ quoteOptions: { modify: item.modify } });
    await assert.rejects(h.adapter.quote(context(), item.input || cart()), code(item.expected)); assert.equal(count(h, CREATE), 0);
  }
  const variants = [variant({ taxable: true }), variant({ id: 'gid://shopify/ProductVariant/102', taxable: true })];
  const twoLines = cart({ lines: variants.map(v => ({ variantId: v.id, quantity: 1 })) }); const taxBlocked = harness({ variants });
  await assert.rejects(taxBlocked.adapter.quote(context(), twoLines), code('sandbox_cart_unsupported'));
  const discountBlocked = harness({ variants: variants.map(v => ({ ...v, taxable: false })) });
  await assert.rejects(discountBlocked.adapter.quote(context(), { ...twoLines, discountCodes: ['SAVE'] }), code('sandbox_cart_unsupported'));
});

test('TEST order has exact external sale, BYPASS, no receipts/customer/fulfillment writes and immutable snapshot', async () => {
  const h = harness(); const q = await getQuote(h); const expected = structuredClone(q);
  const result = await h.adapter.create(context(), { checkoutId: CHECKOUT, quote: q });
  assert.equal(result.noMoney, true); assert.equal(result.mulchPaymentVerified, false); assert.equal(result.shopifyFulfillmentVerified, false);
  assert.deepEqual(q, expected); assert.equal(JSON.stringify(result).includes(TOKEN), false);
  const v = h.calls.find(c => c.query === CREATE).variables;
  assert.deepEqual(v.options, { inventoryBehaviour: 'BYPASS', sendReceipt: false, sendFulfillmentReceipt: false });
  assert.equal(v.order.test, true); assert.deepEqual(v.order.tags, ['mulch-whop-sandbox-cart', TAG]); assert.equal(v.order.sourceIdentifier, REF);
  assert.deepEqual(v.order.transactions, [{ test: true, kind: 'SALE', status: 'SUCCESS', gateway: C.gateway, amountSet: money('20.00') }]);
  assert.equal(/customer|email|phone|fulfillment|sellingPlan|paymentDetails/.test(JSON.stringify(v)), false);
  assert.deepEqual(h.calls.filter(c => [IDENTITY, LOOKUP, CREATE].includes(c.query)).slice(-4).map(c => c.query), [IDENTITY, LOOKUP, CREATE, LOOKUP]);
  const altered = structuredClone(q); altered.total = '20.01'; const stop = harness();
  await assert.rejects(stop.adapter.create(context(), { checkoutId: CHECKOUT, quote: altered }), code('sandbox_cart_quote_invalid')); assert.equal(stop.calls.length, 0);
  const address = structuredClone(q); address.destination = { ...DEST, address1: 'Actual private street' };
  await assert.rejects(stop.adapter.create(context(), { checkoutId: CHECKOUT, quote: address }), code('sandbox_shopify_input_invalid')); assert.equal(stop.calls.length, 0);
});

test('full-reference plus canonical-tag preflight reuses only exact proof; duplicate/collision/read failure stop creation', async () => {
  const h = harness(); const q = await getQuote(h); const node = orderFromQuote(q); const prior = harness({ lookupNodes: [node] });
  assert.equal((await prior.adapter.create(context(), { checkoutId: CHECKOUT, quote: q })).id, node.id); assert.equal(count(prior, CREATE), 0);
  assert.deepEqual(prior.calls[1].variables, { query: `source_identifier:${REF} OR tag:${TAG}` });
  const duplicate = harness({ lookupNodes: [node, { ...node, id: 'gid://shopify/Order/1000' }] });
  await assert.rejects(duplicate.adapter.create(context(), { checkoutId: CHECKOUT, quote: q }), code('sandbox_shopify_duplicate'));
  const collision = harness({ lookupNodes: [{ ...node, sourceIdentifier: sandboxCartCheckoutReference('7b2eaf68-c485-4359-81f0-3b81e10e8e83') }] });
  await assert.rejects(collision.adapter.create(context(), { checkoutId: CHECKOUT, quote: q }), code('sandbox_shopify_conflict'));
  const unreadable = harness({ handler: query => query === LOOKUP ? { data: { orders: null }, errors: [{ message: `Denied ${TOKEN}` }] } : undefined });
  await assert.rejects(unreadable.adapter.create(context(), { checkoutId: CHECKOUT, quote: q }), code('sandbox_shopify_unavailable'));
  for (const blocked of [duplicate, collision, unreadable]) assert.equal(count(blocked, CREATE), 0);
});

test('proof rejects wrong native monetary lines/test transaction/shipping/tax/discount without treating returned mutation as success', async () => {
  const h = harness({ variants: [variant({ shipping: true, taxable: true })] });
  const q = await getQuote(h, cart({ discountCodes: ['SAVE'], destination: { ...DEST }, shippingRateHandle: 'native-rate-1' }));
  const modifications = [n => { n.test = false; }, n => { n.currentTotalPriceSet = money('0.00'); }, n => { n.transactions[0].test = false; },
    n => { n.lineItems.nodes[0].variant.id = 'gid://shopify/ProductVariant/2'; }, n => { n.lineItems.nodes[0].taxLines = []; },
    n => { n.lineItems.nodes[0].discountAllocations = []; }, n => { n.shippingLines.nodes[0].originalPriceSet = money('0.00'); },
    n => { n.transactions.push(n.transactions[0]); }, n => { n.lineItems.pageInfo.hasNextPage = true; }, n => { n.shippingAddress.address1 = 'Actual private street'; }];
  for (const change of modifications) {
    const n = orderFromQuote(q); change(n);
    const read = harness({ lookupNodes: [n] }); await assert.rejects(read.adapter.reconcile(context(), { checkoutId: CHECKOUT, quote: q }), code('sandbox_shopify_conflict'));
    const write = harness({ handler: query => query === CREATE ? { data: { orderCreate: { userErrors: [], order: n } } } : undefined });
    await assert.rejects(write.adapter.create(context(), { checkoutId: CHECKOUT, quote: q }), code('sandbox_shopify_uncertain')); assert.equal(count(write, CREATE), 1);
  }
});

test('known null-order rejection has safe diagnostics, address text is suppressed; all ambiguous outcomes remain uncertain with no retry', async () => {
  const h = harness(); const q = await getQuote(h);
  const rejected = harness({ handler: query => query === CREATE ? { data: { orderCreate: { order: null, userErrors: [{ code: 'INVALID', field: ['order', 'lineItems'], message: `Invalid line price ${TOKEN} secret@example.invalid` }] } } } : undefined });
  await assert.rejects(rejected.adapter.create(context(), { checkoutId: CHECKOUT, quote: q }), e => code('sandbox_shopify_rejected')(e) && e.details.noCreation === true
    && e.details.validationMessage.includes('Invalid line price') && !JSON.stringify(e).includes('secret@example.invalid'));
  const shipping = harness({ variants: [variant({ shipping: true })] }); const sq = await getQuote(shipping, cart({ destination: { ...DEST }, shippingRateHandle: 'native-rate-1' }));
  const privateRejected = harness({ handler: query => query === CREATE ? { data: { orderCreate: { order: null, userErrors: [{ field: ['order', 'shippingAddress'], message: 'Bad address 1 Actual Private Lane, PrivateTown ZZ 12345' }] } } } : undefined });
  await assert.rejects(privateRejected.adapter.create(context(), { checkoutId: CHECKOUT, quote: sq }), e => e.code === 'sandbox_shopify_rejected' && !JSON.stringify(e).includes('Private'));
  for (const [index, failure] of [() => { throw new Error(`Provider private ${TOKEN}`); }, () => ({ errors: [{ message: `Provider private ${TOKEN}` }] }),
    () => ({ data: { orderCreate: { order: null, userErrors: [] } } }), () => ({ data: { orderCreate: { order: orderFromQuote(q), userErrors: [{ field: null, message: 'Partial' }] } } })].entries()) {
    const uncertain = harness({ handler: query => query === CREATE ? failure() : undefined });
    await assert.rejects(uncertain.adapter.create(context(), { checkoutId: CHECKOUT, quote: q }), e => code('sandbox_shopify_uncertain')(e) && e.details.uncertain === true && !e.details.noCreation);
    assert.equal(count(uncertain, CREATE), 1);
    const reconciled = await uncertain.adapter.reconcile(context(), { checkoutId: CHECKOUT, quote: q });
    assert.equal(index === 3 ? reconciled?.test : reconciled, index === 3 ? true : null);
    assert.equal(count(uncertain, CREATE), 1);
  }
});

test('create/reconcile accept only frozen inventory modes, preserve legacy BYPASS, and prove supplied payment authorization', async () => {
  const qh = harness(); const q = await getQuote(qh);
  const legacy = harness(); legacy.setQuote(q); await legacy.adapter.create(context(), { checkoutId: CHECKOUT, quote: q });
  assert.equal(legacy.calls.find(c => c.query === CREATE).variables.options.inventoryBehaviour, 'BYPASS');
  const decrement = harness(); decrement.setQuote(q); await decrement.adapter.create(context(), { checkoutId: CHECKOUT, quote: q, inventoryBehaviour: 'DECREMENT_OBEYING_POLICY' });
  assert.equal(decrement.calls.find(c => c.query === CREATE).variables.options.inventoryBehaviour, 'DECREMENT_OBEYING_POLICY');
  const invalid = harness(); await assert.rejects(invalid.adapter.create(context(), { checkoutId: CHECKOUT, quote: q, inventoryBehaviour: 'ALLOW' }), code('sandbox_shopify_input_invalid'));
  assert.equal(invalid.calls.length, 0);
  const paymentId = 'pay_sandboxoriginal';
  const linked = harness({ handler(query, variables) {
    if (query !== CREATE) return undefined;
    const order = orderFromQuote(q); order.transactions[0].authorizationCode = paymentId;
    return { data: { orderCreate: { userErrors: [], order } } };
  } });
  await linked.adapter.create(context(), { checkoutId: CHECKOUT, quote: q, paymentId });
  const createCall = linked.calls.find(c => c.query === CREATE);
  assert.equal(createCall.variables.order.transactions[0].authorizationCode, paymentId);
  assert.equal(linked.calls.at(-1).query, LOOKUP);
});

test('deadlines abort hung SDK/factory and mutation timeout is uncertain, with no hidden second dispatch', async () => {
  const h = harness(); await assert.rejects(h.adapter.catalog(context({ deadline: Date.now() - 1 })), code('sandbox_shopify_deadline')); assert.equal(h.calls.length, 0);
  let signal; const hung = createSandboxCartShopify({ transportFactory: (_, seam) => { signal = seam.signal; return new Promise(() => {}); } });
  await assert.rejects(hung.catalog(context({ deadline: Date.now() + 35 })), code('sandbox_shopify_deadline')); assert.equal(signal.aborted, true);
  const q = await getQuote(h); const write = harness({ handler: (query, _, seam) => query === CREATE ? (signal = seam.signal, new Promise(() => {})) : undefined });
  await assert.rejects(write.adapter.create(context({ deadline: Date.now() + 60 }), { checkoutId: CHECKOUT, quote: q }), code('sandbox_shopify_uncertain'));
  assert.equal(signal.aborted, true); assert.equal(count(write, CREATE), 1);
});

function response(body, status = 200, version = '2026-10') {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...(version ? { 'X-Shopify-API-Version': version } : {}) } });
}
async function mockedFetch(handler, work) { const previous = globalThis.fetch; globalThis.fetch = handler; try { return await work(); } finally { globalThis.fetch = previous; } }

test('installed official SDK 2.0.1 is exercised offline: exact endpoint/version/token/redirect guard, calculation and single TEST mutation', async () => {
  let q; let created; const calls = []; const v = variant();
  await mockedFetch(async (url, init) => {
    assert.equal(url, `https://${C.shop}/admin/api/2026-10/graphql.json`); assert.equal(init.method, 'POST'); assert.equal(init.redirect, 'error');
    assert.equal(new Headers(init.headers).get('X-Shopify-Access-Token'), TOKEN); assert.ok(init.signal instanceof AbortSignal);
    const request = JSON.parse(init.body); calls.push(request.query);
    if (request.query === IDENTITY) return response(identity());
    if (request.query === VARIANTS) return response({ data: { nodes: [v] } });
    if (request.query === CALCULATE) return response(calculation(request.variables.input, [v]));
    if (request.query === LOOKUP) return response({ data: { orders: conn(created ? [created] : []) } });
    assert.equal(request.query, CREATE); assert.equal(request.variables.order.test, true); assert.equal(request.variables.options.inventoryBehaviour, 'BYPASS');
    created = orderFromQuote(q); return response({ data: { orderCreate: { order: created, userErrors: [] } } });
  }, async () => {
    const adapter = createSandboxCartShopify(); q = await adapter.quote(context(), cart());
    assert.equal((await adapter.create(context(), { checkoutId: CHECKOUT, quote: q })).total, '20.00');
  });
  assert.deepEqual(calls, [IDENTITY, VARIANTS, CALCULATE, IDENTITY, LOOKUP, CREATE, LOOKUP]);
});

test('installed SDK HTTP/version/body-size failures are safe and never retried; fetch seam blocks wrong URL and repeated fetch', async () => {
  const qh = harness(); const q = await getQuote(qh);
  const failures = [() => response({}, 429), () => response({}, 503), () => response({}, 200, '2027-01'), () => response({}, 200, null),
    () => response({ oversized: 'x'.repeat(270000) }), () => new Response('bad json', { headers: { 'Content-Type': 'application/json', 'X-Shopify-API-Version': '2026-10' } })];
  for (const failure of failures) {
    let writes = 0;
    await mockedFetch(async (_, init) => { const { query } = JSON.parse(init.body);
      if (query === IDENTITY) return response(identity()); if (query === LOOKUP) return response({ data: { orders: conn([]) } }); writes++; return failure();
    }, async () => { await assert.rejects(createSandboxCartShopify().create(context(), { checkoutId: CHECKOUT, quote: q }), code('sandbox_shopify_uncertain')); });
    assert.equal(writes, 1);
  }
  let fetched = 0;
  await mockedFetch(async () => { fetched++; return response(identity()); }, async () => {
    const wrong = createSandboxCartShopify({ transportFactory: config => ({ request: () => config.customFetchApi('https://other.myshopify.com/admin/api/2026-10/graphql.json', { method: 'POST', headers: { 'X-Shopify-Access-Token': TOKEN } }) }) });
    await assert.rejects(wrong.catalog(context()), code('sandbox_shopify_unavailable')); assert.equal(fetched, 0);
    const twice = createSandboxCartShopify({ transportFactory: config => ({ request: async () => {
      const url = `https://${C.shop}/admin/api/2026-10/graphql.json`; const init = { method: 'POST', headers: { 'X-Shopify-Access-Token': TOKEN } };
      await config.customFetchApi(url, init); await config.customFetchApi(url, init);
    } }) });
    await assert.rejects(twice.catalog(context()), code('sandbox_shopify_unavailable')); assert.equal(fetched, 1);
  });
});

test('only the exact owner-approved address repair can recognize edited:true, with unchanged frozen quote and full native proof', async () => {
  const checkoutId = 'efdd3434-9db6-4daf-9b7d-6210ff61b795';
  const q = { version: 1, currencyCode: 'USD', ready: true, taxesIncluded: false, subtotal: '24.95', shipping: '8.00', tax: '0.00', total: '32.95', totalDiscounts: '0.00',
    lines: [{ variantId: 'gid://shopify/ProductVariant/68681679339771', productId: 'gid://shopify/Product/15498152968443', title: 'Selling Plans Ski Wax', quantity: 1, originalUnitPrice: '24.95', discountedTotal: '24.95', requiresShipping: true, taxable: true, taxLines: [] }],
    shippingLine: { handle: 'eyJhbGciOiJIUzI1NiJ9.eyJ0aXRsZSI6IlN0YW5kYXJkIiwiY29kZSI6IlN0YW5kYXJkIiwic291cmNlIjoic2hvcGlmeSIsInByaWNlIjoiOC4wIiwiY3VycmVuY3kiOiJVU0QiLCJwcmljZV9wcmVzZW50bWVudCI6IjguMCIsImN1cnJlbmN5X3ByZXNlbnRtZW50IjoiVVNEIiwiZXN0aW1hdGVkX2RlbGl2ZXJ5X3RpbWVfcmFuZ2UiOm51bGwsImdyb3VwX2lkIjpudWxsfQ.BGvp0AdEsM9pzOE8-yLliZB9DReAtg3Hi-MmftQObZ8', title: 'Standard', code: 'Standard', source: 'shopify', originalPrice: '8.00', discountedPrice: '8.00', taxLines: [] },
    shippingOptions: [
      { handle: 'eyJhbGciOiJIUzI1NiJ9.eyJ0aXRsZSI6IlN0YW5kYXJkIiwiY29kZSI6IlN0YW5kYXJkIiwic291cmNlIjoic2hvcGlmeSIsInByaWNlIjoiOC4wIiwiY3VycmVuY3kiOiJVU0QiLCJwcmljZV9wcmVzZW50bWVudCI6IjguMCIsImN1cnJlbmN5X3ByZXNlbnRtZW50IjoiVVNEIiwiZXN0aW1hdGVkX2RlbGl2ZXJ5X3RpbWVfcmFuZ2UiOm51bGwsImdyb3VwX2lkIjpudWxsfQ.BGvp0AdEsM9pzOE8-yLliZB9DReAtg3Hi-MmftQObZ8', title: 'Standard', price: '8.00' },
      { handle: 'eyJhbGciOiJIUzI1NiJ9.eyJ0aXRsZSI6IkV4cHJlc3MiLCJjb2RlIjoiRXhwcmVzcyIsInNvdXJjZSI6InNob3BpZnkiLCJwcmljZSI6IjE1LjAiLCJjdXJyZW5jeSI6IlVTRCIsInByaWNlX3ByZXNlbnRtZW50IjoiMTUuMCIsImN1cnJlbmN5X3ByZXNlbnRtZW50IjoiVVNEIiwiZXN0aW1hdGVkX2RlbGl2ZXJ5X3RpbWVfcmFuZ2UiOm51bGwsImdyb3VwX2lkIjpudWxsfQ.oNP6diprjxAFqZDRrubkm5XADIZbvAlyLopDvNChzD0', title: 'Express', price: '15.00' } ],
    taxLines: [], discountCodes: [], destination: { ...DEST }, _native: { apiVersion: '2026-10', discount: null } };
  const node = orderFromQuote(q, { id: 'gid://shopify/Order/19079357989115', sourceIdentifier: sandboxCartCheckoutReference(checkoutId), tags: ['mulch-whop-sandbox-cart', sandboxCartCheckoutOrderTag(checkoutId)], edited: true });
  const good = harness({ lookupNodes: [node] });
  assert.equal((await good.adapter.reconcile(context(), { checkoutId, quote: q })).id, node.id);
  assert.equal(count(good, CREATE), 0);
  for (const change of [n => { n.id = 'gid://shopify/Order/999'; }, n => { n.shippingAddress = null; }, n => { n.shippingAddress.lastName = 'Different name'; },
    n => { n.currentTotalPriceSet = money('33.95'); }, n => { n.lineItems.nodes[0].quantity = 2; }, n => { n.transactions[0].test = false; }, n => { n.refunds = [{ id: 'gid://shopify/Refund/1' }]; }]) {
    const changed = structuredClone(node); change(changed);
    const blocked = harness({ lookupNodes: [changed] });
    await assert.rejects(blocked.adapter.reconcile(context(), { checkoutId, quote: q }), code('sandbox_shopify_conflict'));
    assert.equal(count(blocked, CREATE), 0);
  }
  const changedQuote = structuredClone(q); changedQuote.shippingOptions[1].handle = 'different-native-rate';
  await assert.rejects(harness({ lookupNodes: [node] }).adapter.reconcile(context(), { checkoutId, quote: changedQuote }), code('sandbox_shopify_conflict'));
  const generic = harness(); const genericQuote = await getQuote(generic);
  await assert.rejects(harness({ lookupNodes: [orderFromQuote(genericQuote, { edited: true })] }).adapter.reconcile(context(), { checkoutId: CHECKOUT, quote: genericQuote }), code('sandbox_shopify_conflict'));
});
