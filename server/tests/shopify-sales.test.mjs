import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeShopifySales } from '../src/shopify-sales.js';
import { AppError } from '../src/security.js';

const STORE_ID = '00000000-0000-4000-8000-000000000001';
const SYNCED_AT = '2026-12-04T12:00:00.000Z';
const money = (amount = '10.00', currencyCode = 'USD') => ({ amount, currencyCode });
function order(id = 1, changes = {}) {
  const code = changes.currencyCode || 'USD';
  return {
    id: `gid://shopify/Order/${id}`, name: `#${id}`, createdAt: '2026-12-01T12:00:00.000Z', updatedAt: '2026-12-02T12:00:00.000Z',
    currencyCode: code, displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED',
    currentTotalPrice: money('10.00', code), currentSubtotalPrice: money('8.00', code), currentTotalTax: money('1.00', code),
    source: 'shopify-read-only', mulchPaymentVerified: false, shopifyFulfillmentVerified: false,
    test: false, cancelledAt: null, totalReceived: money('10.00', code), totalRefunded: money('0.00', code),
    currentShippingPrice: money('1.00', code), currentTotalDiscounts: money('0.00', code), ...changes,
  };
}
function snapshot(items = [], changes = {}) {
  const { sync = {}, ...rest } = changes;
  return {
    configured: true, connected: true, status: 'connected', shopDomain: 'fixture.myshopify.com', shopId: 'gid://shopify/Shop/123',
    apiVersion: '2026-10', scopes: ['read_products', 'read_orders'], orderWindowDays: 60,
    sync: { state: 'completed', lastSyncedAt: SYNCED_AT, products: 0, orders: items.length, truncated: false, ...sync },
    items, ...rest,
  };
}
const summarize = value => summarizeShopifySales(value, STORE_ID);
const group = value => summarize(value).summary.currencies[0];
function rejects(value) {
  assert.throws(() => summarize(value), error => {
    assert.ok(error instanceof AppError);
    assert.equal(error.code, 'shopify_sales_invalid'); assert.equal(error.status, 503);
    assert.equal(error.message, 'Shopify sales snapshot is incomplete or invalid. Refresh the store before reporting sales.');
    assert.equal(error.details, undefined);
    return true;
  });
}
function deepFreeze(value) {
  if (value && typeof value === 'object') { Object.values(value).forEach(deepFreeze); Object.freeze(value); }
  return value;
}

// Only synthetic records are used. These tests make no provider, DB or browser calls.
test('decimal totals are exact and each money metric is calculated independently', () => {
  const items = [
    order(1, { currentTotalPrice: money('0.10'), currentSubtotalPrice: money('0.08'), currentTotalTax: money('0.02'), currentShippingPrice: money('0.01'), currentTotalDiscounts: money('-0.01'), totalReceived: money('0.10'), totalRefunded: money('0.01') }),
    order(2, { currentTotalPrice: money('0.20'), currentSubtotalPrice: money('0.16'), currentTotalTax: money('0.04'), currentShippingPrice: money('0.02'), currentTotalDiscounts: money('0.02'), totalReceived: money('0.20'), totalRefunded: money('0.02') }),
  ];
  assert.deepEqual(group(snapshot(items)), {
    currencyCode: 'USD', orders: 2, ordersWithPayments: 2, currentTotal: '0.30', subtotal: '0.24', tax: '0.06',
    shipping: '0.03', discounts: '0.01', received: '0.30', refunded: '0.03', netReceived: '0.27', averageReceived: '0.15',
  });
});

test('currencies are isolated and sorted; AOV uses Intl JPY0, USD2 and KWD3 half-up precision', () => {
  const result = summarize(snapshot([
    order(1, { currencyCode: 'USD', totalReceived: money('1.005', 'USD') }),
    order(2, { currencyCode: 'KWD', totalReceived: money('1.2345', 'KWD') }),
    order(3, { currencyCode: 'JPY', totalReceived: money('150.5', 'JPY') }),
  ]));
  assert.deepEqual(result.summary.currencies.map(item => item.currencyCode), ['JPY', 'KWD', 'USD']);
  assert.deepEqual(result.summary.currencies.map(item => [item.orders, item.received, item.averageReceived]), [
    [1, '150.5', '151'], [1, '1.2345', '1.235'], [1, '1.005', '1.01'],
  ]);
});

test('AOV divides original receipts by positive-payment orders, not all orders or current totals', () => {
  const result = group(snapshot([
    order(1, { totalReceived: money('1.00') }),
    order(2, { totalReceived: money('0.00') }),
    order(3, { totalReceived: money('2.01') }),
  ]));
  assert.equal(result.orders, 3); assert.equal(result.ordersWithPayments, 2);
  assert.equal(result.received, '3.01'); assert.equal(result.averageReceived, '1.51');
});

test('signed and differently scaled decimals retain exact negatives including negative half-up AOV', () => {
  const result = group(snapshot([
    order(1, { currentTotalPrice: money('-2.0'), totalReceived: money('-2.010'), totalRefunded: money('-0.50') }),
    order(2, { currentTotalPrice: money('+1.00'), totalReceived: money('+1.005'), totalRefunded: money('0.00') }),
  ]));
  assert.equal(result.currentTotal, '-1.00'); assert.equal(result.received, '-1.005');
  assert.equal(result.refunded, '-0.50'); assert.equal(result.netReceived, '-0.505');
  assert.equal(result.ordersWithPayments, 1); assert.equal(result.averageReceived, '-1.01');
});

test('test orders and unknown legacy classification are excluded from all currency financial groups', () => {
  const cancelledAt = '2026-12-03T12:00:00.000Z';
  const legacy = order(4, { currencyCode: 'KWD', cancelledAt }); delete legacy.test;
  const result = summarize(snapshot([
    order(1, { cancelledAt }), order(2, { test: true, cancelledAt, currencyCode: 'JPY' }),
    order(3, { test: null, cancelledAt, currencyCode: 'KWD' }), legacy, order(5),
  ]));
  assert.deepEqual(result.summary, {
    importedOrders: 5, liveOrders: 2, testOrders: 1, unclassifiedOrders: 2, cancelledOrders: 1,
    currencies: [{ currencyCode: 'USD', orders: 2, ordersWithPayments: 2, currentTotal: '20.00', subtotal: '16.00', tax: '2.00',
      shipping: '2.00', discounts: '0.00', received: '20.00', refunded: '0.00', netReceived: '20.00', averageReceived: '10.00' }],
  });
  assert.equal(result.items.find(item => item.id === legacy.id).test, null);
});

test('legacy missing receipt/refund/shipping/discount fields project to null, never invented zeros', () => {
  const legacy = order();
  for (const field of ['totalReceived', 'totalRefunded', 'currentShippingPrice', 'currentTotalDiscounts', 'cancelledAt']) delete legacy[field];
  const result = summarize(snapshot([legacy])); const totals = result.summary.currencies[0];
  for (const field of ['totalReceived', 'totalRefunded', 'currentShippingPrice', 'currentTotalDiscounts', 'cancelledAt']) assert.equal(result.items[0][field], null);
  for (const field of ['shipping', 'discounts', 'received', 'refunded', 'netReceived', 'averageReceived', 'ordersWithPayments']) assert.equal(totals[field], null, field);
  assert.equal(totals.currentTotal, '10.00'); assert.equal(totals.subtotal, '8.00'); assert.equal(totals.tax, '1.00');
});

test('any missing contributor nulls that entire metric, not just the missing row', () => {
  const result = group(snapshot([order(1), order(2, { totalReceived: null, currentShippingPrice: null })]));
  for (const field of ['received', 'ordersWithPayments', 'netReceived', 'averageReceived', 'shipping']) assert.equal(result[field], null, field);
  assert.equal(result.currentTotal, '20.00'); assert.equal(result.refunded, '0.00'); assert.equal(result.discounts, '0.00');
  const separate = group(snapshot([order(1), order(2, { totalRefunded: null, currentTotalDiscounts: null })]));
  assert.equal(separate.refunded, null); assert.equal(separate.netReceived, null); assert.equal(separate.discounts, null);
  assert.equal(separate.received, '20.00'); assert.equal(separate.ordersWithPayments, 2); assert.equal(separate.averageReceived, '10.00');
});

test('zero known receipts are legitimate totals but do not invent an AOV; negative receipts are not positive payments', () => {
  const result = group(snapshot([order(1, { totalReceived: money('-0.00') }), order(2, { totalReceived: money('0') })]));
  assert.equal(result.received, '0.00'); assert.equal(result.netReceived, '0.00');
  assert.equal(result.ordersWithPayments, 0); assert.equal(result.averageReceived, null);
  const negative = group(snapshot([order(1, { totalReceived: money('-5.00') })]));
  assert.equal(negative.received, '-5.00'); assert.equal(negative.ordersWithPayments, 0); assert.equal(negative.averageReceived, null);
});

test('refunds are subtracted once from original receipts and never again from Shopify current totals', () => {
  const refunded = group(snapshot([order(1, { currentTotalPrice: money('70.00'), totalReceived: money('100.00'), totalRefunded: money('30.00') })]));
  assert.equal(refunded.currentTotal, '70.00'); assert.equal(refunded.received, '100.00');
  assert.equal(refunded.netReceived, '70.00'); assert.equal(refunded.averageReceived, '100.00');
  const excessive = group(snapshot([order(1, { totalReceived: money('10.00'), totalRefunded: money('20.00') })]));
  assert.equal(excessive.netReceived, '-10.00');
});

test('empty and never-successfully-synced snapshots have honest counts with no currency revenue report', () => {
  const expected = { importedOrders: 0, liveOrders: 0, testOrders: 0, unclassifiedOrders: 0, cancelledOrders: 0, currencies: [] };
  assert.deepEqual(summarize(snapshot()).summary, expected);
  const never = summarize(snapshot([], { configured: false, connected: false, status: 'not_configured', sync: { state: 'never', lastSyncedAt: null } }));
  assert.deepEqual(never.summary, expected); assert.equal(never.sync.lastSyncedAt, null);
  const failed = summarize(snapshot([order()], { sync: { state: 'error', lastSyncedAt: null } }));
  assert.equal(failed.summary.importedOrders, 1); assert.equal(failed.summary.liveOrders, 1); assert.deepEqual(failed.summary.currencies, []);
  const legacy = order(); delete legacy.test;
  assert.deepEqual(summarize(snapshot([legacy])).summary.currencies, []);
});

test('a prior successful snapshot remains reportable during subsequent error or running sync states', () => {
  for (const state of ['error', 'running']) {
    const result = summarize(snapshot([order()], { sync: { state, message: 'A previous sync was interrupted. Run another bounded sync.' } }));
    assert.equal(result.sync.state, state); assert.equal(result.sync.lastSyncedAt, SYNCED_AT);
    assert.equal(result.summary.currencies[0].received, '10.00');
  }
});

test('bounded coverage is always 60 days / 1000 orders, with partial from sync metadata only', () => {
  for (const [changes, partial] of [
    [{}, false], [{ sync: { truncated: true } }, true], [{ sync: { state: 'partial', truncated: false } }, true],
    [{ truncated: true, fullHistory: true }, false],
  ]) {
    assert.deepEqual(summarize(snapshot([], changes)).coverage, { windowDays: 60, maxOrders: 1000, fullHistory: false, partial });
  }
});

test('all imported orders are sorted newest first by timestamp, never mutated or limited to a dashboard page', () => {
  const input = deepFreeze(snapshot([
    order(1, { createdAt: '2026-12-01T12:00:00.000Z' }),
    order(2, { createdAt: '2026-12-01T12:00:00+02:00' }),
    order(3, { createdAt: '2026-12-02T12:00:00.000Z' }),
  ]));
  const before = JSON.stringify(input); const result = summarize(input);
  assert.deepEqual(result.items.map(item => item.id), ['gid://shopify/Order/3', 'gid://shopify/Order/1', 'gid://shopify/Order/2']);
  assert.equal(JSON.stringify(input), before); assert.notEqual(result.items[0], input.items[2]);
  assert.notEqual(result.scopes, input.scopes); assert.notEqual(result.sync, input.sync);
});

test('40-character amounts aggregate over all 1000 rows without Number precision loss or output length limits', () => {
  const amount = '9'.repeat(40);
  const result = summarize(snapshot(Array.from({ length: 1000 }, (_, i) => order(i + 1, { currentTotalPrice: money(amount), totalReceived: money(amount) }))));
  const totals = result.summary.currencies[0];
  assert.equal(result.items.length, 1000); assert.equal(result.summary.importedOrders, 1000); assert.equal(totals.ordersWithPayments, 1000);
  assert.equal(totals.currentTotal, '9999999999999999999999999999999999999999000');
  assert.equal(totals.received, '9999999999999999999999999999999999999999000');
  assert.equal(totals.averageReceived, '9999999999999999999999999999999999999999.00');
  const tiny = `0.${'0'.repeat(37)}1`;
  const tinyTotal = group(snapshot(Array.from({ length: 1000 }, (_, i) => order(i + 1, { totalReceived: money(tiny) }))));
  assert.equal(tinyTotal.received, `0.${'0'.repeat(34)}1000`); assert.equal(tinyTotal.averageReceived, '0.00');
});

test('only whitelisted status/order/money/merchant metadata are returned; provider flags cannot claim payment verification', () => {
  const privateValue = 'fixture-private-not-a-real-secret';
  const input = snapshot([order(1, {
    source: 'untrusted-extra-source', mulchPaymentVerified: true, shopifyFulfillmentVerified: true,
    email: privateValue, customer: { email: privateValue }, shippingAddress: privateValue,
    transactions: [privateValue], accessToken: privateValue, rawProvider: privateValue,
    totalReceived: { ...money(), accessToken: privateValue, customer: privateValue },
  })], {
    ownerId: privateValue, secret_ciphertext: privateValue, clientSecret: privateValue,
    sync: { raw: privateValue },
    merchantApp: { enabled: true, ready: true, saved: true, clientId: 'public-fixture-client-id',
      applicationUrl: 'https://mulch.example.test', callbackUrl: 'https://mulch.example.test/api/shopify/callback', scopes: ['read_products', 'read_orders'],
      clientSecret: privateValue, accessToken: privateValue, raw: privateValue },
  });
  const result = summarize(input);
  assert.equal(JSON.stringify(result).includes(privateValue), false);
  assert.equal(result.source, 'shopify-read-only'); assert.equal(result.storeId, STORE_ID);
  assert.equal(result.items[0].source, 'shopify-read-only');
  assert.equal(result.items[0].mulchPaymentVerified, false); assert.equal(result.items[0].shopifyFulfillmentVerified, false);
  assert.deepEqual(result.items[0].totalReceived, money());
  assert.equal(result.merchantApp.clientId, 'public-fixture-client-id');
  assert.deepEqual(Object.keys(result).sort(), ['apiVersion', 'configured', 'connected', 'coverage', 'items', 'merchantApp', 'orderWindowDays', 'orderHistory', 'scopes', 'shopDomain', 'shopId', 'source', 'status', 'storeId', 'summary', 'sync'].sort());
  assert.deepEqual(Object.keys(result.items[0]).sort(), ['id', 'name', 'createdAt', 'updatedAt', 'currencyCode', 'displayFinancialStatus', 'displayFulfillmentStatus', 'currentTotalPrice', 'currentSubtotalPrice', 'currentTotalTax', 'source', 'mulchPaymentVerified', 'shopifyFulfillmentVerified', 'test', 'cancelledAt', 'totalReceived', 'totalRefunded', 'currentShippingPrice', 'currentTotalDiscounts'].sort());
  assert.deepEqual(Object.keys(result.sync).sort(), ['state', 'lastSyncedAt', 'products', 'orders', 'truncated'].sort());
  assert.deepEqual(Object.keys(result.merchantApp).sort(), ['enabled', 'ready', 'saved', 'clientId', 'applicationUrl', 'callbackUrl', 'scopes'].sort());
  const optional = snapshot(); delete optional.shopId; delete optional.sync.truncated;
  assert.equal('shopId' in summarize(optional), false); assert.equal('truncated' in summarize(optional).sync, false);
});

test('malformed amounts in any row fail the entire report, including otherwise-excluded test orders', () => {
  for (const amount of [10, '', 'NaN', 'Infinity', '1e3', '.10', '10.', '--1', ' 1.00', '1.00 ', '1,000', '1\n', '9'.repeat(41)]) {
    rejects(snapshot([order(1), order(2, { test: true, totalReceived: money(amount) })]));
  }
  for (const field of ['currentTotalPrice', 'currentSubtotalPrice', 'currentTotalTax', 'totalReceived', 'totalRefunded', 'currentShippingPrice', 'currentTotalDiscounts']) {
    rejects(snapshot([order(1), order(2, { [field]: money('10.00', 'JPY') })]));
    rejects(snapshot([order(1), order(2, { [field]: 'private-invalid-money' })]));
  }
});

test('malformed required order fields, test classification, cancellation and currencies fail safely', () => {
  for (const changes of [
    { id: 'gid://shopify/Product/1' }, { name: null }, { createdAt: 'bad-date' }, { updatedAt: null },
    { currencyCode: 'usd' }, { displayFinancialStatus: {} }, { displayFulfillmentStatus: null },
    { currentTotalPrice: null }, { currentSubtotalPrice: null }, { currentTotalTax: null },
    { test: 'false' }, { test: 0 }, { cancelledAt: false }, { cancelledAt: 'not-a-date' },
  ]) rejects(snapshot([order(1), order(2, changes)]));
  for (const field of ['id', 'name', 'createdAt', 'updatedAt', 'currencyCode', 'displayFinancialStatus', 'displayFulfillmentStatus', 'currentTotalPrice', 'currentSubtotalPrice', 'currentTotalTax']) {
    const malformed = order(); delete malformed[field]; rejects(snapshot([malformed]));
  }
  for (const malformed of [null, [], 'private-invalid-row', 3, Object.create({ id: 'gid://shopify/Order/1' })]) rejects(snapshot([malformed]));
});

test('duplicate IDs, sparse rows, oversized snapshots and metadata count mismatch never produce partial good totals', () => {
  rejects(snapshot([order(1), order(1, { test: true })]));
  rejects(snapshot([order(1), order(1, { currencyCode: 'JPY' })]));
  rejects(snapshot(Array.from({ length: 1001 }, (_, i) => order(i + 1))));
  rejects(snapshot(new Array(1)));
  rejects(snapshot([order()], { sync: { orders: 2 } }));
});

test('malformed snapshot/status metadata and accessor exceptions use the same non-disclosing AppError', () => {
  for (const value of [null, [], undefined, 'private-invalid-snapshot']) rejects(value);
  for (const changes of [
    { configured: 'true' }, { connected: 1 }, { items: null }, { items: {} }, { orderWindowDays: 90 },
    { shopId: 'gid://shopify/Order/1' }, { scopes: ['read_products', 'write_products'] },
    { sync: { lastSyncedAt: 'private-date', orders: 0 } }, { sync: { orders: -1 } },
    { sync: { products: 1001 } }, { sync: { truncated: 'true' } },
  ]) rejects(snapshot([], changes));
  const value = snapshot([order()]);
  Object.defineProperty(value.items[0], 'totalReceived', { get() { throw new Error('private-token-from-accessor'); } });
  rejects(value);
});
