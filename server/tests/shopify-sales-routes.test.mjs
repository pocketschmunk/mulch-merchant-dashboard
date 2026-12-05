import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { USER, withServer, fakeEntitlements } from './api-fixtures.mjs';
import { orderRecord, ORDERS_QUERY } from '../src/shopify-provider.js';
import { privacyOrder, encryptPrivacyExport, decryptPrivacyExport } from '../src/shopify-privacy.js';

const storeId = randomUUID();
const shopDomain = 'mulch-integration-test.myshopify.com';
const row = { id: storeId, owner_id: USER.id, shop_domain: shopDomain, plan: 'standard',
  verification_expires_at: new Date(Date.now() + 3600000), paid_until: new Date(Date.now() + 3600000) };
const amount = value => ({ shopMoney: { amount: value, currencyCode: 'USD' } });
const node = () => ({ id: 'gid://shopify/Order/456', name: '#fixture-sale', createdAt: '2026-12-04T12:00:00Z', updatedAt: '2026-12-04T13:00:00Z',
  currencyCode: 'USD', displayFinancialStatus: 'PARTIALLY_REFUNDED', displayFulfillmentStatus: 'UNFULFILLED', test: false, cancelledAt: null,
  currentTotalPriceSet: amount('90.50'), currentSubtotalPriceSet: amount('80.00'), currentTotalTaxSet: amount('5.50'),
  currentShippingPriceSet: amount('5.00'), currentTotalDiscountsSet: amount('10.00'), totalReceivedSet: amount('100.50'), totalRefundedSet: amount('10.00') });
function fixture() {
  const calls = [];
  const status = { configured: true, connected: true, status: 'connected', shopDomain, apiVersion: '2026-10', scopes: ['read_products', 'read_orders'], orderWindowDays: 60,
    sync: { state: 'completed', lastSyncedAt: new Date().toISOString(), products: 1, orders: 1, truncated: false } };
  const pool = { query: async (sql, args) => {
    assert.match(sql, /SELECT s\.\*/);
    return { rows: args[0] === USER.id && args[2] === storeId ? [row] : [] };
  }, connect: async () => { throw new Error('No native or database action in HTTP fixtures'); } };
  const shopify = { configured: true,
    status: async () => status,
    products: async () => ({ ...status, items: [] }),
    sales: async owned => { assert.equal(owned.id, storeId); calls.push('sales'); return { ...status, storeId, source: 'shopify-read-only', items: [] }; },
    refreshSales: async (session, owned) => { assert.equal(session.user.id, USER.id); assert.equal(owned.id, storeId); calls.push('refresh'); return status; } };
  return { calls, pool, shopify };
}

test('Shopify sales GET is paid and exact-store owned; no anonymous or cross-tenant reads', async () => {
  const f = fixture();
  await withServer(async request => {
    assert.equal((await request(`/api/stores/${storeId}/shopify/sales`, { authenticated: false })).status, 401);
    assert.equal((await request(`/api/stores/${randomUUID()}/shopify/sales`)).status, 404);
    const response = await request(`/api/stores/${storeId}/shopify/sales`);
    assert.equal(response.status, 200); assert.equal(response.data.storeId, storeId); assert.equal(response.data.source, 'shopify-read-only');
    assert.match(response.headers.get('cache-control'), /no-store/);
  }, f);
  assert.deepEqual(f.calls, ['sales']);
  const unpaid = fixture();
  await withServer(async request => {
    assert.equal((await request(`/api/stores/${storeId}/shopify/sales`)).status, 402);
    assert.equal((await request(`/api/stores/${storeId}/shopify/sales-refresh`, { method: 'POST', body: {} })).status, 402);
  }, { ...unpaid, entitlements: fakeEntitlements(false) });
  assert.deepEqual(unpaid.calls, []);
});

test('Shopify sales refresh requires CSRF/origin and accepts no supplied scope, account, price or force', async () => {
  const f = fixture();
  await withServer(async request => {
    const route = `/api/stores/${storeId}/shopify/sales-refresh`;
    assert.equal((await request(route, { method: 'POST', body: {}, csrf: null })).status, 403);
    assert.equal((await request(route, { method: 'POST', body: {}, origin: 'https://attacker.example' })).status, 403);
    for (const body of [{ force: true }, { accountId: 'biz_Fixture' }, { scope: 'read_all_orders' }, { total: '1.00' }]) {
      assert.equal((await request(route, { method: 'POST', body })).status, 400);
    }
    for (const route of [`/api/stores/${storeId}/shopify/sales?period=all`, `/api/stores/${storeId}/shopify/sales-refresh?force=true`]) {
      assert.equal((await request(route, { method: route.includes('refresh') ? 'POST' : 'GET', body: route.includes('refresh') ? {} : undefined })).status, 400);
    }
    assert.equal((await request(`/api/stores/${storeId}/shopify/sales`, { method: 'POST', body: {} })).status, 404);
    assert.equal((await request(route)).status, 404);
    assert.equal((await request(route, { method: 'POST', body: {} })).status, 200);
  }, f);
  assert.deepEqual(f.calls, ['refresh']);
});

test('provider projection retains exact sales decimals and classifies tests without PII or computed capture', () => {
  const record = orderRecord({ ...node(), customer: { email: 'private@example.test' }, shippingAddress: { address1: 'private' }, transactions: ['private'] });
  assert.equal(record.test, false); assert.equal(record.totalReceived.amount, '100.50'); assert.equal(record.totalRefunded.amount, '10.00');
  assert.equal(record.currentShippingPrice.amount, '5.00'); assert.equal(record.currentTotalDiscounts.amount, '10.00');
  assert.equal(record.currentTotalPrice.amount, '90.50'); assert.equal(record.mulchPaymentVerified, false);
  assert.equal(JSON.stringify(record).includes('private'), false);
  assert.ok(Buffer.byteLength(JSON.stringify(record)) < 4096);
  for (const field of ['totalReceivedSet', 'totalRefundedSet', 'currentShippingPriceSet', 'currentTotalDiscountsSet', 'test', 'cancelledAt']) assert.ok(ORDERS_QUERY.includes(field));
  assert.equal(/\b(customer|email|phone|transactions|shippingAddress|billingAddress|mutation)\b/.test(ORDERS_QUERY), false);
  for (const changes of [{ test: 'false' }, { cancelledAt: 'not-a-date' }, { totalRefundedSet: amount(10) }, { totalReceivedSet: { shopMoney: { amount: '100.50', currencyCode: 'EUR' } } }]) {
    assert.throws(() => orderRecord({ ...node(), ...changes }));
  }
  const legacy = node(); for (const field of ['test', 'cancelledAt', 'totalReceivedSet', 'totalRefundedSet', 'currentShippingPriceSet', 'currentTotalDiscountsSet']) delete legacy[field];
  const unknown = orderRecord(legacy); assert.equal(unknown.test, null); assert.equal(unknown.totalReceived, null); assert.equal(unknown.totalRefunded, null);
});

test('privacy exports retain added sales fields and old exports remain readable without arbitrary keys', () => {
  const key = randomBytes(32);
  const binding = { shop_domain: shopDomain, shop_id: 'gid://shopify/Shop/123', store_id: storeId, request_id: '100' };
  const record = orderRecord(node());
  const clean = privacyOrder({ ...record, private: 'must not leave server' });
  assert.equal(clean.totalReceived.amount, '100.50'); assert.equal(clean.totalRefunded.amount, '10.00'); assert.equal(clean.test, false);
  assert.equal('private' in clean, false);
  const envelope = { source: 'shopify-read-only', shopDomain, shopId: binding.shop_id, storeId, requestId: binding.request_id,
    snapshotId: randomUUID(), snapshotState: 'completed', truncated: false, orders: [clean] };
  const restored = decryptPrivacyExport(key, encryptPrivacyExport(key, envelope, binding), binding);
  assert.deepEqual(restored.orders, [clean]);
  const legacy = { ...record }; for (const field of ['test', 'cancelledAt', 'totalReceived', 'totalRefunded', 'currentShippingPrice', 'currentTotalDiscounts']) delete legacy[field];
  assert.deepEqual(privacyOrder(legacy), legacy);
  for (const changes of [{ test: 'false' }, { cancelledAt: 'invalid' }, { totalRefunded: { amount: '1.00', currencyCode: 'EUR' } }]) assert.throws(() => privacyOrder({ ...record, ...changes }));
});
