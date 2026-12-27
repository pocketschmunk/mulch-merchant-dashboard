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
