import test from 'node:test';
import assert from 'node:assert/strict';
import { createEnrollmentApi } from '../src/lib/customer-subscription-enrollment';
import { publishedSubscriptionOffers } from '../src/lib/customer-subscription-offers';
import { newSubscriptionDraft, previewSubscription, validateSubscriptionDraft } from '../src/lib/subscriberSetup';
const checkoutId='f6fffe8a-c003-43da-a14b-970bcae57664',offerId='00000000-0000-4000-8000-000000000101';
const token='synthetic-trial-capability-only',termsHash='8'.repeat(64),origin='https://subscriptions.example.test';
const signal=new AbortController().signal;
const terms={storeId:checkoutId,title:'Synthetic trial',cadence:'monthly',grossMinor:'9450',taxMinor:'700',shippingMinor:'0',trialDays:7,discountPercent:12.5,quantity:1,trialChargeMinor:'0',trialCreatesOrder:false,firstPayment:'saved-card-after-trial'};
const api=(value:unknown)=>createEnrollmentApi({checkoutId,offerId},token,(async()=>new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}})) as typeof fetch);
test('validated trial terms describe the first real charge, never a zero-money purchase',async()=>{
 const value=await api({terms,termsHash}).terms(signal);assert.equal(value.trialDays,7);assert.equal(value.grossMinor,'9450');assert.equal(value.discountPercent,12.5);
 for(const change of [{trialDays:91},{trialDays:'7'},{trialDays:0.5},{trialChargeMinor:'1'},{trialCreatesOrder:true},{firstPayment:'buyer-confirmed-one-time'},{discountPercent:1.001},{quantity:21}])await assert.rejects(api({terms:{...terms,...change},termsHash}).terms(signal));
});
test('trial projection validates dates and strips saved-card/provider/PII records',async()=>{
 const trialEndsAt='2026-12-27T00:00:00.000Z';const value=await api({id:offerId,state:'trialing',nextRenewalAt:trialEndsAt,trialEndsAt,payment_method_id:'payt_Private',provider:{secret:'private'},address:'private'}).subscription(offerId,signal);
 assert.deepEqual(value,{id:offerId,state:'trialing',nextRenewalAt:trialEndsAt,trialEndsAt});await assert.rejects(api({id:offerId,state:'trialing',trialEndsAt:'not-a-date'}).subscription(offerId,signal));
});
test('offer discovery accepts only bounded server trial and discount metadata',()=>{
 const url=`${origin}/customer-subscriptions/checkouts/${checkoutId}/offers/${offerId}`,offer={offerId,title:'Synthetic offer',cadence:'monthly',grossMinor:'9450',trialDays:7,discountPercent:12.5,url};
 const result=publishedSubscriptionOffers({available:true,offers:[offer]},checkoutId,origin);assert.equal(result[0].trialDays,7);assert.equal(result[0].discountPercent,12.5);
 for(const change of [{trialDays:91},{trialDays:'7'},{discountPercent:0.001},{discountPercent:101}])assert.deepEqual(publishedSubscriptionOffers({available:true,offers:[{...offer,...change}]},checkoutId,origin),[]);
});
test('merchant preview and draft accept whole-day trials while preserving the actual post-trial price',()=>{
 const products=[{id:'gid://shopify/Product/1',title:'Synthetic product',status:'ACTIVE'}];
 const draft={...newSubscriptionDraft(),title:'Synthetic offer',name:'Synthetic trial',productId:products[0].id,price:'2.01',discountPercent:'50',trialDays:7};
 const valid=validateSubscriptionDraft(draft,products);assert.equal(valid.error,null);assert.equal(valid.preview?.firstChargeMinor,'100');assert.equal(valid.preview?.trialDays,7);assert.equal(valid.preview?.canEnroll,false);
 for(const trialDays of [null,-1,91,0.5])assert.notEqual(validateSubscriptionDraft({...draft,trialDays},products).error,null);
 assert.equal(previewSubscription({...valid.config!,trialDays:90}).trialDays,90);
});
