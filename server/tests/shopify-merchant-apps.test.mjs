import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createShopify } from '../src/shopify.js';
import { createProvider, SHOP_QUERY } from '../src/shopify-provider.js';
import { shopifyConfiguration, exactShop, TEST_SHOP, SCOPES, REQUESTED_SCOPES, encryptToken, decryptToken } from '../src/shopify-security.js';
import { createMerchantApps, merchantUse } from '../src/shopify-merchant-apps.js';

const fixture = () => ({ APP_ORIGIN: 'https://merchant.example.test', SHOPIFY_MERCHANT_APPS_ENABLED: 'yes', SHOPIFY_SYNC_ENABLED: 'yes',
  SHOPIFY_ALLOWED_SHOPS: 'paid-owned', MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64') });
const row = { id: randomUUID(), owner_id: randomUUID(), shop_domain: 'merchant-fixture.myshopify.com' };

test('merchant configuration requires explicit flags, trusted origin and encryption key, not global app credentials', () => {
  const env = fixture(); const config = shopifyConfiguration(env);
  assert.equal(config.configured, true); assert.equal(config.merchantApps, true); assert.equal(config.fixtureOnly, undefined);
  assert.equal(config.clientId, undefined); assert.equal(config.secret, undefined);
  assert.equal(exactShop(row.shop_domain, config), row.shop_domain);
  for (const shop of ['https://merchant-fixture.myshopify.com', ' merchant-fixture.myshopify.com', row.shop_domain.toUpperCase(), `${row.shop_domain}.evil.test`]) assert.throws(() => exactShop(shop, config));
  for (const field of ['APP_ORIGIN', 'SHOPIFY_SYNC_ENABLED', 'MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY']) {
    const copy = { ...env }; delete copy[field]; assert.equal(shopifyConfiguration(copy).configured, false, field);
  }
  for (const APP_ORIGIN of ['http://merchant.example.test', 'https://merchant.example.test/', 'https://user@merchant.example.test', 'https://merchant.example.test/path']) assert.equal(shopifyConfiguration({ ...env, APP_ORIGIN }).configured, false);
  for (const SHOPIFY_ALLOWED_SHOPS of ['*', 'paid-owned ', `${TEST_SHOP},other.myshopify.com`]) assert.equal(shopifyConfiguration({ ...env, SHOPIFY_ALLOWED_SHOPS }).configured, false);
  const defaultConfig = shopifyConfiguration({ ...env, SHOPIFY_ALLOWED_SHOPS: undefined });
  assert.equal(defaultConfig.configured, true); assert.equal(defaultConfig.paidOwned, false); assert.throws(() => exactShop(row.shop_domain, defaultConfig));
  assert.equal(exactShop(TEST_SHOP, defaultConfig), TEST_SHOP);
  assert.equal(shopifyConfiguration({ ...env, SHOPIFY_MERCHANT_APPS_ENABLED: 'true' }).merchantApps, undefined);
});

test('merchant secret and token envelopes authenticate tenant, app, generation, store, domain and purpose', () => {
  const key = randomBytes(32); const bound = { owner_id: row.owner_id, client_id: 'fixture-client-id-1111', generation: 7 };
  const use = merchantUse(bound, 'client-secret'); const encoded = encryptToken(key, 'fixture-private-secret-1111', row.shop_domain, row.id, use);
  assert.equal(decryptToken(key, encoded, row.shop_domain, row.id, use), 'fixture-private-secret-1111');
  for (const changes of [{ owner_id: randomUUID() }, { client_id: 'fixture-client-id-2222' }, { generation: 8 }]) assert.throws(() => decryptToken(key, encoded, row.shop_domain, row.id, merchantUse({ ...bound, ...changes }, 'client-secret')));
  for (const purpose of ['access', 'refresh']) assert.throws(() => decryptToken(key, encoded, row.shop_domain, row.id, merchantUse(bound, purpose)));
  assert.throws(() => decryptToken(key, encoded, row.shop_domain, randomUUID(), use));
  assert.throws(() => decryptToken(key, encoded, 'other.myshopify.com', row.id, use));
});

test('missing merchant schema gives safe not-ready dashboard status and explicit 503 begin without connecting', async () => {
  let queries = 0; const unavailable = () => { queries++; throw Object.assign(new Error('fixture missing table detail'), { code: '42P01' }); };
  const adapter = createShopify({ env: fixture(), pool: { query: unavailable, connect() { throw new Error('Must not connect'); } }, models: { storeRow() { throw new Error('Must not query paid model here'); } } });
  const status = await adapter.status(row);
  assert.equal(status.configured, false); assert.equal(status.connected, false); assert.equal(status.status, 'not_configured');
  assert.deepEqual(status.merchantApp, { enabled: true, ready: false, saved: false, applicationUrl: 'https://merchant.example.test', callbackUrl: 'https://merchant.example.test/api/shopify/callback', scopes: REQUESTED_SCOPES });
  assert.equal(JSON.stringify(status).includes('detail'), false);
  await assert.rejects(adapter.begin({}, row, {}), error => error.status === 503 && error.code === 'shopify_merchant_apps_unavailable');
  assert.equal(queries, 2);
});

test('feature-off legacy mode never queries merchant schema and leaves status unchanged', async () => {
  const env = { ...fixture(), SHOPIFY_MERCHANT_APPS_ENABLED: undefined, SHOPIFY_ALLOWED_SHOPS: TEST_SHOP,
    MULCH_SHOPIFY_CLIENT_ID: 'fixture-global-client-1111', MULCH_SHOPIFY_CLIENT_SECRET: 'fixture-global-secret-1111' };
  const queries = []; const adapter = createShopify({ env, pool: { query: async sql => { queries.push(sql); assert.doesNotMatch(sql, /app_credentials|app_bindings|active_merchant|version=4/); return { rows: [] }; }, connect() { throw new Error('No connection expected'); } }, models: { storeRow: async () => row } });
  assert.equal((await adapter.status(row)).merchantApp, undefined); assert.equal(queries.length, 1);
  let calls = 0; const disabled = createShopify({ env: {}, pool: { query() { calls++; }, connect() { calls++; } }, models: { storeRow() { calls++; } } });
  assert.equal((await disabled.status(row)).merchantApp, undefined); assert.equal(calls, 0);
});

test('enabled merchant provider uses bounded OAuth and the official SDK with synthetic fetch only', async () => {
  const native = globalThis.fetch; const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push(String(url));
    if (url === `https://${row.shop_domain}/admin/oauth/access_token`) {
      assert.equal(new URLSearchParams(init.body).get('client_secret'), 'fixture-secret-1111');
      assert.equal(init.redirect, 'error');
      return new Response(JSON.stringify({ access_token: 'fixture-access' }), { headers: { 'content-type': 'application/json' } });
    }
    assert.equal(url, `https://${row.shop_domain}/admin/api/2026-10/graphql.json`);
    assert.equal(new Headers(init.headers).get('X-Shopify-Access-Token'), 'fixture-access');
    return new Response(JSON.stringify({ data: { shop: { id: 'gid://shopify/Shop/123', myshopifyDomain: row.shop_domain },
      currentAppInstallation: { accessScopes: SCOPES.map(handle => ({ handle })) } } }),
    { headers: { 'content-type': 'application/json', 'x-shopify-api-version': '2026-10' } });
  };
  try {
    const provider = createProvider({ ...shopifyConfiguration(fixture()), clientId: 'fixture-client-1111', secret: 'fixture-secret-1111' });
    assert.deepEqual(await provider.oauth(row.shop_domain, { code: 'fixture-code' }, Date.now() + 5000), { access_token: 'fixture-access' });
    const identity = await provider.read(row.shop_domain, 'fixture-access', SHOP_QUERY, {}, Date.now() + 5000);
    assert.equal(identity.shop.myshopifyDomain, row.shop_domain);
    assert.deepEqual(calls, [`https://${row.shop_domain}/admin/oauth/access_token`, `https://${row.shop_domain}/admin/api/2026-10/graphql.json`]);
  } finally { globalThis.fetch = native; }
});

test('privacy helpers retain the legacy TEST-only gate unless trusted merchant expansion is explicitly passed', async () => {
  const { encryptPrivacyExport, decryptPrivacyExport, suppressionHash } = await import('../src/shopify-privacy.js');
  const config = shopifyConfiguration(fixture()); const binding = { shop_domain: row.shop_domain, shop_id: 'gid://shopify/Shop/123', store_id: row.id, request_id: '100' };
  const value = { source: 'shopify-read-only', shopDomain: row.shop_domain, shopId: binding.shop_id, storeId: row.id, requestId: '100', snapshotId: null, snapshotState: 'never', truncated: false, orders: [] };
  assert.throws(() => encryptPrivacyExport(config.key, value, binding));
  assert.throws(() => suppressionHash(config.key, row.shop_domain, row.id, 'gid://shopify/Order/1'));
  const ciphertext = encryptPrivacyExport(config.key, value, binding, config);
  assert.deepEqual(decryptPrivacyExport(config.key, ciphertext, binding, config), value);
  assert.throws(() => decryptPrivacyExport(config.key, ciphertext, binding));
  assert.match(suppressionHash(config.key, row.shop_domain, row.id, 'gid://shopify/Order/1', config), /^[0-9a-f]{64}$/);
});

test('withVerifiedOwnership is frozen into the adapter but rejects default-disabled mode without database or work calls', async () => {
  let calls = 0; const unexpected = () => { calls++; throw new Error('Must not invoke'); };
  const adapter = createShopify({ env: {}, pool: { query: unexpected, connect: unexpected }, models: { storeRow: unexpected } });
  assert.equal(Object.isFrozen(adapter), true);
  await assert.rejects(adapter.withVerifiedOwnership({}, row, unexpected), error => error.code === 'shopify_not_configured' && error.status === 503);
  assert.equal(calls, 0);
});

test('identical supplied app credentials are rejected before any database or provider operation', async () => {
  const config = shopifyConfiguration(fixture()); let writes = 0;
  const apps = createMerchantApps({}, config);
  const current = { store_id: row.id, owner_id: row.owner_id, shop_domain: row.shop_domain, generation: 8 };
  const clientId = 'fixture-public-client-1111';
  await assert.rejects(apps.prepare({ query: async () => { writes++; throw new Error('Must not query'); } }, current, null,
    { clientId, clientSecret: clientId }), error => {
    assert.equal(error.code, 'shopify_app_credentials_invalid'); assert.equal(error.status, 400);
    assert.match(error.message, /Client Secret must be different from the Client ID/);
    assert.equal(error.message.includes(clientId), false); return true;
  });
  assert.equal(writes, 0);
});

test('identical saved credentials cannot be used for callback verification or blank-pair reuse', async () => {
  const config = shopifyConfiguration(fixture()); const apps = createMerchantApps({}, config);
  const credential = { store_id: row.id, owner_id: row.owner_id, shop_domain: row.shop_domain, generation: 7, client_id: 'fixture-public-client-1111' };
  const encoded = encryptToken(config.key, credential.client_id, row.shop_domain, row.id, merchantUse(credential, 'client-secret'));
  assert.throws(() => apps.appConfig({ ...credential, secret_ciphertext: encoded }), error => error.code === 'shopify_app_credentials_invalid');
  let writes = 0;
  const previous = { ...credential, active_merchant_generation: 7, merchant_client_id: credential.client_id, merchant_secret_ciphertext: encoded };
  await assert.rejects(apps.prepare({ query: async () => { writes++; throw new Error('Must not query'); } },
    { ...credential, generation: 8 }, previous, {}), error => error.code === 'shopify_app_credentials_invalid');
  assert.equal(writes, 0);
});

test('distinct app credentials still decrypt unchanged for the exact tenant and generation', () => {
  const config = shopifyConfiguration(fixture()); const apps = createMerchantApps({}, config);
  const credential = { store_id: row.id, owner_id: row.owner_id, shop_domain: row.shop_domain, generation: 7, client_id: 'fixture-public-client-1111' };
  const secret = 'fixture-private-secret-2222';
  const encoded = encryptToken(config.key, secret, row.shop_domain, row.id, merchantUse(credential, 'client-secret'));
  const app = apps.appConfig({ ...credential, secret_ciphertext: encoded });
  assert.equal(app.clientId, credential.client_id); assert.equal(app.secret, secret);
});
