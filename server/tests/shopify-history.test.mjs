import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createShopify } from '../src/shopify.js';
import { SCOPES, PAID_ORDER_SCOPES, REQUESTED_SCOPES, REQUESTED_PAID_ORDER_SCOPES, TEST_SHOP, shopifyConfiguration } from '../src/shopify-security.js';
import { grantedScopes, tokenPair, shopIdentity, verifiedTokenPair, orderHistoryAccess, snapshot, ORDERS_QUERY } from '../src/shopify-provider.js';
import { summarizeShopifySales } from '../src/shopify-sales.js';

const env = () => ({ APP_ORIGIN: 'https://mulch.example.test', SHOPIFY_SYNC_ENABLED: 'yes', SHOPIFY_ALLOWED_SHOPS: TEST_SHOP,
  MULCH_SHOPIFY_CLIENT_ID: 'fixture-client-id-0000', MULCH_SHOPIFY_CLIENT_SECRET: 'fixture-client-secret-000000',
  MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64') });
const pair = scopes => ({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 3600, refresh_token_expires_in: 86400, scope: scopes.join(',') });
const identity = scopes => ({ shop: { id: 'gid://shopify/Shop/123', myshopifyDomain: TEST_SHOP },
  currentAppInstallation: { accessScopes: scopes.map(handle => ({ handle })) } });
const started = Date.parse('2026-12-20T12:00:00Z');
const money = amount => ({ shopMoney: { amount, currencyCode: 'USD' } });
const order = (id, createdAt = '2025-01-01T12:00:00Z') => ({ id: `gid://shopify/Order/${id}`, name: `#${id}`, createdAt, updatedAt: '2026-12-01T12:00:00Z',
  currencyCode: 'USD', displayFinancialStatus: 'PARTIALLY_REFUNDED', displayFulfillmentStatus: 'UNFULFILLED', test: false, cancelledAt: null,
  currentTotalPriceSet: money('7.00'), currentSubtotalPriceSet: money('7.00'), currentTotalTaxSet: money('0.00'),
  totalReceivedSet: money('10.00'), totalRefundedSet: money('3.00'), currentShippingPriceSet: money('0.00'), currentTotalDiscountsSet: money('0.00'),
  customer: { email: 'private@example.test' }, mulchPaymentVerified: true });

test('new requested profiles include historical reads but never any unrelated permission', () => {
  assert.deepEqual(shopifyConfiguration(env()).scopes, REQUESTED_SCOPES);
  assert.deepEqual(shopifyConfiguration({ ...env(), MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED: 'true' }).scopes, REQUESTED_PAID_ORDER_SCOPES);
  assert.deepEqual(SCOPES, ['read_products', 'read_orders']);
  assert.deepEqual(PAID_ORDER_SCOPES, ['read_products', 'read_orders', 'write_orders']);
});

test('legacy and new native grants are accepted only under canonical readonly or paid profiles', () => {
  for (const profile of [SCOPES, REQUESTED_SCOPES]) {
    for (const handles of [SCOPES, REQUESTED_SCOPES]) {
      for (const value of [handles, [...handles].reverse(), handles.join(', ')]) assert.deepEqual(grantedScopes(value, profile), handles);
      assert.deepEqual(tokenPair(pair(handles), profile).scopes, handles);
      assert.deepEqual(shopIdentity(identity(handles), TEST_SHOP, profile).scopes, handles);
    }
  }
  for (const profile of [PAID_ORDER_SCOPES, REQUESTED_PAID_ORDER_SCOPES]) {
    for (const handles of [['read_products', 'write_orders'], PAID_ORDER_SCOPES, ['read_products', 'write_orders', 'read_all_orders'], REQUESTED_PAID_ORDER_SCOPES]) {
      for (const value of [handles, [...handles].reverse(), handles.join(', ')]) assert.deepEqual(grantedScopes(value, profile), handles);
      assert.deepEqual(tokenPair(pair(handles), profile).scopes, handles);
      assert.deepEqual(shopIdentity(identity(handles), TEST_SHOP, profile).scopes, handles);
    }
  }
});

test('history never substitutes for base scopes or permits unrelated, duplicate, sparse or caller-defined policies', () => {
  for (const profile of [SCOPES, REQUESTED_SCOPES, PAID_ORDER_SCOPES, REQUESTED_PAID_ORDER_SCOPES]) {
    const valid = profile.includes('write_orders') ? REQUESTED_PAID_ORDER_SCOPES : REQUESTED_SCOPES;
    for (const bad of [[], ['read_all_orders'], ['read_products', 'read_all_orders'], ['read_orders', 'read_all_orders'],
      [...valid, 'read_all_orders'], [...valid, undefined], [...valid, ,],
      ...['read_customers', 'write_products', 'write_customers', 'read_themes', 'write_themes', 'read_pixels', 'write_pixels'].map(scope => [...valid, scope])]) {
      assert.throws(() => grantedScopes(bad, profile), { code: 'shopify_scope_invalid' });
    }
    assert.throws(() => grantedScopes(valid, [...profile]), { code: 'shopify_scope_invalid' });
  }
  assert.throws(() => grantedScopes(REQUESTED_PAID_ORDER_SCOPES, REQUESTED_SCOPES), { code: 'shopify_scope_invalid' });
  assert.throws(() => grantedScopes(REQUESTED_SCOPES, REQUESTED_PAID_ORDER_SCOPES), { code: 'shopify_scope_invalid' });
});

test('history metadata is grant-derived and requires corroboration from token and native identity', async () => {
  const row = { id: randomUUID(), owner_id: randomUUID(), shop_domain: TEST_SHOP };
  let current;
  const adapter = createShopify({ env: env(), models: { storeRow: async () => row }, pool: {
    query: async () => ({ rows: current ? [current] : [] }), connect() { assert.fail('Status must not access provider'); } } });
  let result = await adapter.status(row);
  assert.deepEqual(result.scopes, []); assert.equal(result.orderWindowDays, 60); assert.equal(result.orderHistory, 'last-60-days');
  for (const handles of [SCOPES, REQUESTED_SCOPES]) {
    current = { status: 'connected', scopes: handles, access_ciphertext: 'private', refresh_ciphertext: 'private', refresh_expires_at: new Date(Date.now() + 86400000) };
    result = await adapter.status(row);
    assert.equal(result.connected, true); assert.deepEqual(result.scopes, handles);
    assert.equal(result.orderWindowDays, handles === REQUESTED_SCOPES ? null : 60);
    assert.equal(result.orderHistory, handles === REQUESTED_SCOPES ? 'all-available' : 'last-60-days');
    assert.doesNotMatch(JSON.stringify(result), /private|ciphertext/);
  }
  for (const invalid of [['read_all_orders'], [...REQUESTED_SCOPES, 'read_customers'], REQUESTED_PAID_ORDER_SCOPES]) {
    current.scopes = invalid;
    result = await adapter.status(row);
    assert.deepEqual(result.scopes, []); assert.equal(result.orderWindowDays, 60);
  }
  for (const tokenScopes of [SCOPES, REQUESTED_SCOPES]) for (const nativeScopes of [SCOPES, REQUESTED_SCOPES]) {
    const verified = verifiedTokenPair(tokenPair(pair(tokenScopes)), shopIdentity(identity(nativeScopes), TEST_SHOP));
    assert.equal(orderHistoryAccess(verified.scopes).orderWindowDays, tokenScopes === REQUESTED_SCOPES && nativeScopes === REQUESTED_SCOPES ? null : 60);
  }
  for (const malformed of [undefined, ['read_all_orders'], [...REQUESTED_SCOPES, 'write_customers'], [...REQUESTED_SCOPES, 'read_all_orders']]) {
    assert.deepEqual(orderHistoryAccess(malformed), { orderWindowDays: 60, orderHistory: 'last-60-days' });
  }
});

test('historical order selection is newest-first, upper-cutoff bounded and capped at five 200-record pages', async () => {
  assert.match(ORDERS_QUERY, /sortKey: CREATED_AT, reverse: true/);
  let calls = 0;
  const provider = { read: async (_shop, _token, operation, variables) => {
    assert.equal(operation, ORDERS_QUERY);
    assert.equal(variables.query, `created_at:<=${new Date(started).toISOString()}`);
    assert.equal(variables.after, calls === 0 ? null : `cursor-${calls}`);
    const page = calls++;
    return { orders: { nodes: Array.from({ length: 200 }, (_, i) => order(page * 200 + i + 1)), pageInfo: { hasNextPage: true, endCursor: `cursor-${calls}` } } };
  } };
  const result = await snapshot(provider, { shop_domain: TEST_SHOP, scopes: REQUESTED_SCOPES }, 'fixture-access', 'orders', Date.now() + 3000, started);
  assert.equal(calls, 5); assert.equal(result.records.length, 1000); assert.equal(result.truncated, true);
  assert.doesNotMatch(JSON.stringify(result), /private@example/);
  assert.equal(result.records[0].mulchPaymentVerified, false);
});

test('old grants retain exact 60-day range; historical grants reject future records and preserve provider/deadline safeguards', async () => {
  const one = node => ({ read: async (_shop, _token, _operation, variables) => {
    if (node.createdAt === '2025-01-01T12:00:00Z') assert.match(variables.query, /created_at:>=/);
    return { orders: { nodes: [node], pageInfo: { hasNextPage: false, endCursor: null } } };
  } });
  await assert.rejects(snapshot(one(order(1)), { shop_domain: TEST_SHOP, scopes: SCOPES }, 'fixture-access', 'orders', Date.now() + 1000, started), { code: 'shopify_provider_unavailable' });
  await assert.rejects(snapshot(one(order(1, '2027-01-01T12:00:00Z')), { shop_domain: TEST_SHOP, scopes: REQUESTED_SCOPES }, 'fixture-access', 'orders', Date.now() + 1000, started), { code: 'shopify_provider_unavailable' });
  let calls = 0;
  await assert.rejects(snapshot({ read: async () => { calls++; } }, { shop_domain: TEST_SHOP, scopes: REQUESTED_SCOPES }, 'fixture-access', 'orders', Date.now() - 1, started), { code: 'shopify_sync_deadline' });
  assert.equal(calls, 0);
});

test('paid historical sales remain read-only native reporting with honest cap and partial coverage', async () => {
  const records = await snapshot({ read: async () => ({ orders: { nodes: [order(1)], pageInfo: { hasNextPage: false, endCursor: null } } }) },
    { shop_domain: TEST_SHOP, scopes: REQUESTED_PAID_ORDER_SCOPES }, 'fixture-access', 'orders', Date.now() + 1000, started);
  for (const handles of [['read_products', 'write_orders', 'read_all_orders'], REQUESTED_PAID_ORDER_SCOPES]) {
    const result = summarizeShopifySales({ configured: true, connected: true, status: 'connected', shopDomain: TEST_SHOP, apiVersion: '2026-10',
      scopes: handles, orderWindowDays: null, orderHistory: 'all-available', merchantApp: { enabled: true, ready: true, saved: true,
        applicationUrl: 'https://mulch.example.test', callbackUrl: 'https://mulch.example.test/api/shopify/callback', scopes: REQUESTED_PAID_ORDER_SCOPES },
      sync: { state: 'partial', lastSyncedAt: new Date(started).toISOString(), products: 0, orders: 1, truncated: true }, items: records.records }, randomUUID());
    assert.deepEqual(result.scopes, handles); assert.equal(result.orderWindowDays, null); assert.equal(result.orderHistory, 'all-available');
    assert.deepEqual(result.coverage, { windowDays: null, maxOrders: 1000, fullHistory: true, partial: true });
    assert.equal(result.source, 'shopify-read-only'); assert.equal(result.items[0].mulchPaymentVerified, false);
    assert.equal(result.summary.currencies[0].received, '10.00'); assert.equal(result.summary.currencies[0].refunded, '3.00');
    assert.equal(result.summary.currencies[0].netReceived, '7.00'); assert.doesNotMatch(JSON.stringify(result), /private@example/);
  }
  const base = { configured: true, connected: false, status: 'authorization_pending', shopDomain: TEST_SHOP, apiVersion: '2026-10',
    scopes: SCOPES, orderWindowDays: 60, sync: { state: 'never', lastSyncedAt: null, products: 0, orders: 0 }, items: [],
    merchantApp: { enabled: true, ready: true, saved: false, applicationUrl: '', callbackUrl: '', scopes: REQUESTED_PAID_ORDER_SCOPES } };
  assert.equal(summarizeShopifySales(base, randomUUID()).coverage.fullHistory, false);
  for (const changes of [{ orderWindowDays: null }, { orderHistory: 'all-available' }, { scopes: ['read_all_orders'], orderWindowDays: null },
    { scopes: [...REQUESTED_SCOPES, 'read_customers'], orderWindowDays: null }, { scopes: REQUESTED_SCOPES, orderWindowDays: 60 }]) {
    assert.throws(() => summarizeShopifySales({ ...base, ...changes }, randomUUID()), { code: 'shopify_sales_invalid' });
  }
});
