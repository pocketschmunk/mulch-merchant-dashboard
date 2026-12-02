import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { Models } from '../src/models.js';
import { createShopify } from '../src/shopify.js';
import { TEST_SHOP, opaque, digest } from '../src/shopify-security.js';
import { withServer, fakeAuth, fakeEntitlements } from './api-fixtures.mjs';
const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(process.env.TEST_DATABASE_URL);
if (enabled) {
  const url = new URL(process.env.TEST_DATABASE_URL);
  if (!['127.0.0.1', 'localhost'].includes(url.hostname) || !/^\/mulch_[a-z0-9_]+_test$/.test(url.pathname)) throw new Error('Only an explicitly owned local temporary test database is allowed.');
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('initial domain correction: owned isolated PostgreSQL only, no native provider calls', { skip: !enabled }, async t => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 6 });
  const models = new Models(pool);
  const owner = { id: randomUUID(), email: 'onboarding-owner@example.test', name: 'Fixture owner' };
  const other = { id: randomUUID(), email: 'onboarding-other@example.test', name: 'Fixture other' };
  let original;
  async function create(user = owner, shopDomain = `fixture-${randomUUID()}.myshopify.com`) {
    const entitlementId = randomUUID();
    await pool.query(`INSERT INTO mulch_entitlements(id,user_id,provider_membership_id,provider_member_id,provider_user_id,provider_account_id,provider_variant_id,payment_id,plan,status,active,paid_until,verified_at,verification_expires_at)
      VALUES($1,$2,$3,'mbr_Fixture','usr_Fixture','biz_Fixture','plan_Fixture','pay_Fixture','standard','active',true,now()+interval '30 days',now(),now()+interval '1 hour')`, [entitlementId, user.id, `mem_${entitlementId}`]);
    const store = await models.createStore(user, { name: 'Fixture store', shopDomain, country: 'US', entitlementId });
    return { store, entitlementId };
  }
  const body = (store, next = `corrected-${randomUUID()}.myshopify.com`) => ({ expectedShopDomain: store.shopDomain, shopDomain: next, confirmed: true });
  const options = (user = owner, extras = {}) => ({ pool, auth: fakeAuth(user), entitlements: fakeEntitlements(true), ...extras });
  const endpoint = store => `/api/stores/${store.id}/onboarding/correct-domain`;
  try {
    for (const file of ['../migrations/000_auth.sql','../migrations/001_entitlements.sql','../../fee-service/migrations/001_fee_ledger.sql','../migrations/002_app.sql','../migrations/003_shopify.sql','../migrations/004_sandbox_customer_checkout.sql','../migrations/005_sandbox_cart_checkout.sql']) await pool.query(await readFile(new URL(file, import.meta.url), 'utf8'));
    for (const user of [owner, other]) await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,$2,$3,'email',now())", [user.id, user.email, user.name]);
    original = await create();

    await t.test('eligible correction preserves store, owner, country, paid binding and plan; old domain released and correction audited', async () => withServer(async request => {
      const { store, entitlementId } = original;
      const input = body(store);
      const before = (await pool.query('SELECT * FROM mulch_entitlements WHERE id=$1', [entitlementId])).rows[0];
      assert.equal((await request(`/api/stores/${store.id}/onboarding`)).data.canCorrectDomain, true);
      const changed = await request(endpoint(store), { method: 'POST', body: input });
      assert.equal(changed.status, 200); assert.equal(changed.data.store.shopDomain, input.shopDomain);
      assert.equal(changed.data.store.id, store.id); assert.equal(changed.data.store.country, 'US'); assert.equal(changed.data.store.plan, 'standard');
      assert.deepEqual((await pool.query('SELECT * FROM mulch_entitlements WHERE id=$1', [entitlementId])).rows[0], before);
      assert.equal((await pool.query('SELECT owner_id FROM mulch_app_stores WHERE id=$1', [store.id])).rows[0].owner_id, owner.id);
      assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM mulch_app_audit WHERE store_id=$1 AND action='store.domain_corrected'", [store.id])).rows[0].count, 1);
      const replacement = await create(other, store.shopDomain); assert.equal(replacement.store.shopDomain, store.shopDomain);
    }, options()));

    await t.test('anonymous/unpaid/foreign owners and missing/wrong CSRF or origin cannot change a store', async () => {
      const { store } = await create();
      await withServer(async request => {
        for (const extra of [{ authenticated: false }, { csrf: null }, { csrf: 'wrong' }, { origin: 'https://foreign.example.test' }]) assert.ok([401,403].includes((await request(endpoint(store), { method: 'POST', body: body(store), ...extra })).status));
      }, options());
      await withServer(async request => assert.equal((await request(endpoint(store), { method: 'POST', body: body(store) })).status, 402), options(owner, { entitlements: fakeEntitlements(false) }));
      await withServer(async request => {
        assert.equal((await request(endpoint(store), { method: 'POST', body: body(store) })).status, 404);
        assert.equal((await request(`/api/stores/${store.id}/onboarding`)).status, 404);
      }, options(other));
      assert.equal((await models.storeRow(owner.id, store.id)).shop_domain, store.shopDomain);
    });

    await t.test('explicit confirmation, exact expected old domain and exact input keys required', async () => {
      const { store } = await create();
      await withServer(async request => {
        for (const input of [{ ...body(store), confirmed: false }, { ...body(store), plan: 'premium' }, { ...body(store), ownerId: other.id }, { ...body(store), shopDomain: 'https://wrong.example.test' }]) assert.equal((await request(endpoint(store), { method: 'POST', body: input })).status, 400);
        const stale = await request(endpoint(store), { method: 'POST', body: { ...body(store), expectedShopDomain: 'stale.myshopify.com' } });
        assert.equal(stale.status, 409); assert.equal(stale.data.error, 'store_domain_changed');
      }, options());
    });

    await t.test('unavailable target does not expose another account and rolls back domain/audit/membership', async () => {
      const source = await create(); const target = await create(other);
      const input = body(source.store, target.store.shopDomain);
      await withServer(async request => {
        const failed = await request(endpoint(source.store), { method: 'POST', body: input });
        assert.equal(failed.status, 409); assert.equal(failed.data.error, 'store_domain_unavailable');
        assert.doesNotMatch(JSON.stringify(failed.data), /onboarding-other|Fixture other/);
      }, options());
      assert.equal((await models.storeRow(owner.id, source.store.id)).shop_domain, source.store.shopDomain);
      assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM mulch_app_audit WHERE store_id=$1 AND action='store.domain_corrected'", [source.store.id])).rows[0].count, 0);
    });

    await t.test('concurrent corrections with the same old domain allow only one change', async () => {
      const { store } = await create();
      await withServer(async request => {
        const responses = await Promise.all([body(store), body(store)].map(input => request(endpoint(store), { method: 'POST', body: input })));
        assert.deepEqual(responses.map(result => result.status).sort(), [200,409]);
      }, options());
      assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM mulch_app_audit WHERE store_id=$1 AND action='store.domain_corrected'", [store.id])).rows[0].count, 1);
    });

    for (const status of ['authorization_pending','reauthorization_required','uninstalled','redacted']) await t.test(`Shopify ${status} history permanently blocks correction`, async () => {
      const { store } = await create();
      await pool.query('INSERT INTO mulch_shopify_connections(store_id,owner_id,shop_domain,status) VALUES($1,$2,$3,$4)', [store.id, owner.id, store.shopDomain, status]);
      const row = await models.storeRow(owner.id, store.id);
      assert.equal((await models.onboarding(row)).canCorrectDomain, false);
      await assert.rejects(models.correctStoreDomain(owner, store.id, body(store)), error => error.code === 'store_domain_locked');
    });

    const histories = {
      resource: store => pool.query("INSERT INTO mulch_app_resources(id,store_id,kind,title,config) VALUES($1,$2,'general','Fixture','{}')", [randomUUID(), store.id]),
      consent: store => pool.query("INSERT INTO mulch_app_consents(id,store_id,user_id,policy_version) VALUES($1,$2,$3,'fixture')", [randomUUID(), store.id, owner.id]),
      deletedDraftAudit: store => pool.query("INSERT INTO mulch_app_audit(id,store_id,actor_id,action) VALUES($1,$2,$3,'resource.deleted')", [randomUUID(), store.id, owner.id]),
      attestation: store => pool.query("INSERT INTO mulch_app_attestations(id,store_id,kind,reference,source,data,observed_at,expires_at) VALUES($1,$2,'review',$3,'operator-reviewed','{}',now(),now()+interval '1 hour')", [randomUUID(), store.id, randomUUID()]),
      product: store => pool.query("INSERT INTO mulch_app_products(store_id,id,title,verified_at) VALUES($1,'gid://shopify/Product/1','Fixture',now())", [store.id]),
      feeStore: store => pool.query('INSERT INTO mulch_fee_stores(id,merchant_id,shop_domain,login_email,country) VALUES($1,$2,$3,$4,$5)', [store.id, owner.id, store.shopDomain, owner.email, 'US']),
      fakeCheckout: store => pool.query("INSERT INTO mulch_sandbox_customer_checkouts(id,store_id,owner_id,request_id,account_id) VALUES($1,$2,$3,$4,'biz_Fixture')", [randomUUID(), store.id, owner.id, randomUUID()]),
      fakeQuote: store => pool.query("INSERT INTO mulch_sandbox_cart_quotes(id,store_id,owner_id,quote_ciphertext,quote_hash,expires_at) VALUES($1,$2,$3,'fixture',$4,clock_timestamp()+interval '10 minutes')", [randomUUID(), store.id, owner.id, 'a'.repeat(64)]),
      fakeCart: store => pool.query("INSERT INTO mulch_sandbox_cart_checkouts(id,store_id,owner_id,request_id,request_hash,buyer_token_hash,buyer_expires_at,account_id) VALUES($1,$2,$3,$4,$5,$5,clock_timestamp()+interval '1 hour','biz_Fixture')", [randomUUID(), store.id, owner.id, randomUUID(), 'b'.repeat(64)]),
    };
    for (const [name, seed] of Object.entries(histories)) await t.test(`${name} history blocks correction without deleting or changing it`, async () => {
      const { store } = await create(); await seed(store);
      await assert.rejects(models.correctStoreDomain(owner, store.id, body(store)), error => error.code === 'store_domain_locked');
      assert.equal((await models.storeRow(owner.id, store.id)).shop_domain, store.shopDomain);
    });

    await t.test('expired paid lease during history checks is rechecked at update and rolls back', async () => {
      const { store, entitlementId } = await create();
      await pool.query("UPDATE mulch_entitlements SET verification_expires_at=clock_timestamp()+interval '500 milliseconds' WHERE id=$1", [entitlementId]);
      const delayedPool = { query: (...args) => pool.query(...args), connect: async () => {
        const client = await pool.connect();
        return { release: () => client.release(), query: async (sql, ...rest) => { if (sql.startsWith('SELECT (EXISTS')) await wait(750); return client.query(sql, ...rest); } };
      } };
      const delayed = new Models(delayedPool);
      await assert.rejects(delayed.correctStoreDomain(owner, store.id, body(store)), error => error.code === 'subscription_required');
      assert.equal((await pool.query('SELECT shop_domain FROM mulch_app_stores WHERE id=$1', [store.id])).rows[0].shop_domain, store.shopDomain);
    });

    await t.test('stale Shopify begin after correction cannot create a connection or exchange tokens', async () => {
      const { store } = await create(owner, TEST_SHOP); const old = await models.storeRow(owner.id, store.id);
      const session = { user: owner, csrfToken: opaque() };
      await pool.query("INSERT INTO mulch_auth_sessions(id,user_id,token_hash,csrf_token,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 hour')", [randomUUID(), owner.id, digest(opaque()), session.csrfToken]);
      const fixture = { APP_ORIGIN: 'https://mulch.example.test', SHOPIFY_SYNC_ENABLED: 'yes', SHOPIFY_ALLOWED_SHOPS: TEST_SHOP, MULCH_SHOPIFY_CLIENT_ID: 'fixture-client-id-00000000', MULCH_SHOPIFY_CLIENT_SECRET: 'fixture-client-secret-000000000000', MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64') };
      const transport = { oauth: async () => assert.fail('No provider OAuth call'), graphql: async () => assert.fail('No provider GraphQL call') };
      const adapter = createShopify({ pool, models, env: fixture, transport });
      await models.correctStoreDomain(owner, store.id, body(store));
      await assert.rejects(adapter.begin(session, old), error => error.code === 'shopify_binding_invalid');
      assert.equal((await pool.query('SELECT COUNT(*)::int AS count FROM mulch_shopify_connections WHERE store_id=$1', [store.id])).rows[0].count, 0);
      const fresh = await create(owner, TEST_SHOP); const freshRow = await models.storeRow(owner.id, fresh.store.id);
      assert.equal((await adapter.begin(session, freshRow)).state, 'authorization_pending');
      await assert.rejects(models.correctStoreDomain(owner, fresh.store.id, body(fresh.store)), error => error.code === 'store_domain_locked');
    });

    await t.test('missing installed history relation denies correction without any domain update', async () => {
      const { store } = await create();
      await pool.query('ALTER TABLE mulch_shopify_oauth_states RENAME TO fixture_missing_oauth_states');
      try {
        assert.equal((await models.onboarding(await models.storeRow(owner.id, store.id))).reason, 'schema_unavailable');
        await assert.rejects(models.correctStoreDomain(owner, store.id, body(store)), error => error.code === 'store_domain_locked' && error.status === 503);
      } finally { await pool.query('ALTER TABLE fixture_missing_oauth_states RENAME TO mulch_shopify_oauth_states'); }
      assert.equal((await models.storeRow(owner.id, store.id)).shop_domain, store.shopDomain);
    });
  } finally { await pool.end(); }
});
