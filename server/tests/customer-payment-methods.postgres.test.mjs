import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID, createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { Pool } from 'pg';
import { Vault } from '../../fee-service/src/vault.js';
import { createCustomerPaymentMethods } from '../src/customer-payment-methods.js';
import { createCustomerPortalWhopAuth } from '../src/customer-portal-whop-auth.js';
import { createCustomerPortal, CUSTOMER_PORTAL_POLICY, isCustomerPortalPublicPath } from '../src/customer-portal.js';
const run = promisify(execFile), bin = '/usr/lib/postgresql/16/bin', origin = 'https://card-test.example', parent = 'biz_9mMz04b8KEJcd7';
const hash = s => createHash('sha256').update(s).digest('hex'), check = code => e => e.code === code;
const available = existsSync(join(bin, 'initdb')) && process.getuid?.() !== 0;
// Own disposable cluster. Never use DATABASE_URL, TEST_DATABASE_URL, live fetch,
// a mocked engine, installed secrets, provider writes or production accounts.
test('buyer-present replacement uses concrete OAuth, setup transport and immutable PostgreSQL receipts', { timeout: 120000, skip: !available }, async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('Ambient provider traffic forbidden'));
  const dir = await mkdtemp(join(tmpdir(), 'mulch-card-test-')), net = createServer();
  await new Promise(r => net.listen(0, '127.0.0.1', r)); const port = net.address().port; await new Promise(r => net.close(r));
  let started = false, pool;
  try {
    await run(join(bin, 'initdb'), ['-D', dir, '-A', 'trust', '-U', 'card_test', '--no-locale', '--encoding=UTF8']);
    await run(join(bin, 'pg_ctl'), ['-D', dir, '-l', join(dir, 'pg.log'), '-o', `-h 127.0.0.1 -p ${port} -k ${dir}`, '-w', 'start']); started = true;
    pool = new Pool({ host: '127.0.0.1', port, user: 'card_test', database: 'postgres', max: 8, statement_timeout: 10000 });
    await pool.query(`CREATE TABLE mulch_schema_migrations(version integer PRIMARY KEY);
      CREATE TABLE mulch_users(id uuid PRIMARY KEY);
      CREATE TABLE mulch_app_stores(id uuid PRIMARY KEY,owner_id uuid,shop_domain text,country text,consent boolean);
      CREATE TABLE mulch_shopper_checkouts(id uuid PRIMARY KEY);
      CREATE TABLE mulch_fee_attempts(id uuid PRIMARY KEY);
      CREATE TABLE mulch_merchant_whop_accounts(store_id uuid,owner_id uuid,account_id text UNIQUE,parent_account_id text,
        external_id text,shop_domain text,shop_id text,state text,app_origin text,store_country text,UNIQUE(store_id,owner_id));`);
    for (const file of ['009_customer_subscriptions','010_customer_portal','019_customer_portal_whop_auth','021_subscription_offer_extensions','024_customer_payment_methods'])
      await pool.query(await readFile(new URL('../migrations/' + file + '.sql', import.meta.url), 'utf8'));
    await pool.query(await readFile(new URL('../migrations/024_customer_payment_methods.sql', import.meta.url), 'utf8'));
    assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_schema_migrations WHERE version=24')).rows[0].n, 1);
    async function fixture(trial = false) {
      const storeId = randomUUID(), ownerId = randomUUID(), subscriptionId = randomUUID(), checkoutId = randomUUID(), suffix = subscriptionId.replaceAll('-', '');
      const accountId = `biz_Card${suffix}`, subject = `user_Card${suffix}`, memberId = `mber_Card${suffix}`;
      await pool.query('INSERT INTO mulch_users VALUES($1)', [ownerId]);
      await pool.query("INSERT INTO mulch_app_stores VALUES($1,$2,'card-test.myshopify.com','US',true)", [storeId, ownerId]);
      await pool.query('INSERT INTO mulch_shopper_checkouts VALUES($1)', [checkoutId]);
      await pool.query(`INSERT INTO mulch_merchant_whop_accounts VALUES($1,$2,$3,$4,$5,'card-test.myshopify.com','gid://shopify/Shop/43','bound',$6,'US')`,
        [storeId, ownerId, accountId, parent, `mulch-store:${storeId}`, origin]);
      const terms = trial ? { trialDays: 7, trialChargeMinor: '0', trialCreatesOrder: false } : {};
      const acceptedAt = new Date().toISOString(), nextAt = new Date(Date.parse(acceptedAt) + (trial ? 7 : 1) * 86400000).toISOString();
      await pool.query(`INSERT INTO mulch_customer_subscriptions(id,store_id,owner_id,request_id,request_hash,offer_id,offer_version,initial_checkout_id,
        provider,environment,api_date,parent_account_id,account_id,shop_id,shop_domain,product_id,customer_subject,member_id,setup_intent_id,
        payment_method_id,terms,terms_hash,snapshot_ciphertext,accepted_at,state,next_renewal_at,trial_ends_at)
        VALUES($1,$2,$3,$4,$5,$6,1,$7,'whop','production','2026-12-01',$8,$9,'gid://shopify/Shop/43','card-test.myshopify.com',
          'prod_CardTest',$10,$11,$12,$13,$14,$15,'original-encrypted-snapshot',$16,$17,$18,$19)`,
        [subscriptionId, storeId, ownerId, randomUUID(), hash('request'), randomUUID(), checkoutId, parent, accountId, subject, memberId,
          `sint_Original${suffix}`, `payt_Original${suffix}`, JSON.stringify(terms), hash(JSON.stringify(terms)), acceptedAt, trial ? 'trialing' : 'active', nextAt, trial ? nextAt : null]);
      const subscription = (await pool.query('SELECT * FROM mulch_customer_subscriptions WHERE id=$1', [subscriptionId])).rows[0];
      const jar = new Map(), calls = [], native = new Map(), f = { paid: true, postStatus: 'requires_action', getStatus: 'succeeded', mode: '', scopes: 'openid', infoSubject: subject };
      const env = { APP_ORIGIN: origin, MULCH_CUSTOMER_AUTH_ENABLED: 'yes', MULCH_CUSTOMER_AUTH_KEY: '73'.repeat(32), MULCH_CUSTOMER_OAUTH_APP_ID: 'app_kvKMQEHEskWmPe' };
      const models = { async storeRow(owner, sid) {
        const row = (await pool.query('SELECT * FROM mulch_app_stores WHERE id=$1 AND owner_id=$2', [sid, owner])).rows[0];
        if (!row || !f.paid) throw Error('Unpaid synthetic store'); return { ...row, plan: 'premium' };
      } };
      const fetcher = async (url, init) => {
        const path = new URL(url).pathname, body = init.body ? JSON.parse(init.body) : null; calls.push({ path, init, body });
        if (path === '/oauth/token') return Response.json({ access_token: 'SYNTHETIC_BUYER_OAUTH', token_type: 'Bearer', expires_in: 3600, scope: f.scopes });
        if (path === '/oauth/userinfo') return Response.json({ sub: f.infoSubject });
        assert.equal(init.headers.Authorization, 'Bearer SYNTHETIC_BUYER_OAUTH'); assert.equal(init.headers['Api-Version-Date'], '2026-12-18');
        assert.equal(init.redirect, 'error'); assert.ok(init.signal);
        if (path === '/api/v1/setup_intents') {
          assert.equal(init.method, 'POST'); assert.equal(body.account_id, accountId); assert.match(body.confirmation_token, /^ctok_/);
          assert.deepEqual(Object.keys(body).sort(), ['account_id','confirmation_token','currency','metadata','return_url']);
          assert.equal(body.currency, 'usd'); assert.equal(body.return_url, `${origin}/customer-portal/${storeId}`);
          assert.equal(init.headers['Idempotency-Key'], body.metadata.mulch_method_intent);
          if (f.mode === 'lost-post') throw Error('Synthetic network uncertainty');
          const n = { id: `sint_New${suffix}${native.size}`, account_id: accountId, member_id: memberId, user: { id: subject }, payment_method_type: 'card',
            payment_method_id: `payt_New${suffix}${native.size}`, metadata: body.metadata, return_url: body.return_url, status: f.postStatus };
          n.client_secret = f.postSecret === null ? null : `${n.id}_secret_SYNTHETIC`; native.set(n.id, n);
          if (f.mode === 'wrong-post-subject') return Response.json({ ...n, user: { id: 'user_Foreign' } }, { status: 201 });
          return Response.json(n, { status: 201 });
        }
        assert.equal(init.method, 'GET'); const n = native.get(path.split('/').at(-1)); assert.ok(n);
        let result = { ...n, status: f.getStatus };
        if (f.getSecret !== undefined) result.client_secret = f.getSecret;
        if (f.mode === 'wrong-get-id') result.id = 'sint_Foreign';
        if (f.mode === 'wrong-get-return-url') result.return_url = 'https://foreign.example';
        if (f.mode === 'wrong-get-member') result.member_id = 'mber_Foreign';
        if (f.mode === 'wrong-get-metadata') result.metadata = {};
        if (f.mode === 'wrong-get-account') result.account_id = parent;
        if (f.mode === 'wrong-get-subject') result.user = { id: 'user_Foreign' };
        if (f.mode === 'wrong-get-method-type') result.payment_method_type = 'us_bank_account';
        if (f.mode === 'same-card') result.payment_method_id = subscription.payment_method_id;
        return Response.json(result);
      };
      let auth = createCustomerPortalWhopAuth({ pool, models, env, fetcher });
      const scope = { storeId, customerId: subject, accountId, subscriptionId };
      const adapter = { configured: true, nativeVerified: false,
        async resolveAuthenticatedCustomer(s) { return { ...s, accountId, verified: true }; },
        async resolveCustomer(s) { return { ...s, accountId, verified: true }; },
        async listSubscriptions() { return [await this.getSubscription(scope)]; },
        async getSubscription(s) { return { ...s, id: subscriptionId, verified: true, title: 'Card test', status: 'active', currentPeriodEnd: null,
          cancelAtPeriodEnd: false, paused: false, capabilities: {} }; } };
      let portal = createCustomerPortal({ pool, models, env, subscriptionAdapter: adapter, customerAuth: auth });
      function req(body, headers = {}) {
        const r = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
        r.headers = { origin, 'content-type': 'application/json', cookie: [...jar].map(([k,v]) => `${k}=${v}`).join('; '), ...headers };
        r.socket = { remoteAddress: subscriptionId }; r.method = body === undefined ? 'GET' : 'POST'; return r;
      }
      function res() { return { headers: {}, status: 0, value: null, setHeader(k,v) { this.headers[k.toLowerCase()] = v; }, writeHead(s,h) { this.status = s; for (const [k,v] of Object.entries(h)) this.headers[k.toLowerCase()] = v; }, end(data) { if (data) this.value = JSON.parse(data); } }; }
      function cookies(response) { const c = response.headers['set-cookie']; for (const s of Array.isArray(c) ? c : c ? [c] : []) { const [k,v] = s.split(';')[0].split('='); if (v) jar.set(k,v); else jar.delete(k); } }
      async function oauth(method = false) {
        const response = res();
        if (method) await auth.beginPaymentMethodConsent(req({}, { 'x-mulch-customer-csrf': f.csrf }), response,
          { ...scope, accepted: true, allowOffSession: true, policyVersion: CUSTOMER_PORTAL_POLICY }).then(v => { response.value = v; });
        else await auth.handleStart(req({ accepted: true, policyVersion: CUSTOMER_PORTAL_POLICY }), response, new URL(`${origin}/api/customer-portal/stores/${storeId}/sign-in-start`));
        cookies(response); assert.ok(response.value.authorizeUrl);
        const authorize = new URL(response.value.authorizeUrl); assert.equal(authorize.searchParams.get('scope'), method ? 'openid member:payment_methods:use' : 'openid');
        f.scopes = method ? 'openid member:payment_methods:use' : 'openid'; const callback = res();
        await auth.maybeHandleCallback(req(), callback, new URL(`${origin}/api/customer-auth/callback?state=${authorize.searchParams.get('state')}&code=SYNTHETIC_CODE`));
        assert.equal(callback.status, 303, JSON.stringify(callback.value)); cookies(callback);
        f.csrf = (await auth.portalSession(req(), { storeId })).csrfToken;
      }
      async function publicCall(route, body, headers = {}) {
        const request = req(body, { 'x-mulch-customer-csrf': f.csrf, ...(f.session ? { 'x-mulch-portal-token': f.session.token, 'x-mulch-portal-csrf': f.session.csrfToken } : {}), ...headers });
        const response = res(); const handled = await portal.handle(request, response, new URL(`${origin}/api/customer-portal/stores/${storeId}/${route}`));
        assert.equal(handled, true); return response;
      }
      async function signin(method = true) {
        await oauth(); if (method) await oauth(true);
        const result = await publicCall('sign-in', { accepted: true, policyVersion: CUSTOMER_PORTAL_POLICY }); assert.equal(result.status, 201); f.session = result.value;
      }
      const command = () => ({ requestId: randomUUID(), confirmationToken: 'ctok_SYNTHETIC', expectedVersion: 0, accepted: true, allowOffSession: true, policyVersion: CUSTOMER_PORTAL_POLICY });
      const setupPath = `subscriptions/${subscriptionId}/payment-method/setup`, completePath = sid => `subscriptions/${subscriptionId}/payment-method/setups/${sid}/complete`;
      return Object.assign(f, { auth, models, env, scope, subscription, calls, native, req, signin, oauth, publicCall, command, setupPath, completePath,
        methods: createCustomerPaymentMethods({ pool, vault: new Vault(env.MULCH_CUSTOMER_AUTH_KEY), fetcher, origin }),
        recreate() { auth = createCustomerPortalWhopAuth({ pool, models, env, fetcher }); portal = createCustomerPortal({ pool, models, env, subscriptionAdapter: adapter, customerAuth: auth }); this.auth = auth; } });
    }
    await t.test('permission alone is not replacement; POST success is not replacement; GET commits one immutable overlay', async () => {
      const f = await fixture(); await f.signin();
      const status = await f.publicCall(`subscriptions/${f.subscription.id}/payment-method`);
      assert.equal(status.value.state, 'buyer_oauth_setup_ready'); assert.equal(status.value.nativeVerified, false); assert.equal(status.value.version, 0);
      f.postStatus = 'succeeded'; const command = f.command(), created = await f.publicCall(f.setupPath, command);
      assert.equal(created.status, 202); assert.equal(created.value.state, 'processing'); assert.equal(created.value.nativeVerified, false);
      assert.equal((await f.methods.currentMethodForSubscription(f.subscription)).version, 0);
      f.recreate(); assert.deepEqual((await f.publicCall(f.setupPath, command)).value, created.value);
      assert.equal(f.calls.filter(c => c.init.method === 'POST' && c.path.includes('setup_intents')).length, 1);
      const completed = await f.publicCall(f.completePath(created.value.setupId), {}); assert.equal(completed.status, 200); assert.equal(completed.value.state, 'succeeded');
      assert.equal(completed.value.nativeVerified, true); assert.equal(completed.value.version, 1);
      const overlay = await f.methods.currentMethodForSubscription(f.subscription); assert.equal(overlay.version, 1); assert.notEqual(overlay.paymentMethodId, f.subscription.payment_method_id);
      assert.equal(overlay.subject, f.subscription.customer_subject); assert.equal(overlay.memberId, f.subscription.member_id);
      assert.deepEqual((await pool.query('SELECT * FROM mulch_customer_subscriptions WHERE id=$1', [f.subscription.id])).rows[0], f.subscription);
      assert.deepEqual((await f.publicCall(f.completePath(created.value.setupId), {})).value, completed.value);
      const receipt = (await pool.query('SELECT * FROM mulch_customer_method_receipts WHERE subscription_id=$1', [f.subscription.id])).rows[0];
      assert.doesNotMatch(JSON.stringify(receipt), /payt_|sint_|SYNTHETIC_BUYER_OAUTH|ctok_/);
      await assert.rejects(pool.query('UPDATE mulch_customer_method_receipts SET version=2 WHERE id=$1', [receipt.id]), check('23514'));
      await assert.rejects(pool.query('DELETE FROM mulch_customer_method_receipts WHERE id=$1', [receipt.id]), check('23514'));
      await assert.rejects(pool.query('UPDATE mulch_customer_method_intents SET request_hash=$2 WHERE id=$1', [created.value.setupId, hash('changed')]), check('23514'));
      await assert.rejects(pool.query('UPDATE mulch_customer_method_intents SET private_ciphertext=$2 WHERE id=$1', [created.value.setupId,
        new Vault(f.env.MULCH_CUSTOMER_AUTH_KEY).seal({ changed: true }, `mulch-customer-method-intent:${created.value.setupId}`)]), check('23514'));
      await assert.rejects(pool.query('UPDATE mulch_customer_method_intents SET state=\'unknown\' WHERE id=$1', [created.value.setupId]), check('23514'));
      await assert.rejects(pool.query('UPDATE mulch_customer_subscriptions SET payment_method_id=\'payt_Rewritten\' WHERE id=$1', [f.subscription.id]), check('23514'));
      await assert.rejects(f.methods.currentMethodForSubscription({ ...f.subscription, member_id: 'mber_Foreign' }), check('portal_method_version_conflict'));
    });
    await t.test('concrete mutation requires portal capability, exact origin, two CSRF proofs and explicit recurring consent', async () => {
      const f = await fixture(); await f.signin();
      for (const headers of [{ 'x-mulch-portal-token': '' }, { 'x-mulch-portal-csrf': '' }, { 'x-mulch-customer-csrf': '' }, { origin: 'https://foreign.example' }])
        assert.ok((await f.publicCall(f.setupPath, f.command(), headers)).status >= 400);
      for (const change of [{ accepted: false }, { allowOffSession: false }, { policyVersion: 'old' }, { paymentMethodId: 'payt_Arbitrary' }])
        assert.ok((await f.publicCall(f.setupPath, { ...f.command(), ...change })).status >= 400);
      f.paid = false; assert.ok((await f.publicCall(f.setupPath, f.command())).status >= 400);
      assert.equal(f.calls.filter(c => c.init.method === 'POST' && c.path.includes('setup_intents')).length, 0);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_customer_method_intents WHERE subscription_id=$1', [f.subscription.id])).rows[0].n, 0);
    });
    await t.test('ordinary openid cannot use setup; native subject changes and narrowed permission cannot substitute buyer authority', async () => {
      const f = await fixture(); await f.signin(false); assert.ok((await f.publicCall(f.setupPath, f.command())).status >= 400);
      assert.equal((await f.publicCall(`subscriptions/${f.subscription.id}/payment-method`)).value.setupCreationAvailable, false);
      assert.equal(f.calls.filter(c => c.path.includes('setup_intents')).length, 0);
      await f.oauth(true); f.infoSubject = 'user_Foreign'; assert.ok((await f.publicCall(f.setupPath, f.command())).status >= 400);
    });
    await t.test('lost setup POST remains unknown across process restart and cannot create a second setup or receipt', async () => {
      const f = await fixture(); await f.signin(); f.mode = 'lost-post'; const command = f.command(), result = await f.publicCall(f.setupPath, command);
      assert.equal(result.value.state, 'unknown'); f.recreate(); assert.deepEqual((await f.publicCall(f.setupPath, command)).value, result.value);
      assert.equal((await f.publicCall(f.setupPath, f.command())).value.error, 'portal_method_unresolved');
      assert.equal((await f.publicCall(f.setupPath, { ...command, confirmationToken: 'ctok_CHANGED' })).value.error, 'portal_idempotency_conflict');
      assert.equal((await f.publicCall(f.completePath(result.value.setupId), {})).value.state, 'unknown');
      assert.equal(f.calls.filter(c => c.init.method === 'POST' && c.path.includes('setup_intents')).length, 1);
      assert.equal((await f.methods.currentMethodForSubscription(f.subscription)).version, 0);
    });
    await t.test('missing creation secret and rotated GET actions use only latest encrypted evidence without changing original binding', async () => {
      const f = await fixture(); await f.signin(); f.postStatus = 'processing'; f.postSecret = null;
      const command = f.command(), created = await f.publicCall(f.setupPath, command);
      assert.equal(created.value.state, 'processing'); assert.equal(created.value.clientSecret, undefined);
      const readIntent = async () => (await pool.query('SELECT * FROM mulch_customer_method_intents WHERE id=$1', [created.value.setupId])).rows[0];
      const original = await readIntent(); assert.equal(original.result_ciphertext, null);
      f.getStatus = 'requires_action'; f.getSecret = `${original.native_id}_secret_LATE`;
      const late = await f.publicCall(f.completePath(created.value.setupId), {});
      assert.equal(late.value.clientSecret, f.getSecret); assert.equal(late.value.nativeVerified, false); assert.equal(late.value.version, 0);
      let stored = await readIntent(); assert.doesNotMatch(stored.result_ciphertext, /secret_LATE/);
      assert.deepEqual(new Vault(f.env.MULCH_CUSTOMER_AUTH_KEY).open(stored.result_ciphertext, `mulch-customer-method-result:${stored.id}`), { clientSecret: f.getSecret });
      f.recreate(); f.getSecret = `${original.native_id}_secret_ROTATED`;
      const rotated = await f.publicCall(f.completePath(created.value.setupId), {});
      assert.equal(rotated.value.clientSecret, f.getSecret); assert.notEqual(rotated.value.clientSecret, late.value.clientSecret);
      assert.equal((await f.publicCall(f.setupPath, command)).value.clientSecret, f.getSecret);
      const status = await f.publicCall(`subscriptions/${f.subscription.id}/payment-method`);
      assert.equal(status.value.setup.clientSecret, f.getSecret);
      f.getSecret = null; assert.equal((await f.publicCall(f.completePath(created.value.setupId), {})).value.clientSecret, undefined);
      assert.equal((await readIntent()).result_ciphertext, null);
      f.getStatus = 'processing'; f.getSecret = `${original.native_id}_secret_STALE`;
      assert.equal((await f.publicCall(f.completePath(created.value.setupId), {})).value.clientSecret, undefined);
      assert.equal((await readIntent()).result_ciphertext, null);
      f.getStatus = 'requires_action'; await f.publicCall(f.completePath(created.value.setupId), {});
      f.getStatus = 'succeeded'; const done = await f.publicCall(f.completePath(created.value.setupId), {});
      assert.equal(done.value.state, 'succeeded'); assert.equal(done.value.clientSecret, undefined);
      stored = await readIntent(); assert.equal(stored.result_ciphertext, null);
      for (const key of ['private_ciphertext','request_hash','original_hash','native_id','base_version','submitted_at']) assert.deepEqual(stored[key], original[key]);
      assert.deepEqual((await pool.query('SELECT * FROM mulch_customer_subscriptions WHERE id=$1', [f.subscription.id])).rows[0], f.subscription);
      assert.equal(f.calls.filter(c => c.init.method === 'POST' && c.path.includes('setup_intents')).length, 1);
    });
    await t.test('native GET must match exact member, user, child, metadata and card type', async () => {
      const f = await fixture(); await f.signin(); const created = await f.publicCall(f.setupPath, f.command());
      assert.equal(created.value.state, 'requires_action'); assert.match(created.value.clientSecret, /^sint_.*_secret_/);
      const original = (await pool.query('SELECT * FROM mulch_customer_method_intents WHERE id=$1', [created.value.setupId])).rows[0];
      f.getStatus = 'requires_action'; f.getSecret = `${original.native_id}_secret_UNTRUSTED`;
      for (const mode of ['wrong-get-id','wrong-get-return-url','wrong-get-member','wrong-get-subject','wrong-get-account','wrong-get-metadata','wrong-get-method-type']) {
        f.mode = mode; const result = await f.publicCall(f.completePath(created.value.setupId), {}); assert.equal(result.status, 503);
        assert.equal(result.value.clientSecret, undefined);
        const unchanged = (await pool.query('SELECT * FROM mulch_customer_method_intents WHERE id=$1', [created.value.setupId])).rows[0];
        assert.equal(unchanged.result_ciphertext, original.result_ciphertext); assert.equal(unchanged.state, original.state);
        assert.equal((await f.methods.currentMethodForSubscription(f.subscription)).version, 0);
      }
      f.mode = ''; f.getStatus = 'processing'; const processing = await f.publicCall(f.completePath(created.value.setupId), {});
      assert.equal(processing.value.state, 'processing'); assert.equal(processing.value.clientSecret, undefined);
      assert.equal((await pool.query('SELECT * FROM mulch_customer_method_intents WHERE id=$1', [created.value.setupId])).rows[0].result_ciphertext, null);
      f.getStatus = 'succeeded'; const done = await f.publicCall(f.completePath(created.value.setupId), {});
      assert.equal(done.value.state, 'succeeded'); assert.equal(done.value.clientSecret, undefined);
      assert.equal((await pool.query('SELECT * FROM mulch_customer_method_intents WHERE id=$1', [created.value.setupId])).rows[0].result_ciphertext, null);
    });
    await t.test('replacement cannot race worker submission lock; immutable pins preserve submitted original identity', async () => {
      const f = await fixture(); await f.signin(); const client = await pool.connect();
      try {
        await client.query('SELECT pg_advisory_lock(hashtextextended($1,0))', [`mulch-customer-subscription:${f.subscription.id}`]);
        const rejected = await f.publicCall(f.setupPath, f.command()); assert.equal(rejected.value.error, 'customer_subscription_busy');
      } finally { await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))', [`mulch-customer-subscription:${f.subscription.id}`]); client.release(); }
      const cycleId = randomUUID(); await pool.query(`INSERT INTO mulch_customer_subscription_cycles(id,subscription_id,cycle_number,due_at) VALUES($1,$2,1,clock_timestamp())`, [cycleId, f.subscription.id]);
      const cycle = (await pool.query('SELECT * FROM mulch_customer_subscription_cycles WHERE id=$1', [cycleId])).rows[0];
      const pinClient = await pool.connect(); let pinned;
      try { await pinClient.query('BEGIN'); pinned = await f.methods.pinRenewalMethod(pinClient, f.subscription, cycle); await pinClient.query('COMMIT'); } finally { pinClient.release(); }
      await pool.query("UPDATE mulch_customer_subscription_cycles SET submission_started_at=clock_timestamp(),state='submitting' WHERE id=$1", [cycleId]);
      const created = await f.publicCall(f.setupPath, f.command()); await f.publicCall(f.completePath(created.value.setupId), {});
      assert.equal((await f.methods.currentMethodForSubscription(f.subscription)).version, 1);
      assert.equal(pinned.version, 0); assert.equal(pinned.paymentMethodId, f.subscription.payment_method_id);
      assert.deepEqual(await f.methods.pinRenewalMethod(pool, f.subscription, cycle), pinned);
      await assert.rejects(pool.query('DELETE FROM mulch_customer_cycle_methods WHERE cycle_id=$1', [cycleId]), check('23514'));
      const lateId = randomUUID(); await pool.query(`INSERT INTO mulch_customer_subscription_cycles(id,subscription_id,cycle_number,due_at,submission_started_at,state)
        VALUES($1,$2,2,clock_timestamp(),clock_timestamp(),'unknown')`, [lateId, f.subscription.id]);
      const late = (await pool.query('SELECT * FROM mulch_customer_subscription_cycles WHERE id=$1', [lateId])).rows[0];
      await assert.rejects(f.methods.pinRenewalMethod(pool, f.subscription, late), check('portal_method_version_conflict'));
    });
    await t.test('same-card verification is not replacement; wrong POST proof cannot be promoted to a receipt', async () => {
      const f = await fixture(); await f.signin(); f.mode = 'same-card'; const created = await f.publicCall(f.setupPath, f.command());
      assert.equal((await f.publicCall(f.completePath(created.value.setupId), {})).value.state, 'conflict');
      assert.equal((await f.methods.currentMethodForSubscription(f.subscription)).version, 0);
      const g = await fixture(); await g.signin(); g.mode = 'wrong-post-subject'; assert.equal((await g.publicCall(g.setupPath, g.command())).value.state, 'unknown');
      assert.equal((await g.methods.currentMethodForSubscription(g.subscription)).version, 0);
    });
    await t.test('single optimistic receipt survives concurrent completion and reauthorization allows the next exact method version', async () => {
      const f = await fixture(); await f.signin(); const created = await f.publicCall(f.setupPath, f.command());
      const results = await Promise.all([f.publicCall(f.completePath(created.value.setupId), {}), f.publicCall(f.completePath(created.value.setupId), {})]);
      assert.ok(results.some(r => r.value.state === 'succeeded'));
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_customer_method_receipts WHERE subscription_id=$1', [f.subscription.id])).rows[0].n, 1);
      const stale = await f.publicCall(f.setupPath, f.command()); assert.equal(stale.value.error, 'portal_method_version_conflict');
      await f.oauth(true);
      const status = await f.publicCall(`subscriptions/${f.subscription.id}/payment-method`);
      assert.equal(status.value.version, 1); assert.equal(status.value.setupCreationAvailable, true); assert.equal(status.value.setup, undefined);
      const next = await f.publicCall(f.setupPath, { ...f.command(), confirmationToken: 'ctok_NEWBUYERPRESENT', expectedVersion: 1 });
      assert.equal(next.value.version, 1); assert.equal((await f.publicCall(f.completePath(next.value.setupId), {})).value.version, 2);
      assert.equal((await f.methods.currentMethodForSubscription(f.subscription)).version, 2);
      assert.deepEqual((await pool.query('SELECT * FROM mulch_customer_subscriptions WHERE id=$1', [f.subscription.id])).rows[0], f.subscription);
    });
    await t.test('canceled native setup produces no method receipt and bounded processing GETs cannot create a second POST', async () => {
      const f = await fixture(); await f.signin(); const created = await f.publicCall(f.setupPath, f.command());
      f.getStatus = 'canceled'; assert.equal((await f.publicCall(f.completePath(created.value.setupId), {})).value.state, 'canceled');
      assert.equal((await f.methods.currentMethodForSubscription(f.subscription)).version, 0);
      f.getStatus = 'processing'; const pending = await f.publicCall(f.setupPath, { ...f.command(), confirmationToken: 'ctok_NEWAFTERCANCEL' });
      for (let i = 0; i < 26; i++) {
        const result = await f.methods.complete({ subscription: f.subscription, setupId: pending.value.setupId, token: 'SYNTHETIC_BUYER_OAUTH', recheck: async () => {} });
        assert.equal(result.nativeVerified, false);
      }
      const row = (await pool.query('SELECT * FROM mulch_customer_method_intents WHERE id=$1', [pending.value.setupId])).rows[0];
      assert.equal(row.read_count, 24); assert.equal(f.calls.filter(c => c.init.method === 'POST' && c.path.includes('setup_intents')).length, 2);
      assert.equal(f.calls.filter(c => c.init.method === 'GET' && c.path.endsWith(row.native_id)).length, 24);
    });
    await t.test('trialing card replacement preserves trial receipt and original cycle zero while later renewals select version one', async () => {
      const f = await fixture(true); await f.signin(); assert.equal(f.subscription.state, 'trialing');
      const cycleId = randomUUID(); await pool.query(`INSERT INTO mulch_customer_subscription_cycles(id,subscription_id,cycle_number,due_at,state)
        VALUES($1,$2,0,$3,'trial')`, [cycleId, f.subscription.id, f.subscription.trial_ends_at]);
      const cycle = (await pool.query('SELECT * FROM mulch_customer_subscription_cycles WHERE id=$1', [cycleId])).rows[0];
      const created = await f.publicCall(f.setupPath, f.command()); assert.equal(created.value.state, 'requires_action');
      assert.equal((await f.publicCall(f.completePath(created.value.setupId), {})).value.state, 'succeeded');
      assert.equal((await f.methods.currentMethodForSubscription(f.subscription)).version, 1);
      const originalPin = await f.methods.pinRenewalMethod(pool, f.subscription, cycle);
      assert.equal(originalPin.version, 0); assert.equal(originalPin.paymentMethodId, f.subscription.payment_method_id);
      assert.deepEqual((await pool.query('SELECT * FROM mulch_customer_subscriptions WHERE id=$1', [f.subscription.id])).rows[0], f.subscription);
      assert.deepEqual((await pool.query('SELECT * FROM mulch_customer_subscription_cycles WHERE id=$1', [cycleId])).rows[0], cycle);
      assert.equal(f.calls.some(c => /\/payments(?:\/|$)|\/memberships/.test(c.path)), false);
    });
    assert.ok(isCustomerPortalPublicPath(`/api/customer-portal/stores/${randomUUID()}/subscriptions/${randomUUID()}/payment-method/setup`));
    assert.equal(isCustomerPortalPublicPath(`/api/customer-portal/stores/${randomUUID()}/subscriptions/${randomUUID()}/payment-method/payt_Arbitrary`), false);
  } finally {
    await pool?.end(); if (started) await run(join(bin, 'pg_ctl'), ['-D', dir, '-m', 'immediate', 'stop']).catch(() => {}); await rm(dir, { recursive: true, force: true });
  }
});
