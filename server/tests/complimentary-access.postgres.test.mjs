import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { Models } from '../src/models.js';
import { createEntitlements } from '../src/entitlements.js';
import { complimentaryPremiumAccess, COMPLIMENTARY_USER_ID, COMPLIMENTARY_EMAIL } from '../src/complimentary-access.js';
import { ownerAdministratorAccess } from '../src/owner-admin.js';
import { withServer, fakeAuth } from './api-fixtures.mjs';

const connection = process.env.TEST_DATABASE_URL;
const safe = connection && ['localhost', '127.0.0.1'].includes(new URL(connection).hostname)
  && /^mulch_.*_test$/.test(new URL(connection).pathname.slice(1));
if (connection && !safe) throw new Error('Refusing a nonlocal or nontest database.');

test('complimentary Premium is a verified, durable, one-store grant without payment or administrator authority', { skip: !safe }, async t => {
  const pool = new Pool({ connectionString: connection });
  const owner = { id: COMPLIMENTARY_USER_ID, email: COMPLIMENTARY_EMAIL, name: 'Complimentary local fixture' };
  const other = { id: randomUUID(), email: `other-${randomUUID()}@example.invalid`, name: 'Other fixture' };
  const models = new Models(pool);
  let providerCalls = 0;
  const billing = createEntitlements({ pool, env: {}, transport() { providerCalls++; throw new Error('No provider calls permitted'); } });
  let store;
  try {
    for (const relative of ['../migrations/000_auth.sql', '../migrations/001_entitlements.sql',
      '../../fee-service/migrations/001_fee_ledger.sql', '../migrations/002_app.sql']) {
      await pool.query(await readFile(new URL(relative, import.meta.url), 'utf8'));
    }
    for (const user of [owner, other]) await pool.query(`INSERT INTO mulch_users(id,email,name,auth_provider)
      VALUES($1,$2,$3,'email')`, [user.id, user.email, user.name]);
    await t.test('unverified email cannot receive or provision a grant', async () => {
      assert.equal(await complimentaryPremiumAccess(pool, owner), null);
      assert.equal((await billing.access(owner)).hasAccess, false);
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM mulch_entitlements WHERE user_id=$1', [owner.id])).rows[0].count, 0);
    });
    await pool.query('UPDATE mulch_users SET email_verified_at=now() WHERE id=$1', [owner.id]);
    await t.test('verified access and refresh idempotently provide exactly one unbound Premium grant', async () => {
      for (const method of ['access', 'refresh', 'access']) {
        const access = await billing[method](owner);
        assert.equal(access.hasAccess, true); assert.equal(access.accessSource, 'complimentary');
        assert.deepEqual(access.entitlements, [{ id: owner.id, storeId: null, plan: 'premium', status: 'active', source: 'complimentary' }]);
      }
      const rows = (await pool.query('SELECT * FROM mulch_entitlements WHERE user_id=$1', [owner.id])).rows;
      assert.equal(rows.length, 1); assert.equal(rows[0].status, 'complimentary');
      for (const field of ['provider_member_id','provider_user_id','provider_account_id','provider_variant_id','payment_id']) assert.equal(rows[0][field], '');
      assert.equal(rows[0].paid_until.getUTCFullYear(), 1970); assert.equal(providerCalls, 0);
      assert.equal(await ownerAdministratorAccess(pool, owner), null);
    });
    await t.test('grant binds one store and exposes Premium without paid dates or administrator privileges', async () => {
      store = await models.createStore(owner, { name: 'Local complimentary fixture', shopDomain: `complimentary-${randomUUID()}.myshopify.com`, country: 'US', entitlementId: owner.id });
      const row = await models.storeRow(owner.id, store.id);
      assert.equal(row.plan, 'premium'); assert.equal(row.complimentary_access, true); assert.equal(row.owner_admin_access, false);
      assert.equal(store.accessSource, 'complimentary');
      assert.equal(models.billing(row).accessSource, 'complimentary');
      assert.equal(models.billing(row).paidAccessUntil, null); assert.equal(models.billing(row).verificationExpiresAt, null);
      assert.equal((await billing.refresh(owner)).entitlements[0].storeId, store.id);
      await assert.rejects(models.createStore(owner, { name: 'Second fixture', shopDomain: `second-${randomUUID()}.myshopify.com`, country: 'US', entitlementId: owner.id }), error => error.code === 'entitlement_already_bound');
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM mulch_app_stores WHERE owner_id=$1', [owner.id])).rows[0].count, 1);
    });
    await t.test('authentication, CSRF, ordinary merchant and foreign-store boundaries remain enforced', async () => {
      await assert.rejects(models.storeRow(other.id, store.id), error => error.status === 404);
      assert.equal((await billing.access(other)).hasAccess, false);
      await withServer(async request => {
        assert.equal((await request('/api/access')).data.accessSource, 'complimentary');
        assert.equal((await request(`/api/stores/${store.id}/billing`)).data.paidAccessUntil, null);
        assert.equal((await request(`/api/stores/${store.id}/billing`, { authenticated: false })).status, 401);
        assert.equal((await request(`/api/stores/${store.id}/consent`, { method: 'POST', csrf: null, body: {} })).status, 403);
        assert.notEqual((await request(`/api/stores/${store.id}/transaction-fees/charge`, { method: 'POST', body: { checkoutId: randomUUID(), confirmationToken: 'not-a-real-token' } })).status, 200);
      }, { pool, auth: fakeAuth(owner), entitlements: billing });
      assert.equal(providerCalls, 0);
    });
    await t.test('revoking email verification immediately removes access without destroying store data', async () => {
      await pool.query('UPDATE mulch_users SET email_verified_at=NULL WHERE id=$1', [owner.id]);
      assert.equal(await complimentaryPremiumAccess(pool, owner), null);
      await assert.rejects(models.storeRow(owner.id, store.id), error => error.status === 404);
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM mulch_app_stores WHERE id=$1', [store.id])).rows[0].count, 1);
      await pool.query('UPDATE mulch_users SET email_verified_at=now() WHERE id=$1', [owner.id]);
    });
    await t.test('changed or recreated same-email identities never inherit the grant', async () => {
      await pool.query("UPDATE mulch_users SET email='renamed-complimentary@example.invalid' WHERE id=$1", [owner.id]);
      await pool.query('UPDATE mulch_users SET email=$2,email_verified_at=now() WHERE id=$1', [other.id, owner.email]);
      assert.equal(await complimentaryPremiumAccess(pool, { ...other, email: owner.email }), null);
      assert.equal(await complimentaryPremiumAccess(pool, owner), null);
      await assert.rejects(models.storeRow(owner.id, store.id), error => error.status === 404);
      await pool.query('UPDATE mulch_users SET email=$2 WHERE id=$1', [other.id, other.email]);
      await pool.query('UPDATE mulch_users SET email=$2 WHERE id=$1', [owner.id, owner.email]);
    });
    await t.test('explicit grant revocation persists through refresh and cannot silently reprovision', async () => {
      await pool.query('UPDATE mulch_entitlements SET active=false WHERE id=$1', [owner.id]);
      assert.equal((await billing.refresh(owner)).hasAccess, false);
      await assert.rejects(models.storeRow(owner.id, store.id), error => error.status === 404);
      assert.equal((await pool.query('SELECT active FROM mulch_entitlements WHERE id=$1', [owner.id])).rows[0].active, false);
    });
  } finally {
    await pool.query('DELETE FROM mulch_app_audit WHERE actor_id=ANY($1::uuid[])', [[owner.id, other.id]]);
    await pool.query('DELETE FROM mulch_entitlements WHERE user_id=ANY($1::uuid[])', [[owner.id, other.id]]);
    await pool.query('DELETE FROM mulch_app_stores WHERE owner_id=ANY($1::uuid[])', [[owner.id, other.id]]);
    await pool.query('DELETE FROM mulch_users WHERE id=ANY($1::uuid[])', [[owner.id, other.id]]);
    await pool.end();
  }
});
