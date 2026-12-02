import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID,randomBytes,createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Models } from '../src/models.js';
import { POLICY_VERSION } from '../src/fees.js';
import { createSandboxMerchantOnboarding } from '../src/sandbox-merchant-onboarding.js';
import { merchantCreateBody,SANDBOX_MERCHANT_ROOT,SANDBOX_MERCHANT_SHOP,SANDBOX_MERCHANT_SHOP_ID } from '../src/sandbox-merchant-whop.js';
import { SANDBOX_ORIGIN } from '../src/sandbox-whop.js';
const env = Object.freeze({ MULCH_SANDBOX: 'yes',MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED: 'yes',MULCH_SANDBOX_MERCHANT_ONBOARDING_ENABLED: 'yes',
  RENDER_SERVICE_NAME: 'mulch-merchant-dashboard-sandbox',RENDER_SERVICE_ID: 'srv-dc5ook17lnhs73cpc5t0',APP_ORIGIN: SANDBOX_ORIGIN,PUBLIC_APP_ORIGIN: SANDBOX_ORIGIN,
  WHOP_ENVIRONMENT: 'disabled',LIVE_PAYMENT_ACTIVATION_APPROVED: 'false',TAX_INCLUSIVE_SANDBOX_VERIFIED: 'false',ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE: 'false',BUYER_FEES_DISABLED_VERIFIED: 'false',
  MULCH_BILLING_ENVIRONMENT: 'sandbox',MULCH_BILLING_ACCOUNT_ID: SANDBOX_MERCHANT_ROOT,MULCH_SANDBOX_CUSTOMER_ACCOUNT_ID: SANDBOX_MERCHANT_ROOT,
  MULCH_SANDBOX_CUSTOMER_API_KEY: 'offline-fake-merchant-key-0000',MULCH_SANDBOX_CUSTOMER_WEBHOOK_SECRET: 'ws_offlineMerchantFixture0000' });
const digest = value => createHash('sha256').update(value).digest('hex');
const enabled = process.env.TEST_ALLOW_ISOLATED_DATABASE === 'yes' && Boolean(process.env.TEST_DATABASE_URL);
const wait = ms => new Promise(resolve => setTimeout(resolve,ms));

test('merchant feature is fail-closed without DB, Shopify, provider or entitlement calls when any guard is disabled', async () => {
  const forbidden = new Proxy({}, { get() { throw new Error('Dependency must not be touched'); } });
  for (const settings of [{}, { ...env,MULCH_SANDBOX_MERCHANT_ONBOARDING_ENABLED: undefined },{ ...env,WHOP_ENVIRONMENT: 'production' },
    { ...env,MULCH_SANDBOX_CUSTOMER_ACCOUNT_ID: 'biz_other',MULCH_BILLING_ACCOUNT_ID: 'biz_other' }]) {
    const service = createSandboxMerchantOnboarding({ env: settings,pool: forbidden,models: forbidden,shopify: forbidden,entitlements: forbidden,provider: forbidden });
    assert.equal(service.configured,false);const view = await service.status({});assert.equal(view.configured,false);assert.equal(view.readyForPayments,false);
    assert.equal(view.accountCreated,false);assert.equal(view.payoutStatus,'unavailable_in_sandbox');
    await assert.rejects(service.connection({},'connect'),{ code: 'sandbox_merchant_unconfigured' });
    await assert.rejects(service.binding({}),{ code: 'sandbox_merchant_unconfigured' });
    await assert.rejects(service.paymentTestBinding({}),{ code: 'sandbox_merchant_unconfigured' });
    await assert.rejects(service.callback({},{ state: 'a'.repeat(43) }),{ code: 'sandbox_merchant_unconfigured' });
  }
});

test('isolated merchant PostgreSQL lifecycle never uses real providers or global database schemas', { skip: !enabled }, async t => {
  const url = new URL(process.env.TEST_DATABASE_URL);assert.equal(url.hostname,'127.0.0.1');assert.equal(process.env.TEST_ALLOW_ISOLATED_DATABASE,'yes');
  const { Pool } = await import('pg');const schema = `merchant_fixture_${randomUUID().replaceAll('-','')}`;
  const pool = new Pool({ connectionString: url.href,max: 12,options: `-c search_path=${schema}` });
  const owner = randomUUID(),store = randomUUID(),entitlement = randomUUID();
  const row = { id: store,owner_id: owner,shop_domain: SANDBOX_MERCHANT_SHOP };
  let allowAccess = true,rootWrong = false,nativeWrong = false,noKyc = false,cardPending = false,foreignProfile = false,loseResponse = true,leaseDuringCreate = false;
  let providerFailure = null,linkWrong = false,createGate = null,accountGate = null;
  let creates = 0,rootReads = 0,accountReads = 0,verificationReads = 0,links = 0,nativeChecks = 0;
  const createSnapshots = [],nonces = [];
  const account = b => ({ id: b.account_id || 'biz_childOffline',parent_account: { id: SANDBOX_MERCHANT_ROOT },external_id: b.external_id,email: b.email,
    country: b.country,status: 'active',capabilities: { accept_card_payments: cardPending ? 'pending' : 'active' },required_actions: [],
    payment_controls: { restricted_payment_methods: [],merchant_of_record: 'whop' },
    verification: { individual: noKyc ? null : { status: 'approved' },business: null },owner: { id: 'user_PII_NOT_PERSISTED' },
    arbitrary_private_field: 'provider-secret-must-not-leak' });
  const entitlements = { access: async user => { assert.equal(user.id,owner);return { hasAccess: allowAccess }; } };
  const shopify = { withSandboxCartAccess: async (current,work,options) => {
    nativeChecks++;assert.equal(current.id,store);assert.equal(options.quote,false);
    return work({ shop: SANDBOX_MERCHANT_SHOP,shopId: nativeWrong ? 'gid://shopify/Shop/123' : SANDBOX_MERCHANT_SHOP_ID,
      token: 'private-native-token-must-not-leak',deadline: Date.now()+30000 });
  } };
  const provider = {
    root: async () => { rootReads++;return { id: rootWrong ? 'biz_foreignRoot' : SANDBOX_MERCHANT_ROOT,status: 'active',country: 'us',parent_account: null }; },
    create: async (b,deadline) => {
      creates++;assert.ok(deadline > Date.now());assert.equal(b.state,'provisioning');assert.ok(b.create_started_at);
      assert.deepEqual(b.create_request,merchantCreateBody(b));assert.equal(b.idempotency_key,`mulch-sandbox-merchant-v1:${store}`);
      const persisted = (await pool.query('SELECT * FROM mulch_sandbox_merchant_accounts WHERE store_id=$1',[store])).rows[0];
      assert.equal(persisted.idempotency_key,b.idempotency_key);assert.deepEqual(persisted.create_request,b.create_request);
      createSnapshots.push({ request: b.create_request,key: b.idempotency_key,started: b.create_started_at });
      if (createGate) await createGate;
      if (leaseDuringCreate) await pool.query('UPDATE mulch_entitlements SET verification_expires_at=clock_timestamp()-interval \'1 second\' WHERE id=$1',[entitlement]);
      if (loseResponse) throw new Error('Provider completed but response lost: private-native-token-must-not-leak');
      return account(b);
    },
    account: async b => { accountReads++;if (accountGate) await accountGate;if (providerFailure) throw providerFailure;return account(b); },
    verifications: async b => { verificationReads++;return noKyc ? [] : [{ id: 'idpf_offline',kind: 'individual',status: 'approved',country: 'US',
      account_ids: [foreignProfile ? SANDBOX_MERCHANT_ROOT : b.account_id],owners: [],requested_information: [],
      first_name: 'private identity',session_url: 'https://secret.example/' }]; },
    link: async (b,nonce) => {
      links++;nonces.push(nonce);
      const persisted = (await pool.query('SELECT * FROM mulch_sandbox_merchant_links WHERE nonce_hash=$1',[digest(nonce)])).rows[0];
      assert.equal(persisted.store_id,store);assert.equal(persisted.owner_id,owner);assert.equal(JSON.stringify(persisted).includes(nonce),false);
      assert.equal(b.account_id,'biz_childOffline');
      return { url: linkWrong ? 'https://whop.com/verify-identity/biz_childOffline/' : 'https://sandbox.whop.com/hosted-session?opaque=PRIVATE_LINK_TOKEN',
        expiresAt: new Date(Date.now()+60000).toISOString() };
    },
  };
  let service;const saved = async () => (await pool.query('SELECT * FROM mulch_sandbox_merchant_accounts WHERE store_id=$1',[store])).rows[0];
  const renew = () => pool.query("UPDATE mulch_entitlements SET active=true,verification_expires_at=clock_timestamp()+interval '60 seconds',paid_until=clock_timestamp()+interval '1 day' WHERE id=$1",[entitlement]);
  try {
    await pool.query(`CREATE SCHEMA ${schema}`);
    for (const path of ['../migrations/000_auth.sql','../migrations/001_entitlements.sql','../../fee-service/migrations/001_fee_ledger.sql','../migrations/002_app.sql','../migrations/003_shopify.sql','../migrations/006_sandbox_merchant_onboarding.sql'])
      await pool.query(await readFile(new URL(path,import.meta.url),'utf8'));
    await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,'main@mulchcheckout.com','Offline merchant','email',now())",[owner]);
    await pool.query("INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,'Offline sandbox store',$3,'US')",[store,owner,SANDBOX_MERCHANT_SHOP]);
    await pool.query(`INSERT INTO mulch_entitlements(id,user_id,provider_membership_id,provider_member_id,provider_user_id,provider_account_id,provider_variant_id,payment_id,plan,status,active,store_id,paid_until,verified_at,verification_expires_at)
      VALUES($1,$2,'mem_merchantOffline','mber_merchantOffline','user_merchantOffline',$4,'plan_membershipOffline','pay_membershipOffline','premium','active',true,$3,now()+interval '1 day',now(),now()+interval '60 seconds')`,[entitlement,owner,store,SANDBOX_MERCHANT_ROOT]);
    const models = new Models(pool,{});const build = () => createSandboxMerchantOnboarding({ pool,env,models,shopify,entitlements,provider });service = build();
    assert.equal(service.configured,true);
    await t.test('status is onboarding-provider/Shopify read-free; refresh cannot create and payouts cannot open any portal', async () => {
      const initial = await service.status(row);assert.equal(initial.state,'unconnected');assert.equal(initial.readyForPayments,false);
      assert.equal(nativeChecks,0);assert.equal(rootReads,0);
      await assert.rejects(service.connection(row,'refresh'),{ code: 'sandbox_merchant_not_connected' });
      await assert.rejects(service.connection(row,'payouts'),{ code: 'sandbox_merchant_payouts_unavailable' });
      assert.equal(nativeChecks,0);assert.equal(creates,0);assert.equal(links,0);
      rootWrong = true;await assert.rejects(service.connection(row,'connect'),{ code: 'sandbox_merchant_evidence_invalid' });rootWrong = false;
      assert.equal(await saved(),undefined);assert.equal(creates,0);
      nativeWrong = true;await assert.rejects(service.connection(row,'connect'),{ code: 'sandbox_merchant_native_required' });nativeWrong = false;assert.equal(creates,0);
    });
    await t.test('lost response retains exact durable payload/key and restart resumes only that intent', async () => {
      let release;createGate = new Promise(resolve => { release = resolve; });
      const pending = service.connection(row,'connect');
      for (let i=0;i<100 && creates === 0;i++) await wait(5);
      assert.equal(creates,1);
      await assert.rejects(build().connection(row,'connect'),{ code: 'sandbox_merchant_busy' });
      release();createGate = null;
      await assert.rejects(pending,{ code: 'sandbox_merchant_provider_unavailable' });
      const uncertain = await saved();assert.equal(uncertain.state,'provisioning');assert.equal(uncertain.account_id,null);assert.ok(uncertain.create_started_at);
      assert.equal(uncertain.issue_code,'provider_unavailable');assert.equal(creates,1);
      assert.equal((await service.status(row)).state,'provisioning');
      const beforeOnce = [creates,rootReads,accountReads,verificationReads,links,nativeChecks];
      const skipped = await build().provisionOnce(row);assert.equal(skipped.skipped,true);assert.equal(skipped.reason,'durable_intent_exists');
      assert.deepEqual([creates,rootReads,accountReads,verificationReads,links,nativeChecks],beforeOnce,'startup cannot replay an explicit Connect intent under the same service lock');
      service = build();loseResponse = false;leaseDuringCreate = true;
      await assert.rejects(service.connection(row,'connect'),{ code: 'not_found' });leaseDuringCreate = false;
      assert.equal((await saved()).account_id,null,'expired lease cannot publish returned binding');assert.equal(creates,2);
      await renew();const result = await service.connection(row,'connect');assert.equal(result.accountCreated,true);assert.equal(result.state,'verified');
      assert.equal(result.readyForPayments,false);assert.equal(result.payoutStatus,'unavailable_in_sandbox');assert.equal(creates,3);
      assert.deepEqual(createSnapshots[0],createSnapshots[1]);assert.deepEqual(createSnapshots[1],createSnapshots[2]);
      const b = await saved();assert.equal(b.account_id,'biz_childOffline');assert.equal(b.state,'bound');
      assert.equal(JSON.stringify(b).includes('private identity'),false);assert.equal(JSON.stringify(b).includes('provider-secret'),false);
      assert.equal(JSON.stringify(b).includes('PRIVATE_LINK_TOKEN'),false);assert.equal(JSON.stringify(b).includes('private-native-token'),false);
      const publicView = await service.status(row);for (const privateValue of [owner,store,'biz_childOffline','idpf_offline','main@mulchcheckout.com']) assert.equal(JSON.stringify(publicView).includes(privateValue),false);
    });
    await t.test('refresh never creates or opens a link, status does not poll, and permanent fields are trigger-protected', async () => {
      const counts = [creates,links,nativeChecks,accountReads];await service.status(row);assert.deepEqual([creates,links,nativeChecks,accountReads],counts);
      await service.connection(row,'refresh');assert.equal(creates,counts[0]);assert.equal(links,counts[1]);assert.ok(nativeChecks > counts[2]);
      for (const [column,value] of [['owner_id',randomUUID()],['store_id',randomUUID()],['parent_account_id','biz_other'],['external_id','mulch-store:other'],
        ['email','other@example.invalid'],['country','ca'],['shop_domain','foreign.myshopify.com'],['shop_id','gid://shopify/Shop/123'],
        ['account_id','biz_replacement'],['idempotency_key','replacement'],['create_request','{}'],['create_started_at',new Date(Date.now()+1000)]]) {
        await assert.rejects(pool.query(`UPDATE mulch_sandbox_merchant_accounts SET ${column}=$2 WHERE store_id=$1`,[store,value]),{ code: '23514' },column);
      }
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_fee_stores')).rows[0].n,0);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_fee_attempts')).rows[0].n,0);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_app_attestations')).rows[0].n,0);
      assert.equal((await pool.query('SELECT version FROM mulch_schema_migrations WHERE version=6')).rows.length,1);
    });
    await t.test('strict payment-test binding can observe card acceptance before KYC but fully-verified binding requires approval and consent', async () => {
      await assert.rejects(service.verifiedBinding(row),{ code: 'sandbox_merchant_test_not_ready' });
      noKyc = true;await service.connection(row,'refresh');let view = await service.status(row);
      assert.equal(view.verificationApproved,false);assert.equal(view.cardPaymentsStatus,'active');assert.equal(view.accountCountryMatches,true);assert.equal(view.readyForPayments,false);
      assert.equal((await service.paymentTestBinding(row)).account_id,'biz_childOffline');await assert.rejects(service.verifiedBinding(row),{ code: 'sandbox_merchant_test_not_ready' });
      noKyc = false;await service.connection(row,'refresh');
      await models.consent({ id: owner },store,{ policyVersion: POLICY_VERSION,accepted: true });assert.equal((await service.verifiedBinding(row)).account_id,'biz_childOffline');
      cardPending = true;await service.connection(row,'refresh');await assert.rejects(service.paymentTestBinding(row),{ code: 'sandbox_merchant_test_not_ready' });cardPending = false;
      await service.connection(row,'refresh');nativeWrong = true;await assert.rejects(service.paymentTestBinding(row),{ code: 'sandbox_merchant_native_required' });nativeWrong = false;
    });
    await t.test('stale status masks approval/country/card evidence and explicit provider failure never leaks or falls back', async () => {
      await pool.query("UPDATE mulch_sandbox_merchant_accounts SET last_checked_at=clock_timestamp()-interval '6 minutes' WHERE store_id=$1",[store]);
      const stale = await service.status(row);assert.equal(stale.state,'stale');assert.equal(stale.verificationApproved,false);assert.equal(stale.accountCountryMatches,false);assert.equal(stale.cardPaymentsStatus,'unavailable');
      await assert.rejects(service.paymentTestBinding(row),{ code: 'sandbox_merchant_test_not_ready' });
      providerFailure = new Error('arbitrary provider email private@example.invalid token secret https://whop.com');
      await assert.rejects(service.connection(row,'refresh'),error => { assert.equal(error.code,'sandbox_merchant_provider_unavailable');assert.equal(error.message.includes('@'),false);return true; });
      assert.deepEqual((await saved()).evidence,{});providerFailure = null;await service.connection(row,'refresh');
      linkWrong = true;await assert.rejects(service.connection(row,'connect'),{ code: 'sandbox_merchant_link_invalid' });linkWrong = false;
      assert.equal(JSON.stringify(await saved()).includes('https://whop.com'),false);await service.connection(row,'refresh');
    });
    await t.test('per-store advisory serialization survives separate service instances and does not hold a transaction over provider I/O', async () => {
      let release;accountGate = new Promise(resolve => { release = resolve; });const before = accountReads;
      const pending = service.connection(row,'refresh');for (let i=0;i<100 && accountReads === before;i++) await wait(5);
      assert.equal(accountReads,before+1);await assert.rejects(build().connection(row,'connect'),{ code: 'sandbox_merchant_busy' });
      const transactionState = (await pool.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname=current_database() AND state='idle in transaction' AND query LIKE '%mulch_sandbox_merchant%'`)).rows[0].n;
      assert.equal(transactionState,0);release();accountGate = null;await pending;assert.equal(creates,3);
    });
    await t.test('callbacks consume/ack only owned stored unexpired hash and never update payment/KYC evidence', async () => {
      const fresh = await service.connection(row,'connect');assert.ok(fresh.url.includes('PRIVATE_LINK_TOKEN'));
      const nonce = nonces.at(-1);const before = await saved();const providerCounts = [creates,rootReads,accountReads,verificationReads,links,nativeChecks];
      const result = await service.callback(row,{ state: nonce,useCase: 'account_onboarding' });
      assert.deepEqual(result,{ acknowledged: true,redirectUrl: `${SANDBOX_ORIGIN}/dashboard/settings/payments` });
      assert.deepEqual(await service.callback(row,{ state: nonce }),result);
      assert.deepEqual(await saved(),before);assert.deepEqual([creates,rootReads,accountReads,verificationReads,links,nativeChecks],providerCounts);
      const link = (await pool.query('SELECT * FROM mulch_sandbox_merchant_links WHERE nonce_hash=$1',[digest(nonce)])).rows[0];assert.ok(link.returned_at);
      await assert.rejects(pool.query('UPDATE mulch_sandbox_merchant_links SET owner_id=$2 WHERE nonce_hash=$1',[digest(nonce),randomUUID()]),{ code: '23514' });
      await assert.rejects(service.callback(row,{ state: randomBytes(32).toString('base64url') }),{ code: 'sandbox_merchant_callback_invalid' });
      await assert.rejects(service.callback(row,{ state: nonce,useCase: 'payouts_portal' }),{ code: 'sandbox_merchant_callback_invalid' });
      const expired = randomBytes(32).toString('base64url');
      await pool.query("INSERT INTO mulch_sandbox_merchant_links(nonce_hash,store_id,owner_id,created_at,expires_at) VALUES($1,$2,$3,clock_timestamp()-interval '10 minutes',clock_timestamp()-interval '1 minute')",[digest(expired),store,owner]);
      await assert.rejects(service.callback(row,{ state: expired }),{ code: 'sandbox_merchant_callback_invalid' });
      assert.equal(JSON.stringify((await pool.query('SELECT * FROM mulch_sandbox_merchant_links')).rows).includes(nonce),false);
    });
    await t.test('paid owner revocation, email change and foreign store/domain cannot reassign or publish', async () => {
      const before = creates;allowAccess = false;
      await assert.rejects(service.connection(row,'connect'),{ code: 'subscription_required' });
      await assert.rejects(service.callback(row,{ state: nonces.at(-1) }),{ code: 'subscription_required' });allowAccess = true;
      await pool.query('UPDATE mulch_entitlements SET active=false WHERE id=$1',[entitlement]);
      await assert.rejects(service.status(row),{ code: 'not_found' });await renew();
      await pool.query("UPDATE mulch_users SET email='changed@example.invalid' WHERE id=$1",[owner]);
      await assert.rejects(service.connection(row,'connect'),{ code: 'sandbox_merchant_owner_restricted' });
      await pool.query("UPDATE mulch_users SET email='main@mulchcheckout.com' WHERE id=$1",[owner]);
      await assert.rejects(service.status({ ...row,id: randomUUID() }),{ code: 'not_found' });
      await assert.rejects(service.status({ ...row,shop_domain: 'other.myshopify.com' }),{ code: 'sandbox_merchant_store_restricted' });
      await pool.query('UPDATE mulch_entitlements SET active=false WHERE id=$1',[entitlement]);await assert.rejects(service.paymentTestBinding(row),{ code: 'not_found' });await renew();
      assert.equal(creates,before);assert.equal((await saved()).account_id,'biz_childOffline');
    });
    await t.test('foreign-scope detailed verification permanently blocks the existing mapping without replacement', async () => {
      foreignProfile = true;const before = creates;await assert.rejects(service.connection(row,'refresh'),{ code: 'sandbox_merchant_evidence_invalid' });
      const b = await saved();assert.equal(b.state,'blocked');assert.equal(b.account_id,'biz_childOffline');assert.deepEqual(b.evidence,{});
      foreignProfile = false;await assert.rejects(service.connection(row,'connect'),{ code: 'sandbox_merchant_binding_blocked' });assert.equal(creates,before);
      await assert.rejects(pool.query("UPDATE mulch_sandbox_merchant_accounts SET state='bound' WHERE store_id=$1",[store]),{ code: '23514' });
    });
  } finally {
    if (accountGate || createGate) throw new Error('Fixture gate must be settled before cleanup');
    try { await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); } finally { await pool.end(); }
  }
});
