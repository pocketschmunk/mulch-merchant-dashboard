import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import createCustomerWhopAuth, { createCustomerWhopAuth as namedFactory, isCustomerWhopAuthPublicPath } from '../src/customer-whop-auth.js';
import { customerSubscriptionTerms } from '../src/customer-subscriptions.js';
import { openOrderSnapshot, snapshotMac } from '../src/shopper-order-contract.js';
import { Vault } from '../../fee-service/src/vault.js';
import { AppError } from '../src/security.js';

// Synthetic fixtures only. No HTTP server, provider, credentials, real database,
// migration execution, billing gate, payment, deployment or background worker.
const ORIGIN = 'https://mulch-merchant-dashboard.onrender.com', COOKIE = '__Host-mulch-customer-auth';
const APP = 'app_kvKMQEHEskWmPe', PARENT = 'biz_9mMz04b8KEJcd7', VERSION = '2026-11-23-3';
const sha = s => createHash('sha256').update(s).digest('hex'), secret = () => randomBytes(32).toString('base64url');
const canonical = v => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object'
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
const digest = v => sha(JSON.stringify(canonical(v))), clone = v => structuredClone(v);
const names = ['mulch_customer_auth_flows', 'mulch_customer_auth_sessions', 'mulch_customer_setup_intents'];
const fields = [
  'id store_id owner_id checkout_id offer_id account_id shop_id shop_domain app_id cookie_hash csrf_hash capability_hash state_hash nonce_hash private_ciphertext created_at expires_at started_at consumed_at',
  'id flow_id store_id owner_id checkout_id offer_id account_id shop_id shop_domain app_id subject cookie_hash csrf_hash capability_hash private_ciphertext created_at expires_at revoked_at',
  'id session_id store_id owner_id checkout_id offer_id account_id subject request_id request_hash terms_hash accepted_at allow_off_session native_id member_id payment_method_id idempotency_key api_date return_url state submitted_at read_count created_at updated_at'
].map(s => s.split(' '));
function fixture(overrides = {}) {
  const env = { APP_ORIGIN: ORIGIN, MULCH_CUSTOMER_AUTH_ENABLED: 'yes', MULCH_CUSTOMER_OAUTH_APP_ID: APP,
    MULCH_CUSTOMER_AUTH_KEY: '47'.repeat(32), PAYLOAD_ENCRYPTION_KEY: '38'.repeat(32), ...overrides };
  const store = { id: randomUUID(), owner_id: randomUUID(), shop_domain: 'customer-test.myshopify.com', plan: 'premium', consent: true };
  const binding = { storeId: store.id, ownerId: store.owner_id, shopDomain: store.shop_domain, shopId: 'gid://shopify/Shop/1',
    parentAccountId: PARENT, accountId: 'biz_TestChild', email: 'owner@example.test', registeredCountry: 'US' };
  const cap = secret(), id = randomUUID(), offerId = randomUUID(), reviewId = randomUUID(), shippingId = randomUUID();
  const address = { country: 'US', state: 'CA', postal_code: '94105', city: 'Test', line1: 'Synthetic Address' };
  const input = { items: [{ variantId: 'gid://shopify/ProductVariant/1', quantity: 1 }],
    billing: { email: 'buyer@example.test', name: 'Synthetic Buyer', address }, shippingAddress: address };
  const catalog = { shop: { id: binding.shopId, domain: store.shop_domain, currency: 'USD', taxesIncluded: false, taxShipping: false },
    items: input.items, variants: [{ id: input.items[0].variantId, productId: 'gid://shopify/Product/1', priceMinor: '1000' }] };
  const review = { id: reviewId, store_id: store.id, owner_id: store.owner_id, account_id: binding.accountId, shop_id: binding.shopId,
    shop_domain: store.shop_domain, product_id: 'prod_Test', tax_mode: 'exclusive', allowed_variants: [input.items[0].variantId],
    shipping_resource_id: shippingId, shipping_version: 1 };
  const config = { shipping: { id: shippingId, version: 1, config: { currency: 'usd', zones: [{ country: 'US', rateMinor: '0', freeOverMinor: '0' }] } } };
  const expiry = new Date(Date.now() + 3600000).toISOString();
  const cart = { id, storeId: store.id, ownerId: store.owner_id, accountId: binding.accountId, parentAccountId: PARENT,
    productId: 'prod_Test', shopId: binding.shopId, shopDomain: store.shop_domain, reviewId, currency: 'usd',
    overrideTaxType: 'exclusive', priceMinor: '1000', grossMinor: '1000', taxMinor: '0', expiresAt: expiry,
    billingAddress: address, shippingAddress: address };
  const snapshot = { input, binding, catalog, review, config, cart };
  const c = { id, store_id: store.id, owner_id: store.owner_id, account_id: binding.accountId, parent_account_id: PARENT,
    shop_id: binding.shopId, product_id: cart.productId, review_id: reviewId, tax_mode: 'exclusive', price_minor: '1000', gross_minor: '1000', tax_minor: '0',
    expires_at: expiry, capability_expires_at: new Date(Date.now() + 86400000).toISOString(), capability_hash: sha(cap),
    binding_hash: snapshotMac(env.PAYLOAD_ENCRYPTION_KEY, 'binding', binding), review_hash: snapshotMac(env.PAYLOAD_ENCRYPTION_KEY, 'review', review),
    cart_hash: snapshotMac(env.PAYLOAD_ENCRYPTION_KEY, 'catalog', catalog), config_hash: snapshotMac(env.PAYLOAD_ENCRYPTION_KEY, 'config', config),
    snapshot_ciphertext: new Vault(env.PAYLOAD_ENCRYPTION_KEY).seal(snapshot, `mulch-shopper-snapshot:${id}`) };
  const offer = { id: offerId, store_id: store.id, kind: 'subscription-rule', status: 'active', version: 1,
    config: { name: 'Test Physical Subscription', cadence: 'monthly', discountPercent: 0, trialDays: 0, productId: 'gid://shopify/Product/1', priceMinor: '1000', currency: 'usd', taxMode: 'exclusive' } };
  const data = Object.fromEntries(names.map(n => [n, new Map()])), logs = [], calls = [];
  const f = { env, store, binding, c, cap, offer, data, logs, calls, schema: true, subject: 'user_TestBuyer', scopes: 'openid member:payment_methods:use',
    access: 'SYNTHETIC_NATIVE_ACCESS', refresh: 'SYNTHETIC_NATIVE_REFRESH', tokenExpires: 7200, nativeStatus: 'succeeded', outcomes: new Map() };
  const now = () => new Date().toISOString();
  const query = async (sql, p = []) => {
    logs.push({ sql, p: clone(p) });
    const result = rows => ({ rows: clone(rows), rowCount: rows.length });
    if (sql.startsWith('INSERT INTO mulch_customer_setup_outcomes')) {
      if (f.throwOutcome) throw new Error('Synthetic failed evidence storage DO_NOT_EXPOSE');
      if (!f.outcomes.has(p[0])) f.outcomes.set(p[0], { outcome: p[1] }); return result([]);
    }
    if (sql.startsWith('SELECT outcome FROM mulch_customer_setup_outcomes')) return result(f.outcomes.has(p[0]) ? [f.outcomes.get(p[0])] : []);
    if (sql === 'COMMIT') {
      if (f.throwCommit) throw new Error('Synthetic failed COMMIT DO_NOT_EXPOSE');
      f.commitCount = (f.commitCount || 0) + 1; return result([]);
    }
    if (/^(BEGIN|COMMIT|ROLLBACK|SET LOCAL)/.test(sql) || sql.includes('pg_advisory_xact_lock')) return result([]);
    if (sql.includes('pg_trigger')) return result([{ ready: f.schema }]);
    if (sql.includes('pg_attribute')) return result(names.flatMap((table_name, i) => fields[i].map(column_name => ({ table_name, column_name,
      type: ['id', 'store_id', 'owner_id', 'checkout_id', 'offer_id', 'flow_id', 'session_id', 'request_id', 'idempotency_key'].includes(column_name)
        ? 'uuid' : column_name.endsWith('_at') ? 'timestamp with time zone' : column_name === 'read_count' ? 'integer' : column_name === 'allow_off_session' ? 'boolean' : 'text',
      required: ![['state_hash', 'nonce_hash', 'started_at', 'consumed_at'], ['revoked_at'], ['native_id', 'member_id', 'payment_method_id', 'submitted_at']][i].includes(column_name)
    }))).filter(a => a.column_name !== f.missingColumn));
    if (sql.startsWith('SELECT * FROM mulch_shopper_checkouts')) return result(p[0] === c.id ? [c] : []);
    if (sql.startsWith('SELECT * FROM mulch_app_resources')) return result(p[0] === offer.id && p[1] === offer.store_id ? [offer] : []);
    const inserted = /^INSERT INTO (\w+)\(([^)]+)\)/.exec(sql);
    if (inserted) {
      const row = { created_at: now(), updated_at: now(), started_at: null, consumed_at: null, revoked_at: null,
        native_id: null, member_id: null, payment_method_id: null, submitted_at: null, read_count: 0,
        ...Object.fromEntries(inserted[2].split(',').map((k, i) => [k, p[i]])) };
      data[inserted[1]].set(row.id, row); return result([row]);
    }
    const selected = /^SELECT \* FROM (mulch_customer_\w+)/.exec(sql);
    if (selected) {
      const rows = [...data[selected[1]].values()];
      if (sql.includes('cookie_hash=$1')) return result(rows.filter(r => r.cookie_hash === p[0]));
      if (sql.includes('(store_id=$1')) return result(rows.filter(r => r.store_id === p[0] && r.subject === p[1] && r.request_id === p[2]
        || r.checkout_id === p[3] && r.offer_id === p[4] && r.subject === p[1]));
      if (sql.includes('checkout_id=$1')) return result(rows.filter(r => r.checkout_id === p[0] && r.offer_id === p[1] && r.subject === p[2]));
      return result(rows.filter(r => r.id === p[0]));
    }
    const update = /^UPDATE (mulch_customer_\w+)/.exec(sql);
    if (update) {
      const row = data[update[1]].get(p[0]); if (!row) return result([]);
      if (update[1] === names[0]) {
        if (sql.includes('SET state_hash')) {
          if (row.started_at || row.consumed_at || Date.parse(row.expires_at) <= Date.now()) return result([]);
          Object.assign(row, { state_hash: p[1], nonce_hash: p[2], private_ciphertext: p[3], started_at: now() });
        } else {
          if (row.consumed_at || row.cookie_hash !== p[1] || row.state_hash !== p[2] || Date.parse(row.expires_at) <= Date.now()) return result([]);
          row.consumed_at = now();
        }
      } else if (update[1] === names[1]) row.revoked_at = now();
      else if (sql.includes("SET state='submitting'")) {
        if (row.state !== 'reserved' || row.submitted_at) return result([]);
        Object.assign(row, { state: 'submitting', submitted_at: now() });
      } else if (sql.includes("SET state='unknown'")) {
        if (row.state !== 'submitting') return result([]); row.state = 'unknown';
      } else if (sql.includes('SET read_count=')) {
        if (row.read_count >= 12 || !row.native_id || ['succeeded', 'canceled', 'review', 'rejected'].includes(row.state)) return result([]);
        row.read_count++;
      } else {
        if (['succeeded', 'canceled', 'review', 'rejected'].includes(row.state)) return result([]);
        Object.assign(row, { state: p[1], native_id: row.native_id || p[2], member_id: row.member_id || p[3], payment_method_id: row.payment_method_id || p[4] });
      }
      return result([row]);
    }
    assert.fail(`Unexpected isolated SQL: ${sql}`);
  };
  const pool = { query, connect: async () => ({ query, release() {} }) };
  const models = { storeRow: async (owner, storeId) => { assert.equal(storeId, store.id); assert.equal(owner, store.owner_id); return clone(store); } };
  const authority = { context: async () => ({ row: clone(store) }), withStore: async (storeId, work) => {
    assert.equal(storeId, store.id);
    const current = { row: clone(store), binding: { ...binding, ...f.bindingOverride, expiresAt: Date.now() + 24000 } };
    return work({ ...current, assertCurrent: async () => clone(current) });
  } };
  const shopperCheckout = { authorize: async (checkoutId, capability) => {
    if (checkoutId !== c.id || sha(capability) !== c.capability_hash || Date.parse(c.capability_expires_at) <= Date.now()) throw new AppError('not_found', 'Checkout not found.', 404);
    return clone(c);
  }, rateLimit: async (...args) => { (f.rateLimits ??= []).push(args); if (f.rateError) throw f.rateError; } };
  const nativeSetup = () => ({ id: 'sint_Test', account_id: binding.accountId, user: { id: f.subject, email: 'DO_NOT_EXPOSE@example.test', name: 'DO_NOT_EXPOSE' },
    status: f.nativeStatus, payment_method_type: 'card', member_id: 'mber_Test', payment_method_id: 'payt_Test',
    client_secret: 'sint_secret_EPHEMERAL', provider_private: 'DO_NOT_EXPOSE', ...f.setupOverride });
  const fetcher = async (url, init) => {
    const path = new URL(url).pathname, body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ path, init: { ...init, signal: undefined }, body });
    assert.equal(new URL(url).origin, 'https://api.whop.com'); assert.equal(init.redirect, 'error');
    let value;
    if (path === '/oauth/token') {
      assert.ok([...data[names[0]].values()].every(r => r.consumed_at));
      assert.ok(f.commitCount > 0, 'Consumption COMMIT must finish before native token exchange');
      assert.equal(body.client_id, APP); assert.equal(body.redirect_uri, `${env.APP_ORIGIN}/api/customer-auth/callback`);
      assert.equal(body.grant_type, 'authorization_code'); assert.equal(body.client_secret, undefined);
      if (f.throwToken) throw new Error(`DO_NOT_EXPOSE ${f.access}`);
      value = { access_token: f.access, refresh_token: f.refresh, expires_in: f.tokenExpires, token_type: 'Bearer', scope: f.scopes, ...f.tokenOverride };
    } else if (path === '/oauth/userinfo') {
      assert.equal(init.headers.Authorization, `Bearer ${f.access}`);
      if (f.throwUserinfo) throw new Error('Synthetic lost native identity DO_NOT_EXPOSE');
      if (f.onUserinfo) await f.onUserinfo();
      value = f.userinfo || { sub: f.subject, email: 'same-email@example.test', name: 'DO_NOT_EXPOSE' };
    }
    else if (path === '/oauth/revoke') { if (f.throwRevoke) throw new Error('DO_NOT_EXPOSE'); value = {}; }
    else if (path === '/api/v1/setup_intents' && init.method === 'POST') {
      const row = [...data[names[2]].values()][0]; assert.equal(row.state, 'submitting'); assert.ok(row.submitted_at);
      assert.equal(init.headers['Idempotency-Key'], row.idempotency_key); assert.equal(init.headers['Api-Version-Date'], VERSION);
      assert.equal(init.headers.Authorization, `Bearer ${f.access}`);
      if (f.setupResponse) return f.setupResponse;
      if (f.throwSetup) throw new Error('Synthetic lost POST response DO_NOT_EXPOSE'); value = nativeSetup();
    } else if (path === '/api/v1/accounts/me' && init.method === 'GET') {
      assert.equal(init.headers['Api-Version-Date'], '2026-12-01');
      assert.equal(init.headers.Authorization, `Bearer ${env.MULCH_CUSTOMER_SUBSCRIPTIONS_WHOP_API_KEY}`);
      if (f.throwParent) throw new Error('Synthetic unreadable reader parent DO_NOT_EXPOSE');
      value = { id: f.readerParent ?? PARENT };
    } else if (path === '/api/v1/setup_intents/sint_Test' && init.method === 'GET') {
      assert.equal(init.headers['Api-Version-Date'], VERSION);
      assert.equal(init.headers.Authorization, `Bearer ${env.MULCH_CUSTOMER_SUBSCRIPTIONS_WHOP_API_KEY}`);
      assert.equal(calls.at(-2).path, '/api/v1/accounts/me');
      if (f.throwRead) throw new Error('Synthetic missing native permission DO_NOT_EXPOSE'); value = nativeSetup();
    } else assert.fail(`Unexpected native path ${path}`);
    return new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  f.controller = createCustomerWhopAuth({ pool, models, env, shopperCheckout, authority, fetcher });
  f.authority = authority;
  f.route = `/api/customer-auth/checkouts/${id}/offers/${offerId}`;
  f.call = async (suffix, options = {}) => {
    const path = suffix.startsWith('/') ? suffix : f.route + '/' + suffix;
    const method = options.method || (['session'].includes(suffix) || path.includes('/callback') || path.includes('/setups/') ? 'GET' : 'POST');
    const headers = { 'content-type': 'application/json', origin: ORIGIN, 'x-mulch-checkout-token': cap,
      ...(f.cookie ? { cookie: f.cookie } : {}), ...(f.csrf ? { 'x-mulch-customer-csrf': f.csrf } : {}), ...options.headers };
    const req = Readable.from(method === 'GET' ? [] : [Buffer.from(JSON.stringify(options.body ?? {}))]);
    Object.assign(req, { method, headers, socket: { remoteAddress: 'SYNTHETIC' } });
    const res = { headers: {}, status: 0, raw: '', setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      writeHead(status, h) { this.status = status; for (const [k, v] of Object.entries(h || {})) this.setHeader(k, v); }, end(v = '') { this.raw += v; } };
    const handled = await f.controller.handle(req, res, new URL(path, ORIGIN));
    if (res.headers['set-cookie'] && options.keepCookie !== false) f.cookie = res.headers['set-cookie'].split(';')[0];
    const response = { handled, ...res, value: res.raw ? JSON.parse(res.raw) : null };
    if (response.value?.csrf) f.csrf = response.value.csrf;
    return response;
  };
  f.termsHash = () => digest(customerSubscriptionTerms(offer, c, openOrderSnapshot(c, env.PAYLOAD_ENCRYPTION_KEY)));
  f.command = () => ({ requestId: randomUUID(), termsHash: f.termsHash(), confirmationToken: 'ctok_Test', accepted: true, allowOffSession: true });
  f.authReq = (method = 'GET', headers = {}) => ({ method, headers: { cookie: f.cookie, origin: ORIGIN, 'x-mulch-customer-csrf': f.csrf, ...headers } });
  f.signIn = async () => {
    const prepared = await f.call('prepare'); assert.equal(prepared.status, 200);
    const flowCookie = f.cookie, started = await f.call('start'); assert.equal(started.status, 200);
    const url = new URL(started.value.authorizeUrl), state = url.searchParams.get('state');
    const callback = await f.call(`/api/customer-auth/callback?state=${state}&code=code_Test`); assert.equal(callback.status, 303);
    const session = await f.call('session'); assert.equal(session.status, 200); assert.equal(session.value.signedIn, true);
    return { prepared, started, callback, session, flowCookie, state };
  };
  f.setupRow = () => [...data[names[2]].values()][0];
  return f;
}
const count = (f, path, method) => f.calls.filter(c => c.path === path && (!method || c.init.method === method)).length;
const noPrivate = value => assert.doesNotMatch(JSON.stringify(value), /SYNTHETIC_NATIVE|DO_NOT_EXPOSE|buyer@example|user_TestBuyer|mber_Test|payt_Test|ctok_Test/);

test('optional configuration is inert and exact schema17 is mandatory', async () => {
  assert.equal(createCustomerWhopAuth, namedFactory);
  const f = fixture({ MULCH_CUSTOMER_AUTH_ENABLED: 'no' }); assert.equal(f.logs.length, 0); assert.equal(f.calls.length, 0);
  assert.equal(f.controller.configured, false); assert.equal((await f.call('prepare')).status, 503);
  assert.equal(createCustomerWhopAuth().configured, false);
  for (const overrides of [{ MULCH_CUSTOMER_AUTH_KEY: '0'.repeat(64) }, { MULCH_CUSTOMER_AUTH_KEY: '38'.repeat(32) },
    { SESSION_SECRET: '47'.repeat(32) }, { APP_ORIGIN: ORIGIN + '/' }, { MULCH_CUSTOMER_OAUTH_APP_ID: 'app_Other' },
    { WHOP_API_KEY: 'OWNER_KEY', MULCH_CUSTOMER_SUBSCRIPTIONS_WHOP_API_KEY: 'OWNER_KEY' }]) assert.equal(fixture(overrides).controller.configured, false);
  const valid = fixture(); valid.schema = false; assert.equal(await valid.controller.ready(), false);
  valid.schema = true; valid.missingColumn = 'nonce_hash'; assert.equal(await valid.controller.ready(), false);
  assert.equal(valid.controller.sourceImplemented, true); assert.equal(valid.controller.nativeVerified, false);
});

test('public matching is exact and rejects extra paths, methods, queries and wrong origin', async () => {
  const f = fixture();
  for (const p of [f.route + '/prepare', f.route + '/session', '/api/customer-auth/callback', '/api/customer-auth/logout', '/api/customer-auth/setups/' + randomUUID()]) assert.equal(isCustomerWhopAuthPublicPath(p), true);
  for (const p of [f.route, f.route + '/prepare/', '/api/customer-auth/callback/extra', '/api/customer-auth/logout?x=1', '/api/customer-auth/checkouts/no/offers/no/start']) assert.equal(isCustomerWhopAuthPublicPath(p), false);
  assert.equal((await f.call('prepare', { method: 'GET' })).status, 401);
  assert.equal((await f.call('prepare?x=1')).status, 400);
  assert.equal((await f.call('prepare', { headers: { origin: 'https://evil.example.test' } })).status, 403);
  assert.equal((await f.call('prepare', { body: { subject: 'user_Forged' } })).status, 400);
  assert.equal(f.calls.length, 0);
});

test('prepare reuses a durable independent flow CSRF and a secure host cookie', async () => {
  const f = fixture(); assert.equal((await f.call('session')).value.csrf, '');
  const first = await f.call('prepare'), cookie = f.cookie;
  assert.match(first.headers['set-cookie'], new RegExp(`^${COOKIE}=[A-Za-z0-9_-]{43}; Max-Age=600; Path=/; HttpOnly; Secure; SameSite=Lax$`));
  const second = await f.call('prepare'); assert.deepEqual(second.value, first.value); assert.equal(f.cookie, cookie);
  assert.equal(f.data[names[0]].size, 1); assert.deepEqual((await f.call('session')).value, first.value);
  const row = [...f.data[names[0]].values()][0];
  assert.equal(row.cookie_hash, sha(cookie.split('=')[1])); assert.equal(row.csrf_hash, sha(first.value.csrf));
  assert.doesNotMatch(JSON.stringify(row), new RegExp(`${f.cap}|${first.value.csrf}`)); noPrivate(first.value);
});

test('start requires flow CSRF and emits only the exact native PKCE URL without a company or secret', async () => {
  const f = fixture(); await f.call('prepare');
  assert.equal((await f.call('start', { headers: { 'x-mulch-customer-csrf': secret() } })).status, 403);
  const started = await f.call('start'), url = new URL(started.value.authorizeUrl);
  assert.equal(url.origin + url.pathname, 'https://api.whop.com/oauth/authorize'); assert.equal(url.searchParams.get('client_id'), APP);
  assert.equal(url.searchParams.get('scope'), 'openid member:payment_methods:use'); assert.equal(url.searchParams.get('company_id'), null);
  assert.equal(url.searchParams.get('redirect_uri'), ORIGIN + '/api/customer-auth/callback'); assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  const row = [...f.data[names[0]].values()][0], privateData = new Vault(f.env.MULCH_CUSTOMER_AUTH_KEY).open(row.private_ciphertext, `mulch-customer-flow:${row.id}`);
  assert.equal(row.state_hash, sha(url.searchParams.get('state'))); assert.notEqual(url.searchParams.get('state'), f.csrf);
  assert.equal(url.searchParams.get('code_challenge'), createHash('sha256').update(privateData.verifier).digest('base64url'));
  assert.doesNotMatch(started.raw, new RegExp(privateData.verifier)); assert.deepEqual((await f.call('start')).value, started.value); assert.equal(f.calls.length, 0);
});

test('callback binds strict state/code and cookie, consumes before exchange, rotates and cleanly redirects', async () => {
  const f = fixture(); await f.call('prepare'); const start = await f.call('start'), state = new URL(start.value.authorizeUrl).searchParams.get('state'), oldCookie = f.cookie;
  assert.equal((await f.call(`/api/customer-auth/callback?state=${state}&code=x`, { headers: { cookie: undefined } })).status, 401);
  assert.equal((await f.call(`/api/customer-auth/callback?state=${secret()}&code=x`)).status, 401);
  assert.equal((await f.call(`/api/customer-auth/callback?state=${state}&state=${state}&code=x`)).status, 401);
  const result = await f.call(`/api/customer-auth/callback?state=${state}&code=x`); assert.equal(result.status, 303);
  assert.equal(result.headers.location, `/customer-subscriptions/checkouts/${f.c.id}/offers/${f.offer.id}`);
  assert.notEqual(f.cookie, oldCookie); assert.doesNotMatch(result.headers.location, /token|code|state|\?/);
  assert.equal((await f.call(`/api/customer-auth/callback?state=${state}&code=x`, { headers: { cookie: oldCookie } })).status, 401);
  assert.equal(count(f, '/oauth/token'), 1); assert.equal(count(f, '/oauth/userinfo'), 1);
  const db = JSON.stringify([...f.data[names[1]].values()]); assert.doesNotMatch(db, /SYNTHETIC_NATIVE|DO_NOT_EXPOSE/);
});

test('lost token exchange is permanently consumed and errors never leak native material', async () => {
  const f = fixture(); await f.call('prepare'); const start = await f.call('start'), state = new URL(start.value.authorizeUrl).searchParams.get('state'); f.throwToken = true;
  const failed = await f.call(`/api/customer-auth/callback?state=${state}&code=x`); assert.equal(failed.status, 503); noPrivate(failed.value);
  f.throwToken = false; assert.equal((await f.call(`/api/customer-auth/callback?state=${state}&code=x`)).status, 401);
  assert.equal(count(f, '/oauth/token'), 1); assert.equal(f.data[names[1]].size, 0);
});

test('callback COMMIT failure cannot exchange a code or insert a customer session', async () => {
  const f = fixture(); await f.call('prepare'); const start = await f.call('start');
  const state = new URL(start.value.authorizeUrl).searchParams.get('state'); f.throwCommit = true;
  const result = await f.call('/api/customer-auth/callback?' + new URLSearchParams({ state, code: 'code_Commit' }));
  assert.equal(result.status, 503); assert.equal(count(f, '/oauth/token'), 0); assert.equal(count(f, '/oauth/userinfo'), 0);
  assert.equal(f.data[names[1]].size, 0); assert.equal(f.data[names[2]].size, 0); assert.equal(f.commitCount || 0, 0);
  assert.ok(f.logs.some(v => v.sql === 'ROLLBACK')); noPrivate(result.value);
});

test('only native userinfo sub is identity, local sessions are at most one hour and recheck native proof', async () => {
  const f = fixture(); await f.signIn();
  const principal = await f.controller.authenticate(f.authReq(), { storeId: f.store.id, accountId: f.binding.accountId });
  assert.deepEqual(Object.keys(principal), ['provider', 'subject', 'accountId', 'expiresAt']); assert.equal(principal.subject, 'user_TestBuyer');
  const row = [...f.data[names[1]].values()][0]; assert.ok(Date.parse(row.expires_at) - Date.parse(row.created_at) <= 3600000);
  f.userinfo = { sub: 'user_Other', email: 'same-email@example.test' };
  await assert.rejects(f.controller.authenticate(f.authReq(), { storeId: f.store.id, accountId: f.binding.accountId }), e => e.code === 'customer_auth_required');
  const emailOnly = fixture(); emailOnly.userinfo = { email: 'same-email@example.test' }; await emailOnly.call('prepare');
  const started = await emailOnly.call('start'), state = new URL(started.value.authorizeUrl).searchParams.get('state');
  assert.equal((await emailOnly.call(`/api/customer-auth/callback?state=${state}&code=x`)).status, 401); assert.equal(emailOnly.data[names[1]].size, 0);
});

test('cross-store/account and changed native permanent shop or current owner fail closed', async () => {
  const f = fixture(); await f.signIn();
  await assert.rejects(f.controller.authenticate(f.authReq(), { storeId: randomUUID(), accountId: f.binding.accountId }));
  await assert.rejects(f.controller.authenticate(f.authReq(), { storeId: f.store.id, accountId: 'biz_Other' }));
  for (const b of [{ accountId: 'biz_Other' }, { parentAccountId: 'biz_Other' }, { shopId: 'gid://shopify/Shop/2' }, { ownerId: randomUUID() }]) {
    f.bindingOverride = b; assert.equal((await f.call('session')).status, 409);
  }
  f.bindingOverride = undefined; f.store.plan = 'basic'; assert.equal((await f.call('session')).status, 403);
  f.store.plan = 'premium'; f.store.owner_id = randomUUID(); assert.notEqual((await f.call('session')).status, 200);
  const badCap = fixture(); assert.equal((await badCap.call('prepare', { headers: { 'x-mulch-checkout-token': secret() } })).status, 404);
});

test('injected authenticate enforces exact-origin CSRF on every mutation, and optional buyer capability', async () => {
  const f = fixture(); await f.signIn(); const expected = { storeId: f.store.id, accountId: f.binding.accountId };
  assert.equal((await f.controller.authenticate(f.authReq('POST'), expected)).provider, 'whop'); // cancel/pause may omit cart capability.
  await assert.rejects(f.controller.authenticate(f.authReq('POST', { 'x-mulch-customer-csrf': undefined }), expected), e => e.code === 'csrf_invalid');
  await assert.rejects(f.controller.authenticate(f.authReq('POST', { origin: 'https://evil.example.test' }), expected), e => e.code === 'csrf_invalid');
  await assert.rejects(f.controller.authenticate(f.authReq('POST', { 'x-mulch-checkout-token': secret() }), expected), e => e.code === 'customer_auth_required');
  assert.equal((await f.controller.authenticate(f.authReq('POST', { 'x-mulch-checkout-token': f.cap }), expected)).subject, f.subject);
});

test('expired flows/sessions, duplicate cookies and local logout are unusable; native revoke is best effort once', async () => {
  const expired = fixture(); await expired.call('prepare'); [...expired.data[names[0]].values()][0].expires_at = new Date(Date.now() - 1).toISOString();
  assert.equal((await expired.call('start')).status, 401);
  const f = fixture(); await f.signIn();
  assert.equal((await f.call('session', { headers: { cookie: f.cookie + '; ' + f.cookie } })).value.signedIn, false);
  assert.equal((await f.call('/api/customer-auth/logout', { headers: { 'x-mulch-customer-csrf': secret() } })).status, 403);
  const oldCookie = f.cookie; f.throwRevoke = true; const logout = await f.call('/api/customer-auth/logout'); assert.equal(logout.status, 200);
  assert.equal(logout.value.signedIn, false); assert.match(logout.headers['set-cookie'], /Max-Age=0/); assert.equal(count(f, '/oauth/revoke'), 1);
  assert.equal((await f.call('/api/customer-auth/logout', { headers: { cookie: oldCookie } })).status, 401); assert.equal(count(f, '/oauth/revoke'), 1);
  const sessionExpired = fixture(); await sessionExpired.signIn(); [...sessionExpired.data[names[1]].values()][0].expires_at = new Date(Date.now() - 1).toISOString();
  await assert.rejects(sessionExpired.controller.authenticate(sessionExpired.authReq(), { storeId: sessionExpired.store.id, accountId: sessionExpired.binding.accountId }));
});

test('logout GET exposes only availability and encrypted session CSRF without provider calls or mutations', async () => {
  const f = fixture(); const signed = await f.signIn(), row = [...f.data[names[1]].values()][0];
  const stored = new Vault(f.env.MULCH_CUSTOMER_AUTH_KEY).open(row.private_ciphertext, `mulch-customer-session:${row.id}`);
  assert.notEqual(stored.csrf, signed.prepared.value.csrf); f.csrf = secret(); f.throwUserinfo = true;
  const before = clone(Object.entries(f.data).map(([name, rows]) => [name, [...rows.values()]])), calls = f.calls.length, logs = f.logs.length;
  const result = await f.call('/api/customer-auth/logout', { method: 'GET', headers: {
    'x-mulch-checkout-token': undefined, 'x-mulch-customer-csrf': undefined,
    authorization: 'Bearer user_Forged', 'x-customer-id': 'user_Forged'
  } });
  assert.equal(result.handled, true); assert.equal(result.status, 200);
  assert.deepEqual(result.value, { logoutAvailable: true, csrf: stored.csrf }); noPrivate(result.value);
  assert.match(result.headers['cache-control'], /no-store/); assert.equal(result.headers['set-cookie'], undefined);
  assert.equal(f.calls.length, calls); assert.equal(f.data[names[2]].size, 0);
  assert.deepEqual(Object.entries(f.data).map(([name, rows]) => [name, [...rows.values()]]), before);
  assert.ok(f.logs.slice(logs).every(v => /^SELECT\b/.test(v.sql)));
  assert.ok(!f.logs.slice(logs).some(v => /mulch_shopper_checkouts|mulch_app_resources/.test(v.sql)));
});

test('logout GET gives only unavailable for absent, flow-only, expired, revoked, duplicate or forged cookies', async () => {
  const absent = fixture();
  const flow = fixture(); await flow.call('prepare');
  const f = fixture(); const signed = await f.signIn(), row = [...f.data[names[1]].values()][0];
  const cases = [[absent, {}], [flow, {}], [f, { cookie: undefined }], [f, { cookie: signed.flowCookie }],
    [f, { cookie: f.cookie + '; ' + f.cookie }], [f, { cookie: `${COOKIE}=${secret()}` }], [f, { cookie: `${COOKIE}=invalid` }]];
  for (const [current, headers] of cases) {
    const calls = current.calls.length, logs = current.logs.length;
    const result = await current.call('/api/customer-auth/logout', { method: 'GET', headers: {
      authorization: `Bearer ${current.access}`, 'x-customer-id': current.subject, ...headers
    } });
    assert.equal(result.status, 200); assert.deepEqual(result.value, { logoutAvailable: false });
    assert.match(result.headers['cache-control'], /no-store/); assert.equal(result.headers['set-cookie'], undefined);
    assert.equal(current.calls.length, calls); assert.ok(current.logs.slice(logs).every(v => /^SELECT\b/.test(v.sql)));
  }
  const original = clone(row), calls = f.calls.length;
  for (const changes of [{ expires_at: new Date(Date.now() - 60000).toISOString() }, { expires_at: 'invalid' },
    { revoked_at: new Date().toISOString() }]) {
    Object.assign(row, original, changes); const before = clone(row);
    const result = await f.call('/api/customer-auth/logout', { method: 'GET' });
    assert.equal(result.status, 200); assert.deepEqual(result.value, { logoutAvailable: false });
    assert.equal(result.headers['set-cookie'], undefined); assert.deepEqual(row, before);
  }
  assert.equal(f.calls.length, calls); assert.equal(f.data[names[2]].size, 0);
});

test('logout GET survives different buyer capabilities and expired old checkout or store authority without granting identity', async () => {
  const f = fixture(); await f.signIn(); const expected = { storeId: f.store.id, accountId: f.binding.accountId }, newCap = secret();
  let calls = f.calls.length;
  const changed = await f.call('/api/customer-auth/logout', { method: 'GET', headers: { 'x-mulch-checkout-token': newCap } });
  assert.equal(changed.status, 200); assert.deepEqual(changed.value, { logoutAvailable: true, csrf: f.csrf });
  assert.equal(f.calls.length, calls);
  await assert.rejects(f.controller.authenticate(f.authReq('GET', { 'x-mulch-checkout-token': newCap }), expected), e => e.code === 'customer_auth_required');
  const expiredAt = new Date(Date.now() - 60000).toISOString(), vault = new Vault(f.env.PAYLOAD_ENCRYPTION_KEY);
  const snapshot = vault.open(f.c.snapshot_ciphertext, `mulch-shopper-snapshot:${f.c.id}`); snapshot.cart.expiresAt = expiredAt;
  f.c.expires_at = expiredAt; f.c.capability_expires_at = expiredAt;
  f.c.snapshot_ciphertext = vault.seal(snapshot, `mulch-shopper-snapshot:${f.c.id}`);
  f.store.plan = 'basic'; f.store.consent = false; f.bindingOverride = { accountId: 'biz_Other' }; f.throwUserinfo = true;
  calls = f.calls.length; const logs = f.logs.length;
  for (const cap of [newCap, f.cap, undefined]) {
    const result = await f.call('/api/customer-auth/logout', { method: 'GET', headers: { 'x-mulch-checkout-token': cap } });
    assert.equal(result.status, 200); assert.deepEqual(result.value, { logoutAvailable: true, csrf: f.csrf }); noPrivate(result.value);
  }
  assert.equal(f.calls.length, calls); assert.ok(f.logs.slice(logs).every(v => /^SELECT\b/.test(v.sql)));
  assert.ok(!f.logs.slice(logs).some(v => /mulch_shopper_checkouts|mulch_app_resources/.test(v.sql)));
  await assert.rejects(f.controller.authenticate(f.authReq(), expected), e => e.code === 'customer_auth_binding_changed');
  await assert.rejects(f.controller.portalSession(f.authReq(), { storeId: f.store.id }));
  assert.equal((await f.call('session')).status, 404); assert.equal(f.data[names[2]].size, 0);
  assert.equal(count(f, '/oauth/revoke'), 0); assert.equal(count(f, '/api/v1/setup_intents', 'POST'), 0);
});

test('logout GET fails closed on authenticated ciphertext, CSRF hash, app or subject corruption', async () => {
  const f = fixture(); await f.signIn(); const row = [...f.data[names[1]].values()][0], original = clone(row);
  const vault = new Vault(f.env.MULCH_CUSTOMER_AUTH_KEY), aad = `mulch-customer-session:${row.id}`;
  const data = vault.open(row.private_ciphertext, aad), calls = f.calls.length, logs = f.logs.length;
  for (const changes of [{ private_ciphertext: 'DO_NOT_EXPOSE' },
    { private_ciphertext: vault.seal(data, `mulch-customer-session:${randomUUID()}`) },
    { private_ciphertext: vault.seal({ ...data, csrf: 'invalid' }, aad), csrf_hash: sha('invalid') },
    { private_ciphertext: vault.seal({ ...data, csrf: secret() }, aad) },
    { private_ciphertext: vault.seal({ ...data, csrf: undefined }, aad) },
    { csrf_hash: sha(secret()) }, { csrf_hash: 'invalid' }, { csrf_hash: original.csrf_hash.toUpperCase() },
    { app_id: 'app_Other' }, { app_id: undefined }, { subject: 'mber_Public' }, { subject: 'user_' }, { subject: 'user_Test-Buyer' }]) {
    Object.assign(row, original, changes); const before = clone(row);
    const result = await f.call('/api/customer-auth/logout', { method: 'GET' });
    assert.equal(result.status, 401); assert.equal(result.value.error, 'customer_auth_required');
    assert.equal(result.value.logoutAvailable, undefined); assert.equal(result.value.csrf, undefined); noPrivate(result.value);
    assert.equal(result.headers['set-cookie'], undefined); assert.match(result.headers['cache-control'], /no-store/);
    assert.deepEqual(row, before);
  }
  assert.equal(f.calls.length, calls); assert.ok(f.logs.slice(logs).every(v => /^SELECT\b/.test(v.sql)));
});

test('logout GET preserves existing safe GET origin, query denial, rate limits and no-store controls', async () => {
  const f = fixture(); await f.signIn(); const calls = f.calls.length;
  for (const origin of [undefined, 'https://evil.example.test']) {
    const result = await f.call('/api/customer-auth/logout', { method: 'GET', headers: { origin } });
    assert.equal(result.status, 200); assert.deepEqual(result.value, { logoutAvailable: true, csrf: f.csrf });
    assert.equal(result.headers['access-control-allow-origin'], undefined); assert.equal(result.headers['set-cookie'], undefined);
    assert.match(result.headers['cache-control'], /no-store/); assert.deepEqual(f.rateLimits.at(-1), ['customer-auth:SYNTHETIC', 120, 60]);
  }
  const limits = f.rateLimits.length;
  const query = await f.call('/api/customer-auth/logout?extra=1', { method: 'GET' });
  assert.equal(query.status, 400); assert.equal(query.value.error, 'invalid_input'); assert.equal(query.value.csrf, undefined);
  assert.match(query.headers['cache-control'], /no-store/); assert.equal(f.rateLimits.length, limits);
  f.rateError = new AppError('rate_limited', 'Synthetic rate limit.', 429);
  const limited = await f.call('/api/customer-auth/logout', { method: 'GET' });
  assert.equal(limited.status, 429); assert.equal(limited.value.csrf, undefined); assert.equal(limited.value.logoutAvailable, undefined);
  assert.match(limited.headers['cache-control'], /no-store/); assert.equal(f.calls.length, calls);
  assert.equal((await f.call('/api/customer-auth/logout', { method: 'DELETE' })).status, 429);
  f.rateError = undefined; assert.equal((await f.call('/api/customer-auth/logout', { method: 'DELETE' })).status, 401);
});

test('logout POST retains exact origin and current CSRF, local revoke and cookie clear before best-effort provider revoke once', async () => {
  const f = fixture(); const signed = await f.signIn(), row = [...f.data[names[1]].values()][0], logs = f.logs.length;
  for (const headers of [{ origin: undefined }, { origin: 'https://evil.example.test' }, { origin: ORIGIN + '/' },
    { 'x-mulch-customer-csrf': undefined }, { 'x-mulch-customer-csrf': secret() }, { 'x-mulch-customer-csrf': signed.prepared.value.csrf }]) {
    const result = await f.call('/api/customer-auth/logout', { method: 'POST', headers });
    assert.equal(result.status, 403); assert.equal(result.value.error, 'csrf_invalid'); assert.equal(result.headers['set-cookie'], undefined);
  }
  assert.equal(row.revoked_at, null); assert.equal(count(f, '/oauth/revoke'), 0);
  assert.ok(!f.logs.slice(logs).some(v => /^UPDATE\b/.test(v.sql)));
  const discovery = await f.call('/api/customer-auth/logout', { method: 'GET' });
  const oldCookie = f.cookie; f.throwRevoke = true;
  const result = await f.call('/api/customer-auth/logout', { method: 'POST', headers: { 'x-mulch-customer-csrf': discovery.value.csrf } });
  assert.equal(result.status, 200); assert.deepEqual(result.value, { signedIn: false }); assert.ok(row.revoked_at);
  assert.match(result.headers['set-cookie'], new RegExp(`^${COOKIE}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax$`));
  assert.deepEqual(f.rateLimits.at(-1), ['customer-auth:SYNTHETIC', 20, 60]);
  assert.equal(count(f, '/oauth/revoke'), 1);
  const revoke = f.calls.find(c => c.path === '/oauth/revoke'); assert.deepEqual(revoke.body, { token: f.refresh, client_id: APP });
  assert.equal((await f.call('/api/customer-auth/logout', { method: 'POST', headers: { cookie: oldCookie } })).status, 401);
  assert.deepEqual((await f.call('/api/customer-auth/logout', { method: 'GET', headers: { cookie: oldCookie } })).value, { logoutAvailable: false });
  assert.equal(count(f, '/oauth/revoke'), 1); assert.equal(f.data[names[2]].size, 0);
});

test('setup requires genuine session, explicit off-session consent, native scopes, CSRF and exact current terms', async () => {
  const f = fixture(); const command = f.command(); assert.equal((await f.call('setup', { body: command })).status, 401); await f.signIn();
  for (const changes of [{ accepted: false }, { allowOffSession: false }, { confirmationToken: 'user_Forged' }]) assert.equal((await f.call('setup', { body: { ...command, ...changes } })).status, 400);
  assert.equal((await f.call('setup', { body: command, headers: { 'x-mulch-customer-csrf': secret() } })).status, 403);
  f.offer.version++; assert.equal((await f.call('setup', { body: command })).value.error, 'customer_setup_terms_changed'); assert.equal(f.data[names[2]].size, 0);
  const limited = fixture(); limited.scopes = 'openid'; await limited.signIn(); assert.equal((await limited.call('session')).value.signedIn, true);
  const blocked = await limited.call('setup', { body: limited.command() }); assert.equal(blocked.status, 403); assert.equal(blocked.value.error, 'customer_setup_scope_required');
  assert.match(blocked.value.message, /member:payment_methods:use/); assert.equal(count(limited, '/api/v1/setup_intents', 'POST'), 0);
});

test('saving setup uses a committed stable intent and strips objects; replay and refresh recover the local setup', async () => {
  const f = fixture(); await f.signIn(); const command = f.command(), setup = await f.call('setup', { body: command }); assert.equal(setup.status, 200);
  assert.deepEqual(Object.keys(setup.value), ['setupId', 'termsHash', 'status', 'nativeSetupIntentId']); assert.equal(setup.value.status, 'succeeded');
  assert.equal(setup.value.termsHash, command.termsHash); noPrivate(setup.value);
  const row = f.setupRow(), posted = f.calls.find(c => c.path === '/api/v1/setup_intents');
  assert.deepEqual(Object.keys(posted.body), ['account_id', 'currency', 'confirmation_token', 'return_url', 'metadata']);
  assert.equal(posted.body.account_id, f.binding.accountId); assert.deepEqual(posted.body.metadata, { mulch_setup_id: row.id });
  assert.equal(posted.body.return_url, ORIGIN + `/customer-subscriptions/checkouts/${f.c.id}/offers/${f.offer.id}`);
  assert.doesNotMatch(JSON.stringify(row) + JSON.stringify(f.logs), /ctok_Test|SYNTHETIC_NATIVE|DO_NOT_EXPOSE/);
  assert.deepEqual((await f.call('setup', { body: command })).value, setup.value); assert.equal(count(f, '/api/v1/setup_intents', 'POST'), 1);
  assert.equal((await f.call('setup', { body: { ...command, confirmationToken: 'ctok_Other' } })).status, 409);
  assert.equal((await f.call('setup', { body: { ...command, requestId: randomUUID() } })).status, 409);
  for (const route of ['prepare', 'session']) { const v = (await f.call(route)).value; assert.equal(v.setupId, row.id); noPrivate(v); }
  const read = await f.call('/api/customer-auth/setups/' + row.id); assert.deepEqual(read.value, setup.value); assert.equal(count(f, '/api/v1/setup_intents/sint_Test'), 0);
});

test('lost or ID-less POST outcomes stay unknown forever without a duplicate POST even after reload', async () => {
  for (const mode of ['lost', 'missing-id']) {
    const f = fixture(); await f.signIn(); const command = f.command(); if (mode === 'lost') f.throwSetup = true; else f.setupOverride = { id: undefined };
    const setup = await f.call('setup', { body: command }); assert.equal(setup.status, 202); assert.equal(setup.value.status, 'unknown');
    f.throwSetup = false; f.setupOverride = undefined;
    assert.deepEqual((await f.call('setup', { body: command })).value, setup.value);
    assert.equal((await f.call('session')).value.setupId, setup.value.setupId);
    assert.equal((await f.call('/api/customer-auth/setups/' + setup.value.setupId)).value.status, 'unknown');
    assert.equal((await f.call('setup', { body: { ...command, requestId: randomUUID() } })).status, 409);
    assert.equal(count(f, '/api/v1/setup_intents', 'POST'), 1); assert.equal(count(f, '/api/v1/setup_intents/sint_Test'), 0); assert.equal(f.setupRow().native_id, null);
  }
});

test('native setup success must prove exact user, child, card, member and method, never browser email', async () => {
  for (const override of [{ user: { id: 'user_Other', email: 'buyer@example.test' } }, { user: { email: 'buyer@example.test' } },
    { account_id: PARENT }, { payment_method_type: 'bank' }, { member_id: 'wrong' }, { payment_method_id: 'wrong' }]) {
    const f = fixture(); await f.signIn(); f.setupOverride = override;
    const result = await f.call('setup', { body: f.command() }); assert.equal(result.value.status, 'review'); assert.equal(result.value.nativeSetupIntentId, undefined); noPrivate(result.value);
    assert.equal((await f.call('/api/customer-auth/setups/' + result.value.setupId)).value.status, 'review');
  }
});

test('known-ID reconciliation is buyer-bound, read-only, capped at twelve and exposes secrets only ephemerally for action', async () => {
  const f = fixture({ MULCH_CUSTOMER_SUBSCRIPTIONS_WHOP_API_KEY: 'DEDICATED_SYNTHETIC_READ' }); await f.signIn(); f.nativeStatus = 'requires_action';
  const created = await f.call('setup', { body: f.command() }); assert.equal(created.value.status, 'requires_action'); assert.equal(created.value.clientSecret, 'sint_secret_EPHEMERAL');
  assert.equal(created.value.nativeSetupIntentId, undefined); assert.doesNotMatch(JSON.stringify(f.setupRow()), /EPHEMERAL|DO_NOT_EXPOSE/);
  const path = '/api/customer-auth/setups/' + created.value.setupId;
  assert.equal((await f.call(path, { headers: { 'x-mulch-checkout-token': secret() } })).status, 404);
  for (let i = 0; i < 12; i++) assert.equal((await f.call(path)).value.clientSecret, 'sint_secret_EPHEMERAL');
  assert.equal((await f.call(path)).value.clientSecret, undefined); assert.equal(count(f, '/api/v1/setup_intents/sint_Test'), 12); assert.equal(f.setupRow().read_count, 12);
  assert.equal(count(f, '/api/v1/setup_intents', 'POST'), 1);
  const buyer = fixture({ MULCH_CUSTOMER_SUBSCRIPTIONS_WHOP_API_KEY: 'DEDICATED_SYNTHETIC_READ' }); await buyer.signIn(); buyer.nativeStatus = 'requires_action'; const pending = await buyer.call('setup', { body: buyer.command() });
  buyer.throwRead = true; assert.equal((await buyer.call('/api/customer-auth/setups/' + pending.value.setupId)).value.nativeSetupIntentId, undefined);
  buyer.throwRead = false; buyer.nativeStatus = 'succeeded'; const done = await buyer.call('/api/customer-auth/setups/' + pending.value.setupId);
  assert.equal(done.value.status, 'succeeded'); assert.equal(done.value.clientSecret, undefined); assert.equal(done.value.nativeSetupIntentId, 'sint_Test'); noPrivate(done.value);
  assert.equal((await buyer.call('/api/customer-auth/setups/' + pending.value.setupId)).value.status, 'succeeded'); assert.equal(count(buyer, '/api/v1/setup_intents/sint_Test'), 2);
});


test('setup scope authority comes only from an explicit well-formed token grant, never the requested scope or redirect', async () => {
  for (const scopes of [undefined, '', 'openid', 'member:payment_methods:use', 'openid member:payment_methods:use:other', 'OPENID member:payment_methods:use']) {
    const f = fixture(); f.scopes = scopes;
    const signed = await f.signIn();
    assert.equal(new URL(signed.started.value.authorizeUrl).searchParams.get('scope'), 'openid member:payment_methods:use');
    const session = [...f.data[names[1]].values()][0];
    const stored = new Vault(f.env.MULCH_CUSTOMER_AUTH_KEY).open(session.private_ciphertext, `mulch-customer-session:${session.id}`);
    assert.deepEqual(stored.scopes, (scopes || '').split(' ').filter(Boolean));
    const blocked = await f.call('setup', { body: f.command() });
    assert.equal(blocked.status, 403); assert.equal(blocked.value.error, 'customer_setup_scope_required');
    assert.equal(count(f, '/api/v1/setup_intents', 'POST'), 0); assert.equal(f.data[names[2]].size, 0);
    assert.equal((await f.controller.portalSession(f.authReq(), { storeId: f.store.id })).authenticated, true);
  }
  const explicit = fixture(); explicit.scopes = 'member:payment_methods:use openid openid'; await explicit.signIn();
  assert.equal((await explicit.call('setup', { body: explicit.command() })).value.status, 'succeeded');
  for (const scopes of [null, ['openid', 'member:payment_methods:use'], { scope: 'openid member:payment_methods:use' },
    'openid\tmember:payment_methods:use', 'openid\nmember:payment_methods:use', 'openid  member:payment_methods:use', ' openid', 'openid ', 'a'.repeat(8001)]) {
    const f = fixture(); f.scopes = scopes; await f.call('prepare');
    const start = await f.call('start'), state = new URL(start.value.authorizeUrl).searchParams.get('state');
    const result = await f.call(`/api/customer-auth/callback?state=${state}&code=x`);
    assert.equal(result.status, 401); assert.equal(f.data[names[1]].size, 0); noPrivate(result.value);
    assert.equal(count(f, '/oauth/userinfo'), 0); assert.equal(count(f, '/oauth/token'), 1);
    assert.equal((await f.call(`/api/customer-auth/callback?state=${state}&code=x`)).status, 401);
    assert.equal(count(f, '/oauth/token'), 1);
  }
});

test('dedicated reader must prove exact parent before any setup GET and never falls back after missing or failed authority', async () => {
  for (const mode of ['missing', 'wrong-parent', 'child-parent', 'unreadable-parent', 'denied-read']) {
    const f = fixture(mode === 'missing' ? {} : { MULCH_CUSTOMER_SUBSCRIPTIONS_WHOP_API_KEY: 'DEDICATED_SYNTHETIC_READ',
      WHOP_API_KEY: 'OTHER_APP_KEY', MULCH_MERCHANT_WHOP_API_KEY: 'OTHER_MERCHANT_KEY', MULCH_BILLING_API_KEY: 'OTHER_BILLING_KEY' });
    await f.signIn(); f.nativeStatus = 'requires_action'; const created = await f.call('setup', { body: f.command() });
    const row = f.setupRow(), path = '/api/customer-auth/setups/' + created.value.setupId;
    if (mode === 'wrong-parent') f.readerParent = 'biz_Other';
    if (mode === 'child-parent') f.readerParent = f.binding.accountId;
    if (mode === 'unreadable-parent') f.throwParent = true;
    if (mode === 'denied-read') f.throwRead = true;
    const result = await f.call(path); assert.equal(result.value.status, 'requires_action');
    assert.equal(result.value.clientSecret, undefined); assert.equal(result.value.nativeSetupIntentId, undefined); noPrivate(result.value);
    assert.equal(row.read_count, mode === 'denied-read' ? 1 : 0);
    assert.equal(count(f, '/api/v1/setup_intents/sint_Test'), mode === 'denied-read' ? 1 : 0);
    assert.equal(count(f, '/api/v1/accounts/me'), mode === 'missing' ? 0 : 1);
    assert.equal(count(f, '/api/v1/setup_intents', 'POST'), 1);
    for (const call of f.calls.filter(c => c.path.startsWith('/api/v1/') && c.init.method === 'GET')) {
      assert.equal(call.init.headers.Authorization, 'Bearer DEDICATED_SYNTHETIC_READ');
      assert.doesNotMatch(JSON.stringify(call.init), /OTHER_.*KEY|SYNTHETIC_NATIVE_ACCESS/);
    }
  }
});

test('server portal bridge exposes only native current-cookie identity and a separate minimal CSRF discovery DTO', async () => {
  const f = fixture(); f.scopes = undefined; await f.signIn();
  const before = { flows: f.data[names[0]].size, sessions: f.data[names[1]].size, setups: f.data[names[2]].size };
  const req = f.authReq('POST', { authorization: 'Bearer user_Forged', 'x-whop-user-token': 'user_Forged', 'x-customer-id': 'user_Forged' });
  const identity = await f.controller.verify(req, { storeId: f.store.id });
  assert.deepEqual(identity, { verified: true, storeId: f.store.id, customerId: f.subject, expiresAt: [...f.data[names[1]].values()][0].expires_at });
  assert.equal(Object.isFrozen(identity), true); assert.equal(await f.controller.verifyCsrf(req, identity), true);
  const discovery = await f.controller.portalSession(f.authReq(), { storeId: f.store.id });
  assert.deepEqual(discovery, { authenticated: true, csrfToken: f.csrf, expiresAt: identity.expiresAt });
  noPrivate(discovery); assert.deepEqual(Object.keys(discovery), ['authenticated', 'csrfToken', 'expiresAt']);
  assert.doesNotMatch(JSON.stringify(identity), /SYNTHETIC_NATIVE|mber_|payt_|provider|accountId|csrf/);
  assert.deepEqual({ flows: f.data[names[0]].size, sessions: f.data[names[1]].size, setups: f.data[names[2]].size }, before);
  assert.equal(f.calls.filter(c => c.init.method === 'POST' && c.path !== '/oauth/token').length, 0);
  assert.equal(await f.controller.verifyCsrf(req, { ...identity }), false); // Public identity data is not a server-issued proof.
  assert.equal(await f.controller.verifyCsrf(f.authReq('POST'), identity), false); // Proof is for this exact request.
  await assert.rejects(f.controller.verify(req, { storeId: f.store.id, customerId: 'user_Forged' }));
});

test('portal bridge rejects email/public subject/browser token, duplicate or expired cookies and cross-store requests', async () => {
  const f = fixture(); await f.signIn();
  for (const headers of [{ cookie: undefined }, { cookie: `${COOKIE}=${secret()}` }, { cookie: f.cookie + '; ' + f.cookie }]) {
    const req = f.authReq('GET', { ...headers, authorization: `Bearer ${f.access}`, 'x-whop-user-token': f.access,
      'x-customer-id': f.subject, 'x-customer-email': 'same-email@example.test' });
    const before = f.calls.length;
    await assert.rejects(f.controller.verify(req, { storeId: f.store.id }));
    await assert.rejects(f.controller.portalSession(req, { storeId: f.store.id }));
    assert.equal(f.calls.length, before);
    assert.equal(await f.controller.verifyCsrf(req, { verified: true, storeId: f.store.id, customerId: f.subject, expiresAt: new Date(Date.now() + 60000).toISOString() }), false);
  }
  await assert.rejects(f.controller.verify(f.authReq(), { storeId: randomUUID() }));
  await assert.rejects(f.controller.portalSession(f.authReq(), { storeId: randomUUID() }));
  await assert.rejects(f.controller.verify(f.authReq('GET', { 'x-mulch-checkout-token': secret() }), { storeId: f.store.id }));
  for (const info of [{ sub: 'user_Other', email: 'same-email@example.test' }, { email: 'same-email@example.test' }, { sub: 'mber_Public' }]) {
    f.userinfo = info;
    await assert.rejects(f.controller.verify(f.authReq(), { storeId: f.store.id }));
    await assert.rejects(f.controller.portalSession(f.authReq(), { storeId: f.store.id }));
  }
  f.userinfo = undefined; f.throwUserinfo = true;
  await assert.rejects(f.controller.portalSession(f.authReq(), { storeId: f.store.id })); f.throwUserinfo = false;
  [...f.data[names[1]].values()][0].expires_at = new Date(Date.now() - 1).toISOString();
  await assert.rejects(f.controller.verify(f.authReq(), { storeId: f.store.id }));
  await assert.rejects(f.controller.portalSession(f.authReq(), { storeId: f.store.id }));
});

test('portal CSRF proof rechecks same current cookie, native user and original owned Premium child/cart binding', async () => {
  const f = fixture(); await f.signIn();
  const req = f.authReq('POST'), identity = await f.controller.verify(req, { storeId: f.store.id });
  assert.equal(await f.controller.verifyCsrf(req, identity), true);
  for (const headers of [{ origin: undefined }, { origin: 'https://evil.example.test' }, { 'x-mulch-customer-csrf': undefined },
    { 'x-mulch-customer-csrf': secret() }, { cookie: `${COOKIE}=${secret()}` }]) {
    const original = { ...req.headers }; Object.assign(req.headers, headers);
    assert.equal(await f.controller.verifyCsrf(req, identity), false); req.headers = original;
  }
  for (const override of [{ accountId: 'biz_Other' }, { parentAccountId: 'biz_Other' }, { shopId: 'gid://shopify/Shop/2' }, { ownerId: randomUUID() }]) {
    f.bindingOverride = override;
    assert.equal(await f.controller.verifyCsrf(req, identity), false);
    await assert.rejects(f.controller.portalSession(req, { storeId: f.store.id }));
  }
  f.bindingOverride = undefined;
  f.store.plan = 'basic'; assert.equal(await f.controller.verifyCsrf(req, identity), false);
  await assert.rejects(f.controller.verify(req, { storeId: f.store.id })); f.store.plan = 'premium';
  f.store.consent = false; assert.equal(await f.controller.verifyCsrf(req, identity), false); f.store.consent = true;
  const expiry = f.c.capability_expires_at; f.c.capability_expires_at = new Date(Date.now() - 1).toISOString();
  assert.equal(await f.controller.verifyCsrf(req, identity), false); f.c.capability_expires_at = expiry;
  f.userinfo = { sub: 'user_Other', email: 'same-email@example.test' }; assert.equal(await f.controller.verifyCsrf(req, identity), false);
  f.userinfo = undefined; [...f.data[names[1]].values()][0].revoked_at = new Date().toISOString();
  assert.equal(await f.controller.verifyCsrf(req, identity), false);
});


test('checkout ignores bounded OAuth metadata without trusting forged scopes, account, store or subject', async () => {
  const f = fixture(); f.scopes = 'openid'; await f.call('prepare');
  const start = await f.call('start'), state = new URL(start.value.authorizeUrl).searchParams.get('state');
  const query = new URLSearchParams({ state, code: 'code_Metadata', scope: 'openid member:payment_methods:use admin',
    company_id: 'biz_Forged', account_id: 'biz_Forged', store_id: randomUUID(), customer_id: 'user_Forged', extra: '1' });
  const result = await f.call('/api/customer-auth/callback?' + query);
  assert.equal(result.status, 303); assert.equal(count(f, '/oauth/token'), 1);
  const exchange = f.calls.find(c => c.path === '/oauth/token');
  assert.deepEqual(Object.keys(exchange.body).sort(), ['grant_type','code','redirect_uri','client_id','code_verifier'].sort());
  assert.equal(exchange.body.code, 'code_Metadata');
  const row = [...f.data[names[1]].values()][0];
  assert.equal(row.subject, f.subject); assert.equal(row.account_id, f.binding.accountId); assert.equal(row.store_id, f.store.id);
  const data = new Vault(f.env.MULCH_CUSTOMER_AUTH_KEY).open(row.private_ciphertext, `mulch-customer-session:${row.id}`);
  assert.deepEqual(data.scopes, ['openid']);
  assert.equal((await f.call('session')).value.signedIn, true);
  assert.equal((await f.call('setup', { body: f.command() })).value.error, 'customer_setup_scope_required');
  assert.equal(count(f, '/api/v1/setup_intents', 'POST'), 0); assert.equal(f.data[names[2]].size, 0);
});

test('checkout exchanges encoded opaque printable codes unchanged, never as identifiers', async () => {
  for (const code of ['opaque+/=.%:~', 'opaque code', `opaque!\"#$%&'()*+,/:;<=>?@[\\]^\`{|}~`, 'a'.repeat(2048)]) {
    const f = fixture(); await f.call('prepare'); const start = await f.call('start');
    const state = new URL(start.value.authorizeUrl).searchParams.get('state');
    const result = await f.call('/api/customer-auth/callback?' + new URLSearchParams({ state, code }));
    assert.equal(result.status, 303); assert.equal(count(f, '/oauth/token'), 1);
    assert.equal(f.calls.find(c => c.path === '/oauth/token').body.code, code);
  }
});

test('checkout rejects duplicate or oversized metadata, provider errors and alternate authority before claim', async t => {
  t.mock.method(console, 'warn', () => {});
  const f = fixture(); await f.call('prepare'); const start = await f.call('start');
  const state = new URL(start.value.authorizeUrl).searchParams.get('state');
  const path = '/api/customer-auth/callback?' + new URLSearchParams({ state, code: 'code_Test' });
  for (const suffix of ['&state=' + state, '&code=other', '&extra=1&extra=2', '&extra=' + 'a'.repeat(4096),
    '&' + Array.from({ length: 15 }, (_, i) => `extra${i}=1`).join('&'), '&error=access_denied',
    '&error_description=DO_NOT_EXPOSE', '&error_uri=https://evil.example.test', '&iss=https://evil.example.test',
    '&access_token=DO_NOT_EXPOSE', '&id_token=DO_NOT_EXPOSE', '&token_type=Bearer', '&response=DO_NOT_EXPOSE']) {
    const result = await f.call(path + suffix); assert.equal(result.status, 401); noPrivate(result.value);
    assert.ok(result.value.reason); assert.equal([...f.data[names[0]].values()][0].consumed_at, null);
  }
  assert.equal((await f.call(path, { method: 'POST' })).value.reason, 'callback_shape_invalid');
  assert.equal(f.calls.length, 0); assert.equal(f.data[names[1]].size, 0); assert.equal(f.data[names[2]].size, 0);
});

test('checkout rejects control, non-ASCII and oversized opaque codes before consuming state', async t => {
  t.mock.method(console, 'warn', () => {});
  const f = fixture(); await f.call('prepare'); const start = await f.call('start');
  const state = new URL(start.value.authorizeUrl).searchParams.get('state');
  for (const code of ['', 'code\n', 'code\r', 'code\t', 'code\0', 'code\u007f', 'code\u200b', 'codeé', 'a'.repeat(2049)]) {
    const result = await f.call('/api/customer-auth/callback?' + new URLSearchParams({ state, code }));
    assert.equal(result.status, 401); assert.equal(result.value.reason, 'code_invalid');
    assert.equal([...f.data[names[0]].values()][0].consumed_at, null); noPrivate(result.value);
  }
  assert.equal(f.calls.length, 0); assert.equal(f.data[names[1]].size, 0);
});

test('checkout callback gives fixed safe cookie/state/flow diagnostics without logging private inputs', async t => {
  const output = []; t.mock.method(console, 'warn', value => output.push(JSON.parse(value)));
  const f = fixture(); await f.call('prepare'); const start = await f.call('start');
  const state = new URL(start.value.authorizeUrl).searchParams.get('state'), originalCookie = f.cookie;
  const path = '/api/customer-auth/callback?' + new URLSearchParams({ state, code: 'DO_NOT_EXPOSE_CODE' });
  for (const [headers, reason] of [[{ cookie: '' }, 'state_cookie_missing'],
    [{ cookie: `${COOKIE}=DO_NOT_EXPOSE` }, 'state_cookie_invalid'],
    [{ cookie: originalCookie + '; ' + originalCookie }, 'state_cookie_invalid'],
    [{ cookie: `${COOKIE}=${secret()}` }, 'flow_expired_or_used']]) {
    const result = await f.call(path, { headers });
    assert.deepEqual(Object.keys(result.value).sort(), ['error','message','reason']); assert.equal(result.value.reason, reason);
    assert.deepEqual(output.at(-1), { event: 'customer_checkout_sign_in_rejected', reason }); noPrivate(result.value);
  }
  const wrong = await f.call('/api/customer-auth/callback?' + new URLSearchParams({ state: secret(), code: 'DO_NOT_EXPOSE_CODE' }));
  assert.equal(wrong.value.reason, 'state_invalid');
  const flow = [...f.data[names[0]].values()][0]; flow.expires_at = new Date(Date.now() - 1).toISOString();
  assert.equal((await f.call(path)).value.reason, 'flow_expired_or_used');
  assert.equal(flow.consumed_at, null); assert.equal(f.calls.length, 0);
  assert.equal(JSON.stringify(output).includes(state), false); assert.equal(JSON.stringify(output).includes(originalCookie), false);
  noPrivate(output);
});

test('checkout cannot authorize a prepared but unstarted flow and never consumes its state', async t => {
  t.mock.method(console, 'warn', () => {});
  const f = fixture(); await f.call('prepare');
  const result = await f.call('/api/customer-auth/callback?' + new URLSearchParams({ state: secret(), code: 'code_Test' }));
  assert.equal(result.value.reason, 'flow_not_started'); assert.equal([...f.data[names[0]].values()][0].consumed_at, null);
  assert.equal(f.calls.length, 0); assert.equal(f.data[names[1]].size, 0);
});

test('financially expired checkout permits genuine OAuth under unchanged buyer capability without setup or payment', async () => {
  const f = fixture(), vault = new Vault(f.env.PAYLOAD_ENCRYPTION_KEY);
  const snapshot = vault.open(f.c.snapshot_ciphertext, `mulch-shopper-snapshot:${f.c.id}`);
  const expiredAt = new Date(Date.now() - 60000).toISOString(); snapshot.cart.expiresAt = expiredAt; f.c.expires_at = expiredAt;
  f.c.snapshot_ciphertext = vault.seal(snapshot, `mulch-shopper-snapshot:${f.c.id}`);
  const originalCapExpiry = f.c.capability_expires_at; await f.signIn();
  assert.equal(f.c.expires_at, expiredAt); assert.equal(f.c.capability_expires_at, originalCapExpiry);
  assert.equal(f.data[names[2]].size, 0);
  assert.deepEqual([...new Set(f.calls.map(c => c.path))].sort(), ['/oauth/token','/oauth/userinfo']);
  assert.ok(f.logs.filter(v => /\b(?:INSERT|UPDATE)\b/.test(v.sql)).every(v => /mulch_customer_auth_(?:flows|sessions)/.test(v.sql)));
});

test('checkout concurrent callbacks preserve one committed claim and exactly one token exchange', async t => {
  t.mock.method(console, 'warn', () => {});
  const f = fixture(); await f.call('prepare'); const start = await f.call('start');
  const state = new URL(start.value.authorizeUrl).searchParams.get('state');
  const path = '/api/customer-auth/callback?' + new URLSearchParams({ state, code: 'code_Concurrent' });
  const results = await Promise.all([f.call(path, { keepCookie: false }), f.call(path, { keepCookie: false })]);
  assert.deepEqual(results.map(r => r.status).sort(), [303,401]); assert.equal(count(f, '/oauth/token'), 1);
  assert.equal(f.data[names[1]].size, 1); assert.equal(f.data[names[2]].size, 0);
});


const initialExpected = f => ({ storeId:f.store.id,accountId:f.binding.accountId,checkoutId:f.c.id,offerId:f.offer.id,subject:f.subject });
const heldCheckoutContext = f => ({ row:clone(f.store),user:{id:f.store.owner_id},binding:{...f.binding,expiresAt:Date.now()+24000},
  native:{shop:f.store.shop_domain,shopId:f.binding.shopId,deadline:Date.now()+24000,read:async()=>assert.fail('The real checkout guard owns native read budget')},
  assertCurrent:async()=>assert.fail('Auth must not take a second native capability or duplicate checkout ownership reads') });

test('private initial-payment auth hook rechecks genuine cookie/MAC/userinfo/CSRF/capability with the real held checkout context and no nested lock',async()=>{
  const f=fixture();await f.signIn();const ownership=heldCheckoutContext(f),req=f.authReq('POST',{'x-mulch-checkout-token':f.cap});
  f.authority.context=async()=>assert.fail('Private recheck uses the current checkout context');
  f.authority.withStore=async()=>assert.fail('Shopify ownership lock must not reenter');
  const before=count(f,'/oauth/userinfo');
  const principal=await f.controller.authenticateForCheckout(req,initialExpected(f),ownership);
  assert.equal(principal.provider,'whop');assert.equal(principal.subject,f.subject);assert.equal(principal.accountId,f.binding.accountId);
  assert.equal(count(f,'/oauth/userinfo'),before+1);
  assert.equal(f.calls.filter(c=>c.init.method==='POST'&&c.path!=='/oauth/token').length,0);
  await assert.rejects(f.controller.authenticateForCheckout(f.authReq('GET'),initialExpected(f),ownership));
  await assert.rejects(f.controller.authenticateForCheckout(req,initialExpected(f),undefined));
});

test('private auth hook refuses manufactured identities, changed original checkout/offer/owner/account, bad origin/CSRF/capability and encrypted-session MAC',async()=>{
  const f=fixture();await f.signIn();const expected=initialExpected(f),ownership=heldCheckoutContext(f);
  for(const headers of [{cookie:undefined},{cookie:f.cookie+'; '+f.cookie},{origin:'https://evil.example.test'},
    {'x-mulch-customer-csrf':undefined},{'x-mulch-customer-csrf':secret()},{'x-mulch-checkout-token':undefined},{'x-mulch-checkout-token':secret()}]){
    const req=f.authReq('POST',{'x-mulch-checkout-token':f.cap,...headers,authorization:`Bearer ${f.access}`,'x-customer-id':f.subject});
    await assert.rejects(f.controller.authenticateForCheckout(req,expected,ownership));
  }
  const req=f.authReq('POST',{'x-mulch-checkout-token':f.cap});
  for(const replacement of [{subject:'user_Foreign'},{checkoutId:randomUUID()},{offerId:randomUUID()},{accountId:'biz_Foreign'},{storeId:randomUUID()}])
    await assert.rejects(f.controller.authenticateForCheckout(req,{...expected,...replacement},ownership));
  for(const replacement of [{user:{id:randomUUID()}},{binding:{...ownership.binding,accountId:'biz_Foreign'}},
    {native:{...ownership.native,deadline:Date.now()-1}},{row:{...ownership.row,owner_id:randomUUID()}}])
    await assert.rejects(f.controller.authenticateForCheckout(req,expected,{...ownership,...replacement}));
  const row=[...f.data[names[1]].values()][0];row.private_ciphertext='tampered-session-ciphertext';
  await assert.rejects(f.controller.authenticateForCheckout(req,expected,ownership));
});

test('private auth hook checks current expiry, revocation and session replacement after native userinfo before payment authority returns',async()=>{
  for(const scenario of ['expired','revoked','native-subject','revoked-during-read','expired-during-read','ciphertext-during-read','subject-during-read']){
    const f=fixture();await f.signIn();const row=[...f.data[names[1]].values()][0],req=f.authReq('POST',{'x-mulch-checkout-token':f.cap});
    if(scenario==='expired')row.expires_at=new Date(0).toISOString();
    if(scenario==='revoked')row.revoked_at=new Date().toISOString();
    if(scenario==='native-subject')f.userinfo={sub:'user_Foreign'};
    if(scenario.endsWith('during-read'))f.onUserinfo=async()=>{
      if(scenario==='revoked-during-read')row.revoked_at=new Date().toISOString();
      if(scenario==='expired-during-read')row.expires_at=new Date(0).toISOString();
      if(scenario==='ciphertext-during-read')row.private_ciphertext='tampered';
      if(scenario==='subject-during-read')row.subject='user_Foreign';
    };
    await assert.rejects(f.controller.authenticateForCheckout(req,initialExpected(f),heldCheckoutContext(f)));
    assert.equal(f.calls.filter(c=>c.init.method==='POST'&&c.path!=='/oauth/token').length,0);
  }
});


test('HTTP setup rejection preserves safe evidence once, reports a stop reason and never retries', async t => {
  const output=[]; t.mock.method(console,'warn',value=>output.push(JSON.parse(value)));
  for (const status of [400,403,429,500]) {
    const f=fixture(); await f.signIn(); const command=f.command(), requestId=randomUUID();
    f.setupResponse=new Response(JSON.stringify({error:{type:'bad_request',code:'insufficient_scope',message:'DO_NOT_EXPOSE ctok_Test SYNTHETIC_NATIVE_ACCESS'}}),
      {status,headers:{'x-request-id':requestId,'Idempotent-Replayed':'true'}});
    const saved=await f.call('setup',{body:command});
    assert.equal(saved.status,202);assert.equal(saved.value.status,'unknown');assert.equal(saved.value.canCheckStatus,false);
    assert.equal(saved.value.failureReason,status<500?'provider_refused':'provider_unavailable');
    const evidence=JSON.parse(f.outcomes.get(saved.value.setupId).outcome);
    assert.equal(evidence.kind,'http_error');assert.equal(evidence.httpStatus,status);assert.equal(evidence.providerCode,'insufficient_scope');
    assert.equal(evidence.providerRequestId,requestId);assert.equal(evidence.apiVersion,VERSION);assert.equal(evidence.replayed,true);
    assert.ok(Number.isSafeInteger(evidence.elapsedMs));noPrivate(evidence);noPrivate(saved.value);noPrivate(output);
    f.setupResponse=undefined;
    assert.deepEqual((await f.call('setup',{body:command})).value,saved.value);
    assert.deepEqual((await f.call('/api/customer-auth/setups/'+saved.value.setupId)).value,saved.value);
    assert.equal(count(f,'/api/v1/setup_intents','POST'),1);assert.equal(f.outcomes.size,1);
    assert.equal((await f.call('setup',{body:{...command,requestId:randomUUID()}})).status,409);
  }
});

test('malformed and missing-ID setup responses retain distinct evidence without promoting success', async t => {
  t.mock.method(console,'warn',()=>{});
  for(const [body,kind] of [['not-json','invalid_json'],['[]','invalid_shape'],[JSON.stringify({status:'succeeded'}),'missing_setup_id'],['x'.repeat(30001),'body_too_large']]) {
    const f=fixture();await f.signIn();f.setupResponse=new Response(body,{status:201});
    const saved=await f.call('setup',{body:f.command()});assert.equal(saved.value.status,'unknown');assert.equal(saved.value.failureReason,'response_invalid');
    assert.equal(saved.value.canCheckStatus,false);assert.equal(JSON.parse(f.outcomes.get(saved.value.setupId).outcome).kind,kind);
    assert.equal(f.setupRow().native_id,null);assert.equal(count(f,'/api/v1/setup_intents','POST'),1);noPrivate(saved.value);
  }
});

test('historical ID-less unknown remains unverified without manufacturing diagnostic evidence', async t => {
  t.mock.method(console,'warn',()=>{});const f=fixture();await f.signIn();f.throwSetup=true;
  const command=f.command(),saved=await f.call('setup',{body:command});f.outcomes.clear();f.throwSetup=false;
  const read=await f.call('/api/customer-auth/setups/'+saved.value.setupId);
  assert.equal(read.value.status,'unknown');assert.equal(read.value.failureReason,'evidence_unavailable');assert.equal(read.value.canCheckStatus,false);
  assert.equal(f.outcomes.size,0);assert.equal(count(f,'/api/v1/setup_intents','POST'),1);
  assert.deepEqual((await f.call('setup',{body:command})).value,read.value);
});

test('failed outcome persistence leaves the committed submission sealed and never reposts', async t => {
  const output=[];t.mock.method(console,'warn',value=>output.push(JSON.parse(value)));
  const f=fixture();await f.signIn();f.throwOutcome=true;const command=f.command();
  const failed=await f.call('setup',{body:command});assert.equal(failed.status,503);assert.ok(f.setupRow().submitted_at);
  assert.equal(f.setupRow().state,'submitting');noPrivate(failed.value);noPrivate(output);
  f.throwOutcome=false;const read=await f.call('setup',{body:command});assert.equal(read.value.status,'unknown');assert.equal(read.value.canCheckStatus,false);
  assert.equal(count(f,'/api/v1/setup_intents','POST'),1);assert.equal(f.outcomes.size,0);
});

test('customer Whop OAuth accepts https://app.mulchcheckout.com canonical origin for authorize, callback and setup return_url', async () => {
  const appOrigin = 'https://app.mulchcheckout.com';
  const f = fixture({ APP_ORIGIN: appOrigin });
  assert.equal(f.controller.configured, true);
  await f.call('prepare', { headers: { origin: appOrigin } });
  const start = await f.call('start', { headers: { origin: appOrigin } });
  assert.equal(start.status, 200);
  const authUrl = new URL(start.value.authorizeUrl);
  assert.equal(authUrl.searchParams.get('redirect_uri'), `${appOrigin}/api/customer-auth/callback`);
  const state = authUrl.searchParams.get('state');
  const cb = await f.call(`/api/customer-auth/callback?${new URLSearchParams({ state, code: 'code_AppOrigin' })}`);
  assert.equal(cb.status, 303);
  assert.equal(f.calls.find(c => c.path === '/oauth/token').body.redirect_uri, `${appOrigin}/api/customer-auth/callback`);
  const sess = await f.call('session', { headers: { origin: appOrigin } });
  assert.equal(sess.status, 200);
  assert.equal(sess.value.signedIn, true);
  const setup = await f.call('setup', { headers: { origin: appOrigin }, body: f.command() });
  assert.equal(setup.status, 200);
  assert.equal(f.calls.find(c => c.path === '/api/v1/setup_intents').body.return_url, `${appOrigin}/customer-subscriptions/checkouts/${f.c.id}/offers/${f.offer.id}`);
});
