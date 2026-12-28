import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Vault } from '../../fee-service/src/vault.js';
import { createCustomerUpsellsProvider, createCustomerUpsellPaymentAdapter, customerOfferDiscount } from '../src/customer-upsells-provider.js';
import { CUSTOMER_SUBSCRIPTION_SCOPES } from '../src/customer-subscriptions-provider.js';

const KEY='7'.repeat(64), future=()=>new Date(Date.now()+600000).toISOString();
test('upsell discounts use shared aggregate half-up money rounding, never per-unit or floating-point',()=>{
  assert.deepEqual(customerOfferDiscount('101',3,50),{originalGoodsMinor:'303',discountMinor:'152',goodsMinor:'151'});
  assert.deepEqual(customerOfferDiscount('500',1,10),{originalGoodsMinor:'500',discountMinor:'50',goodsMinor:'450'});
  assert.throws(()=>customerOfferDiscount('500',1,91)); assert.throws(()=>customerOfferDiscount('001',1,10));
});
function savedFixture() {
  const row={id:randomUUID(),store_id:randomUUID(),owner_id:randomUUID(),account_id:'biz_SyntheticSavedChild',shop_id:'gid://shopify/Shop/91'};
  const subject='user_SyntheticSavedBuyer', sessionId=randomUUID();
  const req={method:'POST',headers:{'x-mulch-customer-csrf':'C'.repeat(43)}};
  const setup={id:randomUUID(),session_id:sessionId,checkout_id:row.id,store_id:row.store_id,owner_id:row.owner_id,account_id:row.account_id,subject,
    native_id:'sint_SyntheticSaved',member_id:'mber_SyntheticSaved',payment_method_id:'payt_SyntheticSaved',allow_off_session:true,state:'succeeded',
    accepted_at:new Date(Date.now()-1000).toISOString(),terms_hash:'3'.repeat(64),request_hash:'4'.repeat(64),session_subject:subject,
    session_store_id:row.store_id,session_account_id:row.account_id,
    session_ciphertext:new Vault(KEY).seal({scopes:['openid','member:payment_methods:use']},`mulch-customer-session:${sessionId}`)};
  const controls={rows:[setup],schema:true,genuine:true,permission:true,method:true,member:true},calls={authenticate:0,setup:0,member:0,pay:0,queries:[]};
  const pool={async connect(){throw new Error('no SQL mutation permitted in saved fixture');},async query(sql,args){calls.queries.push(sql);
    if(sql.includes('to_regclass'))return {rows:[{intents:controls.schema,discounts:controls.schema,installed:controls.schema}]};
    if(sql.includes('FROM mulch_customer_setup_intents')) {assert.deepEqual(args,[row.id,row.store_id,row.owner_id,row.account_id,subject]);return {rows:controls.rows};}
    throw new Error(`unreviewed query ${sql}`);
  }};
  const customers={async authenticate(request,scope){calls.authenticate++;assert.equal(request,req);assert.deepEqual(scope,{storeId:row.store_id,accountId:row.account_id});
    if(!controls.genuine||request.method==='POST'&&request.headers['x-mulch-customer-csrf']!=='C'.repeat(43))throw new Error('genuine identity/CSRF denied');
    return {provider:'whop',subject,accountId:row.account_id,expiresAt:future()};},async portalSession(){return {authenticated:true,csrfToken:'C'.repeat(43),expiresAt:future()};}};
  const native={configured:true,guard(){},async permissions(){return {data:CUSTOMER_SUBSCRIPTION_SCOPES.map(action=>({action,granted:controls.permission}))};},
    async setupIntent(id){calls.setup++;return {id,account_id:row.account_id,status:'succeeded',user:{id:subject},member_id:setup.member_id,
      payment_method_id:controls.method?setup.payment_method_id:'payt_Foreign',payment_method_type:'card'};},
    async member(id){calls.member++;return {id,account_id:row.account_id,user:{id:controls.member?subject:'user_Foreign'},status:'joined'};}};
  const shopperCheckout={async payWithSavedMethod(id,token,authorization){calls.pay++;assert.equal(id,'synthetic-child');assert.equal(token,'private-child-token');
    assert.deepEqual(authorization.credential,{memberId:setup.member_id,paymentMethodId:setup.payment_method_id,offSession:false});
    const proof=await authorization.verifyBuyer();assert.equal(proof.subject,subject);return {id,status:'pending'};}};
  const service=createCustomerUpsellsProvider({pool,env:{PAYLOAD_ENCRYPTION_KEY:KEY},customers,shopperCheckout,subscriptionProvider:native,
    models:{async storeRow(){throw new Error('no merchant session may substitute for saved buyer');}}});
  const purchase={row,proof:{shopDomain:'synthetic-saved.myshopify.com'}};
  return {service,row,req,setup,controls,calls,purchase};
}
test('concrete default saved-method verifier requires prior durable consent, original encrypted OAuth scope and native exact identity',async()=>{
  const f=savedFixture();assert.equal(f.calls.authenticate,0);assert.equal(f.service.savedMethodConfigured,true);
  const proof=await f.service.authorizeSavedMethod(f.req,f.purchase);assert.equal(proof.subject,'user_SyntheticSavedBuyer');assert.equal(proof.shop_domain,f.purchase.proof.shopDomain);
  assert.equal(f.calls.setup,1);assert.equal(f.calls.member,1);assert.equal(f.calls.pay,0);
  const session=await f.service.customerSession(f.req,f.row,proof.subject);assert.equal(session.csrfToken,'C'.repeat(43));
  const result=await f.service.paySavedMethod('synthetic-child','private-child-token',proof,()=>f.service.authorizeSavedMethod(f.req,f.purchase,proof));
  assert.equal(result.status,'pending');assert.equal(f.calls.pay,1);assert.ok(f.calls.setup>=4);
  assert.equal(f.calls.queries.some(q=>/INSERT|UPDATE|DELETE/.test(q)),false);
});
test('concrete saved-method verifier rejects missing/ambiguous prior consent, OAuth scope, CSRF, permissions and foreign native method/member',async()=>{
  for(const mutate of [f=>{f.controls.rows=[];},f=>{f.controls.rows=[f.setup,f.setup];},f=>{f.controls.genuine=false;},
    f=>{f.req.headers['x-mulch-customer-csrf']='wrong';},f=>{f.controls.permission=false;},f=>{f.controls.method=false;},f=>{f.controls.member=false;},
    f=>{f.setup.accepted_at=null;},f=>{f.setup.session_subject='user_Foreign';},f=>{f.setup.session_ciphertext=new Vault(KEY).seal({scopes:['openid']},`mulch-customer-session:${f.setup.session_id}`);},
    f=>{f.controls.schema=false;}]) {
    const f=savedFixture();mutate(f);await assert.rejects(f.service.authorizeSavedMethod(f.req,f.purchase),{code:'customer_saved_method_required'});assert.equal(f.calls.pay,0);
  }
  const f=savedFixture();const proof=await f.service.authorizeSavedMethod(f.req,f.purchase);
  f.setup.payment_method_id='payt_Changed';await assert.rejects(f.service.authorizeSavedMethod(f.req,f.purchase,proof));assert.equal(f.calls.pay,0);
});
test('concrete saved-card fee adapter omits ctok, guards quote/POST and matches native buyer before capture normalization',async()=>{
  const credential={memberId:'mber_SyntheticCard',paymentMethodId:'payt_SyntheticCard',offSession:false};let verifies=0,posts=0,foreign=false;
  let nativeMember=credential.memberId,nativeMethod=credential.paymentMethodId;
  const proof={subject:'user_SyntheticCard',memberId:credential.memberId,paymentMethodId:credential.paymentMethodId,accountId:'biz_SyntheticChild'};
  const money=amount=>({currency:'usd',decimals:2,amount});
  const provider={async quote(){return {id:'pq_Synthetic',account_id:proof.accountId,currency:'usd',tax_status:'calculated',located_by:'address',total:money('10.00'),tax_amount:money('0.00'),expires_at:future()};},
    async createPayment(body,key){posts++;assert.equal(key,'unchanged-durable-key');assert.equal(body.member_id,credential.memberId);return {id:'pay_Synthetic'};},
    async payment(id){return {id,account_id:proof.accountId,quote_id:'pq_Synthetic',member_id:nativeMember,user:{id:foreign?'user_Foreign':proof.subject},
      payment_method_id:nativeMethod,status:'paid',paid_at:new Date().toISOString(),amount_charged:money('10.00'),tax_amount:money('0.00'),presentment_refunded_amount:money('0.00')};},async applicationFee(){return '28';}};
  const adapter=createCustomerUpsellPaymentAdapter({provider,env:{PUBLIC_APP_ORIGIN:'https://merchant.example.test'},serverAuthorization:{credential,async verifyBuyer(){verifies++;return proof;}}});
  const intent={credential,orderReference:'synthetic-order',priceMinor:'1000'};adapter.validateIntent(intent);
  assert.throws(()=>adapter.validateIntent({...intent,credential:'ctok_FakeSaved'}));
  const prep=adapter.prepare({store:{account_id:proof.accountId,product_id:'prod_Synthetic'},intent,attempt:{id:randomUUID(),store_id:randomUUID()}});
  await adapter.baseQuote(prep,'quote-key');assert.equal(verifies,2);
  const payload=adapter.paymentPayload(prep,{id:'pq_Synthetic'},{feeMinor:'28',grossMinor:'1000',basisPoints:280});
  assert.equal(payload.off_session,false);assert.equal(payload.payment_method_id,credential.paymentMethodId);assert.equal('confirmation_token' in payload,false);
  await adapter.submit(payload,'unchanged-durable-key');assert.equal(posts,1);assert.equal((await adapter.payment('pay_Synthetic')).captured,true);
  nativeMember=null;await assert.rejects(adapter.payment('pay_Synthetic'),{code:'customer_saved_method_required'});
  proof.methodVersion=0;
  for(const missing of [null,undefined]){nativeMember=missing;assert.equal((await adapter.payment('pay_Synthetic')).captured,true);}
  for(const method of [null,undefined,'payt_Foreign']){nativeMethod=method;await assert.rejects(adapter.payment('pay_Synthetic'),{code:'customer_saved_method_required'});}
  nativeMethod=credential.paymentMethodId;nativeMember='mber_Foreign';await assert.rejects(adapter.payment('pay_Synthetic'),{code:'customer_saved_method_required'});
  nativeMember=null;proof.methodVersion=1;await assert.rejects(adapter.payment('pay_Synthetic'),{code:'customer_saved_method_required'});
  proof.methodVersion=0;
  foreign=true;await assert.rejects(adapter.payment('pay_Synthetic'),{code:'customer_saved_method_required'});assert.equal(posts,1);
  await assert.rejects(adapter.submit({...payload,payment_method_id:'payt_Foreign'},'unchanged-durable-key'));assert.equal(posts,1);
});
test('local controlled retention capability is honestly blocked without matching shared tax/order quote hook',()=>{
  const f=savedFixture();assert.deepEqual(f.service.retentionProvider.capabilities(),{explicitRetentionDiscount:false,singleApplication:true,localControlled:true,nativeMemberships:false});
});
