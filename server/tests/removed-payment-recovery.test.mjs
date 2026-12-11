import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Models } from '../src/models.js';
import { KINDS, PREMIUM_KINDS, kind } from '../src/validation.js';
import { capabilities } from '../src/readiness.js';
import { USER, withServer, fakeAuth, fakeEntitlements } from './api-fixtures.mjs';

function fixture(plan = 'premium') {
  const row = { id: randomUUID(), owner_id: USER.id, plan, name: 'Test fixture', shop_domain: 'fixture.myshopify.com',
    country: 'US', paid_until: new Date(Date.now() + 3600000), verification_expires_at: new Date(Date.now() + 3600000) };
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
    async connect() { assert.fail('Retired feature must never start a database transaction'); }
  };
  return { row, pool, queries };
}
function paths(storeId, resourceId) {
  const base = `/api/stores/${storeId}`;
  const resource = `${base}/resources/recovery`;
  return [
    [`${base}/recovery`, {}], [resource, {}],
    [resource, { method: 'POST', body: { title: 'Old draft', config: { retryDays: [1], emailReminders: true } } }],
    [`${resource}/${resourceId}`, { method: 'PUT', body: { title: 'Old draft', config: {}, version: 1 } }],
    [`${resource}/${resourceId}`, { method: 'DELETE' }],
    [`${resource}/${resourceId}/activate`, { method: 'POST', body: {} }]
  ];
}

test('Recovery is retired, not advertised as a Premium or future runtime capability', () => {
  assert.equal(KINDS.includes('recovery'), false);
  assert.equal(PREMIUM_KINDS.includes('recovery'), false);
  assert.throws(() => kind('recovery'), error => error.status === 404 && error.code === 'not_found');
  for (const plan of ['standard', 'premium']) {
    const available = capabilities(plan);
    assert.equal(Object.hasOwn(available, 'recoveryRuntime'), false);
    assert.equal(available.renewalRuntime.available, false);
    assert.equal(available.customerPortalRuntime.available, false);
    const billing = new Models({}).billing({ plan });
    assert.equal(Object.hasOwn(billing.features, 'paymentRecovery'), false);
    assert.equal(billing.features.customerSubscriptions, plan === 'premium');
    assert.equal(billing.features.customerPortal, plan === 'premium');
    assert.equal(billing.features.liveOperationsVerified, false);
  }
});

for (const plan of ['standard', 'premium']) {
  test(`${plan}: all retired customer Recovery endpoints return 404 without resource reads or writes`, async () => {
    const f = fixture(plan);
    await withServer(async request => {
      for (const [path, options] of paths(f.row.id, randomUUID())) {
        const response = await request(path, options);
        assert.equal(response.status, 404, `${options.method || 'GET'} ${path}`);
        assert.equal(response.data.error, 'not_found');
      }
    }, f);
    assert.equal(f.queries.length, 6);
  });
  test(`${plan}: bootstrap hides retained legacy Recovery rows without deleting them`, async () => {
    const legacy = { id: randomUUID(), kind: 'recovery', title: 'Legacy draft', config: { retryDays: [1] }, version: 1, status: 'draft' };
    const ordinary = { ...legacy, id: randomUUID(), kind: 'general', title: 'Settings', config: {} };
    const portal = { ...ordinary, id: randomUUID(), kind: 'portal', title: 'Portal' };
    const saved = [legacy, ordinary, portal];
    const before = structuredClone(saved);
    const models = new Models({ async query(sql, values) {
      assert.equal(sql, 'SELECT * FROM mulch_app_resources WHERE store_id=$1 ORDER BY created_at,id');
      assert.deepEqual(values, ['exact-test-store']);
      return { rows: saved };
    } });
    const resources = await models.resourcesForBootstrap({ id: 'exact-test-store', plan });
    assert.equal(Object.hasOwn(resources, 'recovery'), false);
    assert.equal(resources.general[0].id, ordinary.id);
    assert.equal(Object.hasOwn(resources, 'portal'), plan === 'premium');
    if (plan === 'premium') assert.equal(resources.portal[0].id, portal.id);
    assert.deepEqual(saved, before);
  });
}

test('retirement preserves authentication, paid access, owner isolation, CSRF and lease checks', async () => {
  const f = fixture();
  const path = `/api/stores/${f.row.id}/resources/recovery`;
  await withServer(async request => {
    assert.equal((await request(path, { authenticated: false })).status, 401);
    assert.equal((await request(path, { method: 'POST', body: {}, csrf: null })).status, 403);
    assert.equal((await request(path, { method: 'POST', body: {}, origin: 'https://wrong.example.test' })).status, 403);
    assert.deepEqual(f.queries, []);
    assert.equal((await request(`/api/stores/${randomUUID()}/recovery`)).status, 404);
    f.row.paid_until = new Date(Date.now() - 1000);
    assert.equal((await request(path)).status, 404);
  }, f);
  const unpaid = fixture();
  await withServer(async request => {
    assert.equal((await request(`/api/stores/${unpaid.row.id}/recovery`)).status, 402);
  }, { ...unpaid, entitlements: fakeEntitlements(false) });
  assert.deepEqual(unpaid.queries, []);
  const foreign = fixture();
  await withServer(async request => {
    assert.equal((await request(`/api/stores/${foreign.row.id}/recovery`)).status, 404);
  }, { ...foreign, auth: fakeAuth({ ...USER, id: randomUUID() }) });
});
