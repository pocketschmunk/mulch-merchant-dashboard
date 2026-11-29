import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHmac } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { createSandboxCustomerCheckout, verifyCustomerWebhook } from '../src/sandbox-customer-checkout.js';
import { Models } from '../src/models.js';
import { checkoutMetadata, SANDBOX_ORIGIN, SANDBOX_WHOP_VERSION, sandboxWhopConfiguration } from '../src/sandbox-whop.js';

const enabled=process.env.TEST_ALLOW_ISOLATED_DATABASE==='yes'&&Boolean(process.env.TEST_DATABASE_URL);
const fixture={MULCH_SANDBOX:'yes',MULCH_SANDBOX_CUSTOMER_CHECKOUT_ENABLED:'yes',RENDER_SERVICE_NAME:'mulch-merchant-dashboard-sandbox',RENDER_SERVICE_ID:'srv-dc5ook17lnhs73cpc5t0',APP_ORIGIN:SANDBOX_ORIGIN,PUBLIC_APP_ORIGIN:SANDBOX_ORIGIN,WHOP_ENVIRONMENT:'disabled',LIVE_PAYMENT_ACTIVATION_APPROVED:'false',TAX_INCLUSIVE_SANDBOX_VERIFIED:'false',ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE:'false',BUYER_FEES_DISABLED_VERIFIED:'false',MULCH_BILLING_ENVIRONMENT:'sandbox',MULCH_BILLING_ACCOUNT_ID:'biz_sandboxFixture',MULCH_SANDBOX_CUSTOMER_ACCOUNT_ID:'biz_sandboxFixture',MULCH_SANDBOX_CUSTOMER_API_KEY:'fake-offline-api-key-0000',MULCH_SANDBOX_CUSTOMER_WEBHOOK_SECRET:'ws_fakeOfflineSigningSecret0000'};
function delivery(attempt,paymentId='pay_fixture1',eventId=randomUUID(),change={},envelope={}) {
 const body={api_version:'v1',api_version_date:SANDBOX_WHOP_VERSION,account_id:fixture.MULCH_BILLING_ACCOUNT_ID,type:'payment.succeeded',data:{id:paymentId,account_id:fixture.MULCH_BILLING_ACCOUNT_ID,checkout_configuration_id:attempt.checkout_configuration_id,metadata:checkoutMetadata(attempt),...change},...envelope};
 const raw=Buffer.from(JSON.stringify(body));const timestamp=String(Math.floor(Date.now()/1000));const req=Readable.from([raw]);
 req.headers={'content-type':'application/json','webhook-id':eventId,'webhook-timestamp':timestamp,'webhook-signature':'v1,'+createHmac('sha256',fixture.MULCH_SANDBOX_CUSTOMER_WEBHOOK_SECRET).update(`${eventId}.${timestamp}.`).update(raw).digest('base64')};req.rawHeaders=Object.entries(req.headers).flat();return req;
}
test('sandbox webhook verifies raw signature/time/account and ignores existing billing events',async()=>{
 const config=sandboxWhopConfiguration(fixture);const a={id:randomUUID(),store_id:randomUUID(),checkout_configuration_id:'ch_fixture'};
 assert.equal((await verifyCustomerWebhook(delivery(a),config)).checkoutId,a.id);
 const bad=delivery(a);bad.headers['webhook-signature']='v1,'+Buffer.alloc(32).toString('base64');await assert.rejects(verifyCustomerWebhook(bad,config),{code:'sandbox_webhook_invalid'});
 const old=delivery(a);old.headers['webhook-timestamp']='1000000000';await assert.rejects(verifyCustomerWebhook(old,config),{code:'sandbox_webhook_invalid'});
 const duplicate=delivery(a);duplicate.rawHeaders.push('webhook-id','other');await assert.rejects(verifyCustomerWebhook(duplicate,config),{code:'sandbox_webhook_invalid'});
 assert.deepEqual(await verifyCustomerWebhook(delivery(a,'pay_fixture',randomUUID(),{metadata:{mulch_flow:'billing-subscription'}}),config),{ignored:true});
 await assert.rejects(verifyCustomerWebhook(delivery(a,'pay_fixture',randomUUID(),{},{api_version_date:undefined}),config),{code:'sandbox_webhook_invalid'});
 await assert.rejects(verifyCustomerWebhook(delivery(a,'pay_fixture',randomUUID(),{},{api_version_date:'2000-01-01'}),config),{code:'sandbox_webhook_invalid'});
});
test('isolated durable checkout/payment/order orchestration', {skip:!enabled}, async t=>{
 const url=new URL(process.env.TEST_DATABASE_URL);assert.equal(url.hostname,'127.0.0.1');
 const {Pool}=await import('pg');const pool=new Pool({connectionString:url.href,max:8});
 const owner=randomUUID(),store=randomUUID(),entitlement=randomUUID();let createCalls=0,writeCalls=0,reconcileCalls=0,failCheckout=false,failPayment=false,uncertain=false,reconciled=null;
 try {
  for(const relative of ['../migrations/000_auth.sql','../migrations/001_entitlements.sql','../../fee-service/migrations/001_fee_ledger.sql','../migrations/002_app.sql','../migrations/003_shopify.sql','../migrations/004_sandbox_customer_checkout.sql'])await pool.query(await readFile(new URL(relative,import.meta.url),'utf8'));
  await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,'main@mulchcheckout.com','Offline fixture','email',now())",[owner]);
  await pool.query("INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,'Offline checkout fixture','mulch-integration-test.myshopify.com','US')",[store,owner]);
  await pool.query("INSERT INTO mulch_entitlements(id,user_id,provider_membership_id,provider_member_id,provider_user_id,provider_account_id,provider_variant_id,payment_id,plan,status,active,store_id,paid_until,verified_at,verification_expires_at) VALUES($1,$2,'mem_offline','mbr_offline','usr_offline','biz_sandboxFixture','plan_subscription','pay_subscription','premium','active',true,$3,now()+interval '30 days',now(),now()+interval '1 hour')",[entitlement,owner,store]);
  const row={id:store,owner_id:owner,shop_domain:'mulch-integration-test.myshopify.com'};
  const models=new Models(pool,{});
  const service=createSandboxCustomerCheckout({pool,env:fixture,models,entitlements:{refresh:async()=>({hasAccess:false})},shopify:{status:async()=>({connected:true,shopId:'gid://shopify/Shop/84411351291',scopes:['read_products','read_orders','write_orders']}),withSandboxOrderAccess:async(r,work)=>{assert.equal(r.id,store);return work({shop:r.shop_domain,shopId:'gid://shopify/Shop/84411351291',token:'offline-fake-token',deadline:Date.now()+20000});}},whop:{create:async a=>{createCalls++;if(failCheckout)throw new Error('private-provider-error');return {id:`ch_${a.id.replaceAll('-','')}`,variantId:'plan_customerFixture',purchaseUrl:`https://sandbox.whop.com/checkout/ch_${a.id.replaceAll('-','')}/`};},payment:async a=>{if(failPayment)throw new Error('private-payment-error');return {id:a.payment_id,amount:'10.00',currencyCode:'USD'};}},orders:{create:async a=>{writeCalls++;if(uncertain)throw new Error('private-uncertain-error');return {id:`gid://shopify/Order/${writeCalls}`,name:`#fixture${writeCalls}`,test:true,total:'10.00',currencyCode:'USD'};},reconcile:async a=>{reconcileCalls++;return reconciled;}}});
  let first;
  await t.test('server-priced attempt and same request retry create one durable checkout',async()=>{
   const requestId=randomUUID();first=await service.create(row,requestId);assert.equal(first.state,'checkout_ready');assert.equal(createCalls,1);assert.deepEqual(await service.create(row,requestId),first);assert.equal(createCalls,1);
   assert.equal((await pool.query('SELECT count(*)::int AS count FROM mulch_sandbox_customer_checkouts')).rows[0].count,1);
  });
  await t.test('provider create failure preserves attempt id for Whop native idempotency retry',async()=>{
   const requestId=randomUUID();failCheckout=true;await assert.rejects(service.create(row,requestId));const a=(await pool.query('SELECT * FROM mulch_sandbox_customer_checkouts WHERE request_id=$1',[requestId])).rows[0];assert.equal(a.state,'creating');failCheckout=false;const next=await service.create(row,requestId);assert.equal(next.id,a.id);
  });
  await t.test('a client process request with no signed payment cannot create an order',async()=>{
   assert.equal((await service.process(row,first.id)).state,'checkout_ready');assert.equal(writeCalls,0);
  });
  await t.test('signed receipt is durable, idempotent and rejects conflicting second payment',async()=>{
   const a=(await pool.query('SELECT * FROM mulch_sandbox_customer_checkouts WHERE id=$1',[first.id])).rows[0];const eventId=randomUUID();
   assert.equal((await service.receive(delivery(a,'pay_first',eventId))).duplicate,false);
   assert.equal((await service.receive(delivery(a,'pay_first',eventId))).duplicate,true);
   assert.equal((await pool.query('SELECT count(*)::int AS count FROM mulch_sandbox_customer_webhooks WHERE checkout_id=$1',[a.id])).rows[0].count,1);
   await assert.rejects(service.receive(delivery(a,'pay_second')), {code:'sandbox_payment_conflict'});
   assert.equal(writeCalls,0);
  });
  await t.test('invalid current provider payment blocks order creation without leaking payloads',async()=>{
   failPayment=true;const blocked=await service.process(row,first.id);assert.equal(blocked.state,'blocked');assert.equal(writeCalls,0);assert.equal(JSON.stringify(blocked).includes('private-payment-error'),false);failPayment=false;
  });
  await t.test('verified signed sandbox purchase creates one test order; duplicate processing does not repeat mutation',async()=>{
   const completed=await service.process(row,first.id);assert.equal(completed.state,'order_created');assert.equal(completed.order.test,true);assert.equal(writeCalls,1);assert.equal((await service.process(row,first.id)).order.id,completed.order.id);assert.equal(writeCalls,1);
   const feeCount=(await pool.query('SELECT count(*)::int AS count FROM mulch_fee_attempts')).rows[0].count;assert.equal(feeCount,0);
  });
  await t.test('ambiguous Shopify response is reconciled but never blindly creates a second order',async()=>{
   const next=await service.create(row,randomUUID());const a=(await pool.query('SELECT * FROM mulch_sandbox_customer_checkouts WHERE id=$1',[next.id])).rows[0];await service.receive(delivery(a,'pay_uncertain'));uncertain=true;
   const unknown=await service.process(row,next.id);assert.equal(unknown.state,'order_uncertain');const calls=writeCalls;
   assert.equal((await service.process(row,next.id)).state,'order_uncertain');assert.equal(writeCalls,calls);assert.equal(reconcileCalls,1);
   reconciled={id:'gid://shopify/Order/999',name:'#fixture999',test:true,total:'10.00',currencyCode:'USD'};
   assert.equal((await service.process(row,next.id)).state,'order_created');assert.equal(writeCalls,calls);uncertain=false;
  });
  await t.test('expired paid binding blocks both status and mutations',async()=>{
   await pool.query('UPDATE mulch_entitlements SET active=false WHERE id=$1',[entitlement]);await assert.rejects(service.status(row),{code:'not_found'});await assert.rejects(service.create(row,randomUUID()),{code:'not_found'});
  });
 }finally{await pool.end();}
});
