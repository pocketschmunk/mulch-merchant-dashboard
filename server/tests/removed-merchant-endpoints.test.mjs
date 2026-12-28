import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { USER, withServer, fakeAuth, fakeEntitlements } from './api-fixtures.mjs';
import { createProductRuntimes, isProductRuntimePublicPath } from '../src/product-runtimes.js';
import { capabilities, setupChecks } from '../src/readiness.js';
import { RUNTIME_SCHEMAS } from '../../tools/migrate-product-runtimes.mjs';

// Historical URLs are retained only as negative regression inputs.
const removedPublic = ['/api/merchant-mcp', '/api/merchant-mcp/', '/api/merchant-mcp/tools'];
const removedPrivate = storeId => ['', '/', '/ask', '/tools', '/tokens', `/tokens/${randomUUID()}`]
  .map(suffix => `/api/stores/${storeId}/ai-mcp${suffix}`);
const notFound = { error: 'not_found', message: 'API route not found.' };
const controllerKeys = ['portalWhopAuth', 'customerWhopAuth', 'subscriptions', 'portal', 'upsells',
  'engagement', 'tracking', 'refunds', 'domains'];

function fixture(plan = 'premium') {
  const row = { id: randomUUID(), owner_id: USER.id, shop_domain: 'removed-routes.myshopify.com', plan,
    paid_until: new Date(Date.now() + 3600000), verification_expires_at: new Date(Date.now() + 3600000) };
  const queries = [];
  const pool = {
    async query(sql, values) {
      queries.push(sql);
      assert.match(sql, /^SELECT s\.\*/);
      assert.match(sql, /s\.owner_id=\$1/);
      assert.match(sql, /e\.paid_until>clock_timestamp\(\)/);
      assert.match(sql, /e\.verification_expires_at>clock_timestamp\(\)/);
      return { rows: values[0] === row.owner_id && values[2] === row.id ? [row] : [] };
    },
    async connect() { assert.fail('Removed routes must not open a transaction.'); }
  };
  const runtimeAdapters = Object.fromEntries(controllerKeys.map(key => [key, {
    configured: false,
    async handle() { assert.fail('Removed namespaces must not dispatch to a feature controller.'); },
    startWorker() {}, async stopWorker() {}
  }]));
  return { row, pool, queries, runtimeAdapters };
}

function assertNotFound(response) {
  assert.equal(response.status, 404);
  assert.deepEqual(response.data, notFound);
  assert.match(response.headers.get('cache-control'), /no-store/);
  assert.equal(response.headers.get('access-control-allow-origin'), null);
}

test('removed namespaces are neither public matchers nor private controller dispatch targets', async () => {
  const f = fixture();
  const runtime = createProductRuntimes({ pool: f.pool, env: {}, models: {}, shopperCheckout: {}, adapters: f.runtimeAdapters });
  for (const pathname of [...removedPublic, ...removedPrivate(f.row.id)]) {
    assert.equal(isProductRuntimePublicPath(pathname), false);
    const url = new URL(pathname, 'https://merchant.example.test');
    assert.equal(await runtime.handle({ method: 'GET' }, {}, url), false);
    assert.equal(await runtime.handle({ method: 'POST' }, {}, url, { session: { user: USER }, row: f.row }), false);
  }
  assert.deepEqual(f.queries, []);
});

for (const plan of ['standard', 'premium']) {
  test(`${plan}: removed private routes return generic not found to an authenticated paid owner`, async () => {
    const f = fixture(plan);
    await withServer(async request => {
      for (const pathname of removedPrivate(f.row.id)) {
        for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
          assertNotFound(await request(pathname, { method, ...(method === 'GET' ? {} : { body: {} }) }));
        }
      }
      const billing = await request(`/api/stores/${f.row.id}/billing`);
      assert.equal(billing.status, 200);
      assert.equal(billing.data.plan, plan);
      assert.deepEqual(billing.data.features, {
        oneTimeCheckoutConfiguration: true, analytics: true, shippingConfiguration: true,
        customerSubscriptions: plan === 'premium', customerPortal: plan === 'premium',
        recurringAnalytics: plan === 'premium', liveOperationsVerified: false
      });
    }, f);
    assert.ok(f.queries.length > 0);
  });
}

test('removed public namespace follows ordinary session, CSRF and paid access gates, not bearer dispatch', async () => {
  const f = fixture();
  await withServer(async request => {
    for (const pathname of removedPublic) {
      for (const method of ['GET', 'POST', 'DELETE']) {
        const options = { method, ...(method === 'GET' ? {} : { body: {} }),
          headers: { Authorization: 'Bearer obsolete-fixture-token' } };
        assertNotFound(await request(pathname, options));
        const unauthenticated = await request(pathname, { ...options, authenticated: false });
        assert.equal(unauthenticated.status, 401);
        assert.equal(unauthenticated.data.error, 'unauthenticated');
        if (method !== 'GET') {
          const invalidCsrf = await request(pathname, { ...options, csrf: null });
          assert.equal(invalidCsrf.status, 403);
          assert.equal(invalidCsrf.data.error, 'csrf_invalid');
        }
      }
    }
  }, f);
  assert.deepEqual(f.queries, []);
  await withServer(async request => {
    for (const pathname of removedPublic) {
      const response = await request(pathname);
      assert.equal(response.status, 402);
      assert.equal(response.data.error, 'subscription_required');
    }
  }, { ...f, entitlements: fakeEntitlements(false) });
  assert.deepEqual(f.queries, []);
});

test('removed private namespace does not bypass session, CSRF, store ownership or entitlement expiry', async () => {
  const f = fixture();
  const pathname = removedPrivate(f.row.id)[0];
  await withServer(async request => {
    assert.equal((await request(pathname, { authenticated: false })).status, 401);
    for (const options of [{ csrf: null }, { csrf: 'wrong' }, { origin: null }, { origin: 'https://foreign.example.test' }]) {
      const response = await request(pathname, { method: 'POST', body: {}, ...options });
      assert.equal(response.status, 403);
      assert.equal(response.data.error, 'csrf_invalid');
    }
    assert.deepEqual(f.queries, []);
    assert.equal((await request(removedPrivate(randomUUID())[0])).status, 404);
    f.row.verification_expires_at = new Date(Date.now() - 1000);
    assert.equal((await request(pathname)).status, 404);
    f.row.verification_expires_at = new Date(Date.now() + 3600000);
    f.row.paid_until = new Date(Date.now() - 1000);
    assert.equal((await request(pathname)).status, 404);
  }, f);
  const foreign = fixture();
  await withServer(async request => {
    assert.equal((await request(removedPrivate(foreign.row.id)[0])).status, 404);
  }, { ...foreign, auth: fakeAuth({ ...USER, id: randomUUID() }) });
  const unpaid = fixture();
  await withServer(async request => {
    assert.equal((await request(removedPrivate(unpaid.row.id)[0])).status, 402);
  }, { ...unpaid, entitlements: fakeEntitlements(false) });
  assert.deepEqual(unpaid.queries, []);
});

test('retained readiness and additive schema registry contain only supported features', () => {
  const store = { plan: 'premium', country: 'US', readiness: {} };
  const available = capabilities(store.plan, store);
  assert.deepEqual(Object.keys(available).sort(), [
    'configuration', 'analytics', 'checkout-design', 'thank-you', 'offer', 'discount', 'buy-link', 'survey',
    'experiment', 'general', 'shipping', 'integration', 'checkoutActivation', 'livePayments', 'shopifyConnection',
    'storeReview', 'pixelDelivery', 'customerCheckout', 'customerPortalRuntime', 'renewalRuntime', 'experimentRuntime',
    'refunds', 'customDomainSsl', 'subscription-rule', 'portal', 'cancel-flow', 'subscribers', 'subscriptions'
  ].sort());
  assert.equal(available.livePayments.available, false);
  const checks = setupChecks(store, { reviewRequired: false, unresolvedAttemptId: null });
  assert.deepEqual(checks.map(check => check.id), ['plan', 'shopify', 'country', 'consent', 'whop-onboarding',
    'whop-account', 'whop-verification', 'payments', 'review', 'ledger', 'runtime']);
  assert.equal(checks.find(check => check.id === 'payments').status, 'blocked');
  assert.deepEqual(RUNTIME_SCHEMAS, [
    '009_customer_subscriptions.sql', '010_customer_portal.sql', '011_customer_upsells.sql',
    '012_customer_engagement.sql', '013_customer_tracking.sql', '014_customer_refunds.sql',
    '015_checkout_domains.sql', '017_customer_whop_auth.sql', '018_customer_subscription_portal_changes.sql',
    '019_customer_portal_whop_auth.sql', '020_customer_portal_updates.sql', '021_subscription_offer_extensions.sql',
    '022_customer_offer_extensions.sql', '023_customer_refund_reconciliation.sql', '024_customer_payment_methods.sql',
    '025_customer_delivery_execution.sql', '026_customer_retention_execution.sql', '027_customer_refund_posting.sql',
    '028_customer_tracking_destinations.sql', '029_customer_domain_provisioning.sql', '030_merchant_payment_authorizations.sql',
    '031_customer_setup_outcomes.sql'
  ]);
});
