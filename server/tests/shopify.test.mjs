import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { createShopify } from '../src/shopify.js';
import { TEST_SHOP, SCOPES, API_VERSION, shopifyConfiguration, validateOAuth, signedWebhook, encryptToken, decryptToken, opaque, digest } from '../src/shopify-security.js';
import { createProvider, tokenPair, shopIdentity, productRecord, orderRecord, snapshot, SHOP_QUERY, PRODUCTS_QUERY, ORDERS_QUERY } from '../src/shopify-provider.js';
import { PRIVACY_MAX_EXPORT_BYTES, privacyOrder, encryptPrivacyExport, decryptPrivacyExport, suppressionHash, filterSuppressedOrders } from '../src/shopify-privacy.js';

const env = () => ({ APP_ORIGIN: 'https://mulch.example.test', SHOPIFY_SYNC_ENABLED: 'yes', SHOPIFY_ALLOWED_SHOPS: TEST_SHOP,
  MULCH_SHOPIFY_CLIENT_ID: 'fixture-client-id-000000', MULCH_SHOPIFY_CLIENT_SECRET: 'fixture-client-secret-0000000000', MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64') });
function signedUrl(config, overrides = {}) {
  const params = new URLSearchParams({ shop: TEST_SHOP, code: 'fixture-code', state: opaque(), timestamp: String(Math.floor(Date.now() / 1000)), ...overrides });
  const canonical = new URLSearchParams([...params].sort(([a], [b]) => a.localeCompare(b))).toString().replaceAll('+', '%20');
  params.set('hmac', createHmac('sha256', config.secret).update(canonical).digest('hex'));
  return new URL(`https://ignored.invalid/api/shopify/callback?${params}`);
}
function webhook(config, topic = 'app/uninstalled', payload = { id: 123 }, changes = {}, chunks) {
  const body = Buffer.from(JSON.stringify(payload));
  const req = Readable.from(chunks || [body]);
  req.method = 'POST'; req.headers = { 'content-type': 'application/json', 'x-shopify-shop-domain': TEST_SHOP,
    'x-shopify-topic': topic, 'x-shopify-webhook-id': randomUUID(),
    'x-shopify-hmac-sha256': createHmac('sha256', config.secret).update(body).digest('base64'), ...changes };
  req.rawHeaders = Object.entries(req.headers).flat();
  return req;
}
const product = id => ({ id: `gid://shopify/Product/${id}`, title: 'Fixture product', handle: 'fixture-product', status: 'ACTIVE', updatedAt: '2026-11-28T12:00:00Z' });
const order = () => ({ id: 'gid://shopify/Order/456', name: '#1001', createdAt: '2026-11-28T12:00:00Z', updatedAt: '2026-11-28T12:00:00Z', currencyCode: 'USD', displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED',
  currentTotalPriceSet: { shopMoney: { amount: '12.34', currencyCode: 'USD' } }, currentSubtotalPriceSet: { shopMoney: { amount: '11.00', currencyCode: 'USD' } }, currentTotalTaxSet: { shopMoney: { amount: '1.34', currencyCode: 'USD' } } });

test('configuration fails closed without every exact switch/origin/allowlist/canonical separate key', () => {
  const fixture = env(); assert.equal(shopifyConfiguration(fixture).configured, true);
  for (const field of Object.keys(fixture)) { const copy = { ...fixture }; delete copy[field]; assert.equal(shopifyConfiguration(copy).configured, false, field); }
  for (const origin of ['http://localhost:3000', 'https://mulch.example.test/', 'https://user@mulch.example.test', 'https://mulch.example.test/path', 'https://MULCH.example.test', 'https://mulch.example.test?x=1']) assert.equal(shopifyConfiguration({ ...fixture, APP_ORIGIN: origin }).configured, false);
  for (const list of ['', `${TEST_SHOP},other.myshopify.com`, ` ${TEST_SHOP}`, TEST_SHOP.toUpperCase()]) assert.equal(shopifyConfiguration({ ...fixture, SHOPIFY_ALLOWED_SHOPS: list }).configured, false);
  for (const key of [randomBytes(31).toString('base64'), fixture.MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY.replace(/=$/, ''), Buffer.alloc(32).toString('base64')]) assert.equal(shopifyConfiguration({ ...fixture, MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY: key }).configured, false);
});
test('HMAC verified sorted decoded OAuth fields; validator needs no auth, DB or network', () => {
  const config = shopifyConfiguration(env()); const url = signedUrl(config, { host: Buffer.from(`${TEST_SHOP}/admin`).toString('base64url') });
  assert.equal(validateOAuth(url, config).shop, TEST_SHOP);
  let calls = 0; const adapter = createShopify({ pool: { query() { calls++; }, connect() { calls++; } }, models: { storeRow() { calls++; } }, env: { ...env(), MULCH_SHOPIFY_CLIENT_SECRET: config.secret } });
  assert.equal(adapter.validateCallback(url).code, 'fixture-code'); assert.equal(calls, 0);
});
test('all duplicate/legacy/unexpected/ambiguous OAuth parameters and malformed encoding rejected', () => {
  const config = shopifyConfiguration(env());
  for (const suffix of ['&shop=x.myshopify.com', '&%73hop=x.myshopify.com', '&state=x', '&hmac=00', '&signature=00', '&unexpected=x', '&foo=%ZZ', '&host=%EF%BF%BD']) {
    const url = signedUrl(config); url.search += suffix; assert.throws(() => validateOAuth(url, config));
  }
  for (const changes of [{ state: 'x' }, { timestamp: '01' }, { timestamp: `${Math.floor(Date.now() / 1000)}.1` }, { timestamp: String(Math.floor(Date.now() / 1000) - 301) }, { timestamp: String(Math.floor(Date.now() / 1000) + 301) }, { code: 'with space' }, { shop: 'other.myshopify.com' }, { shop: `${TEST_SHOP}.evil.test` }, { shop: TEST_SHOP.toUpperCase() }]) assert.throws(() => validateOAuth(signedUrl(config, changes), config));
  const tampered = signedUrl(config); tampered.searchParams.set('code', 'changed'); assert.throws(() => validateOAuth(tampered, config));
});
test('token encryption authenticates independent shop/store/use and detects tampering', () => {
  const config = shopifyConfiguration(env()); const storeId = randomUUID();
  const encrypted = encryptToken(config.key, 'fixture-token-not-real', TEST_SHOP, storeId, 'access');
  assert.equal(encrypted.includes('fixture-token'), false); assert.equal(decryptToken(config.key, encrypted, TEST_SHOP, storeId, 'access'), 'fixture-token-not-real');
  for (const [shop, id, use] of [['other.myshopify.com', storeId, 'access'], [TEST_SHOP, randomUUID(), 'access'], [TEST_SHOP, storeId, 'refresh']]) assert.throws(() => decryptToken(config.key, encrypted, shop, id, use));
  assert.throws(() => decryptToken(randomBytes(32), encrypted, TEST_SHOP, storeId, 'access'));
  assert.throws(() => decryptToken(config.key, encrypted.slice(0, -3) + 'AAA', TEST_SHOP, storeId, 'access'));
});
test('raw webhook HMAC authenticates bytes, rejects malformed/duplicate headers and oversized streamed bodies', async () => {
  const config = shopifyConfiguration(env()); assert.equal((await signedWebhook(webhook(config), config)).shopId, 'gid://shopify/Shop/123');
  await assert.rejects(signedWebhook(webhook(config, undefined, undefined, { 'x-shopify-hmac-sha256': Buffer.alloc(32).toString('base64') }), config));
  const duplicate = webhook(config); duplicate.rawHeaders.push('X-Shopify-Hmac-Sha256', duplicate.headers['x-shopify-hmac-sha256']); await assert.rejects(signedWebhook(duplicate, config));
  await assert.rejects(signedWebhook(webhook(config, undefined, undefined, { 'content-length': '65537' }), config), error => error.status === 413);
  await assert.rejects(signedWebhook(webhook(config, undefined, undefined, {}, [Buffer.alloc(40000), Buffer.alloc(40000)]), config), error => error.status === 413);
  await assert.rejects(signedWebhook(webhook(config, undefined, undefined, { 'x-shopify-shop-domain': 'other.myshopify.com' }), config));
  await assert.rejects(signedWebhook(webhook(config, 'orders/create'), config));
});
test('privacy body identity/domain and topic shape corroborated without returning private payload', async () => {
  const config = shopifyConfiguration(env());
  const payload = { shop_id: 123, shop_domain: TEST_SHOP, customer: { id: 9, email: 'private@example.test', phone: '+1234567', first_name: 'Private customer' }, orders_requested: [456, '456', '9007199254740993'], data_request: { id: '9007199254740994' } };
  const verified = await signedWebhook(webhook(config, 'customers/data_request', payload), config);
  assert.equal(JSON.stringify(verified).includes('private'), false); assert.equal('customer' in verified, false);
  assert.equal(verified.requestId, '9007199254740994'); assert.deepEqual(verified.orderIds, ['gid://shopify/Order/456', 'gid://shopify/Order/9007199254740993']);
  const redacted = await signedWebhook(webhook(config, 'customers/redact', { shop_id: '123', shop_domain: TEST_SHOP, customer: {}, orders_to_redact: ['456'] }), config);
  assert.deepEqual(redacted.orderIds, ['gid://shopify/Order/456']); assert.equal('requestId' in redacted, false);
  await assert.rejects(signedWebhook(webhook(config, 'shop/redact', payload), config));
  await assert.rejects(signedWebhook(webhook(config, 'shop/redact', { shop_id: 123, shop_domain: 'other.myshopify.com' }), config));
  assert.equal((await signedWebhook(webhook(config, 'shop/redact', { shop_id: 123, shop_domain: TEST_SHOP }), config)).topic, 'shop/redact');
});
test('token response requires an expiring offline rotating pair and exact least scopes', () => {
  const pair = { access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 3600, refresh_token_expires_in: 7776000, scope: 'read_orders,read_products' };
  assert.deepEqual(tokenPair(pair).scopes, SCOPES);
  for (const field of Object.keys(pair)) { const copy = { ...pair }; delete copy[field]; assert.throws(() => tokenPair(copy), field); }
  for (const overrides of [{ scope: 'read_products' }, { scope: 'read_products,read_orders,write_products' }, { scope: 'read_products,read_orders,read_orders' }, { expires_in: 0 }, { expires_in: '3600' }, { associated_user: { id: 1 } }, { refresh_token: 'bad\nvalue' }]) assert.throws(() => tokenPair({ ...pair, ...overrides }));
});
test('actual Shop GID/myshopifyDomain and current granted scopes prove identity', () => {
  const data = { shop: { id: 'gid://shopify/Shop/123', myshopifyDomain: TEST_SHOP }, currentAppInstallation: { accessScopes: SCOPES.map(handle => ({ handle })) } };
  assert.equal(shopIdentity(data, TEST_SHOP).id, data.shop.id);
  assert.throws(() => shopIdentity({ ...data, shop: { ...data.shop, myshopifyDomain: 'other.myshopify.com' } }, TEST_SHOP));
  assert.throws(() => shopIdentity({ ...data, currentAppInstallation: { accessScopes: [{ handle: 'write_products' }] } }, TEST_SHOP));
});
test('constructed product/order projection drops arbitrary provider/private fields and preserves decimal money', () => {
  const item = orderRecord({ ...order(), customer: { email: 'private@example.test' }, paymentGatewayNames: ['card'], shippingAddress: 'private' });
  assert.equal(item.source, 'shopify-read-only'); assert.equal(item.currentTotalPrice.amount, '12.34'); assert.equal(item.currentTotalPrice.currencyCode, 'USD');
  for (const name of ['grossMinor', 'customer', 'paymentGatewayNames', 'shippingAddress']) assert.equal(name in item, false);
  assert.equal(item.mulchPaymentVerified, false); assert.equal(item.shopifyFulfillmentVerified, false);
  assert.equal('customer' in productRecord({ ...product(1), customer: 'private' }), false);
  assert.throws(() => orderRecord({ ...order(), currentTotalPriceSet: { shopMoney: { amount: 12.34, currencyCode: 'USD' } } }));
});
test('queries are minimal read-only API2026-10 with no direct customer/address/payment selections', () => {
  assert.equal(API_VERSION, '2026-10');
  for (const query of [SHOP_QUERY, PRODUCTS_QUERY, ORDERS_QUERY]) assert.equal(/\b(mutation|customer|email|phone|shippingAddress|billingAddress|transactions|paymentGatewayNames)\b/.test(query), false);
});
test('GraphQL errors never become successful empty data and never disclose provider details', async () => {
  const config = shopifyConfiguration(env());
  for (const errors of [[{ message: 'private raw provider secret' }], { message: 'private raw provider secret' }, { networkStatusCode: 401 }, { graphQLErrors: [{ extensions: { code: 'ACCESS_DENIED' }, message: 'private' }] }]) {
    const provider = createProvider(config, { graphql: async () => ({ data: { products: { nodes: [] } }, errors }) });
    await assert.rejects(provider.read(TEST_SHOP, 'fixture-access', PRODUCTS_QUERY, {}, Date.now() + 1000), error => !error.message.includes('private'));
  }
  const provider = createProvider(config, { graphql: async () => { throw new Error('private-token'); } });
  await assert.rejects(provider.read(TEST_SHOP, 'fixture-access', PRODUCTS_QUERY, {}, Date.now() + 1000), error => !error.message.includes('private-token'));
});
test('bounded pagination accumulates genuine records, exposes cap and detects cursor loops', async () => {
  let calls = 0;
  const provider = { read: async () => { const page = calls++; return { products: { nodes: Array.from({ length: 200 }, (_, i) => product(page * 200 + i + 1)), pageInfo: { hasNextPage: true, endCursor: `cursor-${page}` } } }; } };
  const result = await snapshot(provider, { shop_domain: TEST_SHOP }, 'fixture-access', 'products', Date.now() + 1000, Date.now());
  assert.equal(result.records.length, 1000); assert.equal(result.truncated, true); assert.equal(calls, 5);
  let page = 0; const looping = { read: async () => ({ products: { nodes: [product(++page)], pageInfo: { hasNextPage: true, endCursor: 'same' } } }) };
  await assert.rejects(snapshot(looping, { shop_domain: TEST_SHOP }, 'fixture-access', 'products', Date.now() + 1000, Date.now()));
});
test('order window filter is exact 60-day bounded range; empty genuine snapshots are valid', async () => {
  const started = Date.now(); let query;
  const provider = { read: async (_shop, _token, _operation, variables) => { query = variables.query; return { orders: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } } }; } };
  assert.deepEqual(await snapshot(provider, { shop_domain: TEST_SHOP }, 'fixture-access', 'orders', started + 1000, started), { records: [], truncated: false });
  assert.equal(query, `created_at:>=${new Date(started - 60 * 86400000).toISOString()} created_at:<=${new Date(started).toISOString()}`);
  await assert.rejects(snapshot(provider, { shop_domain: TEST_SHOP }, 'fixture-access', 'orders', started - 1, started), error => error.code === 'shopify_sync_deadline');
});
test('configured is never connected; status only returns sanitized paid-owned metadata', async () => {
  const row = { id: randomUUID(), owner_id: randomUUID(), shop_domain: TEST_SHOP };
  const current = { status: 'authorization_pending', access_ciphertext: 'private', refresh_ciphertext: 'private', sync_message: 'raw-private-payload', owner_id: row.owner_id };
  const adapter = createShopify({ env: env(), models: { storeRow: async () => row }, pool: { query: async () => ({ rows: [current] }), connect() { throw new Error('No provider action expected'); } } });
  const status = await adapter.status(row); assert.equal(status.configured, true); assert.equal(status.connected, false); assert.equal(status.sync.products, 0);
  assert.equal(JSON.stringify(status).includes('private'), false); assert.equal(status.sync.message, undefined);
});
test('atomic state consumption is session-hashed and failure cannot fall through to provider exchange', async () => {
  const configEnv = env(); const config = shopifyConfiguration(configEnv); const session = { user: { id: randomUUID() }, csrfToken: opaque() }; let params; let providerCalls = 0;
  const adapter = createShopify({ env: configEnv, models: { storeRow() { throw new Error('Should not load store'); } },
    pool: { query: async (_sql, values) => { params = values; return { rows: [] }; }, connect() { throw new Error('Should not connect'); } }, transport: { oauth: async () => { providerCalls++; } } });
  await assert.rejects(adapter.callback({ method: 'GET' }, signedUrl(config), session), error => error.code === 'shopify_state_invalid');
  assert.equal(params[2], digest(session.csrfToken)); assert.equal(params.includes(session.csrfToken), false); assert.equal(providerCalls, 0);
});

test('GraphQL throttle retries and query cost are bounded, including provider-forged error messages', async () => {
  const config = shopifyConfiguration(env()); let calls = 0;
  const provider = createProvider(config, { graphql: async () => ++calls === 1 ? { errors: [{ extensions: { code: 'THROTTLED' }, message: 'private' }] } : { data: { products: { nodes: [] } } } });
  assert.deepEqual(await provider.read(TEST_SHOP, 'fixture-access', PRODUCTS_QUERY, {}, Date.now() + 2000), { products: { nodes: [] } }); assert.equal(calls, 2);
  const expensive = createProvider(config, { graphql: async () => ({ data: {}, extensions: { cost: { requestedQueryCost: 1001 } } }) });
  await assert.rejects(expensive.read(TEST_SHOP, 'fixture-access', SHOP_QUERY, {}, Date.now() + 1000));
  const { AppError } = await import('../src/security.js');
  const forged = createProvider(config, { graphql: async () => { throw new AppError('shopify_scope_invalid', 'private provider payload'); } });
  await assert.rejects(forged.read(TEST_SHOP, 'fixture-access', SHOP_QUERY, {}, Date.now() + 1000), error => error.code === 'shopify_scope_invalid' && !error.message.includes('private'));
});

test('privacy resource IDs reject unsafe numbers, noncanonical strings and oversized arrays within signed bodies', async () => {
  const config = shopifyConfiguration(env());
  const payload = { shop_id: 123, shop_domain: TEST_SHOP, customer: {}, orders_requested: [456], data_request: { id: 100 } };
  for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '01', '0', '-1', '1.0', '1e3', ' 1', 'gid://shopify/Order/456', '1'.repeat(33), null, {}, true]) {
    for (const changes of [{ shop_id: invalid }, { data_request: { id: invalid } }, { orders_requested: [invalid] }]) {
      await assert.rejects(signedWebhook(webhook(config, 'customers/data_request', { ...payload, ...changes }), config), error => error.code === 'shopify_webhook_invalid');
    }
  }
  await assert.rejects(signedWebhook(webhook(config, 'customers/data_request', { ...payload, orders_requested: Array(1001).fill(456) }), config));
  assert.equal((await signedWebhook(webhook(config, 'customers/data_request', { ...payload, orders_requested: Array(1000).fill(456) }), config)).orderIds.length, 1);
  for (const customer of [null, [], 'private']) await assert.rejects(signedWebhook(webhook(config, 'customers/data_request', { ...payload, customer }), config));
});
test('privacy export has dedicated authenticated exact source/shop/store/request binding and larger bounded decryptor', () => {
  const key = randomBytes(32); const binding = { shop_domain: TEST_SHOP, shop_id: 'gid://shopify/Shop/123', store_id: randomUUID(), request_id: '100' };
  const orders = Array.from({ length: 40 }, (_, i) => privacyOrder({ ...orderRecord(order()), id: `gid://shopify/Order/${i + 1}`, customer: { email: 'private@example.test' }, phone: 'private' }));
  const value = { source: 'shopify-read-only', shopDomain: TEST_SHOP, shopId: binding.shop_id, storeId: binding.store_id, requestId: binding.request_id,
    snapshotId: randomUUID(), snapshotState: 'partial', truncated: true, orders };
  assert.equal(Buffer.byteLength(JSON.stringify(value)) > 4096, true); assert.equal(Buffer.byteLength(JSON.stringify(value)) < PRIVACY_MAX_EXPORT_BYTES, true);
  const encoded = encryptPrivacyExport(key, value, binding); assert.equal(encoded.includes('#1001'), false);
  assert.deepEqual(decryptPrivacyExport(key, encoded, binding), value); assert.equal(JSON.stringify(value).includes('private'), false);
  for (const changes of [{ shop_domain: 'other.myshopify.com' }, { shop_id: 'gid://shopify/Shop/999' }, { store_id: randomUUID() }, { request_id: '101' }]) assert.throws(() => decryptPrivacyExport(key, encoded, { ...binding, ...changes }));
  assert.throws(() => encryptPrivacyExport(key, { ...value, source: 'fee-ledger' }, binding));
  assert.throws(() => decryptPrivacyExport(randomBytes(32), encoded, binding));
  assert.throws(() => decryptPrivacyExport(key, encoded.slice(0, -3) + 'AAA', binding));
  assert.throws(() => decryptPrivacyExport(key, `privacy-v1.${Buffer.alloc(12).toString('base64')}.${Buffer.alloc(16).toString('base64')}.${Buffer.alloc(PRIVACY_MAX_EXPORT_BYTES + 1).toString('base64')}`, binding));
  assert.throws(() => decryptToken(key, encoded, TEST_SHOP, binding.store_id, 'access'));
  assert.throws(() => decryptPrivacyExport(key, encryptToken(key, 'fixture-token', TEST_SHOP, binding.store_id, 'access'), binding));
});
test('suppression is keyed and shop/store/order-specific; filtering never changes original provider records', async () => {
  const key = randomBytes(32); const current = { store_id: randomUUID(), shop_domain: TEST_SHOP };
  const records = [orderRecord(order()), { ...orderRecord(order()), id: 'gid://shopify/Order/457' }];
  const erased = suppressionHash(key, TEST_SHOP, current.store_id, records[0].id); assert.match(erased, /^[0-9a-f]{64}$/);
  assert.notEqual(erased, suppressionHash(randomBytes(32), TEST_SHOP, current.store_id, records[0].id));
  assert.notEqual(erased, suppressionHash(key, TEST_SHOP, randomUUID(), records[0].id));
  assert.notEqual(erased, suppressionHash(key, TEST_SHOP, current.store_id, records[1].id));
  let called = 0;
  const client = { query: async (sql, values) => { called++; assert.match(sql, /order_suppressions/); assert.equal(values[0], current.store_id); assert.equal(JSON.stringify(values).includes('gid://shopify/Order'), false); return { rows: [{ order_hash: erased }] }; } };
  assert.deepEqual(await filterSuppressedOrders(client, { key }, current, records), [records[1]]); assert.equal(records.length, 2); assert.equal(called, 1);
});
test('unconfigured product/order lists return explicit 503 without any model or database query', async () => {
  let calls = 0; const unexpected = () => { calls++; throw new Error('Absent additive schema must never be queried'); };
  const adapter = createShopify({ env: {}, pool: { query: unexpected, connect: unexpected }, models: { storeRow: unexpected } });
  const row = { id: randomUUID(), owner_id: randomUUID(), shop_domain: TEST_SHOP };
  for (const list of [adapter.products, adapter.orders]) await assert.rejects(list(row), error => error.code === 'shopify_not_configured' && error.status === 503);
  assert.equal(calls, 0);
});

test('only explicit bounded Order approval denial returns the fixed customer-data recovery instruction', async () => {
  const { ORDER_DATA_ACCESS_MESSAGE } = await import('../src/shopify-provider.js');
  const denial = { path: ['orders'], extensions: { code: 'ACCESS_DENIED' }, message: 'This app is not approved to access the Order object. See private-provider-detail@example.test and private-token.' };
  const config = shopifyConfiguration(env());
  for (const wrap of [errors => errors, errors => ({ graphQLErrors: errors })]) {
    const provider = createProvider(config, { graphql: async () => ({ errors: wrap([denial]), data: { orders: { nodes: [] } } }) });
    await assert.rejects(provider.read(TEST_SHOP, 'fixture-access', ORDERS_QUERY, {}, Date.now() + 1000), error => {
      assert.equal(error.code, 'shopify_order_data_access_required'); assert.equal(error.message, ORDER_DATA_ACCESS_MESSAGE);
      assert.match(error.message, /same Shopify Dev Dashboard app/); assert.match(error.message, /Level 1 Customer data/);
      assert.match(error.message, /Request access/); assert.match(error.message, /Selected is not approved/); assert.match(error.message, /Sync now/);
      assert.doesNotMatch(error.message, /private|token|@/); return true;
    });
  }
  for (const errors of [[{ ...denial, message: 'Access denied for orders field.' }], [{ ...denial, path: ['products'] }], [{ ...denial, extensions: { code: 'INTERNAL_ERROR' } }], [denial, { message: 'private outage' }]]) {
    const provider = createProvider(config, { graphql: async () => ({ errors }) });
    await assert.rejects(provider.read(TEST_SHOP, 'fixture-access', ORDERS_QUERY, {}, Date.now() + 1000), error => error.code === 'shopify_provider_unavailable' && !error.message.includes('private'));
  }
  const unrelated = createProvider(config, { graphql: async () => ({ errors: [denial] }) });
  await assert.rejects(unrelated.read(TEST_SHOP, 'fixture-access', PRODUCTS_QUERY, {}, Date.now() + 1000), error => error.code === 'shopify_provider_unavailable');
});

test('persisted paid scope and Order approval messages remain public-safe while arbitrary diagnostics stay hidden', async () => {
  const { PAID_SCOPE_MESSAGE, ORDER_DATA_ACCESS_MESSAGE, grantedScopes, safeProviderError } = await import('../src/shopify-provider.js');
  const { PAID_ORDER_SCOPES } = await import('../src/shopify-security.js');
  let scopeError;
  try { grantedScopes(['read_products'], PAID_ORDER_SCOPES); } catch (error) { scopeError = safeProviderError(error); }
  assert.equal(scopeError.message, PAID_SCOPE_MESSAGE);
  assert.deepEqual(grantedScopes(['read_products', 'write_orders'], PAID_ORDER_SCOPES), ['read_products', 'write_orders']);
  assert.throws(() => grantedScopes(['read_products', 'write_orders']), error => error.code === 'shopify_scope_invalid');
  const row = { id: randomUUID(), owner_id: randomUUID(), shop_domain: TEST_SHOP };
  const current = { status: 'reauthorization_required', sync_state: 'error', sync_message: scopeError.message };
  const adapter = createShopify({ env: { ...env(), MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED: 'true' }, models: { storeRow: async () => row },
    pool: { query: async () => ({ rows: [current] }), connect() { throw new Error('Status must not call provider'); } } });
  assert.equal((await adapter.status(row)).sync.message, PAID_SCOPE_MESSAGE);
  current.sync_message = ORDER_DATA_ACCESS_MESSAGE;
  assert.equal((await adapter.status(row)).sync.message, ORDER_DATA_ACCESS_MESSAGE);
  current.sync_message = 'raw private provider diagnostic';
  assert.equal((await adapter.status(row)).sync.message, undefined);
});
