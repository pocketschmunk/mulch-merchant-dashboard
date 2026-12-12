import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { Pool } from 'pg';
import { createCustomerPortalWhopAuth, CUSTOMER_PORTAL_POLICY } from '../../server/src/customer-portal-whop-auth.js';
import { createCustomerPortal } from '../../server/src/customer-portal.js';
import { createCustomerSubscriptionPortalAdapter } from '../../server/src/customer-subscription-portal-adapter.js';
import { fail } from '../../server/src/security.js';

const connectionString = process.env.TEST_DATABASE_URL;
const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(connectionString);
if (enabled) {
  const target = new URL(connectionString);
  if (!['postgres:', 'postgresql:'].includes(target.protocol) || target.hostname !== '127.0.0.1'
    || !/test/.test(target.pathname) || !target.port || target.search) throw Error('Only an explicitly isolated loopback test database is allowed.');
}
const origin = 'https://mulch-merchant-dashboard.onrender.com', parent = 'biz_9mMz04b8KEJcd7';
const sha = value => createHash('sha256').update(value).digest('hex');
function request(method, body, headers = {}) {
  const raw = body === undefined ? '' : JSON.stringify(body), req = Readable.from(raw ? [Buffer.from(raw)] : []);
  req.method = method; req.headers = { ...(raw ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(raw)) } : {}), ...headers };
  req.socket = { remoteAddress: '127.0.0.1' }; return req;
}
function response() {
  return { status: 0, headers: {}, body: '', setHeader(key, value) { this.headers[key.toLowerCase()] = value; },
    writeHead(status, headers = {}) { this.status = status; for (const [key, value] of Object.entries(headers)) this.setHeader(key, value); },
    end(value = '') { this.body += String(value); } };
}

test('standalone portal sign-in works against real disposable PostgreSQL without a checkout or native provider', { skip: !enabled }, async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('No actual provider call is permitted'));
  const schema = 'portal_auth_' + randomBytes(8).toString('hex'), admin = new Pool({ connectionString, max: 1 });
  await admin.query('CREATE SCHEMA ' + schema);
  const pool = new Pool({ connectionString, options: '-c search_path=' + schema + ',public', max: 5, statement_timeout: 10000 });
  try {
    for (const file of ['000_auth', '001_entitlements']) await pool.query(await readFile(new URL('../../server/migrations/' + file + '.sql', import.meta.url), 'utf8'));
    await pool.query(await readFile(new URL('../../fee-service/migrations/001_fee_ledger.sql', import.meta.url), 'utf8'));
    for (const file of ['002_app', '003_shopify', '004_merchant_shopify_apps', '005_merchant_whop_onboarding',
      '006_shopper_checkout', '007_shopper_orders', '008_shopper_completion', '009_customer_subscriptions',
      '010_customer_portal', '019_customer_portal_whop_auth', '019_customer_portal_whop_auth'])
      await pool.query(await readFile(new URL('../../server/migrations/' + file + '.sql', import.meta.url), 'utf8'));
    async function fixture(loseExchange = false) {
      const ownerId = randomUUID(), storeId = randomUUID(), suffix = randomBytes(6).toString('hex');
      const accountId = 'biz_P' + suffix, subject = 'user_P' + suffix, shop = 'portal-auth-' + suffix + '.myshopify.com';
      await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,$2,'Synthetic owner','email',clock_timestamp())", [ownerId, suffix + '@example.test']);
      await pool.query("INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,'Synthetic store',$3,'US')", [storeId, ownerId, shop]);
      await pool.query(`INSERT INTO mulch_merchant_whop_accounts(store_id,owner_id,parent_account_id,external_id,email,country,store_country,
        shop_domain,shop_id,app_origin,account_id,state,create_request,idempotency_key)
        VALUES($1::uuid,$2,$3,'mulch-store:' || $1::uuid::text,$4,'US','US',$5,'gid://shopify/Shop/1',$6,$7,'bound',
          jsonb_build_object('email',$4::text,'title','Mulch ' || left($1::uuid::text,8),'country','US','external_id','mulch-store:' || $1::uuid::text,
            'metadata',jsonb_build_object('mulch_store_id',$1::uuid::text),'send_customer_emails',false),'mulch-merchant-whop-v1:' || $1::uuid::text)`,
        [storeId, ownerId, parent, suffix + '@example.test', shop, origin, accountId]);
      let paid = true, exchanges = 0;
      const models = { async storeRow(owner, id) { if (!paid) fail('payment_required', 'Synthetic unpaid fixture.', 402);
        const row = (await pool.query('SELECT * FROM mulch_app_stores WHERE owner_id=$1 AND id=$2', [owner, id])).rows[0];
        assert.ok(row); return { ...row, plan: 'premium', consent: true }; } };
      const auth = createCustomerPortalWhopAuth({ pool,
        env: { APP_ORIGIN: origin, MULCH_CUSTOMER_AUTH_ENABLED: 'yes', MULCH_CUSTOMER_OAUTH_APP_ID: 'app_kvKMQEHEskWmPe', MULCH_CUSTOMER_AUTH_KEY: '57'.repeat(32) },
        models,
        fetcher: async (url, options) => {
          if (url === 'https://api.whop.com/oauth/token') {
            exchanges++; const flow = (await pool.query('SELECT * FROM mulch_customer_portal_auth_flows WHERE store_id=$1', [storeId])).rows[0];
            assert.ok(flow.consumed_at, 'The real state claim must already be committed before the exchange');
            const body = JSON.parse(options.body); assert.equal(body.client_id, 'app_kvKMQEHEskWmPe'); assert.equal(body.redirect_uri, origin + '/api/customer-auth/callback');
            assert.equal(body.company_id, undefined); assert.equal(body.client_secret, undefined);
            if (loseExchange) throw Error('Synthetic lost token-exchange response');
            return new Response(JSON.stringify({ access_token: 'SYNTHETIC_PORTAL_TOKEN', token_type: 'Bearer', expires_in: 3600 }), { status: 200 });
          }
          assert.equal(url, 'https://api.whop.com/oauth/userinfo'); assert.equal(options.headers.Authorization, 'Bearer SYNTHETIC_PORTAL_TOKEN');
          return new Response(JSON.stringify({ sub: subject, email: 'not-an-identity@example.test' }), { status: 200 });
        } });
      assert.equal(await auth.ready(), true);
      const started = response(); assert.equal(await auth.handleStart(request('POST', { accepted: true, policyVersion: CUSTOMER_PORTAL_POLICY }, { origin }), started,
        new URL(origin + `/api/customer-portal/stores/${storeId}/sign-in-start`)), true); assert.equal(started.status, 200);
      const authorize = new URL(JSON.parse(started.body).authorizeUrl), state = authorize.searchParams.get('state');
      assert.equal(authorize.searchParams.get('scope'), 'openid'); assert.match(authorize.searchParams.get('nonce'), /^[A-Za-z0-9_-]{43}$/);
      const stateCookie = started.headers['set-cookie'].split(';')[0], callbackUrl = new URL(origin + '/api/customer-auth/callback');
      callbackUrl.search = new URLSearchParams({ state, code: 'SyntheticCode' }).toString();
      return { auth, models, storeId, subject, state, stateCookie, callbackUrl, setPaid(value) { paid = value; }, exchanges: () => exchanges };
    }
    await t.test('real state claim, encrypted session, genuine-subject binding and exact issuer CSRF work without enrollment', async () => {
      const f = await fixture(), returned = response();
      f.callbackUrl.searchParams.set('scope', 'admin'); f.callbackUrl.searchParams.set('company_id', 'biz_Forged');
      f.callbackUrl.searchParams.set('extra', 'metadata-only');
      const missingCookie = response();
      await f.auth.maybeHandleCallback(request('GET'), missingCookie, f.callbackUrl);
      assert.equal(missingCookie.status, 401); assert.equal(JSON.parse(missingCookie.body).reason, 'state_cookie_missing');
      assert.equal(f.exchanges(), 0);
      assert.equal((await pool.query('SELECT consumed_at FROM mulch_customer_portal_auth_flows WHERE store_id=$1', [f.storeId])).rows[0].consumed_at, null);
      assert.equal(await f.auth.maybeHandleCallback(request('GET', undefined, { cookie: f.stateCookie }), returned, f.callbackUrl), true);
      assert.equal(returned.status, 303); assert.equal(returned.headers.location, `/customer-portal/${f.storeId}`);
      const cookie = returned.headers['set-cookie'].find(value => value.startsWith('__Host-mulch-customer-portal-auth=')).split(';')[0];
      const req = request('POST', undefined, { origin, cookie }), session = await f.auth.portalSession(req, { storeId: f.storeId });
      assert.equal(session.authenticated, true); req.headers['x-mulch-customer-csrf'] = session.csrfToken;
      const identity = await f.auth.verify(req, { storeId: f.storeId }); assert.equal(identity.customerId, f.subject);
      assert.equal(await f.auth.verifyCsrf(req, { ...identity }), false); assert.equal(await f.auth.verifyCsrf(request('POST', undefined, req.headers), identity), false);
      assert.equal(await f.auth.verifyCsrf(req, identity), true);
      const stored = (await pool.query('SELECT * FROM mulch_customer_portal_auth_sessions WHERE store_id=$1', [f.storeId])).rows[0];
      assert.equal(stored.subject, f.subject); assert.ok(stored.expires_at > stored.created_at); assert.ok(stored.expires_at - stored.created_at <= 3600000);
      assert.equal(stored.private_ciphertext.includes('SYNTHETIC_PORTAL_TOKEN'), false); assert.equal(stored.cookie_hash, sha(cookie.split('=')[1]));
      const replay = response(); await f.auth.maybeHandleCallback(request('GET', undefined, { cookie: f.stateCookie }), replay, f.callbackUrl);
      assert.equal(replay.status, 401); assert.equal(f.exchanges(), 1);
      const portal = createCustomerPortal({ pool, models: f.models, env: { APP_ORIGIN: origin },
        customerAuth: f.auth, subscriptionAdapter: createCustomerSubscriptionPortalAdapter({ pool, models: f.models }) });
      const signInUrl = new URL(origin + `/api/customer-portal/stores/${f.storeId}/sign-in`);
      const body = { accepted: true, policyVersion: CUSTOMER_PORTAL_POLICY }, denied = response();
      await portal.handle(request('POST', body, { origin, cookie }), denied, signInUrl);
      assert.equal(denied.status, 403);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_portal_sessions WHERE store_id=$1', [f.storeId])).rows[0].n, 0);
      const entered = response();
      await portal.handle(request('POST', body, { origin, cookie, 'x-mulch-customer-csrf': session.csrfToken }), entered, signInUrl);
      assert.equal(entered.status, 201, entered.body);
      const capability = JSON.parse(entered.body), listed = response();
      await portal.handle(request('GET', undefined, { 'x-mulch-portal-token': capability.token }), listed,
        new URL(origin + `/api/customer-portal/stores/${f.storeId}/subscriptions`));
      assert.equal(listed.status, 200); assert.deepEqual(JSON.parse(listed.body), { subscriptions: [], nativeVerified: false });
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_portal_sessions WHERE store_id=$1', [f.storeId])).rows[0].n, 1);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_customer_subscriptions WHERE store_id=$1', [f.storeId])).rows[0].n, 0);
      f.setPaid(false); assert.deepEqual(await f.auth.portalSession(req, { storeId: f.storeId }), { authenticated: false });
      assert.equal(await f.auth.verifyCsrf(req, identity), false);
    });
    await t.test('a lost exchange response consumes real state and can never create or repeat a customer session', async () => {
      const f = await fixture(true), first = response(); await f.auth.maybeHandleCallback(request('GET', undefined, { cookie: f.stateCookie }), first, f.callbackUrl);
      assert.equal(first.status, 503); assert.equal(f.exchanges(), 1);
      const replay = response(); await f.auth.maybeHandleCallback(request('GET', undefined, { cookie: f.stateCookie }), replay, f.callbackUrl);
      assert.equal(replay.status, 401); assert.equal(f.exchanges(), 1);
      assert.equal((await pool.query('SELECT count(*)::int AS count FROM mulch_customer_portal_auth_sessions WHERE store_id=$1', [f.storeId])).rows[0].count, 0);
    });
  } finally { await pool.end(); await admin.query('DROP SCHEMA ' + schema + ' CASCADE'); await admin.end(); }
});
