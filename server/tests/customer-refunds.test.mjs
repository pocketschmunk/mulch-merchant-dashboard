import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createCustomerRefunds, CustomerRefundWhopReader, verifyCustomerRefundTruth,
  createCustomerRefundNativeRecorder, createCustomerRefundShopifyAdapter, isCustomerRefundPublicPath, isCustomerRefundMerchantPath } from '../src/customer-refunds.js';
import { errorResponse } from '../src/security.js';
import { MERCHANT_WHOP_PARENT } from '../src/merchant-whop.js';
import { encryptToken } from '../src/shopify-security.js';
import { merchantUse } from '../src/shopify-merchant-apps.js';

// All operational objects below are TEST-ONLY injected fixtures. No provider or DB.
const STORE='11111111-1111-4111-8111-111111111111', OWNER='22222222-2222-4222-8222-222222222222';
const CHECKOUT='33333333-3333-4333-8333-333333333333', ATTEMPT='44444444-4444-4444-8444-444444444444';
const NOW='2026-01-01T12:00:00.000Z', SHOP='gid://shopify/Shop/10', ORDER='gid://shopify/Order/20';
const LINE='gid://shopify/LineItem/30', TRANSACTION='gid://shopify/OrderTransaction/40';
const MONEY=amount=>({amount,currency:'usd',decimals:2,display_decimals:2});
const SET=amount=>({shopMoney:{amount,currencyCode:'USD'}});
const SESSION={user:{id:OWNER}};
const ROW={id:STORE,owner_id:OWNER,shop_domain:'fixture-store.myshopify.com',consent:true,plan:'standard'};
const BINDING={checkoutId:CHECKOUT,attemptId:ATTEMPT,paymentId:'pay_fixture',storeId:STORE,ownerId:OWNER,
  shopDomain:ROW.shop_domain,shopId:SHOP,accountId:'biz_childfixture'};
function refund(id,amount,status='succeeded') { return {id,payment_id:'pay_fixture',account_id:BINDING.accountId,status,
  amount:MONEY(amount),original_amount:MONEY(amount),visa_rdr:false,created_at:NOW,updated_at:NOW,provider_created_at:NOW}; }
function body(id='rf_first',goods='200') { return {attemptId:ATTEMPT,refundId:id,confirmed:true,inventoryPolicy:'no_restock',
  lines:[{lineItemId:LINE,quantity:1}],goodsMinor:goods,taxMinor:'0',shippingMinor:'0',otherMinor:'0'}; }
function fixture({disabled=false,schema=true,busy=false,timeout=false,missingGrant=false,readFailAfter=false}={}) {
  const records=new Map(), calls={native:0,captures:0,sql:[],unlocks:0,released:0,ownership:0,reads:0};
  const attempt={id:ATTEMPT,store_id:STORE,payment_id:'pay_fixture',quote_id:'pq_fixture',command_key:`mulch-checkout-${CHECKOUT}`,
    order_reference:`mulch-checkout:${CHECKOUT}`,request_hash:'a'.repeat(64),gross_minor:'1000',tax_minor:'100',refunded_minor:'0',
    counted_at:NOW,fee_minor:'28',actual_fee_minor:'28',basis_points:280};
  const checkout={id:CHECKOUT,store_id:STORE,owner_id:OWNER,provider:'whop',environment:'production',parent_account_id:MERCHANT_WHOP_PARENT,
    account_id:BINDING.accountId,shop_id:SHOP,product_id:'prod_fixture',gross_minor:'1000',tax_minor:'100',command_hash:'a'.repeat(64)};
  const fee={id:STORE,merchant_id:OWNER,shop_domain:ROW.shop_domain,account_id:BINDING.accountId,product_id:'prod_fixture',lifetime_minor:'5000000',earned_basis_points:150};
  const account={store_id:STORE,owner_id:OWNER,parent_account_id:MERCHANT_WHOP_PARENT,external_id:`mulch-store:${STORE}`,
    shop_domain:ROW.shop_domain,shop_id:SHOP,account_id:BINDING.accountId,state:'bound'};
  const originalOrder={checkout_id:CHECKOUT,attempt_id:ATTEMPT,store_id:STORE,owner_id:OWNER,payment_id:'pay_fixture',
    account_id:BINDING.accountId,shop_id:SHOP,shop_domain:ROW.shop_domain,state:'recorded',shopify_order_id:ORDER};
  const rawRefunds=[refund('rf_first','2.00')];
  function payment() { const sum=rawRefunds.filter(r=>r.status==='succeeded').reduce((n,r)=>n+Math.round(Number(r.amount.amount)*100),0);
    return {id:'pay_fixture',account_id:BINDING.accountId,status:'paid',quote_id:'pq_fixture',paid_at:NOW,
      total:MONEY('10.00'),presentment_total:MONEY('10.00'),amount_charged:MONEY('10.00'),
      refunded_amount:MONEY((sum/100).toFixed(2)),presentment_refunded_amount:MONEY((sum/100).toFixed(2))}; }
  const native={shop:{id:SHOP,myshopifyDomain:ROW.shop_domain,plan:{partnerDevelopment:false}},order:{id:ORDER,
    sourceIdentifier:`mulch-checkout:${CHECKOUT}`,tags:[`mulch-checkout-${CHECKOUT}`],test:false,cancelledAt:null,
    currencyCode:'USD',presentmentCurrencyCode:'USD',totalPriceSet:SET('10.00'),totalTaxSet:SET('1.00'),totalShippingPriceSet:SET('1.00'),
    customAttributes:Object.entries({mulch_checkout_id:CHECKOUT,mulch_attempt_id:ATTEMPT,mulch_payment_id:'pay_fixture',mulch_store_id:STORE,
      mulch_account_id:BINDING.accountId,mulch_shop_id:SHOP}).map(([key,value])=>({key,value})),
    transactions:[{id:TRANSACTION,kind:'SALE',status:'SUCCESS',gateway:'Whop',authorizationCode:'pay_fixture',test:false,amountSet:SET('10.00')}],
    transactionsCount:{count:1,precision:'EXACT'},lineItems:{pageInfo:{hasNextPage:false},nodes:[{id:LINE,quantity:4,refundableQuantity:4}]},refunds:[]}};
  const client={ async query(sql,args=[]) {
    calls.sql.push(sql);
    if(sql.includes('to_regclass'))return {rows:[{refunds:schema?'table':null,migrations:'table'}]};
    if(sql.includes('mulch_schema_migrations'))return {rows:schema?[{version:14}]:[]};
    if(sql.includes('pg_try_advisory_lock'))return {rows:[{locked:!busy}]};
    if(sql.includes('pg_advisory_unlock')){calls.unlocks++;return {rows:[]};}
    if(sql.startsWith('SELECT * FROM mulch_customer_refunds WHERE refund_id='))return {rows:records.has(args[0])?[structuredClone(records.get(args[0]))]:[]};
    if(sql.startsWith('SELECT * FROM mulch_customer_refunds WHERE attempt_id='))return {rows:[...records.values()].filter(r=>r.attempt_id===args[0]&&r.refund_id!==args[1]).map(r=>structuredClone(r))};
    if(sql.startsWith('SELECT * FROM mulch_customer_refunds WHERE store_id='))return {rows:[...records.values()].filter(r=>r.store_id===args[0]).map(r=>structuredClone(r))};
    if(sql.startsWith('INSERT INTO mulch_customer_refunds')) {
      const [refund_id,attempt_id,checkout_id,payment_id,store_id,owner_id,account_id,shop_id,shop_domain,shopify_order_id,
        original_transaction_id,amount_minor,allocations,native_payload,payload_hash]=args;
      assert.ok(!records.has(refund_id));records.set(refund_id,{refund_id,attempt_id,checkout_id,payment_id,store_id,owner_id,account_id,shop_id,
        shop_domain,shopify_order_id,original_transaction_id,amount_minor,currency:'usd',allocations:JSON.parse(allocations),
        native_payload:JSON.parse(native_payload),payload_hash,state:'pending',issue:null,write_started_at:null,shopify_refund_id:null,recorded_at:null});return {rows:[]};
    }
    if(sql.startsWith('UPDATE mulch_customer_refunds')) {
      const r=records.get(args[0]);assert.ok(r);
      if(sql.includes("state='submitting'")){if(r.write_started_at)return {rows:[]};r.state='submitting';r.write_started_at=NOW;}
      else { r.state=args[1];r.issue=args[2];if(args[3]){assert.ok(!r.shopify_refund_id||r.shopify_refund_id===args[3]);r.shopify_refund_id=args[3];r.recorded_at??=NOW;} }
      return {rows:[structuredClone(r)]};
    }
    if(sql.includes('FROM mulch_shopper_orders'))return {rows:args[0]===ATTEMPT&&args[1]===STORE?[structuredClone(originalOrder)]:[]};
    if(sql.includes('FROM mulch_shopper_checkouts'))return {rows:args[0]===CHECKOUT?[structuredClone(checkout)]:[]};
    if(sql.includes('FROM mulch_fee_attempts'))return {rows:args[0]===ATTEMPT?[structuredClone(attempt)]:[]};
    if(sql.includes('FROM mulch_app_stores'))return {rows:args[0]===STORE?[structuredClone(ROW)]:[]};
    if(sql.includes('FROM mulch_fee_stores'))return {rows:args[0]===STORE?[structuredClone(fee)]:[]};
    if(sql.includes('FROM mulch_merchant_whop_accounts'))return {rows:[structuredClone(account)]};
    throw Error(`Unexpected TEST query: ${sql}`);
  },release(){calls.released++;}};
  const pool={query:client.query,connect:async()=>client};
  let denyOwner=false;
  const models={storeRow:async(id,store)=>{calls.ownership++;if(denyOwner||id!==OWNER||store!==STORE)throw Error('Test ownership denied');return structuredClone(ROW);},
    fees:{repository:{capture:async(id,total)=>{assert.equal(id,ATTEMPT);calls.captures++;assert.ok(BigInt(total)>=BigInt(attempt.refunded_minor));
      attempt.refunded_minor=total;return structuredClone(attempt);}}}};
  const provider={configured:true,payment:async()=>payment(),refunds:async()=>structuredClone(rawRefunds),refund:async(id)=>structuredClone(rawRefunds.find(r=>r.id===id))};
  function addNative(record) {
    const id=`gid://shopify/Refund/${50+native.order.refunds.length}`;
    native.order.refunds.push({id,note:record.input.note,totalRefundedSet:SET('0.00'),transactions:{pageInfo:{hasNextPage:false},nodes:[]},
      refundLineItems:{pageInfo:{hasNextPage:false},nodes:record.input.refundLineItems.map(l=>({lineItem:{id:l.lineItemId},quantity:l.quantity,restockType:l.restockType}))}});
    for(const l of record.input.refundLineItems)native.order.lineItems.nodes.find(i=>i.id===l.lineItemId).refundableQuantity-=l.quantity;
    return id;
  }
  const shopify=missingGrant?{}:{withCustomerRefundOwnership:async(binding,intent,work)=> {
    assert.deepEqual(binding,BINDING);assert.equal(intent.actorId,OWNER);assert.equal(intent.orderId,ORDER);assert.equal(intent.confirmed,true);
    return work({shop:ROW.shop_domain,shopId:SHOP,deadline:Date.now()+20000,
      read:async(query,variables)=>{calls.reads++;assert.ok(query.startsWith('query '));assert.deepEqual(variables,{id:ORDER});
        if(readFailAfter&&calls.native)throw Error('SECRET native test payload');return structuredClone(native);},
      recordExternalRefund:async(record)=>{calls.native++;assert.ok(records.get(JSON.parse(record.input.note.split('v1 ')[1]).refundId).write_started_at);
        assert.deepEqual(record.input.transactions,[]);assert.equal(record.input.notify,false);assert.ok(record.input.refundLineItems.every(l=>l.restockType==='NO_RESTOCK'));
        if(timeout)throw Error('SECRET token');return {refund:{id:addNative(record)},rejected:false};}});
  }};
  const controller=createCustomerRefunds({pool,models,provider,shopify,env:{MULCH_CUSTOMER_REFUND_RECONCILIATION_ENABLED:disabled?'false':'true'}});
  return {controller,pool,models,calls,attempt,checkout,fee,account,originalOrder,rawRefunds,native,records,provider,payment,addNative,setDenyOwner:()=>{denyOwner=true;}};
}

test('no public bypass, construction inert and existing unconfigured runtime stays operational',async()=>{
  assert.equal(isCustomerRefundPublicPath('/api/shopper/refunds'),false);
  assert.equal(isCustomerRefundMerchantPath(`/api/stores/${STORE}/customer-refunds/reconcile`),true);
  let reads=0;const c=createCustomerRefunds({pool:{query:async()=>{reads++;throw Error('no schema');}}});assert.equal(reads,0);
  assert.equal(c.configured,false);const r=await c.list(SESSION,ROW);assert.equal(r.state,'blocked');assert.equal(r.available,false);
  await assert.rejects(c.reconcile(SESSION,ROW,body()),e=>e.code==='customer_refunds_unavailable');
});
test('read-only inspection updates only the existing cumulative fee ledger and preserves earned fees',async()=>{
  const f=fixture();const before={fee:f.attempt.fee_minor,actual:f.attempt.actual_fee_minor,basis:f.attempt.basis_points,lifetime:f.fee.lifetime_minor,earned:f.fee.earned_basis_points};
  const result=await f.controller.inspect(SESSION,ROW,{attemptId:ATTEMPT});assert.equal(result.refundedMinor,'200');assert.equal(f.calls.native,0);
  assert.equal(f.attempt.refunded_minor,'200');assert.deepEqual({fee:f.attempt.fee_minor,actual:f.attempt.actual_fee_minor,basis:f.attempt.basis_points,lifetime:f.fee.lifetime_minor,earned:f.fee.earned_basis_points},before);
  assert.equal(f.records.size,0);
});
test('owner records an exact externally issued refund with explicit NO_RESTOCK and duplicate replay is inert',async()=>{
  const f=fixture();let r=await f.controller.reconcile(SESSION,ROW,body());assert.equal(r.state,'recorded');assert.equal(r.amountMinor,'200');
  assert.equal(r.nativeFinancialPostingVerified,false);assert.equal(r.moneyMovement,false);assert.equal(f.calls.native,1);
  r=await f.controller.reconcile(SESSION,ROW,body());assert.equal(r.state,'recorded');assert.equal(f.calls.native,1);assert.equal(f.calls.unlocks,2);assert.equal(f.calls.released,2);
  const list=await f.controller.list(SESSION,ROW);assert.equal(list.items.length,1);assert.equal(list.available,false);
});
test('multiple partial refunds cumulatively account exact money and consumed quantities once',async()=>{
  const f=fixture();await f.controller.reconcile(SESSION,ROW,body());f.rawRefunds.push(refund('rf_second','3.00'));
  const r=await f.controller.reconcile(SESSION,ROW,body('rf_second','300'));assert.equal(r.state,'recorded');assert.equal(f.attempt.refunded_minor,'500');
  assert.equal(f.calls.native,2);assert.equal(f.native.order.lineItems.nodes[0].refundableQuantity,2);assert.equal(f.records.size,2);
});
test('native timeout persists a one-way marker; empty lookup never retries; later exact native recovery does not write',async()=>{
  const f=fixture({timeout:true});const first=await f.controller.reconcile(SESSION,ROW,body());assert.equal(first.state,'unknown');
  const marker=f.records.get('rf_first').write_started_at;assert.ok(marker);
  assert.equal((await f.controller.reconcile(SESSION,ROW,body())).state,'unknown');assert.equal(f.calls.native,1);
  f.addNative(f.records.get('rf_first').native_payload);assert.equal((await f.controller.reconcile(SESSION,ROW,body())).state,'recorded');
  assert.equal(f.calls.native,1);assert.equal(f.records.get('rf_first').write_started_at,marker);
});
test('ambiguous post-write read preserves unknown and never automatically retries',async()=>{
  const f=fixture({readFailAfter:true});assert.equal((await f.controller.reconcile(SESSION,ROW,body())).state,'unknown');assert.equal(f.calls.native,1);
  await assert.rejects(f.controller.reconcile(SESSION,ROW,body()));assert.equal(f.calls.native,1);
});
test('different allocation replay, arbitrary order/transaction and automatic restock are rejected',async()=>{
  const f=fixture();await f.controller.reconcile(SESSION,ROW,body());
  await assert.rejects(f.controller.reconcile(SESSION,ROW,{...body(),goodsMinor:'100',otherMinor:'100'}),e=>e.code==='customer_refund_evidence_mismatch');
  for(const patch of [{orderId:'gid://shopify/Order/999'},{transactionId:'gid://shopify/OrderTransaction/999'},{inventoryPolicy:'restock'}])
    await assert.rejects(f.controller.reconcile(SESSION,ROW,{...body(),...patch}));
  assert.equal(f.calls.native,1);
});
test('quantity and cumulative tax/shipping over-allocation fail before native marker',async()=>{
  for(const patch of [{lines:[{lineItemId:LINE,quantity:5}]},{lines:[{lineItemId:'gid://shopify/LineItem/999',quantity:1}]},
    {goodsMinor:'0',taxMinor:'200'},{goodsMinor:'0',shippingMinor:'200'}]) {
    const f=fixture();await assert.rejects(f.controller.reconcile(SESSION,ROW,{...body(),...patch}),e=>e.code==='customer_refund_evidence_mismatch');assert.equal(f.calls.native,0);
  }
});
test('refund pending, RDR, foreign account, currency, original amount and unmatched payment fail closed',async()=>{
  for(const mutate of [f=>{f.rawRefunds[0].status='pending';},f=>{f.rawRefunds[0].visa_rdr=true;},f=>{f.rawRefunds[0].account_id='biz_foreign';},
    f=>{f.rawRefunds[0].amount.currency='eur';},f=>{f.rawRefunds[0].original_amount=MONEY('2.01');},f=>{f.rawRefunds[0].payment_id='pay_foreign';}]) {
    const f=fixture();mutate(f);await assert.rejects(f.controller.reconcile(SESSION,ROW,body()));assert.equal(f.calls.native,0);
  }
});
test('missing schema, grant, owner, child binding, transaction and development store never admit writes',async()=>{
  for(const f of [fixture({schema:false}),fixture({missingGrant:true}),fixture({disabled:true})]) {await assert.rejects(f.controller.reconcile(SESSION,ROW,body()));assert.equal(f.calls.native,0);}
  for(const mutate of [f=>f.setDenyOwner(),f=>{f.account.account_id='biz_foreign';},f=>{f.native.order.transactions[0].authorizationCode='pay_other';},
    f=>{f.native.shop.plan.partnerDevelopment=true;},f=>{f.native.order.id='gid://shopify/Order/999';},f=>{f.native.order.lineItems.pageInfo.hasNextPage=true;}]) {
    const f=fixture();mutate(f);await assert.rejects(f.controller.reconcile(SESSION,ROW,body()));assert.equal(f.calls.native,0);
  }
});
test('busy per-attempt lock does not call any provider',async()=>{
  const f=fixture({busy:true});f.provider.payment=async()=>{throw Error('must not read');};assert.equal((await f.controller.reconcile(SESSION,ROW,body())).state,'pending');assert.equal(f.calls.native,0);
});
test('same native refund marker with altered note or duplicate match cannot create another record',async()=>{
  for(const duplicate of [true,false]) {
    const f=fixture();await f.controller.reconcile(SESSION,ROW,body());
    if(duplicate)f.native.order.refunds.push(structuredClone(f.native.order.refunds[0]));else f.native.order.refunds[0].note+=' changed';
    await assert.rejects(f.controller.reconcile(SESSION,ROW,body()),e=>e.code==='customer_refund_evidence_mismatch');assert.equal(f.calls.native,1);
  }
});
test('trusted event reconciliation reads original payment truth and never creates Shopify/Whop refund',async()=>{
  const f=fixture();const r=await f.controller.reconcileEvent({attemptId:ATTEMPT,storeId:STORE,paymentId:'pay_fixture',accountId:BINDING.accountId});
  assert.equal(r.refundedMinor,'200');assert.equal(r.nativeWrite,false);assert.equal(f.calls.native,0);assert.equal(f.records.size,0);
  await assert.rejects(f.controller.reconcileEvent({attemptId:ATTEMPT,storeId:STORE,paymentId:'pay_foreign',accountId:BINDING.accountId}));
});
test('truth rejects incomplete sum, conflicting duplicates and rounded/non-string money',()=>{
  const f=fixture();assert.throws(()=>verifyCustomerRefundTruth(BINDING,f.attempt,f.payment(),[]));
  const wrong=refund('rf_first','2.01');assert.throws(()=>verifyCustomerRefundTruth(BINDING,f.attempt,f.payment(),[f.rawRefunds[0],wrong]));
  const p=f.payment();p.total.amount=10;assert.throws(()=>verifyCustomerRefundTruth(BINDING,f.attempt,p,f.rawRefunds));
  assert.equal(verifyCustomerRefundTruth(BINDING,f.attempt,f.payment(),[...f.rawRefunds,...f.rawRefunds]).refundedMinor,'200');
});
test('Whop adapter is GET-only with official pinned contracts and bounded pagination',async()=>{
  const seen=[];const f=fixture();const key='isolated-test-only-provider-key';
  const env={WHOP_ENVIRONMENT:'production',WHOP_PLATFORM_ACCOUNT_ID:MERCHANT_WHOP_PARENT,WHOP_API_KEY:key};
  const reader=new CustomerRefundWhopReader(env,async(url,options)=>{seen.push({url,options});
    const value=url.includes('/refunds?')?{data:f.rawRefunds,page_info:{has_next_page:false,end_cursor:null}}:url.includes('/refunds/')?f.rawRefunds[0]:f.payment();
    return new Response(JSON.stringify(value),{status:200,headers:{'content-type':'application/json'}});});
  await reader.payment('pay_fixture',Date.now()+1000);await reader.refund('rf_first',Date.now()+1000);await reader.refunds('pay_fixture',BINDING.accountId,Date.now()+1000);
  assert.deepEqual(seen.map(x=>x.options.headers['Api-Version-Date']),['2026-12-07','2026-12-09-1','2026-12-08-5']);
  assert.ok(seen.every(x=>x.options.method==='GET'&&x.options.redirect==='error'&&!x.options.body));
  await assert.rejects(reader.refund('../accounts',Date.now()+1000));
  await assert.rejects(reader.refundRead('/accounts','2026-12-07',Date.now()+1000));
  await assert.rejects(reader.refundRead('/refunds?payment_id=pay_fixture&account_id=biz_childfixture&first=100&extra=1','2026-12-08-5',Date.now()+1000));
  assert.equal(seen.length,3);
  const bad=new CustomerRefundWhopReader({...env,MULCH_BILLING_API_KEY:key},()=>{throw Error('no network');});assert.equal(bad.configured,false);
  await assert.rejects(bad.payment('pay_fixture',Date.now()+1000));
  const repeated=new CustomerRefundWhopReader(env,async()=>new Response(JSON.stringify({data:[],page_info:{has_next_page:true,end_cursor:'same'}})));
  await assert.rejects(repeated.refunds('pay_fixture',BINDING.accountId,Date.now()+1000),e=>e.code==='customer_refund_evidence_mismatch');
});
test('native recorder is an actual fixed single-shot mutation with no gateway or financial transactions',async()=>{
  const f=fixture();await f.controller.reconcile(SESSION,ROW,body());const request=f.records.get('rf_first').native_payload;
  let checks=0,writes=0;const recorder=createCustomerRefundNativeRecorder({shop:ROW.shop_domain,shopId:SHOP,orderId:ORDER,deadline:Date.now()+1000,
    checkOwnership:async()=>{checks++;},graphql:async(query,variables,options)=>{writes++;assert.ok(query.includes('@idempotent(key: $key)'));
      assert.ok(query.includes('refundCreate'));assert.deepEqual(variables,request);assert.equal(options.retries,0);assert.equal(options.apiVersion,'2026-10');
      return {data:{refundCreate:{refund:{id:'gid://shopify/Refund/70'},userErrors:[]}}};}});
  assert.equal((await recorder.recordExternalRefund(request)).refund.id,'gid://shopify/Refund/70');assert.equal(checks,1);assert.equal(writes,1);
  await assert.rejects(recorder.recordExternalRefund(request));assert.equal(writes,1);
  const other=createCustomerRefundNativeRecorder({shop:ROW.shop_domain,shopId:SHOP,orderId:ORDER,deadline:Date.now()+1000,
    checkOwnership:async()=>{throw Error('no permission');},graphql:()=>{throw Error('must not submit');}});
  await assert.rejects(other.recordExternalRefund({...request,input:{...request.input,transactions:[{kind:'REFUND',amount:'2.00'}]}}));
});
test('default Shopify adapter reuses existing exact ownership and app scope, confines tokens and requires durable matching marker',async()=>{
  const f=fixture();await f.controller.reconcile(SESSION,ROW,body());const record=f.records.get('rf_first');record.state='submitting';
  const key=Buffer.alloc(32,7),token='TEST_ONLY_SYNTHETIC_ACCESS_TOKEN_NOT_A_REAL_CREDENTIAL';
  const app={owner_id:OWNER,store_id:STORE,shop_domain:ROW.shop_domain,client_id:'test-only-app-id',generation:1};
  const connection={store_id:STORE,owner_id:OWNER,shop_domain:ROW.shop_domain,shop_id:SHOP,status:'connected',generation:1,
    active_merchant_generation:1,merchant_client_id:app.client_id,merchant_secret_ciphertext:'test-only-unused-secret-envelope',
    access_ciphertext:encryptToken(key,token,ROW.shop_domain,STORE,merchantUse(app,'access')),refresh_ciphertext:'test-only-unused-refresh-envelope',
    access_expires_at:new Date(Date.now()+60000),refresh_expires_at:new Date(Date.now()+120000),api_version:'2026-10',scopes:['read_products','write_orders']};
  const pool={query:async(sql,args)=>sql.includes('FROM mulch_shopify_connections')?{rows:[structuredClone(connection)]}:f.pool.query(sql,args)};
  let wrappers=0,writes=0,leaked;
  const shopify={withPaidOrderOwnership:async(bound,work)=>{wrappers++;assert.deepEqual(bound,BINDING);
    return work({shop:ROW.shop_domain,shopId:SHOP,deadline:Date.now()+20000,read:async()=>({shop:{id:SHOP,myshopifyDomain:ROW.shop_domain},
      currentAppInstallation:{accessScopes:connection.scopes.map(handle=>({handle}))}})});}};
  const env={APP_ORIGIN:'https://merchant.example.test',SHOPIFY_MERCHANT_APPS_ENABLED:'yes',SHOPIFY_SYNC_ENABLED:'yes',SHOPIFY_ALLOWED_SHOPS:'paid-owned',
    MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY:key.toString('base64'),MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED:'true',MULCH_CUSTOMER_REFUND_RECONCILIATION_ENABLED:'true'};
  const adapter=createCustomerRefundShopifyAdapter({pool,models:f.models,shopify,env,transport:{graphql:async request=>{
    writes++;assert.equal(request.accessToken,token);assert.equal(request.apiVersion,'2026-10');assert.equal(request.retries,0);
    assert.deepEqual(request.variables,record.native_payload);return {data:{refundCreate:{refund:{id:'gid://shopify/Refund/99'},userErrors:[]}}};}}});
  const intent={actorId:OWNER,confirmed:true,refundId:'rf_first',orderId:ORDER,inventoryPolicy:'no_restock',moneyMovement:false};
  const result=await adapter.withCustomerRefundOwnership(BINDING,intent,async native=>{leaked=native;
    assert.equal(Object.hasOwn(native,'accessToken'),false);return native.recordExternalRefund(record.native_payload);});
  assert.equal(result.refund.id,'gid://shopify/Refund/99');assert.equal(writes,1);assert.equal(wrappers,1);
  await assert.rejects(leaked.read('query Identity {}',{}));
  record.state='pending';record.write_started_at=null;
  await assert.rejects(adapter.withCustomerRefundOwnership(BINDING,intent,native=>native.recordExternalRefund(record.native_payload)));
  assert.equal(writes,1);
  record.state='submitting';record.write_started_at=NOW;connection.scopes=['read_products','read_orders'];
  await assert.rejects(adapter.withCustomerRefundOwnership(BINDING,intent,native=>native.recordExternalRefund(record.native_payload)));assert.equal(writes,1);
});
test('loopback protected handler requires genuine protected context and sanitizes provider/storage failure',async()=>{
  const f=fixture();const server=createServer(async(req,res)=>{try{await f.controller.handle(req,res,new URL(req.url,'http://local'),
    req.headers['x-test-owner']==='yes'?{session:SESSION,row:ROW}:{});}catch(e){errorResponse(res,e);}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${server.address().port}/api/stores/${STORE}/customer-refunds`;
  try {
    let response=await fetch(base);assert.equal(response.status,401);
    response=await fetch(`${base}/reconcile`,{method:'POST',headers:{'Content-Type':'application/json','x-test-owner':'yes'},body:JSON.stringify(body())});
    assert.equal(response.status,200);assert.equal((await response.json()).state,'recorded');
    response=await fetch(`${base}?anything=1`,{headers:{'x-test-owner':'yes'}});assert.equal(response.status,400);
    f.provider.payment=async()=>{throw Error('SECRET_PROVIDER_TOKEN SQL password');};
    response=await fetch(`${base}/inspect`,{method:'POST',headers:{'Content-Type':'application/json','x-test-owner':'yes'},body:JSON.stringify({attemptId:ATTEMPT})});
    assert.equal(response.status,503);assert.ok(!(await response.text()).includes('SECRET'));
  } finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
test('additive migration never changes shared ledger, grants privileges or resets markers',async()=>{
  const sql=await readFile(new URL('../migrations/014_customer_refunds.sql',import.meta.url),'utf8');
  assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS mulch_customer_refunds'));assert.ok(sql.includes('ON CONFLICT(version) DO NOTHING'));
  assert.ok(sql.includes('OLD.write_started_at IS NOT NULL'));assert.ok(sql.includes("inventory_policy='no_restock'"));
  assert.ok(!/\b(?:GRANT|DELETE FROM|TRUNCATE|DROP TABLE|ALTER TABLE mulch_fee)\b/i.test(sql));
});
