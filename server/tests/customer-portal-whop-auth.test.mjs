import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import createCustomerPortalWhopAuth, { createCustomerPortalWhopAuth as namedFactory, CUSTOMER_PORTAL_POLICY } from '../src/customer-portal-whop-auth.js';
import { Vault } from '../../fee-service/src/vault.js';
import { AppError } from '../src/security.js';

// Isolated SQL repository/native fetch fixtures only. No HTTP server, external
// provider, credentials, real DB, installation, gate changes or financial writes.
const ORIGIN = 'https://mulch-merchant-dashboard.onrender.com', APP = 'app_kvKMQEHEskWmPe', PARENT = 'biz_9mMz04b8KEJcd7';
const STATE_COOKIE = '__Host-mulch-customer-portal-state', SESSION_COOKIE = '__Host-mulch-customer-portal-auth';
const FLOWS = 'mulch_customer_portal_auth_flows', SESSIONS = 'mulch_customer_portal_auth_sessions';
const sha = s => createHash('sha256').update(s).digest('hex'), secret = () => randomBytes(32).toString('base64url');
const clone = v => structuredClone(v), now = () => new Date().toISOString();
const accepted = () => ({ accepted: true, policyVersion: CUSTOMER_PORTAL_POLICY });
function fixture(overrides = {}) {
  const env = { MULCH_CUSTOMER_AUTH_ENABLED: 'yes', MULCH_CUSTOMER_AUTH_KEY: '47'.repeat(32),
    MULCH_CUSTOMER_OAUTH_APP_ID: APP, APP_ORIGIN: ORIGIN, ...overrides };
  const store = { id: randomUUID(), owner_id: randomUUID(), shop_domain: 'portal-test.myshopify.com', country: 'US', plan: 'premium', consent: true,
    paid_until: new Date(Date.now() + 7200000).toISOString(), verification_expires_at: new Date(Date.now() + 7200000).toISOString() };
  const account = { store_id: store.id, owner_id: store.owner_id, shop_domain: store.shop_domain, store_country: 'US', shop_id: 'gid://shopify/Shop/1',
    state: 'bound', account_id: 'biz_TestChild', parent_account_id: PARENT, external_id: `mulch-store:${store.id}`, app_origin: ORIGIN };
  const tables = { [FLOWS]: new Map(), [SESSIONS]: new Map() }, logs = [], calls = [], rates = new Map(), jar = new Map();
  const f = { env, store, account, tables, logs, calls, rates, jar, schema: true, subject: 'user_ReturningBuyer', scope: 'openid',
    access: 'SYNTHETIC_NATIVE_ACCESS', refresh: 'SYNTHETIC_UNUSED_REFRESH', tokenExpires: 7200 };
  f.subscription = { id: randomUUID(), store_id: store.id, owner_id: store.owner_id, account_id: account.account_id,
    customer_subject: f.subject, parent_account_id: PARENT, shop_id: account.shop_id, shop_domain: store.shop_domain,
    provider: 'whop', environment: 'production', accepted_at: now(), state: 'active', canceled_at: null };
  async function query(sql, params = []) {
    logs.push({ sql, params: clone(params) });
    const result = rows => ({ rows: clone(rows), rowCount: rows.length });
    if (sql.includes('FROM mulch_schema_migrations WHERE version=19')) return result([{ ready: f.schema }]);
    if (sql.includes('LIMIT 0')) { if (f.missingColumn && sql.includes(f.missingColumn)) throw new Error('Synthetic missing column'); return result([]); }
    if (sql.startsWith('SELECT id,owner_id,shop_domain FROM mulch_app_stores')) return result(params[0] === store.id && !f.noStore ? [store] : []);
    if (sql.startsWith('SELECT * FROM mulch_merchant_whop_accounts')) {
      if (f.onAccountRead) await f.onAccountRead();
      return result(params[0] === store.id && !f.noAccount ? [account] : []);
    }
    if (sql.startsWith('SELECT * FROM mulch_customer_subscriptions')) return result(!f.noSubscription
      && params[0] === f.subscription.id && params[1] === f.subscription.store_id && params[2] === f.subscription.owner_id
      && params[3] === f.subscription.account_id && params[4] === f.subscription.customer_subject ? [f.subscription] : []);
    if (sql.startsWith('INSERT INTO mulch_portal_rate_limits')) {
      assert.match(params[0], /^[a-f0-9]{64}$/); assert.ok(sql.includes('clock_timestamp()'));
      const key = `${params[0]}:${Math.floor(Date.now() / 60000)}`, hits = Math.min((rates.get(key) || 0) + 1, params[1]);
      rates.set(key, hits); return result([{ hits }]);
    }
    if (sql.startsWith('SELECT * FROM ' + FLOWS)) {
      let rows = [...tables[FLOWS].values()];
      rows = sql.includes('state_hash=ANY') ? rows.filter(r => params[0].includes(r.state_hash)) : rows.filter(r => r.cookie_hash === params[0]);
      return result(rows);
    }
    if (sql.startsWith('SELECT * FROM ' + SESSIONS)) return result([...tables[SESSIONS].values()]
      .filter(r => r.cookie_hash === params[0] && !r.revoked_at && Date.parse(r.expires_at) > Date.now()));
    if (sql.startsWith('UPDATE ' + FLOWS)) {
      const row = tables[FLOWS].get(params[0]);
      if (!row || row.consumed_at || row.cookie_hash !== params[1] || row.state_hash !== params[2] || Date.parse(row.expires_at) <= Date.now()) return result([]);
      row.consumed_at = now(); f.consumptionCommitted = true; return result([row]);
    }
    const inserted = /INSERT INTO (mulch_customer_portal_auth_\w+)\(([^)]+)\)/.exec(sql);
    if (inserted) {
      const fields = inserted[2].split(',').slice(0, -2), table = inserted[1];
      assert.ok(sql.includes('clock_timestamp()')); assert.ok(inserted[2].endsWith(',created_at,expires_at'));
      const created = now();
      const expires = table === FLOWS ? Date.parse(created) + 600000 : Math.min(Date.parse(created) + 3600000, Date.parse(params[fields.length]) + params[fields.length + 1] * 1000);
      if (expires <= Date.parse(created)) return result([]);
      const row = { ...Object.fromEntries(fields.map((k, i) => [k, params[i]])), created_at: created, expires_at: new Date(expires).toISOString(), consumed_at: null, revoked_at: null };
      if (table === SESSIONS) assert.ok([...tables[FLOWS].values()].some(r => r.id === row.flow_id && r.consumed_at));
      tables[table].set(row.id, row); return result([row]);
    }
    assert.fail(`Unexpected isolated SQL: ${sql}`);
  }
  const models = { storeRow: async (ownerId, storeId) => {
    f.modelReads = (f.modelReads || 0) + 1;
    if (f.onModelRead) await f.onModelRead();
    if (ownerId !== store.owner_id || storeId !== store.id || f.noStore
      || Date.parse(store.paid_until) <= Date.now() || Date.parse(store.verification_expires_at) <= Date.now()) throw new AppError('not_found', 'Synthetic stale paid owner.', 404);
    return clone(store);
  } };
  async function fetcher(url, init) {
    assert.equal(new URL(url).origin, 'https://api.whop.com'); assert.equal(init.redirect, 'error');
    const path = new URL(url).pathname, body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ path, body, init: { ...init, signal: undefined } });
    let value;
    if (path === '/oauth/token') {
      assert.equal(init.method, 'POST'); assert.equal(init.headers.Authorization, undefined);
      assert.equal(init.headers['Content-Type'], 'application/json');
      assert.deepEqual(Object.keys(body).sort(), ['grant_type', 'client_id', 'code_verifier', 'code', 'redirect_uri'].sort());
      assert.equal(body.grant_type, 'authorization_code'); assert.equal(body.client_id, APP); assert.equal(body.redirect_uri, ORIGIN + '/api/customer-auth/callback');
      assert.match(body.code_verifier, /^[A-Za-z0-9_-]{43}$/); assert.equal(f.consumptionCommitted, true);
      assert.ok([...tables[FLOWS].values()].some(r => r.consumed_at));
      if (f.throwToken) throw new Error(`DO_NOT_EXPOSE ${f.access}`);
      value = { token_type: 'Bearer', access_token: f.access, refresh_token: f.refresh, expires_in: f.tokenExpires, scope: f.scope, ...f.tokenOverride };
    } else if (path === '/oauth/userinfo') {
      assert.equal(init.method, 'GET'); assert.equal(body, undefined); assert.equal(init.headers.Authorization, `Bearer ${f.access}`);
      if (f.throwUserinfo) throw new Error('DO_NOT_EXPOSE same-email@example.test');
      value = f.userinfo || { sub: f.subject, email: 'same-email@example.test', name: 'DO_NOT_EXPOSE' };
      if (f.onUserinfo) await f.onUserinfo();
    } else assert.fail(`Forbidden native path: ${path}`);
    if (f.providerStatus) return new Response('DO_NOT_EXPOSE', { status: f.providerStatus });
    return new Response(f.rawProvider ?? JSON.stringify(value), { status: 200, headers: f.providerHeaders || { 'Content-Type': 'application/json' } });
  }
  const pool = { query }; // Autocommitted durable claim; no transaction/network overlap.
  f.recreate = () => { f.controller = createCustomerPortalWhopAuth({ pool, models, env, fetcher }); }; f.recreate();
  f.startPath = `/api/customer-portal/stores/${store.id}/sign-in-start`;
  f.request = (method = 'GET', headers = {}, body) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]);
    Object.assign(req, { method, headers: { origin: ORIGIN, 'content-type': 'application/json', cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '), ...headers },
      socket: { remoteAddress: 'SYNTHETIC_IP_DO_NOT_STORE' } }); return req;
  };
  f.call = async (path = f.startPath, options = {}) => {
    const callback = path.startsWith('/api/customer-auth/callback'), method = options.method || (callback ? 'GET' : 'POST');
    const req = f.request(method, options.headers, callback || method === 'GET' ? undefined : options.body ?? accepted());
    const res = { headers: {}, status: 0, raw: '', setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      writeHead(s, h = {}) { this.status = s; for (const [k, v] of Object.entries(h)) this.setHeader(k, v); }, end(v = '') { this.raw += v; } };
    const handled = await f.controller[callback ? 'maybeHandleCallback' : 'handleStart'](req, res, new URL(path, ORIGIN));
    for (const c of [res.headers['set-cookie']].flat().filter(Boolean)) {
      if (options.keepCookies === false) continue;
      const [name, value] = c.split(';')[0].split('='); if (value) jar.set(name, value); else jar.delete(name);
    }
    return { ...res, handled, req, value: res.raw ? JSON.parse(res.raw) : null };
  };
  f.flow = () => [...tables[FLOWS].values()].at(-1); f.session = () => [...tables[SESSIONS].values()].at(-1);
  f.start = async () => { const r = await f.call(); assert.equal(r.status, 200); f.state = new URL(r.value.authorizeUrl).searchParams.get('state'); return r; };
  f.callbackPath = () => `/api/customer-auth/callback?state=${f.state}&code=code_Test`;
  f.signIn = async () => { const start = await f.start(), stateCookie = jar.get(STATE_COOKIE); const callback = await f.call(f.callbackPath());
    assert.equal(callback.status, 303); const session = await f.controller.portalSession(f.request(), { storeId: store.id });
    assert.equal(session.authenticated, true); f.csrf = session.csrfToken; return { start, callback, session, stateCookie }; };
  f.proofReq = (headers = {}) => f.request('POST', { 'x-mulch-customer-csrf': f.csrf, ...headers });
  return f;
}
const count = (f, path) => f.calls.filter(c => c.path === path).length;
const noPrivate = value => assert.doesNotMatch(JSON.stringify(value), /SYNTHETIC_NATIVE|DO_NOT_EXPOSE|same-email|SYNTHETIC_UNUSED/);
const expected = f => ({ storeId: f.store.id });

test('optional factory is inert, uses only four existing settings and requires schema19', async () => {
  assert.equal(createCustomerPortalWhopAuth, namedFactory); assert.equal(createCustomerPortalWhopAuth().configured, false);
  const f = fixture(); assert.equal(f.controller.configured, true); assert.equal(f.logs.length, 0); assert.equal(f.calls.length, 0);
  assert.equal(await f.controller.ready(), true); f.schema = false; assert.equal(await f.controller.ready(), false);
  f.schema = true; f.missingColumn = 'private_ciphertext'; assert.equal(await f.controller.ready(), false);
  assert.equal((await f.call()).status, 503);
  for (const override of [{ MULCH_CUSTOMER_AUTH_ENABLED: 'no' }, { MULCH_CUSTOMER_AUTH_KEY: '0'.repeat(64) }, { MULCH_CUSTOMER_AUTH_KEY: 'bad' },
    { MULCH_CUSTOMER_OAUTH_APP_ID: 'app_Other' }, { APP_ORIGIN: ORIGIN + '/' }, { APP_ORIGIN: 'http://test.example' }]) {
    const bad = fixture(override); assert.equal(bad.controller.configured, false); assert.equal((await bad.call()).status, 503); assert.equal(bad.calls.length, 0);
  }
  const four = { MULCH_CUSTOMER_AUTH_ENABLED: 'yes', MULCH_CUSTOMER_AUTH_KEY: '47'.repeat(32), MULCH_CUSTOMER_OAUTH_APP_ID: APP, APP_ORIGIN: ORIGIN };
  const guarded = new Proxy(four, { get(target, key) { assert.ok(key in target, `Forbidden credential/settings read ${key}`); return target[key]; } });
  assert.equal(createCustomerPortalWhopAuth({ pool: { query() {} }, models: { storeRow() {} }, env: guarded, fetcher() {} }).configured, true);
});

test('start matches only its exact path and requires POST, exact origin, bounded strict consent JSON', async () => {
  const f = fixture();
  for (const path of ['/api/customer-auth/callback', f.startPath + '/', '/api/customer-portal/stores/no/sign-in-start', f.startPath.replace('sign-in-start', 'sign-in')])
    assert.equal((await f.call(path)).handled, false);
  for (const options of [{ method: 'GET' }, { body: {} }, { body: { ...accepted(), customerId: 'user_Forged' } },
    { body: { accepted: false, policyVersion: CUSTOMER_PORTAL_POLICY } }, { body: { accepted: true, policyVersion: 'old' } }, { body: 'bad json' }]) {
    const response = await f.call(f.startPath, options); assert.equal(response.status, 400); noPrivate(response.value);
  }
  assert.equal((await f.call(f.startPath + '?x=1')).status, 400);
  for (const origin of [undefined, ORIGIN + '/', 'https://evil.example.test']) assert.equal((await f.call(f.startPath, { headers: { origin } })).status, 403);
  assert.equal((await f.call(f.startPath, { headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await f.call(f.startPath, { body: 'x'.repeat(65537) })).status, 413);
  assert.equal((await f.call(f.startPath, { headers: { 'content-length': '65537' } })).status, 413);
  assert.equal(f.tables[FLOWS].size, 0); assert.equal(f.calls.length, 0);
});

test('non-checkout start emits minimal exact openid PKCE URL and independent secure hashed-state cookie', async () => {
  const f = fixture(), start = await f.start(), url = new URL(start.value.authorizeUrl), row = f.flow();
  assert.deepEqual(Object.keys(start.value), ['authorizeUrl']); assert.equal(url.origin + url.pathname, 'https://api.whop.com/oauth/authorize');
  assert.deepEqual([...url.searchParams.keys()].sort(), ['client_id', 'redirect_uri', 'response_type', 'scope', 'state', 'nonce', 'code_challenge', 'code_challenge_method'].sort());
  assert.equal(url.searchParams.get('client_id'), APP); assert.equal(url.searchParams.get('scope'), 'openid'); assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('redirect_uri'), ORIGIN + '/api/customer-auth/callback'); assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.match(f.state, /^[A-Za-z0-9_-]{43}$/); assert.match(url.searchParams.get('code_challenge'), /^[A-Za-z0-9_-]{43}$/);
  const data = new Vault(f.env.MULCH_CUSTOMER_AUTH_KEY).open(row.private_ciphertext, `mulch-customer-portal-flow:${row.id}`);
  assert.equal(url.searchParams.get('code_challenge'), createHash('sha256').update(data.verifier).digest('base64url'));
  assert.match(url.searchParams.get('nonce'), /^[A-Za-z0-9_-]{43}$/); assert.equal(url.searchParams.get('nonce'), data.nonce);
  assert.equal(row.nonce_hash, sha(data.nonce)); assert.equal(new Set([data.nonce, data.verifier, f.state, f.jar.get(STATE_COOKIE)]).size, 4);
  assert.equal(row.state_hash, sha(f.state)); assert.equal(row.cookie_hash, sha(f.jar.get(STATE_COOKIE))); assert.notEqual(f.state, f.jar.get(STATE_COOKIE));
  assert.equal(row.policy_version, CUSTOMER_PORTAL_POLICY); assert.equal(Date.parse(row.expires_at) - Date.parse(row.created_at), 600000);
  assert.match(start.headers['set-cookie'], /^__Host-mulch-customer-portal-state=[A-Za-z0-9_-]{43}; Max-Age=600; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
  assert.doesNotMatch(JSON.stringify(row), new RegExp(`${f.state}|${data.verifier}|${data.nonce}|${f.jar.get(STATE_COOKIE)}`));
  assert.equal(f.calls.length, 0); assert.ok(f.modelReads >= 2); assert.equal(row.checkout_id, undefined); assert.equal(row.offer_id, undefined);
});

test('ordinary checkout callbacks are never intercepted, including a lingering own cookie with another state', async () => {
  const f = fixture(), other = secret();
  assert.equal((await f.call(`/api/customer-auth/callback?state=${other}&code=x`)).handled, false);
  f.jar.set('__Host-mulch-customer-auth', secret());
  assert.equal((await f.call(`/api/customer-auth/callback?state=${other}&code=x`)).handled, false);
  await f.start(); assert.equal((await f.call(`/api/customer-auth/callback?state=${other}&code=x`)).handled, false);
  assert.equal(await f.controller.maybeHandleCallback(f.request(), {}, new URL(ORIGIN + '/api/customer-auth/callback/extra')), false);
  assert.equal(f.calls.length, 0);
});

test('our durable state denies missing, wrong or duplicate cookie and malformed or duplicated matching callback', async () => {
  const f = fixture(); await f.start(); const cookie = `${STATE_COOKIE}=${f.jar.get(STATE_COOKIE)}`;
  for (const value of ['', `${STATE_COOKIE}=${secret()}`, cookie + '; ' + cookie, '__Host-mulch-customer-auth=' + secret()]) {
    const r = await f.call(f.callbackPath(), { headers: { cookie: value } }); assert.equal(r.handled, true); assert.equal(r.status, 401);
  }
  for (const path of [`/api/customer-auth/callback?state=${f.state}&state=${f.state}&code=x`, `/api/customer-auth/callback?state=${f.state}&error=access_denied`,
    `/api/customer-auth/callback?state=${f.state}&code=x&code=y`, `/api/customer-auth/callback?state=${f.state}&code=`, '/api/customer-auth/callback', '/api/customer-auth/callback?state=bad&code=x']) {
    const r = await f.call(path); assert.equal(r.handled, true); assert.equal(r.status, 401);
  }
  const many = `/api/customer-auth/callback?${Array.from({ length: 8 }, () => `state=${secret()}`).join('&')}&state=${f.state}&code=x`;
  assert.equal((await f.call(many, { headers: { cookie: '' } })).status, 401);
  assert.equal((await f.call(f.callbackPath(), { method: 'POST' })).status, 401);
  assert.equal(f.flow().consumed_at, null); assert.equal(f.calls.length, 0);
});

test('OAuth response metadata is ignored, not mistaken for scope, account or customer authority', async () => {
  const f = fixture(); await f.start();
  const r = await f.call(f.callbackPath() + '&scope=admin&company_id=biz_Forged&account_id=biz_Forged&customer_id=user_Forged&extra=1');
  assert.equal(r.status, 303); assert.equal(count(f, '/oauth/token'), 1);
  const exchange = f.calls.find(c => c.path === '/oauth/token');
  assert.equal(exchange.body.company_id, undefined); assert.equal(exchange.body.scope, undefined);
  assert.equal(f.session().account_id, f.account.account_id); assert.equal(f.session().subject, f.subject);
  const data = new Vault(f.env.MULCH_CUSTOMER_AUTH_KEY).open(f.session().private_ciphertext, `mulch-customer-portal-session:${f.session().id}`);
  assert.deepEqual(data.scopes, ['openid']);
  const absent = fixture(); await absent.start();
  const missingCookie = await absent.call(absent.callbackPath() + '&scope=openid', { headers: { cookie: '' } });
  assert.equal(missingCookie.status, 401); assert.equal(missingCookie.value.reason, 'state_cookie_missing');
  assert.equal(absent.flow().consumed_at, null); assert.equal(absent.calls.length, 0);
});

test('duplicate metadata, excessive query, provider error and alternate token or issuer authority cannot reach exchange', async () => {
  const f = fixture(); await f.start();
  for (const query of ['&scope=openid&scope=openid', '&extra=' + 'x'.repeat(4096),
    '&' + Array.from({ length: 15 }, (_, i) => `extra${i}=1`).join('&'),
    '&error=access_denied', '&error_description=DO_NOT_EXPOSE', '&error_uri=https://evil.example.test',
    '&iss=https://evil.example.test', '&access_token=DO_NOT_EXPOSE', '&id_token=DO_NOT_EXPOSE', '&token_type=Bearer', '&response=DO_NOT_EXPOSE']) {
    const r = await f.call(f.callbackPath() + query); assert.equal(r.status, 401); noPrivate(r.value);
  }
  assert.equal(f.flow().consumed_at, null); assert.equal(f.calls.length, 0);
});

test('callback diagnostics use fixed reasons only and never disclose secrets or raw parameters', async t => {
  const logs = []; t.mock.method(console, 'warn', value => logs.push(JSON.parse(value)));
  const f = fixture(); await f.start(); const original = f.jar.get(STATE_COOKIE);
  const cases = [
    [{ headers: { cookie: '' } }, 'state_cookie_missing'],
    [{ headers: { cookie: `${STATE_COOKIE}=DO_NOT_EXPOSE` } }, 'state_cookie_invalid'],
    [{ headers: { cookie: `${STATE_COOKIE}=${secret()}` } }, 'state_cookie_mismatch']
  ];
  for (const [options, reason] of cases) {
    const r = await f.call(f.callbackPath(), options);
    assert.deepEqual(Object.keys(r.value).sort(), ['error', 'message', 'reason']); assert.equal(r.value.reason, reason);
    assert.deepEqual(logs.at(-1), { event: 'customer_portal_sign_in_rejected', reason }); noPrivate(r.value);
  }
  f.flow().policy_version = 'old'; assert.equal((await f.call(f.callbackPath())).value.reason, 'policy_changed');
  f.flow().policy_version = CUSTOMER_PORTAL_POLICY; f.flow().expires_at = new Date(Date.now() - 1).toISOString();
  assert.equal((await f.call(f.callbackPath())).value.reason, 'flow_expired_or_used');
  assert.equal(f.flow().consumed_at, null); assert.equal(f.calls.length, 0);
  const serialized = JSON.stringify(logs); assert.equal(serialized.includes(f.state), false); assert.equal(serialized.includes(original), false);
  assert.equal(serialized.includes('code_Test'), false); noPrivate(logs);
});

test('callback consumes before exact public JSON exchange, sets independent session and redirects cleanly without PII', async () => {
  const f = fixture(); const checkoutCookie = secret(); f.jar.set('__Host-mulch-customer-auth', checkoutCookie);
  const signed = await f.signIn(); assert.equal(signed.callback.headers.location, `/customer-portal/${f.store.id}`);
  assert.equal(signed.callback.headers['cache-control'], 'private, no-store'); assert.equal(signed.callback.headers['referrer-policy'], 'no-referrer');
  assert.equal(signed.callback.raw, ''); assert.doesNotMatch(signed.callback.headers.location, /\?|token|code|state|user_|email/);
  assert.equal(f.jar.get('__Host-mulch-customer-auth'), checkoutCookie); assert.equal(f.jar.has(STATE_COOKIE), false);
  assert.match(signed.callback.headers['set-cookie'][1], /^__Host-mulch-customer-portal-auth=[A-Za-z0-9_-]{43}; Max-Age=\d+; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
  assert.equal(f.session().subject, f.subject); assert.notEqual(f.jar.get(SESSION_COOKIE), signed.stateCookie);
  assert.ok(f.flow().consumed_at); assert.equal(count(f, '/oauth/token'), 1); assert.equal(f.session().cookie_hash, sha(f.jar.get(SESSION_COOKIE)));
  assert.equal((await f.call(f.callbackPath(), { headers: { cookie: `${STATE_COOKIE}=${signed.stateCookie}` } })).status, 401);
  assert.equal(count(f, '/oauth/token'), 1); noPrivate([...f.tables[SESSIONS].values()]); noPrivate(signed.session);
});

test('concurrent callbacks have one atomic durable claim and only one exchange', async () => {
  const f = fixture(); await f.start();
  const results = await Promise.all([f.call(f.callbackPath(), { keepCookies: false }), f.call(f.callbackPath(), { keepCookies: false })]);
  assert.deepEqual(results.map(r => r.status).sort(), [303, 401]); assert.equal(count(f, '/oauth/token'), 1); assert.equal(f.tables[SESSIONS].size, 1);
});

test('uncertain token exchange is permanently single-use across controller recreation', async () => {
  const f = fixture(); await f.start(); f.throwToken = true;
  const r = await f.call(f.callbackPath()); assert.equal(r.status, 503); noPrivate(r.value); assert.ok(f.flow().consumed_at);
  f.throwToken = false; f.recreate(); assert.equal((await f.call(f.callbackPath())).status, 401);
  assert.equal(count(f, '/oauth/token'), 1); assert.equal(f.tables[SESSIONS].size, 0);
});

test('tampered durable nonce cannot reach exchange and its claimed state remains consumed', async () => {
  const f = fixture(); await f.start(); f.flow().nonce_hash = sha(secret());
  assert.equal((await f.call(f.callbackPath())).status, 401); assert.ok(f.flow().consumed_at);
  assert.equal(count(f, '/oauth/token'), 0); assert.equal(f.tables[SESSIONS].size, 0);
  assert.equal((await f.call(f.callbackPath())).status, 401);
});

test('narrowed or malformed explicit grant fails closed before userinfo, with no replay', async () => {
  for (const scope of [null, '', 'email', 'OPENID', 'openid:other', 'member:payment_methods:use', ['openid'], { scope: 'openid' },
    ' openid', 'openid ', 'openid  email', 'openid\temail', 'openid\nemail', 'a'.repeat(8001)]) {
    const f = fixture(); f.scope = scope; await f.start();
    const r = await f.call(f.callbackPath()); assert.equal(r.status, 401, JSON.stringify(scope)); noPrivate(r.value);
    assert.equal(count(f, '/oauth/userinfo'), 0); assert.equal(f.tables[SESSIONS].size, 0); assert.ok(f.flow().consumed_at);
    assert.equal((await f.call(f.callbackPath())).status, 401); assert.equal(count(f, '/oauth/token'), 1);
  }
  const valid = fixture(); valid.scope = 'email openid openid member:payment_methods:use'; await valid.signIn();
  const data = new Vault(valid.env.MULCH_CUSTOMER_AUTH_KEY).open(valid.session().private_ciphertext, `mulch-customer-portal-session:${valid.session().id}`);
  assert.deepEqual(data.scopes, ['openid']); assert.equal(data.refreshToken, undefined);
});

test('documented omitted token scope needs genuine openid userinfo and grants identification only', async () => {
  const f = fixture(); f.scope = undefined; await f.signIn();
  const req = f.proofReq(), identity = await f.controller.verify(req, expected(f));
  assert.equal(identity.customerId, f.subject); assert.equal(await f.controller.verifyCsrf(req, identity), true);
  const data = new Vault(f.env.MULCH_CUSTOMER_AUTH_KEY).open(f.session().private_ciphertext, `mulch-customer-portal-session:${f.session().id}`);
  assert.deepEqual(data.scopes, ['openid']); assert.equal(f.controller.setup, undefined);
  for (const modify of [x => { x.throwUserinfo = true; }, x => { x.userinfo = { email: 'same-email@example.test' }; }]) {
    const invalid = fixture(); invalid.scope = undefined; await invalid.start(); modify(invalid);
    const r = await invalid.call(invalid.callbackPath()); assert.notEqual(r.status, 303); assert.equal(invalid.tables[SESSIONS].size, 0);
    assert.ok(invalid.flow().consumed_at); noPrivate(r.value);
  }
});

test('invalid token contracts fail closed without userinfo or provider leakage', async () => {
  for (const override of [{ token_type: 'Basic' }, { token_type: 7 }, { access_token: '' }, { access_token: 'bad\nsecret' },
    { expires_in: '3600' }, { expires_in: 0 }, { expires_in: -1 }, { expires_in: null }]) {
    const f = fixture(); f.tokenOverride = override; await f.start(); const r = await f.call(f.callbackPath());
    assert.equal(r.status, 401); assert.equal(count(f, '/oauth/userinfo'), 0); assert.equal(f.tables[SESSIONS].size, 0); noPrivate(r.value);
  }
});

test('only current native user_ sub is authority, never email, public subject, JWT or provider account', async () => {
  for (const info of [{ email: 'same-email@example.test' }, { sub: 'same-email@example.test' }, { sub: 'public_Subject' }, { sub: 'biz_TestChild' },
    { sub: 'user_', user_id: 'user_Forged' }, { id: 'user_Forged', email: 'same-email@example.test' }]) {
    const f = fixture(); f.userinfo = info; await f.start(); const r = await f.call(f.callbackPath());
    assert.equal(r.status, 401); assert.equal(f.tables[SESSIONS].size, 0); noPrivate(r.value);
  }
  const f = fixture(); await f.signIn(); f.userinfo = { sub: 'user_Different', email: 'same-email@example.test' };
  assert.deepEqual(await f.controller.portalSession(f.request(), expected(f)), { authenticated: false });
  await assert.rejects(f.controller.verify(f.request(), expected(f)), e => e.code === 'customer_portal_auth_required');
});

test('start, callback, discovery and verify require exact durable child, shop, parent and external binding', async () => {
  const changes = [{ account_id: PARENT }, { account_id: 'biz_Other' }, { owner_id: randomUUID() }, { store_id: randomUUID() },
    { parent_account_id: 'biz_Other' }, { external_id: 'mulch-store:other' }, { shop_id: 'gid://shopify/Shop/2' },
    { shop_domain: 'other.myshopify.com' }, { state: 'blocked' }, { app_origin: 'https://other.example.test' }, { store_country: 'CA' }];
  for (const update of changes) {
    const f = fixture(); await f.start(); Object.assign(f.account, update);
    assert.equal((await f.call(f.callbackPath())).status, 409); assert.equal(count(f, '/oauth/token'), 0);
    const signed = fixture(); await signed.signIn(); Object.assign(signed.account, update);
    assert.deepEqual(await signed.controller.portalSession(signed.request(), expected(signed)), { authenticated: false });
    await assert.rejects(signed.controller.verify(signed.request(), expected(signed)));
  }
  for (const update of changes.filter(v => !v.account_id || v.account_id === PARENT).filter(v => !v.shop_id)) {
    const f = fixture(); Object.assign(f.account, update); assert.equal((await f.call()).status, 409); assert.equal(f.tables[FLOWS].size, 0);
  }
  const missing = fixture(); missing.noAccount = true; assert.equal((await missing.call()).status, 409);
});

test('current paid Premium, owner and consent are checked at start and every later proof', async () => {
  const changes = [{ plan: 'basic' }, { consent: false }, { owner_id: randomUUID() }, { shop_domain: 'other.myshopify.com' },
    { paid_until: new Date(Date.now() - 1).toISOString() }, { verification_expires_at: new Date(Date.now() - 1).toISOString() }];
  for (const update of changes) {
    const f = fixture(); await f.start(); Object.assign(f.store, update); assert.notEqual((await f.call(f.callbackPath())).status, 303); assert.equal(count(f, '/oauth/token'), 0);
    const signed = fixture(); await signed.signIn(); Object.assign(signed.store, update);
    assert.deepEqual(await signed.controller.portalSession(signed.request(), expected(signed)), { authenticated: false });
    await assert.rejects(signed.controller.verify(signed.request(), expected(signed)));
  }
  for (const update of changes.filter(v => !v.owner_id)) {
    const f = fixture(); Object.assign(f.store, update); assert.notEqual((await f.call()).status, 200); assert.equal(f.tables[FLOWS].size, 0);
  }
});

test('binding changes while awaiting native I/O or local model reads cannot establish or retain a session', async () => {
  const f = fixture(); await f.start(); f.onUserinfo = () => { f.account.account_id = 'biz_ChangedDuringRead'; };
  assert.equal((await f.call(f.callbackPath())).status, 409); assert.equal(f.tables[SESSIONS].size, 0);
  const signed = fixture(); await signed.signIn(); signed.onUserinfo = () => { signed.store.owner_id = randomUUID(); };
  await assert.rejects(signed.controller.verify(signed.request(), expected(signed)));
  const model = fixture(); model.onAccountRead = () => { model.store.paid_until = new Date(Date.now() - 1).toISOString(); };
  assert.equal((await model.call()).status, 404); assert.equal(model.tables[FLOWS].size, 0);
});

test('missing, expired, duplicate or enrollment-only cookies discover anonymous and cannot verify', async () => {
  const f = fixture(); assert.deepEqual(await f.controller.portalSession(f.request(), expected(f)), { authenticated: false }); assert.equal(f.calls.length, 0);
  f.jar.set('__Host-mulch-customer-auth', secret()); assert.deepEqual(await f.controller.portalSession(f.request(), expected(f)), { authenticated: false });
  const signed = await f.signIn(); const cookie = `${SESSION_COOKIE}=${f.jar.get(SESSION_COOKIE)}`;
  assert.deepEqual(await f.controller.portalSession(f.request('GET', { cookie: cookie + '; ' + cookie }), expected(f)), { authenticated: false });
  f.session().expires_at = new Date(Date.now() - 1).toISOString();
  assert.deepEqual(await f.controller.portalSession(f.request(), expected(f)), { authenticated: false });
  await assert.rejects(f.controller.verify(f.request(), expected(f))); noPrivate(signed.session);
  const flow = fixture(); await flow.start(); flow.flow().expires_at = new Date(Date.now() - 1).toISOString(); assert.equal((await flow.call(flow.callbackPath())).status, 401);
  assert.equal(count(flow, '/oauth/token'), 0);
});

test('minimal discovery and server-only verified identity are bound to store, session and native subject', async () => {
  const f = fixture(); const signed = await f.signIn();
  assert.deepEqual(Object.keys(signed.session), ['authenticated', 'csrfToken', 'expiresAt']); assert.match(f.csrf, /^[A-Za-z0-9_-]{43}$/);
  const req = f.proofReq(), identity = await f.controller.verify(req, expected(f));
  assert.deepEqual(Object.keys(identity), ['verified', 'storeId', 'customerId', 'expiresAt']); assert.equal(identity.customerId, f.subject); assert.equal(Object.isFrozen(identity), true);
  assert.equal(await f.controller.verifyCsrf(req, identity), true); assert.ok(count(f, '/oauth/userinfo') >= 4);
  await assert.rejects(f.controller.verify(f.request(), { storeId: randomUUID() }));
  assert.deepEqual(await f.controller.portalSession(f.request(), { storeId: randomUUID() }), { authenticated: false });
});

test('CSRF requires exact origin, exact identity object and same request provenance, never clones or another cookie', async () => {
  const f = fixture(); await f.signIn(); const req = f.proofReq(), identity = await f.controller.verify(req, expected(f));
  assert.equal(await f.controller.verifyCsrf(req, { ...identity }), false);
  assert.equal(await f.controller.verifyCsrf(f.proofReq(), identity), false);
  assert.equal(await f.controller.verifyCsrf(req, null), false);
  for (const header of [{ origin: ORIGIN + '/' }, { origin: 'https://evil.example.test' }, { origin: undefined },
    { 'x-mulch-customer-csrf': secret() }, { 'x-mulch-customer-csrf': undefined }, { cookie: `${SESSION_COOKIE}=${secret()}` }]) {
    const original = clone(req.headers); Object.assign(req.headers, header); assert.equal(await f.controller.verifyCsrf(req, identity), false); req.headers = original;
  }
  assert.equal(await f.controller.verifyCsrf(req, identity), true);
});

test('CSRF rechecks current session, native token and binding after original verification', async () => {
  for (const mutate of [f => { f.session().revoked_at = now(); }, f => { f.session().expires_at = new Date(Date.now() - 1).toISOString(); },
    f => { f.account.account_id = 'biz_Other'; }, f => { f.store.plan = 'basic'; }, f => { f.userinfo = { sub: 'user_Other', email: 'same-email@example.test' }; },
    f => { f.throwUserinfo = true; }, f => { f.session().id = randomUUID(); }, f => { f.session().csrf_hash = sha(secret()); }]) {
    const f = fixture(); await f.signIn(); const req = f.proofReq(), identity = await f.controller.verify(req, expected(f)); mutate(f);
    assert.equal(await f.controller.verifyCsrf(req, identity), false);
  }
});

test('revocation or expiry during userinfo prevents proof even after successful native response', async () => {
  for (const mutate of [f => { f.session().revoked_at = now(); }, f => { f.session().expires_at = new Date(Date.now() - 1).toISOString(); }]) {
    const f = fixture(); await f.signIn(); f.onUserinfo = () => mutate(f);
    await assert.rejects(f.controller.verify(f.request(), expected(f)));
  }
});

test('independent encrypted token and CSRF are domain-separated, with SQL-clock expiry at most one hour', async () => {
  for (const duration of [7200, 30]) {
    const f = fixture(); f.tokenExpires = duration; await f.signIn(); const row = f.session();
    const data = new Vault(f.env.MULCH_CUSTOMER_AUTH_KEY).open(row.private_ciphertext, `mulch-customer-portal-session:${row.id}`);
    assert.deepEqual(Object.keys(data).sort(), ['accessToken', 'csrf', 'scopes']); assert.equal(data.csrf, f.csrf); assert.equal(data.accessToken, f.access);
    assert.equal(row.csrf_hash, sha(f.csrf)); assert.ok(Date.parse(row.expires_at) - Date.parse(row.created_at) <= Math.min(duration, 3600) * 1000);
    assert.throws(() => new Vault(f.env.MULCH_CUSTOMER_AUTH_KEY).open(row.private_ciphertext, `mulch-customer-session:${row.id}`));
    noPrivate(row); assert.doesNotMatch(JSON.stringify(row), new RegExp(f.csrf));
    row.private_ciphertext = 'tampered'; assert.deepEqual(await f.controller.portalSession(f.request(), expected(f)), { authenticated: false });
  }
  const f = fixture(); f.tokenExpires = 0.001; await f.start(); f.onUserinfo = async () => { await new Promise(resolve => setTimeout(resolve, 10)); };
  assert.equal((await f.call(f.callbackPath())).status, 401); assert.equal(f.tables[SESSIONS].size, 0);
});

test('durable hashed-minute start, callback and discovery limits cap hits and survive recreation', async () => {
  const f = fixture(); for (let i = 0; i < 20; i++) assert.equal((await f.call()).status, 200);
  f.recreate(); assert.equal((await f.call()).status, 429); assert.equal((await f.call()).status, 429); assert.ok([...f.rates.values()].includes(21));
  const callback = fixture(); await callback.start();
  for (let i = 0; i < 30; i++) assert.equal((await callback.call(`/api/customer-auth/callback?state=${callback.state}&error=denied`)).status, 401);
  assert.equal((await callback.call(callback.callbackPath())).status, 429); assert.equal(count(callback, '/oauth/token'), 0);
  const discovery = fixture(); for (let i = 0; i < 120; i++) assert.deepEqual(await discovery.controller.portalSession(discovery.request(), expected(discovery)), { authenticated: false });
  discovery.recreate(); await assert.rejects(discovery.controller.portalSession(discovery.request(), expected(discovery)), e => e.status === 429);
  assert.doesNotMatch(JSON.stringify(f.logs), /SYNTHETIC_IP_DO_NOT_STORE/);
});

test('provider errors and bounded response parsing never expose raw objects, PII or tokens', async () => {
  for (const set of [f => { f.providerStatus = 403; }, f => { f.rawProvider = 'DO_NOT_EXPOSE invalid JSON'; },
    f => { f.rawProvider = JSON.stringify({ private: 'DO_NOT_EXPOSE' + 'a'.repeat(30001) }); },
    f => { f.providerHeaders = { 'Content-Length': '30001' }; }]) {
    const f = fixture(); await f.start(); set(f); const r = await f.call(f.callbackPath()); assert.equal(r.status, 503); noPrivate(r.value);
    assert.equal(f.tables[SESSIONS].size, 0); assert.ok(f.flow().consumed_at);
  }
  const f = fixture(); await f.signIn(); f.throwUserinfo = true; assert.deepEqual(await f.controller.portalSession(f.request(), expected(f)), { authenticated: false });
});

test('all writes are dedicated auth/rate rows; no capability, identity attachment, enrollment or provider money operation', async () => {
  const f = fixture(); await f.signIn(); const req = f.proofReq(), identity = await f.controller.verify(req, expected(f)); assert.equal(await f.controller.verifyCsrf(req, identity), true);
  for (const entry of f.logs.filter(v => /\b(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP)\b/.test(v.sql))) {
    assert.match(entry.sql, /(?:INSERT INTO mulch_customer_portal_auth_(?:flows|sessions)|UPDATE mulch_customer_portal_auth_flows|INSERT INTO mulch_portal_rate_limits)/);
    assert.doesNotMatch(entry.sql, /mulch_shopper_checkouts|mulch_customer_setup_intents|mulch_customer_subscriptions|mulch_portal_sessions|mulch_fee|mulch_entitlements/);
  }
  assert.deepEqual([...new Set(f.calls.map(c => c.path))].sort(), ['/oauth/token', '/oauth/userinfo']);
  assert.deepEqual(Object.keys(f.controller).sort(), ['configured', 'ready', 'handleStart', 'maybeHandleCallback', 'portalSession', 'verify', 'verifyCsrf', 'authenticate', 'beginPaymentMethodConsent', 'paymentMethodStatus',
    'createPaymentMethodSetup','completePaymentMethodSetup','currentMethodForSubscription','pinRenewalMethod'].sort());
  const principal = await f.controller.authenticate(req, { storeId: f.store.id, accountId: f.account.account_id });
  assert.equal(principal.provider, 'whop'); assert.equal(principal.subject, identity.customerId); assert.equal(principal.accountId, f.account.account_id);
  await assert.rejects(() => f.controller.authenticate(req, { storeId: f.store.id, accountId: 'biz_WrongChild' }));
  await assert.rejects(() => f.controller.authenticate(f.proofReq({ 'x-mulch-customer-csrf': 'x'.repeat(43) }), { storeId: f.store.id, accountId: f.account.account_id }), err => err.code === 'csrf_invalid');
  noPrivate(f.logs); assert.equal(f.session().capability_hash, undefined); assert.equal(f.session().checkout_id, undefined);
});

function methodScope(f) { return { storeId: f.store.id, customerId: f.subscription.customer_subject, accountId: f.account.account_id,
  subscriptionId: f.subscription.id, accepted: true, allowOffSession: true, policyVersion: CUSTOMER_PORTAL_POLICY }; }
async function beginMethod(f, scope = methodScope(f), headers = {}) {
  const response = { headers: {}, setHeader(name, value) { this.headers[name.toLowerCase()] = value; } };
  const value = await f.controller.beginPaymentMethodConsent(f.proofReq(headers), response, scope);
  const [name, cookieValue] = response.headers['set-cookie'].split(';')[0].split('='); f.jar.set(name, cookieValue);
  f.state = new URL(value.authorizeUrl).searchParams.get('state'); return { value, response };
}

test('existing-subscription payment status requires genuine sign-in and never treats enrollment as replacement', async () => {
  const f = fixture();
  assert.deepEqual(await f.controller.paymentMethodStatus(f.request(), methodScope(f)), { state: 'buyer_sign_in_required', consentAvailable: false,
    setupCreationAvailable: false, replacementImplemented: false, nativeVerified: false });
  await f.signIn();
  const value = await f.controller.paymentMethodStatus(f.request(), methodScope(f));
  assert.equal(value.state, 'buyer_oauth_consent_required'); assert.equal(value.consentAvailable, true);
  assert.equal(value.replacementImplemented, false); assert.equal(value.setupCreationAvailable, false); noPrivate(value);
  assert.equal((await f.controller.paymentMethodStatus(f.request(), { ...methodScope(f), customerId: 'user_OtherBuyer' })).consentAvailable, false);
  f.subscription.state = 'canceled'; assert.equal((await f.controller.paymentMethodStatus(f.request(), methodScope(f))).consentAvailable, false);
});

test('buyer permission has explicit existing-customer consent plus both genuine sign-in and its CSRF', async () => {
  const f = fixture(); await f.signIn();
  for (const change of [{ accepted: false }, { allowOffSession: false }, { policyVersion: 'old' }])
    await assert.rejects(beginMethod(f, { ...methodScope(f), ...change }), e => e.code === 'portal_consent_required');
  for (const headers of [{ 'x-mulch-customer-csrf': undefined }, { 'x-mulch-customer-csrf': secret() }, { cookie: '' }, { origin: 'https://foreign.test' }])
    await assert.rejects(beginMethod(f, methodScope(f), headers));
  for (const change of [{ customerId: 'user_Foreign' }, { accountId: PARENT }, { subscriptionId: randomUUID() }])
    await assert.rejects(beginMethod(f, { ...methodScope(f), ...change }));
  assert.equal(f.tables[FLOWS].size, 1, 'Only original openid flow exists; invalid consent cannot reserve escalation');
});

test('buyer permission emits the documented minimal PKCE scope and encrypts exact intended subscription/subject', async () => {
  const f = fixture(); await f.signIn(); const { value, response } = await beginMethod(f), url = new URL(value.authorizeUrl);
  assert.equal(url.searchParams.get('scope'), 'openid member:payment_methods:use');
  assert.equal(url.searchParams.get('redirect_uri'), ORIGIN + '/api/customer-auth/callback');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('company_id'), null); assert.equal(url.searchParams.get('login_hint'), null);
  assert.match(response.headers['set-cookie'], /HttpOnly; Secure; SameSite=Lax$/);
  assert.doesNotMatch(value.authorizeUrl, new RegExp(`${f.subscription.id}|${f.subject}`));
  const data = new Vault(f.env.MULCH_CUSTOMER_AUTH_KEY).open(f.flow().private_ciphertext, `mulch-customer-portal-flow:${f.flow().id}`);
  assert.deepEqual(data.replacement, { subscriptionId: f.subscription.id, subject: f.subject, accountId: f.account.account_id,
    ownerId: f.store.owner_id, allowOffSession: true, policyVersion: CUSTOMER_PORTAL_POLICY });
  noPrivate(f.flow()); assert.equal(f.flow().consumed_at, null);
});

test('only an explicit same-buyer grant advances to authorized but setup unavailable, never card replacement', async () => {
  const f = fixture(); await f.signIn(); await beginMethod(f); f.scope = 'openid member:payment_methods:use';
  const callback = await f.call(f.callbackPath()); assert.equal(callback.status, 303);
  const status = await f.controller.paymentMethodStatus(f.request(), methodScope(f));
  assert.deepEqual(status, { state: 'buyer_oauth_authorized_setup_unavailable', consentAvailable: true,
    setupCreationAvailable: false, replacementImplemented: false, nativeVerified: false });
  assert.equal((await f.controller.paymentMethodStatus(f.request(), { ...methodScope(f), subscriptionId: randomUUID() })).consentAvailable, false);
  assert.deepEqual([...new Set(f.calls.map(call => call.path))].sort(), ['/oauth/token', '/oauth/userinfo']);
  const data = new Vault(f.env.MULCH_CUSTOMER_AUTH_KEY).open(f.session().private_ciphertext, `mulch-customer-portal-session:${f.session().id}`);
  assert.deepEqual(data.scopes, ['openid', 'member:payment_methods:use']); noPrivate(status);
  f.recreate(); assert.deepEqual(await f.controller.paymentMethodStatus(f.request(), methodScope(f)), status);
  const next = await f.controller.portalSession(f.request(), { storeId: f.store.id }); assert.equal(next.authenticated, true);
});

test('narrowed or omitted new grant and a different Whop subject are terminal without setup or replay', async () => {
  for (const scope of [undefined, 'openid', 'openid member:payment_methods:manage', null]) {
    const f = fixture(); await f.signIn(); await beginMethod(f); f.scope = scope;
    const oldSessions = f.tables[SESSIONS].size, before = count(f, '/oauth/token');
    assert.equal((await f.call(f.callbackPath())).status, 401); assert.equal(f.tables[SESSIONS].size, oldSessions);
    f.recreate(); assert.equal((await f.call(f.callbackPath())).status, 401); assert.equal(count(f, '/oauth/token'), before + 1);
    assert.ok(f.flow().consumed_at); assert.equal((await f.controller.paymentMethodStatus(f.request(), methodScope(f))).state, 'buyer_oauth_consent_required');
  }
  const f = fixture(); await f.signIn(); await beginMethod(f); f.scope = 'openid member:payment_methods:use'; f.subject = 'user_DifferentOAuthBuyer';
  assert.equal((await f.call(f.callbackPath())).status, 401); assert.ok(f.flow().consumed_at); assert.equal(f.tables[SESSIONS].size, 1);
});

test('buyer consent callback remains isolated from unrelated checkout state and rechecks subscription ownership', async () => {
  const f = fixture(); await f.signIn(); await beginMethod(f); f.scope = 'openid member:payment_methods:use';
  const before = count(f, '/oauth/token');
  assert.equal((await f.call(`/api/customer-auth/callback?state=${secret()}&code=checkout`)).handled, false);
  assert.equal(count(f, '/oauth/token'), before);
  f.subscription.customer_subject = 'user_ChangedOwner';
  assert.equal((await f.call(f.callbackPath())).status, 401); assert.equal(count(f, '/oauth/token'), before);
  assert.ok(f.flow().consumed_at, 'Claimed flow cannot later replay after subscription changed');
});


test('portal shares opaque printable OAuth-code handling and preserves encoded code bytes', async () => {
  for (const code of ['opaque+/=.%:~', 'opaque code', 'a'.repeat(2048)]) {
    const f = fixture(); await f.start();
    const result = await f.call('/api/customer-auth/callback?' + new URLSearchParams({ state: f.state, code }));
    assert.equal(result.status, 303); assert.equal(count(f, '/oauth/token'), 1);
    assert.equal(f.calls.find(c => c.path === '/oauth/token').body.code, code);
  }
});

test('portal rejects control, non-ASCII and oversized opaque codes before consuming state', async t => {
  t.mock.method(console, 'warn', () => {});
  const f = fixture(); await f.start();
  for (const code of ['', 'code\n', 'code\r', 'code\t', 'code\0', 'code\u007f', 'code\u200b', 'codeé', 'a'.repeat(2049)]) {
    const result = await f.call('/api/customer-auth/callback?' + new URLSearchParams({ state: f.state, code }));
    assert.equal(result.status, 401); assert.equal(result.value.reason, 'code_invalid');
    assert.equal(f.flow().consumed_at, null); noPrivate(result.value);
  }
  assert.equal(f.calls.length, 0); assert.equal(f.tables[SESSIONS].size, 0);
});
