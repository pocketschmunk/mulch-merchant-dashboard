import test from 'node:test';
import assert from 'node:assert/strict';
import { WhopProvider } from '../src/whop.js';
import { nativeProductionApproved,productionPaymentApproved,createScopedPaymentAuthorization } from '../src/payment-transport.js';
const base={WHOP_ENVIRONMENT:'production',WHOP_API_KEY:'SYNTHETIC_FIXTURE_KEY',WHOP_PLATFORM_ACCOUNT_ID:'biz_Fixture',LIVE_PAYMENT_ACTIVATION_APPROVED:'true'};
test('native production assertions remain separate from explicit scoped verification',()=>{
  assert.equal(productionPaymentApproved(base),false);
  const controlled={...base,MULCH_SCOPED_PAYMENT_VERIFICATION_ENABLED:'yes'};
  assert.equal(productionPaymentApproved(controlled),true);assert.equal(nativeProductionApproved(controlled),false);
  assert.equal(controlled.TAX_INCLUSIVE_SANDBOX_VERIFIED,undefined);
  assert.equal(productionPaymentApproved({...controlled,LIVE_PAYMENT_ACTIVATION_APPROVED:'false'}),false);
});
test('controlled verification cannot create merchant accounts or payout links',async()=>{
  let calls=0;const provider=new WhopProvider({...base,MULCH_SCOPED_PAYMENT_VERIFICATION_ENABLED:'yes'},()=>{calls++;assert.fail('No provider call permitted');});
  for(const path of ['/accounts','/account_links'])await assert.rejects(()=>provider.request('POST',path,{}),e=>e.code==='verification_operation_forbidden');
  assert.equal(calls,0);
});
test('disabled payment authorization performs no schema, grant or provider operation',async()=>{
  let calls=0;const policy=createScopedPaymentAuthorization({pool:{async query(){calls++;throw Error('Forbidden SQL');}},env:{...base,WHOP_ENVIRONMENT:'disabled'}});
  await assert.rejects(()=>policy.assertAllowed({storeId:'synthetic-store',operation:'one_time'}),e=>e.code==='merchant_payments_disabled');
  await assert.rejects(()=>policy.withPayment({storeId:'synthetic-store'},()=>assert.fail('No charge callback')),e=>e.code==='merchant_payments_disabled');
  assert.equal(calls,0);
});
test('actual scoped factory forwards historical proof on its supplied read-only client, never current authorization',async()=>{
  const input={storeId:'11111111-1111-4111-8111-111111111111',attemptId:'22222222-2222-4222-8222-222222222222',
    grossMinor:'200',operation:'one_time',ownerId:'33333333-3333-4333-8333-333333333333',
    shopId:'gid://shopify/Shop/123',shopDomain:'original-fixture.myshopify.com',parentAccountId:'biz_ParentFixture',
    accountId:'biz_ChildFixture',productId:'prod_OriginalFixture',reviewId:'44444444-4444-4444-8444-444444444444',
    shippingResourceId:'55555555-5555-4555-8555-555555555555',shippingVersion:6};
  const original={id:'66666666-6666-4666-8666-666666666666',store_id:input.storeId,owner_id:input.ownerId,
    shop_id:input.shopId,shop_domain:input.shopDomain,parent_account_id:input.parentAccountId,account_id:input.accountId,
    product_id:input.productId,review_id:input.reviewId,shipping_resource_id:input.shippingResourceId,
    shipping_version:6,mode:'verification',scopes:['one_time'],expires_at:new Date(0),revoked_at:new Date(1),
    reservation_store_id:input.storeId,reservation_gross_minor:'200',reservation_operation:'one_time'};
  for(const WHOP_ENVIRONMENT of ['production','disabled']){
    const queries=[];
    const pool={query(){assert.fail('Use the caller supplied original-proof connection');},connect(){assert.fail('No new transaction');}};
    const client={async query(sql,params){
      queries.push(sql);assert.equal(/\b(?:INSERT|UPDATE|DELETE)\b/.test(sql),false);
      if(sql.startsWith('WITH shapes'))return{rows:[{ready:true}]};
      assert.ok(sql.includes('FROM mulch_merchant_payment_reservations'));assert.deepEqual(params,[input.attemptId,input.storeId]);
      return{rows:[original]};
    }};
    const policy=createScopedPaymentAuthorization({pool,env:{...base,WHOP_ENVIRONMENT}});
    assert.equal(typeof policy.assertReserved,'function');
    const proof=await policy.assertReserved(input,client);
    assert.equal(proof.grantId,original.id);assert.equal(proof.attemptId,input.attemptId);assert.equal(proof.grossMinor,'200');
    assert.equal(queries.length,2);
    await assert.rejects(()=>policy.assertAllowed({storeId:input.storeId,operation:'one_time'}),e=>e.code==='merchant_payments_disabled');
    await assert.rejects(()=>policy.withPayment(input,()=>assert.fail('Never charge')),e=>e.code==='merchant_payments_disabled');
    assert.equal(queries.length,2);
  }
});
