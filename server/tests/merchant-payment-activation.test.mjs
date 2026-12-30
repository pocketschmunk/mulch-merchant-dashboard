import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createMerchantPaymentActivation } from '../src/merchant-payment-activation.js';
import { OWNER_ADMIN_USER_ID,OWNER_ADMIN_EMAIL } from '../src/owner-admin.js';
const admin={id:OWNER_ADMIN_USER_ID,email:OWNER_ADMIN_EMAIL};
function fixture(env={}) {
  const row={id:randomUUID(),owner_id:randomUUID(),shop_domain:'activation-fixture.myshopify.com'};
  const approved={id:randomUUID(),account_id:'biz_FixtureActivation',product_id:'prod_FixtureActivation',
    shipping_resource_id:randomUUID(),shipping_version:1,expires_at:new Date(Date.now()+7200000)};
  const state={verified:true,asserts:0,grants:[],revocations:[],proof:false,configured:false,current:true};
  const pool={async query(sql) {
    if(sql.startsWith('SELECT id FROM mulch_users'))return {rows:state.verified?[{id:admin.id}]:[]};
    if(sql.startsWith('SELECT a.id'))return {rows:state.proof?[{id:randomUUID()}]:[]};
    throw Error('Unexpected synthetic fixture SQL');
  }};
  const policy={async status(){return {schemaReady:true,current:state.current,mode:'verification',scopes:['one_time'],
    maxGrossMinor:'300',reservedGrossMinor:'0',reservedPayments:0,maxPayments:1,expiresAt:approved.expires_at.toISOString(),reason:null};},
    async assertAllowed(){state.asserts++;},async approve(input){state.grants.push(input);return this.status();},
    async revoke(input){state.revocations.push(input);return this.status();}};
  const checkout={get configured(){return state.configured;}};
  const authority={async withStore(id,work){assert.equal(id,row.id);return work({row,binding:{shopId:'gid://shopify/Shop/42',
    shopDomain:row.shop_domain,parentAccountId:'biz_9mMz04b8KEJcd7',accountId:approved.account_id},async assertCurrent(){state.asserts++;}});}};
  const review={async current(){return approved;}};
  const controller=createMerchantPaymentActivation({pool,models:{fees:{paymentAuthorization:policy}},authority,review,env,checkout});
  const input={storeId:row.id,reviewId:approved.id,mode:'verification',operations:['one_time'],maxGrossMinor:'300',maxPayments:1,
    expiresAt:new Date(Date.now()+3600000).toISOString(),approvalReference:'explicit-owner-fixture-approval',confirmed:true};
  return {row,approved,state,controller,input};
}
test('ordinary or same-email recreated users cannot authorize financial activation',async()=>{
  const f=fixture();for(const user of [{id:randomUUID(),email:admin.email},{id:admin.id,email:'ordinary@example.test'}])
    await assert.rejects(()=>f.controller.approve(user,f.input),e=>e.code==='owner_admin_required');
  assert.equal(f.state.grants.length,0);
});
test('durable verified administrator and explicit bounded approval are required',async()=>{
  const f=fixture();f.state.verified=false;
  await assert.rejects(()=>f.controller.approve(admin,f.input),e=>e.code==='owner_admin_required');f.state.verified=true;
  for(const patch of [{confirmed:false},{maxPayments:0},{maxGrossMinor:'0'},{operations:['retention']},{operations:['unknown']},{operations:['one_time','one_time']}])
    await assert.rejects(()=>f.controller.approve(admin,{...f.input,...patch}));
  assert.equal(f.state.grants.length,0);
});
test('bounded verification approval pins genuine current binding and does not activate transport',async()=>{
  const f=fixture(),result=await f.controller.approve(admin,f.input);
  assert.equal(result.financialOperationPerformed,false);assert.equal(result.transportActivated,false);
  assert.equal(f.state.grants.length,1);assert.equal(f.state.grants[0].approvedBy,admin.id);
  assert.equal(f.state.grants[0].ownerId,f.row.owner_id);assert.equal(f.state.grants[0].maxGrossMinor,'300');
  assert.equal(f.state.grants[0].shippingVersion,1);assert.equal(f.state.grants[0].accountId,f.approved.account_id);
});
test('review mismatch and insufficient review expiry cannot grant financial scope',async()=>{
  const f=fixture();await assert.rejects(()=>f.controller.approve(admin,{...f.input,reviewId:randomUUID()}),e=>e.code==='payment_review_required');
  f.approved.expires_at=new Date(Date.now()+10000);
  await assert.rejects(()=>f.controller.approve(admin,f.input),e=>e.code==='payment_review_required');assert.equal(f.state.grants.length,0);
});
test('live grant requires both native assertions and a verified payment plus recorded order',async()=>{
  const f=fixture();await assert.rejects(()=>f.controller.approve(admin,{...f.input,mode:'live'}),e=>e.code==='native_financial_proof_required');
  const g=fixture(Object.fromEntries(['LIVE_PAYMENT_ACTIVATION_APPROVED','TAX_INCLUSIVE_SANDBOX_VERIFIED','ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE','BUYER_FEES_DISABLED_VERIFIED'].map(k=>[k,'true'])));
  await assert.rejects(()=>g.controller.approve(admin,{...g.input,mode:'live'}),e=>e.code==='native_financial_proof_required');
  g.state.proof=true;await g.controller.approve(admin,{...g.input,mode:'live'});assert.equal(g.state.grants.length,1);
});
test('armed grant cannot make disabled runtime look live',async()=>{
  const f=fixture();let status=await f.controller.status(f.row);assert.equal(status.enabled,false);assert.equal(status.reason,'payment_transport_disabled');
  assert.equal(status.nativeFinancialVerificationComplete,false);f.state.configured=true;
  status=await f.controller.status(f.row);assert.equal(status.enabled,true);f.state.current=false;
  status=await f.controller.status(f.row);assert.equal(status.enabled,false);
});
test('only verified administrator can revoke, and revocation never requests provider money',async()=>{
  const f=fixture(),input={storeId:f.row.id,grantId:randomUUID()};
  await assert.rejects(()=>f.controller.revoke({id:randomUUID(),email:admin.email},input),e=>e.code==='owner_admin_required');
  assert.equal((await f.controller.revoke(admin,input)).financialOperationPerformed,false);assert.equal(f.state.revocations.length,1);
  assert.deepEqual(f.state.revocations[0],{...input,approvedBy:admin.id});
});
test('only verified administrator can release a stale uncharged unknown attempt lock',async()=>{
  const attemptId = randomUUID(), storeId = randomUUID();
  const store = { id: storeId, pending_attempt_id: attemptId };
  const attempt = { id: attemptId, store_id: storeId, status: 'unknown', payment_id: null, counted_at: null, first_submit_at: new Date(Date.now() - 10 * 60_000).toISOString(), created_at: new Date(Date.now() - 10 * 60_000).toISOString() };
  const pool = {
    async query(sql, params) {
      if (sql.includes('FROM mulch_users')) return { rows: params[0] === admin.id && params[1] === admin.email ? [{ id: admin.id }] : [] };
      return { rows: [] };
    },
    async connect() {
      return {
        async query(sql, params) {
          if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
          if (sql.includes('FROM mulch_fee_stores')) return { rows: params[0] === store.id ? [{ ...store }] : [] };
          if (sql.includes('FROM mulch_fee_attempts')) return { rows: params[0] === attempt.id ? [{ ...attempt }] : [] };
          if (sql.startsWith("UPDATE mulch_fee_attempts SET status='failed'")) { attempt.status = 'failed'; return { rows: [] }; }
          if (sql.startsWith('UPDATE mulch_fee_stores SET pending_attempt_id=NULL')) { store.pending_attempt_id = null; return { rows: [] }; }
          return { rows: [] };
        },
        release() {},
      };
    },
  };
  const controller = createMerchantPaymentActivation({ pool, models: { fees: { paymentAuthorization: {} } }, authority: {}, review: {}, env: {}, checkout: { configured: false } });
  const input = { storeId, attemptId, reason: 'Verified zero charge in Whop', confirmed: true };
  await assert.rejects(() => controller.releaseUnknownAttempt({ id: randomUUID(), email: admin.email }, input), e => e.code === 'owner_admin_required');
  attempt.payment_id = 'pay_Existing';
  await assert.rejects(() => controller.releaseUnknownAttempt(admin, input), e => e.code === 'unsafe_release');
  attempt.payment_id = null;
  const released = await controller.releaseUnknownAttempt(admin, input);
  assert.equal(released.released, true);
  assert.equal(released.financialOperationPerformed, false);
  assert.equal(attempt.status, 'failed');
  assert.equal(store.pending_attempt_id, null);
});
