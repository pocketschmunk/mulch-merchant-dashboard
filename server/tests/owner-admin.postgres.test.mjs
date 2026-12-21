import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';
import { Models } from '../src/models.js';
import { createEntitlements } from '../src/entitlements.js';
import { ownerAdministratorAccess, OWNER_ADMIN_USER_ID, OWNER_ADMIN_EMAIL } from '../src/owner-admin.js';
import { withServer, fakeAuth } from './api-fixtures.mjs';

const connection = process.env.TEST_DATABASE_URL;
const safe = connection && ['localhost', '127.0.0.1'].includes(new URL(connection).hostname)
  && /^mulch_.*_test$/.test(new URL(connection).pathname.slice(1));
if (connection && !safe) throw new Error('Refusing nonlocal/non-test database; no connection opened.');

test('owner administrator access uses durable local proof, not a paid record mutation', { skip: !safe }, async t => {
  const pool = new Pool({ connectionString: connection });
  const owner = { id: OWNER_ADMIN_USER_ID, email: OWNER_ADMIN_EMAIL, name: 'Owner fixture only' };
  const other = { id: randomUUID(), email: `other-${randomUUID()}@example.invalid`, name: 'Other fixture' };
  const storeId = randomUUID(); const otherStore = randomUUID();
  const entitlementId = randomUUID(); const otherEntitlement = randomUUID();
  const models = new Models(pool);
  const billing = createEntitlements({ pool, env: {}, transport() { throw new Error('No provider request allowed'); } });
  try {
    for (const relative of ['../migrations/000_auth.sql', '../migrations/001_entitlements.sql',
      '../../fee-service/migrations/001_fee_ledger.sql', '../migrations/002_app.sql']) {
      await pool.query(await readFile(new URL(relative, import.meta.url), 'utf8'));
    }
    for (const user of [owner, other]) await pool.query(`INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at)
      VALUES($1,$2,$3,'email',now())`, [user.id, user.email, user.name]);
    for (const [id, user, entitlement] of [[storeId, owner, entitlementId], [otherStore, other, otherEntitlement]]) {
      await pool.query('INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,$3,$4,$5)',
        [id, user.id, 'Owned local fixture', `admin-${id}.myshopify.com`, 'US']);
      await pool.query(`INSERT INTO mulch_entitlements(id,user_id,store_id,provider_membership_id,provider_member_id,
        provider_user_id,provider_account_id,provider_variant_id,payment_id,plan,status,active,paid_until,verified_at,verification_expires_at)
        VALUES($1,$2,$3,$4,'mber_Fixture','user_Fixture','biz_Fixture','plan_Fixture','pay_Fixture','standard','active',false,
          '2000-01-01T00:00:00Z',now(),'2000-01-01T00:00:00Z')`, [entitlement, user.id, id, 'mem_Fixture' + entitlement.replaceAll('-', '')]);
    }
    const snapshot = (await pool.query('SELECT * FROM mulch_entitlements WHERE id=$1', [entitlementId])).rows[0];
    await t.test('expired/refunded owner gets Premium admin grant without billing I/O or record changes', async () => {
      for (const method of ['access', 'refresh']) {
        const result = await billing[method](owner);
        assert.equal(result.hasAccess, true); assert.equal(result.accessSource, 'owner-admin');
        assert.equal(result.entitlements[0].storeId, storeId); assert.equal(result.entitlements[0].plan, 'premium');
      }
      assert.deepEqual((await pool.query('SELECT * FROM mulch_entitlements WHERE id=$1', [entitlementId])).rows[0], snapshot);
      assert.equal((await pool.query('SELECT 1 FROM mulch_billing_checks WHERE user_id=$1', [owner.id])).rows.length, 0);
    });
    await t.test('database model allows owned admin row and lock but no other tenant', async () => {
      const row = await models.storeRow(owner.id, storeId);
      assert.equal(row.owner_admin_access, true); assert.equal(row.plan, 'premium');
      assert.equal(row.paid_until.getUTCFullYear(), 2000);
      await models.transaction(client => models.storeRow(owner.id, storeId, client, true));
      assert.equal((await models.stores(owner)).length, 1);
      assert.equal((await models.stores(owner))[0].accessSource, 'owner-admin');
      assert.equal(models.billing(row).paidAccessUntil, null);
      assert.equal(models.billing(row).verificationExpiresAt, null);
      await assert.rejects(models.storeRow(owner.id, otherStore), error => error.status === 404);
      await assert.rejects(models.storeRow(other.id, otherStore), error => error.status === 404);
    });
    await t.test('authenticated admin can read billing/Shopify route, never bypass auth or CSRF or activation', async () => {
      let beginCalls = 0;
      await withServer(async request => {
        const path = `/api/stores/${storeId}`;
        assert.equal((await request('/api/access')).data.accessSource, 'owner-admin');
        const response = await request(path + '/billing');
        assert.equal(response.status, 200); assert.equal(response.data.accessSource, 'owner-admin');
        assert.equal(response.data.paidAccessUntil, null);
        assert.equal((await request(path + '/shopify/status')).status, 200);
        assert.equal((await request(path + '/billing', { authenticated: false })).status, 401);
        assert.equal((await request(path + '/connections/shopify', { method: 'POST', csrf: null,
          body: { shopDomain: `admin-${storeId}.myshopify.com` } })).status, 403);
        assert.equal(beginCalls, 0);
        assert.equal((await request('/api/access/refresh', { method: 'POST', body: { role: 'admin' } })).status, 400);
        const allowed = await request(path + '/connections/shopify', { method: 'POST', body: { shopDomain: `admin-${storeId}.myshopify.com` } });
        assert.equal(allowed.status, 200); assert.equal(beginCalls, 1);
        const charge = await request(path + '/transaction-fees/charge', { method: 'POST', body: {
          checkoutId: randomUUID(), confirmationToken: 'fixture-not-a-live-payment' } });
        assert.notEqual(charge.status, 200);
      }, { pool, auth: fakeAuth(owner), entitlements: billing, shopify: {
        status: async () => ({ connected: false }),
        products: async () => ({ items: [] }),
        begin: async (session, row) => { beginCalls++; assert.equal(row.owner_admin_access, true); return { fixtureOnly: true }; }
      } });
    });
    await t.test('ordinary expired merchant still locked, genuine paid row unchanged', async () => {
      assert.equal((await billing.access(other)).hasAccess, false);
      await pool.query(`UPDATE mulch_entitlements SET active=true,paid_until=now()+interval '1 day',
        verification_expires_at=now()+interval '1 hour' WHERE id=$1`, [otherEntitlement]);
      const row = await models.storeRow(other.id, otherStore);
      assert.equal(row.owner_admin_access, false); assert.equal(row.plan, 'standard');
      assert.equal(typeof models.billing(row).paidAccessUntil, 'string');
      assert.equal(models.billing(row).accessSource, 'paid-membership');
    });
    await t.test('revoked verification or changed durable email removes the exemption immediately', async () => {
      await pool.query('UPDATE mulch_users SET email_verified_at=NULL WHERE id=$1', [owner.id]);
      assert.equal(await ownerAdministratorAccess(pool, owner), null);
      await assert.rejects(models.storeRow(owner.id, storeId), error => error.status === 404);
      await pool.query("UPDATE mulch_users SET email_verified_at=now(),email='renamed-owner@example.invalid' WHERE id=$1", [owner.id]);
      assert.equal(await ownerAdministratorAccess(pool, owner), null);
      await assert.rejects(models.storeRow(owner.id, storeId), error => error.status === 404);
    });
    await t.test('recreated verified same-email identity never inherits admin', async () => {
      await pool.query('UPDATE mulch_users SET email=$2 WHERE id=$1', [other.id, OWNER_ADMIN_EMAIL]);
      assert.equal(await ownerAdministratorAccess(pool, { ...other, email: OWNER_ADMIN_EMAIL }), null);
      const row = await models.storeRow(other.id, otherStore);
      assert.equal(row.owner_admin_access, false);
    });
  } finally {
    await pool.query('DELETE FROM mulch_entitlements WHERE user_id=ANY($1::uuid[])', [[owner.id, other.id]]);
    await pool.query('DELETE FROM mulch_app_stores WHERE owner_id=ANY($1::uuid[])', [[owner.id, other.id]]);
    await pool.query('DELETE FROM mulch_users WHERE id=ANY($1::uuid[])', [[owner.id, other.id]]);
    await pool.end();
  }
});
