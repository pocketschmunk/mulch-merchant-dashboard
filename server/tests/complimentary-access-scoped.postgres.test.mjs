import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Pool } from 'pg';

// Synthetic startup configuration for this isolated Node test worker only.
const scopedFixture = Object.freeze({
  MULCH_TEST_COMPLIMENTARY_USER_ID: '00000000-0000-4000-8000-000000000030',
  MULCH_TEST_COMPLIMENTARY_EMAIL: 'test-complimentary-fixture@example.invalid',
  MULCH_TEST_COMPLIMENTARY_SHOP_DOMAIN: 'complimentary-scoped-fixture.myshopify.com'
});
Object.assign(process.env, scopedFixture);
const [{ Models }, { createEntitlements }, { COMPLIMENTARY_USER_ID, COMPLIMENTARY_EMAIL,
  COMPLIMENTARY_SQL, complimentaryPremiumAccess, isComplimentaryStore }, { ownerAdministratorAccess }] = await Promise.all([
  import('../src/models.js'), import('../src/entitlements.js'), import('../src/complimentary-access.js'), import('../src/owner-admin.js')
]);

const connection = process.env.TEST_DATABASE_URL;
const safe = connection && ['localhost', '127.0.0.1'].includes(new URL(connection).hostname)
  && /^mulch_.*_test$/.test(new URL(connection).pathname.slice(1));
if (connection && !safe) throw new Error('Refusing a nonlocal or nontest database.');

test('the second complimentary grant is independent, verified, one-store and exact-domain scoped', { skip: !safe }, async t => {
  const pool = new Pool({ connectionString: connection });
  const legacy = { id: COMPLIMENTARY_USER_ID, email: COMPLIMENTARY_EMAIL, name: 'Legacy complimentary fixture' };
  const scoped = { id: scopedFixture.MULCH_TEST_COMPLIMENTARY_USER_ID, email: scopedFixture.MULCH_TEST_COMPLIMENTARY_EMAIL, name: 'Scoped complimentary fixture' };
  const other = { id: randomUUID(), email: `other-scoped-${randomUUID()}@example.invalid`, name: 'Other scoped fixture' };
  const users = [legacy, scoped, other];
  const ids = users.map(user => user.id);
  const domain = scopedFixture.MULCH_TEST_COMPLIMENTARY_SHOP_DOMAIN;
  const models = new Models(pool);
  let providerCalls = 0;
  const billing = createEntitlements({ pool, env: {}, transport() { providerCalls++; throw new Error('No provider calls permitted'); } });
  let scopedStore;
  let legacyStore;
  const countStores = async () => (await pool.query('SELECT count(*)::int AS count FROM mulch_app_stores WHERE owner_id=$1', [scoped.id])).rows[0].count;
  const selectGrant = async user => (await pool.query(`SELECT e.id FROM mulch_entitlements e WHERE e.user_id=$1 AND ${COMPLIMENTARY_SQL}`, [user.id])).rows;
  try {
    for (const relative of ['../migrations/000_auth.sql', '../migrations/001_entitlements.sql',
      '../../fee-service/migrations/001_fee_ledger.sql', '../migrations/002_app.sql']) {
      await pool.query(await readFile(new URL(relative, import.meta.url), 'utf8'));
    }
    for (const user of users) await pool.query(`INSERT INTO mulch_users(id,email,name,auth_provider)
      VALUES($1,$2,$3,'email')`, [user.id, user.email, user.name]);

    await t.test('both identities require verified email before their single grant is provisioned', async () => {
      for (const user of [legacy, scoped]) {
        assert.equal(await complimentaryPremiumAccess(pool, user), null);
        assert.equal((await billing.access(user)).hasAccess, false);
        assert.equal((await pool.query('SELECT count(*)::int AS count FROM mulch_entitlements WHERE user_id=$1', [user.id])).rows[0].count, 0);
      }
      await pool.query('UPDATE mulch_users SET email_verified_at=now() WHERE id=ANY($1::uuid[])', [ids]);
    });

    await t.test('two simultaneous approved grants are returned only to their own user, with no expiry or admin authority', async () => {
      await Promise.all([legacy, scoped].map(user => complimentaryPremiumAccess(pool, user)));
      assert.equal((await pool.query(`SELECT e.id FROM mulch_entitlements e WHERE ${COMPLIMENTARY_SQL}`)).rows.length, 2);
      for (const user of [legacy, scoped]) {
        for (const method of ['access', 'refresh', 'access']) {
          const result = await billing[method](user);
          assert.equal(result.hasAccess, true);
          assert.equal(result.accessSource, 'complimentary');
          assert.deepEqual(result.entitlements, [{ id: user.id, storeId: null, plan: 'premium', status: 'active', source: 'complimentary' }]);
        }
        const rows = (await pool.query('SELECT * FROM mulch_entitlements WHERE user_id=$1', [user.id])).rows;
        assert.equal(rows.length, 1);
        assert.equal(rows[0].provider_membership_id, `mulch-complimentary-premium:${user.id}`);
        assert.equal(rows[0].status, 'complimentary');
        assert.equal(rows[0].active, true);
        for (const field of ['provider_member_id', 'provider_user_id', 'provider_account_id', 'provider_variant_id', 'payment_id']) assert.equal(rows[0][field], '');
        assert.equal(rows[0].paid_until.getUTCFullYear(), 1970);
        assert.equal(rows[0].verification_expires_at.getUTCFullYear(), 1970);
        assert.equal(await ownerAdministratorAccess(pool, user), null);
      }
      assert.equal(providerCalls, 0);
    });

    await t.test('scoped creation rejects other domains before any store is inserted and does not consume the grant', async () => {
      await assert.rejects(models.createStore(scoped, { name: 'Wrong domain fixture', shopDomain: 'not-approved-fixture.myshopify.com', country: 'US', entitlementId: scoped.id }),
        { code: 'complimentary_store_domain_mismatch', status: 403 });
      assert.equal(await countStores(), 0);
      assert.equal((await pool.query('SELECT store_id FROM mulch_entitlements WHERE id=$1', [scoped.id])).rows[0].store_id, null);
      assert.equal((await billing.access(scoped)).entitlements[0].storeId, null);
    });

    await t.test('the scoped domain binds once while the legacy grant stays independent and unrestricted', async () => {
      legacyStore = await models.createStore(legacy, { name: 'Legacy independent fixture', shopDomain: `legacy-independent-${randomUUID()}.myshopify.com`, country: 'US', entitlementId: legacy.id });
      scopedStore = await models.createStore(scoped, { name: 'Scoped local fixture', shopDomain: domain, country: 'US', entitlementId: scoped.id });
      const row = await models.storeRow(scoped.id, scopedStore.id);
      assert.equal(row.complimentary_access, true);
      assert.equal(row.owner_admin_access, false);
      assert.equal(row.plan, 'premium');
      assert.equal(isComplimentaryStore(row, scoped), true);
      assert.equal(scopedStore.accessSource, 'complimentary');
      assert.equal(models.billing(row).paidAccessUntil, null);
      assert.equal(models.billing(row).verificationExpiresAt, null);
      assert.equal((await billing.refresh(scoped)).entitlements[0].storeId, scopedStore.id);
      assert.equal((await billing.access(legacy)).entitlements[0].storeId, legacyStore.id);
      await assert.rejects(models.createStore(scoped, { name: 'Second scoped fixture', shopDomain: 'second-scoped-fixture.myshopify.com', country: 'US', entitlementId: scoped.id }),
        { code: 'entitlement_already_bound', status: 409 });
      assert.equal(await countStores(), 1);
      await assert.rejects(models.storeRow(other.id, scopedStore.id), { status: 404 });
      assert.equal((await billing.access(other)).hasAccess, false);
    });

    await t.test('scoped domain correction is rejected before onboarding or provider work and preserves the binding', async () => {
      await assert.rejects(models.correctStoreDomain(scoped, scopedStore.id, { expectedShopDomain: domain,
        shopDomain: 'corrected-but-unapproved-fixture.myshopify.com', confirmed: true }),
      { code: 'complimentary_store_domain_mismatch', status: 403 });
      assert.equal((await pool.query('SELECT shop_domain FROM mulch_app_stores WHERE id=$1', [scopedStore.id])).rows[0].shop_domain, domain);
      assert.equal((await billing.access(scoped)).entitlements[0].storeId, scopedStore.id);
      assert.equal(await countStores(), 1);
      assert.equal(providerCalls, 0);
    });

    await t.test('a bound-store domain or ownership mismatch fails the shared predicate and cannot be refreshed away', async () => {
      await pool.query('UPDATE mulch_app_stores SET shop_domain=$2 WHERE id=$1', [scopedStore.id, 'tampered-scoped-fixture.myshopify.com']);
      assert.deepEqual(await selectGrant(scoped), []);
      assert.equal(await complimentaryPremiumAccess(pool, scoped), null);
      await assert.rejects(models.storeRow(scoped.id, scopedStore.id), { status: 404 });
      assert.equal((await pool.query('SELECT store_id FROM mulch_entitlements WHERE id=$1', [scoped.id])).rows[0].store_id, scopedStore.id);
      await pool.query('UPDATE mulch_app_stores SET shop_domain=$2,owner_id=$3 WHERE id=$1', [scopedStore.id, domain, other.id]);
      assert.deepEqual(await selectGrant(scoped), []);
      assert.equal(await complimentaryPremiumAccess(pool, scoped), null);
      await pool.query('UPDATE mulch_app_stores SET owner_id=$2 WHERE id=$1', [scopedStore.id, scoped.id]);
      assert.equal((await billing.access(scoped)).entitlements[0].storeId, scopedStore.id);
      assert.equal((await billing.access(legacy)).entitlements[0].storeId, legacyStore.id);
    });

    await t.test('a foreign store binding is not reassigned or inherited by the scoped user', async () => {
      const foreignStoreId = randomUUID();
      await pool.query(`INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country)
        VALUES($1,$2,'Foreign binding fixture',$3,'US')`, [foreignStoreId, other.id, `foreign-binding-${randomUUID()}.myshopify.com`]);
      await pool.query('UPDATE mulch_entitlements SET store_id=$2 WHERE id=$1', [scoped.id, foreignStoreId]);
      assert.deepEqual(await selectGrant(scoped), []);
      assert.equal(await complimentaryPremiumAccess(pool, scoped), null);
      assert.equal((await pool.query('SELECT store_id FROM mulch_entitlements WHERE id=$1', [scoped.id])).rows[0].store_id, foreignStoreId);
      await pool.query('UPDATE mulch_entitlements SET store_id=$2 WHERE id=$1', [scoped.id, scopedStore.id]);
      assert.equal((await billing.access(scoped)).entitlements[0].storeId, scopedStore.id);
    });

    await t.test('client identity, database email verification and email-auth provider all fail closed', async () => {
      for (const candidate of [{ ...scoped, id: other.id }, { ...scoped, email: other.email }, { ...scoped, id: legacy.id, role: 'admin' }]) {
        assert.equal(await complimentaryPremiumAccess(pool, candidate), null);
      }
      await pool.query('UPDATE mulch_users SET email_verified_at=NULL WHERE id=$1', [scoped.id]);
      assert.equal(await complimentaryPremiumAccess(pool, scoped), null);
      assert.deepEqual(await selectGrant(scoped), []);
      await assert.rejects(models.storeRow(scoped.id, scopedStore.id), { status: 404 });
      await assert.rejects(pool.query("UPDATE mulch_users SET auth_provider='google' WHERE id=$1", [scoped.id]), { code: '23514' });
      await pool.query('UPDATE mulch_users SET email_verified_at=now() WHERE id=$1', [scoped.id]);
      assert.equal((await pool.query('SELECT auth_provider FROM mulch_users WHERE id=$1', [scoped.id])).rows[0].auth_provider, 'email');
      assert.equal((await billing.access(scoped)).hasAccess, true);
    });

    await t.test('a recreated same-email account never inherits the scoped grant', async () => {
      await pool.query("UPDATE mulch_users SET email='renamed-scoped-fixture@example.invalid' WHERE id=$1", [scoped.id]);
      await pool.query('UPDATE mulch_users SET email=$2 WHERE id=$1', [other.id, scoped.email]);
      assert.equal(await complimentaryPremiumAccess(pool, { ...other, email: scoped.email }), null);
      assert.equal(await complimentaryPremiumAccess(pool, scoped), null);
      assert.deepEqual(await selectGrant(scoped), []);
      await assert.rejects(models.storeRow(scoped.id, scopedStore.id), { status: 404 });
      await pool.query('UPDATE mulch_users SET email=$2 WHERE id=$1', [other.id, other.email]);
      await pool.query('UPDATE mulch_users SET email=$2 WHERE id=$1', [scoped.id, scoped.email]);
    });

    await t.test('provider-shaped or nonpremium entitlements cannot masquerade as complimentary access', async () => {
      for (const [field, invalid, valid] of [
        ['provider_membership_id', 'not-the-stable-binding', `mulch-complimentary-premium:${scoped.id}`],
        ...['provider_member_id', 'provider_user_id', 'provider_account_id', 'provider_variant_id', 'payment_id'].map(field => [field, 'nonempty-fixture', '']),
        ['plan', 'standard', 'premium'], ['status', 'active', 'complimentary']
      ]) {
        await pool.query(`UPDATE mulch_entitlements SET ${field}=$2 WHERE id=$1`, [scoped.id, invalid]);
        assert.equal(await complimentaryPremiumAccess(pool, scoped), null);
        assert.deepEqual(await selectGrant(scoped), []);
        await pool.query(`UPDATE mulch_entitlements SET ${field}=$2 WHERE id=$1`, [scoped.id, valid]);
      }
      assert.equal((await billing.access(scoped)).hasAccess, true);
    });

    await t.test('explicit revocation persists without reprovisioning and never suppresses the legacy grant', async () => {
      await pool.query('UPDATE mulch_entitlements SET active=false WHERE id=$1', [scoped.id]);
      for (const method of ['access', 'refresh', 'access']) assert.equal((await billing[method](scoped)).hasAccess, false);
      assert.deepEqual(await selectGrant(scoped), []);
      await assert.rejects(models.storeRow(scoped.id, scopedStore.id), { status: 404 });
      const rows = (await pool.query('SELECT id,active,store_id FROM mulch_entitlements WHERE user_id=$1', [scoped.id])).rows;
      assert.deepEqual(rows, [{ id: scoped.id, active: false, store_id: scopedStore.id }]);
      assert.equal((await billing.access(legacy)).hasAccess, true);
      assert.equal((await billing.access(legacy)).entitlements[0].storeId, legacyStore.id);
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM mulch_app_stores WHERE id=$1', [scopedStore.id])).rows[0].count, 1);
      assert.equal(providerCalls, 0);
    });
  } finally {
    await pool.query('DELETE FROM mulch_app_audit WHERE actor_id=ANY($1::uuid[])', [ids]);
    await pool.query('DELETE FROM mulch_entitlements WHERE user_id=ANY($1::uuid[])', [ids]);
    await pool.query('DELETE FROM mulch_app_stores WHERE owner_id=ANY($1::uuid[])', [ids]);
    await pool.query('DELETE FROM mulch_users WHERE id=ANY($1::uuid[])', [ids]);
    await pool.end();
  }
});
