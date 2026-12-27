import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHmac } from 'node:crypto';
import { readFile, mkdtemp, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Readable } from 'node:stream';
import { createShopify } from '../src/shopify.js';
import { Models } from '../src/models.js';
import { TEST_SHOP, SCOPES, REQUESTED_SCOPES, opaque, digest, decryptToken } from '../src/shopify-security.js';
import { decryptPrivacyExport, suppressionHash } from '../src/shopify-privacy.js';

// Never infer permission from a database name. This suite opens no connection
// unless the parent explicitly confirms that it owns an isolated fixture DB.
const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(process.env.TEST_DATABASE_URL);
const connectionString = enabled ? process.env.TEST_DATABASE_URL : null;
if (connectionString && !['postgres:', 'postgresql:'].includes(new URL(connectionString).protocol)) throw new Error('An isolated PostgreSQL URL is required.');

test('Shopify adapter PostgreSQL: explicitly authorized isolated DB and native mocked provider only', { skip: !enabled }, async t => {
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString, max: 5, connectionTimeoutMillis: 3000 });
  const fixture = { APP_ORIGIN: 'https://mulch.example.test', SHOPIFY_SYNC_ENABLED: 'yes', SHOPIFY_ALLOWED_SHOPS: TEST_SHOP,
    MULCH_SHOPIFY_CLIENT_ID: 'fixture-client-id-00000000', MULCH_SHOPIFY_CLIENT_SECRET: 'fixture-client-secret-000000000000', MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64') };
  const userId = randomUUID(); const otherId = randomUUID(); const storeId = randomUUID(); const entitlementId = randomUUID(); const sessionId = randomUUID();
  const session = { user: { id: userId }, csrfToken: opaque() }; const webhookIds = []; let failProducts = false; let failExchange = false; let failScope = false; let revoked = false;
  let oauthCalls = 0; let refreshCalls = 0; let productCap = false; let productPage = 0; let afterExchange; let duringProducts;
  let nullFinancialStatus = false;
  let graphqlCalls = 0;
  let historyGrant = false;
  const key = Buffer.from(fixture.MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY, 'base64');
  const shopData = () => ({ shop: { id: 'gid://shopify/Shop/123', myshopifyDomain: TEST_SHOP }, currentAppInstallation: { accessScopes: (failScope ? ['read_products'] : historyGrant ? REQUESTED_SCOPES : SCOPES).map(handle => ({ handle })) } });
  const transport = {
    oauth: async (shop, body) => {
      assert.equal(shop, TEST_SHOP); assert.equal(body.client_id, fixture.MULCH_SHOPIFY_CLIENT_ID); oauthCalls++;
      if (failExchange) throw new Error('raw provider payload with fixture-private-access');
      if (body.grant_type === 'refresh_token') { refreshCalls++; assert.equal(body.refresh_token.startsWith('fixture-refresh-'), true); assert.equal('expiring' in body, false); }
      else { assert.equal(body.expiring, '1'); assert.equal(body.code, 'fixture-code'); }
      if (afterExchange) await afterExchange();
      return { access_token: `fixture-access-${oauthCalls}`, refresh_token: `fixture-refresh-${oauthCalls}`, expires_in: 3600, refresh_token_expires_in: 7776000, scope: (historyGrant ? REQUESTED_SCOPES : SCOPES).join(',') };
    },
    graphql: async ({ shop, accessToken, query, variables, apiVersion }) => {
      assert.equal(shop, TEST_SHOP); assert.equal(apiVersion, '2026-10'); assert.equal(accessToken.startsWith('fixture-access-'), true);
      graphqlCalls++;
      if (revoked) return { errors: { networkStatusCode: 401, message: 'fixture-private-access' } };
      if (query.includes('MulchShopIdentity')) return { data: shopData() };
      if (query.includes('MulchProducts')) {
        if (duringProducts) await duringProducts();
        if (failProducts) return { errors: [{ message: 'fixture-private-access' }] };
        const page = variables.after === null ? (productPage = 0) : ++productPage;
        const nodes = Array.from({ length: productCap ? 200 : 1 }, (_, i) => ({ id: `gid://shopify/Product/${page * 200 + i + 1}`, title: 'Fixture product', handle: 'fixture-product', status: 'ACTIVE', updatedAt: new Date().toISOString(), customer: 'must-drop-private' }));
        return { data: { products: { nodes, pageInfo: { hasNextPage: productCap, endCursor: `cursor-${page}` } } } };
      }
      if (query.includes('MulchOrders')) return { data: { orders: { nodes: [{ id: 'gid://shopify/Order/456', name: '#fixture-1001', createdAt: new Date(Date.now() - 10000).toISOString(), updatedAt: new Date().toISOString(), currencyCode: 'USD', displayFinancialStatus: nullFinancialStatus ? null : 'PAID', displayFulfillmentStatus: 'UNFULFILLED', customer: { email: 'private@example.test' },
        test: false, cancelledAt: null, totalReceivedSet: { shopMoney: { amount: '12.34', currencyCode: 'USD' } }, totalRefundedSet: { shopMoney: { amount: '0.00', currencyCode: 'USD' } },
        currentShippingPriceSet: { shopMoney: { amount: '0.00', currencyCode: 'USD' } }, currentTotalDiscountsSet: { shopMoney: { amount: '0.00', currencyCode: 'USD' } },
        currentTotalPriceSet: { shopMoney: { amount: '12.34', currencyCode: 'USD' } }, currentSubtotalPriceSet: { shopMoney: { amount: '11.00', currencyCode: 'USD' } }, currentTotalTaxSet: { shopMoney: { amount: '1.34', currencyCode: 'USD' } } }], pageInfo: { hasNextPage: false, endCursor: null } } } };
      throw new Error('Unexpected GraphQL query');
    },
  };
  const models = new Models(pool, {}); const adapter = createShopify({ pool, models, env: fixture, transport });
  const row = { id: storeId, owner_id: userId, shop_domain: TEST_SHOP };
  function signed(state, changes = {}) {
    const params = new URLSearchParams({ code: 'fixture-code', shop: TEST_SHOP, state, timestamp: String(Math.floor(Date.now() / 1000)), ...changes });
    const canonical = new URLSearchParams([...params].sort(([a], [b]) => a.localeCompare(b))).toString().replaceAll('+', '%20');
    params.set('hmac', createHmac('sha256', fixture.MULCH_SHOPIFY_CLIENT_SECRET).update(canonical).digest('hex'));
    return new URL(`${fixture.APP_ORIGIN}/api/shopify/callback?${params}`);
  }
  async function begin() { const result = await adapter.begin(session, row); assert.equal(result.state, 'authorization_pending'); const url = new URL(result.url); assert.equal(url.searchParams.get('redirect_uri'), `${fixture.APP_ORIGIN}/api/shopify/callback`); return url.searchParams.get('state'); }
  async function authorize() { return adapter.callback({ method: 'GET' }, signed(await begin()), session); }
  function delivery(topic, payload, id = randomUUID()) {
    webhookIds.push(id); const body = Buffer.from(JSON.stringify(payload)); const req = Readable.from([body]); req.method = 'POST';
    req.headers = { 'content-type': 'application/json', 'x-shopify-shop-domain': TEST_SHOP, 'x-shopify-topic': topic, 'x-shopify-webhook-id': id,
      'x-shopify-hmac-sha256': createHmac('sha256', fixture.MULCH_SHOPIFY_CLIENT_SECRET).update(body).digest('base64') }; req.rawHeaders = Object.entries(req.headers).flat(); return req;
  }
  const operator = args => promisify(execFile)(process.execPath, [fileURLToPath(new URL('../../tools/shopify-privacy.mjs', import.meta.url)), ...args], {
    // Explicit fixture-only environment: no inherited real application secrets.
    env: { DATABASE_URL: connectionString, PROCESS_SHOPIFY_PRIVACY: 'yes', MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY: fixture.MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY }, timeout: 10000, maxBuffer: 128 * 1024,
  });
  const operatorScope = request => ['--id', request.id, '--shop', TEST_SHOP, '--shop-id', request.shop_id, '--store', request.store_id || 'unbound'];
  try {
    // Require a clean test-shop slot; never overwrite another suite's fixtures.
    for (const relative of ['../migrations/000_auth.sql', '../migrations/001_entitlements.sql', '../../fee-service/migrations/001_fee_ledger.sql', '../migrations/002_app.sql', '../migrations/003_shopify.sql']) await pool.query(await readFile(new URL(relative, import.meta.url), 'utf8'));
    assert.equal((await pool.query('SELECT id FROM mulch_app_stores WHERE shop_domain=$1', [TEST_SHOP])).rows.length, 0, 'Isolated DB already contains a test-shop fixture; refusing to overwrite it.');
    for (const id of [userId, otherId]) await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,$2,'Shopify isolated fixture','email',now())", [id, `shopify-${id}@example.test`]);
    await pool.query("INSERT INTO mulch_auth_sessions(id,user_id,token_hash,csrf_token,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 hour')", [sessionId, userId, digest(opaque()), session.csrfToken]);
    await pool.query("INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,'Shopify fixture',$3,'US')", [storeId, userId, TEST_SHOP]);
    await pool.query(`INSERT INTO mulch_entitlements(id,user_id,provider_membership_id,provider_member_id,provider_user_id,provider_account_id,provider_variant_id,payment_id,plan,status,active,store_id,paid_until,verified_at,verification_expires_at)
      VALUES($1,$2,$3,'mbr_Fixture','usr_Fixture','biz_Fixture','plan_Fixture','pay_Fixture','standard','active',true,$4,now()+interval '30 days',now(),now()+interval '1 hour')`, [entitlementId, userId, `mem_${entitlementId}`, storeId]);
    await t.test('unbound signed data request queues an empty pending export, never claims fulfillment or selects a store', async () => {
      const ack = await adapter.webhook(delivery('customers/data_request', { shop_id: 123, shop_domain: TEST_SHOP, customer: { id: 999, email: 'private@example.test' }, data_request: { id: 900001 }, orders_requested: [456] }));
      assert.equal(ack.privacyState, 'pending_operator_action'); assert.equal('fulfilled' in ack, false);
      const request = (await pool.query("SELECT * FROM mulch_shopify_privacy_requests WHERE request_id='900001' AND webhook_id=ANY($1::text[])", [webhookIds])).rows[0];
      assert.equal(request.store_id, null); assert.equal(request.status, 'pending_operator_action'); assert.equal(request.export_order_count, 0);
      assert.deepEqual(decryptPrivacyExport(key, request.export_ciphertext, request).orders, []);
      const id = randomUUID();
      await assert.rejects(adapter.webhook(delivery('customers/redact', { shop_id: 123, shop_domain: TEST_SHOP, customer: {}, orders_to_redact: [456] }, id)), error => error.code === 'shopify_privacy_unavailable');
      assert.equal((await pool.query('SELECT webhook_id FROM mulch_shopify_webhook_receipts WHERE webhook_id=$1', [id])).rows.length, 0);
    });
    await t.test('begin state is hashed, 10-minute/session/tenant bound; changed session and other user fail before exchange', async () => {
      const state = await begin(); const stored = (await pool.query('SELECT * FROM mulch_shopify_oauth_states WHERE state_hash=$1', [digest(state)])).rows[0];
      assert.equal(stored.state_hash, digest(state)); assert.equal(stored.session_hash, digest(session.csrfToken)); assert.equal(stored.store_id, storeId);
      assert.equal(new Date(stored.expires_at).getTime() - new Date(stored.created_at).getTime() < 601000, true);
      for (const current of [{ ...session, csrfToken: opaque() }, { ...session, user: { id: otherId } }]) await assert.rejects(adapter.callback({ method: 'GET' }, signed(state), current), error => error.code === 'shopify_state_invalid');
      assert.equal(oauthCalls, 0); assert.equal((await pool.query('SELECT used_at FROM mulch_shopify_oauth_states WHERE state_hash=$1', [digest(state)])).rows[0].used_at, null);
    });
    await t.test('successful provider identity commits encrypted expiring pair once; replay denied', async () => {
      const state = await begin(); assert.deepEqual(await adapter.callback({ method: 'GET' }, signed(state), session), { storeId });
      const count = oauthCalls; await assert.rejects(adapter.callback({ method: 'GET' }, signed(state), session), error => error.code === 'shopify_state_invalid'); assert.equal(oauthCalls, count);
      const current = (await pool.query('SELECT * FROM mulch_shopify_connections WHERE store_id=$1', [storeId])).rows[0];
      assert.equal(current.shop_id, 'gid://shopify/Shop/123'); assert.equal(current.access_ciphertext.includes('fixture-access'), false);
      assert.equal(decryptToken(Buffer.from(fixture.MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY, 'base64'), current.refresh_ciphertext, TEST_SHOP, storeId, 'refresh'), `fixture-refresh-${oauthCalls}`);
      const publicStatus = await adapter.status(row); assert.equal(publicStatus.connected, true); assert.equal(JSON.stringify(publicStatus).includes('ciphertext'), false);
    });
    await t.test('expired state and unpaid pre-exchange binding deny provider calls; missing actual scopes cannot commit tokens', async () => {
      const expired = await begin(); const before = oauthCalls;
      await pool.query("UPDATE mulch_shopify_oauth_states SET expires_at=now()-interval '1 second' WHERE state_hash=$1", [digest(expired)]);
      await assert.rejects(adapter.callback({ method: 'GET' }, signed(expired), session), error => error.code === 'shopify_state_invalid'); assert.equal(oauthCalls, before);
      const unpaid = await begin();
      await pool.query('UPDATE mulch_entitlements SET active=false WHERE id=$1', [entitlementId]);
      await assert.rejects(adapter.callback({ method: 'GET' }, signed(unpaid), session), error => error.code === 'not_found'); assert.equal(oauthCalls, before);
      await pool.query('UPDATE mulch_entitlements SET active=true WHERE id=$1', [entitlementId]);
      const scope = await begin(); failScope = true;
      await assert.rejects(adapter.callback({ method: 'GET' }, signed(scope), session), error => error.code === 'shopify_scope_invalid'); failScope = false;
      assert.equal((await pool.query('SELECT access_ciphertext FROM mulch_shopify_connections WHERE store_id=$1', [storeId])).rows[0].access_ciphertext, null);
      await authorize();
    });
    await t.test('bounded snapshots publish real whitelisted products/orders separate from fee evidence', async () => {
      const result = await adapter.sync(session, row); assert.equal(result.sync.state, 'completed'); assert.equal(result.sync.products, 1); assert.equal(result.sync.orders, 1);
      const products = await adapter.products(row); const orders = await adapter.orders(row);
      assert.equal(products.items[0].source, 'shopify-read-only'); assert.equal(orders.items[0].currentTotalPrice.amount, '12.34'); assert.equal('grossMinor' in orders.items[0], false);
      assert.equal(JSON.stringify(orders).includes('private@example.test'), false); assert.equal(JSON.stringify(products).includes('must-drop-private'), false);
      assert.equal((await pool.query('SELECT COUNT(*)::int AS count FROM mulch_fee_attempts WHERE store_id=$1', [storeId])).rows[0].count, 0);
    });
    await t.test('sales summary uses the published owned snapshot; 60-second refresh coalesces without provider I/O', async () => {
      const before = graphqlCalls;
      const sales = await adapter.sales(row);
      assert.equal(sales.storeId, storeId); assert.equal(sales.source, 'shopify-read-only');
      assert.equal(sales.coverage.fullHistory, false); assert.equal(sales.summary.liveOrders, 1);
      assert.equal(sales.summary.currencies[0].received, '12.34'); assert.equal(sales.summary.currencies[0].netReceived, '12.34');
      assert.equal((await adapter.refreshSales(session, row)).sync.state, 'completed');
      assert.equal(graphqlCalls, before);
      await pool.query('UPDATE mulch_entitlements SET active=false WHERE id=$1', [entitlementId]);
      try { await assert.rejects(adapter.refreshSales(session, row), error => error.code === 'not_found'); }
      finally { await pool.query('UPDATE mulch_entitlements SET active=true WHERE id=$1', [entitlementId]); }
      await assert.rejects(adapter.refreshSales({ ...session, csrfToken: opaque() }, row), error => error.code === 'unauthenticated');
      assert.equal(graphqlCalls, before);
      await pool.query("UPDATE mulch_shopify_connections SET last_synced_at=now()-interval '61 seconds' WHERE store_id=$1", [storeId]);
      assert.equal((await adapter.refreshSales(session, row)).sync.state, 'completed');
      assert.equal(graphqlCalls > before, true);
    });
    await t.test('schema-valid null financial status publishes genuine product/order snapshot', async () => {
      nullFinancialStatus = true;
      try {
        const result = await adapter.sync(session, row); assert.equal(result.sync.state, 'completed'); assert.equal(result.sync.orders, 1); assert.equal(result.sync.products, 1);
        assert.equal((await adapter.orders(row)).items[0].displayFinancialStatus, null);
      } finally { nullFinancialStatus = false; }
    });
    await t.test('failed sync preserves old pointer/counts/last-completed rows and returns sanitized error state', async () => {
      const old = await adapter.products(row); failProducts = true;
      const result = await adapter.sync(session, row); assert.equal(result.sync.state, 'error'); assert.equal(result.sync.lastSyncedAt, old.sync.lastSyncedAt); assert.equal(result.sync.products, 1);
      assert.deepEqual((await adapter.products(row)).items, old.items); assert.equal(JSON.stringify(result).includes('fixture-private'), false); failProducts = false;
    });
    await t.test('access expiry uses serialized refresh grant and atomically rotates both ciphertexts', async () => {
      const old = (await pool.query('SELECT refresh_ciphertext FROM mulch_shopify_connections WHERE store_id=$1', [storeId])).rows[0];
      await pool.query("UPDATE mulch_shopify_connections SET access_expires_at=now()-interval '1 second' WHERE store_id=$1", [storeId]);
      assert.equal((await adapter.sync(session, row)).sync.state, 'completed'); assert.equal(refreshCalls, 1);
      assert.notEqual((await pool.query('SELECT refresh_ciphertext FROM mulch_shopify_connections WHERE store_id=$1', [storeId])).rows[0].refresh_ciphertext, old.refresh_ciphertext);
    });
    await t.test('legacy OAuth callback and rotating refresh retain actual historical grants, never requested-only history', async () => {
      try {
        historyGrant = true; await authorize();
        const status = await adapter.status(row);
        assert.deepEqual(status.scopes, REQUESTED_SCOPES); assert.equal(status.orderWindowDays, null);
        assert.equal(status.orderHistory, 'all-available');
        await pool.query("UPDATE mulch_shopify_connections SET access_expires_at=now()-interval '1 second' WHERE store_id=$1", [storeId]);
        const result = await adapter.sync(session, row);
        assert.equal(result.sync.state, 'completed'); assert.equal(result.orderWindowDays, null);
        assert.deepEqual(result.scopes, REQUESTED_SCOPES);
        assert.equal((await adapter.sales(row)).source, 'shopify-read-only');
      } finally { historyGrant = false; await authorize(); }
      assert.equal((await adapter.status(row)).orderWindowDays, 60);
    });
    await t.test('concurrent sync/uninstall retries cannot acknowledge or resurrect before tombstone commit', async () => {
      let entered; let resume; const waiting = new Promise(resolve => { entered = resolve; }); const paused = new Promise(resolve => { resume = resolve; });
      duringProducts = async () => { entered(); await paused; };
      const sync = adapter.sync(session, row); await waiting;
      try {
        await assert.rejects(adapter.sync(session, row), error => error.code === 'shopify_busy');
        await assert.rejects(adapter.webhook(delivery('app/uninstalled', { id: 123 })), error => error.code === 'shopify_busy');
      } finally { duringProducts = undefined; resume(); }
      assert.equal((await sync).sync.state, 'completed');
      const state = await begin(); const eventId = randomUUID();
      assert.equal((await adapter.webhook(delivery('app/uninstalled', { id: 123 }, eventId))).acknowledged, true);
      assert.equal((await adapter.webhook(delivery('app/uninstalled', { id: 123 }, eventId))).duplicate, true);
      await assert.rejects(adapter.callback({ method: 'GET' }, signed(state), session), error => error.code === 'shopify_state_invalid');
      const tombstone = (await pool.query('SELECT * FROM mulch_shopify_connections WHERE store_id=$1', [storeId])).rows[0];
      assert.equal(tombstone.status, 'uninstalled'); assert.equal(tombstone.access_ciphertext, null); assert.equal(tombstone.shop_id, 'gid://shopify/Shop/123'); assert.deepEqual((await adapter.products(row)).items, []);
      await authorize(); assert.equal((await adapter.status(row)).connected, true);
    });
    await t.test('5-page cap publishes honest partial snapshot, never an unlimited import', async () => {
      productCap = true; const result = await adapter.sync(session, row); productCap = false;
      assert.equal(result.sync.state, 'partial'); assert.equal(result.sync.truncated, true); assert.equal(result.sync.products, 1000); assert.equal((await adapter.products(row)).items.length, 1000);
    });
    await t.test('provider failure consumes state even when no token pair can be committed', async () => {
      const state = await begin(); failExchange = true;
      await assert.rejects(adapter.callback({ method: 'GET' }, signed(state), session), error => !error.message.includes('fixture-private'));
      failExchange = false; await assert.rejects(adapter.callback({ method: 'GET' }, signed(state), session), error => error.code === 'shopify_state_invalid');
    });
    await t.test('fresh session/paid locks after code exchange reject logout or entitlement expiry before commit', async () => {
      const state = await begin(); afterExchange = () => pool.query("UPDATE mulch_entitlements SET verification_expires_at=now()-interval '1 second' WHERE id=$1", [entitlementId]);
      await assert.rejects(adapter.callback({ method: 'GET' }, signed(state), session), error => error.code === 'not_found'); afterExchange = undefined;
      assert.equal((await pool.query('SELECT access_ciphertext FROM mulch_shopify_connections WHERE store_id=$1', [storeId])).rows[0].access_ciphertext, null);
      await pool.query("UPDATE mulch_entitlements SET verification_expires_at=now()+interval '1 hour' WHERE id=$1", [entitlementId]);
      const next = await begin(); afterExchange = () => pool.query('UPDATE mulch_auth_sessions SET revoked_at=now() WHERE id=$1', [sessionId]);
      await assert.rejects(adapter.callback({ method: 'GET' }, signed(next), session), error => error.code === 'unauthenticated'); afterExchange = undefined;
      await pool.query('UPDATE mulch_auth_sessions SET revoked_at=NULL WHERE id=$1', [sessionId]); await authorize();
    });
    await t.test('terminal GraphQL revocation clears tokens and does not fabricate an empty successful sync', async () => {
      revoked = true; const result = await adapter.sync(session, row); revoked = false;
      assert.equal(result.connected, false); assert.equal(result.status, 'reauthorization_required'); assert.equal(result.sync.state, 'error');
      assert.equal((await pool.query('SELECT refresh_ciphertext FROM mulch_shopify_connections WHERE store_id=$1', [storeId])).rows[0].refresh_ciphertext, null); await authorize();
    });
    await t.test('privacy deliveries and begin contend with sync without storing an early receipt', async () => {
      let entered; let resume; const waiting = new Promise(resolve => { entered = resolve; }); const paused = new Promise(resolve => { resume = resolve; });
      duringProducts = async () => { entered(); await paused; };
      const sync = adapter.sync(session, row); await waiting;
      const requestId = randomUUID(); const redactId = randomUUID();
      try {
        await assert.rejects(begin(), error => error.code === 'shopify_busy');
        await assert.rejects(adapter.webhook(delivery('customers/data_request', { shop_id: 123, shop_domain: TEST_SHOP, customer: {}, data_request: { id: 900003 }, orders_requested: [456] }, requestId)), error => error.code === 'shopify_busy');
        await assert.rejects(adapter.webhook(delivery('customers/redact', { shop_id: 123, shop_domain: TEST_SHOP, customer: {}, orders_to_redact: [456] }, redactId)), error => error.code === 'shopify_busy');
        assert.equal((await pool.query('SELECT webhook_id FROM mulch_shopify_webhook_receipts WHERE webhook_id=ANY($1::text[])', [[requestId, redactId]])).rows.length, 0);
      } finally { duringProducts = undefined; resume(); }
      assert.equal((await sync).sync.state, 'completed');
    });
    await t.test('nonempty data request queues only matching actual whitelisted snapshot with 30-day pending obligation and request idempotency', async () => {
      const current = (await pool.query('SELECT * FROM mulch_shopify_connections WHERE store_id=$1', [storeId])).rows[0];
      const data = (await adapter.orders(row)).items[0];
      const second = { ...data, id: 'gid://shopify/Order/457', name: '#fixture-1002' };
      await pool.query('INSERT INTO mulch_shopify_orders(store_id,snapshot_id,id,data) VALUES($1,$2,$3,$4)', [storeId, current.snapshot_id, second.id, JSON.stringify(second)]);
      await pool.query('UPDATE mulch_shopify_connections SET order_count=2 WHERE store_id=$1', [storeId]);
      await pool.query('INSERT INTO mulch_shopify_orders(store_id,snapshot_id,id,data) SELECT store_id,$2,id,data FROM mulch_shopify_orders WHERE store_id=$1 AND snapshot_id=$3', [storeId, randomUUID(), current.snapshot_id]);
      const id = randomUUID();
      const payload = { shop_id: 123, shop_domain: TEST_SHOP, customer: { id: 1, email: 'private@example.test', phone: 'private phone', first_name: 'Private customer' }, data_request: { id: '900002' }, orders_requested: [456, '457', 888] };
      const ack = await adapter.webhook(delivery('customers/data_request', payload, id));
      assert.equal(ack.privacyState, 'pending_operator_action'); assert.equal(ack.directCustomerIdentifiersCollected, false); assert.equal(JSON.stringify(ack).includes('private'), false);
      assert.equal((await adapter.webhook(delivery('customers/data_request', payload, id))).duplicate, true);
      await adapter.webhook(delivery('customers/data_request', payload));
      const requests = (await pool.query("SELECT * FROM mulch_shopify_privacy_requests WHERE store_id=$1 AND request_id='900002'", [storeId])).rows;
      assert.equal(requests.length, 1); const request = requests[0];
      assert.equal(request.status, 'pending_operator_action'); assert.equal(request.fulfilled_at, null); assert.equal(request.export_order_count, 2); assert.equal(request.webhook_id, id);
      assert.equal(Math.abs(new Date(request.deadline_at) - new Date(request.received_at) - 30 * 86400000) < 1000, true);
      assert.deepEqual(request.requested_order_ids, ['gid://shopify/Order/456', 'gid://shopify/Order/457', 'gid://shopify/Order/888']);
      const exported = decryptPrivacyExport(key, request.export_ciphertext, request);
      assert.equal(exported.source, 'shopify-read-only'); assert.equal(exported.storeId, storeId); assert.equal(exported.shopId, current.shop_id); assert.equal(exported.requestId, '900002'); assert.equal(exported.snapshotId, current.snapshot_id);
      assert.equal(exported.orders.length, 2); assert.equal(exported.orders[0].currentTotalPrice.amount, '12.34');
      assert.equal(JSON.stringify(request).includes('private@example.test'), false); assert.equal(JSON.stringify(exported).includes('Private customer'), false);
      for (const item of exported.orders) for (const field of ['customer', 'email', 'phone', 'first_name', 'body', 'payload']) assert.equal(field in item, false);
      const conflictId = randomUUID();
      await assert.rejects(adapter.webhook(delivery('customers/data_request', { ...payload, orders_requested: [456] }, conflictId)), error => error.code === 'shopify_webhook_invalid');
      assert.equal((await pool.query('SELECT webhook_id FROM mulch_shopify_webhook_receipts WHERE webhook_id=$1', [conflictId])).rows.length, 0);
      await assert.rejects(adapter.webhook(delivery('customers/data_request', { ...payload, orders_requested: [456] }, id)), error => error.code === 'shopify_webhook_invalid');
    });
    await t.test('privileged operator helper lists metadata and exports exact snapshot into an exclusive 0600 file without marking fulfilled', async () => {
      const request = (await pool.query("SELECT * FROM mulch_shopify_privacy_requests WHERE store_id=$1 AND request_id='900002'", [storeId])).rows[0];
      const listed = JSON.parse((await operator(['pending'])).stdout);
      assert.equal(listed.pending.some(item => item.id === request.id), true);
      assert.equal(JSON.stringify(listed).includes('gid://shopify/Order/'), false); assert.equal(JSON.stringify(listed).includes('export_ciphertext'), false); assert.equal(JSON.stringify(listed).includes('private@example.test'), false);
      const directory = await mkdtemp(join(tmpdir(), 'mulch-shopify-privacy-fixture-')); const output = join(directory, 'export.json');
      try {
        await assert.rejects(operator(['export', ...operatorScope({ ...request, store_id: randomUUID() }), '--output', output]));
        await operator(['export', ...operatorScope(request), '--output', output]);
        assert.equal((await stat(output)).mode & 0o777, 0o600);
        const exported = JSON.parse(await readFile(output, 'utf8')); assert.equal(exported.orders.length, 2); assert.equal(exported.storeId, storeId); assert.equal(exported.requestId, '900002');
        await assert.rejects(operator(['export', ...operatorScope(request), '--output', output]));
        await assert.rejects(operator(['fulfill', ...operatorScope(request)]));
        assert.equal((await pool.query('SELECT status FROM mulch_shopify_privacy_requests WHERE id=$1', [request.id])).rows[0].status, 'pending_operator_action');
      } finally { await rm(directory, { recursive: true, force: true }); }
    });
    await t.test('customer erasure removes matching orders in every version and every queued export; duplicates cannot recreate copies', async () => {
      const id = randomUUID(); const payload = { shop_id: 123, shop_domain: TEST_SHOP, customer: { id: 1, email: 'private@example.test' }, orders_to_redact: [456] };
      const previous = await adapter.status(row);
      assert.equal((await adapter.webhook(delivery('customers/redact', payload, id))).acknowledged, true);
      assert.equal((await adapter.webhook(delivery('customers/redact', payload, id))).duplicate, true);
      await adapter.webhook(delivery('customers/redact', payload));
      assert.equal((await pool.query("SELECT count(*)::int AS count FROM mulch_shopify_orders WHERE store_id=$1 AND id='gid://shopify/Order/456'", [storeId])).rows[0].count, 0);
      assert.equal((await pool.query("SELECT count(*)::int AS count FROM mulch_shopify_orders WHERE store_id=$1 AND id='gid://shopify/Order/457'", [storeId])).rows[0].count, 2);
      assert.equal((await adapter.status(row)).sync.orders, 1); assert.equal((await adapter.status(row)).sync.lastSyncedAt, previous.sync.lastSyncedAt);
      const suppressed = (await pool.query('SELECT * FROM mulch_shopify_order_suppressions WHERE store_id=$1', [storeId])).rows;
      assert.equal(suppressed.length, 1); assert.equal(suppressed[0].order_hash, suppressionHash(key, TEST_SHOP, storeId, 'gid://shopify/Order/456')); assert.equal(JSON.stringify(suppressed).includes('gid://'), false);
      const requests = (await pool.query('SELECT * FROM mulch_shopify_privacy_requests WHERE webhook_id=ANY($1::text[]) ORDER BY request_id', [webhookIds])).rows;
      for (const request of requests) {
        assert.equal(request.requested_order_ids.includes('gid://shopify/Order/456'), false);
        assert.equal(decryptPrivacyExport(key, request.export_ciphertext, request).orders.some(order => order.id === 'gid://shopify/Order/456'), false);
        assert.equal(request.status, 'pending_operator_action');
      }
      const preserved = requests.find(request => request.request_id === '900002'); assert.equal(preserved.export_order_count, 1);
      await adapter.webhook(delivery('customers/data_request', { shop_id: 123, shop_domain: TEST_SHOP, customer: {}, data_request: { id: 900002 }, orders_requested: [456, 457, 888] }));
      const retried = (await pool.query('SELECT * FROM mulch_shopify_privacy_requests WHERE id=$1', [preserved.id])).rows[0];
      assert.equal(retried.export_ciphertext, preserved.export_ciphertext); assert.equal(retried.export_order_count, 1);
      productCap = true;
      try { const sync = await adapter.sync(session, row); assert.equal(sync.sync.state, 'partial'); assert.equal(sync.sync.truncated, true); assert.equal(sync.sync.orders, 0); } finally { productCap = false; }
      assert.deepEqual((await adapter.orders(row)).items, []);
    });
    await t.test('uninstall and same-tenant reconnect preserve suppression and pending exports; shop redaction terminally purges all copies without false fulfillment', async () => {
      await adapter.webhook(delivery('app/uninstalled', { id: 123 }));
      assert.equal((await pool.query('SELECT order_hash FROM mulch_shopify_order_suppressions WHERE store_id=$1', [storeId])).rows.length, 1);
      assert.equal((await pool.query("SELECT export_order_count FROM mulch_shopify_privacy_requests WHERE store_id=$1 AND request_id='900002'", [storeId])).rows[0].export_order_count, 1);
      await authorize(); const sync = await adapter.sync(session, row); assert.equal(sync.sync.state, 'completed'); assert.equal(sync.sync.orders, 0); assert.deepEqual((await adapter.orders(row)).items, []);
      await assert.rejects(adapter.webhook(delivery('shop/redact', { shop_id: 999, shop_domain: TEST_SHOP })), error => error.code === 'shopify_webhook_invalid');
      const id = randomUUID(); await adapter.webhook(delivery('shop/redact', { shop_id: 123, shop_domain: TEST_SHOP }, id));
      assert.equal((await adapter.webhook(delivery('shop/redact', { shop_id: 123, shop_domain: TEST_SHOP }, id))).duplicate, true);
      const final = (await pool.query('SELECT * FROM mulch_shopify_connections WHERE store_id=$1', [storeId])).rows[0];
      assert.equal(final.status, 'redacted'); assert.equal(final.shop_id, 'gid://shopify/Shop/123'); assert.equal(final.refresh_ciphertext, null); assert.equal(final.access_ciphertext, null); assert.equal(final.snapshot_id, null);
      for (const table of ['mulch_shopify_products', 'mulch_shopify_orders', 'mulch_shopify_oauth_states', 'mulch_shopify_order_suppressions']) assert.equal((await pool.query(`SELECT count(*)::int AS count FROM ${table} WHERE store_id=$1`, [storeId])).rows[0].count, 0);
      const requests = (await pool.query('SELECT * FROM mulch_shopify_privacy_requests WHERE webhook_id=ANY($1::text[])', [webhookIds])).rows;
      assert.equal(requests.length, 2);
      for (const request of requests) { assert.equal(request.export_ciphertext, null); assert.deepEqual(request.requested_order_ids, []); assert.equal(request.export_order_count, 0); assert.notEqual(request.purged_at, null); assert.equal(request.status, 'pending_operator_action'); assert.equal(request.fulfilled_at, null); }
      assert.deepEqual((await adapter.orders(row)).items, []); await assert.rejects(begin(), error => error.code === 'shopify_binding_invalid');
      await assert.rejects(models.storeRow(otherId, storeId), error => error.code === 'not_found');
      assert.equal((await pool.query('SELECT * FROM mulch_shopify_webhook_receipts WHERE webhook_id=ANY($1::text[])', [webhookIds])).rows.every(receipt => !('data' in receipt) && !('body' in receipt)), true);
    });
    await t.test('only explicit operator delivery confirmation closes a purged pending request; it never recreates export copies', async () => {
      const request = (await pool.query("SELECT * FROM mulch_shopify_privacy_requests WHERE request_id='900001' AND webhook_id=ANY($1::text[])", [webhookIds])).rows[0];
      await operator(['fulfill', ...operatorScope(request), '--delivery-confirmed']);
      const fulfilled = (await pool.query('SELECT * FROM mulch_shopify_privacy_requests WHERE id=$1', [request.id])).rows[0];
      assert.equal(fulfilled.status, 'fulfilled'); assert.notEqual(fulfilled.fulfilled_at, null); assert.equal(fulfilled.export_ciphertext, null); assert.deepEqual(fulfilled.requested_order_ids, []);
      const ack = await adapter.webhook(delivery('customers/data_request', { shop_id: 123, shop_domain: TEST_SHOP, customer: {}, data_request: { id: 900001 }, orders_requested: [456] }));
      assert.equal(ack.acknowledged, true); assert.equal('privacyState' in ack, false);
      assert.equal((await pool.query('SELECT status,export_ciphertext FROM mulch_shopify_privacy_requests WHERE id=$1', [request.id])).rows[0].status, 'fulfilled');
      assert.equal((await pool.query('SELECT status,export_ciphertext FROM mulch_shopify_privacy_requests WHERE id=$1', [request.id])).rows[0].export_ciphertext, null);
    });
  } finally {
    // Only this suite's random fixture rows. Never TRUNCATE/drop/schema-delete.
    afterExchange = undefined; duringProducts = undefined;
    await pool.query('DELETE FROM mulch_shopify_privacy_requests WHERE store_id=$1 OR webhook_id=ANY($2::text[])', [storeId, webhookIds]).catch(() => {});
    await pool.query('DELETE FROM mulch_shopify_order_suppressions WHERE store_id=$1', [storeId]).catch(() => {});
    for (const table of ['mulch_shopify_products', 'mulch_shopify_orders', 'mulch_shopify_oauth_states']) await pool.query(`DELETE FROM ${table} WHERE store_id=$1`, [storeId]).catch(() => {});
    await pool.query('DELETE FROM mulch_shopify_connections WHERE store_id=$1', [storeId]).catch(() => {});
    await pool.query('DELETE FROM mulch_shopify_webhook_receipts WHERE webhook_id=ANY($1::text[])', [webhookIds]).catch(() => {});
    await pool.query('DELETE FROM mulch_entitlements WHERE id=$1', [entitlementId]).catch(() => {});
    await pool.query('DELETE FROM mulch_app_stores WHERE id=$1', [storeId]).catch(() => {});
    await pool.query('DELETE FROM mulch_auth_sessions WHERE id=$1', [sessionId]).catch(() => {});
    await pool.query('DELETE FROM mulch_users WHERE id=ANY($1::uuid[])', [[userId, otherId]]).catch(() => {});
    await pool.end();
  }
});
