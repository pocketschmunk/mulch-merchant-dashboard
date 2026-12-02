import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sandboxMerchantConfiguration, merchantCreateBody, validateMerchantRoot, validateMerchantAccount, merchantEvidence,
  sandboxMerchantLink, createSandboxMerchantWhop, SANDBOX_MERCHANT_ROOT, SANDBOX_MERCHANT_VERSION } from '../src/sandbox-merchant-whop.js';
import { SANDBOX_ORIGIN } from '../src/sandbox-whop.js';

// Synthetic in-memory Responses only. No process.env credentials, provider calls or billing key use.
const config = { configured: true,accountId: SANDBOX_MERCHANT_ROOT,apiKey: 'offline-merchant-fixture-key-0000' };
const env = { MULCH_SANDBOX: 'yes',MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED: 'yes',MULCH_SANDBOX_MERCHANT_ONBOARDING_ENABLED: 'yes',
  RENDER_SERVICE_NAME: 'mulch-merchant-dashboard-sandbox',RENDER_SERVICE_ID: 'srv-dc5ook17lnhs73cpc5t0',APP_ORIGIN: SANDBOX_ORIGIN,PUBLIC_APP_ORIGIN: SANDBOX_ORIGIN,
  WHOP_ENVIRONMENT: 'disabled',LIVE_PAYMENT_ACTIVATION_APPROVED: 'false',TAX_INCLUSIVE_SANDBOX_VERIFIED: 'false',ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'false',BUYER_FEES_DISABLED_VERIFIED: 'false',
  MULCH_BILLING_ENVIRONMENT: 'sandbox',MULCH_BILLING_ACCOUNT_ID: SANDBOX_MERCHANT_ROOT,MULCH_SANDBOX_CUSTOMER_ACCOUNT_ID: SANDBOX_MERCHANT_ROOT,
  MULCH_SANDBOX_CUSTOMER_API_KEY: config.apiKey,MULCH_SANDBOX_CUSTOMER_WEBHOOK_SECRET: 'ws_offlineMerchantFixture0000',MULCH_BILLING_API_KEY: 'billing-key-must-never-be-used' };
function binding() {
  const store_id = randomUUID(); const b = { store_id,owner_id: randomUUID(),parent_account_id: SANDBOX_MERCHANT_ROOT,
    external_id: `mulch-store:${store_id}`,email: 'main@mulchcheckout.com',country: 'us',account_id: 'biz_merchantFixture',
    idempotency_key: `mulch-sandbox-merchant-v1:${store_id}`,create_started_at: new Date() };
  b.create_request = merchantCreateBody(b); return b;
}
const root = () => ({ id: SANDBOX_MERCHANT_ROOT,status: 'active',country: 'us',parent_account: null });
const account = b => ({ id: b.account_id,parent_account: { id: SANDBOX_MERCHANT_ROOT },external_id: b.external_id,email: b.email,
  country: 'us',status: 'active',capabilities: { accept_card_payments: 'active' },required_actions: [],
  merchant_of_record: 'whop',payment_controls: { restricted_payment_methods: [] },verification: { individual: { status: 'approved' },business: null } });
const profile = b => ({ id: 'idpf_fixture',kind: 'individual',status: 'approved',account_ids: [b.account_id],country: 'US',
  owners: [],requested_information: [],first_name: 'PII-must-not-persist',session_url: 'https://private.example/?secret=sensitive' });
function mock(value,settings = config,status = 200) {
  const calls = []; const provider = createSandboxMerchantWhop(settings,async (url,options) => {
    calls.push({ url,options }); return new Response(JSON.stringify(typeof value === 'function' ? value(calls.length) : value),{ status });
  }); return { provider,calls };
}
test('configuration requires every existing sandbox guard, exact root, customer key and separate opt-in', () => {
  assert.equal(sandboxMerchantConfiguration(env).configured,true);
  for (const [name,value] of [['MULCH_SANDBOX_MERCHANT_ONBOARDING_ENABLED',undefined],['MULCH_SANDBOX_MERCHANT_ONBOARDING_ENABLED','YES'],
    ['MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED','no'],['WHOP_ENVIRONMENT','production'],['RENDER_SERVICE_NAME','mulch-production'],
    ['APP_ORIGIN','https://production.example'],['PUBLIC_APP_ORIGIN','https://production.example'],['RENDER_SERVICE_ID','srv-other'],
    ['MULCH_BILLING_ENVIRONMENT','production'],['LIVE_PAYMENT_ACTIVATION_APPROVED','true'],['TAX_INCLUSIVE_SANDBOX_VERIFIED','true'],
    ['ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE','true'],['BUYER_FEES_DISABLED_VERIFIED','true'],['MULCH_SANDBOX_CUSTOMER_API_KEY',undefined]]) {
    assert.equal(sandboxMerchantConfiguration({ ...env,[name]: value }).configured,false,name);
  }
  assert.equal(sandboxMerchantConfiguration({ ...env,MULCH_BILLING_ACCOUNT_ID: 'biz_other',MULCH_SANDBOX_CUSTOMER_ACCOUNT_ID: 'biz_other' }).configured,false);
  assert.equal(sandboxMerchantConfiguration(env).apiKey,config.apiKey);
});
test('disabled/production/substituted adapter settings make no requests', async () => {
  for (const settings of [null,{}, { ...config,configured: false },{ ...config,configured: 'true' },{ ...config,accountId: 'biz_other' },{ ...config,apiKey: '' }]) {
    const { provider,calls } = mock({},settings);
    await assert.rejects(provider.root(),{ code: 'sandbox_merchant_unconfigured' });
    await assert.rejects(provider.create(binding()),{ code: 'sandbox_merchant_unconfigured' });
    await assert.rejects(provider.account(binding()),{ code: 'sandbox_merchant_unconfigured' });
    await assert.rejects(provider.verifications(binding()),{ code: 'sandbox_merchant_unconfigured' });
    await assert.rejects(provider.link(binding(),'x'.repeat(43)),{ code: 'sandbox_merchant_unconfigured' });
    assert.equal(calls.length,0);
  }
});
test('minimal create body is bounded, declared lowercase country and durable exact same payload/key', async () => {
  const b = binding();const body = merchantCreateBody(b); assert.ok(body.title.length < 30);
  assert.deepEqual(body,{ email: b.email,title: `Mulch ${b.store_id.slice(0,8)}`,country: 'us',external_id: b.external_id,
    metadata: { mulch_store_id: b.store_id },send_customer_emails: false });
  const { provider,calls } = mock(account(b));
  await provider.create(b);await provider.create(b);
  assert.equal(calls[0].url,'https://sandbox-api.whop.com/api/v1/accounts');
  assert.equal(calls[0].options.body,calls[1].options.body);
  assert.equal(calls[0].options.headers['Idempotency-Key'],b.idempotency_key);
  assert.equal(calls[0].options.headers['Api-Version-Date'],SANDBOX_MERCHANT_VERSION);
  assert.equal(calls[0].options.headers.Authorization,`Bearer ${config.apiKey}`);
  assert.equal(calls[0].options.redirect,'error');assert.ok(calls[0].options.signal instanceof AbortSignal);
  for (const term of ['blueprint','orchestration','reassign','dispute','parent_account','billing-key']) assert.equal(calls[0].options.body.includes(term),false);
  const reordered = { ...b,create_request: Object.fromEntries(Object.entries(body).reverse()) };await provider.create(reordered);
  for (const bad of [{ ...b,create_request: { ...body,country: 'ca' } },{ ...b,idempotency_key: b.idempotency_key+':new' },
    { ...b,create_started_at: null },{ ...b,email: 'other@example.invalid' }]) await assert.rejects(provider.create(bad),{ code: 'sandbox_merchant_evidence_invalid' });
  assert.equal(calls.length,3);
});
test('fresh root and exact child identity fail closed; nullable documented email present cannot silently bind', () => {
  assert.equal(validateMerchantRoot(root()),true);
  for (const bad of [{ ...root(),id: 'biz_other' },{ ...root(),status: 'suspended' },{ ...root(),country: null },{ ...root(),parent_account: { id: 'biz_parent' } }])
    assert.throws(() => validateMerchantRoot(bad),{ code: 'sandbox_merchant_evidence_invalid' });
  const b = binding();assert.equal(validateMerchantAccount(account(b),b),b.account_id);
  const omitted = account(b);delete omitted.email;assert.equal(validateMerchantAccount(omitted,b),b.account_id);
  for (const change of [{ id: 'biz_other' },{ id: SANDBOX_MERCHANT_ROOT },{ parent_account: null },{ parent_account: { id: 'biz_other' } },
    { external_id: 'wrong' },{ email: null },{ email: 'other@example.invalid' }]) assert.throws(() => validateMerchantAccount({ ...account(b),...change },b));
});
test('approved scoped full profiles and native card capability are independent facts; no inherited KYC/country claim', () => {
  const b = binding(); const a = account(b); const p = profile(b);const e = merchantEvidence(a,[p],b);
  assert.equal(e.verification_approved,true);assert.equal(e.card_test_eligible,true);assert.equal(e.account_country_matches,true);
  assert.equal(e.verification_profiles[0].country,'us');
  assert.equal(JSON.stringify(e).includes('PII'),false);assert.equal(JSON.stringify(e).includes('session_url'),false);
  const noKyc = merchantEvidence({ ...a,verification: { individual: null,business: null } },[],b);
  assert.equal(noKyc.verification_approved,false);assert.equal(noKyc.card_test_eligible,true);
  const otherCountry = merchantEvidence(a,[{ ...p,country: 'CA' }],b);
  assert.equal(otherCountry.account_country_matches,true);assert.equal(otherCountry.verification_profiles[0].country,'ca');
  assert.equal(Object.hasOwn(otherCountry,'country_verified'),false);
  for (const status of ['not_started','pending','processing','action_required','manual_review','rejected',undefined,'future_state']) {
    assert.equal(merchantEvidence(a,[{ ...p,status }],b).verification_approved,false,String(status));
  }
  for (const change of [{ owners: undefined },{ owners: [{ status: 'pending',email: 'private' }] },{ requested_information: undefined },
    { requested_information: [{ id: 'inrqi_fixture',optional: false }] }]) assert.equal(merchantEvidence(a,[{ ...p,...change }],b).verification_approved,false);
  for (const change of [{ verification: undefined },{ verification: {} },{ verification: { individual: 'approved',business: null } },
    { verification: { individual: { status: 'approved' },business: { status: 'pending' } } }]) assert.equal(merchantEvidence({ ...a,...change },[p],b).verification_approved,false);
  for (const profiles of [[{ ...p,account_ids: [] }],[{ ...p,account_ids: [SANDBOX_MERCHANT_ROOT] }],[p,p],[{ ...p,kind: 'future' }]]) assert.throws(() => merchantEvidence(a,profiles,b));
});
test('null scopes, suspended account, wrong country, card blocks and unknown provider actions prevent card-test eligibility', () => {
  const b = binding(),a = account(b),p = profile(b);
  for (const change of [{ status: 'suspended' },{ country: 'ca' },{ capabilities: null },{ capabilities: { accept_card_payments: { status: 'active' } } },
    { capabilities: { accept_card_payments: 'pending' } },{ required_actions: null },{ payment_controls: null },
    { merchant_of_record: 'pending' },
    { payment_controls: { restricted_payment_methods: ['card_visa'] } },
    { required_actions: [{ action: 'verify_identity',status: 'required',blocked_capabilities: ['accept_card_payments'] }] },
    { required_actions: [{ action: 'Secret email private@example.invalid',status: 'required',blocked_capabilities: [] }] },
    { required_actions: [{ action: 'verify_identity',status: 'required' }] }]) assert.equal(merchantEvidence({ ...a,...change },[p],b).card_test_eligible,false);
  const payoutOnly = merchantEvidence({ ...a,required_actions: [{ action: 'accept_payout_terms',status: 'required',blocked_capabilities: ['standard_payout'],title: 'private@example.invalid',cta: 'https://secret' }] },[p],b);
  assert.equal(payoutOnly.card_test_eligible,true);assert.equal(JSON.stringify(payoutOnly).includes('private'),false);
});
test('native top-level merchant-of-record whop/account/explicit null can retain an active fake card rail without KYC approval', () => {
  const b = binding();
  for (const merchant_of_record of ['whop','account',null]) {
    const e = merchantEvidence({ ...account(b),merchant_of_record,verification: { individual: null,business: null },
      required_actions: [{ action: 'verify_identity',status: 'required',blocked_capabilities: [] }] },[],b);
    assert.equal(e.card_test_eligible,true);assert.equal(e.verification_approved,false);assert.equal(e.merchant_of_record_present,true);assert.equal(e.merchant_of_record_pending,false);
  }
});
test('missing top-level merchant-of-record cannot fall back to an invented nested control; top-level pending blocks even with nested whop', () => {
  const b = binding(),missing = account(b);delete missing.merchant_of_record;
  missing.payment_controls.merchant_of_record = 'whop';
  assert.equal(merchantEvidence(missing,[],b).card_test_eligible,false);
  const e = merchantEvidence({ ...missing,merchant_of_record: 'pending' },[],b);
  assert.equal(e.card_test_eligible,false);assert.equal(e.merchant_of_record_pending,true);
});
test('malformed native top-level merchant-of-record or payment method controls fail closed', () => {
  const b = binding();
  for (const merchant_of_record of [undefined,'future',true,0,{},[]]) assert.equal(merchantEvidence({ ...account(b),merchant_of_record },[],b).card_test_eligible,false);
  for (const restricted_payment_methods of [undefined,null,{},[1],[null]]) assert.equal(merchantEvidence({ ...account(b),payment_controls: { restricted_payment_methods } },[],b).card_test_eligible,false);
});
test('verification list is exact-child scoped and follows short pages and end cursors; incomplete/looping lists fail', async () => {
  const b = binding(); const { provider,calls } = mock(n => ({ data: [{ ...profile(b),id: `idpf_${n}` }],page_info: { has_next_page: n === 1,end_cursor: n === 1 ? 'next_cursor' : null } }));
  const profiles = await provider.verifications(b);assert.equal(profiles.length,2);
  assert.equal(calls[0].url,`https://sandbox-api.whop.com/api/v1/verifications?account_id=${b.account_id}&first=25`);
  assert.equal(calls[1].url.endsWith('&after=next_cursor'),true);
  for (const value of [{ data: [],page_info: {} },{ data: [],page_info: { has_next_page: true,end_cursor: null } },
    { data: Array(26).fill(profile(b)),page_info: { has_next_page: false } },{ data: [],page_info: { has_next_page: true,end_cursor: 'same_cursor' } }]) {
    const bad = mock(value);await assert.rejects(bad.provider.verifications(b),{ code: 'sandbox_merchant_evidence_invalid' });assert.ok(bad.calls.length <= 10);
  }
});
test('hosted account links use only exact sandbox origin, returned path/query and unexpired provider timestamp', async () => {
  const b = binding(),expires = new Date(Date.now()+60000).toISOString();
  const good = { url: 'https://sandbox.whop.com/provider-session/arbitrary-path?session=opaque-token',expires_at: expires };
  assert.deepEqual(sandboxMerchantLink(good),{ url: good.url,expiresAt: expires });
  for (const url of ['https://whop.com/verify-identity/biz_fixture','http://sandbox.whop.com/x','https://sandbox.whop.com.evil.test/x',
    'https://user:password@sandbox.whop.com/x','https://sandbox.whop.com:443/x','https://sandbox.whop.com:444/x',
    'https://sandbox.whop.com/x#secret','https://sandbox.whop.com/ x','https://sandbox.whop.com/\\evil']) assert.throws(() => sandboxMerchantLink({ ...good,url }),{ code: 'sandbox_merchant_link_invalid' });
  for (const expires_at of [null,'not a date',new Date(Date.now()-1).toISOString()]) assert.throws(() => sandboxMerchantLink({ ...good,expires_at }));
  const { provider,calls } = mock(good); const nonce = 'a'.repeat(43);await provider.link(b,nonce);
  assert.equal(calls[0].url,'https://sandbox-api.whop.com/api/v1/account_links');
  assert.deepEqual(JSON.parse(calls[0].options.body),{ account_id: b.account_id,use_case: 'account_onboarding',
    return_url: `${SANDBOX_ORIGIN}/api/stores/${b.store_id}/merchant-onboarding/return?state=${nonce}`,
    refresh_url: `${SANDBOX_ORIGIN}/api/stores/${b.store_id}/merchant-onboarding/refresh?state=${nonce}` });
});
test('provider errors never reveal arbitrary messages or secrets; conflicts do not reassign or automatically retry', async () => {
  for (const status of [400,401,403,409,429,500]) {
    const { provider,calls } = mock({ error: { message: `${config.apiKey} private@example.invalid https://evil.test/secret` } },config,status);
    await assert.rejects(provider.create(binding()),error => {
      assert.equal(error.code,status === 409 ? 'sandbox_merchant_provider_conflict' : 'sandbox_merchant_provider_rejected');
      assert.equal(error.message.includes(config.apiKey),false);assert.equal(error.message.includes('@'),false);assert.equal(error.message.includes('https://'),false);return true;
    });assert.equal(calls.length,1);
  }
});
test('response size, invalid JSON, redirects, expired and stalled deadlines fail boundedly without fallback', async () => {
  for (const response of [() => new Response('x'.repeat(262145)),() => new Response('not JSON'),() => new Response('',{ status: 302,headers: { Location: 'https://whop.com' } })]) {
    const provider = createSandboxMerchantWhop(config,async () => response());await assert.rejects(provider.root(),{ code: 'sandbox_merchant_provider_unavailable' });
  }
  const { provider,calls } = mock(root());await assert.rejects(provider.root(Date.now()-1),{ code: 'sandbox_merchant_provider_unavailable' });assert.equal(calls.length,0);
  const stalled = createSandboxMerchantWhop(config,async () => new Promise(() => {}));
  const keepAlive = setTimeout(() => {},1000);
  try { await assert.rejects(stalled.root(Date.now()+25),{ code: 'sandbox_merchant_provider_unavailable' }); } finally { clearTimeout(keepAlive); }
  const stalledBody = createSandboxMerchantWhop(config,async () => new Response(new ReadableStream({ start() {} })));
  const bodyKeepAlive = setTimeout(() => {},1000);
  try { await assert.rejects(stalledBody.root(Date.now()+25),{ code: 'sandbox_merchant_provider_unavailable' }); } finally { clearTimeout(bodyKeepAlive); }
});
