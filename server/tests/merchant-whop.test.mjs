import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes } from 'node:crypto';
import { merchantWhopConfiguration, merchantCreateBody, merchantTaxUpdateBody, validateMerchantRoot, validateMerchantAccount,
  merchantEvidence, merchantWhopLink, createMerchantWhop, MERCHANT_WHOP_PARENT, MERCHANT_WHOP_BASE } from '../src/merchant-whop.js';
import { createMerchantOnboarding } from '../src/merchant-onboarding.js';

const env = () => ({ APP_ORIGIN: 'https://merchant.example.test', MULCH_MERCHANT_WHOP_ONBOARDING_ENABLED: 'yes',
  MULCH_MERCHANT_WHOP_PARENT_ACCOUNT_ID: MERCHANT_WHOP_PARENT, MULCH_MERCHANT_WHOP_API_KEY: `fixture-only-${randomUUID()}` });
function binding() {
  const id = randomUUID();
  const value = { store_id: id, owner_id: randomUUID(), parent_account_id: MERCHANT_WHOP_PARENT,
    external_id: `mulch-store:${id}`, email: `merchant-${randomUUID()}@example.test`, country: 'GB', store_country: 'US',
    shop_domain: `fixture-${randomUUID()}.myshopify.com`, shop_id: 'gid://shopify/Shop/123456',
    app_origin: 'https://merchant.example.test', account_id: `biz_Fixture${randomBytes(10).toString('hex')}`,
    idempotency_key: `mulch-merchant-whop-v1:${id}`, create_started_at: new Date() };
  value.create_request = merchantCreateBody(value); return value;
}
const root = () => ({ id: MERCHANT_WHOP_PARENT, status: 'active', country: 'US', parent_account: null });
const account = b => ({ id: b.account_id, parent_account: { id: MERCHANT_WHOP_PARENT }, external_id: b.external_id,
  email: b.email, status: 'active', country: b.country, verification: { individual: null, business: { status: 'approved' } },
  required_actions: [], capabilities: { accept_card_payments: 'active' }, payment_controls: { restricted_payment_methods: [] }, merchant_of_record: 'account' });
const profile = b => ({ id: `idpf_${randomBytes(8).toString('hex')}`, account_ids: [b.account_id], kind: 'business',
  status: 'approved', country: b.country, owners: [], requested_information: [] });
const expiry = () => new Date(Date.now() + 600000).toISOString();
const json = value => new Response(JSON.stringify(value), { status: 200, headers: { 'Content-Type': 'application/json' } });
const deadline = () => Date.now() + 12000;
// Every provider invocation below receives an explicit fixture fetcher.
test.beforeEach(t => { t.mock.method(globalThis, 'fetch', () => assert.fail('Native network is forbidden in fixture tests')); });

test('strict disabled default, dedicated key and exact parent/canonical HTTPS origin only', () => {
  assert.equal(merchantWhopConfiguration({}).configured, false);
  const good = env(); assert.equal(merchantWhopConfiguration(good).configured, true);
  for (const field of Object.keys(good)) assert.equal(merchantWhopConfiguration({ ...good, [field]: '' }).configured, false, field);
  for (const origin of ['http://merchant.example.test', 'https://merchant.example.test/', 'https://merchant.example.test:443',
    'https://user@merchant.example.test', 'https://merchant.example.test?x=1', 'https://sandbox.whop.com',
    'https://localhost', 'https://127.0.0.1', 'https://merchant..example.test', 'https://merchant-.example.test',
    'https://merchant.example.test\\evil', 'https://merchant.example.test\n'])
    assert.equal(merchantWhopConfiguration({ ...good, APP_ORIGIN: origin }).configured, false, origin);
  for (const value of ['biz_Other', `${MERCHANT_WHOP_PARENT} `])
    assert.equal(merchantWhopConfiguration({ ...good, MULCH_MERCHANT_WHOP_PARENT_ACCOUNT_ID: value }).configured, false);
  assert.equal(merchantWhopConfiguration({ APP_ORIGIN: good.APP_ORIGIN, MULCH_MERCHANT_WHOP_ONBOARDING_ENABLED: 'yes',
    MULCH_MERCHANT_WHOP_PARENT_ACCOUNT_ID: MERCHANT_WHOP_PARENT, WHOP_BILLING_API_KEY: good.MULCH_MERCHANT_WHOP_API_KEY,
    MULCH_BILLING_API_KEY: good.MULCH_MERCHANT_WHOP_API_KEY }).configured, false);
});

test('create is deterministic per store, email and selected country, with no emails or payment-setting changes', () => {
  const a = binding(), b = binding(); b.email = a.email; b.create_request = merchantCreateBody(b);
  assert.notEqual(a.external_id, b.external_id); assert.notEqual(a.idempotency_key, b.idempotency_key);
  assert.deepEqual(Object.keys(a.create_request), ['email', 'title', 'country', 'external_id', 'metadata', 'send_customer_emails']);
  assert.equal(a.create_request.send_customer_emails, false); assert.equal(a.create_request.country, 'GB');
  assert.equal(a.create_request.external_id, a.external_id);
  for (const change of [{ parent_account_id: 'biz_Wrong' }, { external_id: 'other' }, { country: 'gb' }, { email: 'bad\n@example.test' }])
    assert.throws(() => merchantCreateBody({ ...a, ...change }), { code: 'merchant_whop_evidence_invalid' });
});

test('native root and child mapping must match exact identity; null native create status is not approval', () => {
  const b = binding(), value = account(b);
  assert.equal(validateMerchantRoot(root()), true);
  assert.equal(validateMerchantAccount(value, b), b.account_id);
  assert.equal(validateMerchantAccount({ ...value, status: null }, b, { creation: true }), b.account_id);
  assert.throws(() => validateMerchantAccount({ ...value, status: null }, b), { code: 'merchant_whop_provider_unavailable' });
  for (const change of [{ id: 'biz_Other' }, { parent_account: { id: 'biz_Other' } }, { external_id: 'other' },
    { country: 'US' }, { email: 'another@example.test' }])
    assert.throws(() => validateMerchantAccount({ ...value, ...change }, b), { code: 'merchant_whop_evidence_invalid' });
  for (const change of [{ id: 'biz_Other' }, { parent_account: { id: 'biz_Other' } }, { parent_account: undefined }])
    assert.throws(() => validateMerchantRoot({ ...root(), ...change }), { code: 'merchant_whop_evidence_invalid' });
  assert.throws(() => validateMerchantRoot({ ...root(), status: 'suspended' }), { code: 'merchant_whop_provider_unavailable' });
  assert.throws(() => validateMerchantRoot({ ...root(), country: null }), { code: 'merchant_whop_provider_unavailable' });
});

test('identity/country verification is distinct from active card capability and account country declaration', () => {
  const b = binding(), a = account(b), p = profile(b);
  const approved = merchantEvidence(a, [p], b);
  assert.equal(approved.verification_approved, true);
  assert.equal(approved.registered_country_verified, true);
  assert.equal(merchantEvidence(a, [{ ...p, status: 'pending' }], b).verification_approved, false);
  const wrongCountry = merchantEvidence(a, [{ ...p, country: 'US' }], b);
  assert.equal(wrongCountry.identity_approved, true); assert.equal(wrongCountry.registered_country_verified, false);
  assert.equal(wrongCountry.verification_approved, false);
  assert.equal(merchantEvidence({ ...a, status: 'suspended' }, [p], b).verification_approved, false);
  const unknownCards = merchantEvidence({ ...a, capabilities: {}, payment_controls: undefined, merchant_of_record: undefined, required_actions: undefined }, [p], b);
  assert.equal(unknownCards.identity_approved, true); assert.equal(unknownCards.card_capability, 'unknown');
  assert.equal(unknownCards.required_actions_present, false); assert.equal(unknownCards.payment_controls_present, false);
  assert.equal(unknownCards.merchant_of_record_present, false);
  assert.equal(Object.hasOwn(approved, 'readyForPayments'), false);
});

test('business country is authoritative when business exists; individual only when no business exists', () => {
  const b = binding(), a = account(b), business = profile(b);
  const individual = { ...profile(b), kind: 'individual', country: 'US' };
  assert.equal(merchantEvidence({ ...a, verification: { individual: { status: 'approved' }, business: { status: 'approved' } } }, [individual, business], b).verification_approved, true);
  assert.equal(merchantEvidence({ ...a, verification: { individual: { status: 'approved' }, business: null } }, [individual], b).verification_approved, false);
  individual.country = 'GB';
  assert.equal(merchantEvidence({ ...a, verification: { individual: { status: 'approved' }, business: null } }, [individual], b).verification_approved, true);
});

test('complete profile owners, requested information and account summaries are mandatory', () => {
  const b = binding(), a = account(b), p = profile(b);
  const owner = { id: 'own_Fixture', status: 'approved', required_documents: [], rejected_checks: [] };
  assert.equal(merchantEvidence(a, [{ ...p, owners: [owner] }], b).verification_approved, true);
  for (const change of [{ owners: undefined }, { requested_information: undefined }, { owners: [{ ...owner, status: 'pending' }] },
    { owners: [{ ...owner, required_documents: [{ status: 'pending_upload' }] }] }, { owners: [{ ...owner, rejected_checks: ['details'] }] },
    { requested_information: [{ optional: false }] }, { requested_information: [{}] }, { identity_document: { status: 'pending' } },
    { selfie: { status: 'rejected' } }, { required_documents: [{ status: 'pending_upload' }] }])
    assert.equal(merchantEvidence(a, [{ ...p, ...change }], b).verification_approved, false);
  for (const verification of [undefined, {}, { business: { status: 'approved' } }, { business: { status: 'pending' }, individual: null },
    { business: { status: 'approved' }, individual: { status: 'approved' } }])
    assert.equal(merchantEvidence({ ...a, verification }, [p], b).verification_approved, false);
  assert.equal(merchantEvidence(a, [], b).verification_approved, false);
  assert.throws(() => merchantEvidence(a, [p, p], b), { code: 'merchant_whop_evidence_invalid' });
  assert.throws(() => merchantEvidence(a, [{ ...p, account_ids: ['biz_Foreign'] }], b), { code: 'merchant_whop_evidence_invalid' });
});

test('evidence contains no profile PII, account object, payment setting or arbitrary provider actions', () => {
  const b = binding(), a = account(b), p = profile(b);
  const evidence = merchantEvidence({ ...a, secret: 'PRIVATE_TOKEN', required_actions: [{ action: 'PII_PRIVATE_TOKEN', status: 'secret', blocked_capabilities: [] }] },
    [{ ...p, business_name: 'PRIVATE_NAME', email: 'PRIVATE_EMAIL', address: { line1: 'PRIVATE_ADDRESS' }, session_url: 'PRIVATE_URL' }], b);
  assert.doesNotMatch(JSON.stringify(evidence), /PRIVATE|@|biz_|idpf_|https:/);
  assert.equal(evidence.required_actions[0].action, 'provider_action_unresolved');
});

test('hosted links reject nonproduction origins, credentials, ports, control characters, expired links and parser tricks', () => {
  const good = { url: 'https://whop.com/onboarding/fixture', expires_at: expiry() };
  assert.equal(merchantWhopLink(good).url, good.url);
  for (const url of ['https://sandbox.whop.com/x', 'https://whop.com.evil.test/x', 'http://whop.com/x', 'https://whop.com:443/x',
    'https://whop.com:8443/x', 'https://user:pass@whop.com/x', 'https://whop.com\\evil', 'https://whop.com/x\n',
    'https://whop.com/x#fragment', 'https://whop.com/%00', 'https://whop.com/%5c', '//whop.com/x', 'https://WHOP.COM/x'])
    assert.throws(() => merchantWhopLink({ ...good, url }), { code: 'merchant_whop_link_invalid' }, url);
  for (const expires_at of [undefined, new Date(0).toISOString(), 'tomorrow', Date.now() + 10000])
    assert.throws(() => merchantWhopLink({ ...good, expires_at }), { code: 'merchant_whop_link_invalid' });
});

test('adapter pins endpoint-specific official API versions and only creates account/hosted portals', async () => {
  const b = binding(), calls = [], fixtures = [root(), { ...account(b), status: null }, account(b),
    { data: [profile(b)], page_info: { has_next_page: false } }, { url: 'https://whop.com/onboarding/fixture', expires_at: expiry() },
    { url: 'https://whop.com/payouts/fixture', expires_at: expiry() }];
  const adapter = createMerchantWhop(merchantWhopConfiguration(env()), async (url, options) => { calls.push({ url, ...options }); return json(fixtures.shift()); });
  await adapter.root(deadline()); await adapter.create(b, deadline()); await adapter.account(b, deadline()); await adapter.verifications(b, deadline());
  const nonce = randomBytes(32).toString('base64url');
  await adapter.link(b, nonce, 'account_onboarding', deadline()); await adapter.link(b, nonce, 'payouts_portal', deadline());
  assert.deepEqual(calls.map(call => call.headers['Api-Version-Date']), ['2026-12-01', '2026-12-01', '2026-12-01', '2026-11-30', '2026-11-25', '2026-11-25']);
  assert.ok(calls.every(call => call.url.startsWith(MERCHANT_WHOP_BASE) && call.redirect === 'error'));
  assert.equal(calls[1].headers['Idempotency-Key'], b.idempotency_key);
  assert.deepEqual(JSON.parse(calls[1].body), b.create_request);
  const payout = JSON.parse(calls[5].body);
  assert.deepEqual(Object.keys(payout), ['account_id', 'use_case', 'return_url', 'refresh_url']);
  assert.equal(payout.use_case, 'payouts_portal'); assert.equal(payout.account_id, b.account_id);
  assert.equal(new URL(payout.return_url).searchParams.get('state'), nonce);
  assert.ok(calls.filter(call => call.method === 'POST').every(call => /\/(accounts|account_links)$/.test(call.url)));
});

test('disabled provider and mutated durable create/link binding never invoke fixture transport', async () => {
  let calls = 0; const fixture = async () => { calls++; return json(root()); };
  const disabled = createMerchantWhop(merchantWhopConfiguration({}), fixture);
  await assert.rejects(disabled.root(deadline()), { code: 'merchant_whop_unconfigured' });
  const adapter = createMerchantWhop(merchantWhopConfiguration(env()), fixture), b = binding();
  for (const change of [{ idempotency_key: 'new' }, { create_started_at: null }, { create_request: { ...b.create_request, send_customer_emails: true } }])
    await assert.rejects(adapter.create({ ...b, ...change }, deadline()), { code: 'merchant_whop_evidence_invalid' });
  await assert.rejects(adapter.link({ ...b, app_origin: 'https://foreign.example.test' }, randomBytes(32).toString('base64url'), 'account_onboarding', deadline()), { code: 'merchant_whop_evidence_invalid' });
  await assert.rejects(adapter.link(b, randomBytes(32).toString('base64url'), 'withdrawal', deadline()), { code: 'merchant_whop_evidence_invalid' });
  assert.equal(calls, 0);
});

test('verification pagination is complete, bounded and rejects repeated/missing cursors', async () => {
  const b = binding(), calls = [];
  const adapter = createMerchantWhop(merchantWhopConfiguration(env()), async url => {
    calls.push(url); return json(calls.length === 1 ? { data: [profile(b)], page_info: { has_next_page: true, end_cursor: 'fixture:next' } }
      : { data: [profile(b)], page_info: { has_next_page: false } });
  });
  assert.equal((await adapter.verifications(b, deadline())).length, 2);
  assert.match(calls[1], /after=fixture%3Anext$/);
  for (const end_cursor of [undefined, 'repeat', 'invalid\n']) {
    let count = 0;
    const broken = createMerchantWhop(merchantWhopConfiguration(env()), async () => { count++; return json({ data: [], page_info: { has_next_page: true, end_cursor } }); });
    await assert.rejects(broken.verifications(b, deadline()), { code: 'merchant_whop_provider_unavailable' }); assert.ok(count <= 2);
  }
  let pages = 0;
  const tooMany = createMerchantWhop(merchantWhopConfiguration(env()), async () => json({ data: [], page_info: { has_next_page: true, end_cursor: `cursor${++pages}` } }));
  await assert.rejects(tooMany.verifications(b, deadline()), { code: 'merchant_whop_provider_unavailable' }); assert.equal(pages, 10);
});

test('timeouts, malformed/oversized responses, redirects and provider errors never expose payloads or credentials', async () => {
  const secret = 'PRIVATE_TOKEN secret@example.test';
  for (const fetcher of [async () => { throw new Error(secret); }, async () => new Response(secret, { status: 409 }),
    async () => new Response(secret, { status: 401 }), async () => new Response(secret, { status: 500 }),
    async () => new Response(secret, { status: 302, headers: { Location: 'https://foreign.example.test' } }),
    async () => new Response('x'.repeat(262145)), async () => new Response('not-json')]) {
    const adapter = createMerchantWhop(merchantWhopConfiguration(env()), fetcher);
    await assert.rejects(adapter.root(deadline()), error => {
      assert.doesNotMatch(error.message, /PRIVATE|secret@|Bearer|SELECT/); assert.ok([409, 502, 503].includes(error.status)); return true;
    });
  }
  const hung = createMerchantWhop(merchantWhopConfiguration(env()), async () => new Promise(() => {}));
  // AbortSignal.timeout uses an unref timer; hold a fixture-only timer for this assertion.
  const keepAlive = setTimeout(() => {}, 1000);
  try { await assert.rejects(hung.root(Date.now() + 30), { code: 'merchant_whop_provider_unavailable' }); }
  finally { clearTimeout(keepAlive); }
});

test('disabled service status still requires paid-owned models and never queries new tables or provider', async () => {
  const row = { id: randomUUID(), owner_id: randomUUID(), shop_domain: `fixture-${randomUUID()}.myshopify.com`, country: 'US' }; let owned = 0;
  const pool = { query: async () => assert.fail('Disabled service must not query new tables'), connect: async () => assert.fail('No write connection') };
  const service = createMerchantOnboarding({ pool, models: { storeRow: async (owner, id) => { owned++; assert.equal(owner, row.owner_id); assert.equal(id, row.id); return row; } } });
  const view = await service.status(row);
  assert.equal(owned, 1); assert.deepEqual(view, { environment: 'production', configured: false, ready: false, accountCreated: false,
    state: 'unconfigured', verificationApproved: false, checkedAt: null, requiredActions: [], readyForPayments: false,
    message: 'Merchant Whop onboarding is unavailable. No customer payments are activated.' });
  await assert.rejects(service.connection({}, row, 'connect'), { status: 503 });
  const denied = createMerchantOnboarding({ pool, models: { storeRow: async () => { const e = new Error('PII SQL'); e.code = 'not_found'; throw e; } } });
  await assert.rejects(denied.status(row), error => { assert.equal(error.status, 404); assert.doesNotMatch(error.message, /PII SQL/); return true; });
});

test('enabled but missing schema gives honest configured/readyfalse status and fixed503 before any action', async () => {
  const row = { id: randomUUID(), owner_id: randomUUID(), shop_domain: `fixture-${randomUUID()}.myshopify.com`, country: 'US' };
  const pool = { query: async () => ({ rows: [{ accounts: null, links: null, migrations: 'mulch_schema_migrations' }] }), connect: async () => assert.fail('Schema unavailable') };
  const service = createMerchantOnboarding({ pool, env: env(), models: { storeRow: async () => row }, provider: new Proxy({}, { get: () => assert.fail('No provider I/O') }) });
  const view = await service.status(row); assert.equal(view.configured, true); assert.equal(view.ready, false); assert.equal(view.state, 'unconfigured');
  await assert.rejects(service.connection({}, row, 'connect'), { code: 'merchant_whop_schema_unavailable', status: 503 });
  await assert.rejects(service.callback({}, row, { state: randomBytes(32).toString('base64url') }), { status: 503 });
});

test('merchantTaxUpdateBody allowlists only safe tax fields and updateTax pins PATCH 2026-12-01', async () => {
  assert.deepEqual(merchantTaxUpdateBody({ tax_remitted_by: 'whop' }), { tax_remitted_by: 'whop' });
  assert.deepEqual(merchantTaxUpdateBody({
    tax_remitted_by: 'self', tax_type: 'exclusive', tax_collection_enabled_states: ['TX', 'CA'],
    business_address: { country: 'US', line1: ' 100 Main St ', city: 'Austin', state: 'TX', postal_code: '78701' },
  }), {
    tax_remitted_by: 'self', tax_type: 'exclusive', tax_collection_enabled_states: ['CA', 'TX'],
    business_address: { country: 'US', line1: '100 Main St', city: 'Austin', state: 'TX', postal_code: '78701' },
  });
  for (const invalid of [
    null, {}, { tax_remitted_by: 'other' }, { tax_remitted_by: 'whop', external_id: 'mulch-store:hijack' },
    { tax_remitted_by: 'whop', tax_collection_enabled_states: ['CA'] },
    { tax_remitted_by: 'whop', business_address: { country: 'US', line1: '100 Main St' } },
    { tax_remitted_by: 'self', tax_collection_enabled_states: [] },
    { tax_remitted_by: 'self', tax_collection_enabled_states: ['CA', 'CA'] },
    { tax_remitted_by: 'self', tax_collection_enabled_states: ['XX'] },
    { tax_remitted_by: 'self', business_address: { country: 'us', line1: '100 Main St' } },
    { tax_remitted_by: 'whop', tax_type: 'bogus' },
  ]) assert.throws(() => merchantTaxUpdateBody(invalid), { code: 'invalid_input' });

  const b = binding(), calls = [];
  const adapter = createMerchantWhop(merchantWhopConfiguration(env()), async (url, options) => {
    calls.push({ url, ...options });
    return json({ ...account(b), status: null, tax: { remitted_by: 'whop', price_behavior: 'exclusive', collection_enabled_states: ['CA', 'TX'] } });
  });
  await adapter.updateTax(b, { tax_remitted_by: 'whop' }, deadline());
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'PATCH');
  assert.equal(calls[0].url, `${MERCHANT_WHOP_BASE}/accounts/${b.account_id}`);
  assert.equal(calls[0].headers['Api-Version-Date'], '2026-12-01');
  assert.deepEqual(JSON.parse(calls[0].body), { tax_remitted_by: 'whop' });

  const ev = merchantEvidence({ ...account(b), tax: { remitted_by: 'none', price_behavior: 'exclusive',
    collection_enabled_states: [], identifiers: [{ id: 'PRIVATE_EIN_12345' }] } }, [profile(b)], b);
  assert.equal(ev.tax_remitted_by_present, true);
  assert.equal(ev.tax_remitted_by, 'none');
  assert.equal(ev.tax_price_behavior, 'exclusive');
  assert.equal(ev.tax_collection_states_count, 0);
  assert.doesNotMatch(JSON.stringify(ev), /PRIVATE_EIN/);

  const evTop = merchantEvidence({ ...account(b), tax_remitted_by: 'none', tax_type: 'exclusive',
    tax_collection_enabled_states: ['CA', 'TX'], tax_identifiers: [{ id: 'PRIVATE_EIN_99999' }] }, [profile(b)], b);
  assert.equal(evTop.tax_remitted_by_present, true);
  assert.equal(evTop.tax_remitted_by, 'none');
  assert.equal(evTop.tax_price_behavior, 'exclusive');
  assert.equal(evTop.tax_collection_states_count, 2);
  assert.doesNotMatch(JSON.stringify(evTop), /PRIVATE_EIN/);
});
