import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import pg from 'pg';
import { Models } from '../src/models.js';
import { storeOnboardingState } from '../src/store-onboarding.js';
import { createShopify } from '../src/shopify.js';
import { TEST_SHOP, opaque, digest } from '../src/shopify-security.js';
import { withServer, fakeAuth, fakeEntitlements } from './api-fixtures.mjs';
const connection = process.env.TEST_DATABASE_URL;
const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(connection);
let database;
if (enabled) {
  database = new URL(connection);
  if (!['postgres:', 'postgresql:'].includes(database.protocol) || database.hostname !== '127.0.0.1' ||
      !/^\/mulch_[a-z0-9_]+_test$/.test(database.pathname) || !database.port || database.search) {
    throw new Error('Only an explicitly owned temporary loopback PostgreSQL test database is allowed.');
  }
}
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const optional = ['mulch_sandbox_customer_checkouts', 'mulch_sandbox_cart_quotes', 'mulch_sandbox_cart_checkouts'];
const core = ['mulch_schema_migrations', 'mulch_shopify_connections', 'mulch_shopify_oauth_states',
  'mulch_app_resources', 'mulch_app_consents', 'mulch_app_attestations', 'mulch_app_products', 'mulch_app_audit', 'mulch_fee_stores'];

test('initial domain correction: owned isolated production PostgreSQL schema only, no native provider calls', { skip: !enabled }, async t => {
  const allowedPorts = new Set([Number(database.port)]);
  const socketConnect = net.Socket.prototype.connect;
  t.mock.method(net.Socket.prototype, 'connect', function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options = typeof first === 'object' && first !== null ? first : { port: first, host: typeof args[1] === 'string' ? args[1] : 'localhost' };
    assert.equal(options.host, '127.0.0.1'); assert.ok(allowedPorts.has(Number(options.port)), 'No external sockets permitted');
    return socketConnect.apply(this, args);
  });
  const localFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input, options = {}) => {
    const url = new URL(input instanceof Request ? input.url : input);
    assert.equal(url.protocol, 'http:'); assert.equal(url.hostname, '127.0.0.1');
    assert.ok(allowedPorts.has(Number(url.port))); assert.notEqual(Number(url.port), Number(database.port));
    return localFetch(input, { ...options, redirect: 'error' });
  });
  const localServer = (work, options) => withServer(async (request, server) => {
    const port = server.address().port; allowedPorts.add(port);
    try { return await work(request); } finally { allowedPorts.delete(port); }
  }, options);
  const pool = new pg.Pool({ connectionString: connection, max: 6 });
  const models = new Models(pool);
  const owner = { id: randomUUID(), email: `onboarding-owner-${randomUUID()}@example.test`, name: 'Fixture owner' };
  const other = { id: randomUUID(), email: `onboarding-other-${randomUUID()}@example.test`, name: 'Fixture other' };
  async function create(user = owner, shopDomain = `fixture-${randomUUID()}.myshopify.com`, plan = 'standard') {
    const entitlementId = randomUUID();
    await pool.query(`INSERT INTO mulch_entitlements(id,user_id,provider_membership_id,provider_member_id,provider_user_id,provider_account_id,provider_variant_id,payment_id,plan,status,active,paid_until,verified_at,verification_expires_at)
      VALUES($1,$2,$3,'mber_Fixture','user_Fixture','biz_Fixture','plan_Fixture','pay_Fixture',$4,'active',true,now()+interval '30 days',now(),now()+interval '1 hour')`, [entitlementId, user.id, `mem_${entitlementId.replaceAll('-', '')}`, plan]);
    const store = await models.createStore(user, { name: 'Fixture store', shopDomain, country: 'US', entitlementId });
    return { store, entitlementId };
  }
  const body = (store, next = `corrected-${randomUUID()}.myshopify.com`) => ({ expectedShopDomain: store.shopDomain, shopDomain: next, confirmed: true });
  const options = (user = owner, extras = {}) => ({ pool, auth: fakeAuth(user), entitlements: fakeEntitlements(true), ...extras });
  const endpoint = store => `/api/stores/${store.id}/onboarding/correct-domain`;
  const snapshot = async store => {
    const result = {};
    for (const table of ['mulch_app_stores', 'mulch_entitlements', 'mulch_app_resources', 'mulch_app_consents', 'mulch_app_attestations', 'mulch_app_products', 'mulch_app_audit', 'mulch_shopify_connections', 'mulch_shopify_oauth_states']) {
      result[table] = (await pool.query(`SELECT * FROM ${table} WHERE ${table === 'mulch_app_stores' ? 'id' : 'store_id'}=$1 ORDER BY 1`, [store.id])).rows;
    }
    result.mulch_fee_stores = (await pool.query('SELECT * FROM mulch_fee_stores WHERE id=$1', [store.id])).rows;
    return result;
  };
  const delayedModels = () => new Models({ query: (...args) => pool.query(...args), connect: async () => {
    const client = await pool.connect();
    return { release: () => client.release(), query: async (sql, ...rest) => {
      if (sql.startsWith('SELECT (EXISTS')) await wait(750);
      return client.query(sql, ...rest);
    } };
  } });
  try {
    // Install existing production schema into this disposable fixture only.
    // No sandbox migration or runtime is imported; optional fixtures are below.
    for (const file of ['../migrations/000_auth.sql', '../migrations/001_entitlements.sql', '../../fee-service/migrations/001_fee_ledger.sql', '../migrations/002_app.sql', '../migrations/003_shopify.sql']) {
      await pool.query(await readFile(new URL(file, import.meta.url), 'utf8'));
    }
    for (const user of [owner, other]) await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,$2,$3,'email',now())", [user.id, user.email, user.name]);

    await t.test('base production schema has no optional sandbox tables and permits eligible paid correction', async () => {
      const relations = await pool.query('SELECT to_regclass(name) AS relation FROM unnest($1::text[]) name', [optional]);
      assert.ok(relations.rows.every(row => row.relation === null));
      // This shared disposable cluster may already contain later production migrations.
      assert.ok((await pool.query('SELECT version FROM mulch_schema_migrations WHERE version=3')).rows.some(row => row.version === 3));
      const { store } = await create();
      assert.equal((await models.onboarding(await models.storeRow(owner.id, store.id))).canCorrectDomain, true);
      assert.equal((await models.correctStoreDomain(owner, store.id, body(store))).id, store.id);
    });

    for (const plan of ['standard', 'premium']) await t.test(`${plan} correction preserves complete store identity/data and entitlement; releases only owned unused old domain`, async () => {
      const { store, entitlementId } = await create(owner, undefined, plan);
      const before = await snapshot(store); const input = body(store);
      await localServer(async request => {
        const state = await request(`/api/stores/${store.id}/onboarding`);
        assert.equal(state.status, 200); assert.equal(state.data.canCorrectDomain, true);
        const changed = await request(endpoint(store), { method: 'POST', body: input });
        assert.equal(changed.status, 200); assert.equal(changed.data.store.shopDomain, input.shopDomain);
        assert.equal(changed.data.store.id, store.id); assert.equal(changed.data.store.country, 'US'); assert.equal(changed.data.store.plan, plan);
      }, options());
      const after = await snapshot(store);
      assert.deepEqual(after.mulch_entitlements, before.mulch_entitlements);
      assert.equal(after.mulch_entitlements[0].id, entitlementId); assert.equal(after.mulch_entitlements[0].store_id, store.id);
      const { shop_domain: oldDomain, updated_at: oldUpdated, ...immutableBefore } = before.mulch_app_stores[0];
      const { shop_domain: nextDomain, updated_at: nextUpdated, ...immutableAfter } = after.mulch_app_stores[0];
      assert.equal(oldDomain, store.shopDomain); assert.equal(nextDomain, input.shopDomain); assert.ok(nextUpdated >= oldUpdated);
      assert.deepEqual(immutableAfter, immutableBefore);
      assert.equal(after.mulch_app_audit.filter(row => row.action === 'store.domain_corrected').length, 1);
      for (const table of Object.keys(before).filter(name => !['mulch_app_stores', 'mulch_app_audit'].includes(name))) assert.deepEqual(after[table], before[table], table);
      const replacement = await create(other, store.shopDomain); assert.equal(replacement.store.shopDomain, store.shopDomain);
    });

    await t.test('anonymous/unpaid/foreign owners and missing/wrong CSRF or origin cannot access or change a store', async () => {
      const { store } = await create(); const before = await snapshot(store);
      await localServer(async request => {
        assert.equal((await request(`/api/stores/${store.id}/onboarding`, { authenticated: false })).status, 401);
        for (const extra of [{ authenticated: false }, { csrf: null }, { csrf: 'wrong' }, { origin: null }, { origin: 'https://foreign.example.test' }]) {
          assert.equal((await request(endpoint(store), { method: 'POST', body: body(store), ...extra })).status, extra.authenticated === false ? 401 : 403);
        }
      }, options());
      await localServer(async request => {
        assert.equal((await request(`/api/stores/${store.id}/onboarding`)).status, 402);
        assert.equal((await request(endpoint(store), { method: 'POST', body: body(store) })).status, 402);
      }, options(owner, { entitlements: fakeEntitlements(false) }));
      await localServer(async request => {
        assert.equal((await request(endpoint(store), { method: 'POST', body: body(store) })).status, 404);
        assert.equal((await request(`/api/stores/${store.id}/onboarding`)).status, 404);
      }, options(other));
      assert.deepEqual(await snapshot(store), before);
    });

    await t.test('explicit boolean confirmation, different domain, expected old domain and exact keys are required', async () => {
      const { store } = await create(); const before = await snapshot(store);
      await localServer(async request => {
        for (const input of [{ shopDomain: body(store).shopDomain, confirmed: true }, { expectedShopDomain: store.shopDomain, confirmed: true },
          { ...body(store), confirmed: false }, { ...body(store), confirmed: 'true' }, { ...body(store), confirmed: 1 },
          { ...body(store), shopDomain: store.shopDomain }, { ...body(store), plan: 'premium' }, { ...body(store), ownerId: other.id },
          { ...body(store), entitlementId: randomUUID() }, { ...body(store), shopDomain: 'https://wrong.example.test' }]) {
          assert.equal((await request(endpoint(store), { method: 'POST', body: input })).status, 400);
        }
        const stale = await request(endpoint(store), { method: 'POST', body: { ...body(store), expectedShopDomain: 'stale.myshopify.com' } });
        assert.equal(stale.status, 409); assert.equal(stale.data.error, 'store_domain_changed');
        for (const [suffix, method] of [['onboarding/correct-domain', 'GET'], ['onboarding', 'POST'], ['onboarding/extra', 'GET']]) {
          assert.equal((await request(`/api/stores/${store.id}/${suffix}`, { method, ...(method === 'POST' ? { body: {} } : {}) })).status, 404);
        }
      }, options());
      assert.deepEqual(await snapshot(store), before);
    });

    await t.test('foreign target collision rolls back all source/target data without exposing the other account', async () => {
      const source = await create(); const target = await create(other);
      const beforeSource = await snapshot(source.store); const beforeTarget = await snapshot(target.store);
      await localServer(async request => {
        const failed = await request(endpoint(source.store), { method: 'POST', body: body(source.store, target.store.shopDomain) });
        assert.equal(failed.status, 409); assert.equal(failed.data.error, 'store_domain_unavailable');
        assert.doesNotMatch(JSON.stringify(failed.data), /onboarding-other|Fixture other/);
      }, options());
      assert.deepEqual(await snapshot(source.store), beforeSource); assert.deepEqual(await snapshot(target.store), beforeTarget);
    });

    await t.test('another tenant permanent Shopify/fee domain cannot be released or claimed despite an inconsistent app domain', async () => {
      for (const kind of ['shopify', 'fee']) {
        const source = await create(); const foreign = await create(other); const reserved = `reserved-${randomUUID()}.myshopify.com`;
        if (kind === 'shopify') await pool.query("INSERT INTO mulch_shopify_connections(store_id,owner_id,shop_domain,status) VALUES($1,$2,$3,'redacted')", [foreign.store.id, other.id, reserved]);
        else await pool.query('INSERT INTO mulch_fee_stores(id,merchant_id,shop_domain,login_email,country) VALUES($1,$2,$3,$4,\'US\')', [foreign.store.id, other.id, reserved, other.email]);
        const foreignBefore = await snapshot(foreign.store); const sourceBefore = await snapshot(source.store);
        await assert.rejects(models.correctStoreDomain(owner, source.store.id, body(source.store, reserved)), { code: 'store_domain_unavailable', status: 409 });
        assert.deepEqual(await snapshot(source.store), sourceBefore);
        // A legacy inconsistent declaration must not free somebody else's binding.
        await pool.query('UPDATE mulch_app_stores SET shop_domain=$1 WHERE id=$2', [reserved, source.store.id]);
        const declared = { ...source.store, shopDomain: reserved }; const before = await snapshot(declared);
        await assert.rejects(models.correctStoreDomain(owner, declared.id, body(declared)), { code: 'store_domain_locked' });
        assert.deepEqual(await snapshot(declared), before); assert.deepEqual(await snapshot(foreign.store), foreignBefore);
      }
    });

    await t.test('concurrent corrections with the same old domain allow only one change', async () => {
      const { store } = await create();
      await localServer(async request => {
        const responses = await Promise.all([body(store), body(store)].map(input => request(endpoint(store), { method: 'POST', body: input })));
        assert.deepEqual(responses.map(result => result.status).sort(), [200, 409]);
      }, options());
      assert.equal((await pool.query("SELECT COUNT(*)::int AS count FROM mulch_app_audit WHERE store_id=$1 AND action='store.domain_corrected'", [store.id])).rows[0].count, 1);
    });

    for (const status of ['authorization_pending', 'connected', 'reauthorization_required', 'uninstalled', 'redacted']) await t.test(`Shopify ${status} history permanently blocks correction and preserves binding/data`, async () => {
      const { store } = await create();
      if (status === 'connected') await pool.query("INSERT INTO mulch_shopify_connections(store_id,owner_id,shop_domain,status,shop_id,access_ciphertext,refresh_ciphertext,access_expires_at,refresh_expires_at) VALUES($1,$2,$3,'connected',$4,'offline-access','offline-refresh',now()+interval '1 hour',now()+interval '30 days')", [store.id, owner.id, store.shopDomain, `gid://shopify/Shop/${Date.now()}`]);
      else await pool.query('INSERT INTO mulch_shopify_connections(store_id,owner_id,shop_domain,status) VALUES($1,$2,$3,$4)', [store.id, owner.id, store.shopDomain, status]);
      const before = await snapshot(store);
      assert.equal((await models.onboarding(await models.storeRow(owner.id, store.id))).canCorrectDomain, false);
      await assert.rejects(models.correctStoreDomain(owner, store.id, body(store)), { code: 'store_domain_locked' });
      assert.deepEqual(await snapshot(store), before);
    });

    const histories = {
      resource: store => pool.query("INSERT INTO mulch_app_resources(id,store_id,kind,title,config) VALUES($1,$2,'general','Fixture','{}')", [randomUUID(), store.id]),
      consent: store => pool.query("INSERT INTO mulch_app_consents(id,store_id,user_id,policy_version) VALUES($1,$2,$3,'fixture')", [randomUUID(), store.id, owner.id]),
      deletedDraftAudit: store => pool.query("INSERT INTO mulch_app_audit(id,store_id,actor_id,action) VALUES($1,$2,$3,'resource.deleted')", [randomUUID(), store.id, owner.id]),
      attestation: store => pool.query("INSERT INTO mulch_app_attestations(id,store_id,kind,reference,source,data,observed_at,expires_at) VALUES($1,$2,'review',$3,'operator-reviewed','{}',now(),now()+interval '1 hour')", [randomUUID(), store.id, randomUUID()]),
      product: store => pool.query("INSERT INTO mulch_app_products(store_id,id,title,verified_at) VALUES($1,'gid://shopify/Product/1','Fixture',now())", [store.id]),
      feeStore: store => pool.query('INSERT INTO mulch_fee_stores(id,merchant_id,shop_domain,login_email,country) VALUES($1,$2,$3,$4,$5)', [store.id, owner.id, store.shopDomain, owner.email, 'US']),
      expiredUsedAuthorization: async store => {
        await pool.query('INSERT INTO mulch_shopify_connections(store_id,owner_id,shop_domain) VALUES($1,$2,$3)', [store.id, owner.id, store.shopDomain]);
        await pool.query("INSERT INTO mulch_shopify_oauth_states(state_hash,user_id,session_hash,store_id,shop_domain,generation,expires_at,used_at) VALUES($1,$2,$3,$4,$5,1,now()-interval '1 hour',now()-interval '2 hours')", [digest(opaque()), owner.id, digest(opaque()), store.id, store.shopDomain]);
      },
    };
    for (const [name, seed] of Object.entries(histories)) await t.test(`${name} history blocks correction without deleting or changing any evidence`, async () => {
      const { store } = await create(); await seed(store); const before = await snapshot(store);
      await assert.rejects(models.correctStoreDomain(owner, store.id, body(store)), { code: 'store_domain_locked' });
      assert.deepEqual(await snapshot(store), before);
    });

    for (const table of optional) await t.test(`optional ${table} history blocks only when present, without importing sandbox schema`, async () => {
      const { store } = await create();
      // Minimal history-only fixture, not a sandbox migration/runtime/payment.
      await pool.query(`CREATE TABLE ${table}(store_id uuid NOT NULL, fixture_evidence text NOT NULL)`);
      try {
        assert.equal((await models.onboarding(await models.storeRow(owner.id, store.id))).canCorrectDomain, true);
        await pool.query(`INSERT INTO ${table}(store_id,fixture_evidence) VALUES($1,'retained offline history')`, [store.id]);
        const before = await snapshot(store); const historyBefore = (await pool.query(`SELECT * FROM ${table}`)).rows;
        assert.equal((await models.onboarding(await models.storeRow(owner.id, store.id))).canCorrectDomain, false);
        await assert.rejects(models.correctStoreDomain(owner, store.id, body(store)), { code: 'store_domain_locked' });
        assert.deepEqual(await snapshot(store), before); assert.deepEqual((await pool.query(`SELECT * FROM ${table}`)).rows, historyBefore);
      } finally { await pool.query(`DROP TABLE ${table}`); }
    });

    for (const column of ['verification_expires_at', 'paid_until']) await t.test(`${column} expiration during history checks rolls back POST and denies GET`, async () => {
      for (const method of ['POST', 'GET']) {
        const { store, entitlementId } = await create(); const initialRow = await models.storeRow(owner.id, store.id);
        await pool.query(`UPDATE mulch_entitlements SET ${column}=clock_timestamp()+interval '500 milliseconds' WHERE id=$1`, [entitlementId]);
        const before = await snapshot(store); const delayed = delayedModels();
        if (method === 'POST') await assert.rejects(delayed.correctStoreDomain(owner, store.id, body(store)), { code: 'subscription_required', status: 402 });
        else await assert.rejects(delayed.onboarding(initialRow), { code: 'not_found', status: 404 });
        assert.deepEqual(await snapshot(store), before);
      }
    });

    for (const column of ['verification_expires_at', 'paid_until']) await t.test(`${column} expires while waiting for paid-store row lock; stale SQL eligibility cannot correct`, async () => {
      const { store, entitlementId } = await create(); const blocker = await pool.connect();
      await pool.query(`UPDATE mulch_entitlements SET ${column}=clock_timestamp()+interval '600 milliseconds' WHERE id=$1`, [entitlementId]);
      const before = await snapshot(store);
      let started; const entered = new Promise(resolve => { started = resolve; });
      const waitingModels = new Models({ query: (...args) => pool.query(...args), connect: async () => {
        const client = await pool.connect();
        return { release: () => client.release(), query: (sql, ...rest) => {
          if (sql.includes('FOR UPDATE OF s,e')) started();
          return client.query(sql, ...rest);
        } };
      } });
      let result;
      try {
        await blocker.query('BEGIN'); await blocker.query('SELECT id FROM mulch_entitlements WHERE id=$1 FOR UPDATE', [entitlementId]);
        result = assert.rejects(waitingModels.correctStoreDomain(owner, store.id, body(store)), { code: 'not_found', status: 404 });
        await entered; await wait(800); await blocker.query('COMMIT'); await result;
      } finally { await blocker.query('ROLLBACK'); blocker.release(); }
      assert.deepEqual(await snapshot(store), before);
    });

    for (const column of ['verification_expires_at', 'paid_until']) await t.test(`${column} expiration during audit wait rolls back domain and correction audit before commit`, async () => {
      const { store, entitlementId } = await create();
      await pool.query(`UPDATE mulch_entitlements SET ${column}=clock_timestamp()+interval '500 milliseconds' WHERE id=$1`, [entitlementId]);
      const before = await snapshot(store);
      const delayed = new Models({ query: (...args) => pool.query(...args), connect: async () => {
        const client = await pool.connect();
        return { release: () => client.release(), query: async (sql, ...rest) => {
          if (sql.startsWith('INSERT INTO mulch_app_audit')) await wait(750);
          return client.query(sql, ...rest);
        } };
      } });
      await assert.rejects(delayed.correctStoreDomain(owner, store.id, body(store)), { code: 'subscription_required', status: 402 });
      assert.deepEqual(await snapshot(store), before);
    });

    await t.test('setup committed while correction waits on the store lock is rechecked and retained, never reassigned', async () => {
      const { store } = await create(); const blocker = await pool.connect();
      let started; const entered = new Promise(resolve => { started = resolve; });
      const waitingModels = new Models({ query: (...args) => pool.query(...args), connect: async () => {
        const client = await pool.connect();
        return { release: () => client.release(), query: (sql, ...rest) => {
          if (sql.includes('FOR UPDATE OF s,e')) started();
          return client.query(sql, ...rest);
        } };
      } });
      let before;
      try {
        await blocker.query('BEGIN'); await models.storeRow(owner.id, store.id, blocker, true);
        await blocker.query("INSERT INTO mulch_app_resources(id,store_id,kind,title,config) VALUES($1,$2,'general','Concurrent setup','{}')", [randomUUID(), store.id]);
        await models.audit(blocker, store.id, owner.id, 'resource.created');
        const rejected = assert.rejects(waitingModels.correctStoreDomain(owner, store.id, body(store)), { code: 'store_domain_locked', status: 409 });
        await entered; await wait(100); await blocker.query('COMMIT');
        before = await snapshot(store); await rejected;
      } finally { await blocker.query('ROLLBACK'); blocker.release(); }
      assert.deepEqual(await snapshot(store), before);
    });

    await t.test('after waiting on a concurrent paid-period refresh, correction preserves the new durable paid_until and exact binding', async () => {
      const { store, entitlementId } = await create(); const blocker = await pool.connect();
      let started; const entered = new Promise(resolve => { started = resolve; });
      const waitingModels = new Models({ query: (...args) => pool.query(...args), connect: async () => {
        const client = await pool.connect();
        return { release: () => client.release(), query: (sql, ...rest) => {
          if (sql.includes('FOR UPDATE OF s,e')) started();
          return client.query(sql, ...rest);
        } };
      } });
      try {
        await blocker.query('BEGIN'); await blocker.query("UPDATE mulch_entitlements SET paid_until=now()+interval '60 days' WHERE id=$1", [entitlementId]);
        const before = (await blocker.query('SELECT * FROM mulch_entitlements WHERE id=$1', [entitlementId])).rows[0];
        const pending = waitingModels.correctStoreDomain(owner, store.id, body(store));
        await entered; await wait(100); await blocker.query('COMMIT');
        assert.equal((await pending).id, store.id);
        assert.deepEqual((await pool.query('SELECT * FROM mulch_entitlements WHERE id=$1', [entitlementId])).rows[0], before);
      } finally { await blocker.query('ROLLBACK'); blocker.release(); }
    });

    for (const override of ["active=false", "status='past_due'", "verification_expires_at=now()-interval '1 second'", "paid_until=now()-interval '1 second'"]) await t.test(`inactive/unpaid/stale selected store (${override}) remains blocked even with another globally paid store`, async () => {
      const { store, entitlementId } = await create(); await create();
      await pool.query(`UPDATE mulch_entitlements SET ${override} WHERE id=$1`, [entitlementId]); const before = await snapshot(store);
      await localServer(async request => {
        assert.equal((await request(`/api/stores/${store.id}/onboarding`)).status, 404);
        assert.equal((await request(endpoint(store), { method: 'POST', body: body(store) })).status, 404);
      }, options());
      assert.deepEqual(await snapshot(store), before);
    });

    await t.test('stale Shopify begin after correction cannot create a connection or exchange tokens; authorization first permanently blocks correction', async () => {
      const { store } = await create(owner, TEST_SHOP); const old = await models.storeRow(owner.id, store.id);
      const session = { user: owner, csrfToken: opaque() };
      await pool.query("INSERT INTO mulch_auth_sessions(id,user_id,token_hash,csrf_token,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 hour')", [randomUUID(), owner.id, digest(opaque()), session.csrfToken]);
      const fixture = { APP_ORIGIN: 'https://mulch.example.test', SHOPIFY_SYNC_ENABLED: 'yes', SHOPIFY_ALLOWED_SHOPS: TEST_SHOP, MULCH_SHOPIFY_CLIENT_ID: 'fixture-client-id-00000000', MULCH_SHOPIFY_CLIENT_SECRET: 'fixture-client-secret-000000000000', MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64') };
      const transport = { oauth: async () => assert.fail('No provider OAuth call'), graphql: async () => assert.fail('No provider GraphQL call') };
      const adapter = createShopify({ pool, models, env: fixture, transport });
      await models.correctStoreDomain(owner, store.id, body(store));
      await assert.rejects(adapter.begin(session, old), { code: 'shopify_binding_invalid' });
      assert.equal((await pool.query('SELECT COUNT(*)::int AS count FROM mulch_shopify_connections WHERE store_id=$1', [store.id])).rows[0].count, 0);
      const fresh = await create(owner, TEST_SHOP); const freshRow = await models.storeRow(owner.id, fresh.store.id);
      assert.equal((await adapter.begin(session, freshRow)).state, 'authorization_pending');
      const before = await snapshot(fresh.store);
      await assert.rejects(models.correctStoreDomain(owner, fresh.store.id, body(fresh.store)), { code: 'store_domain_locked' });
      assert.deepEqual(await snapshot(fresh.store), before);
    });

    for (const table of core) await t.test(`missing REQUIRED ${table} relation fails closed without correction or data changes`, async () => {
      const { store } = await create(); const row = await models.storeRow(owner.id, store.id); const before = await snapshot(store);
      await pool.query(`ALTER TABLE ${table} RENAME TO fixture_missing_history`);
      try {
        assert.equal((await storeOnboardingState(pool, row)).reason, 'schema_unavailable');
        await localServer(async request => {
          const get = await request(`/api/stores/${store.id}/onboarding`);
          if (table === 'mulch_app_consents') assert.equal(get.status, 503);
          else { assert.equal(get.status, 200); assert.equal(get.data.canCorrectDomain, false); assert.equal(get.data.reason, 'schema_unavailable'); }
          const correction = await request(endpoint(store), { method: 'POST', body: body(store) });
          assert.equal(correction.status, 503);
          assert.equal(correction.data.error, table === 'mulch_app_consents' ? 'service_unavailable' : 'store_domain_locked');
        }, options());
      } finally { await pool.query(`ALTER TABLE fixture_missing_history RENAME TO ${table}`); }
      assert.deepEqual(await snapshot(store), before);
    });

    for (const table of ['mulch_app_stores', 'mulch_entitlements']) await t.test(`missing REQUIRED access table ${table} rejects onboarding GET/POST before any history or mutation`, async () => {
      const { store } = await create(); const before = await snapshot(store);
      await pool.query(`ALTER TABLE ${table} RENAME TO fixture_missing_access`);
      try {
        await localServer(async request => {
          for (const [path, method] of [[`/api/stores/${store.id}/onboarding`, 'GET'], [endpoint(store), 'POST']]) {
            const result = await request(path, { method, ...(method === 'POST' ? { body: body(store) } : {}) });
            assert.equal(result.status, 503); assert.equal(result.data.error, 'service_unavailable');
            assert.doesNotMatch(JSON.stringify(result.data), /SELECT|mulch_entitlements|mulch_app_stores/);
          }
        }, options());
      } finally { await pool.query(`ALTER TABLE fixture_missing_access RENAME TO ${table}`); }
      assert.deepEqual(await snapshot(store), before);
    });

    await t.test('missing production history migration marker fails closed without requiring any optional versions', async () => {
      const { store } = await create(); const before = await snapshot(store);
      await pool.query('DELETE FROM mulch_schema_migrations WHERE version=3');
      try {
        assert.equal((await models.onboarding(await models.storeRow(owner.id, store.id))).reason, 'schema_unavailable');
        await assert.rejects(models.correctStoreDomain(owner, store.id, body(store)), { code: 'store_domain_locked', status: 503 });
      } finally { await pool.query('INSERT INTO mulch_schema_migrations(version) VALUES(3)'); }
      assert.deepEqual(await snapshot(store), before);
    });
  } finally { await pool.end(); }
});
