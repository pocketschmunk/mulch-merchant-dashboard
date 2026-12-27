import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import net from 'node:net';
import { createShopperAuthority } from '../src/shopper-authority.js';
import { createShopify } from '../src/shopify.js';
import { createMerchantOnboarding } from '../src/merchant-onboarding.js';
import { merchantCreateBody, MERCHANT_WHOP_PARENT } from '../src/merchant-whop.js';
import { SCOPES, PAID_ORDER_SCOPES, REQUESTED_SCOPES, REQUESTED_PAID_ORDER_SCOPES, TEST_SHOP, shopifyConfiguration, encryptToken, decryptToken } from '../src/shopify-security.js';
import { merchantUse } from '../src/shopify-merchant-apps.js';
import { SHOP_QUERY, PRODUCTS_QUERY } from '../src/shopify-provider.js';
import { OWNER_ADMIN_USER_ID, OWNER_ADMIN_EMAIL } from '../src/owner-admin.js';
import { AppError } from '../src/security.js';
import { createEntitlements } from '../src/entitlements.js';
import { NATIVE_CHECKOUT_AUTHORITY_MS } from '../src/checkout-authority-policy.js';
import { createShopperCheckout } from '../src/shopper-checkout.js';

const BASE = Date.now();
let now = BASE;
test.beforeEach(t => {
  now = BASE;
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', () => assert.fail('Native network fetch is forbidden'));
  t.mock.method(net.Socket.prototype, 'connect', () => assert.fail('Database/network sockets are forbidden'));
});

function fixture({ admin = false, merchantApps = true, refresh = false, enabled, shopDomain = TEST_SHOP } = {}) {
  const env = {
    APP_ORIGIN: 'https://merchant.example.test', SHOPIFY_SYNC_ENABLED: 'yes',
    SHOPIFY_ALLOWED_SHOPS: merchantApps ? 'paid-owned' : TEST_SHOP,
    SHOPIFY_MERCHANT_APPS_ENABLED: merchantApps ? 'yes' : undefined,
    MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED: enabled,
    MULCH_SHOPIFY_CLIENT_ID: 'fixture-global-client-1111', MULCH_SHOPIFY_CLIENT_SECRET: 'fixture-global-secret-1111',
    MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    MULCH_MERCHANT_WHOP_ONBOARDING_ENABLED: 'yes', MULCH_MERCHANT_WHOP_PARENT_ACCOUNT_ID: MERCHANT_WHOP_PARENT,
    MULCH_MERCHANT_WHOP_API_KEY: 'fixture-only-read-key-no-live-credential',
    WHOP_ENVIRONMENT: 'disabled', LIVE_PAYMENT_ACTIVATION_APPROVED: 'false'
  };
  const user = { id: admin ? OWNER_ADMIN_USER_ID : randomUUID(), email: admin ? OWNER_ADMIN_EMAIL : 'owner@example.test' };
  const row = { id: randomUUID(), owner_id: user.id, shop_domain: shopDomain, country: 'US', consent: true,
    owner_admin_access: admin, active: true, status: 'active',
    verification_expires_at: new Date(BASE + 60000), paid_until: new Date(BASE + 3600000) };
  const native = { shop: row.shop_domain, shopId: 'gid://shopify/Shop/123456', deadline: BASE + 24000 };
  const saved = { store_id: row.id, owner_id: user.id, parent_account_id: MERCHANT_WHOP_PARENT,
    external_id: `mulch-store:${row.id}`, email: user.email, country: 'GB', store_country: row.country,
    shop_domain: row.shop_domain, shop_id: native.shopId, app_origin: env.APP_ORIGIN,
    account_id: 'biz_FixtureAccount123', state: 'bound', idempotency_key: `mulch-merchant-whop-v1:${row.id}`,
    create_started_at: new Date(BASE - 500000), last_checked_at: new Date(BASE - 500000), evidence: {} };
  saved.create_request = merchantCreateBody(saved);
  const account = { id: saved.account_id, parent_account: { id: MERCHANT_WHOP_PARENT }, external_id: saved.external_id,
    email: saved.email, country: saved.country, status: 'active', verification: { individual: null, business: { status: 'approved' } },
    required_actions: [], capabilities: { accept_card_payments: 'active' }, payment_controls: { restricted_payment_methods: [] },
    merchant_of_record: 'account', secret: 'PRIVATE_PROVIDER_SECRET' };
  const profiles = [{ id: 'idpf_Fixture123', account_ids: [saved.account_id], kind: 'business', status: 'approved', country: 'GB',
    owners: [], requested_information: [], private: 'PRIVATE_PROFILE' }];
  const config = shopifyConfiguration(env);
  const current = { store_id: row.id, owner_id: row.owner_id, shop_domain: row.shop_domain, shop_id: native.shopId,
    status: 'connected', generation: 7, scopes: [...config.scopes], active_merchant_generation: merchantApps ? 5 : undefined,
    merchant_client_id: merchantApps ? 'fixture-merchant-client-1111' : undefined,
    access_expires_at: new Date(BASE + (refresh ? 10000 : 3600000)), refresh_expires_at: new Date(BASE + 86400000) };
  const credential = { owner_id: user.id, client_id: current.merchant_client_id, generation: current.active_merchant_generation };
  if (merchantApps) current.merchant_secret_ciphertext = encryptToken(config.key, 'PRIVATE_MERCHANT_SECRET', row.shop_domain, row.id, merchantUse(credential, 'client-secret'));
  const use = name => merchantApps ? merchantUse(credential, name) : name;
  current.access_ciphertext = encryptToken(config.key, 'PRIVATE_ACCESS_TOKEN', row.shop_domain, row.id, use('access'));
  current.refresh_ciphertext = encryptToken(config.key, 'PRIVATE_REFRESH_TOKEN', row.shop_domain, row.id, use('refresh'));
  const state = { current: structuredClone(row), durable: structuredClone(row), user: { ...user, verified: true, provider: 'email' },
    saved: structuredClone(saved), account: structuredClone(account), profiles: structuredClone(profiles), connection: current,
    hasAccess: true, schema: true, accessHook: null, modelHook: null, queryHook: null, providerHook: null, nativeHook: null,
    nativeScopes: null, refreshScopes: null };
  const calls = { queries: [], access: [], models: [], provider: [], native: [], connect: 0, release: 0, work: 0, sessions: 0 };
  let transactionSnapshot;
  const pool = {
    async query(sql, parameters = []) {
      const q = sql.replace(/\s+/g, ' ').trim();
      calls.queries.push({ sql: q, parameters: structuredClone(parameters) });
      if (state.queryHook) await state.queryHook(q);
      if (/mulch_auth_sessions/.test(q)) { calls.sessions++; return { rows: [] }; }
      if (q === 'BEGIN') { transactionSnapshot = structuredClone(state.connection); return { rows: [] }; }
      if (q === 'COMMIT') { transactionSnapshot = undefined; return { rows: [] }; }
      if (q === 'ROLLBACK') { if (transactionSnapshot) state.connection = transactionSnapshot; transactionSnapshot = undefined; return { rows: [] }; }
      if (q.startsWith('SET LOCAL ')) return { rows: [] };
      if (q.startsWith('SELECT pg_try_advisory_lock')) return { rows: [{ acquired: true }] };
      if (q.startsWith('SELECT pg_advisory_unlock')) return { rows: [{ pg_advisory_unlock: true }] };
      if (q === 'SELECT id,owner_id,shop_domain,country FROM mulch_app_stores WHERE id=$1') {
        return { rows: state.durable && state.durable.id === parameters[0] ? [structuredClone(state.durable)] : [] };
      }
      if (q.startsWith('SELECT id,email FROM mulch_users WHERE id=$1')) {
        assert.match(q, /auth_provider='email' AND email_verified_at IS NOT NULL/);
        const value = state.user;
        return { rows: value?.id === parameters[0] && value.verified && value.provider === 'email' ? [{ id: value.id, email: value.email }] : [] };
      }
      if (q.startsWith("SELECT to_regclass('mulch_merchant_whop_accounts')")) return { rows: [{ accounts: state.schema ? 'accounts' : null, links: 'links', migrations: 'migrations' }] };
      if (q === 'SELECT 1 FROM mulch_schema_migrations WHERE version=5') return { rows: [{}] };
      if (q.endsWith('FROM mulch_merchant_whop_accounts LIMIT 0') || q.endsWith('FROM mulch_merchant_whop_links LIMIT 0')) return { rows: [] };
      if (q.startsWith('SELECT tgname FROM pg_trigger')) return { rows: [{ tgname: 'mulch_merchant_whop_binding_immutable' }, { tgname: 'mulch_merchant_whop_link_immutable' }] };
      if (q === 'SELECT * FROM mulch_merchant_whop_accounts WHERE store_id=$1') return { rows: state.saved ? [structuredClone(state.saved)] : [] };
      if (q.startsWith('SELECT EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=4)')) return { rows: [{ ready: state.schema, inherited: true }] };
      if (q.startsWith('SELECT c.active_merchant_generation,b.client_id')) return { rows: [] };
      if ((q.startsWith('SELECT c.*,a.client_id AS merchant_client_id') && q.endsWith('WHERE c.store_id=$1'))
        || q === 'SELECT * FROM mulch_shopify_connections WHERE store_id=$1') return { rows: state.connection ? [structuredClone(state.connection)] : [] };
      if (q.startsWith("UPDATE mulch_shopify_connections SET shop_id=$2,status='connected'")) {
        assert.equal(parameters[0], row.id); assert.equal(parameters[7], state.connection.generation);
        Object.assign(state.connection, { shop_id: parameters[1], access_ciphertext: parameters[2], refresh_ciphertext: parameters[3],
          access_expires_at: parameters[4], refresh_expires_at: parameters[5], scopes: parameters[6] });
        return { rows: [], rowCount: 1 };
      }
      assert.fail(`Unexpected or unauthorized SQL: ${q}`);
    },
    async connect() { calls.connect++; return { query: pool.query.bind(pool), release() { calls.release++; } }; }
  };
  const models = { async storeRow(ownerId, storeId, client = pool, lock = false) {
    calls.models.push({ ownerId, storeId, lock });
    if (state.modelHook) await state.modelHook();
    const value = state.current;
    if (!value || value.id !== storeId || value.owner_id !== ownerId) throw new AppError('not_found', 'Store unavailable.', 404);
    const exempt = value.owner_admin_access === true && state.user?.verified && state.user.provider === 'email'
      && ownerId === OWNER_ADMIN_USER_ID && state.user.email === OWNER_ADMIN_EMAIL;
    if (!exempt && (!value.active || value.status !== 'active' || value.verification_expires_at <= now || value.paid_until <= now)) {
      throw new AppError('not_found', 'Store proof expired.', 404);
    }
    return structuredClone(value);
  } };
  const entitlements = { async access(value) {
    calls.access.push({ ...value });
    if (state.accessHook) await state.accessHook();
    return { hasAccess: state.hasAccess };
  } };
  const provider = {
    async root(deadline) { calls.provider.push('root'); if (state.providerHook) await state.providerHook('root'); return { id: MERCHANT_WHOP_PARENT, parent_account: null, country: 'US', status: 'active' }; },
    async account(binding, deadline) { calls.provider.push('account'); assert.equal(binding.account_id, state.saved.account_id); if (state.providerHook) await state.providerHook('account'); return structuredClone(state.account); },
    async verifications(binding, deadline) { calls.provider.push('verifications'); if (state.providerHook) await state.providerHook('verifications'); return structuredClone(state.profiles); },
    async create() { assert.fail('A shopper must NEVER create a Whop account'); },
    async link() { assert.fail('A shopper must NEVER create an account link'); }
  };
  const transport = {
    async oauth(shop, body) {
      calls.native.push('refresh'); assert.equal(shop, row.shop_domain); assert.equal(body.grant_type, 'refresh_token');
      assert.equal(body.refresh_token, 'PRIVATE_REFRESH_TOKEN');
      assert.equal(body.client_secret, merchantApps ? 'PRIVATE_MERCHANT_SECRET' : env.MULCH_SHOPIFY_CLIENT_SECRET);
      if (state.nativeHook) await state.nativeHook('refresh');
      return { access_token: 'PRIVATE_ROTATED_ACCESS', refresh_token: 'PRIVATE_ROTATED_REFRESH', expires_in: 3600,
        refresh_token_expires_in: 86400, scope: (state.refreshScopes || config.scopes).join(',') };
    },
    async graphql({ shop, accessToken, query, variables, signal }) {
      calls.native.push(query === SHOP_QUERY ? 'identity' : 'read');
      assert.equal(shop, row.shop_domain); assert.match(accessToken, /^PRIVATE_/); assert.equal(signal.aborted, false);
      if (state.nativeHook) await state.nativeHook(query === SHOP_QUERY ? 'identity' : 'read');
      return { data: query === SHOP_QUERY ? { shop: { id: state.connection.shop_id, myshopifyDomain: state.connection.shop_domain },
        currentAppInstallation: { accessScopes: (state.nativeScopes || state.connection.scopes).map(handle => ({ handle })) } } : { products: { nodes: [] } } };
    }
  };
  const shopify = createShopify({ pool, env, models, transport });
  const merchantOnboarding = createMerchantOnboarding({ pool, env, models, entitlements, shopify, provider });
  const authority = createShopperAuthority({ pool, models, entitlements, shopify, merchantOnboarding, env });
  const authorize = () => authority.context(row.id);
  return { env, row, user, saved, native, config, state, calls, pool, models, entitlements, shopify, merchantOnboarding, authority, authorize,
    binding: () => merchantOnboarding.checkoutPaymentBinding(row, native, authorize),
    nativeWork: work => shopify.withCheckoutOwnership(row, authorize, work), use };
}
const rejects = (promise, code) => assert.rejects(promise, error => {
  assert.equal(error.code, code); assert.doesNotMatch(error.message, /PRIVATE|Bearer|csrf|@|https:/); return true;
});
function noShopperMutations(f) {
  assert.equal(f.calls.sessions, 0, 'Checkout never queries a merchant browser session');
  assert.equal(f.calls.queries.some(({ sql }) => /INSERT|DELETE|UPDATE mulch_merchant/.test(sql)), false, 'Whop bindings/links/evidence are read-only');
  assert.deepEqual(f.state.saved, f.saved, 'Permanent mapping and saved evidence are never rewritten');
}

test('public context resolves minimal durable verified owner without merchant sessions or CSRF', async () => {
  const f = fixture();
  const result = await f.authority.context(f.row.id);
  assert.deepEqual(Object.keys(result).sort(), ['deadline', 'row', 'user']);
  assert.deepEqual(result.user, f.user); assert.equal(result.deadline, BASE + NATIVE_CHECKOUT_AUTHORITY_MS);
  assert.ok(Object.isFrozen(result) && Object.isFrozen(result.row) && Object.isFrozen(result.user));
  assert.deepEqual(f.calls.access, [f.user]);
  assert.equal(f.calls.sessions, 0); assert.equal(f.calls.connect, 0); assert.deepEqual(f.calls.provider, []); assert.deepEqual(f.calls.native, []);
  f.state.current.verification_expires_at = new Date(BASE + 9000);
  assert.equal((await f.authority.context(f.row.id)).deadline, BASE + 9000);
});

test('repeated public authorization reuses the existing billing lease without any Whop enumeration', async () => {
  const f = fixture(); let reads = 0;
  const query = async sql => {
    if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK' || sql.includes('pg_advisory_xact_lock')) return { rows: [] };
    if (sql.includes('FROM mulch_billing_checks')) return { rows: [{ checked_at: new Date(BASE - 1000), expires_at: new Date(BASE + 60000) }] };
    if (sql.includes('FROM mulch_entitlements')) { reads++; return { rows: [{ id: randomUUID(), plan: 'standard', status: 'active', store_id: f.row.id }] }; }
    assert.fail('Only cached billing lease reads are allowed');
  };
  const leased = createEntitlements({ pool: { query, connect: async () => ({ query, release() {} }) },
    env: { BILLING_VERIFICATION_ENABLED: 'yes', MULCH_BILLING_ENVIRONMENT: 'sandbox', MULCH_BILLING_ACCOUNT_ID: 'biz_Fixture',
      MULCH_BILLING_API_KEY: 'fixture-only-not-a-key', MULCH_SANDBOX_STANDARD_PLAN_ID: 'plan_FixtureStandard', MULCH_SANDBOX_PREMIUM_PLAN_ID: 'plan_FixturePremium' },
    transport: async () => assert.fail('A fresh billing lease must not enumerate memberships/payments') });
  const authority = createShopperAuthority({ pool: f.pool, models: f.models, entitlements: leased });
  for (let i = 0; i < 5; i++) assert.equal((await authority.context(f.row.id)).user.id, f.user.id);
  assert.equal(reads, 5); assert.equal(f.calls.sessions, 0);
});

test('unverified/revoked email, missing store, unpaid owner, expired lease and consent fail closed', async () => {
  const cases = [
    [f => { f.state.user.verified = false; }, 'shopper_owner_unverified'],
    [f => { f.state.user.provider = 'whop'; }, 'shopper_owner_unverified'],
    [f => { f.state.user = null; }, 'shopper_owner_unverified'],
    [f => { f.state.durable = null; }, 'not_found'],
    [f => { f.state.hasAccess = false; }, 'subscription_required'],
    [f => { f.state.current.active = false; }, 'not_found'],
    [f => { f.state.current.verification_expires_at = new Date(BASE); }, 'not_found'],
    [f => { f.state.current.paid_until = new Date(BASE); }, 'not_found'],
    [f => { f.state.current.consent = false; }, 'consent_required'],
    [f => { f.state.current.owner_id = randomUUID(); }, 'not_found'],
    [f => { f.state.current.shop_domain = 'foreign.myshopify.com'; }, 'shopper_binding_changed']
  ];
  for (const [mutate, code] of cases) { const f = fixture(); mutate(f); await rejects(f.authority.context(f.row.id), code); assert.equal(f.calls.sessions, 0); }
});

test('owner/domain/email mutations or verification revocation during refresh cannot use initial proof', async () => {
  for (const [mutate, code] of [
    [f => { f.state.durable.owner_id = randomUUID(); }, 'shopper_binding_changed'],
    [f => { f.state.durable.shop_domain = 'foreign.myshopify.com'; }, 'shopper_binding_changed'],
    [f => { f.state.user.email = 'changed@example.test'; }, 'shopper_binding_changed'],
    [f => { f.state.user.verified = false; }, 'shopper_owner_unverified']
  ]) { const f = fixture(); f.state.accessHook = () => mutate(f); await rejects(f.authority.context(f.row.id), code); }
});

test('only exact durable owner admin bypasses billing dates, never consent or verified/native ownership', async () => {
  const admin = fixture({ admin: true });
  admin.state.current.paid_until = new Date(BASE - 1); admin.state.current.verification_expires_at = new Date(BASE - 1);
  admin.state.current.active = false;
  assert.equal((await admin.authority.context(admin.row.id)).deadline, BASE + NATIVE_CHECKOUT_AUTHORITY_MS);
  assert.equal((await admin.binding()).expiresAt, BASE + 24000);
  admin.state.current.consent = false; await rejects(admin.authority.context(admin.row.id), 'consent_required');
  admin.state.current.consent = true; admin.state.user.verified = false; await rejects(admin.authority.context(admin.row.id), 'shopper_owner_unverified');
  for (const change of ['ordinary-flag', 'same-email-new-id', 'exact-id-wrong-email']) {
    const f = fixture({ admin: change === 'exact-id-wrong-email' });
    f.state.current.owner_admin_access = true; f.state.current.paid_until = new Date(BASE - 1);
    if (change === 'same-email-new-id') f.state.user.email = OWNER_ADMIN_EMAIL;
    if (change === 'exact-id-wrong-email') f.state.user.email = 'not-admin@example.test';
    await rejects(f.authority.context(f.row.id), 'not_found');
  }
});

test('checkout binding reads fresh account/profiles without owner refresh, creates/links/writes never occur', async () => {
  const f = fixture();
  assert.ok(f.saved.last_checked_at.getTime() < BASE - 300000, 'Cached evidence is stale');
  const result = await f.binding();
  assert.deepEqual(result, { storeId: f.row.id, ownerId: f.user.id, shopDomain: f.row.shop_domain, shopId: f.native.shopId,
    parentAccountId: MERCHANT_WHOP_PARENT, accountId: f.saved.account_id, email: f.saved.email, registeredCountry: 'GB', expiresAt: BASE + 24000 });
  assert.ok(Object.isFrozen(result)); assert.doesNotMatch(JSON.stringify(result), /PRIVATE|evidence|create_request|csrf/);
  assert.deepEqual(f.calls.provider, ['root', 'account', 'verifications']); noShopperMutations(f);
});

test('fresh checkout verification reads start together and never authorize before all reads finish', async () => {
  const f = fixture();
  let releaseRoot, rootStarted, completed = false;
  const gate = new Promise(resolve => { releaseRoot = resolve; });
  const started = new Promise(resolve => { rootStarted = resolve; });
  f.state.providerHook = async kind => { if (kind === 'root') { rootStarted(); await gate; } };
  const pending = f.binding().then(value => { completed = true; return value; });
  try {
    await started; await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(f.calls.provider, ['root', 'account', 'verifications']);
    assert.equal(completed, false, 'Neither completed child read can authorize before the parent read');
    assert.equal(f.calls.sessions, 0);
  } finally { releaseRoot(); }
  assert.equal((await pending).accountId, f.saved.account_id); noShopperMutations(f);
});

test('concurrent verification awaits retain current ownership, consent and immutable binding checks', async () => {
  for (const [mutate, code] of [
    [f => { f.state.saved.account_id = 'biz_Foreign'; }, 'merchant_whop_binding_changed'],
    [f => { f.state.user.verified = false; }, 'shopper_owner_unverified'],
    [f => { f.state.current.consent = false; }, 'consent_required'],
    [f => { f.state.profiles[0].status = 'pending'; }, 'merchant_whop_not_verified']
  ]) {
    const f = fixture(); let release, entered;
    const gate = new Promise(resolve => { release = resolve; });
    const started = new Promise(resolve => { entered = resolve; });
    f.state.providerHook = async kind => { if (kind === 'verifications') { entered(); await gate; } };
    const pending = f.binding(); const rejected = rejects(pending, code);
    await started; assert.deepEqual(f.calls.provider, ['root', 'account', 'verifications']);
    mutate(f); release(); await rejected;
    assert.equal(f.calls.sessions, 0);
    assert.equal(f.calls.queries.some(({ sql }) => /INSERT|DELETE|UPDATE mulch_merchant/.test(sql)), false);
  }
});

test('concurrent provider reads cannot extend the original checkout deadline', async () => {
  const f = fixture(); let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  f.state.providerHook = async kind => { if (kind === 'verifications') { entered(); await gate; } };
  const pending = f.binding();
  const rejected = assert.rejects(pending, error => ['merchant_whop_deadline_expired', 'not_found'].includes(error.code));
  await started; now = BASE + 24001; release(); await rejected;
  noShopperMutations(f);
});

test('fresh explicit null means Whop MOR but never bypasses identity, country, card, controls or action checks', async () => {
  const accepted = fixture(); accepted.state.account.merchant_of_record = null;
  assert.equal((await accepted.binding()).accountId, accepted.saved.account_id);
  assert.deepEqual(accepted.calls.provider, ['root', 'account', 'verifications']);
  noShopperMutations(accepted);
  for (const mutate of [
    f => { f.state.profiles[0].status = 'pending'; },
    f => { f.state.profiles[0].country = 'US'; },
    f => { f.state.account.capabilities.accept_card_payments = 'inactive'; },
    f => { delete f.state.account.payment_controls; },
    f => { f.state.account.payment_controls.restricted_payment_methods = ['card_credit']; },
    f => { f.state.account.required_actions = [{ action: 'card_usage_review', status: 'required' }]; }
  ]) {
    const f = fixture(); f.state.account.merchant_of_record = null; mutate(f);
    await rejects(f.binding(), 'merchant_whop_not_verified'); noShopperMutations(f);
  }
});

test('missing/blocked child and changed immutable identity cannot create or reassign a binding', async () => {
  for (const [mutate, code] of [
    [f => { f.state.saved = null; }, 'merchant_whop_not_connected'],
    [f => { f.state.saved.account_id = null; }, 'merchant_whop_not_connected'],
    [f => { f.state.saved.state = 'blocked'; }, 'merchant_whop_binding_blocked'],
    [f => { f.state.saved.owner_id = randomUUID(); }, 'merchant_whop_binding_changed'],
    [f => { f.state.saved.shop_id = 'gid://shopify/Shop/999'; }, 'merchant_whop_binding_changed'],
    [f => { f.state.saved.parent_account_id = 'biz_Foreign'; }, 'merchant_whop_binding_changed'],
    [f => { f.state.saved.email = 'foreign@example.test'; }, 'merchant_whop_binding_changed']
  ]) { const f = fixture(); mutate(f); const before = structuredClone(f.state.saved); await rejects(f.binding(), code); assert.deepEqual(f.state.saved, before); assert.deepEqual(f.calls.provider, []); }
  const f = fixture(); f.state.providerHook = kind => { if (kind === 'account') f.state.saved.account_id = 'biz_Foreign'; };
  await rejects(f.binding(), 'merchant_whop_binding_changed');
});

test('fresh unverified, restricted, unknown Mor/card/actions and foreign provider identity are denied', async () => {
  for (const [mutate, code] of [
    [f => { f.state.profiles[0].status = 'pending'; }, 'merchant_whop_not_verified'],
    [f => { f.state.profiles[0].country = 'US'; }, 'merchant_whop_not_verified'],
    [f => { f.state.account.status = 'suspended'; }, 'merchant_whop_not_verified'],
    [f => { f.state.account.capabilities.accept_card_payments = 'inactive'; }, 'merchant_whop_not_verified'],
    [f => { f.state.account.payment_controls.restricted_payment_methods = ['card_credit']; }, 'merchant_whop_not_verified'],
    [f => { delete f.state.account.payment_controls; }, 'merchant_whop_not_verified'],
    [f => { delete f.state.account.required_actions; }, 'merchant_whop_not_verified'],
    [f => { f.state.account.required_actions = [{ action: 'card_usage_review', status: 'required' }]; }, 'merchant_whop_not_verified'],
    ...[undefined, 'pending', 'merchant'].map(value => [f => { f.state.account.merchant_of_record = value; }, 'merchant_whop_not_verified']),
    [f => { delete f.state.account.merchant_of_record; }, 'merchant_whop_not_verified'],
    [f => { f.state.account.id = 'biz_Foreign'; }, 'merchant_whop_evidence_invalid'],
    [f => { f.state.profiles[0].account_ids = ['biz_Foreign']; }, 'merchant_whop_evidence_invalid']
  ]) { const f = fixture(); mutate(f); await rejects(f.binding(), code); noShopperMutations(f); }
});

test('server-only Shopify capability has exact native identity/read and never exposes encrypted credentials or tokens', async () => {
  for (const merchantApps of [true, false]) {
    const f = fixture({ merchantApps }); let escaped;
    const result = await f.nativeWork(async native => {
      assert.deepEqual(Object.keys(native).sort(), ['deadline', 'read', 'shop', 'shopId']);
      assert.ok(Object.isFrozen(native)); assert.doesNotMatch(JSON.stringify(native), /PRIVATE|ciphertext|client_id|token/);
      escaped = native.read;
      assert.deepEqual(await native.read(PRODUCTS_QUERY, { after: null }), { products: { nodes: [] } });
      await rejects(native.read('mutation Mutate { productDelete(id: "x") { deletedProductId } }', {}), 'shopify_checkout_read_invalid');
      await rejects(native.read('query Read { shop { id } } mutation Change { shopUpdate { shop { id } } }', {}), 'shopify_checkout_read_invalid');
      await rejects(native.read(PRODUCTS_QUERY, { oversized: 'x'.repeat(32769) }), 'shopify_checkout_read_invalid');
      await rejects(native.read(PRODUCTS_QUERY, []), 'shopify_checkout_read_invalid');
      return { safe: true };
    });
    assert.deepEqual(result, { safe: true }); assert.equal(f.calls.connect, f.calls.release);
    await rejects(escaped(PRODUCTS_QUERY, {}), 'shopify_sync_deadline'); noShopperMutations(f);
  }
});

test('Shopify refresh retains encrypted active merchant generation and checks authority before/after provider and save awaits', async () => {
  const f = fixture({ refresh: true });
  await f.nativeWork(async () => 'ok');
  assert.deepEqual(f.calls.native, ['refresh', 'identity']);
  assert.equal(decryptToken(f.config.key, f.state.connection.access_ciphertext, f.row.shop_domain, f.row.id, f.use('access')), 'PRIVATE_ROTATED_ACCESS');
  assert.equal(f.state.connection.active_merchant_generation, 5);
  for (const stage of ['refresh', 'identity', 'save']) {
    now = BASE;
    const expired = fixture({ refresh: true });
    const before = expired.state.connection.access_ciphertext;
    if (stage === 'save') expired.state.queryHook = q => { if (q.startsWith('UPDATE mulch_shopify_connections')) now = BASE + NATIVE_CHECKOUT_AUTHORITY_MS + 1; };
    else expired.state.nativeHook = kind => { if (kind === stage) now = BASE + NATIVE_CHECKOUT_AUTHORITY_MS + 1; };
    await assert.rejects(expired.nativeWork(async () => { assert.fail('Expired native ownership must not reach work'); }), error => /expired|deadline/.test(error.code));
    if (stage !== 'save') assert.equal(expired.calls.queries.some(({ sql }) => sql.startsWith('UPDATE ')), false, 'Expired provider await cannot publish tokens');
    assert.equal(expired.state.connection.access_ciphertext, before, 'Expired save rolls back publication of the rotating pair');
    assert.equal(expired.calls.connect, expired.calls.release);
  }
});

test('native scope/generation/revocation changes and expiry after reads/work reject instead of returning data', async () => {
  for (const [mutate, code] of [
    [f => { f.state.connection.scopes = ['read_products']; }, 'shopify_scope_invalid'],
    [f => { f.state.connection.status = 'uninstalled'; }, 'shopify_reauthorization_required'],
    [f => { f.state.connection.owner_id = randomUUID(); }, 'shopify_reauthorization_required'],
    [f => { f.state.connection.active_merchant_generation = null; }, 'shopify_reauthorization_required']
  ]) { const f = fixture(); mutate(f); await rejects(f.nativeWork(async () => assert.fail('Invalid native connection')), code); }
  for (const stage of ['identity', 'read', 'work']) {
    now = BASE; const f = fixture();
    if (stage !== 'work') f.state.nativeHook = kind => { if (kind === stage) now = BASE + NATIVE_CHECKOUT_AUTHORITY_MS + 1; };
    await assert.rejects(f.nativeWork(async native => {
      if (stage === 'work') { now = BASE + NATIVE_CHECKOUT_AUTHORITY_MS + 1; return 'not-returned'; }
      return native.read(PRODUCTS_QUERY, {});
    }), error => /expired|deadline/.test(error.code));
  }
  now = BASE; const generation = fixture();
  generation.state.nativeHook = kind => { if (kind === 'read') generation.state.connection.active_merchant_generation++; };
  await rejects(generation.nativeWork(native => native.read(PRODUCTS_QUERY, {})), 'shopify_reauthorization_required');
});

test('withStore supplies trusted row/user/native/binding/assertCurrent and rechecks binding, consent and pinned deadline', async () => {
  const f = fixture();
  let escaped;
  const result = await f.authority.withStore(f.row.id, async scope => {
    assert.deepEqual(Object.keys(scope).sort(), ['assertCurrent', 'binding', 'native', 'row', 'user']);
    assert.deepEqual(scope.user, f.user); assert.equal(scope.binding.accountId, f.saved.account_id);
    escaped = scope.assertCurrent;
    assert.equal((await scope.assertCurrent()).binding.accountId, f.saved.account_id);
    return { connected: true };
  });
  assert.deepEqual(result, { connected: true }); noShopperMutations(f);
  await rejects(escaped(), 'shopper_authority_expired');
  for (const [mutate, code] of [
    [x => { x.state.current.consent = false; }, 'consent_required'],
    [x => { x.state.durable.shop_domain = 'foreign.myshopify.com'; }, 'shopper_binding_changed'],
    [x => { x.state.saved.account_id = 'biz_Foreign'; }, 'merchant_whop_evidence_invalid'],
    [x => { now = BASE + NATIVE_CHECKOUT_AUTHORITY_MS + 1; }, 'shopper_authority_expired']
  ]) {
    now = BASE; const x = fixture();
    await rejects(x.authority.withStore(x.row.id, async scope => { mutate(x); await scope.assertCurrent(); }), code);
  }
});

test('genuine withStore permits repeated fresh catalog/native/Whop checks beyond 24 seconds within the fixed minute', async () => {
  assert.equal(NATIVE_CHECKOUT_AUTHORITY_MS, 60000);
  for (const merchantApps of [true, false]) {
    for (const enabled of [undefined, 'true']) {
      now = BASE; const f = fixture({ merchantApps, enabled });
      const result = await f.authority.withStore(f.row.id, async scope => {
        assert.equal(scope.native.deadline, BASE + NATIVE_CHECKOUT_AUTHORITY_MS);
        assert.equal(scope.binding.expiresAt, scope.native.deadline);
        for (const elapsed of [25000, 39000, 55000]) {
          now = BASE + elapsed;
          assert.deepEqual(await scope.native.read(PRODUCTS_QUERY, { after: null }), { products: { nodes: [] } });
          const current = await scope.assertCurrent();
          assert.deepEqual(current.user, f.user);
          assert.equal(current.row.id, f.row.id); assert.equal(current.row.consent, true);
          assert.equal(current.native.shopId, f.native.shopId);
          assert.equal(current.binding.accountId, f.saved.account_id);
          assert.equal(current.binding.expiresAt, BASE + NATIVE_CHECKOUT_AUTHORITY_MS, 'Fresh proofs never restart the original minute');
          assert.doesNotMatch(JSON.stringify(current), /PRIVATE|ciphertext|csrf|access_token|refresh_token|client_secret/);
        }
        return { connected: true };
      });
      assert.deepEqual(result, { connected: true });
      assert.deepEqual(f.calls.native, ['identity', 'read', 'identity', 'read', 'identity', 'read', 'identity']);
      assert.deepEqual(f.calls.provider, Array(4).fill(['root', 'account', 'verifications']).flat());
      assert.ok(f.calls.access.length > 4 && f.calls.models.length > 4, 'Every freshness pass retains current billing and durable store reads');
      assert.equal(f.calls.connect, f.calls.release); noShopperMutations(f);
      const checkout = createShopperCheckout({ pool: f.pool, models: f.models, authority: f.authority, env: f.env });
      await rejects(checkout.create(f.row.id, { requestId: randomUUID(),
        items: [{ variantId: 'gid://shopify/ProductVariant/1', quantity: 1 }],
        billing: { email: 'buyer@example.test', name: 'Synthetic Buyer', address: {
          country: 'US', state: 'CA', postal_code: '90210', city: 'Test City', line1: '1 Test Street' } } }), 'shopper_checkout_unavailable');
      assert.equal(f.env.WHOP_ENVIRONMENT, 'disabled'); assert.equal(f.env.LIVE_PAYMENT_ACTIVATION_APPROVED, 'false');
      assert.equal(f.calls.queries.some(({ sql }) => /^(INSERT|UPDATE|DELETE)\b/.test(sql)), false, 'Review authority cannot write native, account or payment state');
    }
  }
});

test('unrelated ordinary paid merchants share the same native minute without special identities or financial activation', async () => {
  const owners = new Set();
  for (const shopDomain of ['first-merchant.myshopify.com', 'unrelated-merchant.myshopify.com']) {
    now = BASE; const f = fixture({ shopDomain, merchantApps: true, enabled: 'true' });
    owners.add(f.user.id); assert.notEqual(f.user.id, OWNER_ADMIN_USER_ID); assert.equal(f.row.owner_admin_access, false);
    assert.equal(f.env.SHOPIFY_ALLOWED_SHOPS, 'paid-owned');
    f.state.connection.scopes = ['read_products', 'write_orders']; f.state.nativeScopes = ['read_products', 'write_orders'];
    await f.authority.withStore(f.row.id, async scope => {
      assert.equal(scope.native.shop, shopDomain); assert.equal(scope.native.deadline, BASE + 60000);
      now = BASE + 35000;
      await scope.native.read(PRODUCTS_QUERY, { after: null });
      const current = await scope.assertCurrent();
      assert.equal(current.binding.shopDomain, shopDomain); assert.equal(current.binding.ownerId, f.user.id);
      assert.equal(current.binding.expiresAt, BASE + 60000);
    });
    assert.equal(f.env.WHOP_ENVIRONMENT, 'disabled'); assert.equal(f.env.LIVE_PAYMENT_ACTIVATION_APPROVED, 'false');
    assert.deepEqual(f.calls.native, ['identity', 'read', 'identity']);
    assert.deepEqual(f.calls.provider, Array(2).fill(['root', 'account', 'verifications']).flat());
    assert.equal(f.calls.connect, f.calls.release); noShopperMutations(f);
    assert.equal(f.calls.queries.some(({ sql }) => /^(INSERT|UPDATE|DELETE)\b/.test(sql)), false);
  }
  assert.equal(owners.size, 2);
});

test('caller or environment policy changes cannot extend genuine checkout authority past 60 seconds', async () => {
  const f = fixture(); f.state.current.verification_expires_at = new Date(BASE + 120000);
  f.env.NATIVE_CHECKOUT_AUTHORITY_MS = '300000';
  const authority = createShopperAuthority({ pool: f.pool, models: f.models, entitlements: f.entitlements,
    shopify: f.shopify, merchantOnboarding: f.merchantOnboarding, env: f.env, NATIVE_CHECKOUT_AUTHORITY_MS: 300000 });
  assert.equal((await authority.context(f.row.id)).deadline, BASE + 60000);
  await rejects(authority.withStore(f.row.id, async scope => {
    assert.equal(scope.native.deadline, BASE + 60000); assert.equal(scope.binding.expiresAt, BASE + 60000);
    assert.throws(() => { scope.binding.expiresAt = BASE + 300000; }, TypeError);
    assert.throws(() => { scope.native.deadline = BASE + 300000; }, TypeError);
    f.env.NATIVE_CHECKOUT_AUTHORITY_MS = '900000'; f.env.MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED = 'true';
    now = BASE + 59000;
    assert.equal((await scope.assertCurrent()).binding.expiresAt, BASE + 60000);
    now = BASE + 61000; await scope.assertCurrent();
    assert.fail('A fresh proof or caller policy cannot restart the fixed minute');
  }), 'shopper_authority_expired');
  assert.deepEqual(f.calls.native, ['identity', 'identity']);
  assert.deepEqual(f.calls.provider, Array(2).fill(['root', 'account', 'verifications']).flat());
  assert.equal(f.calls.connect, f.calls.release); noShopperMutations(f);
  assert.equal(f.calls.queries.some(({ sql }) => /^(INSERT|UPDATE|DELETE)\b/.test(sql)), false);
});

test('nearer paid and verification expiry pin genuine checkout below one minute and current billing denial still wins', async () => {
  for (const key of ['paid_until', 'verification_expires_at']) {
    now = BASE; const f = fixture(); f.state.current[key] = new Date(BASE + 30000);
    await rejects(f.authority.withStore(f.row.id, async scope => {
      assert.equal(scope.native.deadline, BASE + 30000); assert.equal(scope.binding.expiresAt, BASE + 30000);
      now = BASE + 25000;
      assert.equal((await scope.assertCurrent()).binding.expiresAt, BASE + 30000);
      f.state.current[key] = new Date(BASE + 120000); now = BASE + 30001;
      await scope.assertCurrent(); assert.fail('A renewed paid proof cannot extend this operation');
    }), 'shopper_authority_expired');
    assert.equal(f.calls.connect, f.calls.release); noShopperMutations(f);
    assert.equal(f.calls.queries.some(({ sql }) => /^(INSERT|UPDATE|DELETE)\b/.test(sql)), false);
  }
  now = BASE; const unpaid = fixture();
  await rejects(unpaid.authority.withStore(unpaid.row.id, async scope => {
    now = BASE + 25000; unpaid.state.hasAccess = false;
    await scope.assertCurrent(); assert.fail('The minute budget cannot bypass current owner billing');
  }), 'subscription_required');
  assert.deepEqual(unpaid.calls.native, ['identity']);
  assert.deepEqual(unpaid.calls.provider, ['root', 'account', 'verifications']);
  assert.equal(unpaid.calls.connect, unpaid.calls.release); noShopperMutations(unpaid);
});

test('withStore/assertCurrent accepts the paid-order policy with either saved and native scope representation', async () => {
  const canonical = ['read_products', 'write_orders'];
  for (const merchantApps of [true, false]) {
    for (const savedScopes of [canonical, PAID_ORDER_SCOPES, [...canonical, 'read_all_orders'], REQUESTED_PAID_ORDER_SCOPES]) {
      for (const nativeScopes of [canonical, PAID_ORDER_SCOPES, [...canonical, 'read_all_orders'], REQUESTED_PAID_ORDER_SCOPES]) {
        const f = fixture({ enabled: 'true', merchantApps });
        assert.equal(f.config.scopes, REQUESTED_PAID_ORDER_SCOPES);
        f.state.connection.scopes = [...savedScopes]; f.state.nativeScopes = [...nativeScopes];
        const result = await f.authority.withStore(f.row.id, async scope => {
          f.calls.work++;
          const current = await scope.assertCurrent();
          assert.equal(current.native.shopId, f.native.shopId);
          assert.equal(current.binding.accountId, f.saved.account_id);
          assert.deepEqual(current.user, f.user);
          return { connected: true };
        });
        assert.deepEqual(result, { connected: true }); assert.equal(f.calls.work, 1);
        assert.deepEqual(f.calls.native, ['identity', 'identity']);
        assert.deepEqual(f.state.connection.scopes, savedScopes);
        assert.equal(f.calls.connect, f.calls.release); noShopperMutations(f);
      }
    }
  }
});

test('withStore/assertCurrent retains paid-order scope policy after credential refresh without adding implied handles', async () => {
  const canonical = ['read_products', 'write_orders'];
  for (const merchantApps of [true, false]) {
    for (const refreshedScopes of [canonical, PAID_ORDER_SCOPES, [...canonical, 'read_all_orders'], REQUESTED_PAID_ORDER_SCOPES]) {
      for (const nativeScopes of [canonical, PAID_ORDER_SCOPES, [...canonical, 'read_all_orders'], REQUESTED_PAID_ORDER_SCOPES]) {
        const f = fixture({ enabled: 'true', merchantApps, refresh: true });
        f.state.connection.scopes = [...canonical];
        f.state.refreshScopes = [...refreshedScopes]; f.state.nativeScopes = [...nativeScopes];
        await f.authority.withStore(f.row.id, async scope => {
          f.calls.work++;
          assert.equal((await scope.assertCurrent()).binding.accountId, f.saved.account_id);
        });
        assert.equal(f.calls.work, 1); assert.deepEqual(f.calls.native, ['refresh', 'identity', 'identity']);
        assert.deepEqual(f.state.connection.scopes, refreshedScopes.filter(scope => scope !== 'read_all_orders' || nativeScopes.includes(scope)));
        assert.equal(decryptToken(f.config.key, f.state.connection.access_ciphertext, f.row.shop_domain, f.row.id, f.use('access')), 'PRIVATE_ROTATED_ACCESS');
        assert.equal(decryptToken(f.config.key, f.state.connection.refresh_ciphertext, f.row.shop_domain, f.row.id, f.use('refresh')), 'PRIVATE_ROTATED_REFRESH');
        assert.equal(f.state.connection.active_merchant_generation, merchantApps ? 5 : undefined);
        assert.equal(f.calls.connect, f.calls.release); noShopperMutations(f);
      }
    }
  }
});

test('paid-order withStore rejects missing required or unexpected saved/native scopes before work', async () => {
  for (const invalidScopes of [SCOPES, ['write_orders'], [...PAID_ORDER_SCOPES, 'write_products'], [...PAID_ORDER_SCOPES, 'read_customers']]) {
    for (const source of ['saved', 'native']) {
      const f = fixture({ enabled: 'true' });
      if (source === 'saved') f.state.connection.scopes = [...invalidScopes];
      else f.state.nativeScopes = [...invalidScopes];
      await rejects(f.authority.withStore(f.row.id, async () => assert.fail('Invalid scopes must not reach shopper work')), 'shopify_scope_invalid');
      assert.deepEqual(f.calls.provider, []);
      assert.deepEqual(f.calls.native, source === 'saved' ? [] : ['identity']);
      assert.equal(f.calls.connect, f.calls.release); noShopperMutations(f);
    }
  }
});

test('assertCurrent freshly enforces the pinned paid-order policy when native scopes change after initial identity', async () => {
  const canonical = ['read_products', 'write_orders'];
  for (const initialScopes of [canonical, PAID_ORDER_SCOPES, [...canonical, 'read_all_orders'], REQUESTED_PAID_ORDER_SCOPES]) {
    const accepted = fixture({ enabled: 'true' }); accepted.state.nativeScopes = [...initialScopes];
    await accepted.authority.withStore(accepted.row.id, async scope => {
      accepted.env.MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED = 'false';
      accepted.state.nativeScopes = [...(initialScopes === canonical ? PAID_ORDER_SCOPES : canonical)];
      assert.equal((await scope.assertCurrent()).binding.accountId, accepted.saved.account_id);
    });
    assert.deepEqual(accepted.calls.native, ['identity', 'identity']); noShopperMutations(accepted);
    for (const invalidScopes of [SCOPES, ['write_orders'], [...canonical, 'write_products'], [...canonical, 'read_customers']]) {
      const f = fixture({ enabled: 'true' }); f.state.nativeScopes = [...initialScopes];
      await rejects(f.authority.withStore(f.row.id, async scope => {
        f.calls.work++; assert.deepEqual(f.calls.native, ['identity']);
        f.state.nativeScopes = [...invalidScopes];
        await scope.assertCurrent(); assert.fail('Changed native scopes must not authorize downstream work');
      }), 'shopify_scope_invalid');
      assert.equal(f.calls.work, 1); assert.deepEqual(f.calls.native, ['identity', 'identity']);
      assert.deepEqual(f.calls.provider, ['root', 'account', 'verifications'], 'Invalid native recheck cannot refresh the payment binding');
      assert.equal(f.calls.connect, f.calls.release); noShopperMutations(f);
    }
  }
});

test('default and non-exact paid-order flags keep withStore/assertCurrent strictly read-only', async () => {
  for (const enabled of [undefined, '', 'false', 'yes', 'TRUE', true]) {
    const initial = fixture({ enabled }); assert.equal(initial.config.scopes, REQUESTED_SCOPES);
    initial.state.nativeScopes = [...PAID_ORDER_SCOPES];
    await rejects(initial.authority.withStore(initial.row.id, async () => assert.fail('Read-only policy rejects native writes')), 'shopify_scope_invalid');
    assert.deepEqual(initial.calls.provider, []); noShopperMutations(initial);
    const changed = fixture({ enabled });
    await rejects(changed.authority.withStore(changed.row.id, async scope => {
      changed.env.MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED = 'true';
      changed.state.nativeScopes = ['read_products', 'write_orders'];
      await scope.assertCurrent(); assert.fail('Environment mutation cannot widen the pinned policy');
    }), 'shopify_scope_invalid');
    assert.deepEqual(changed.calls.native, ['identity', 'identity']);
    assert.deepEqual(changed.calls.provider, ['root', 'account', 'verifications']); noShopperMutations(changed);
  }
});

test('ordinary paid lease stays pinned and Whop await expiry/revocation cannot produce an accepted binding', async () => {
  for (const kind of ['root', 'account', 'verifications']) {
    now = BASE; const f = fixture(); f.state.current.verification_expires_at = new Date(BASE + 1000);
    f.state.providerHook = stage => { if (stage === kind) now = BASE + 1001; };
    await assert.rejects(f.binding(), error => ['merchant_whop_deadline_expired', 'not_found'].includes(error.code));
    noShopperMutations(f);
  }
  now = BASE; const pinned = fixture(); pinned.state.current.verification_expires_at = new Date(BASE + 1000);
  await rejects(pinned.authority.withStore(pinned.row.id, async scope => {
    pinned.state.current.verification_expires_at = new Date(BASE + 60000); now = BASE + 1001;
    await scope.assertCurrent();
  }), 'shopper_authority_expired');
});

test('original merchant session methods remain guarded and cannot use shopper authority as a fake session', async () => {
  const f = fixture();
  await rejects(f.shopify.withVerifiedOwnership({}, f.row, async () => assert.fail('No fake session')), 'unauthenticated');
  await rejects(f.merchantOnboarding.paymentBinding({}, f.row, f.native), 'unauthenticated');
  await rejects(f.merchantOnboarding.connection({}, f.row, 'refresh'), 'unauthenticated');
  assert.deepEqual(f.calls.provider, []); assert.deepEqual(f.calls.native, []);
});
