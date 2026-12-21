import test from 'node:test';
import assert from 'node:assert/strict';
import { ownerAdministratorAccess, OWNER_ADMIN_USER_ID, OWNER_ADMIN_EMAIL } from '../src/owner-admin.js';
import { createEntitlements } from '../src/entitlements.js';

const owner = { id: OWNER_ADMIN_USER_ID, email: OWNER_ADMIN_EMAIL };
const storeId = '00000000-0000-4000-8000-000000000001';
const entitlementId = '00000000-0000-4000-8000-000000000002';
test('owner admin is exact durable identity, never an email-only/client role grant', async () => {
  const pool = { query() { throw new Error('must not query'); } };
  for (const user of [null, {}, { ...owner, id: storeId }, { ...owner, email: 'other-owner-fixture@example.invalid' },
    { id: storeId, email: OWNER_ADMIN_EMAIL, role: 'admin' }]) {
    assert.equal(await ownerAdministratorAccess(pool, user), null);
  }
});
test('missing durable verified owner/store binding does not grant access', async () => {
  assert.equal(await ownerAdministratorAccess({ query: async () => ({ rows: [] }) }, owner), null);
});
test('owner grant uses read-only durable proof and never extends paid evidence or calls Whop', async () => {
  let queries = 0;
  const pool = { query: async sql => {
    queries++;
    assert.match(sql, /^SELECT /);
    assert.match(sql, /email_verified_at IS NOT NULL/);
    assert.match(sql, /s\.owner_id=e\.user_id/);
    assert.doesNotMatch(sql, /\b(?:UPDATE|INSERT|DELETE)\b/);
    return { rows: [{ id: entitlementId, store_id: storeId }] };
  }, connect() { throw new Error('must not write billing'); } };
  const billing = createEntitlements({ pool, env: {}, transport() { throw new Error('must not fetch'); } });
  for (const method of ['access', 'refresh']) {
    const result = await billing[method](owner);
    assert.equal(result.hasAccess, true);
    assert.equal(result.accessSource, 'owner-admin');
    assert.equal(result.verification.configured, true);
    assert.match(result.verification.message, /administrator.*not required/);
    assert.deepEqual(result.entitlements, [{ id: entitlementId, storeId, plan: 'premium', status: 'active', source: 'owner-admin' }]);
    assert.deepEqual(result.plans.map(item => item.amountMinor), [15000, 25000]);
    assert.equal(Object.hasOwn(result, 'paidUntil'), false);
  }
  assert.equal(queries, 2, 'every access rechecks the durable binding');
});
