import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { AppError } from '../src/security.js';
import { APPROVED_ORDER_RECOVERY as A, APPROVED_DIAGNOSTIC_RECOVERY as D } from '../src/sandbox-customer-checkout.js';
import { withServer, fakeEntitlements, fakeAuth, USER, ENV, CSRF } from './api-fixtures.mjs';

const forbiddenPool = { query: async () => { throw new Error('No database lookup permitted'); }, connect: async () => { throw new Error('No database connection permitted'); } };

test('application requires explicit auth and entitlement dependencies; no bypass defaults', () => {
  assert.throws(() => createApp({ pool: forbiddenPool }), /authentication interface/);
});
test('public configuration preserves fees and paid monthly plan amounts without secrets', async () => withServer(async request => {
  const result = await request('/api/public-config', { authenticated: false });
  assert.equal(result.status, 200); assert.equal(result.data.authMode, 'email');
  assert.deepEqual(result.data.policy.tiers.map(item => item.basisPoints), [280, 150, 50]);
  assert.deepEqual(result.data.policy.monthlyPlans, { standard: 150, premium: 250 });
  assert.equal(result.data.sourceOnly, true); assert.equal(result.headers.get('access-control-allow-origin'), null);
  assert.equal(JSON.stringify(result.data).includes('SECRET'), false);
}, { pool: forbiddenPool, env: { BACKEND_SERVICE_TOKEN: 'SECRET-do-not-serialize' } }));
test('session remains reachable logged out and authenticated before purchase', async () => withServer(async request => {
  assert.deepEqual((await request('/api/session', { authenticated: false })).data, { authenticated: false, authMode: 'email' });
  assert.equal((await request('/api/session')).data.user.id, USER.id);
}, { pool: forbiddenPool, entitlements: fakeEntitlements(false) }));
test('known public auth endpoints delegate before purchase, unknown demo endpoint does not', async () => withServer(async request => {
  for (const endpoint of ['signup', 'login', 'forgot-password', 'resend-verification', 'verify-email', 'reset-password', 'logout']) {
    assert.equal((await request(`/api/auth/${endpoint}`, { method: 'POST', body: {}, authenticated: false })).status, 202);
  }
  assert.equal((await request('/api/demo', { authenticated: false })).status, 401);
  assert.equal((await request('/api/auth/login')).status, 404);
}, { pool: forbiddenPool, entitlements: fakeEntitlements(false) }));
test('all dashboard routes deny unauthenticated callers', async () => withServer(async request => {
  for (const path of ['/api/stores', `/api/stores/${USER.id}/bootstrap`, `/api/stores/${USER.id}/resources/general`, `/api/stores/${USER.id}/billing`, '/api/access']) {
    assert.equal((await request(path, { authenticated: false })).status, 401);
  }
}, { pool: forbiddenPool }));
test('unpaid users cannot read or create stores, configuration, analytics or billing', async () => withServer(async request => {
  for (const suffix of ['bootstrap', 'analytics', 'orders', 'fees', 'setup-check', 'billing', 'resources/general', 'ai-mcp']) {
    const result = await request(`/api/stores/${USER.id}/${suffix}`);
    assert.equal(result.status, 402); assert.equal(result.data.error, 'subscription_required');
  }
  assert.equal((await request('/api/stores')).status, 402);
  assert.equal((await request('/api/stores', { method: 'POST', body: {} })).status, 402);
}, { pool: forbiddenPool, entitlements: fakeEntitlements(false) }));
test('access and refresh are auth-only, refresh requires exact origin and session CSRF', async () => withServer(async request => {
  assert.equal((await request('/api/access')).data.hasAccess, false);
  assert.equal((await request('/api/access/refresh', { method: 'POST', body: {} })).status, 200);
  for (const options of [{ csrf: null }, { csrf: 'wrong' }, { origin: null }, { origin: 'https://foreign.example.test' }]) {
    const result = await request('/api/access/refresh', { method: 'POST', body: {}, ...options });
    assert.equal(result.status, 403); assert.equal(result.data.error, 'csrf_invalid');
  }
  assert.equal((await request('/api/access/refresh', { method: 'POST', body: { plan: 'premium' } })).status, 400);
}, { pool: forbiddenPool, entitlements: fakeEntitlements(false) }));
test('private mutations enforce CSRF even when account is paid', async () => withServer(async request => {
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) assert.equal((await request('/api/stores', { method, body: {}, csrf: null })).status, 403);
}, { pool: forbiddenPool }));
test('one-use recovery and diagnose-once remain behind session, exact origin, CSRF and paid-access gates', async () => {
  const endpoints = ['recover-once', 'diagnose-once'].map(action => `/api/stores/${A.storeId}/sandbox-checkout/${A.attemptId}/${action}`);
  const sandboxOrigin = 'https://mulch-merchant-dashboard-sandbox.onrender.com';
  const env = { APP_ORIGIN: sandboxOrigin, PUBLIC_APP_ORIGIN: sandboxOrigin, MULCH_SANDBOX: 'yes',
    MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED: 'yes', RENDER_SERVICE_NAME: 'mulch-merchant-dashboard-sandbox',
    RENDER_SERVICE_ID: 'srv-dc5ook17lnhs73cpc5t0', MULCH_BILLING_ENVIRONMENT: 'sandbox',
    LIVE_PAYMENT_ACTIVATION_APPROVED: 'false', TAX_INCLUSIVE_SANDBOX_VERIFIED: 'false',
    ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'false', BUYER_FEES_DISABLED_VERIFIED: 'false' };
  await withServer(async request => {
    for (const endpoint of endpoints) {
      assert.equal((await request(endpoint, { method: 'POST', body: {}, origin: sandboxOrigin, authenticated: false })).status, 401);
      for (const options of [{ csrf: null }, { csrf: 'wrong' }, { origin: null }, { origin: 'https://foreign.example.test' }]) {
        const result = await request(endpoint, { method: 'POST', body: {}, origin: sandboxOrigin, ...options });
        assert.equal(result.status, 403); assert.equal(result.data.error, 'csrf_invalid');
      }
    }
  }, { pool: forbiddenPool, env });
  await withServer(async request => {
    for (const endpoint of endpoints) {
      const result = await request(endpoint, { method: 'POST', body: {}, origin: sandboxOrigin });
      assert.equal(result.status, 402); assert.equal(result.data.error, 'subscription_required');
    }
  }, { pool: forbiddenPool, env, entitlements: fakeEntitlements(false) });
});
test('diagnose-once dispatch accepts only an empty JSON body and respects owned paid-store lookup without provider work', async t => {
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    assert.equal(url.hostname, '127.0.0.1', 'Only the local API fixture may perform HTTP requests');
    return localFetch(input, options);
  });
  const sandboxOrigin = 'https://mulch-merchant-dashboard-sandbox.onrender.com';
  const endpoint = `/api/stores/${D.storeId}/sandbox-checkout/${D.attemptId}/diagnose-once`;
  const env = { APP_ORIGIN: sandboxOrigin, PUBLIC_APP_ORIGIN: sandboxOrigin, MULCH_SANDBOX: 'yes',
    MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED: 'yes', RENDER_SERVICE_NAME: 'mulch-merchant-dashboard-sandbox',
    RENDER_SERVICE_ID: 'srv-dc5ook17lnhs73cpc5t0', MULCH_BILLING_ENVIRONMENT: 'sandbox',
    MULCH_BILLING_ACCOUNT_ID: D.accountId, MULCH_SANDBOX_CUSTOMER_ACCOUNT_ID: D.accountId,
    MULCH_SANDBOX_CUSTOMER_API_KEY: 'fake-offline-api-key-0000',
    MULCH_SANDBOX_CUSTOMER_WEBHOOK_SECRET: 'ws_fakeOfflineSigningSecret0000',
    LIVE_PAYMENT_ACTIVATION_APPROVED: 'false', TAX_INCLUSIVE_SANDBOX_VERIFIED: 'false',
    ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'false', BUYER_FEES_DISABLED_VERIFIED: 'false' };
  const owner = { ...USER, email: 'main@mulchcheckout.com' };
  const store = { id: D.storeId, owner_id: owner.id, shop_domain: 'mulch-integration-test.myshopify.com', plan: 'premium',
    paid_until: new Date(Date.now() + 86400000), verification_expires_at: new Date(Date.now() + 86400000) };
  const original = { version: 1, approval: A.approval, outcome: 'uncertain', originalWriteStartedAt: '2026-12-01T21:00:00.000Z' };
  const attempt = { id: D.attemptId, store_id: D.storeId, owner_id: owner.id, account_id: D.accountId,
    payment_id: D.paymentId, payment_verified_at: new Date(), state: 'order_uncertain', order_id: null,
    order_write_started_at: new Date('2026-12-01T21:00:00.000Z'), order_data: { test: true, operatorRecovery: original } };
  let connections = 0, storeAvailable = true;
  const pool = { query: async (sql, values) => {
    if (sql.includes('FROM mulch_app_stores s')) {
      assert.equal(values[0], owner.id);
      return { rows: storeAvailable && values[2] === D.storeId ? [store] : [] };
    }
    if (sql.startsWith('SELECT id,email FROM mulch_users')) {
      assert.equal(values[0], owner.id); return { rows: [owner] };
    }
    if (sql.includes('pg_try_advisory_lock')) {
      assert.equal(values[0], `mulch-sandbox-checkout:${D.attemptId}`); return { rows: [{ acquired: true }] };
    }
    if (sql.includes('pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
    if (sql.startsWith('SELECT * FROM mulch_sandbox_customer_checkouts')) {
      assert.equal(values[0], D.attemptId); assert.equal(values[1], D.storeId); return { rows: [attempt] };
    }
    assert.fail(`No mutation, payment checkout or provider lookup expected: ${sql}`);
  }, connect: async () => { connections++; return { query: pool.query, release() {} }; } };
  const shopify = { withSandboxOrderAccess: async () => assert.fail('No Shopify provider work for ineligible or consumed diagnostic approval') };
  await withServer(async request => {
    // Old uncertain recovery is ineligible for diagnoseOnce, but recoverOnce
    // would return its existing marker. This distinguishes the route dispatch.
    const ineligible = await request(endpoint, { method: 'POST', body: {}, origin: sandboxOrigin });
    assert.equal(ineligible.status, 409);
    original.outcome = 'known_rejection';
    attempt.order_data.operatorDiagnosticRecovery = { version: 1, approval: D.approval,
      startedAt: '2026-12-01T22:41:00.000Z', outcome: 'started' };
    const before = JSON.stringify(attempt.order_data);
    for (const options of [{ body: {} }, { headers: { 'Content-Type': 'application/json' } }]) {
      const result = await request(endpoint, { method: 'POST', origin: sandboxOrigin, ...options });
      assert.equal(result.status, 200);
      assert.deepEqual(result.data.diagnosticRecovery, { available: false, used: true, outcome: 'started' });
      assert.equal(result.data.recovery.outcome, 'known_rejection'); assert.equal(result.data.order, undefined);
    }
    const beforeInvalidBodies = connections;
    for (const body of [{ approval: D.approval }, { paymentId: D.paymentId }, { order: {} }, { retry: true }, [], null]) {
      const result = await request(endpoint, { method: 'POST', body, origin: sandboxOrigin });
      assert.equal(result.status, 400);
    }
    assert.equal(connections, beforeInvalidBodies, 'Reject body fields before entering the diagnostic service lock');
    assert.equal((await request(endpoint, { method: 'POST', origin: sandboxOrigin })).status, 415);
    assert.equal((await request(endpoint, { origin: sandboxOrigin })).status, 404);
    assert.equal((await request(`${endpoint}/extra`, { method: 'POST', body: {}, origin: sandboxOrigin })).status, 404);
    const foreign = endpoint.replace(D.storeId, 'fce2454b-8ea6-46a1-aaf1-8ed6895d62be');
    assert.equal((await request(foreign, { method: 'POST', body: {}, origin: sandboxOrigin })).status, 404);
    storeAvailable = false;
    assert.equal((await request(endpoint, { method: 'POST', body: {}, origin: sandboxOrigin })).status, 404);
    assert.equal(JSON.stringify(attempt.order_data), before, 'API repeats and invalid requests leave both markers untouched');
  }, { pool, env, auth: fakeAuth(owner), shopify });
});
test('paid store list is empty without store facts, not seeded or synthetic', async () => withServer(async request => {
  const result = await request('/api/stores'); assert.equal(result.status, 200); assert.deepEqual(result.data, { stores: [] });
}));
test('foreign or nonexistent store is 404 even if global access exists', async () => withServer(async request => {
  assert.equal((await request(`/api/stores/${USER.id}/bootstrap`)).status, 404);
  assert.equal((await request('/api/stores/not-a-uuid/fees')).status, 404);
}));
test('database secrets and SQL errors never reach response bodies', async () => withServer(async request => {
  const result = await request('/api/stores'); assert.equal(result.status, 503);
  assert.equal(JSON.stringify(result.data).includes('postgres://'), false);
  assert.equal(JSON.stringify(result.data).includes('SELECT'), false);
}, { pool: { ...forbiddenPool, query: async () => { throw new Error('SELECT password postgres://secret'); } } }));
test('AppError is preserved and duplicate-store SQL error is sanitized conflict', async () => {
  for (const [error, code, status] of [[new AppError('premium_required', 'Premium required', 403), 'premium_required', 403], [Object.assign(new Error('private SQL'), { code: '23505' }), 'conflict', 409]]) {
    await withServer(async request => { const result = await request('/api/stores'); assert.equal(result.status, status); assert.equal(result.data.error, code); }, { pool: { ...forbiddenPool, query: async () => { throw error; } } });
  }
});
test('standalone static files and SPA routes have CSP and frame denial; missing API/assets do not become HTML', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'mulch-static-test-'));
  try {
    await mkdir(path.join(root, 'assets')); await writeFile(path.join(root, 'index.html'), '<!doctype html><title>Mulch test shell</title>'); await writeFile(path.join(root, 'assets', 'test.js'), 'export const test = true;');
    await withServer(async request => {
      for (const route of ['/', '/settings/general', '/verify-email?token=not-consumed']) {
        const result = await request(route, { authenticated: false }); assert.equal(result.status, 200);
        assert.equal(result.headers.get('x-frame-options'), 'DENY'); assert.match(result.headers.get('content-security-policy'), /frame-ancestors 'none'/);
        assert.match(result.headers.get('content-security-policy'), /script-src 'self'/);
      }
      assert.equal((await request('/assets/test.js')).status, 200);
      assert.equal((await request('/assets/missing.js')).status, 404);
      assert.equal((await request('/.env')).status, 404);
      assert.equal((await request('/api/not-a-route')).status, 404);
    }, { env: { CLIENT_DIST: root } });
  } finally { await rm(root, { recursive: true, force: true }); }
});
test('missing client build fails honestly without starting a service or returning example dashboard', async () => withServer(async request => {
  const result = await request('/', { authenticated: false }); assert.equal(result.status, 503); assert.equal(result.data.error, 'client_not_built');
}, { env: { CLIENT_DIST: '/tmp/mulch-nonexistent-test-build' } }));
