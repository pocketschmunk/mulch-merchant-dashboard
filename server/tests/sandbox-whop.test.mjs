import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Readable } from 'node:stream';
import { sandboxPurchaseUrl, sandboxCustomerEnabled, checkoutMetadata, verifySandboxPayment, validateSandboxCheckout, createSandboxWhop, SANDBOX_ORIGIN } from '../src/sandbox-whop.js';

const attempt={id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',store_id:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',account_id:'biz_sandbox123',payment_id:'pay_fake123',checkout_configuration_id:'ch_fake123',variant_id:'plan_fake123'};
const money=amount=>({amount,currency:'usd',decimals:2,display_decimals:2});
const payment=()=>({id:attempt.payment_id,account_id:attempt.account_id,checkout_configuration_id:attempt.checkout_configuration_id,variant_id:attempt.variant_id,currency:'usd',status:'paid',substatus:'succeeded',billing_reason:'one_time',metadata:checkoutMetadata(attempt),paid_at:'2026-11-29T21:00:00Z',total:money('10.00'),subtotal:money('10.00'),amount_charged:money('10.00'),tax_amount:null,refunded_amount:null,line_items:[{variant_id:attempt.variant_id,quantity:1,subtotal:money('10.00')}]});
test('sandbox checkout link cannot use live or credentialed hosts',()=>{
 assert.equal(sandboxPurchaseUrl('https://sandbox.whop.com/checkout/ch_fake123/'),'https://sandbox.whop.com/checkout/ch_fake123/');
 for(const url of ['https://whop.com/checkout/ch_fake123/','https://pay.mulchcheckout.com','http://sandbox.whop.com','https://x@sandbox.whop.com','https://sandbox.whop.com/#data','https://sandbox.whop.com.evil.test']) assert.throws(()=>sandboxPurchaseUrl(url));
});
test('only exact isolated service and four disabled activation flags enable test flow',()=>{
 const env={MULCH_SANDBOX:'yes',MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED:'yes',RENDER_SERVICE_NAME:'mulch-merchant-dashboard-sandbox',RENDER_SERVICE_ID:'srv-dc5ook17lnhs73cpc5t0',APP_ORIGIN:SANDBOX_ORIGIN,PUBLIC_APP_ORIGIN:SANDBOX_ORIGIN,WHOP_ENVIRONMENT:'disabled',LIVE_PAYMENT_ACTIVATION_APPROVED:'false',TAX_INCLUSIVE_SANDBOX_VERIFIED:'false',ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE:'false',BUYER_FEES_DISABLED_VERIFIED:'false'};
 assert.equal(sandboxCustomerEnabled(env),true);
 for(const key of Object.keys(env)) assert.equal(sandboxCustomerEnabled({...env,[key]:'production'}),false,key);
});
test('current paid fake payment verifies exact metadata/currency/amount/lines, excluding taxes and buyer fees',()=>{
 assert.equal(verifySandboxPayment(payment(),attempt).amount,'10.00');
 for(const [key,value] of [['status','pending'],['account_id','biz_9mMz04b8KEJcd7'],['checkout_configuration_id','ch_other'],['variant_id','plan_other'],['metadata',{}],['tax_amount',money('0.01')],['amount_charged',money('10.01')],['refunded_amount',money('0.01')],['line_items',[]],['billing_reason','subscription_cycle'],['substatus','partially_refunded']]) assert.throws(()=>verifySandboxPayment({...payment(),[key]:value},attempt),{code:'sandbox_payment_unverified'},key);
});
test('server-priced checkout cannot be replaced by a subscription plan or unbound metadata',()=>{
 const value={id:'ch_fake123',account_id:attempt.account_id,mode:'payment',metadata:checkoutMetadata(attempt),variant:{id:attempt.variant_id,billing_type:'one_time',currency:'usd',initial_price:10},purchase_url:'https://sandbox.whop.com/checkout/ch_fake123/'};
 assert.equal(validateSandboxCheckout(value,attempt).variantId,attempt.variant_id);
 assert.throws(()=>validateSandboxCheckout({...value,variant:{...value.variant,billing_type:'renewal'}},attempt));
 assert.throws(()=>validateSandboxCheckout({...value,metadata:{}},attempt));
});
test('Whop adapter pins sandbox base/version and stable idempotency; no payment charge endpoint exists',async()=>{
 const calls=[];
 const whop=createSandboxWhop({configured:true,apiKey:'not-a-real-key',accountId:attempt.account_id},async(url,options)=>{
  calls.push({url,options});
  return new Response(JSON.stringify({id:'ch_fake123',account_id:attempt.account_id,mode:'payment',metadata:checkoutMetadata(attempt),variant:{id:attempt.variant_id,billing_type:'one_time',currency:'usd',initial_price:10},purchase_url:'https://sandbox.whop.com/checkout/ch_fake123/'}),{status:200});
 });
 await whop.create(attempt);await whop.create(attempt);
 assert.equal(calls[0].url,'https://sandbox-api.whop.com/api/v1/checkout_configurations');
 assert.equal(calls[0].options.headers['Api-Version-Date'],'2026-11-25');
 assert.equal(calls[0].options.headers['Idempotency-Key'],calls[1].options.headers['Idempotency-Key']);
 const body=JSON.parse(calls[0].options.body);
 assert.equal(body.variant.initial_price,10);assert.equal(body.variant.billing_type,'one_time');
 assert.equal(body.variant.title,'Mulch sandbox purchase');assert.ok(body.variant.title.length<=30);
 assert.equal(calls[0].options.headers['Idempotency-Key'],`mulch-sandbox-checkout:${attempt.id}:title-v2`);
 assert.deepEqual(body.payment_method_configuration,{enabled:['card'],disabled:['shop_pay'],include_platform_defaults:false});
});

test('provider400 exposes bounded safe reason without blaming permissions or leaking credentials',async()=>{
 const apiKey='sandbox-sensitive-key-never-display';const webhookSecret='ws_sensitive-signature-never-display';const calls=[];
 const whop=createSandboxWhop({configured:true,apiKey,webhookSecret},async(url,options)=>{
  calls.push({url,options});
  return new Response(JSON.stringify({error:{type:'bad_request',message:`Invalid variant: ${apiKey} ${webhookSecret} owner@example.test https://private.example.test/path\n${'x'.repeat(300)}`}}),{status:400});
 });
 for(let i=0;i<2;i++) await assert.rejects(whop.create(attempt),error=>{
  assert.equal(error.code,'sandbox_provider_rejected');assert.match(error.message,/HTTP 400.*Invalid variant/);
  for(const secret of [apiKey,webhookSecret,'owner@example.test','private.example.test']) assert.equal(error.message.includes(secret),false);
  assert.equal(error.message.includes('Check sandbox authentication'),false);assert.ok(error.message.length<400);
  return true;
 });
 assert.equal(calls.length,2,'Each explicit call sends once, without automatic retries');
 assert.equal(calls[0].options.headers['Idempotency-Key'],calls[1].options.headers['Idempotency-Key']);
 assert.equal(calls[0].options.body,calls[1].options.body);
});

test('permission hints are limited to native401/403 and arbitrary error bodies are not displayed',async()=>{
 for(const status of [401,403,429,500]){
  const whop=createSandboxWhop({configured:true,apiKey:'fixture-only-key'},async()=>new Response('not JSON <secret>',{status}));
  await assert.rejects(whop.create(attempt),error=>{
   assert.match(error.message,new RegExp(`HTTP ${status}`));assert.equal(error.message.includes('Check sandbox authentication/permissions'),[401,403].includes(status));
   assert.equal(error.message.includes('not JSON'),false);return true;
  });
 }
});

test('legacy title refusal is classified exactly, and corrected payload has a distinct stable key',async()=>{
 const calls=[];const reason='Failed to create dynamic plan: Validation failed: Title is too long (maximum is 30 characters)';
 const whop=createSandboxWhop({configured:true,apiKey:'fixture-only-key'},async(url,options)=>{
  calls.push(options);return new Response(JSON.stringify({error:{type:'bad_request',message:reason}}),{status:400});
 });
 await assert.rejects(whop.create(attempt,1),{code:'sandbox_checkout_title_rejected'});
 await assert.rejects(whop.create(attempt,2),{code:'sandbox_checkout_title_rejected'});
 await assert.rejects(whop.create(attempt,2),{code:'sandbox_checkout_title_rejected'});
 assert.equal(JSON.parse(calls[0].body).variant.title,'Mulch customer checkout sandbox test');
 assert.equal(calls[0].headers['Idempotency-Key'],`mulch-sandbox-checkout:${attempt.id}`);
 assert.equal(JSON.parse(calls[1].body).variant.title,'Mulch sandbox purchase');
 assert.notEqual(calls[0].headers['Idempotency-Key'],calls[1].headers['Idempotency-Key']);
 assert.equal(calls[1].headers['Idempotency-Key'],calls[2].headers['Idempotency-Key']);assert.equal(calls[1].body,calls[2].body);
 const denied=createSandboxWhop({configured:true,apiKey:'fixture-only-key'},async()=>new Response(JSON.stringify({error:{message:reason}}),{status:403}));
 await assert.rejects(denied.create(attempt,1),{code:'sandbox_provider_rejected'});
});
