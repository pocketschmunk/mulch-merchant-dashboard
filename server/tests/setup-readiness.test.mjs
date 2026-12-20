import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { capabilities, setupChecks } from '../src/readiness.js';
import { USER, withServer, fakeAuth } from './api-fixtures.mjs';

const store = Object.freeze({ plan: 'premium', country: 'US', readiness: { shopify: 'verified', consent: true, payments: 'verified', storeReview: 'verified' } });
const fees = Object.freeze({ reviewRequired: false, unresolvedAttemptId: null });
const saved = Object.freeze({ environment: 'production', configured: true, ready: true, accountCreated: true,
  state: 'verified', verificationApproved: true, registeredCountry: 'CA', checkedAt: new Date().toISOString(),
  requiredActions: [], readyForPayments: false });
const indexed = checks => Object.fromEntries(checks.map(check => [check.id, check]));
const liveCapabilities = ['checkoutActivation', 'livePayments', 'storeReview', 'pixelDelivery', 'customerCheckout',
  'customerPortalRuntime', 'renewalRuntime', 'experimentRuntime', 'refunds', 'customDomainSsl'];
function assertBlockedGates(checks) {
  const byId = indexed(checks);
  for (const id of ['payments', 'review', 'runtime']) assert.equal(byId[id].status, 'blocked', id);
  assert.deepEqual(checks.map(check => check.id), ['plan', 'shopify', 'country', 'consent', 'whop-onboarding',
    'whop-account', 'whop-verification', 'payments', 'review', 'ledger', 'runtime']);
  assert.equal(new Set(checks.map(check => check.id)).size, checks.length);
  for (const check of checks) assert.ok(['missing', 'configured', 'verified', 'blocked'].includes(check.status), check.id);
  const available = capabilities(store.plan, store);
  for (const key of liveCapabilities) assert.equal(available[key].available, false, key);
}

test('implemented checkout, review and order paths are distinguished from first-merchant live acceptance', () => {
  const checks = setupChecks(store, fees, saved);
  const byId = indexed(checks);
  const available = capabilities(store.plan, store);
  assert.match(byId.payments.detail, /payment and shared fee-service source are implemented/);
  assert.match(byId.payments.detail, /disabled pending first-merchant production acceptance/);
  assert.match(byId.runtime.detail, /Shopper checkout and paid Shopify order write-back are implemented/);
  assert.match(byId.runtime.detail, /fulfillment remains in Shopify/);
  assert.match(byId.review.detail, /exact-store review workflow is implemented/);
  assert.match(byId.review.detail, /Use Payments to inspect the current catalog, product, tax and shipping review/);
  assert.match(byId.shopify.detail, /implemented paid-order write-back requires its separate verified grant/);
  for (const key of ['checkoutActivation', 'livePayments', 'customerCheckout']) {
    assert.match(available[key].reason, /implemented/);
    assert.match(available[key].reason, /first-merchant production acceptance/);
  }
  assert.match(available.storeReview.reason, /Use Payments to inspect the current/);
  for (const shopify of ['verified', 'unverified', undefined]) {
    const reason = capabilities(store.plan, { ...store, readiness: { ...store.readiness, shopify } }).shopifyConnection.reason;
    assert.match(reason, /Paid Shopify order write-back is implemented/);
    assert.doesNotMatch(reason, /not implemented|not configured/);
  }
  const explanations = [...checks.map(check => check.detail), ...Object.values(available).map(value => value.reason || '')].join('\n');
  assert.doesNotMatch(explanations, /not implemented|not been implemented|runtime is not configured|adapter is not configured/);
  assertBlockedGates(checks);
});

test('store readiness flags and plan selection never substitute for trusted live activation evidence', () => {
  for (const plan of ['standard', 'premium']) {
    for (const flags of [
      {},
      { shopify: 'verified', consent: true, payments: 'verified', storeReview: 'verified', runtime: 'verified' },
      { shopify: 'verified', consent: true, livePayments: true, customerCheckout: true, refunds: true, renewalRuntime: true }
    ]) {
      const current = { ...store, plan, readiness: flags };
      const available = capabilities(plan, current);
      for (const key of liveCapabilities) assert.equal(available[key].available, false, `${plan}: ${key}`);
      const byId = indexed(setupChecks(current, fees, saved));
      for (const id of ['payments', 'review', 'runtime']) assert.equal(byId[id].status, 'blocked', id);
    }
  }
});

test('only the validated exact approved review state exposes review readiness, never payment readiness', () => {
  for (const plan of ['standard', 'premium']) {
    for (const review of ['approved', 'verified', 'unknown', 'APPROVED', 'approved ', '', true, { approved: true }, null, undefined]) {
      const current = { ...store, plan, readiness: { ...store.readiness, storeReview: review } };
      const approved = review === 'approved';
      const available = capabilities(plan, current);
      const byId = indexed(setupChecks(current, fees, saved));
      assert.equal(available.storeReview.available, approved);
      assert.equal(byId.review.status, approved ? 'verified' : 'blocked');
      for (const key of liveCapabilities.filter(key => key !== 'storeReview')) {
        assert.equal(available[key].available, false, `${plan}: ${key}`);
      }
      for (const id of ['payments', 'runtime']) assert.equal(byId[id].status, 'blocked', id);
      if (approved) {
        assert.match(byId.review.detail, /current saved exact-store product, tax, catalog and shipping review is approved/);
        assert.match(available.storeReview.reason, /Use Payments to inspect the current review/);
        assert.match(byId.review.detail, /Live customer payments remain disabled/);
        assert.doesNotMatch(byId.review.detail, /native.*acceptance.*verified|payments.*enabled/);
      } else {
        assert.match(byId.review.detail, /exact-store review workflow is implemented/);
        assert.match(byId.review.detail, /saved readiness or operator flags cannot approve/);
      }
    }
  }
});

test('only the exact owner-admin access source uses the explicit paid-plan exception wording', () => {
  for (const plan of ['standard', 'premium']) {
    const admin = indexed(setupChecks({ ...store, plan, accessSource: 'owner-admin' }, fees, saved)).plan;
    assert.equal(admin.status, 'verified');
    assert.match(admin.detail, /Owner-admin access is authorized for this store and checked on every request/);
    assert.match(admin.detail, /explicit exception does not attest to a paid membership/);
    assert.doesNotMatch(admin.detail, /active paid .* membership is bound/);
    for (const accessSource of [undefined, null, '', 'owner-admin ', 'OWNER-ADMIN', 'administrator', 'paid-entitlement']) {
      const paid = indexed(setupChecks({ ...store, plan, accessSource }, fees, saved)).plan;
      assert.equal(paid.status, 'verified');
      assert.equal(paid.detail, `An active paid ${plan === 'premium' ? 'Premium' : 'Standard'} membership is bound to this store; its proof is checked on every request.`);
    }
  }
});

test('two-argument setup checks remain safe with disabled onboarding and distinguish declaration from verification', () => {
  for (const status of [undefined, null, {}]) {
    const checks = setupChecks(store, fees, status);
    const byId = indexed(checks);
    assert.equal(byId.country.status, 'configured');
    assert.match(byId.country.detail, /declaration is saved, not verified/);
    assert.doesNotMatch(byId.country.detail, /not been implemented/);
    for (const id of ['whop-onboarding', 'whop-account', 'whop-verification']) assert.equal(byId[id].status, 'blocked');
    assertBlockedGates(checks);
  }
  assert.deepEqual(setupChecks(store, fees), setupChecks(store, fees, null));
  for (const country of [undefined, null, '', 'us', 'SYNTHETIC_PRIVATE_COUNTRY']) {
    const byId = indexed(setupChecks({ ...store, country }, fees));
    assert.equal(byId.country.status, 'missing');
    assert.match(byId.country.detail, /Save a merchant country declaration/);
  }
});

test('Whop infrastructure, permanent account and fresh verification have separate actionable checks', () => {
  const cases = [
    [{ configured: false, ready: false, accountCreated: false, state: 'unconfigured', verificationApproved: false }, 'blocked', 'blocked', 'blocked', /enable and configure production/],
    [{ ready: false, accountCreated: false, state: 'unconfigured', verificationApproved: false }, 'blocked', 'blocked', 'blocked', /database migrations and schema readiness/],
    [{ accountCreated: false, state: 'unconnected', verificationApproved: false }, 'configured', 'missing', 'blocked', /Use Connect in Payments/],
    [{ accountCreated: false, state: 'provisioning', verificationApproved: false }, 'configured', 'configured', 'blocked', /resume that same request/],
    [{ state: 'verification_pending', verificationApproved: false }, 'configured', 'configured', 'missing', /identity, business and bank onboarding/],
    [{ state: 'stale', verificationApproved: false }, 'configured', 'configured', 'blocked', /Explicitly refresh verification/],
    [{ state: 'blocked' }, 'configured', 'blocked', 'blocked', /Do not replace, disconnect or reassign/],
    [{ state: 'unknown' }, 'configured', 'blocked', 'blocked', /unavailable or inconsistent/]
  ];
  for (const [patch, infrastructure, account, verification, nextAction] of cases) {
    const checks = setupChecks(store, fees, { ...saved, ...patch });
    const byId = indexed(checks);
    assert.equal(byId['whop-onboarding'].status, infrastructure);
    assert.equal(byId['whop-account'].status, account);
    assert.equal(byId['whop-verification'].status, verification);
    assert.equal(byId.country.status, 'configured');
    assert.match(checks.map(check => check.detail).join('\n'), nextAction);
    assertBlockedGates(checks);
  }
});

test('only exact production saved approval verifies identity and registered country, never payment readiness', () => {
  const checks = setupChecks(store, fees, saved);
  const byId = indexed(checks);
  assert.equal(byId['whop-onboarding'].status, 'configured');
  assert.equal(byId['whop-account'].status, 'configured');
  assert.equal(byId['whop-verification'].status, 'verified');
  assert.equal(byId.country.status, 'verified');
  assert.match(byId.country.detail, /registered country/);
  // Registered country is evidence, not an equality guess from the store declaration.
  assert.notEqual(saved.registeredCountry, store.country);
  assertBlockedGates(checks);
  for (const patch of [
    { environment: 'sandbox' }, { environment: undefined },
    { configured: false }, { configured: 'true' }, { configured: undefined },
    { ready: false }, { ready: 'true' }, { ready: undefined },
    { accountCreated: false }, { accountCreated: 'true' }, { accountCreated: undefined },
    { state: 'stale' }, { state: 'blocked' }, { state: 'unconfigured' }, { state: 'verification_pending' },
    { state: 'unknown' }, { state: 'VERIFIED' }, { state: undefined },
    { verificationApproved: false }, { verificationApproved: 'true' }, { verificationApproved: undefined },
    { readyForPayments: true }, { readyForPayments: 'false' }, { readyForPayments: undefined }
  ]) {
    const result = setupChecks(store, fees, { ...saved, ...patch });
    const checksById = indexed(result);
    assert.notEqual(checksById['whop-verification'].status, 'verified', JSON.stringify(patch));
    assert.notEqual(checksById.country.status, 'verified', JSON.stringify(patch));
    assertBlockedGates(result);
  }
  for (const registeredCountry of [undefined, null, '', 'ca', 'SYNTHETIC_PRIVATE_COUNTRY']) {
    assert.notEqual(indexed(setupChecks(store, fees, { ...saved, registeredCountry })).country.status, 'verified');
  }
});

test('check details never echo provider messages, actions, timestamps, country contents or identities', () => {
  const privateText = 'SYNTHETIC_PRIVATE biz_NOT_ALLOWED person@example.test gid://shopify/Shop/999';
  for (const state of ['verified', 'verification_pending', 'stale', 'blocked', privateText]) {
    const status = { ...saved, state, message: privateText, requiredActions: [privateText], checkedAt: privateText,
      accountId: privateText, email: privateText, registeredCountry: privateText };
    const result = setupChecks({ ...store, country: privateText }, { ...fees, unresolvedAttemptId: privateText }, status);
    assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_PRIVATE|biz_NOT_ALLOWED|person@example\.test|gid:\/\/shopify\/Shop\/999/);
    assertBlockedGates(result);
  }
  for (const feeState of [{ reviewRequired: true }, { unresolvedAttemptId: 'SYNTHETIC_ATTEMPT' }]) {
    assert.equal(indexed(setupChecks(store, { ...fees, ...feeState }, saved)).ledger.status, 'blocked');
  }
});

function fixture(status = saved) {
  const storeId = randomUUID();
  const row = { id: storeId, owner_id: USER.id, name: 'Synthetic store', shop_domain: 'setup-fixture.myshopify.com',
    country: 'US', plan: 'premium', consent: true,
    verification_expires_at: new Date(Date.now() + 3600000), paid_until: new Date(Date.now() + 3600000) };
  const calls = { status: 0, shopifyStatus: 0, access: 0, forbidden: [], queries: [] };
  const forbidden = name => async () => { calls.forbidden.push(name); throw new Error(`Forbidden fixture side effect: ${name}`); };
  const pool = {
    async query(sql, values) {
      calls.queries.push(sql);
      assert.match(sql, /^\s*SELECT\b/);
      if (/SELECT s\.\*/.test(sql)) {
        assert.match(sql, /s\.owner_id=\$1/);
        assert.match(sql, /e\.verification_expires_at>clock_timestamp\(\)/);
        assert.match(sql, /e\.paid_until>clock_timestamp\(\)/);
        return { rows: values[0] === row.owner_id && values[2] === row.id ? [row] : [] };
      }
      if (sql === 'SELECT id FROM mulch_fee_stores WHERE id=$1') return { rows: [] };
      if (sql === 'SELECT * FROM mulch_app_resources WHERE id=$1 AND store_id=$2 AND kind=$3') {
        assert.equal(values[1], row.id);
        return { rows: [{ id: values[0], kind: values[2], status: 'draft' }] };
      }
      throw new Error('Unexpected fixture query');
    },
    connect: forbidden('database transaction')
  };
  const merchantOnboarding = { async status(current) { assert.equal(current, row); calls.status++; return status; },
    connection: forbidden('merchant connection'), callback: forbidden('merchant callback'), refresh: forbidden('merchant refresh') };
  const shopify = { async status(current) { assert.equal(current, row); calls.shopifyStatus++; return { connected: true }; },
    begin: forbidden('Shopify begin'), sync: forbidden('Shopify sync'), callback: forbidden('Shopify callback'),
    withVerifiedOwnership: forbidden('native Shopify ownership'), products: forbidden('Shopify products'), orders: forbidden('Shopify orders') };
  const entitlements = { async access() { calls.access++; return { hasAccess: true }; }, refresh: forbidden('entitlement refresh') };
  return { storeId, row, calls, pool, merchantOnboarding, shopify, entitlements };
}

test('setup-check denies unauthenticated and unpaid callers before any status or store read', async () => {
  const f = fixture();
  await withServer(async request => {
    const response = await request(`/api/stores/${f.storeId}/setup-check`, { authenticated: false });
    assert.equal(response.status, 401);
    assert.equal(response.data.error, 'unauthenticated');
  }, f);
  assert.equal(f.calls.access, 0);
  assert.equal(f.calls.status, 0);
  assert.equal(f.calls.shopifyStatus, 0);
  assert.deepEqual(f.calls.queries, []);
  const unpaid = fixture();
  await withServer(async request => {
    const response = await request(`/api/stores/${unpaid.storeId}/setup-check`);
    assert.equal(response.status, 402);
    assert.equal(response.data.error, 'subscription_required');
  }, { ...unpaid, entitlements: { ...unpaid.entitlements, access: async () => ({ hasAccess: false }) } });
  assert.equal(unpaid.calls.status, 0);
  assert.equal(unpaid.calls.shopifyStatus, 0);
  assert.deepEqual(unpaid.calls.queries, []);
  assert.deepEqual([...f.calls.forbidden, ...unpaid.calls.forbidden], []);
});

test('setup-check retains current paid-owned store boundary and GET-only behavior before status access', async () => {
  const f = fixture();
  await withServer(async request => {
    assert.equal((await request(`/api/stores/${randomUUID()}/setup-check`)).status, 404);
    assert.equal((await request(`/api/stores/${f.storeId}/setup-check`, { method: 'POST', body: {}, csrf: null })).status, 403);
    assert.equal((await request(`/api/stores/${f.storeId}/setup-check`, { method: 'POST', body: {} })).status, 404);
    f.row.verification_expires_at = new Date(Date.now() - 1000);
    assert.equal((await request(`/api/stores/${f.storeId}/setup-check`)).status, 404);
    f.row.verification_expires_at = new Date(Date.now() + 3600000);
    f.row.paid_until = new Date(Date.now() - 1000);
    assert.equal((await request(`/api/stores/${f.storeId}/setup-check`)).status, 404);
  }, f);
  const foreign = fixture();
  await withServer(async request => {
    assert.equal((await request(`/api/stores/${foreign.storeId}/setup-check`)).status, 404);
  }, { ...foreign, auth: fakeAuth({ ...USER, id: randomUUID() }) });
  for (const item of [f, foreign]) {
    assert.equal(item.calls.status, 0);
    assert.equal(item.calls.shopifyStatus, 0);
    assert.deepEqual(item.calls.forbidden, []);
  }
});

test('owned setup-check reads only saved statuses and never connects, refreshes, calls native providers or activates live gates', async () => {
  const f = fixture({ ...saved, message: 'SYNTHETIC_PRIVATE_PROVIDER', requiredActions: ['SYNTHETIC_PRIVATE_ACTION'] });
  await withServer(async request => {
    for (let read = 0; read < 2; read++) {
      const response = await request(`/api/stores/${f.storeId}/setup-check`, { csrf: null, origin: null });
      assert.equal(response.status, 200);
      assert.deepEqual(response.data.checks, setupChecks(store, fees, saved));
      assert.equal(indexed(response.data.checks).country.status, 'verified');
      assertBlockedGates(response.data.checks);
      assert.doesNotMatch(JSON.stringify(response.data), /SYNTHETIC_PRIVATE/);
      assert.match(response.headers.get('cache-control'), /no-store/);
    }
    const billing = await request(`/api/stores/${f.storeId}/billing`);
    assert.deepEqual(billing.data.features, { oneTimeCheckoutConfiguration: true, analytics: true,
      shippingConfiguration: true, customerSubscriptions: true, customerPortal: true,
      recurringAnalytics: true, liveOperationsVerified: false });
    const activation = await request(`/api/stores/${f.storeId}/resources/checkout-design/${randomUUID()}/activate`, { method: 'POST', body: {} });
    assert.equal(activation.status, 409);
    assert.equal(activation.data.error, 'operation_not_ready');
  }, f);
  assert.equal(f.calls.status, 2);
  assert.equal(f.calls.shopifyStatus, 2);
  assert.deepEqual(f.calls.forbidden, []);
});

test('setup-check defaults to real disabled DB-only controller without requiring onboarding schema or provider configuration', async () => {
  const f = fixture();
  const { merchantOnboarding, ...options } = f;
  await withServer(async request => {
    const response = await request(`/api/stores/${f.storeId}/setup-check`);
    assert.equal(response.status, 200);
    const byId = indexed(response.data.checks);
    assert.equal(byId.country.status, 'configured');
    for (const id of ['whop-onboarding', 'whop-account', 'whop-verification']) assert.equal(byId[id].status, 'blocked');
    assertBlockedGates(response.data.checks);
  }, options);
  assert.equal(f.calls.status, 0);
  assert.equal(f.calls.shopifyStatus, 1);
  assert.equal(f.calls.queries.filter(sql => /SELECT s\.\*/.test(sql)).length, 2);
  assert.deepEqual(f.calls.forbidden, []);
});

test('runtime readiness names implemented source honestly without manufacturing native acceptance',()=>{
  const result=capabilities('premium',store);
  for(const feature of ['pixelDelivery','customerPortalRuntime','renewalRuntime','experimentRuntime','refunds','customDomainSsl']) {
    assert.equal(result[feature].sourceImplemented,true,feature);
    assert.equal(result[feature].nativeVerified,false,feature);
    assert.equal(result[feature].available,false,feature);
    assert.match(result[feature].reason,/implemented/);
  }
});
