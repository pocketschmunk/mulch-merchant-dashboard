import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { createShopify } from '../src/shopify.js';
import { Models } from '../src/models.js';
import { SCOPES, REQUESTED_SCOPES, opaque, digest, decryptToken, shopifyConfiguration } from '../src/shopify-security.js';
import { merchantUse } from '../src/shopify-merchant-apps.js';
import { decryptPrivacyExport } from '../src/shopify-privacy.js';

const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(process.env.TEST_DATABASE_URL);
test('merchant-created app connector: isolated PostgreSQL and injected fixture transport only', { skip: !enabled }, async t => {
  const { default: pg } = await import('pg');
  const url = new URL(process.env.TEST_DATABASE_URL); assert.equal(url.hostname, '127.0.0.1'); assert.equal(url.pathname, '/mulch_app_test');
  const pool = new pg.Pool({ connectionString: url.href, max: 8, connectionTimeoutMillis: 3000 });
  const env = { APP_ORIGIN: 'https://merchant.example.test', SHOPIFY_MERCHANT_APPS_ENABLED: 'yes', SHOPIFY_SYNC_ENABLED: 'yes', SHOPIFY_ALLOWED_SHOPS: 'paid-owned', MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64') };
  const key = Buffer.from(env.MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY, 'base64');
  const tenants = Array.from({ length: 4 }, (_, i) => ({ id: randomUUID(), owner_id: randomUUID(), shop_domain: `merchant-fixture-${i}-${randomBytes(4).toString('hex')}.myshopify.com`, shopId: `gid://shopify/Shop/${910001 + i}`, entitlementId: randomUUID(), sessionId: randomUUID() }));
  for (const row of tenants) row.session = { user: { id: row.owner_id }, csrfToken: opaque() };
  const a = tenants[0]; const b = tenants[1];
  const appA = { clientId: 'fixture-client-app-A-0000', clientSecret: 'fixture-private-app-A-secret-0000' };
  const appB = { clientId: 'fixture-client-app-B-0000', clientSecret: 'fixture-private-app-B-secret-0000' };
  const appC = { clientId: 'fixture-client-app-C-0000', clientSecret: 'fixture-private-app-C-secret-0000' };
  const knownApps = new Map([appA, appB, appC].map(app => [app.clientId, app.clientSecret]));
  const calls = []; let failure; let afterExchange; let duringProducts; let identityCalls = 0;
  let tokenScopes = SCOPES; let nativeScopes = SCOPES; let historicalOrder = false;
  const orderQueries = [];
  const transport = {
    async oauth(shop, body) {
      assert.equal(body.client_secret, knownApps.get(body.client_id)); assert.ok(tenants.some(row => row.shop_domain === shop));
      calls.push({ shop, clientId: body.client_id, grant: body.grant_type || 'code' });
      if (failure === 'exchange') throw new Error('raw fixture-private-provider-secret');
      if (body.grant_type) assert.ok(body.refresh_token.startsWith(`fixture-refresh-${body.client_id}-`));
      else { assert.equal(body.expiring, '1'); assert.equal(body.code, 'fixture-code'); }
      if (afterExchange) await afterExchange();
      return { access_token: `fixture-access-${body.client_id}-${calls.length}`, refresh_token: `fixture-refresh-${body.client_id}-${calls.length}`, expires_in: 3600, refresh_token_expires_in: 7776000, scope: failure === 'scope' ? 'read_products' : tokenScopes.join(',') };
    },
    async graphql({ shop, accessToken, query, variables, apiVersion }) {
      assert.equal(apiVersion, '2026-10'); assert.ok(accessToken.startsWith('fixture-access-'));
      const row = tenants.find(item => item.shop_domain === shop); assert.ok(row);
      if (query.includes('MulchShopIdentity')) { identityCalls++; return { data: { shop: { id: failure === 'identity' ? 'gid://shopify/Shop/999999' : row.shopId, myshopifyDomain: shop }, currentAppInstallation: { accessScopes: nativeScopes.map(handle => ({ handle })) } } }; }
      if (query.includes('MulchProducts')) { if (duringProducts) await duringProducts(); return { data: { products: { nodes: [{ id: 'gid://shopify/Product/1', title: 'Fixture', handle: 'fixture', status: 'ACTIVE', updatedAt: new Date().toISOString() }], pageInfo: { hasNextPage: false, endCursor: null } } } }; }
      if (query.includes('MulchOrders')) {
        orderQueries.push(variables.query);
        return { data: { orders: { nodes: [{ id: 'gid://shopify/Order/456', name: '#fixture', createdAt: new Date(Date.now() - (historicalOrder ? 90 * 86400000 : 10000)).toISOString(), updatedAt: new Date().toISOString(), currencyCode: 'USD', displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED', currentTotalPriceSet: { shopMoney: { amount: '12.34', currencyCode: 'USD' } }, currentSubtotalPriceSet: { shopMoney: { amount: '11.00', currencyCode: 'USD' } }, currentTotalTaxSet: { shopMoney: { amount: '1.34', currencyCode: 'USD' } } }], pageInfo: { hasNextPage: false, endCursor: null } } } };
      }
      throw new Error('Unexpected fixture query');
    },
  };
  const adapter = createShopify({ pool, models: new Models(pool, {}), env, transport });
  const current = async row => (await pool.query('SELECT * FROM mulch_shopify_connections WHERE store_id=$1', [row.id])).rows[0];
  const begin = async (row, app) => new URL((await adapter.begin(row.session, row, app)).url).searchParams.get('state');
  function signed(row, state, app, overrides = {}) {
    const fields = new URLSearchParams({ shop: row.shop_domain, code: 'fixture-code', state, timestamp: String(Math.floor(Date.now() / 1000)), ...overrides });
    fields.set('hmac', createHmac('sha256', app.clientSecret).update(new URLSearchParams([...fields].sort(([x], [y]) => x.localeCompare(y))).toString().replaceAll('+', '%20')).digest('hex'));
    return new URL(`${env.APP_ORIGIN}/api/shopify/callback?${fields}`);
  }
  const authorize = async (row, app, credentials = app) => adapter.callback({ method: 'GET' }, signed(row, await begin(row, credentials), app), row.session);
  function delivery(row, app, topic, payload, id = randomUUID()) {
    const body = Buffer.from(JSON.stringify(payload)); const req = Readable.from([body]); req.method = 'POST';
    req.headers = { 'content-type': 'application/json', 'x-shopify-shop-domain': row.shop_domain, 'x-shopify-topic': topic, 'x-shopify-webhook-id': id, 'x-shopify-hmac-sha256': createHmac('sha256', app.clientSecret).update(body).digest('base64') };
    req.rawHeaders = Object.entries(req.headers).flat(); return req;
  }
  const webhookPayload = (row, rest = {}) => ({ shop_id: row.shopId.split('/').at(-1), shop_domain: row.shop_domain, ...rest });
  try {
    for (const file of ['000_auth.sql', '001_entitlements.sql']) await pool.query(await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
    await pool.query(await readFile(new URL('../../fee-service/migrations/001_fee_ledger.sql', import.meta.url), 'utf8'));
    for (const file of ['002_app.sql', '003_shopify.sql']) await pool.query(await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
    for (const row of tenants) {
      await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,$2,'Merchant app fixture','email',now())", [row.owner_id, `merchant-${row.owner_id}@example.test`]);
      await pool.query("INSERT INTO mulch_auth_sessions(id,user_id,token_hash,csrf_token,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 hour')", [row.sessionId, row.owner_id, digest(opaque()), row.session.csrfToken]);
      await pool.query("INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,'Merchant fixture',$3,'US')", [row.id, row.owner_id, row.shop_domain]);
      await pool.query(`INSERT INTO mulch_entitlements(id,user_id,provider_membership_id,provider_member_id,provider_user_id,provider_account_id,provider_variant_id,payment_id,plan,status,active,store_id,paid_until,verified_at,verification_expires_at)
        VALUES($1,$2,$3,'mbr_Fixture','usr_Fixture','biz_Fixture','plan_Fixture','pay_Fixture','standard','active',true,$4,now()+interval '30 days',now(),now()+interval '1 hour')`, [row.entitlementId, row.owner_id, `mem_${row.entitlementId}`, row.id]);
    }
    await t.test('schema is explicit and absent-schema dashboard remains available; ready base without credentials enables the form', async () => {
      assert.equal((await adapter.status(a)).merchantApp.ready, false);
      await assert.rejects(begin(a, appA), error => error.status === 503);
      assert.equal(calls.length, 0);
      const sql = await readFile(new URL('../migrations/004_merchant_shopify_apps.sql', import.meta.url), 'utf8'); await pool.query(sql); await pool.query(sql);
      const status = await adapter.status(a); assert.equal(status.merchantApp.ready, true); assert.equal(status.merchantApp.saved, false); assert.equal(status.connected, false);
      assert.equal(status.merchantApp.applicationUrl, env.APP_ORIGIN); assert.equal(status.merchantApp.callbackUrl, `${env.APP_ORIGIN}/api/shopify/callback`);
      assert.deepEqual(status.merchantApp.scopes, REQUESTED_SCOPES);
      assert.deepEqual(status.scopes, []); assert.equal(status.orderWindowDays, 60);
      await assert.rejects(begin(a), error => error.code === 'shopify_reauthorization_required');
      for (const credentials of [{ clientId: appA.clientId }, { clientSecret: appA.clientSecret }, { clientId: appA.clientId, clientSecret: '' }, { clientId: appA.clientId, clientSecret: env.MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY }]) await assert.rejects(begin(a, credentials), error => error.code === 'shopify_app_credentials_invalid');
      assert.equal(await current(a), undefined);
    });
    await t.test('unfinished first app can retry privately only with its exact live owner/store/session/generation state', async () => {
      const original = await begin(a, appA); const first = await current(a);
      const originalCredential = (await pool.query('SELECT * FROM mulch_shopify_app_credentials WHERE store_id=$1 AND generation=$2', [a.id, first.generation])).rows[0];
      const pendingStatus = await adapter.status(a);
      assert.equal(pendingStatus.connected, false); assert.equal(pendingStatus.merchantApp.saved, false);
      assert.doesNotMatch(JSON.stringify(pendingStatus), /secret|ciphertext|fixture-private/);
      const retry = await begin(a); const second = await current(a);
      assert.notEqual(retry, original); assert.equal(second.generation, first.generation + 1);
      assert.equal(second.active_merchant_generation, null); assert.equal(second.access_ciphertext, null);
      assert.ok((await pool.query('SELECT used_at FROM mulch_shopify_oauth_states WHERE state_hash=$1', [digest(original)])).rows[0].used_at);
      assert.equal((await pool.query('SELECT secret_ciphertext FROM mulch_shopify_app_credentials WHERE store_id=$1 AND generation=$2', [a.id, first.generation])).rows[0].secret_ciphertext, null);
      const saved = (await pool.query('SELECT * FROM mulch_shopify_app_credentials WHERE store_id=$1 AND generation=$2', [a.id, second.generation])).rows[0];
      assert.equal(decryptToken(key, saved.secret_ciphertext, a.shop_domain, a.id, merchantUse(saved, 'client-secret')), appA.clientSecret);
      assert.notEqual(saved.secret_ciphertext, originalCredential.secret_ciphertext);
      assert.throws(() => decryptToken(key, saved.secret_ciphertext, a.shop_domain, a.id, merchantUse(originalCredential, 'client-secret')));
      await assert.rejects(adapter.callback({ method: 'GET' }, signed(a, original, appA), a.session), error => error.code === 'shopify_state_invalid');
      const foreignSession = { user: { id: a.owner_id }, csrfToken: opaque() };
      await pool.query("INSERT INTO mulch_auth_sessions(id,user_id,token_hash,csrf_token,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 hour')", [randomUUID(), a.owner_id, digest(opaque()), foreignSession.csrfToken]);
      await assert.rejects(begin({ ...a, session: foreignSession }), error => error.code === 'shopify_reauthorization_required');
      await assert.rejects(begin(b), error => error.code === 'shopify_reauthorization_required');
      await assert.rejects(begin({ ...a, shop_domain: b.shop_domain }), error => error.code === 'shopify_binding_invalid');
      assert.equal((await current(a)).generation, second.generation);
      assert.equal((await pool.query('SELECT used_at FROM mulch_shopify_oauth_states WHERE state_hash=$1', [digest(retry)])).rows[0].used_at, null);
      await pool.query("UPDATE mulch_shopify_oauth_states SET expires_at=now()-interval '1 second' WHERE state_hash=$1", [digest(retry)]);
      await assert.rejects(begin(a), error => error.code === 'shopify_reauthorization_required');
      await assert.rejects(adapter.callback({ method: 'GET' }, signed(a, retry, appA), a.session), error => error.code === 'shopify_state_invalid');
      for (const invalidate of [
        state => pool.query('UPDATE mulch_shopify_oauth_states SET used_at=now() WHERE state_hash=$1', [digest(state)]),
        () => pool.query('UPDATE mulch_shopify_connections SET generation=generation+1 WHERE store_id=$1', [a.id]),
        () => pool.query('UPDATE mulch_shopify_app_credentials SET secret_ciphertext=NULL WHERE store_id=$1', [a.id]),
      ]) {
        const state = await begin(a, appA); await invalidate(state);
        await assert.rejects(begin(a), error => error.code === 'shopify_reauthorization_required');
        await assert.rejects(adapter.callback({ method: 'GET' }, signed(a, state, appA), a.session), error => error.code === 'shopify_state_invalid');
      }
      assert.equal(calls.length, 0);
    });
    await t.test('state and pending secret bind to exact tenant/session/app/generation; wrong HMAC or session never burns state', async () => {
      const state = await begin(a, appA); const before = calls.length;
      for (const session of [b.session, { ...a.session, csrfToken: opaque() }]) await assert.rejects(adapter.callback({ method: 'GET' }, signed(a, state, appA), session), error => error.code === 'shopify_state_invalid');
      await assert.rejects(adapter.callback({ method: 'GET' }, signed(a, state, appB), a.session), error => error.code === 'shopify_callback_invalid');
      await assert.rejects(adapter.callback({ method: 'GET' }, signed(b, state, appA), a.session), error => error.code === 'shopify_state_invalid');
      assert.equal(calls.length, before); assert.equal((await pool.query('SELECT used_at FROM mulch_shopify_oauth_states WHERE state_hash=$1', [digest(state)])).rows[0].used_at, null);
      await adapter.callback({ method: 'GET' }, signed(a, state, appA), a.session);
      await assert.rejects(adapter.callback({ method: 'GET' }, signed(a, state, appA), a.session), error => error.code === 'shopify_state_invalid');
      const status = await adapter.status(a); assert.equal(status.connected, true); assert.equal(status.merchantApp.clientId, appA.clientId); assert.equal(JSON.stringify(status).includes('secret'), false); assert.equal(JSON.stringify(status).includes('ciphertext'), false);
      const credential = (await pool.query('SELECT * FROM mulch_shopify_app_credentials WHERE store_id=$1 AND generation=$2', [a.id, (await current(a)).active_merchant_generation])).rows[0];
      assert.equal(decryptToken(key, credential.secret_ciphertext, a.shop_domain, a.id, merchantUse(credential, 'client-secret')), appA.clientSecret);
      assert.equal(credential.secret_ciphertext.includes(appA.clientSecret), false);
      await assert.rejects(pool.query('UPDATE mulch_shopify_app_bindings SET owner_id=$1 WHERE client_id=$2', [b.owner_id, appA.clientId]), error => error.code === '23514');
      await assert.rejects(begin(b, appA), error => error.code === 'shopify_app_binding_invalid');
      await authorize(b, appB); assert.equal((await adapter.status(b)).merchantApp.clientId, appB.clientId);
    });
    await t.test('verified history grant supports manual historical sync and refresh without unattended ingestion; removed extension falls back safely', async () => {
      try {
        tokenScopes = REQUESTED_SCOPES; nativeScopes = REQUESTED_SCOPES;
        await authorize(b, appB);
        assert.deepEqual((await current(b)).scopes, REQUESTED_SCOPES);
        assert.equal((await adapter.status(b)).orderWindowDays, null);
        assert.equal((await adapter.status(b)).orderHistory, 'all-available');
        let before = orderQueries.length;
        assert.equal((await adapter.refreshSales(b.session, b)).sync.state, 'never');
        assert.equal(orderQueries.length, before);
        historicalOrder = true;
        const result = await adapter.sync(b.session, b);
        assert.equal(result.sync.state, 'completed'); assert.equal(result.sync.orders, 1);
        assert.match(orderQueries.at(-1), /^created_at:<=/); assert.doesNotMatch(orderQueries.at(-1), /created_at:>=/);
        const sales = await adapter.sales(b);
        assert.equal(sales.source, 'shopify-read-only'); assert.equal(sales.orderWindowDays, null);
        assert.equal(sales.items[0].mulchPaymentVerified, false); assert.equal(sales.coverage.maxOrders, 1000);
        before = orderQueries.length;
        await pool.query("UPDATE mulch_shopify_connections SET last_synced_at=now()-interval '2 minutes' WHERE store_id=$1", [b.id]);
        await adapter.refreshSales(b.session, b); assert.equal(orderQueries.length, before);
        await pool.query("UPDATE mulch_shopify_connections SET access_expires_at=now()-interval '1 second' WHERE store_id=$1", [b.id]);
        assert.equal((await adapter.sync(b.session, b)).orderWindowDays, null);
        assert.equal(calls.at(-1).grant, 'refresh_token');
        historicalOrder = false; nativeScopes = SCOPES;
        const recent = await adapter.sync(b.session, b);
        assert.equal(recent.connected, true); assert.equal(recent.orderWindowDays, 60);
        assert.match(orderQueries.at(-1), /^created_at:>=.+ created_at:<=/);
        await authorize(b, appB); // Requested/token-only history is not a grant.
        assert.deepEqual((await current(b)).scopes, SCOPES);
        assert.equal((await adapter.status(b)).orderWindowDays, 60);
        assert.equal((await adapter.sales(b)).coverage.fullHistory, false);
      } finally { tokenScopes = SCOPES; nativeScopes = SCOPES; historicalOrder = false; }
    });
    await t.test('replaced pending states are superseded and wiped; failures after exchange preserve all active tokens and snapshots', async () => {
      await adapter.sync(a.session, a); const old = await current(a); const oldItems = (await adapter.orders(a)).items;
      const superseded = await begin(a, appC); const supersededGeneration = (await current(a)).generation;
      await begin(a, appC);
      await assert.rejects(adapter.callback({ method: 'GET' }, signed(a, superseded, appC), a.session), error => error.code === 'shopify_state_invalid');
      assert.equal((await pool.query('SELECT secret_ciphertext FROM mulch_shopify_app_credentials WHERE store_id=$1 AND generation=$2', [a.id, supersededGeneration])).rows[0].secret_ciphertext, null);
      for (const kind of ['exchange', 'scope', 'identity']) {
        const state = await begin(a, appC); failure = kind;
        await assert.rejects(adapter.callback({ method: 'GET' }, signed(a, state, appC), a.session), error => !error.message.includes('fixture-private'));
        failure = undefined; const latest = await current(a);
        for (const field of ['access_ciphertext', 'refresh_ciphertext', 'active_merchant_generation', 'snapshot_id']) assert.equal(latest[field], old[field]);
        assert.equal(latest.status, 'connected'); assert.deepEqual((await adapter.orders(a)).items, oldItems);
        await assert.rejects(adapter.callback({ method: 'GET' }, signed(a, state, appC), a.session), error => error.code === 'shopify_state_invalid');
      }
    });
    await t.test('refresh selects ACTIVE app even while another app is pending; promotion changes app only after verified callback', async () => {
      const pending = await begin(a, appC); const old = await current(a);
      await pool.query("UPDATE mulch_shopify_connections SET access_expires_at=now()-interval '1 second' WHERE store_id=$1", [a.id]);
      assert.equal((await adapter.sync(a.session, a)).sync.state, 'completed'); assert.deepEqual(calls.at(-1), { shop: a.shop_domain, clientId: appA.clientId, grant: 'refresh_token' });
      assert.equal((await current(a)).active_merchant_generation, old.active_merchant_generation);
      await adapter.callback({ method: 'GET' }, signed(a, pending, appC), a.session);
      const latest = await current(a); assert.notEqual(latest.active_merchant_generation, old.active_merchant_generation);
      const credential = (await pool.query('SELECT * FROM mulch_shopify_app_credentials WHERE store_id=$1 AND generation=$2', [a.id, latest.active_merchant_generation])).rows[0];
      assert.ok(decryptToken(key, latest.access_ciphertext, a.shop_domain, a.id, merchantUse(credential, 'access')).startsWith(`fixture-access-${appC.clientId}-`));
      assert.equal((await pool.query('SELECT secret_ciphertext FROM mulch_shopify_app_credentials WHERE store_id=$1 AND generation=$2', [a.id, old.active_merchant_generation])).rows[0].secret_ciphertext, null);
      assert.equal((await adapter.status(a)).merchantApp.clientId, appC.clientId);
    });
    await t.test('withVerifiedOwnership verifies exactly once, refreshes active credentials and exposes only locked identity/deadline', async () => {
      assert.equal(Object.isFrozen(adapter), true); let workCalls = 0;
      const work = async verified => {
        workCalls++; assert.deepEqual(Object.keys(verified).sort(), ['deadline', 'shop', 'shopId']);
        assert.equal(verified.shop, a.shop_domain); assert.equal(verified.shopId, a.shopId); assert.ok(verified.deadline > Date.now());
        await assert.rejects(begin(a), error => error.code === 'shopify_busy');
        return { sourceOnly: true };
      };
      let before = identityCalls;
      assert.deepEqual(await adapter.withVerifiedOwnership(a.session, a, work), { sourceOnly: true }); assert.equal(identityCalls - before, 1);
      await pool.query("UPDATE mulch_shopify_connections SET access_expires_at=now()-interval '1 second' WHERE store_id=$1", [a.id]); before = identityCalls;
      await adapter.withVerifiedOwnership(a.session, a, work); assert.equal(identityCalls - before, 1); assert.equal(calls.at(-1).clientId, appC.clientId); assert.equal(calls.at(-1).grant, 'refresh_token');
      failure = 'identity'; await assert.rejects(adapter.withVerifiedOwnership(a.session, a, work), error => error.code === 'shopify_identity_invalid'); failure = undefined;
      await pool.query('UPDATE mulch_entitlements SET active=false WHERE id=$1', [a.entitlementId]);
      await assert.rejects(adapter.withVerifiedOwnership(a.session, a, work), error => error.code === 'not_found'); await pool.query('UPDATE mulch_entitlements SET active=true WHERE id=$1', [a.entitlementId]);
      assert.equal(workCalls, 2);
    });
    await t.test('fresh paid session checks deny exchange and recheck after exchange without disabling active app', async () => {
      const old = await current(a); let state = await begin(a); const before = calls.length;
      await pool.query('UPDATE mulch_entitlements SET active=false WHERE id=$1', [a.entitlementId]);
      await assert.rejects(adapter.callback({ method: 'GET' }, signed(a, state, appC), a.session), error => error.code === 'not_found'); assert.equal(calls.length, before);
      assert.equal((await pool.query('SELECT used_at FROM mulch_shopify_oauth_states WHERE state_hash=$1', [digest(state)])).rows[0].used_at, null);
      assert.equal((await current(a)).access_ciphertext, old.access_ciphertext);
      await pool.query('UPDATE mulch_entitlements SET active=true WHERE id=$1', [a.entitlementId]);
      state = await begin(a); afterExchange = () => pool.query('UPDATE mulch_auth_sessions SET revoked_at=now() WHERE id=$1', [a.sessionId]);
      await assert.rejects(adapter.callback({ method: 'GET' }, signed(a, state, appC), a.session), error => error.code === 'unauthenticated'); afterExchange = undefined;
      await pool.query('UPDATE mulch_auth_sessions SET revoked_at=NULL WHERE id=$1', [a.sessionId]);
      assert.equal((await current(a)).access_ciphertext, old.access_ciphertext); assert.equal((await adapter.status(a)).connected, true);
    });
    await t.test('concurrent client ID ownership is won by exactly one tenant and cannot be reassigned', async () => {
      const app = { clientId: 'fixture-concurrent-client-0000', clientSecret: 'fixture-concurrent-secret-0000' };
      const results = await Promise.allSettled(tenants.slice(2).map(row => begin(row, app)));
      assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
      assert.equal(results.filter(result => result.status === 'rejected' && result.reason.code === 'shopify_app_binding_invalid').length, 1);
      const binding = (await pool.query('SELECT * FROM mulch_shopify_app_bindings WHERE client_id=$1', [app.clientId])).rows[0]; assert.ok(tenants.slice(2).some(row => row.id === binding.store_id));
    });
    await t.test('retired app and cross-tenant webhook signatures cannot revoke current app; inherited lock spans sync and uninstall', async () => {
      const before = await current(a);
      for (const app of [appA, appB]) await assert.rejects(adapter.webhook(delivery(a, app, 'app/uninstalled', { id: before.shop_id.split('/').at(-1) })), error => error.code === 'shopify_webhook_invalid');
      assert.equal((await current(a)).status, 'connected'); assert.equal((await adapter.status(b)).connected, true);
      let entered; let resume; const waiting = new Promise(resolve => { entered = resolve; }); const paused = new Promise(resolve => { resume = resolve; });
      duringProducts = async () => { entered(); await paused; }; const syncing = adapter.sync(a.session, a); await waiting;
      try { await assert.rejects(adapter.webhook(delivery(a, appC, 'app/uninstalled', { id: before.shop_id.split('/').at(-1) })), error => error.code === 'shopify_busy'); }
      finally { duringProducts = undefined; resume(); }
      assert.equal((await syncing).sync.state, 'completed');
    });
    await t.test('active signed privacy suppression and snapshot export survive uninstall, delayed privacy works, shop/redact wipes every secret', async () => {
      const payload = webhookPayload(a, { customer: { email: 'private@example.test' }, data_request: { id: '800001' }, orders_requested: [456] }); const id = randomUUID();
      assert.equal((await adapter.webhook(delivery(a, appC, 'customers/data_request', payload, id))).privacyState, 'pending_operator_action');
      assert.equal((await adapter.webhook(delivery(a, appC, 'customers/data_request', payload, id))).duplicate, true);
      const request = (await pool.query('SELECT * FROM mulch_shopify_privacy_requests WHERE store_id=$1', [a.id])).rows[0];
      assert.equal(decryptPrivacyExport(key, request.export_ciphertext, request, shopifyConfiguration(env)).orders.length, 1);
      await adapter.webhook(delivery(a, appC, 'customers/redact', webhookPayload(a, { customer: {}, orders_to_redact: [456] })));
      assert.equal((await adapter.orders(a)).items.length, 0); assert.equal((await adapter.sync(a.session, a)).sync.orders, 0);
      const pending = await begin(a); const uninstallId = randomUUID();
      await adapter.webhook(delivery(a, appC, 'app/uninstalled', { id: a.shopId.split('/').at(-1) }, uninstallId));
      assert.equal((await adapter.webhook(delivery(a, appC, 'app/uninstalled', { id: a.shopId.split('/').at(-1) }, uninstallId))).duplicate, true);
      assert.equal((await current(a)).access_ciphertext, null); assert.equal((await adapter.status(a)).merchantApp.saved, true);
      await assert.rejects(adapter.callback({ method: 'GET' }, signed(a, pending, appC), a.session), error => error.code === 'shopify_state_invalid');
      await adapter.webhook(delivery(a, appC, 'customers/data_request', webhookPayload(a, { customer: {}, data_request: { id: '800002' }, orders_requested: [456] })));
      await authorize(a, appC, undefined); assert.equal((await adapter.sync(a.session, a)).sync.orders, 0);
      const redactId = randomUUID(); await adapter.webhook(delivery(a, appC, 'shop/redact', webhookPayload(a), redactId));
      assert.equal((await adapter.webhook(delivery(a, appC, 'shop/redact', webhookPayload(a), redactId))).duplicate, true);
      await assert.rejects(adapter.webhook(delivery(a, appC, 'shop/redact', webhookPayload(a, { shop_id: '999999' }), redactId)), error => error.code === 'shopify_webhook_invalid');
      await assert.rejects(adapter.webhook(delivery(a, appC, 'customers/data_request', webhookPayload(a, { customer: {}, data_request: { id: '800003' }, orders_requested: [456] }))), error => error.code === 'shopify_webhook_invalid');
      assert.equal((await current(a)).status, 'redacted'); assert.equal((await adapter.status(a)).merchantApp.saved, false);
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM mulch_shopify_app_credentials WHERE store_id=$1 AND secret_ciphertext IS NOT NULL', [a.id])).rows[0].count, 0);
      const requests = (await pool.query('SELECT * FROM mulch_shopify_privacy_requests WHERE store_id=$1', [a.id])).rows;
      for (const request of requests) { assert.equal(request.export_ciphertext, null); assert.equal(request.status, 'pending_operator_action'); }
      assert.equal((await adapter.status(b)).connected, true);
      await assert.rejects(begin(a, appC), error => error.code === 'shopify_binding_invalid');
      await assert.rejects(begin(b, appA), error => error.code === 'shopify_app_binding_invalid');
    });
  } finally {
    // Permanent app bindings intentionally cannot be deleted/reassigned. The
    // explicitly isolated harness owns and destroys this entire disposable DB.
    afterExchange = undefined; duringProducts = undefined; await pool.end();
  }
});
