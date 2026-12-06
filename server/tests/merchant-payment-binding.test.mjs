import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import net from 'node:net';
import { createMerchantOnboarding } from '../src/merchant-onboarding.js';
import { merchantCreateBody, merchantEvidence, MERCHANT_WHOP_PARENT } from '../src/merchant-whop.js';

const NOW = Date.now();
const FRESH_MS = 5 * 60 * 1000;
const opaque = () => randomBytes(32).toString('base64url');
const fixtureEnv = Object.freeze({
  APP_ORIGIN: 'https://merchant.example.test',
  MULCH_MERCHANT_WHOP_ONBOARDING_ENABLED: 'yes',
  MULCH_MERCHANT_WHOP_PARENT_ACCOUNT_ID: MERCHANT_WHOP_PARENT,
  MULCH_MERCHANT_WHOP_API_KEY: 'fixture-only-never-a-provider-key',
  WHOP_ENVIRONMENT: 'disabled',
  LIVE_PAYMENT_ACTIVATION_APPROVED: 'false'
});

// No process.env, PostgreSQL driver, real provider transport, or activation path.
// The SELECT whitelist models only the schema/auth/binding reads made by this API.
test.beforeEach(t => {
  t.mock.method(Date, 'now', () => NOW);
  t.mock.method(globalThis, 'fetch', () => assert.fail('Native fetch is forbidden'));
  t.mock.method(net.Socket.prototype, 'connect', () => assert.fail('All database/network sockets are forbidden'));
});

function fixture({ user = { id: randomUUID(), email: 'owner-fixture@example.test' } } = {}) {
  const row = {
    id: randomUUID(), owner_id: user.id, shop_domain: `fixture-${randomUUID()}.myshopify.com`, country: 'US',
    consent: true, active: true, status: 'active',
    verification_expires_at: new Date(NOW + 60 * 60 * 1000), paid_until: new Date(NOW + 30 * 24 * 60 * 60 * 1000)
  };
  const session = { user: { ...user }, csrfToken: opaque() };
  const native = { shop: row.shop_domain, shopId: 'gid://shopify/Shop/123456', deadline: NOW + 20000 };
  const saved = {
    store_id: row.id, owner_id: row.owner_id, parent_account_id: MERCHANT_WHOP_PARENT,
    external_id: `mulch-store:${row.id}`, email: user.email, country: 'GB', store_country: row.country,
    shop_domain: row.shop_domain, shop_id: native.shopId, app_origin: fixtureEnv.APP_ORIGIN,
    account_id: `biz_Fixture${randomBytes(10).toString('hex')}`, state: 'bound',
    idempotency_key: `mulch-merchant-whop-v1:${row.id}`, create_started_at: new Date(NOW - 10000),
    last_checked_at: new Date(NOW - 1000), issue_code: null,
    private_provider_payload: { secret: 'PRIVATE_PROVIDER_TOKEN' }
  };
  saved.create_request = merchantCreateBody(saved);
  const account = {
    id: saved.account_id, parent_account: { id: MERCHANT_WHOP_PARENT }, external_id: saved.external_id,
    email: saved.email, country: saved.country, status: 'active',
    verification: { individual: null, business: { status: 'approved' } },
    required_actions: [], capabilities: { accept_card_payments: 'active' },
    payment_controls: { restricted_payment_methods: [] }, merchant_of_record: 'account',
    secret: 'PRIVATE_PROVIDER_TOKEN', session_url: 'https://provider.example.test/PRIVATE_SESSION'
  };
  const profiles = [{
    id: 'idpf_Fixture', account_ids: [saved.account_id], kind: 'business', status: 'approved', country: saved.country,
    owners: [], requested_information: [], business_name: 'PRIVATE_PROFILE_NAME',
    email: 'PRIVATE_PROFILE_EMAIL', address: { line1: 'PRIVATE_PROFILE_ADDRESS' }
  }];
  saved.evidence = merchantEvidence(account, profiles, saved);
  const state = {
    current: structuredClone(row), saved,
    auth: { id: user.id, email: user.email, expires_at: new Date(NOW + 60 * 60 * 1000),
      csrfToken: session.csrfToken, revoked: false, verified: true, provider: 'email' },
    hasAccess: true, schema: true
  };
  const calls = { queries: [], models: [], access: [], provider: [], native: [], connect: 0 };
  const pool = {
    async query(sql, parameters = []) {
      const query = sql.replace(/\s+/g, ' ').trim();
      calls.queries.push({ sql: query, parameters: structuredClone(parameters) });
      assert.match(query, /^SELECT /, 'Payment binding must never write or create an account');
      if (query.startsWith("SELECT to_regclass('mulch_merchant_whop_accounts')")) {
        return { rows: [{ accounts: state.schema ? 'mulch_merchant_whop_accounts' : null,
          links: 'mulch_merchant_whop_links', migrations: 'mulch_schema_migrations' }] };
      }
      if (query === 'SELECT 1 FROM mulch_schema_migrations WHERE version=5') return { rows: [{ '?column?': 1 }] };
      if (query.startsWith('SELECT store_id,owner_id,parent_account_id,external_id,email,country,store_country,shop_domain,shop_id,app_origin,')
        && query.endsWith('FROM mulch_merchant_whop_accounts LIMIT 0')) return { rows: [] };
      if (query === 'SELECT nonce_hash,store_id,owner_id,session_hash,use_case,created_at,expires_at,returned_at FROM mulch_merchant_whop_links LIMIT 0') return { rows: [] };
      if (query.startsWith('SELECT tgname FROM pg_trigger WHERE NOT tgisinternal')) {
        return { rows: [{ tgname: 'mulch_merchant_whop_binding_immutable' }, { tgname: 'mulch_merchant_whop_link_immutable' }] };
      }
      if (query.startsWith('SELECT u.id,u.email,s.expires_at FROM mulch_auth_sessions s JOIN mulch_users u')) {
        assert.match(query, /s\.user_id=\$1 AND s\.csrf_token=\$2 AND s\.revoked_at IS NULL AND s\.expires_at>clock_timestamp\(\)/);
        assert.match(query, /u\.auth_provider='email' AND u\.email_verified_at IS NOT NULL/);
        const auth = state.auth;
        return { rows: auth && parameters[0] === auth.id && parameters[1] === auth.csrfToken
          && !auth.revoked && auth.verified && auth.provider === 'email' && new Date(auth.expires_at).getTime() > NOW
          ? [{ id: auth.id, email: auth.email, expires_at: auth.expires_at }] : [] };
      }
      if (query === 'SELECT * FROM mulch_merchant_whop_accounts WHERE store_id=$1') {
        assert.deepEqual(parameters, [state.current.id]);
        return { rows: state.saved ? [structuredClone(state.saved)] : [] };
      }
      assert.fail(`Unexpected fixture query: ${query}`);
    },
    async connect() { calls.connect++; assert.fail('Payment binding must not acquire a write connection'); }
  };
  const models = {
    async storeRow(ownerId, storeId, client, lock) {
      calls.models.push({ ownerId, storeId, lock });
      assert.equal(ownerId, row.owner_id); assert.equal(storeId, row.id); assert.equal(client, pool); assert.equal(lock, false);
      const current = state.current;
      // Same active/current selected-store proof contract as Models.storeRow;
      // global paid access to another store cannot make this proof current.
      if (!current || current.active !== true || current.status !== 'active'
        || new Date(current.verification_expires_at).getTime() <= NOW || new Date(current.paid_until).getTime() <= NOW) {
        throw Object.assign(new Error('PRIVATE paid-store SQL fixture detail'), { code: 'not_found' });
      }
      return structuredClone(current);
    }
  };
  const entitlements = { async access(value) { calls.access.push(value); return { hasAccess: state.hasAccess }; } };
  const forbidden = kind => async () => {
    calls[kind === 'native' ? 'native' : 'provider'].push(kind);
    assert.fail(`No ${kind} I/O or account creation is authorized`);
  };
  const provider = Object.fromEntries(['root', 'create', 'account', 'verifications', 'link'].map(key => [key, forbidden(key)]));
  const service = createMerchantOnboarding({ pool, models, entitlements, env: fixtureEnv,
    provider, shopify: { withVerifiedOwnership: forbidden('native') } });
  return { row, session, native, saved, account, profiles, state, calls, service,
    binding: () => service.paymentBinding(session, row, native),
    normalize: (value = account, values = profiles) => merchantEvidence(value, values, saved) };
}

function assertInert(f) {
  assert.deepEqual(f.calls.provider, [], 'No provider reads, refresh, links, or account creation');
  assert.deepEqual(f.calls.native, [], 'The supplied current native scope is used without Shopify I/O');
  assert.equal(f.calls.connect, 0);
  assert.ok(f.calls.queries.every(({ sql }) => sql.startsWith('SELECT ')), 'No database writes or activation');
}
async function rejectsBinding(f, code, status = 409, label = code) {
  try {
    await assert.rejects(f.binding(), error => {
      assert.equal(error.code, code, label); assert.equal(error.status, status, label);
      assert.doesNotMatch(error.message, /PRIVATE|SQL|Bearer|@|idpf_|https:/, 'Errors never contain private fixture/provider data');
      return true;
    }, label);
  } finally { assertInert(f); }
}

test('MOR normalizes explicit provider null to non-switchable Whop; missing, pending and unknown stay unknown', () => {
  const f = fixture();
  const cases = [
    ['account', true, false, 'account'], ['whop', true, false, 'whop'], ['pending', true, true, null],
    [null, true, false, 'whop'], [undefined, false, false, null], ['merchant', false, false, null],
    ['WHOP', false, false, null], [{ secret: 'PRIVATE_MOR' }, false, false, null]
  ];
  const absent = { ...f.account }; delete absent.merchant_of_record;
  cases.push(['absent', false, false, null]);
  for (const [value, present, pending, normalized] of cases) {
    const evidence = f.normalize(value === 'absent' ? absent : { ...f.account, merchant_of_record: value });
    assert.deepEqual({ present: evidence.merchant_of_record_present, pending: evidence.merchant_of_record_pending,
      value: evidence.merchant_of_record }, { present, pending, value: normalized }, String(value));
    assert.equal(evidence.verification_approved, true, 'MOR is independent of complete KYC');
    assert.doesNotMatch(JSON.stringify(evidence), /PRIVATE|@|biz_|idpf_|https:/, 'Only normalized facts, never raw account/profile data');
  }
  assertInert(f);
});

test('exact current paid/session/native store-owned child returns only frozen private identity and the shorter evidence/native deadline', async () => {
  const user = { id: randomUUID(), email: 'shared-owner@example.test' };
  const a = fixture({ user }), b = fixture({ user });
  b.native.deadline = NOW + FRESH_MS + 10000;
  b.saved.evidence = b.normalize({ ...b.account, merchant_of_record: 'whop' });
  // Auth/paid checks use the durable session email, not a browser assertion;
  // the permanent merchant email is not silently rewritten after email changes.
  a.session.user.email = 'forged-browser-email@example.test';
  a.state.auth.email = 'current-verified-email@example.test';
  for (const f of [a, b]) {
    const before = structuredClone(f.saved);
    const result = await f.binding();
    assert.deepEqual(result, {
      storeId: f.row.id, ownerId: f.row.owner_id, shopDomain: f.saved.shop_domain, shopId: f.saved.shop_id,
      parentAccountId: MERCHANT_WHOP_PARENT, accountId: f.saved.account_id, email: user.email, registeredCountry: 'GB',
      expiresAt: Math.min(f.native.deadline, f.saved.last_checked_at.getTime() + FRESH_MS)
    });
    assert.equal(Object.isFrozen(result), true);
    assert.throws(() => { result.accountId = 'biz_Foreign'; }, TypeError);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE|idpf_|csrf|create_request|evidence|merchant_of_record|https:/);
    assert.deepEqual(f.saved, before, 'No durable mapping/evidence mutation');
    assert.equal((await f.service.status(f.row)).readyForPayments, false, 'Binding is not payment activation');
    assert.equal(f.calls.models.length, 2, 'Payment binding re-reads current selected-store proof; status also re-reads');
    assert.deepEqual(f.calls.access, [{ id: user.id, email: f.state.auth.email }]);
    assertInert(f);
  }
  assert.notEqual(a.saved.account_id, b.saved.account_id);
  assert.notEqual(a.saved.external_id, b.saved.external_id);
});

test('explicit native null authorizes the verified private binding without switching MOR or activating payments', async () => {
  const f = fixture();
  f.saved.evidence = f.normalize({ ...f.account, merchant_of_record: null });
  const before = structuredClone(f.saved);
  assert.equal((await f.binding()).accountId, f.saved.account_id);
  assert.deepEqual(f.saved, before);
  assert.equal((await f.service.status(f.row)).readyForPayments, false);
  assertInert(f);
});

test('durable verified session, current global paid access, and exact current selected-store paid proof are mandatory', async () => {
  const cases = [
    ['foreign session', f => { f.session.user.id = randomUUID(); }, 'unauthenticated', 401],
    ['malformed csrf', f => { f.session.csrfToken = 'not-an-opaque-token'; }, 'unauthenticated', 401],
    ['forged csrf', f => { f.session.csrfToken = opaque(); }, 'unauthenticated', 401],
    ['revoked session', f => { f.state.auth.revoked = true; }, 'unauthenticated', 401],
    ['expired session', f => { f.state.auth.expires_at = new Date(NOW); }, 'unauthenticated', 401],
    ['unverified email', f => { f.state.auth.verified = false; }, 'unauthenticated', 401],
    ['non-email auth', f => { f.state.auth.provider = 'whop'; }, 'unauthenticated', 401],
    ['unpaid owner', f => { f.state.hasAccess = false; }, 'subscription_required', 402],
    ['expired selected-store proof despite global access', f => { f.state.current.verification_expires_at = new Date(NOW); }, 'not_found', 404],
    ['expired paid until', f => { f.state.current.paid_until = new Date(NOW); }, 'not_found', 404],
    ['inactive selected-store membership', f => { f.state.current.active = false; }, 'not_found', 404],
    ['changed current store', f => { f.state.current.id = randomUUID(); }, 'merchant_whop_binding_changed', 409],
    ['changed current owner', f => { f.state.current.owner_id = randomUUID(); }, 'merchant_whop_binding_changed', 409],
    ['changed current domain', f => { f.state.current.shop_domain = 'foreign.myshopify.com'; }, 'merchant_whop_binding_changed', 409]
  ];
  for (const [label, mutate, code, status] of cases) {
    const f = fixture(); mutate(f); await rejectsBinding(f, code, status, label);
    assert.equal(f.calls.queries.some(({ sql }) => sql === 'SELECT * FROM mulch_merchant_whop_accounts WHERE store_id=$1'), false,
      'No binding is read before current session/paid ownership is accepted');
  }
});

test('native scope and permanent store/owner/parent/external/shop/country/origin/request identity must match exactly', async () => {
  const nativeCases = [
    { shop: 'foreign.myshopify.com' }, { shopId: 'invalid' }, { shopId: 'gid://shopify/Shop/0' },
    { deadline: NOW }, { deadline: NOW - 1 }, { deadline: Infinity }, { deadline: String(NOW + 10000) }
  ];
  for (const change of nativeCases) {
    const f = fixture(); Object.assign(f.native, change); await rejectsBinding(f, 'merchant_whop_native_required');
  }
  const absent = fixture();
  absent.binding = () => absent.service.paymentBinding(absent.session, absent.row, undefined);
  await rejectsBinding(absent, 'merchant_whop_native_required');
  const foreignNative = fixture(); foreignNative.native.shopId = 'gid://shopify/Shop/999999';
  await rejectsBinding(foreignNative, 'merchant_whop_binding_changed');
  const bindingCases = [
    { store_id: randomUUID() }, { owner_id: randomUUID() }, { parent_account_id: 'biz_Foreign' },
    { external_id: 'mulch-store:foreign' }, { store_country: 'CA' }, { shop_domain: 'foreign.myshopify.com' },
    { shop_id: 'gid://shopify/Shop/999999' }, { app_origin: 'https://foreign.example.test' },
    { idempotency_key: 'replacement-child-request' }
  ];
  for (const change of bindingCases) {
    const f = fixture(); Object.assign(f.saved, change); await rejectsBinding(f, 'merchant_whop_binding_changed');
  }
  const changedRequest = fixture(); changedRequest.saved.create_request.send_customer_emails = true;
  await rejectsBinding(changedRequest, 'merchant_whop_binding_changed');
});

test('fresh complete KYC, approved registered country, active child and nonblocked binding are required without implicit refresh/create', async () => {
  const cases = [
    f => { f.saved.last_checked_at = new Date(NOW - FRESH_MS - 1); },
    f => { f.saved.last_checked_at = new Date(NOW + 1); },
    f => { f.saved.last_checked_at = null; },
    f => { f.saved.state = 'blocked'; },
    ...['verifications_complete', 'verification_approved', 'identity_approved', 'registered_country_verified', 'account_active']
      .map(key => f => { f.saved.evidence[key] = false; }),
    f => { f.saved.evidence.version = 0; },
    f => { f.saved.evidence = f.normalize(f.account, [{ ...f.profiles[0], status: 'pending' }]); },
    f => { f.saved.evidence = f.normalize(f.account, [{ ...f.profiles[0], country: 'US' }]); },
    f => { f.saved.evidence = f.normalize({ ...f.account, status: 'suspended' }); }
  ];
  for (const mutate of cases) {
    const f = fixture(); mutate(f); await rejectsBinding(f, 'merchant_whop_not_verified');
  }
  const unconnected = fixture(); unconnected.state.saved = null;
  await rejectsBinding(unconnected, 'merchant_whop_binding_changed');
  const provisioning = fixture(); provisioning.saved.account_id = null; provisioning.saved.state = 'provisioning'; provisioning.saved.evidence = {};
  await rejectsBinding(provisioning, 'merchant_whop_not_verified');
});

test('active card capability, explicit controls and no blocking/unknown card action are mandatory; non-card actions are allowed', async () => {
  const cases = [
    { capabilities: { accept_card_payments: 'inactive' } }, { capabilities: { accept_card_payments: 'pending' } },
    { capabilities: {} }, { payment_controls: undefined },
    { payment_controls: { restricted_payment_methods: ['card_credit'] } },
    { payment_controls: { restricted_payment_methods: [null] } }, { required_actions: undefined },
    { required_actions: [{ action: 'verify_identity', status: 'required', blocked_capabilities: ['accept_card_payments'] }] },
    { required_actions: [{ action: 'card_usage_review', status: 'pending', blocked_capabilities: ['unknown_capability'] }] },
    { required_actions: [{ action: 'card_usage_review', status: 'required' }] }
  ];
  for (const change of cases) {
    const f = fixture(); f.saved.evidence = f.normalize({ ...f.account, ...change });
    assert.equal(f.saved.evidence.verification_approved, true, 'KYC alone cannot authorize cards');
    await rejectsBinding(f, 'merchant_whop_not_verified');
  }
  for (const change of [
    { required_actions_present: false }, { required_actions: {} }, { required_actions: [{ action: 'verify_identity' }] },
    { payment_controls_present: false }, { card_restricted: undefined }
  ]) {
    const f = fixture(); Object.assign(f.saved.evidence, change);
    // publicStatus iterates actions before paymentBinding validates their shape;
    // a malformed cached object still fails closed through safeError (503).
    const malformed = change.required_actions && !Array.isArray(change.required_actions);
    await rejectsBinding(f, malformed ? 'merchant_whop_provider_unavailable' : 'merchant_whop_not_verified', malformed ? 503 : 409);
  }
  const noncard = fixture();
  noncard.saved.evidence = noncard.normalize({ ...noncard.account,
    required_actions: [{ action: 'update_payout_method', status: 'required', blocked_capabilities: ['standard_payout'] }],
    payment_controls: { restricted_payment_methods: ['bank_transfer'] } });
  assert.equal((await noncard.binding()).accountId, noncard.saved.account_id);
  assertInert(noncard);
});

test('old/missing/unknown/pending MOR fails closed and foreign provider child/profile identity is rejected', async () => {
  for (const value of [undefined, 'pending', 'merchant', 'WHOP']) {
    const f = fixture(); f.saved.evidence = f.normalize({ ...f.account, merchant_of_record: value });
    await rejectsBinding(f, 'merchant_whop_not_verified');
  }
  const oldNull = fixture(); oldNull.saved.evidence.merchant_of_record = null;
  await rejectsBinding(oldNull, 'merchant_whop_not_verified');
  for (const key of ['merchant_of_record', 'merchant_of_record_present', 'merchant_of_record_pending']) {
    const f = fixture(); delete f.saved.evidence[key]; await rejectsBinding(f, 'merchant_whop_not_verified', 409, `old evidence missing ${key}`);
  }
  const legacy = fixture();
  for (const key of ['merchant_of_record', 'merchant_of_record_present', 'merchant_of_record_pending']) delete legacy.saved.evidence[key];
  await rejectsBinding(legacy, 'merchant_whop_not_verified');
  const f = fixture();
  for (const change of [{ id: 'biz_Foreign' }, { id: MERCHANT_WHOP_PARENT }, { parent_account: { id: 'biz_Foreign' } },
    { external_id: 'mulch-store:foreign' }, { email: 'foreign@example.test' }, { country: 'US' }]) {
    assert.throws(() => f.normalize({ ...f.account, ...change }), { code: 'merchant_whop_evidence_invalid', status: 409 });
  }
  assert.throws(() => f.normalize(f.account, [{ ...f.profiles[0], account_ids: ['biz_Foreign'] }]),
    { code: 'merchant_whop_evidence_invalid', status: 409 });
  assertInert(f);
});

test('current policy consent must come from the re-read selected-store proof, not a stale caller consent assertion', async () => {
  // Regression requirement: the requested private binding gate must fail closed.
  // Models.storeRow computes consent for the CURRENT policy version; old/missing
  // policy consent yields false even when the caller's older row says true.
  const f = fixture();
  assert.equal(f.row.consent, true);
  f.state.current.consent = false;
  try {
    await assert.rejects(f.binding(), error => {
      assert.ok([402, 409].includes(error.status), 'Missing current consent must reject before returning a payment binding');
      assert.doesNotMatch(error.message, /PRIVATE|SQL|Bearer|@/);
      return true;
    }, 'Stale caller consent must not substitute current selected-store policy consent');
  } finally { assertInert(f); }
});
