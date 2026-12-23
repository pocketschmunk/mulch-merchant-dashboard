import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { createShopify } from '../src/shopify.js';
import { fail } from '../src/security.js';
import { shopifyConfiguration, opaque, digest, encryptToken, decryptToken } from '../src/shopify-security.js';
import { merchantUse } from '../src/shopify-merchant-apps.js';
import { ORDER_DATA_ACCESS_MESSAGE, PAID_SCOPE_MESSAGE } from '../src/shopify-provider.js';
import { USER, withServer } from './api-fixtures.mjs';

// A deliberately narrow SQL fixture for the real adapter; no provider or DB I/O.
function fixture(paidScopes = false) {
  const env = { APP_ORIGIN: 'https://merchant.example.test', SHOPIFY_MERCHANT_APPS_ENABLED: 'yes', SHOPIFY_SYNC_ENABLED: 'yes',
    SHOPIFY_ALLOWED_SHOPS: 'paid-owned', MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    ...(paidScopes ? { MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED: 'true' } : {}) };
  const config = shopifyConfiguration(env);
  const row = { id: randomUUID(), owner_id: USER.id, shop_domain: 'onboarding-fixture.myshopify.com' };
  const session = { user: USER, csrfToken: opaque() };
  const app = { clientId: 'fixture-public-client-1111', clientSecret: 'fixture-private-secret-1111' };
  const otherApp = { clientId: 'fixture-public-client-2222', clientSecret: 'fixture-private-secret-2222' };
  const knownApps = new Map([app, otherApp].map(value => [value.clientId, value.clientSecret]));
  const sessions = new Map([[session.csrfToken, USER.id]]);
  let data = { current: null, states: new Map(), credentials: new Map(), bindings: new Map(), products: [], orders: [] };
  let savedTx; let busy = false; let paid = true; let orderFailure; let exchanges = 0; let refreshes = 0;
  const events = [];
  const current = () => {
    if (!data.current) return;
    const active = data.credentials.get(data.current.active_merchant_generation);
    return { ...data.current, merchant_client_id: active?.client_id, merchant_secret_ciphertext: active?.secret_ciphertext };
  };
  const rows = values => ({ rows: values });
  async function query(sql, args = []) {
    if (sql === 'BEGIN') { assert.equal(savedTx, undefined); savedTx = structuredClone(data); return rows([]); }
    if (sql === 'COMMIT') { savedTx = undefined; return rows([]); }
    if (sql === 'ROLLBACK') { if (savedTx) data = savedTx; savedTx = undefined; return rows([]); }
    if (/^SET LOCAL/.test(sql)) return rows([]);
    if (sql.includes('pg_try_advisory_lock')) { const acquired = !busy; if (acquired) busy = true; return rows([{ acquired }]); }
    if (sql.includes('pg_advisory_unlock')) { busy = false; return rows([]); }
    if (sql.includes('AS inherited')) return rows([{ ready: true, inherited: true }]);
    if (sql.includes('LIMIT 0')) return rows([]);
    if (sql.includes('FROM mulch_auth_sessions')) return rows(sessions.get(args[1]) === args[0] ? [{ id: randomUUID(), expires_at: new Date(Date.now() + 3600000) }] : []);
    if (sql.includes('SELECT c.*,a.client_id')) return rows(current() && args[0] === row.id ? [current()] : []);
    if (sql.includes('SELECT s.*,a.client_id')) {
      assert.match(sql, /a\.generation=s\.generation AND a\.owner_id=s\.user_id AND a\.shop_domain=s\.shop_domain/);
      assert.match(sql, /s\.used_at IS NULL AND s\.expires_at>clock_timestamp\(\) AND a\.secret_ciphertext IS NOT NULL/);
      const draft = sql.includes('WHERE s.store_id=$1');
      if (draft) assert.match(sql, /JOIN mulch_shopify_app_bindings b/);
      const found = [...data.states.values()].filter(state => {
        const credential = data.credentials.get(state.generation);
        const binding = credential && data.bindings.get(credential.client_id);
        return (draft ? state.store_id === args[0] && state.generation === args[4] : state.state_hash === args[0])
          && state.user_id === args[1] && state.session_hash === args[2] && state.shop_domain === args[3]
          && !state.used_at && state.expires_at > Date.now() && credential?.secret_ciphertext
          && credential.store_id === state.store_id && credential.owner_id === state.user_id && credential.shop_domain === state.shop_domain
          && (!draft || binding?.store_id === state.store_id && binding.owner_id === state.user_id && binding.shop_domain === state.shop_domain);
      }).map(state => ({ ...state, ...data.credentials.get(state.generation) }));
      return rows(found);
    }
    if (sql.includes('INSERT INTO mulch_shopify_connections')) {
      data.current = data.current ? { ...data.current, generation: data.current.generation + 1,
        status: data.current.status === 'connected' ? 'connected' : 'authorization_pending' } : {
        store_id: args[0], owner_id: args[1], shop_domain: args[2], generation: 1, active_merchant_generation: null,
        status: 'authorization_pending', sync_state: 'never', product_count: 0, order_count: 0,
      };
      return rows([]);
    }
    if (sql.includes('INSERT INTO mulch_shopify_app_bindings')) {
      if (!data.bindings.has(args[0])) data.bindings.set(args[0], { client_id: args[0], store_id: args[1], owner_id: args[2], shop_domain: args[3] });
      return rows([]);
    }
    if (sql.includes('SELECT * FROM mulch_shopify_app_bindings')) return rows(data.bindings.has(args[0]) ? [data.bindings.get(args[0])] : []);
    if (sql.includes('INSERT INTO mulch_shopify_app_credentials')) {
      assert.equal(data.credentials.has(args[1]), false);
      data.credentials.set(args[1], { store_id: args[0], generation: args[1], client_id: args[2], owner_id: args[3], shop_domain: args[4], secret_ciphertext: args[5] });
      return rows([]);
    }
    if (sql.includes('UPDATE mulch_shopify_app_credentials')) {
      for (const credential of data.credentials.values()) {
        if (credential.store_id !== args[0]) continue;
        const wipe = sql.includes('generation<>$2') ? credential.generation !== args[1] && credential.generation !== args[2]
          : sql.includes('a.generation=$2') ? credential.generation === args[1] && credential.generation !== data.current.active_merchant_generation : true;
        if (wipe) credential.secret_ciphertext = null;
      }
      return rows([]);
    }
    if (sql.includes('INSERT INTO mulch_shopify_oauth_states')) {
      data.states.set(args[0], { state_hash: args[0], user_id: args[1], session_hash: args[2], store_id: args[3], shop_domain: args[4], generation: args[5], expires_at: Date.now() + 600000, used_at: null });
      return rows([]);
    }
    if (sql.includes('UPDATE mulch_shopify_oauth_states')) {
      if (sql.includes('WHERE state_hash=$1')) {
        const state = data.states.get(args[0]);
        if (!state || state.used_at || state.expires_at <= Date.now() || state.user_id !== args[1] || state.session_hash !== args[2] || state.shop_domain !== args[3] || state.generation !== args[4]) return rows([]);
        events.push('consume'); state.used_at = Date.now(); return rows([{ state_hash: state.state_hash }]);
      }
      for (const state of data.states.values()) if (state.store_id === args[0] && !state.used_at) state.used_at = Date.now();
      return rows([]);
    }
    if (sql.includes('DELETE FROM mulch_shopify_oauth_states')) return rows([]);
    if (sql.includes('SELECT store_id,owner_id FROM mulch_shopify_connections')) return rows(data.current.shop_id === args[0] ? [data.current] : []);
    if (sql.includes("SET shop_id=$2,status='connected'")) {
      Object.assign(data.current, { shop_id: args[1], status: 'connected', access_ciphertext: args[2], refresh_ciphertext: args[3], access_expires_at: args[4], refresh_expires_at: args[5], scopes: args[6], active_merchant_generation: args[8] });
      return rows([]);
    }
    if (sql.includes("SET sync_state='running'")) { Object.assign(data.current, { sync_state: 'running', sync_started_at: new Date(), sync_message: null }); return rows([]); }
    if (sql.includes('FROM mulch_shopify_order_suppressions')) return rows([]);
    if (/INSERT INTO mulch_shopify_(products|orders)\(/.test(sql)) { data[sql.includes('mulch_shopify_products') ? 'products' : 'orders'] = JSON.parse(args[2]); return rows([]); }
    if (sql.includes('SET snapshot_id=$2')) {
      Object.assign(data.current, { snapshot_id: args[1], sync_state: args[2], last_synced_at: new Date(), product_count: args[3], order_count: args[4], truncated: args[5], sync_message: args[6] }); return rows([]);
    }
    if (/DELETE FROM mulch_shopify_(products|orders)/.test(sql)) return rows([]);
    if (sql.includes("SET sync_state='error'")) { Object.assign(data.current, { sync_state: 'error', sync_message: args[1] }); return rows([]); }
    if (sql.includes("SET status='reauthorization_required'")) {
      Object.assign(data.current, { status: 'reauthorization_required', generation: data.current.generation + 1, access_ciphertext: null, refresh_ciphertext: null,
        access_expires_at: null, refresh_expires_at: null, sync_state: 'error', sync_message: args[1] }); return rows([]);
    }
    throw new Error(`Unexpected test SQL: ${sql}`);
  }
  const pool = { query, connect: async () => ({ query, release() {} }) };
  const models = { storeRow: async (owner, store) => {
    if (!paid || owner !== row.owner_id || store !== row.id) fail('not_found', 'Paid-owned store not found.', 404);
    return row;
  } };
  const transport = {
    oauth: async (_shop, body) => {
      exchanges++; events.push('exchange'); assert.equal(body.client_secret, knownApps.get(body.client_id));
      return { access_token: 'fixture-access-token', refresh_token: 'fixture-refresh-token', expires_in: 3600, refresh_token_expires_in: 7776000, scope: config.scopes.join(',') };
    },
    graphql: async ({ query }) => {
      if (query.includes('MulchShopIdentity')) return { data: { shop: { id: 'gid://shopify/Shop/123', myshopifyDomain: row.shop_domain }, currentAppInstallation: { accessScopes: config.scopes.map(handle => ({ handle })) } } };
      if (query.includes('MulchProducts')) return { data: { products: { nodes: [{ id: 'gid://shopify/Product/1', title: 'Actual fixture product', handle: 'fixture', status: 'ACTIVE', updatedAt: new Date().toISOString() }], pageInfo: { hasNextPage: false } } } };
      if (query.includes('MulchOrders')) {
        if (orderFailure) return { errors: [{ path: ['orders'], extensions: { code: 'ACCESS_DENIED' }, message: orderFailure }] };
        const money = { shopMoney: { amount: '12.34', currencyCode: 'USD' } };
        return { data: { orders: { nodes: [{ id: 'gid://shopify/Order/1', name: '#fixture', createdAt: new Date(Date.now() - 10000).toISOString(), updatedAt: new Date().toISOString(), currencyCode: 'USD', displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED', currentTotalPriceSet: money, currentSubtotalPriceSet: money, currentTotalTaxSet: money }], pageInfo: { hasNextPage: false } } } };
      }
      throw new Error('Unexpected synthetic query');
    },
  };
  const adapter = createShopify({ pool, models, env, transport });
  const begin = async (input, activeSession = session, store = row) => new URL((await adapter.begin(activeSession, store, input)).url);
  const signed = (state, credentials = app) => {
    const fields = new URLSearchParams({ shop: row.shop_domain, code: 'fixture-code', state, timestamp: String(Math.floor(Date.now() / 1000)) });
    fields.set('hmac', createHmac('sha256', credentials.clientSecret).update(new URLSearchParams([...fields].sort(([a], [b]) => a.localeCompare(b))).toString().replaceAll('+', '%20')).digest('hex'));
    return new URL(`${env.APP_ORIGIN}/api/shopify/callback?${fields}`);
  };
  const refresh = async () => { refreshes++; events.push('refresh'); assert.equal([...data.states.values()].filter(state => !state.used_at).length, 1); return { hasAccess: paid }; };
  return { env, config, row, session, sessions, app, otherApp, adapter, pool, events, begin, signed, refresh,
    data: () => data, current, counts: () => ({ exchanges, refreshes }), setPaid: value => { paid = value; }, setOrderFailure: value => { orderFailure = value; } };
}

test('real merchant callback HTTP path authenticates pending state/HMAC before refresh, then fresh paid access before consumption/exchange', async () => {
  const f = fixture(); const state = (await f.begin(f.app)).searchParams.get('state');
  const entitlements = { access: async () => ({ hasAccess: true }), refresh: f.refresh };
  const auth = { configured: true, session: async req => req.headers['x-test-auth'] === 'yes' ? f.session : null, verifyCsrf: () => true, handle: async () => false };
  await withServer(async (request, server) => {
    const path = url => `${url.pathname}${url.search}`;
    assert.equal((await request(path(f.signed(opaque())))).data.error, 'shopify_state_invalid');
    assert.equal((await request(path(f.signed(state, f.otherApp)))).data.error, 'shopify_callback_invalid');
    assert.deepEqual(f.counts(), { exchanges: 0, refreshes: 0 });
    const expires = f.data().states.get(digest(state)).expires_at;
    f.data().states.get(digest(state)).expires_at = Date.now() - 1;
    assert.equal((await request(path(f.signed(state)))).data.error, 'shopify_state_invalid');
    f.data().states.get(digest(state)).expires_at = expires;
    f.sessions.delete(f.session.csrfToken);
    assert.equal((await request(path(f.signed(state)))).data.error, 'unauthenticated');
    f.sessions.set(f.session.csrfToken, USER.id);
    assert.deepEqual(f.counts(), { exchanges: 0, refreshes: 0 });
    f.setPaid(false);
    const unpaid = await request(path(f.signed(state))); assert.equal(unpaid.status, 402); assert.equal(unpaid.data.error, 'subscription_required');
    assert.equal(f.data().states.get(digest(state)).used_at, null); assert.deepEqual(f.counts(), { exchanges: 0, refreshes: 1 });
    f.setPaid(true);
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path(f.signed(state))}`, { headers: { 'x-test-auth': 'yes' }, redirect: 'manual' });
    assert.equal(response.status, 303); assert.equal(response.headers.get('location'), '/dashboard/settings/shopify');
    assert.deepEqual(f.events, ['refresh', 'refresh', 'consume', 'exchange']);
    assert.equal((await request(path(f.signed(state)))).data.error, 'shopify_state_invalid');
    assert.deepEqual(f.counts(), { exchanges: 1, refreshes: 2 });
  }, { pool: f.pool, env: f.env, shopify: f.adapter, auth, entitlements });
  assert.equal((await f.adapter.status(f.row)).connected, true);
});

test('a successful refresh hook cannot substitute for durable fresh paid store binding or consume an unpaid state', async () => {
  const f = fixture(); const state = (await f.begin(f.app)).searchParams.get('state'); f.setPaid(false);
  await assert.rejects(f.adapter.callback({ method: 'GET' }, f.signed(state), f.session, async () => ({ hasAccess: true })), error => error.code === 'not_found');
  assert.equal(f.data().states.get(digest(state)).used_at, null); assert.equal(f.counts().exchanges, 0);
});

test('unfinished first OAuth draft retries re-encrypt for the new generation, supersede history and never expose or activate a secret', async () => {
  const f = fixture(); const first = (await f.begin(f.app)).searchParams.get('state'); const old = { ...f.data().credentials.get(1) };
  const before = await f.adapter.status(f.row); assert.equal(before.connected, false); assert.equal(before.merchantApp.saved, false);
  assert.doesNotMatch(JSON.stringify(before), /fixture-private|secret|ciphertext/);
  await assert.rejects(f.adapter.sync(f.session, f.row), error => error.code === 'shopify_reauthorization_required');
  assert.equal(f.counts().exchanges, 0);
  const second = (await f.begin()).searchParams.get('state');
  assert.notEqual(first, second); assert.equal(f.current().generation, 2); assert.equal(f.current().active_merchant_generation, null);
  assert.equal(f.data().credentials.get(1).secret_ciphertext, null); assert.ok(f.data().states.get(digest(first)).used_at);
  const latest = f.data().credentials.get(2); assert.notEqual(latest.secret_ciphertext, old.secret_ciphertext);
  assert.equal(decryptToken(f.config.key, latest.secret_ciphertext, f.row.shop_domain, f.row.id, merchantUse(latest, 'client-secret')), f.app.clientSecret);
  assert.throws(() => decryptToken(f.config.key, latest.secret_ciphertext, f.row.shop_domain, f.row.id, merchantUse(old, 'client-secret')));
  await assert.rejects(f.adapter.callback({ method: 'GET' }, f.signed(first), f.session), error => error.code === 'shopify_state_invalid');
  await f.adapter.callback({ method: 'GET' }, f.signed(second), f.session);
  const active = { ...f.current() }; const pending = (await f.begin(f.otherApp)).searchParams.get('state');
  assert.equal((await f.adapter.status(f.row)).merchantApp.clientId, f.app.clientId);
  const activeRetry = await f.begin(); assert.equal(activeRetry.searchParams.get('client_id'), f.app.clientId);
  for (const key of ['active_merchant_generation', 'access_ciphertext', 'refresh_ciphertext']) assert.equal(f.current()[key], active[key]);
  await assert.rejects(f.adapter.callback({ method: 'GET' }, f.signed(pending, f.otherApp), f.session), error => error.code === 'shopify_state_invalid');
});

test('expired, consumed, erased, malformed, foreign-session, foreign-store and superseded drafts cannot be privately reused', async () => {
  for (const kind of ['expired', 'consumed', 'erased', 'malformed', 'session', 'revoked', 'generation', 'owner', 'store', 'domain', 'redacted']) {
    const f = fixture(); const state = (await f.begin(f.app)).searchParams.get('state'); const generation = f.current().generation;
    let session = f.session; let row = f.row;
    if (kind === 'expired') f.data().states.get(digest(state)).expires_at = Date.now() - 1;
    if (kind === 'consumed') f.data().states.get(digest(state)).used_at = Date.now();
    if (kind === 'erased') f.data().credentials.get(generation).secret_ciphertext = null;
    if (kind === 'malformed') f.data().credentials.get(generation).secret_ciphertext = 'invalid-envelope';
    if (kind === 'session') { session = { ...f.session, csrfToken: opaque() }; f.sessions.set(session.csrfToken, USER.id); }
    if (kind === 'revoked') f.sessions.delete(session.csrfToken);
    if (kind === 'generation') f.data().current.generation++;
    if (kind === 'owner') { session = { ...f.session, user: { id: randomUUID() } }; f.sessions.set(session.csrfToken, session.user.id); }
    if (kind === 'store') row = { ...f.row, id: randomUUID() };
    if (kind === 'domain') row = { ...f.row, shop_domain: 'other-fixture.myshopify.com' };
    if (kind === 'redacted') f.data().current.status = 'redacted';
    const before = structuredClone(f.data());
    await assert.rejects(f.begin(undefined, session, row), error => ['shopify_reauthorization_required', 'shopify_binding_invalid', 'not_found', 'unauthenticated'].includes(error.code), kind);
    assert.deepEqual(f.data(), before, `${kind}: failed retry must roll back generation/history`);
    if (['expired', 'consumed', 'erased', 'malformed', 'generation', 'redacted'].includes(kind)) {
      await assert.rejects(f.adapter.callback({ method: 'GET' }, f.signed(state), f.session), error => ['shopify_state_invalid', 'shopify_reauthorization_required'].includes(error.code));
    }
    assert.equal(f.counts().exchanges, 0);
  }
});

test('explicit Order approval denial preserves active tokens and published snapshot, and a later real fixture sync succeeds', async () => {
  const f = fixture(); const state = (await f.begin(f.app)).searchParams.get('state'); await f.adapter.callback({ method: 'GET' }, f.signed(state), f.session);
  const initial = await f.adapter.sync(f.session, f.row); assert.equal(initial.sync.state, 'completed'); assert.equal(initial.sync.orders, 1);
  const old = { ...f.current() }; const records = structuredClone({ products: f.data().products, orders: f.data().orders });
  f.setOrderFailure('This app is not approved to access the Order object. Private provider body fixture-private@example.test');
  const denied = await f.adapter.sync(f.session, f.row); assert.equal(denied.connected, true); assert.equal(denied.status, 'connected');
  assert.equal(denied.sync.state, 'error'); assert.equal(denied.sync.message, ORDER_DATA_ACCESS_MESSAGE);
  assert.equal((await f.adapter.status(f.row)).sync.message, ORDER_DATA_ACCESS_MESSAGE);
  assert.doesNotMatch(JSON.stringify(denied), /fixture-private|provider body|ciphertext/);
  for (const key of ['access_ciphertext', 'refresh_ciphertext', 'active_merchant_generation', 'snapshot_id', 'last_synced_at', 'product_count', 'order_count']) assert.deepEqual(f.current()[key], old[key]);
  assert.deepEqual({ products: f.data().products, orders: f.data().orders }, records);
  f.setOrderFailure('Access denied for orders field. private generic error');
  assert.match((await f.adapter.sync(f.session, f.row)).sync.message, /^Shopify could not complete this operation/);
  assert.equal(f.current().access_ciphertext, old.access_ciphertext);
  f.setOrderFailure(undefined); const repaired = await f.adapter.sync(f.session, f.row);
  assert.equal(repaired.sync.state, 'completed'); assert.equal(repaired.sync.orders, 1); assert.notEqual(f.current().snapshot_id, old.snapshot_id);
});

test('opt-in paid scope error from sync persists its exact fixed explanation in subsequent status', async () => {
  const f = fixture(true); const state = (await f.begin(f.app)).searchParams.get('state'); await f.adapter.callback({ method: 'GET' }, f.signed(state), f.session);
  assert.equal((await f.adapter.sync(f.session, f.row)).sync.state, 'completed'); const snapshot = f.current().snapshot_id;
  f.data().current.scopes = ['read_products'];
  const failed = await f.adapter.sync(f.session, f.row); assert.equal(failed.status, 'reauthorization_required'); assert.equal(failed.sync.message, PAID_SCOPE_MESSAGE);
  assert.equal((await f.adapter.status(f.row)).sync.message, PAID_SCOPE_MESSAGE); assert.equal(f.current().snapshot_id, snapshot);
  f.data().current.sync_message = 'private arbitrary provider text'; assert.equal((await f.adapter.status(f.row)).sync.message, undefined);
});
