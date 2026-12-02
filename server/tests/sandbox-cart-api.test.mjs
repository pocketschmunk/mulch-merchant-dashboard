import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createApp } from '../src/app.js';
import { grantedScopes, tokenPair, shopIdentity } from '../src/shopify-provider.js';
import { AppError } from '../src/security.js';
import { fakeAuth, fakeEntitlements } from './api-fixtures.mjs';

const ORIGIN = 'https://mulch-merchant-dashboard-sandbox.onrender.com';
const SHOP_ORIGIN = 'https://mulch-integration-test.myshopify.com';
const env = { APP_ORIGIN: ORIGIN, PUBLIC_APP_ORIGIN: ORIGIN, MULCH_SANDBOX: 'yes',
  MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED: 'yes', RENDER_SERVICE_NAME: 'mulch-merchant-dashboard-sandbox',
  RENDER_SERVICE_ID: 'srv-dc5ook17lnhs73cpc5t0', MULCH_BILLING_ENVIRONMENT: 'sandbox', WHOP_ENVIRONMENT: 'disabled',
  LIVE_PAYMENT_ACTIVATION_APPROVED: 'false', TAX_INCLUSIVE_SANDBOX_VERIFIED: 'false',
  ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'false', BUYER_FEES_DISABLED_VERIFIED: 'false' };
const forbiddenPool = { query: async () => assert.fail('No database request for this route fixture'),
  connect: async () => assert.fail('No database transaction for this route fixture') };
const id = randomUUID(), token = 'a'.repeat(43);
async function fixture(work, overrides = {}) {
  const calls = [];
  const sandboxCart = { configured: true, enabled: true,
    start: async body => { calls.push(['start', body]); return { id, state: 'draft', customerUrl: `/checkout/sandbox/${id}#token=${token}` }; },
    view: async (checkoutId, supplied) => { calls.push(['view', checkoutId]);
      if (checkoutId !== id || supplied !== token) throw new AppError('sandbox_cart_token_invalid', 'Invalid buyer capability.', 401);
      return { id, state: 'draft', quote: null }; },
    buyerQuote: async (checkoutId, body) => { calls.push(['quote', checkoutId, body]); return { id, state: 'draft', quote: { ready: false } }; },
    pay: async (checkoutId, body) => { calls.push(['pay', checkoutId, body]); return { id, state: 'checkout_ready' }; },
    reconcile: async (checkoutId, body) => { calls.push(['reconcile', checkoutId, body]); return { id, state: 'order_uncertain' }; },
  };
  const server = createApp({ pool: forbiddenPool, env, auth: fakeAuth(), entitlements: fakeEntitlements(), sandboxCart, ...overrides });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = async (path, { method = 'POST', body = {}, origin = ORIGIN, headers = {} } = {}) => {
    const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json',
      ...(origin ? { Origin: origin } : {}), ...headers }, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, headers: response.headers, data };
  };
  try { await work(request, calls); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

test('draft calculation scopes require both sandbox scope switches; defaults remain read-only', () => {
  const scopes = ['read_products', 'read_orders', 'write_orders', 'write_draft_orders'];
  assert.deepEqual(grantedScopes(scopes, true, true), scopes);
  for (const args of [[], [true], [false, true], [true, false]]) assert.throws(() => grantedScopes(scopes, ...args), error => error.code === 'shopify_scope_invalid');
  const pair = { access_token: 'offline-test-access', refresh_token: 'offline-test-refresh', expires_in: 3600, refresh_token_expires_in: 86400, scope: scopes.join(',') };
  assert.deepEqual(tokenPair(pair, true, true).scopes, scopes);
  assert.throws(() => tokenPair(pair, true), error => error.code === 'shopify_scope_invalid');
  const identity = { shop: { id: 'gid://shopify/Shop/84411351291', myshopifyDomain: 'mulch-integration-test.myshopify.com' },
    currentAppInstallation: { accessScopes: scopes.map(handle => ({ handle })) } };
  assert.deepEqual(shopIdentity(identity, 'mulch-integration-test.myshopify.com', true, true).scopes, scopes);
  assert.throws(() => shopIdentity(identity, 'mulch-integration-test.myshopify.com', true), error => error.code === 'shopify_scope_invalid');
});

test('native included draft-read scope normalizes only with the paired sandbox write grant', () => {
  const native = ['read_orders', 'read_products', 'write_draft_orders', 'write_orders', 'read_draft_orders'];
  const canonical = ['read_products', 'read_orders', 'write_orders', 'write_draft_orders'];
  assert.deepEqual(grantedScopes(native, true, true), canonical);
  const pair = { access_token: 'offline-test-access', refresh_token: 'offline-test-refresh', expires_in: 3600, refresh_token_expires_in: 86400, scope: native.join(',') };
  assert.deepEqual(tokenPair(pair, true, true).scopes, canonical);
  const identity = { shop: { id: 'gid://shopify/Shop/84411351291', myshopifyDomain: 'mulch-integration-test.myshopify.com' },
    currentAppInstallation: { accessScopes: native.map(handle => ({ handle })) } };
  assert.deepEqual(shopIdentity(identity, 'mulch-integration-test.myshopify.com', true, true).scopes, canonical);
  for (const args of [[], [true], [false, true], [true, false]]) {
    assert.throws(() => grantedScopes(native, ...args), error => error.code === 'shopify_scope_invalid');
    assert.throws(() => tokenPair(pair, ...args), error => error.code === 'shopify_scope_invalid');
    assert.throws(() => shopIdentity(identity, 'mulch-integration-test.myshopify.com', ...args), error => error.code === 'shopify_scope_invalid');
  }
  for (const invalid of [native.filter(scope => scope !== 'write_draft_orders'), [...native, 'read_draft_orders'], [...native, 'read_customers']]) {
    assert.throws(() => grantedScopes(invalid, true, true), error => error.code === 'shopify_scope_invalid');
  }
});

test('anonymous buyer capability permits only its own view, not merchant session or workspace', () => fixture(async request => {
  const view = await request(`/api/sandbox-cart/${id}/view`, { body: { token } });
  assert.equal(view.status, 200); assert.equal(view.data.id, id);
  assert.equal(view.headers.get('set-cookie'), null);
  assert.equal((await request(`/api/sandbox-cart/${id}/view`, { body: { token: 'wrong' } })).status, 401);
  assert.equal((await request(`/api/sandbox-cart/${randomUUID()}/view`, { body: { token } })).status, 401);
  assert.equal((await request('/api/stores', { method: 'GET', headers: { Authorization: `Bearer ${token}` } })).status, 401);
  assert.equal((await request(`/api/stores/${id}/sandbox-cart/status`, { method: 'GET' })).status, 401);
}));

test('buyer mutations require exact Render origin and a strict body; no pay dispatch happens on view', () => fixture(async (request, calls) => {
  for (const origin of [null, SHOP_ORIGIN, 'https://untrusted.example.invalid']) {
    assert.equal((await request(`/api/sandbox-cart/${id}/pay`, { origin, body: { token, requestId: randomUUID() } })).status, 403);
  }
  assert.equal((await request(`/api/sandbox-cart/${id}/view`, { body: { token, hasAccess: true } })).status, 400);
  assert.equal((await request(`/api/sandbox-cart/${id}/pay`, { body: { token, requestId: randomUUID(), total: '0.01' } })).status, 400);
  assert.equal((await request(`/api/sandbox-cart/${id}/view`, { body: { token } })).status, 200);
  assert.equal(calls.filter(call => call[0] === 'pay').length, 0);
}));

test('raw Shopify cart handoff has exact test-origin CORS without cookies or browser prices', () => fixture(async (request, calls) => {
  const input = { storeId: randomUUID(), requestId: randomUUID(), lines: [{ variantId: 'gid://shopify/ProductVariant/123', quantity: 2 }] };
  const path = '/api/sandbox-cart/start';
  assert.equal((await request(path, { body: input })).status, 403);
  assert.equal((await request(path, { origin: null, body: input })).status, 403);
  const result = await request(path, { origin: SHOP_ORIGIN, body: input });
  assert.equal(result.status, 201); assert.equal(result.headers.get('access-control-allow-origin'), SHOP_ORIGIN);
  assert.equal(result.headers.get('access-control-allow-credentials'), null);
  assert.equal(result.data.customerUrl, `/checkout/sandbox/${id}#token=${token}`);
  assert.equal((await request(path, { origin: SHOP_ORIGIN, body: { ...input, total: '1.00' } })).status, 400);
  assert.equal(calls.filter(call => call[0] === 'start').length, 1);
  const preflight = await request(path, { method: 'OPTIONS', origin: SHOP_ORIGIN,
    headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type' } });
  assert.equal(preflight.status, 204);
  assert.equal((await request(path, { method: 'OPTIONS', origin: SHOP_ORIGIN,
    headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization' } })).status, 403);
}));

test('paid cart builder routes keep login, paid access and CSRF gates; disabled runtime has no buyer escape', () => fixture(async request => {
  const path = `/api/stores/${id}/sandbox-cart/create`;
  assert.equal((await request(path, { body: { quoteId: id, requestId: randomUUID() } })).status, 401);
  assert.equal((await request(path, { body: {}, headers: { 'x-test-auth': 'yes' } })).status, 403);
  assert.equal((await request(`/api/sandbox-cart/${id}/view`, { body: { token } })).status, 401);
}, { env: { APP_ORIGIN: ORIGIN, WHOP_ENVIRONMENT: 'disabled' } }));
