import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { fail } from '../src/security.js';
import { USER, withServer, fakeEntitlements } from './api-fixtures.mjs';

const storeId = randomUUID();
const row = { id: storeId, owner_id: USER.id, shop_domain: 'onboarding-fixture.myshopify.com', country: 'US', plan: 'standard',
  verification_expires_at: new Date(Date.now() + 3600000), paid_until: new Date(Date.now() + 3600000) };
const root = `/api/stores/${storeId}`;
const snapshot = { environment: 'production', configured: true, ready: true, accountCreated: false, state: 'unconnected',
  verificationApproved: false, checkedAt: null, requiredActions: [], readyForPayments: false, message: 'Synthetic fixture only.' };
function fixture() {
  const calls = [];
  const pool = { async query(sql, values) {
    if (/SELECT s\.\*/.test(sql)) return { rows: values[0] === USER.id && values[2] === storeId ? [row] : [] };
    throw Object.assign(new Error('SYNTHETIC_SCHEMA_DETAIL'), { code: '42P01' });
  }, async connect() { throw new Error('Unexpected fixture transaction'); } };
  const merchantOnboarding = {
    configured: true,
    async status(store) { assert.equal(store.id, storeId); calls.push('status'); return snapshot; },
    async connection(session, store, action, country) {
      assert.equal(session.user.id, USER.id); assert.equal(store.id, storeId);
      calls.push({ action, country }); return { ...snapshot, readyForPayments: false };
    },
    async configureTax(session, store, input) {
      assert.equal(session.user.id, USER.id); assert.equal(store.id, storeId);
      calls.push({ tax: input }); return { ...snapshot, accountCreated: true, taxRemittedBy: input.taxRemittedBy, readyForPayments: false };
    },
    async callback(session, store, input) {
      assert.deepEqual(Object.keys(input), ['state']);
      const { state } = input;
      assert.equal(session.user.id, USER.id); assert.equal(store.id, storeId);
      if (!state) fail('merchant_whop_callback_invalid', 'Invalid fixture return.', 409);
      calls.push('callback');
      return { acknowledged: true, redirectUrl: 'https://unsafe-fixture.example.test/not-allowed' };
    },
  };
  return { calls, pool, merchantOnboarding, env: { MULCH_MERCHANT_WHOP_ONBOARDING_ENABLED: 'yes' } };
}

test('onboarding status remains authenticated, paid-owned and read-only', async () => {
  const f = fixture();
  await withServer(async request => {
    assert.equal((await request(`${root}/merchant-onboarding`, { authenticated: false })).status, 401);
    assert.equal((await request(`/api/stores/${randomUUID()}/merchant-onboarding`)).status, 404);
    const response = await request(`${root}/merchant-onboarding`);
    assert.equal(response.status, 200); assert.equal(response.data.readyForPayments, false);
    assert.equal((await request(`${root}/merchant-onboarding?account_id=biz_NOT_ALLOWED`)).status, 400);
  }, f);
  assert.deepEqual(f.calls, ['status']);
  const unpaid = fixture();
  await withServer(async request => {
    assert.equal((await request(`${root}/merchant-onboarding`)).status, 402);
    assert.equal((await request(`${root}/connections/payments`, { method: 'POST', body: { action: 'connect', country: 'US' } })).status, 402);
  }, { ...unpaid, entitlements: fakeEntitlements(false) });
  assert.deepEqual(unpaid.calls, []);
});

test('account mutations require CSRF/origin and accept only declared Connect country, never identities or keys', async () => {
  const f = fixture();
  await withServer(async request => {
    const path = `${root}/connections/payments`;
    const body = { action: 'connect', country: 'US' };
    assert.equal((await request(path, { method: 'POST', body, csrf: null })).status, 403);
    assert.equal((await request(path, { method: 'POST', body, origin: 'https://unsafe-fixture.example.test' })).status, 403);
    for (const invalid of [{ ...body, email: 'untrusted@example.test' }, { ...body, account_id: 'biz_NOT_ALLOWED' },
      { ...body, apiKey: 'SYNTHETIC_NOT_A_KEY' }, { action: 'disconnect' }, { action: 'refresh', country: 'US' }, { ...body, country: 'us' }]) {
      assert.equal((await request(path, { method: 'POST', body: invalid })).status, 400);
    }
    assert.equal((await request(path, { method: 'POST', body })).status, 200);
    assert.equal((await request(path, { method: 'POST', body: { action: 'refresh' } })).status, 200);
    assert.equal((await request(path, { method: 'POST', body: { action: 'payouts' } })).status, 200);
  }, f);
  assert.deepEqual(f.calls, [{ action: 'connect', country: 'US' }, { action: 'refresh', country: undefined }, { action: 'payouts', country: undefined }]);
});

test('return and refresh links only acknowledge current paid ownership and use a fixed same-origin redirect', async () => {
  const f = fixture(); const state = randomBytes(32).toString('base64url'); let refreshes = 0;
  const entitlements = fakeEntitlements();
  const original = entitlements.refresh; entitlements.refresh = async user => { refreshes++; return original(user); };
  await withServer(async (request, server) => {
    assert.equal((await request(`${root}/merchant-onboarding/return?state=${state}`, { authenticated: false })).status, 401);
    assert.equal((await request(`${root}/merchant-onboarding/return?state=${state}&state=${state}`)).status, 400);
    assert.equal((await request(`${root}/merchant-onboarding/return?state=${state}&returnTo=https://unsafe-fixture.example.test`)).status, 400);
    for (const part of ['return', 'refresh']) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}${root}/merchant-onboarding/${part}?state=${state}`,
        { headers: { 'x-test-auth': 'yes' }, redirect: 'manual' });
      assert.equal(response.status, 303); assert.equal(response.headers.get('location'), '/dashboard/settings/payments');
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
      assert.match(response.headers.get('cache-control'), /no-store/);
    }
  }, { ...f, entitlements });
  assert.equal(refreshes, 2); assert.deepEqual(f.calls, ['callback', 'callback']);
  const expired = fixture();
  await withServer(async request => {
    assert.equal((await request(`${root}/merchant-onboarding/return?state=${state}`)).status, 402);
  }, { ...expired, entitlements: { ...fakeEntitlements(true), refresh: fakeEntitlements(false).refresh } });
  assert.deepEqual(expired.calls, []);
});

test('Whop submitted return is only a discarded navigation hint and retains strict query validation', async () => {
  const f = fixture(); const state = randomBytes(32).toString('base64url'); let refreshes = 0;
  const entitlements = fakeEntitlements();
  const original = entitlements.refresh; entitlements.refresh = async user => { refreshes++; return original(user); };
  const accepted = [
    `return?state=${state}`, `refresh?state=${state}`,
    `return?state=${state}&status=submitted`, `return?status=submitted&state=${state}`,
  ];
  const rejected = [
    'return?status=submitted', `return?state=${state}&state=${state}&status=submitted`,
    `return?state=${state}&state=other&status=submitted`,
    `return?state=${state}&status=submitted&status=submitted`,
    `return?state=${state}&status=submitted&status=approved`,
    `return?state=${state}&status=`, `return?state=${state}&status=approved`,
    `return?state=${state}&status=unknown`, `refresh?state=${state}&status=submitted`,
    ...['returnTo=https://unsafe-fixture.example.test', 'account_id=biz_NOT_ALLOWED', 'verified=true', 'other=1']
      .map(extra => `return?state=${state}&status=submitted&${extra}`),
  ];
  await withServer(async (request, server) => {
    for (const query of rejected) assert.equal((await request(`${root}/merchant-onboarding/${query}`)).status, 400, query);
    assert.equal(refreshes, 0); assert.deepEqual(f.calls, []);
    for (const query of accepted) {
      const response = await fetch(`http://127.0.0.1:${server.address().port}${root}/merchant-onboarding/${query}`,
        { headers: { 'x-test-auth': 'yes' }, redirect: 'manual' });
      assert.equal(response.status, 303); assert.equal(response.headers.get('location'), '/dashboard/settings/payments');
      assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
      assert.match(response.headers.get('cache-control'), /no-store/);
    }
  }, { ...f, entitlements });
  assert.equal(refreshes, accepted.length); assert.deepEqual(f.calls, accepted.map(() => 'callback'));
  assert.equal(snapshot.verificationApproved, false); assert.equal(snapshot.readyForPayments, false);
});

test('submitted hint cannot bypass authentication, store ownership, paid access or a rejected bound nonce', async () => {
  const state = randomBytes(32).toString('base64url'); const query = `return?state=${state}&status=submitted`;
  const f = fixture();
  await withServer(async request => {
    assert.equal((await request(`${root}/merchant-onboarding/${query}`, { authenticated: false })).status, 401);
    assert.equal((await request(`/api/stores/${randomUUID()}/merchant-onboarding/${query}`)).status, 404);
  }, f);
  assert.deepEqual(f.calls, []);
  for (const entitlements of [fakeEntitlements(false), { ...fakeEntitlements(true), refresh: fakeEntitlements(false).refresh }]) {
    const unpaid = fixture();
    await withServer(async request => {
      assert.equal((await request(`${root}/merchant-onboarding/${query}`)).status, 402);
    }, { ...unpaid, entitlements });
    assert.deepEqual(unpaid.calls, []);
  }
  const invalid = fixture();
  invalid.merchantOnboarding.callback = async (session, store, input) => {
    assert.deepEqual(input, { state });
    fail('merchant_whop_callback_invalid', 'Invalid fixture return.', 409);
  };
  await withServer(async (request, server) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${root}/merchant-onboarding/${query}`,
      { headers: { 'x-test-auth': 'yes' }, redirect: 'manual' });
    assert.equal(response.status, 409); assert.equal(response.headers.get('location'), null);
    assert.equal((await response.json()).error, 'merchant_whop_callback_invalid');
  }, invalid);
  assert.deepEqual(invalid.calls, []);
});

test('disabled and missing-schema real controllers publish honest unavailable status without provider calls', async () => {
  const f = fixture();
  await withServer(async request => {
    const response = await request(`${root}/merchant-onboarding`);
    assert.equal(response.status, 200); assert.equal(response.data.configured, false); assert.equal(response.data.ready, false);
    assert.equal((await request(`${root}/connections/payments`, { method: 'POST', body: { action: 'connect', country: 'US' } })).status, 400);
  }, { pool: f.pool });
  await withServer(async request => {
    const response = await request(`${root}/merchant-onboarding`);
    assert.equal(response.status, 200); assert.equal(response.data.configured, true); assert.equal(response.data.ready, false);
    const action = await request(`${root}/connections/payments`, { method: 'POST', body: { action: 'connect', country: 'US' } });
    assert.equal(action.status, 503); assert.equal(JSON.stringify(action.data).includes('SYNTHETIC_SCHEMA_DETAIL'), false);
  }, { pool: f.pool, env: { MULCH_MERCHANT_WHOP_ONBOARDING_ENABLED: 'yes',
    MULCH_MERCHANT_WHOP_PARENT_ACCOUNT_ID: 'biz_9mMz04b8KEJcd7', MULCH_MERCHANT_WHOP_API_KEY: 'SYNTHETIC_NOT_A_REAL_ACCOUNT_KEY' } });
});

test('merchant-onboarding tax route enforces auth, paid access, CSRF/origin and strict tax field allowlist', async () => {
  const f = fixture();
  const path = `${root}/merchant-onboarding/tax`;
  await withServer(async request => {
    assert.equal((await request(path, { method: 'POST', body: { taxRemittedBy: 'whop' }, authenticated: false })).status, 401);
    assert.equal((await request(path, { method: 'POST', body: { taxRemittedBy: 'whop' }, csrf: null })).status, 403);
    assert.equal((await request(path, { method: 'POST', body: { taxRemittedBy: 'whop' }, origin: 'https://unsafe-fixture.example.test' })).status, 403);
    assert.equal((await request(`${path}?account_id=biz_NOT_ALLOWED`, { method: 'POST', body: { taxRemittedBy: 'whop' } })).status, 400);
    assert.equal((await request(path, { method: 'POST', body: { taxRemittedBy: 'whop', externalId: 'nope' } })).status, 400);
    assert.equal((await request(path, { method: 'POST', body: {} })).status, 400);
    const ok = await request(path, { method: 'POST', body: { taxRemittedBy: 'whop' } });
    assert.equal(ok.status, 200);
    assert.equal(ok.data.taxRemittedBy, 'whop');
    assert.equal(ok.data.readyForPayments, false);
  }, f);
  assert.deepEqual(f.calls, [{ tax: { taxRemittedBy: 'whop' } }]);
  const unpaid = fixture();
  await withServer(async request => {
    assert.equal((await request(path, { method: 'POST', body: { taxRemittedBy: 'whop' } })).status, 402);
  }, { ...unpaid, entitlements: fakeEntitlements(false) });
  assert.deepEqual(unpaid.calls, []);
});
