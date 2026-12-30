import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import net from 'node:net';
import pg from 'pg';
import { Models } from '../src/models.js';
import { createMerchantOnboarding } from '../src/merchant-onboarding.js';
import { MERCHANT_WHOP_PARENT } from '../src/merchant-whop.js';

const connection = process.env.TEST_DATABASE_URL;
const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(connection);
let database;
if (enabled) {
  database = new URL(connection);
  if (!['postgres:', 'postgresql:'].includes(database.protocol) || database.hostname !== '127.0.0.1'
    || !/^\/mulch_[a-z0-9_]+_test$/.test(database.pathname) || !database.port || database.search)
    throw new Error('Only an explicitly disposable loopback PostgreSQL fixture is permitted.');
}
const hash = value => createHash('sha256').update(value).digest('hex');
const opaque = () => randomBytes(32).toString('base64url');
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const fixtureEnv = () => ({ APP_ORIGIN: 'https://merchant.example.test', MULCH_MERCHANT_WHOP_ONBOARDING_ENABLED: 'yes',
  MULCH_MERCHANT_WHOP_PARENT_ACCOUNT_ID: MERCHANT_WHOP_PARENT, MULCH_MERCHANT_WHOP_API_KEY: `fixture-only-${randomUUID()}` });

test('neutral merchant onboarding: disposable PostgreSQL and supplied fixture providers only, no native calls', { skip: !enabled }, async t => {
  const socketConnect = net.Socket.prototype.connect;
  t.mock.method(net.Socket.prototype, 'connect', function (...args) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    const options = typeof first === 'object' && first !== null ? first : { port: first, host: typeof args[1] === 'string' ? args[1] : 'localhost' };
    assert.equal(options.host, '127.0.0.1'); assert.equal(Number(options.port), Number(database.port), 'External sockets forbidden');
    return socketConnect.apply(this, args);
  });
  t.mock.method(globalThis, 'fetch', () => assert.fail('All native fetch calls are forbidden'));
  const schema = `merchant_onboarding_${randomBytes(8).toString('hex')}`;
  const admin = new pg.Pool({connectionString:connection,max:1});
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ connectionString: connection, options:`-c search_path=${schema}`, max: 10 });
  const models = new Models(pool);
  const env = fixtureEnv();
  async function owner() {
    const user = { id: randomUUID(), email: `owner-${randomUUID()}@example.test`, name: 'Disposable fixture owner' };
    await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,$2,$3,'email',clock_timestamp())", [user.id, user.email, user.name]);
    return user;
  }
  async function session(user) {
    const value = { user, csrfToken: opaque() };
    await pool.query(`INSERT INTO mulch_auth_sessions(id,user_id,token_hash,csrf_token,expires_at)
      VALUES($1,$2,$3,$4,clock_timestamp()+interval '1 hour')`, [randomUUID(), user.id, hash(opaque()), value.csrfToken]);
    return value;
  }
  async function store(user = undefined, country = 'US') {
    user ||= await owner();
    const id = randomUUID(), entitlementId = randomUUID(), shop = `fixture-${randomUUID()}.myshopify.com`;
    await pool.query('INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,$3,$4,$5)', [id, user.id, 'Disposable fixture store', shop, country]);
    await pool.query(`INSERT INTO mulch_entitlements(id,user_id,store_id,provider_membership_id,provider_member_id,provider_user_id,
      provider_account_id,provider_variant_id,payment_id,plan,status,active,paid_until,verified_at,verification_expires_at)
      VALUES($1,$2,$3,$4,'mber_Fixture','user_Fixture','biz_Fixture','plan_Fixture','pay_Fixture','standard','active',true,
        clock_timestamp()+interval '30 days',clock_timestamp(),clock_timestamp()+interval '1 hour')`, [entitlementId, user.id, id, `mem_${randomBytes(10).toString('hex')}`]);
    return { user, session: await session(user), row: await models.storeRow(user.id, id), entitlementId,
      shopId: `gid://shopify/Shop/${BigInt('0x' + randomBytes(8).toString('hex')).toString()}` };
  }
  function fixture(context, options = {}) {
    const calls = [], nativeCalls = [], links = [], requests = [], accounts = new Map(); let approved = options.approved ?? true;
    const invoke = async (operation, value) => { calls.push(operation); await options.hook?.(operation, value); };
    const accountValue = saved => ({ id: saved.account_id, parent_account: { id: MERCHANT_WHOP_PARENT }, external_id: saved.external_id,
      email: saved.email, country: saved.country, status: 'active', verification: { individual: null, business: { status: approved ? 'approved' : 'pending' } },
      required_actions: [], capabilities: { accept_card_payments: 'active' }, payment_controls: { restricted_payment_methods: [] }, merchant_of_record: 'account' });
    const provider = {
      root: async () => { await invoke('root'); return options.root || { id: MERCHANT_WHOP_PARENT, parent_account: null, status: 'active', country: 'US' }; },
      create: async saved => {
        requests.push({ request: structuredClone(saved.create_request), key: saved.idempotency_key, email: saved.email, external: saved.external_id });
        // The exact request is durable in PostgreSQL BEFORE this fixture creation.
        const durable = (await pool.query('SELECT * FROM mulch_merchant_whop_accounts WHERE store_id=$1', [saved.store_id])).rows[0];
        assert.deepEqual(durable.create_request, saved.create_request); assert.equal(durable.idempotency_key, saved.idempotency_key); assert.ok(durable.create_started_at);
        const id = accounts.get(saved.external_id) || `biz_Fixture${randomBytes(10).toString('hex')}`;
        accounts.set(saved.external_id, id);
        await invoke('create', saved);
        return { ...accountValue({ ...saved, account_id: id }), status: null };
      },
      account: async saved => { await invoke('account', saved); return options.account ? options.account(saved, accountValue(saved)) : accountValue(saved); },
      verifications: async saved => {
        await invoke('verifications', saved);
        return [{ id: `idpf_${randomBytes(8).toString('hex')}`, kind: 'business', status: approved ? 'approved' : 'pending',
          account_ids: [saved.account_id], country: options.profileCountry || saved.country,
          owners: options.owners ?? [], requested_information: options.information ?? [],
          business_name: 'PRIVATE_PROFILE_NAME', email: 'PRIVATE_PROFILE_EMAIL', address: { line1: 'PRIVATE_PROFILE_ADDRESS' } }];
      },
      link: async (saved, nonce, useCase) => {
        links.push({ store: saved.store_id, account: saved.account_id, nonce, useCase });
        await invoke('link', saved);
        return options.link || { url: `https://whop.com/fixture/${useCase}/${opaque()}`, expiresAt: new Date(Date.now() + 600000).toISOString() };
      }
    };
    const entitlements = { access: async () => ({ hasAccess: options.paid !== false }) };
    const shopify = { withVerifiedOwnership: async (suppliedSession, row, work) => {
      nativeCalls.push(row.id); assert.equal(suppliedSession.user.id, row.owner_id);
      return work(options.native || { shop: row.shop_domain, shopId: context.shopId, deadline: Date.now() + 22000 });
    } };
    const service = createMerchantOnboarding({ pool, models, env: options.env || env, provider, entitlements, shopify });
    return { service, provider, calls, links, requests, accounts, nativeCalls, approve: value => { approved = value; } };
  }
  const saved = async context => (await pool.query('SELECT * FROM mulch_merchant_whop_accounts WHERE store_id=$1', [context.row.id])).rows[0];
  const run = (f, context, action = 'connect', country) => f.service.connection(context.session, context.row, action, country);
  async function renew(context) {
    await pool.query("UPDATE mulch_entitlements SET active=true,status='active',paid_until=clock_timestamp()+interval '30 days',verification_expires_at=clock_timestamp()+interval '1 hour' WHERE id=$1", [context.entitlementId]);
    await pool.query("UPDATE mulch_auth_sessions SET revoked_at=NULL,expires_at=clock_timestamp()+interval '1 hour' WHERE user_id=$1", [context.user.id]);
  }
  try {
    for (const file of ['../migrations/000_auth.sql', '../migrations/001_entitlements.sql', '../../fee-service/migrations/001_fee_ledger.sql',
      '../migrations/002_app.sql', '../migrations/003_shopify.sql']) await pool.query(await readFile(new URL(file, import.meta.url), 'utf8'));

    await t.test('feature off ignores absent schema but enforces selected-store paid ownership; enabled missing schema is fixed503', async () => {
      const context = await store(), f = fixture(context, { env: {} });
      const off = await f.service.status(context.row); assert.equal(off.configured, false); assert.equal(off.ready, false);
      assert.deepEqual(f.calls, []); assert.deepEqual(f.nativeCalls, []);
      await assert.rejects(run(f, context), { code: 'merchant_whop_unconfigured', status: 503 });
      const on = fixture(context); const unavailable = await on.service.status(context.row);
      assert.equal(unavailable.configured, true); assert.equal(unavailable.ready, false);
      await assert.rejects(run(on, context), error => { assert.equal(error.status, 503); assert.doesNotMatch(error.message, /SQL|mulch_merchant|PRIVATE/); return true; });
      await pool.query("UPDATE mulch_entitlements SET active=false WHERE id=$1", [context.entitlementId]);
      await assert.rejects(f.service.status(context.row), { code: 'not_found', status: 404 });
      assert.deepEqual(on.calls, []);
    });
    await pool.query(await readFile(new URL('../migrations/005_merchant_whop_onboarding.sql', import.meta.url), 'utf8'));

    await t.test('two paid-owned stores using the same email get distinct immutable native child intents; public responses contain no PII', async () => {
      const user = await owner(), a = await store(user), b = await store(user), fa = fixture(a), fb = fixture(b);
      const before = await fa.service.status(a.row); assert.equal(before.state, 'unconnected'); assert.equal(before.ready, true);
      const va = await run(fa, a, 'connect', 'GB'), vb = await run(fb, b);
      assert.equal(va.verificationApproved, true); assert.equal(va.registeredCountry, 'GB'); assert.equal(vb.registeredCountry, 'US');
      assert.equal(va.readyForPayments, false); assert.equal(vb.readyForPayments, false);
      const sa = await saved(a), sb = await saved(b);
      assert.equal(sa.email, user.email); assert.equal(sb.email, user.email); assert.notEqual(sa.account_id, sb.account_id);
      assert.notEqual(sa.external_id, sb.external_id); assert.notEqual(sa.idempotency_key, sb.idempotency_key);
      assert.equal(sa.shop_id, a.shopId); assert.equal(sa.parent_account_id, MERCHANT_WHOP_PARENT); assert.equal(sa.app_origin, env.APP_ORIGIN);
      assert.equal(sa.store_country, 'US'); assert.equal(sa.country, 'GB'); assert.equal(sa.create_request.send_customer_emails, false);
      assert.doesNotMatch(JSON.stringify([va, vb, sa.evidence]), /@|PRIVATE|Bearer|biz_|idpf_|client_secret|apiKey/);
      const statusCalls = fa.calls.length, nativeCalls = fa.nativeCalls.length;
      await fa.service.status(a.row); assert.equal(fa.calls.length, statusCalls); assert.equal(fa.nativeCalls.length, nativeCalls);
      await pool.query("UPDATE mulch_merchant_whop_accounts SET last_checked_at=clock_timestamp()-interval '6 minutes' WHERE store_id=$1", [a.row.id]);
      const stale = await fa.service.status(a.row); assert.equal(stale.state, 'stale'); assert.equal(stale.verificationApproved, false);
      assert.deepEqual(stale.requiredActions, ['refresh_evidence']);
    });

    await t.test('uncertain creation resumes the exact request/external ID/email/key, never a second child', async () => {
      const context = await store(); let failed = false;
      const f = fixture(context, { hook: async operation => { if (operation === 'create' && !failed) { failed = true; throw new Error('PRIVATE timeout secret@example.test'); } } });
      await assert.rejects(run(f, context), error => { assert.equal(error.status, 503); assert.doesNotMatch(error.message, /PRIVATE|@/); return true; });
      const initial = await saved(context); assert.equal(initial.account_id, null); assert.equal(initial.state, 'provisioning'); assert.equal(initial.last_checked_at, null);
      await pool.query('UPDATE mulch_users SET email=$2 WHERE id=$1', [context.user.id, `changed-${randomUUID()}@example.test`]);
      await assert.rejects(run(f, context, 'refresh'), { code: 'merchant_whop_not_connected' });
      assert.equal(f.requests.length, 1);
      const view = await run(f, context); assert.equal(view.accountCreated, true); assert.equal(f.accounts.size, 1);
      const latest = await saved(context); assert.equal(latest.email, initial.email); assert.equal(latest.external_id, initial.external_id);
      assert.deepEqual(latest.create_request, initial.create_request); assert.equal(latest.idempotency_key, initial.idempotency_key);
      assert.deepEqual(f.requests[0], f.requests[1]);
      await run(f, context, 'refresh'); await run(f, context, 'connect'); assert.equal(f.requests.length, 2);
    });

    await t.test('pending vs complete evidence requires explicit refresh; refresh never creates account or opens a hosted link', async () => {
      const context = await store(), f = fixture(context, { approved: false });
      const view = await run(f, context); assert.equal(view.state, 'verification_pending'); assert.equal(view.verificationApproved, false);
      assert.equal(view.readyForPayments, false); assert.equal((await saved(context)).evidence.card_capability, 'active');
      f.approve(true); assert.equal((await f.service.status(context.row)).verificationApproved, false, 'Read-only status does not refresh');
      const beforeRequests = f.requests.length, beforeLinks = f.links.length;
      const updated = await run(f, context, 'refresh'); assert.equal(updated.verificationApproved, true); assert.equal(updated.readyForPayments, false);
      assert.equal(f.requests.length, beforeRequests); assert.equal(f.links.length, beforeLinks); assert.equal(Object.hasOwn(updated, 'url'), false);
      const unconnected = await store(), blank = fixture(unconnected);
      await assert.rejects(run(blank, unconnected, 'refresh'), { code: 'merchant_whop_not_connected' });
      assert.deepEqual(blank.calls, []); assert.equal(await saved(unconnected), undefined);
    });

    await t.test('country declaration is connect-only uppercase and permanently bound; profile country never substitutes account declaration', async () => {
      const context = await store(), f = fixture(context, { profileCountry: 'US' });
      for (const [action, country] of [['connect', 'gb'], ['connect', 'GBR'], ['refresh', 'GB'], ['payouts', 'GB'], ['disconnect', undefined]])
        await assert.rejects(run(f, context, action, country), { code: 'invalid_input' });
      assert.deepEqual(f.calls, []);
      const view = await run(f, context, 'connect', 'GB'); assert.equal(view.verificationApproved, false);
      const binding = await saved(context); assert.equal(binding.evidence.identity_approved, true); assert.equal(binding.evidence.registered_country_verified, false);
      await assert.rejects(run(f, context, 'connect', 'US'), { code: 'invalid_input' });
      assert.equal((await saved(context)).account_id, binding.account_id); assert.equal((await saved(context)).country, 'GB');
      await pool.query("UPDATE mulch_app_stores SET country='CA' WHERE id=$1", [context.row.id]);
      await assert.rejects(run(f, context), { code: 'merchant_whop_binding_changed' });
      assert.equal((await saved(context)).state, 'blocked'); assert.equal((await saved(context)).account_id, binding.account_id);
      assert.equal((await f.service.status({ ...context.row, country: 'CA' })).state, 'blocked');
    });

    await t.test('verified durable sessions, global paid access, selected-store proof and fresh exact native ownership are required before creation', async () => {
      for (const mode of ['foreign', 'forged', 'revoked', 'expired', 'unverified', 'unpaid', 'expired-store', 'wrong-shop', 'wrong-native-id', 'expired-native']) {
        const context = await store(), foreign = await owner();
        const options = mode === 'unpaid' ? { paid: false } : mode === 'wrong-shop' ? { native: { shop: 'wrong.myshopify.com', shopId: context.shopId, deadline: Date.now() + 10000 } }
          : mode === 'wrong-native-id' ? { native: { shop: context.row.shop_domain, shopId: 'invalid', deadline: Date.now() + 10000 } }
          : mode === 'expired-native' ? { native: { shop: context.row.shop_domain, shopId: context.shopId, deadline: Date.now() - 1 } } : {};
        const f = fixture(context, options);
        if (mode === 'foreign') context.session = await session(foreign);
        if (mode === 'forged') context.session = { user: context.user, csrfToken: opaque() };
        if (mode === 'revoked') await pool.query('UPDATE mulch_auth_sessions SET revoked_at=clock_timestamp() WHERE user_id=$1', [context.user.id]);
        if (mode === 'expired') await pool.query("UPDATE mulch_auth_sessions SET expires_at=clock_timestamp()-interval '1 second' WHERE user_id=$1", [context.user.id]);
        if (mode === 'unverified') await pool.query('UPDATE mulch_users SET email_verified_at=NULL WHERE id=$1', [context.user.id]);
        if (mode === 'expired-store') {
          await store(context.user); // Another globally paid store cannot authorize this one.
          await pool.query("UPDATE mulch_entitlements SET verification_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [context.entitlementId]);
        }
        await assert.rejects(run(f, context), error => { assert.ok([401, 402, 404, 409].includes(error.status), mode); return true; });
        assert.deepEqual(f.calls, [], mode); assert.equal(await saved(context), undefined, mode);
      }
    });

    await t.test('parent, native owned shop and trusted application-origin mismatches block without replacing an existing account', async () => {
      for (const mode of ['parent', 'shop-id', 'app-origin', 'external-id', 'account-email']) {
        const context = await store(), first = fixture(context); await run(first, context); const before = await saved(context);
        const options = mode === 'parent' ? { root: { id: 'biz_Foreign', parent_account: null, country: 'US', status: 'active' } }
          : mode === 'shop-id' ? { native: { shop: context.row.shop_domain, shopId: 'gid://shopify/Shop/999999999999', deadline: Date.now() + 20000 } }
          : mode === 'app-origin' ? { env: { ...env, APP_ORIGIN: 'https://other.example.test' } }
          : { account: (_saved, account) => ({ ...account, ...(mode === 'external-id' ? { external_id: 'foreign-store' } : { email: 'foreign@example.test' }) }) };
        const next = fixture(context, options);
        await assert.rejects(run(next, context, 'refresh'), { status: 409 });
        const after = await saved(context); assert.equal(after.account_id, before.account_id); assert.equal(after.state, 'blocked');
        assert.equal(after.last_checked_at, null); assert.deepEqual(after.evidence, {});
        await assert.rejects(run(first, context), { code: 'merchant_whop_binding_blocked' });
        assert.equal(next.requests.length, 0);
      }
    });

    await t.test('nonce hashes bind store/owner/initiating session/use-case and expire/consume without any KYC unlock', async () => {
      const context = await store(), f = fixture(context, { approved: false }); await run(f, context);
      const nonce = f.links.at(-1).nonce, before = await saved(context);
      const rows = (await pool.query('SELECT * FROM mulch_merchant_whop_links WHERE store_id=$1', [context.row.id])).rows;
      assert.equal(rows.length, 1); assert.equal(rows[0].nonce_hash, hash(nonce)); assert.equal(rows[0].session_hash, hash(context.session.csrfToken));
      assert.equal(rows[0].use_case, 'account_onboarding'); assert.doesNotMatch(JSON.stringify(rows), new RegExp(nonce));
      const otherSession = await session(context.user);
      await assert.rejects(f.service.callback(otherSession, context.row, { state: nonce }), { code: 'merchant_whop_callback_invalid' });
      await assert.rejects(f.service.callback(context.session, context.row, { state: opaque() }), { code: 'merchant_whop_callback_invalid' });
      await assert.rejects(f.service.callback(context.session, context.row, { state: nonce, verified: true }), { code: 'merchant_whop_callback_invalid' });
      const foreign = await store(); await assert.rejects(f.service.callback(foreign.session, foreign.row, { state: nonce }), { status: 409 });
      const calls = f.calls.length, nativeCalls = f.nativeCalls.length;
      const acknowledged = await f.service.callback(context.session, context.row, { state: nonce }); assert.equal(acknowledged.acknowledged, true);
      assert.equal(f.calls.length, calls); assert.equal(f.nativeCalls.length, nativeCalls);
      assert.deepEqual((await saved(context)).evidence, before.evidence); assert.deepEqual((await saved(context)).last_checked_at, before.last_checked_at);
      assert.equal((await f.service.status(context.row)).verificationApproved, false);
      await assert.rejects(f.service.callback(context.session, context.row, { state: nonce }), { code: 'merchant_whop_callback_invalid' });
      await run(f, context); const expired = f.links.at(-1).nonce;
      await pool.query("UPDATE mulch_merchant_whop_links SET expires_at=created_at+interval '1 millisecond' WHERE nonce_hash=$1", [hash(expired)]); await wait(5);
      await assert.rejects(f.service.callback(context.session, context.row, { state: expired }), { code: 'merchant_whop_callback_invalid' });
      await run(f, context); const fresh = f.links.at(-1).nonce;
      await pool.query('UPDATE mulch_auth_sessions SET revoked_at=clock_timestamp() WHERE csrf_token=$1', [context.session.csrfToken]);
      await assert.rejects(f.service.callback(context.session, context.row, { state: fresh }), { code: 'unauthenticated' });
    });

    await t.test('Manage payouts only opens exact child payouts_portal after fresh verified identity; no withdrawals/transfers/settings calls', async () => {
      const context = await store(), f = fixture(context); await run(f, context); const before = await saved(context);
      const result = await run(f, context, 'payouts'); assert.equal(result.verificationApproved, true); assert.equal(result.readyForPayments, false);
      assert.equal(f.links.at(-1).useCase, 'payouts_portal'); assert.equal(f.links.at(-1).account, before.account_id); assert.equal(f.requests.length, 1);
      assert.ok(f.calls.every(call => ['root', 'create', 'account', 'verifications', 'link'].includes(call)));
      const acknowledged = await f.service.callback(context.session, context.row, { state: f.links.at(-1).nonce }); assert.equal(acknowledged.acknowledged, true);
      f.approve(false); const linkCount = f.links.length;
      await assert.rejects(run(f, context, 'payouts'), { code: 'merchant_whop_not_verified' }); assert.equal(f.links.length, linkCount);
      assert.equal((await saved(context)).account_id, before.account_id); assert.equal((await saved(context)).last_checked_at, null);
      const blank = await store(), notConnected = fixture(blank);
      await assert.rejects(run(notConnected, blank, 'payouts'), { code: 'merchant_whop_not_connected' }); assert.deepEqual(notConnected.calls, []);
    });

    await t.test('same-store actions serialize across instances, retaining a single durable account intent', async () => {
      const context = await store(); let enter, release;
      const entered = new Promise(resolve => { enter = resolve; }), gate = new Promise(resolve => { release = resolve; });
      const f = fixture(context, { hook: async operation => { if (operation === 'create') { enter(); await gate; } } });
      const first = run(f, context); await entered;
      const second = fixture(context);
      await assert.rejects(run(second, context), { code: 'merchant_whop_busy' });
      assert.deepEqual(second.calls, []); release(); const result = await first; assert.equal(result.accountCreated, true);
      assert.equal((await pool.query('SELECT COUNT(*)::int AS count FROM mulch_merchant_whop_accounts WHERE store_id=$1', [context.row.id])).rows[0].count, 1);
      assert.equal(f.requests.length, 1);
    });

    await t.test('paid proof or durable session expiration after each provider phase prevents publication and preserves any native mapping', async () => {
      for (const phase of ['create', 'account', 'verifications', 'link']) for (const access of ['paid', 'session']) {
        const context = await store(); let changed = false;
        const f = fixture(context, { hook: async operation => {
          if (operation !== phase || changed) return; changed = true;
          if (access === 'paid') await pool.query("UPDATE mulch_entitlements SET verification_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [context.entitlementId]);
          else await pool.query('UPDATE mulch_auth_sessions SET revoked_at=clock_timestamp() WHERE csrf_token=$1', [context.session.csrfToken]);
        } });
        await assert.rejects(run(f, context), error => { assert.ok([401, 404].includes(error.status), `${phase}/${access}`); return true; });
        const permanent = await saved(context); assert.ok(permanent.account_id, `${phase}/${access} preserves validated creation mapping`);
        assert.equal(permanent.last_checked_at, null); assert.deepEqual(permanent.evidence, {});
        await renew(context); const refreshed = await run(f, context, 'refresh'); assert.equal(refreshed.accountCreated, true);
        assert.equal(f.requests.length, 1); assert.equal((await saved(context)).account_id, permanent.account_id);
      }
    });

    await t.test('provider failures and unsafe/expired hosted links sanitize public errors, invalidate evidence and retain account mapping', async () => {
      for (const mode of ['timeout', 'forged-error', 'bad-link', 'expired-link']) {
        const context = await store(), original = fixture(context); await run(original, context); const before = await saved(context);
        const bad = fixture(context, mode === 'bad-link' ? { link: { url: 'https://sandbox.whop.com/PRIVATE', expiresAt: new Date(Date.now() + 10000).toISOString() } }
          : mode === 'expired-link' ? { link: { url: 'https://whop.com/PRIVATE', expiresAt: new Date(0).toISOString() } }
          : { hook: async operation => { if (operation === 'account') { const error = new Error('PRIVATE_TOKEN person@example.test SELECT secret');
            if (mode === 'forged-error') { error.code = 'merchant_whop_provider_rejected'; error.status = 502; } throw error; } } });
        await assert.rejects(run(bad, context), error => { assert.ok([502, 503].includes(error.status)); assert.doesNotMatch(JSON.stringify({ code: error.code, message: error.message }), /PRIVATE|@|SELECT|secret/); return true; });
        const after = await saved(context); assert.equal(after.account_id, before.account_id); assert.deepEqual(after.create_request, before.create_request);
        assert.equal(after.last_checked_at, null); assert.deepEqual(after.evidence, {}); assert.equal(after.state, 'bound');
        await run(original, context, 'refresh'); assert.equal((await saved(context)).account_id, before.account_id);
      }
    });

    await t.test('new schema enforces permanent account-ID uniqueness, identity intent and blocked state; no self-service delete/reassign', async () => {
      const a = await store(), b = await store(), f = fixture(a); await run(f, a); const before = await saved(a);
      const fb = fixture(b, { hook: async operation => { if (operation === 'create') throw new Error('Fixture uncertain'); } });
      await assert.rejects(run(fb, b), { status: 503 });
      for (const [column, value] of [['owner_id', b.user.id], ['email', b.user.email], ['country', 'GB'], ['store_country', 'GB'],
        ['shop_domain', b.row.shop_domain], ['shop_id', b.shopId], ['app_origin', 'https://other.example.test'], ['external_id', 'new'],
        ['idempotency_key', 'new'], ['parent_account_id', 'biz_Foreign'], ['account_id', 'biz_Replacement']])
        await assert.rejects(pool.query(`UPDATE mulch_merchant_whop_accounts SET ${column}=$2 WHERE store_id=$1`, [a.row.id, value]), { code: '23514' });
      await assert.rejects(pool.query('UPDATE mulch_merchant_whop_accounts SET account_id=$2 WHERE store_id=$1', [b.row.id, before.account_id]), { code: '23505' });
      await assert.rejects(pool.query('DELETE FROM mulch_merchant_whop_accounts WHERE store_id=$1', [a.row.id]), { code: '23514' });
      assert.deepEqual(await saved(a), before);
      await pool.query("UPDATE mulch_merchant_whop_accounts SET state='blocked',issue_code='provider_conflict' WHERE store_id=$1", [a.row.id]);
      await assert.rejects(pool.query("UPDATE mulch_merchant_whop_accounts SET state='bound' WHERE store_id=$1", [a.row.id]), { code: '23514' });
      const nonce = f.links[0].nonce;
      await assert.rejects(pool.query('UPDATE mulch_merchant_whop_links SET session_hash=$2 WHERE nonce_hash=$1', [hash(nonce), hash(opaque())]), { code: '23514' });
      await assert.rejects(pool.query("UPDATE mulch_merchant_whop_links SET expires_at=expires_at+interval '1 second' WHERE nonce_hash=$1", [hash(nonce)]), { code: '23514' });
    });

    await t.test('missing schema marker/table/column/immutability trigger fails closed with no native activity or PostgreSQL error leakage', async () => {
      const context = await store(), f = fixture(context); await run(f, context); const before = await saved(context);
      const changes = [
        ["DELETE FROM mulch_schema_migrations WHERE version=5", 'INSERT INTO mulch_schema_migrations(version) VALUES(5)'],
        ['ALTER TABLE mulch_merchant_whop_links RENAME TO fixture_missing_links', 'ALTER TABLE fixture_missing_links RENAME TO mulch_merchant_whop_links'],
        ['ALTER TABLE mulch_merchant_whop_accounts RENAME COLUMN evidence TO fixture_missing_evidence', 'ALTER TABLE mulch_merchant_whop_accounts RENAME COLUMN fixture_missing_evidence TO evidence'],
        ['ALTER TABLE mulch_merchant_whop_accounts DISABLE TRIGGER mulch_merchant_whop_binding_immutable', 'ALTER TABLE mulch_merchant_whop_accounts ENABLE TRIGGER mulch_merchant_whop_binding_immutable']
      ];
      for (const [remove, restore] of changes) {
        const calls = f.calls.length, nativeCalls = f.nativeCalls.length;
        await pool.query(remove);
        try {
          const view = await f.service.status(context.row); assert.equal(view.configured, true); assert.equal(view.ready, false); assert.equal(view.verificationApproved, false);
          await assert.rejects(run(f, context), error => { assert.equal(error.code, 'merchant_whop_schema_unavailable'); assert.equal(error.status, 503); assert.doesNotMatch(error.message, /SELECT|mulch_merchant|PRIVATE/); return true; });
          assert.equal(f.calls.length, calls); assert.equal(f.nativeCalls.length, nativeCalls);
        } finally { await pool.query(restore); }
      }
      assert.deepEqual(await saved(context), before);
    });

    await t.test('onboarding source never grants customer checkout, modifies fee/store-review gates or imports sandbox tables', async () => {
      for (const table of ['mulch_fee_stores', 'mulch_fee_attempts', 'mulch_app_attestations', 'mulch_shopify_connections'])
        assert.equal((await pool.query(`SELECT COUNT(*)::int AS count FROM ${table}`)).rows[0].count, 0, table);
      const sandbox = await pool.query("SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'mulch_sandbox_%'");
      assert.deepEqual(sandbox.rows, []);
      const markers = (await pool.query('SELECT version FROM mulch_schema_migrations ORDER BY version')).rows.map(row => row.version);
      assert.ok(markers.includes(5)); assert.equal(markers.includes(6), false);
    });

    await t.test('new subaccount connect sets tax_remitted_by to whop and configureTax updates existing bound accounts', async () => {
      const context = await store();
      let remittedBy = 'none';
      const taxUpdates = [];
      const f = fixture(context, { account: (_saved, base) => ({ ...base, tax: { remitted_by: remittedBy, price_behavior: 'exclusive', collection_enabled_states: remittedBy === 'whop' ? ['CA', 'TX'] : [] } }) });
      f.provider.updateTax = async (binding, body) => {
        taxUpdates.push({ account: binding.account_id, body: structuredClone(body) });
        remittedBy = body.tax_remitted_by;
        return { ...((await f.provider.account(binding))), status: null };
      };
      const connected = await run(f, context, 'connect', 'US');
      assert.equal(connected.taxRemittedBy, 'whop');
      assert.equal(connected.requiredActions.includes('configure_tax_remitter'), false);
      assert.equal(taxUpdates.length, 1);
      assert.deepEqual(taxUpdates[0].body, { tax_remitted_by: 'whop' });
      assert.equal((await saved(context)).evidence.tax_remitted_by, 'whop');

      // Simulate an existing account on 'none', refresh to observe warning, then fix via configureTax.
      remittedBy = 'none';
      const noneStatus = await run(f, context, 'refresh');
      assert.equal(noneStatus.taxRemittedBy, 'none');
      assert.ok(noneStatus.requiredActions.includes('configure_tax_remitter'));
      const updated = await f.service.configureTax(context.session, context.row, { taxRemittedBy: 'whop' });
      assert.equal(updated.taxRemittedBy, 'whop');
      assert.equal(updated.requiredActions.includes('configure_tax_remitter'), false);
      assert.equal(taxUpdates.length, 2);
      assert.equal((await saved(context)).evidence.tax_remitted_by, 'whop');
    });
  } finally { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); }
});
