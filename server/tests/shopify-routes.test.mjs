import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fail } from '../src/security.js';
import { USER, withServer, fakeEntitlements } from './api-fixtures.mjs';

const storeId = randomUUID();
const shopDomain = 'mulch-integration-test.myshopify.com';
const row = { id: storeId, owner_id: USER.id, shop_domain: shopDomain, plan: 'standard',
  verification_expires_at: new Date(Date.now() + 3600000), paid_until: new Date(Date.now() + 3600000) };
function fixtures() {
  const calls = [];
  const pool = { query: async (sql, args) => {
    assert.match(sql, /SELECT s\.\*/);
    return { rows: args[0] === USER.id && args[2] === storeId ? [row] : [] };
  }, connect: async () => { throw new Error('Unexpected fixture transaction'); } };
  const status = { configured: true, connected: false, status: 'unconnected', shopDomain, apiVersion: '2026-10', scopes: [], orderWindowDays: 60,
    sync: { state: 'never', lastSyncedAt: null, products: 0, orders: 0 } };
  const shopify = {
    configured: true,
    validateCallback(url) { calls.push('validate'); if (url.searchParams.get('hmac') !== 'signed-fixture-only') fail('shopify_signature_invalid', 'Invalid provider signature.', 400); },
    async callback(req, url, session) { calls.push('callback'); assert.equal(session.user.id, USER.id); return { storeId }; },
    async begin(session, store) { calls.push('begin'); assert.equal(store.id, storeId); return { state: 'authorization_pending', url: `https://${shopDomain}/admin/oauth/authorize` }; },
    async status(store) { calls.push('status'); assert.equal(store.id, storeId); return status; },
    async sync(session, store) { calls.push('sync'); assert.equal(session.user.id, USER.id); assert.equal(store.id, storeId); return status; },
    async products(store) { calls.push('products'); assert.equal(store.id, storeId); return { items: [] }; },
    async orders(store) { calls.push('orders'); assert.equal(store.id, storeId); return { items: [] }; },
    async webhook() { calls.push('webhook'); },
  };
  return { calls, pool, shopify };
}

test('Shopify read-only routes enforce authentication, paid access and owned purchased store', async () => {
  const f = fixtures();
  await withServer(async request => {
    assert.equal((await request(`/api/stores/${storeId}/shopify/status`, { authenticated: false })).status, 401);
    assert.equal((await request(`/api/stores/${randomUUID()}/shopify/status`)).status, 404);
    assert.equal((await request(`/api/stores/${storeId}/shopify/status`)).status, 200);
    assert.equal((await request(`/api/stores/${storeId}/shopify/products`)).status, 200);
    assert.equal((await request(`/api/stores/${storeId}/shopify/orders`)).status, 200);
    assert.equal((await request(`/api/stores/${storeId}/shopify/unknown`)).status, 404);
  }, f);
  assert.deepEqual(f.calls, ['status', 'products', 'orders']);
  const unpaid = fixtures();
  await withServer(async request => {
    assert.equal((await request(`/api/stores/${storeId}/shopify/status`)).status, 402);
    assert.equal((await request(`/api/stores/${storeId}/shopify/sync`, { method: 'POST', body: {} })).status, 402);
  }, { ...unpaid, entitlements: fakeEntitlements(false) });
  assert.deepEqual(unpaid.calls, []);
});

test('Shopify authorization and sync mutations retain origin, CSRF and exact bound-domain checks', async () => {
  const f = fixtures();
  await withServer(async request => {
    const base = `/api/stores/${storeId}`;
    assert.equal((await request(`${base}/connections/shopify`, { method: 'POST', body: { shopDomain }, csrf: null })).status, 403);
    assert.equal((await request(`${base}/connections/shopify`, { method: 'POST', body: { shopDomain: 'different.myshopify.com' } })).status, 400);
    assert.equal((await request(`${base}/connections/shopify`, { method: 'POST', body: { shopDomain } })).status, 200);
    assert.equal((await request(`${base}/shopify/sync`, { method: 'POST', body: {}, origin: 'https://attacker.example' })).status, 403);
    assert.equal((await request(`${base}/shopify/sync`, { method: 'POST', body: { force: true } })).status, 400);
    assert.equal((await request(`${base}/shopify/sync`, { method: 'POST', body: {} })).status, 200);
  }, f);
  assert.deepEqual(f.calls, ['begin', 'sync']);
});

test('OAuth callback validates provider signature before auth and cannot unlock an unpaid account', async () => {
  const f = fixtures();
  await withServer(async request => {
    assert.equal((await request('/api/shopify/callback?hmac=bad', { authenticated: false })).status, 400);
    assert.equal((await request('/api/shopify/callback?hmac=signed-fixture-only', { authenticated: false })).status, 401);
  }, f);
  assert.deepEqual(f.calls, ['validate', 'validate']);
  const unpaid = fixtures();
  await withServer(async request => {
    assert.equal((await request('/api/shopify/callback?hmac=signed-fixture-only')).status, 402);
  }, { ...unpaid, entitlements: fakeEntitlements(false) });
  assert.deepEqual(unpaid.calls, ['validate']);
});

test('OAuth callback uses only a fixed local redirect and signed webhooks do not need browser sessions', async () => {
  const f = fixtures();
  await withServer(async (_, server) => {
    const base = `http://127.0.0.1:${server.address().port}`;
    const callback = await fetch(`${base}/api/shopify/callback?hmac=signed-fixture-only&returnTo=https://attacker.example`, { headers: { 'x-test-auth': 'yes' }, redirect: 'manual' });
    assert.equal(callback.status, 303);
    assert.equal(callback.headers.get('location'), '/dashboard/settings/shopify');
    assert.match(callback.headers.get('cache-control'), /no-store/);
    const webhook = await fetch(`${base}/api/shopify/webhooks`, { method: 'POST', body: '{}' });
    assert.equal(webhook.status, 200);
  }, f);
  assert.deepEqual(f.calls, ['validate', 'callback', 'webhook']);
});
