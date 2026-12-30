import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createCustomerRefunds, CustomerRefundWhopReader, verifyCustomerRefundTruth,
  createCustomerRefundNativeRecorder, createCustomerRefundShopifyAdapter, CUSTOMER_REFUND_ORDER_QUERY,
  isCustomerRefundPublicPath, isCustomerRefundMerchantPath } from '../src/customer-refunds.js';
import { verifyCustomerRefundFinancialProof, verifyCustomerRefundFinancialAllocation, verifyCustomerRefundPostedAllocation,
  customerRefundPostingAllocation, CUSTOMER_REFUND_POSTING_QUERY } from '../src/customer-refunds-provider.js';
import { errorResponse } from '../src/security.js';
import { MERCHANT_WHOP_PARENT } from '../src/merchant-whop.js';

// SYNTHETIC ONLY: no provider/production DB, no real credentials, no native_verified claim.
const STORE='11111111-1111-4111-8111-111111111111', OWNER='22222222-2222-4222-8222-222222222222';
const CHECKOUT='33333333-3333-4333-8333-333333333333', ATTEMPT='44444444-4444-4444-8444-444444444444';
const NOW='2026-01-01T12:00:00.000Z', SHOP='gid://shopify/Shop/10', ORDER='gid://shopify/Order/20';
const LINE='gid://shopify/LineItem/30', SALE='gid://shopify/OrderTransaction/40', NATIVE='gid://shopify/Refund/50';
const MONEY=amount=>({amount,currency:'usd',decimals:2,display_decimals:2});
const SET=amount=>({shopMoney:{amount,currencyCode:'USD'},presentmentMoney:{amount,currencyCode:'USD'}});
const SESSION={user:{id:OWNER}}, ROW={id:STORE,owner_id:OWNER,shop_domain:'fixture-store.myshopify.com',consent:true,plan:'premium'};
const BINDING={checkoutId:CHECKOUT,attemptId:ATTEMPT,paymentId:'pay_fixture',storeId:STORE,ownerId:OWNER,
  shopDomain:ROW.shop_domain,shopId:SHOP,accountId:'biz_childfixture'};
function refund(id,amount,status='succeeded') { return {id,payment_id:BINDING.paymentId,account_id:BINDING.accountId,status,
  amount:MONEY(amount),original_amount:MONEY(amount),visa_rdr:false,created_at:NOW,updated_at:NOW,provider_created_at:NOW}; }
function body(id='rf_first',goods='200',native=NATIVE) { return {attemptId:ATTEMPT,refundId:id,shopifyRefundId:native,
  confirmed:true,inventoryPolicy:'no_restock',lines:[{lineItemId:LINE,quantity:1}],goodsMinor:goods,taxMinor:'0',shippingMinor:'0',otherMinor:'0'}; }
function fixture({disabled=false,schema=true,busy=false,missingGrant=false,noNative=false,zeroNative=false,lostReceipt=false,afterRead}={}) {
  const records=new Map(), legacy=new Map(), calls={nativeWrites:0,captures:0,sql:[],unlocks:0,released:0,ownership:0,reads:0,singleReads:0};
  const attempt={id:ATTEMPT,store_id:STORE,payment_id:BINDING.paymentId,quote_id:'pq_fixture',command_key:`mulch-checkout-${CHECKOUT}`,
    order_reference:`mulch-checkout:${CHECKOUT}`,request_hash:'a'.repeat(64),gross_minor:'1000',tax_minor:'100',refunded_minor:'0',
    counted_at:NOW,fee_minor:'28',actual_fee_minor:'28',basis_points:280};
  const checkout={id:CHECKOUT,store_id:STORE,owner_id:OWNER,provider:'whop',environment:'production',parent_account_id:MERCHANT_WHOP_PARENT,
    account_id:BINDING.accountId,shop_id:SHOP,product_id:'prod_fixture',gross_minor:'1000',tax_minor:'100',command_hash:'a'.repeat(64)};
  const fee={id:STORE,merchant_id:OWNER,shop_domain:ROW.shop_domain,account_id:BINDING.accountId,product_id:'prod_fixture',lifetime_minor:'5000000',earned_basis_points:150};
  const account={store_id:STORE,owner_id:OWNER,parent_account_id:MERCHANT_WHOP_PARENT,external_id:`mulch-store:${STORE}`,
    shop_domain:ROW.shop_domain,shop_id:SHOP,account_id:BINDING.accountId,state:'bound'};
  const originalOrder={checkout_id:CHECKOUT,attempt_id:ATTEMPT,store_id:STORE,owner_id:OWNER,payment_id:BINDING.paymentId,
    account_id:BINDING.accountId,shop_id:SHOP,shop_domain:ROW.shop_domain,state:'recorded',shopify_order_id:ORDER};
  const rawRefunds=[refund('rf_first','2.00')];
  const decimal=n=>`${n/100n}.${String(n%100n).padStart(2,'0')}`;
  function payment() { const sum=rawRefunds.filter(r=>r.status==='succeeded').reduce((n,r)=>n+BigInt(r.amount.amount.replace('.','')),0n);
    return {id:BINDING.paymentId,account_id:BINDING.accountId,status:'paid',quote_id:'pq_fixture',paid_at:NOW,
      total:MONEY('10.00'),presentment_total:MONEY('10.00'),amount_charged:MONEY('10.00'),
      refunded_amount:MONEY(decimal(sum)),presentment_refunded_amount:MONEY(decimal(sum))}; }
  const native={shop:{id:SHOP,myshopifyDomain:ROW.shop_domain,plan:{partnerDevelopment:false}},order:{id:ORDER,
    sourceIdentifier:`mulch-checkout:${CHECKOUT}`,tags:[`mulch-checkout-${CHECKOUT}`],test:false,cancelledAt:null,taxesIncluded:false,
    currencyCode:'USD',presentmentCurrencyCode:'USD',totalPriceSet:SET('10.00'),totalTaxSet:SET('1.00'),
    totalReceivedSet:SET('10.00'),totalRefundedSet:SET('0.00'),netPaymentSet:SET('10.00'),
    customAttributes:Object.entries({mulch_checkout_id:CHECKOUT,mulch_attempt_id:ATTEMPT,mulch_payment_id:BINDING.paymentId,
      mulch_store_id:STORE,mulch_account_id:BINDING.accountId,mulch_shop_id:SHOP}).map(([key,value])=>({key,value})),
    transactions:[{id:SALE,kind:'SALE',status:'SUCCESS',gateway:'Whop',authorizationCode:BINDING.paymentId,
      manualPaymentGateway:true,test:false,amountSet:SET('10.00'),parentTransaction:null}],transactionsCount:{count:1,precision:'EXACT'},
    lineItems:{pageInfo:{hasNextPage:false},nodes:[{id:LINE,quantity:4}]},refunds:[]}};
  function addNative(id=NATIVE,amount='2.00',zero=false) {
    const transaction={id:`gid://shopify/OrderTransaction/${60+native.order.refunds.length}`,kind:'REFUND',status:'SUCCESS',gateway:'Whop',
      authorizationCode:null,manualPaymentGateway:true,test:false,amountSet:SET(amount),parentTransaction:{id:SALE}};
    native.order.refunds.push({id,order:{id:ORDER},totalRefundedSet:SET(zero?'0.00':amount),
      transactions:{pageInfo:{hasNextPage:false},nodes:zero?[]:[structuredClone(transaction)]},
      refundLineItems:{pageInfo:{hasNextPage:false},nodes:[{lineItem:{id:LINE},quantity:1,restockType:'NO_RESTOCK',restocked:false,
        subtotalSet:SET(amount),totalTaxSet:SET('0.00')}]},refundShippingLines:{pageInfo:{hasNextPage:false},nodes:[]}});
    if(!zero)native.order.transactions.push(transaction);
    const sum=native.order.refunds.reduce((n,r)=>n+BigInt(r.totalRefundedSet.shopMoney.amount.replace('.','')),0n);
    native.order.totalRefundedSet=SET(decimal(sum));native.order.netPaymentSet=SET(decimal(1000n-sum));
    native.order.transactionsCount.count=native.order.transactions.length;
  }
  if(!noNative)addNative(NATIVE,'2.00',zeroNative);
  let failReceipt=lostReceipt, denyOwner=false;
  const client={async query(sql,args=[]) {
    calls.sql.push(sql);
    if(sql.includes('to_regclass'))return {rows:[{refunds:schema?'table':null,financial:schema?'table':null,migrations:'table'}]};
    if(sql.includes('mulch_schema_migrations'))return {rows:schema?[{version:14},{version:23}]:[]};
    if(sql.includes('pg_try_advisory_lock'))return {rows:[{locked:!busy}]};
    if(sql.includes('pg_advisory_unlock')){calls.unlocks++;return {rows:[]};}
    if(sql.startsWith('SELECT * FROM mulch_customer_refund_reconciliations WHERE refund_id='))return {rows:records.has(args[0])?[structuredClone(records.get(args[0]))]:[]};
    if(sql.startsWith('SELECT * FROM mulch_customer_refund_reconciliations WHERE attempt_id='))return {rows:[...records.values()].filter(r=>r.attempt_id===args[0]&&r.refund_id!==args[1]).map(r=>structuredClone(r))};
    if(sql.startsWith('SELECT * FROM mulch_customer_refund_reconciliations WHERE store_id='))return {rows:[...records.values()].filter(r=>r.store_id===args[0]).map(r=>structuredClone(r))};
    if(sql.startsWith('SELECT * FROM mulch_customer_refunds'))return {rows:[...legacy.values()].map(r=>structuredClone(r))};
    if(sql.startsWith('INSERT INTO mulch_customer_refund_reconciliations')) {
      const [refund_id,attempt_id,checkout_id,payment_id,store_id,owner_id,account_id,shop_id,shop_domain,shopify_order_id,
        shopify_refund_id,original_transaction_id,amount_minor,allocations,intent_hash,receipt,receipt_hash]=args;
      if([...records.values()].some(r=>r.shopify_refund_id===shopify_refund_id&&r.refund_id!==refund_id))throw Object.assign(Error('synthetic duplicate'),{code:'23505'});
      if(!records.has(refund_id))records.set(refund_id,{refund_id,attempt_id,checkout_id,payment_id,store_id,owner_id,account_id,shop_id,
        shop_domain,shopify_order_id,shopify_refund_id,original_transaction_id,amount_minor,currency:'usd',allocations:JSON.parse(allocations),
        intent_hash,receipt:JSON.parse(receipt),receipt_hash,recorded_at:NOW});
      if(failReceipt){failReceipt=false;throw Error('SYNTHETIC lost DB acknowledgement SECRET');}return {rows:[]};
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
  const models={storeRow:async(id,store)=>{calls.ownership++;if(denyOwner||id!==OWNER||store!==STORE)throw Error('Test ownership denied');return structuredClone(ROW);},
    fees:{repository:{capture:async(id,total)=>{assert.equal(id,ATTEMPT);calls.captures++;assert.ok(BigInt(total)>=BigInt(attempt.refunded_minor));
      attempt.refunded_minor=total;return structuredClone(attempt);}}}};
  const provider={configured:true,payment:async()=>payment(),refunds:async()=>structuredClone(rawRefunds),
    refund:async(id)=>{calls.singleReads++;return structuredClone(rawRefunds.find(r=>r.id===id));}};
  const shopify=missingGrant?{}:{withCustomerRefundOwnership:async(binding,intent,work)=> {
    assert.deepEqual(binding,BINDING);assert.equal(intent.actorId,OWNER);assert.equal(intent.orderId,ORDER);
    assert.equal(intent.confirmed,true);assert.equal(intent.moneyMovement,false);assert.equal(intent.inventoryPolicy,'no_restock');
    return work({shop:ROW.shop_domain,shopId:SHOP,deadline:Date.now()+20000,
      read:async(query,variables)=>{calls.reads++;assert.equal(query,CUSTOMER_REFUND_ORDER_QUERY);assert.deepEqual(variables,{id:ORDER});
        if(afterRead)afterRead(native,calls.reads);return structuredClone(native);},
      recordExternalRefund:async()=>{calls.nativeWrites++;assert.fail('Native writes are prohibited');}});
  }};
  const controller=createCustomerRefunds({pool,models,provider,shopify,env:{MULCH_CUSTOMER_REFUND_RECONCILIATION_ENABLED:disabled?'false':'true'}});
  return {controller,pool,models,provider,shopify,calls,attempt,checkout,fee,account,originalOrder,rawRefunds,native,records,legacy,payment,addNative,setDenyOwner:()=>{denyOwner=true;}};
}

// Actual native subtotal/tax MoneyBag fields; no inferred rate or per-refund tax-mode field.
function taxModeFixture({inclusive=true,goods=200,lineTax=20,shipping=0,shippingTax=0,quantity=1,orderTax=100}={}) {
  const f=fixture({noNative:true}), amount=goods+lineTax+shipping+shippingTax;
  const decimal=n=>`${BigInt(n)/100n}.${String(BigInt(n)%100n).padStart(2,'0')}`;
  f.native.order.taxesIncluded=inclusive;f.native.order.totalTaxSet=SET(decimal(orderTax));
  f.attempt.tax_minor=String(orderTax);f.checkout.tax_minor=String(orderTax);
  f.rawRefunds[0]=refund('rf_first',decimal(amount));f.addNative(NATIVE,decimal(amount));
  const selected=f.native.order.refunds[0];
  selected.refundLineItems.nodes=quantity?[{lineItem:{id:LINE},quantity,restockType:'NO_RESTOCK',restocked:false,
    subtotalSet:SET(decimal(goods+(inclusive?lineTax:0))),totalTaxSet:SET(decimal(lineTax))}]:[];
  selected.refundShippingLines.nodes=shipping||shippingTax?[{id:'gid://shopify/RefundShippingLine/70',
    subtotalAmountSet:SET(decimal(shipping+(inclusive?shippingTax:0))),taxAmountSet:SET(decimal(shippingTax))}]:[];
  const input={...body(),lines:quantity?[{lineItemId:LINE,quantity}]:[],goodsMinor:String(goods),
    taxMinor:String(lineTax+shippingTax),shippingMinor:String(shipping),otherMinor:'0'};
  return {...f,input};
}

test('native financial and posting queries select the documented order taxesIncluded Boolean exactly once',()=>{
  for(const query of [CUSTOMER_REFUND_ORDER_QUERY,CUSTOMER_REFUND_POSTING_QUERY]) {
    assert.equal((query.match(/\btaxesIncluded\b/g)||[]).length,1);
    assert.match(query,/order\(id: \$id\) \{[^]*?\bid taxesIncluded\b/);
    assert.match(query,/refundLineItems\(first: 25\).*?[^]*?subtotalSet/);
    assert.match(query,/refundShippingLines\(first: 5\).*?[^]*?subtotalAmountSet/);
    assert.doesNotMatch(query,/first: (100|250)\b/);
  }
});
test('inclusive line, shipping and mixed partial/full/zero-tax refunds normalize once and keep immutable receipts',async t=>{
  const cases=[
    ['line partial',{}],
    ['shipping partial',{goods:0,lineTax:0,shipping:100,shippingTax:20,quantity:0}],
    ['mixed partial',{shipping:100,shippingTax:20}],
    ['line full',{goods:900,lineTax:100,quantity:4}],
    ['shipping full',{goods:0,lineTax:0,shipping:900,shippingTax:100,quantity:0}],
    ['mixed full',{goods:800,lineTax:80,shipping:100,shippingTax:20,quantity:4}],
    ['zero tax mixed',{goods:200,lineTax:0,shipping:100,shippingTax:0,orderTax:0}],
    ['one-cent native rounding',{goods:199,lineTax:1,shipping:99,shippingTax:1}]
  ];
  for(const [name,options] of cases) await t.test(name,async()=>{
    const f=taxModeFixture(options),nativeBefore=structuredClone(f.native);
    const originals=structuredClone([f.originalOrder,f.checkout,f.account,f.fee,f.attempt]);
    const result=await f.controller.reconcile(SESSION,ROW,f.input);
    assert.equal(result.state,'recorded');assert.equal(result.nativeFinancialPostingVerified,true);
    assert.equal(result.amountMinor,String((options.goods??200)+(options.lineTax??20)+(options.shipping??0)+(options.shippingTax??0)));
    assert.deepEqual(result.allocations,Object.fromEntries(['lines','goodsMinor','taxMinor','shippingMinor','otherMinor'].map(k=>[k,f.input[k]])));
    const native=verifyCustomerRefundFinancialProof(f.native,BINDING,f.attempt,ORDER,result.amountMinor);
    assert.deepEqual(verifyCustomerRefundPostedAllocation(result.allocations,native.refunds.get(NATIVE),native),result.allocations);
    const receipt=structuredClone(f.records.get('rf_first'));
    assert.deepEqual(await f.controller.reconcile(SESSION,ROW,f.input),result);assert.deepEqual(f.records.get('rf_first'),receipt);
    assert.deepEqual(f.native,nativeBefore);assert.deepEqual([f.originalOrder,f.checkout,f.account,f.fee],originals.slice(0,4));
    assert.deepEqual({...f.attempt,refunded_minor:originals[4].refunded_minor},originals[4]);
    assert.equal(f.calls.nativeWrites,0);assert.equal(f.records.size,1);
    assert.equal(f.calls.sql.filter(s=>s.startsWith('INSERT INTO mulch_customer_refund_reconciliations')).length,1);
  });
});
test('inclusive cumulative quantities/tax/amount remain bounded and earlier receipts never change',async()=>{
  const f=taxModeFixture();await f.controller.reconcile(SESSION,ROW,f.input);const first=structuredClone(f.records.get('rf_first'));
  f.rawRefunds.push(refund('rf_second','2.20'));f.addNative('gid://shopify/Refund/51','2.20');
  f.native.order.refunds[1].refundLineItems.nodes[0].totalTaxSet=SET('0.20');
  const second={...f.input,refundId:'rf_second',shopifyRefundId:'gid://shopify/Refund/51'};
  assert.equal((await f.controller.reconcile(SESSION,ROW,second)).orderRefundedMinorAtReconciliation,'440');
  await f.controller.reconcile(SESSION,ROW,f.input);assert.deepEqual(f.records.get('rf_first'),first);
  const native=verifyCustomerRefundFinancialProof(f.native,BINDING,f.attempt,ORDER,'440'),selected=native.refunds.get(NATIVE);
  for(const prior of [
    [{amount_minor:'880',allocations:{lines:[],taxMinor:'0'}}],
    [{amount_minor:'100',allocations:{lines:[],taxMinor:'81'}}],
    [{amount_minor:'100',allocations:{lines:[{lineItemId:LINE,quantity:4}],taxMinor:'0'}}]
  ]) assert.throws(()=>verifyCustomerRefundFinancialAllocation(f.input,selected,native,prior),e=>e.code==='customer_refund_evidence_mismatch');
  assert.equal(f.calls.nativeWrites,0);
});
test('ambiguous native tax modes and mismatched inclusive/exclusive components fail closed without receipts',async()=>{
  for(const mode of [undefined,null,'true','false',0,1,{},[]]) {
    const f=taxModeFixture();if(mode===undefined)delete f.native.order.taxesIncluded;else f.native.order.taxesIncluded=mode;
    await assert.rejects(f.controller.reconcile(SESSION,ROW,f.input),e=>e.code==='customer_refund_evidence_mismatch');
    assert.equal(f.records.size,0);assert.equal(f.calls.nativeWrites,0);
  }
  for(const inclusive of [true,false]) {
    const f=taxModeFixture({inclusive,shipping:100,shippingTax:20});f.native.order.taxesIncluded=!inclusive;
    await assert.rejects(f.controller.reconcile(SESSION,ROW,f.input),e=>e.code==='customer_refund_evidence_mismatch');
    assert.equal(f.records.size,0);assert.equal(f.calls.nativeWrites,0);
  }
  const f=taxModeFixture();await assert.rejects(f.controller.reconcile(SESSION,ROW,{...f.input,goodsMinor:'220',taxMinor:'0'}));
  assert.equal(f.records.size,0);assert.equal(f.calls.nativeWrites,0);
});
test('inclusive native amount/tax/line/shipping/restock evidence remains independent and rejects negative components',async()=>{
  const mutations=[
    f=>{f.native.order.refunds[0].refundLineItems.nodes[0].subtotalSet=SET('2.21');},
    f=>{f.native.order.refunds[0].refundLineItems.nodes[0].totalTaxSet=SET('0.21');},
    f=>{f.native.order.refunds[0].refundShippingLines.nodes[0].subtotalAmountSet=SET('1.21');},
    f=>{f.native.order.refunds[0].refundShippingLines.nodes[0].taxAmountSet=SET('0.21');},
    f=>{f.native.order.refunds[0].refundLineItems.nodes[0].quantity=2;},
    f=>{f.native.order.refunds[0].refundLineItems.nodes[0].restocked=true;},
    f=>{f.native.order.refunds[0].refundShippingLines.pageInfo.hasNextPage=true;},
    f=>{f.native.order.transactions[1].amountSet=SET('3.41');},
    f=>{f.native.order.transactions[0].manualPaymentGateway=false;},
    f=>{f.native.order.refunds[0].refundLineItems.nodes[0].subtotalSet.presentmentMoney.amount='2.21';}
  ];
  for(const mutate of mutations) {
    const f=taxModeFixture({shipping:100,shippingTax:20});mutate(f);
    await assert.rejects(f.controller.reconcile(SESSION,ROW,f.input));assert.equal(f.records.size,0);assert.equal(f.calls.nativeWrites,0);
  }
  for(const kind of ['line','shipping']) {
    const f=taxModeFixture({shipping:100,shippingTax:20}),r=f.native.order.refunds[0];
    if(kind==='line') {
      r.refundLineItems.nodes[0].subtotalSet=SET('0.10');r.refundLineItems.nodes[0].totalTaxSet=SET('0.20');
      r.refundLineItems.nodes.push({...structuredClone(r.refundLineItems.nodes[0]),subtotalSet:SET('2.30'),totalTaxSet:SET('0.00')});
      f.input.lines[0].quantity=2;
    } else {
      r.refundShippingLines.nodes[0].subtotalAmountSet=SET('0.10');
      r.refundShippingLines.nodes.push({id:'gid://shopify/RefundShippingLine/71',subtotalAmountSet:SET('1.10'),taxAmountSet:SET('0.00')});
    }
    await assert.rejects(f.controller.reconcile(SESSION,ROW,f.input),e=>e.code==='customer_refund_evidence_mismatch');
    assert.equal(f.records.size,0);assert.equal(f.calls.nativeWrites,0);
  }
});
test('changing native tax mode between independent reads fails even when both modes have zero tax',async()=>{
  for(const zeroTax of [false,true]) {
    const f=zeroTax?taxModeFixture({lineTax:0,orderTax:0}):taxModeFixture();
    const own=f.shopify.withCustomerRefundOwnership;
    f.shopify.withCustomerRefundOwnership=(binding,intent,work)=>own(binding,intent,native=>work({...native,read:async(...args)=>{
      if(f.calls.reads===1)f.native.order.taxesIncluded=false;return native.read(...args);
    }}));
    await assert.rejects(f.controller.reconcile(SESSION,ROW,f.input),e=>e.code==='customer_refund_evidence_mismatch');
    assert.equal(f.records.size,0);assert.equal(f.calls.nativeWrites,0);
  }
});
test('posting suggestion and existing proof share exact inclusive/exclusive component normalization without mutating evidence',()=>{
  for(const inclusive of [true,false]) {
    const f=taxModeFixture({inclusive,shipping:100,shippingTax:20}),before=structuredClone(f.native);
    const native=verifyCustomerRefundFinancialProof(f.native,BINDING,f.attempt,ORDER,f.payment().refunded_amount.amount.replace('.',''));
    const selected=native.refunds.get(NATIVE),allocations=Object.fromEntries(['lines','goodsMinor','taxMinor','shippingMinor','otherMinor'].map(k=>[k,f.input[k]]));
    assert.deepEqual(verifyCustomerRefundPostedAllocation(allocations,selected,native),allocations);assert.deepEqual(f.native,before);
    const suggestion=structuredClone(native);suggestion.refunds=new Map();suggestion.order.subtotalPriceSet=SET(inclusive?'9.00':'8.00');
    suggestion.order.totalShippingPriceSet=SET('2.00');suggestion.order.suggestedRefund={
      refundLineItems:structuredClone(selected.refund.refundLineItems.nodes),shipping:{amountSet:SET(inclusive?'1.20':'1.00'),taxSet:SET('0.20')},
      totalTaxSet:SET('0.40'),amountSet:SET('3.40'),maximumRefundableSet:SET('10.00')};
    assert.deepEqual(customerRefundPostingAllocation(allocations,{amountMinor:'340'},suggestion),allocations);
    const wrong=structuredClone(native);wrong.order.taxesIncluded=!inclusive;
    assert.throws(()=>verifyCustomerRefundPostedAllocation(allocations,selected,wrong),e=>e.code==='customer_refund_evidence_mismatch');
    for(const mode of [undefined,null,'true']) {
      const ambiguous=structuredClone(native);ambiguous.order.taxesIncluded=mode;
      assert.throws(()=>verifyCustomerRefundPostedAllocation(allocations,selected,ambiguous),e=>e.code==='customer_refund_evidence_mismatch');
    }
  }
});

test('construction is inert, default gates disabled, no public customer self-refund bypass',async()=>{
  assert.equal(isCustomerRefundPublicPath('/api/shopper/refunds'),false);
  assert.equal(isCustomerRefundMerchantPath(`/api/stores/${STORE}/customer-refunds/reconcile`),true);
  assert.equal(isCustomerRefundMerchantPath(`/api/stores/${STORE}/customer-refunds/sync`),true);
  let reads=0;const c=createCustomerRefunds({pool:{query:async()=>{reads++;throw Error('no schema');}}});assert.equal(reads,0);
  assert.equal(c.configured,false);assert.equal(c.nativeMutationSupported,false);
  await assert.rejects(c.reconcile(SESSION,ROW,body()),e=>e.code==='customer_refunds_unavailable');
  const f=fixture({disabled:true});await assert.rejects(f.controller.inspect(SESSION,ROW,{attemptId:ATTEMPT}));assert.equal(f.calls.captures,0);
});
test('inspection updates only existing cumulative fee ledger, preserves earned fees and never claims Shopify monetary sync',async()=>{
  const f=fixture();const before=[f.attempt.fee_minor,f.attempt.actual_fee_minor,f.attempt.basis_points,f.fee.lifetime_minor,f.fee.earned_basis_points];
  const r=await f.controller.inspect(SESSION,ROW,{attemptId:ATTEMPT});assert.equal(r.refundedMinor,'200');assert.equal(r.nativeFinancialPostingVerified,false);
  assert.equal(r.nativeMutationSupported,false);assert.equal(f.calls.nativeWrites,0);assert.equal(f.records.size,0);assert.equal(f.calls.reads,0);
  assert.deepEqual([f.attempt.fee_minor,f.attempt.actual_fee_minor,f.attempt.basis_points,f.fee.lifetime_minor,f.fee.earned_basis_points],before);
});
test('independently existing monetary refund totals reconcile to immutable local receipt; replay is read-only',async()=>{
  const f=fixture(), before=structuredClone(f.native);const first=await f.controller.reconcile(SESSION,ROW,body());
  assert.equal(first.state,'recorded');assert.equal(first.amountMinor,'200');assert.equal(first.orderRefundedMinorAtReconciliation,'200');
  assert.equal(first.nativeFinancialPostingVerified,true);assert.equal(first.verification,'independently_read_existing_financial_record');
  assert.equal(first.moneyMovement,false);assert.equal(f.calls.nativeWrites,0);assert.equal(f.calls.singleReads,2);assert.equal(f.records.size,1);
  const receipt=structuredClone(f.records.get('rf_first'));assert.deepEqual(await f.controller.reconcile(SESSION,ROW,body()),first);
  assert.deepEqual(f.records.get('rf_first'),receipt);assert.deepEqual(f.native,before);assert.equal(f.calls.unlocks,2);assert.equal(f.calls.released,2);
  const list=await f.controller.list(SESSION,ROW);assert.equal(list.items.length,1);assert.equal(list.available,false);
  assert.ok(!JSON.stringify(list).includes('receipt_hash'));assert.equal(f.calls.sql.some(s=>/UPDATE mulch_customer|INSERT INTO mulch_customer_refunds\(/.test(s)),false);
});
test('multiple partial refunds bound native and local cumulative totals, then old receipt remains unchanged',async()=>{
  const f=fixture();await f.controller.reconcile(SESSION,ROW,body());const old=structuredClone(f.records.get('rf_first'));
  f.rawRefunds.push(refund('rf_second','3.00'));f.addNative('gid://shopify/Refund/51','3.00');
  const r=await f.controller.reconcile(SESSION,ROW,body('rf_second','300','gid://shopify/Refund/51'));
  assert.equal(r.state,'recorded');assert.equal(r.orderRefundedMinorAtReconciliation,'500');assert.equal(f.attempt.refunded_minor,'500');
  await f.controller.reconcile(SESSION,ROW,body());assert.deepEqual(f.records.get('rf_first'),old);assert.equal(f.calls.nativeWrites,0);
});
test('full original amount and exact mixed goods/tax/shipping money reconcile without financial or stock mutation',async()=>{
  const full=fixture({noNative:true});full.rawRefunds[0]=refund('rf_first','10.00');full.addNative(NATIVE,'10.00');
  const complete=await full.controller.reconcile(SESSION,ROW,body('rf_first','1000'));
  assert.equal(complete.orderRefundedMinorAtReconciliation,'1000');assert.equal(full.native.order.netPaymentSet.shopMoney.amount,'0.00');
  const mixed=fixture(), r=mixed.native.order.refunds[0];r.refundLineItems.nodes[0].subtotalSet=SET('1.00');
  r.refundLineItems.nodes[0].totalTaxSet=SET('0.20');
  r.refundShippingLines.nodes.push({id:'gid://shopify/RefundShippingLine/70',subtotalAmountSet:SET('0.50'),taxAmountSet:SET('0.30')});
  const recorded=await mixed.controller.reconcile(SESSION,ROW,{...body(),goodsMinor:'100',taxMinor:'50',shippingMinor:'50'});
  assert.deepEqual(recorded.allocations,{lines:[{lineItemId:LINE,quantity:1}],goodsMinor:'100',taxMinor:'50',shippingMinor:'50',otherMinor:'0'});
  assert.equal(full.calls.nativeWrites,0);assert.equal(mixed.calls.nativeWrites,0);
});
test('no native ID, absent native refund or zero-money legacy record fails closed without fake sync or write',async()=>{
  for(const f of [fixture(),fixture({noNative:true}),fixture({zeroNative:true})]) {
    const input=f.native.order.refunds.length&&!f.native.order.refunds[0].transactions.nodes.length?body():f.native.order.refunds.length?Object.fromEntries(Object.entries(body()).filter(([k])=>k!=='shopifyRefundId')):body();
    const r=await f.controller.reconcile(SESSION,ROW,input);assert.equal(r.state,'blocked');assert.equal(r.issue,'native_financial_evidence_required');
    assert.equal(r.nativeFinancialPostingVerified,false);assert.ok(r.message.includes('may initiate another refund'));assert.equal(f.records.size,0);assert.equal(f.calls.nativeWrites,0);
  }
});
test('legacy unresolved mutation marker never replays; previously recorded zero-money items remain review-only',async()=>{
  const f=fixture();f.legacy.set('rf_first',{refund_id:'rf_first',attempt_id:ATTEMPT,store_id:STORE,amount_minor:'200',currency:'usd',allocations:body().lines,
    state:'unknown',issue:'native_outcome_unknown',write_started_at:NOW});
  let r=await f.controller.reconcile(SESSION,ROW,body());assert.equal(r.state,'blocked');assert.equal(r.issue,'legacy_native_outcome_unresolved');assert.equal(f.records.size,0);
  f.legacy.get('rf_first').state='recorded';r=await f.controller.list(SESSION,ROW);assert.equal(r.legacyItems[0].state,'review');assert.equal(r.legacyItems[0].nativeFinancialPostingVerified,false);
  assert.equal(f.calls.nativeWrites,0);
});
test('lost local receipt acknowledgment recovers by read, never reissues native or financial mutation',async()=>{
  const f=fixture({lostReceipt:true});await assert.rejects(f.controller.reconcile(SESSION,ROW,body()),e=>e.code==='customer_refunds_unavailable');
  assert.equal(f.records.size,1);const receipt=structuredClone(f.records.get('rf_first'));
  assert.equal((await f.controller.reconcile(SESSION,ROW,body())).state,'recorded');assert.deepEqual(f.records.get('rf_first'),receipt);
  assert.equal(f.calls.sql.filter(s=>s.startsWith('INSERT INTO mulch_customer_refund_reconciliations')).length,1);assert.equal(f.calls.nativeWrites,0);
});
test('changed immutable allocation/native identity and native receipt tampering cannot replay',async()=>{
  const f=fixture();await f.controller.reconcile(SESSION,ROW,body());
  for(const patch of [{goodsMinor:'100',otherMinor:'100'},{shopifyRefundId:'gid://shopify/Refund/999'},
    {lines:[{lineItemId:LINE,quantity:2}]},{orderId:'gid://shopify/Order/999'},{inventoryPolicy:'restock'}]) {
    const run=()=>f.controller.reconcile(SESSION,ROW,{...body(),...patch});
    if(patch.shopifyRefundId)assert.equal((await run()).state,'blocked');else await assert.rejects(run());
  }
  f.records.get('rf_first').receipt.orderRefundedMinor='1';await assert.rejects(f.controller.reconcile(SESSION,ROW,body()),e=>e.code==='customer_refund_evidence_mismatch');
  assert.equal(f.calls.nativeWrites,0);
});
test('Shopify original payment, currency, exact cumulative totals, parent and successful manual-gateway proof are mandatory',async()=>{
  const mutations=[n=>{n.order.transactions[0].authorizationCode='pay_other';},n=>{n.order.transactions[0].gateway='manual';},
    n=>{n.order.transactions[0].manualPaymentGateway=false;},n=>{delete n.order.transactions[0].manualPaymentGateway;},
    n=>{n.order.transactions[1].status='PENDING';n.order.refunds[0].transactions.nodes[0].status='PENDING';},
    n=>{n.order.transactions[1].parentTransaction.id='gid://shopify/OrderTransaction/999';n.order.refunds[0].transactions.nodes[0].parentTransaction.id='gid://shopify/OrderTransaction/999';},
    n=>{n.order.totalRefundedSet=SET('3.00');},n=>{n.order.netPaymentSet=SET('7.00');},n=>{n.order.totalReceivedSet=SET('9.00');},
    n=>{n.order.totalRefundedSet.presentmentMoney.currencyCode='EUR';},n=>{n.order.transactionsCount.precision='AT_LEAST';},
    n=>{n.order.transactions.push(structuredClone(n.order.transactions[1]));n.order.transactionsCount.count++;},
    n=>{n.order.refunds[0].transactions.pageInfo.hasNextPage=true;},n=>{n.order.refunds[0].order.id='gid://shopify/Order/999';},
    n=>{n.shop.plan.partnerDevelopment=true;},n=>{n.order.customAttributes.push(n.order.customAttributes[0]);},
    n=>{n.order.lineItems.pageInfo.hasNextPage=true;},n=>{n.order.transactions[1].amountSet=SET('2.01');},
    n=>{n.order.refunds.push(structuredClone(n.order.refunds[0]));}];
  for(const mutate of mutations){const f=fixture();mutate(f.native);await assert.rejects(f.controller.reconcile(SESSION,ROW,body()));assert.equal(f.records.size,0);assert.equal(f.calls.nativeWrites,0);}
});
test('native money/tax/shipping allocations and no inventory restock policy are independently checked',async()=>{
  for(const patch of [{lines:[{lineItemId:LINE,quantity:5}]},{lines:[{lineItemId:'gid://shopify/LineItem/999',quantity:1}]},
    {goodsMinor:'0',taxMinor:'200'},{goodsMinor:'0',shippingMinor:'200'}]) {
    const f=fixture();await assert.rejects(f.controller.reconcile(SESSION,ROW,{...body(),...patch}));assert.equal(f.records.size,0);
  }
  for(const mutate of [r=>{r.refundLineItems.nodes[0].restockType='RETURN';},r=>{r.refundLineItems.nodes[0].restocked=true;},
    r=>{r.refundLineItems.pageInfo.hasNextPage=true;},r=>{r.refundShippingLines.pageInfo.hasNextPage=true;},
    r=>{r.refundLineItems.nodes[0].subtotalSet=SET('1.00');}]) {
    const f=fixture();mutate(f.native.order.refunds[0]);await assert.rejects(f.controller.reconcile(SESSION,ROW,body()));assert.equal(f.calls.nativeWrites,0);
  }
});
test('Whop pending, network RDR, foreign payment/account, FX and original amount mismatch fail closed',async()=>{
  for(const mutate of [r=>{r.status='pending';},r=>{r.visa_rdr=true;},r=>{r.account_id='biz_foreign';},r=>{r.payment_id='pay_foreign';},
    r=>{r.amount.currency='eur';},r=>{r.original_amount=MONEY('2.01');}]) {
    const f=fixture();mutate(f.rawRefunds[0]);await assert.rejects(f.controller.reconcile(SESSION,ROW,body()));assert.equal(f.calls.nativeWrites,0);assert.equal(f.records.size,0);
  }
});
test('missing schema, owner, paid-order grant and original tenant/child binding fail before native writes',async()=>{
  for(const f of [fixture({schema:false}),fixture({missingGrant:true}),fixture({disabled:true})])await assert.rejects(f.controller.reconcile(SESSION,ROW,body()));
  for(const mutate of [f=>f.setDenyOwner(),f=>{f.account.account_id='biz_foreign';},f=>{f.originalOrder.owner_id=STORE;}]) {
    const f=fixture();mutate(f);await assert.rejects(f.controller.reconcile(SESSION,ROW,body()));assert.equal(f.calls.nativeWrites,0);
  }
});
test('native or Whop evidence changes between reads cannot create a receipt',async()=>{
  const f=fixture({afterRead:(n,count)=>{if(count===2)n.order.refunds[0].refundLineItems.nodes[0].quantity=2;}});
  await assert.rejects(f.controller.reconcile(SESSION,ROW,body()));assert.equal(f.records.size,0);assert.equal(f.calls.nativeWrites,0);
  const g=fixture();const read=g.provider.refund;g.provider.refund=async id=>{const v=await read(id);if(g.calls.singleReads===2)v.updated_at='2026-01-02T12:00:00Z';return v;};
  // Updated timestamp isn't part of immutable financial truth. Amount and processedAt are.
  g.provider.refund=async id=>{const v=await read(id);if(g.calls.singleReads===2)v.provider_created_at='2026-01-02T12:00:00Z';return v;};
  await assert.rejects(g.controller.reconcile(SESSION,ROW,body()));assert.equal(g.records.size,0);
});
test('busy attempt lock never calls provider; trusted events never attribute or issue native refund',async()=>{
  const f=fixture({busy:true});f.provider.payment=async()=>assert.fail('must not read');assert.equal((await f.controller.reconcile(SESSION,ROW,body())).state,'pending');
  const g=fixture();const r=await g.controller.reconcileEvent({attemptId:ATTEMPT,storeId:STORE,paymentId:BINDING.paymentId,accountId:BINDING.accountId});
  assert.equal(r.refundedMinor,'200');assert.equal(r.nativeWrite,false);assert.equal(g.calls.reads,0);assert.equal(g.records.size,0);
  await assert.rejects(g.controller.reconcileEvent({attemptId:ATTEMPT,storeId:STORE,paymentId:'pay_foreign',accountId:BINDING.accountId}));
});
test('cumulative truth rejects incomplete list, conflicting duplicates and numeric/non-string money',()=>{
  const f=fixture();assert.throws(()=>verifyCustomerRefundTruth(BINDING,f.attempt,f.payment(),[]));
  assert.throws(()=>verifyCustomerRefundTruth(BINDING,f.attempt,f.payment(),[f.rawRefunds[0],refund('rf_first','2.01')]));
  const p=f.payment();p.total.amount=10;assert.throws(()=>verifyCustomerRefundTruth(BINDING,f.attempt,p,f.rawRefunds));
  assert.equal(verifyCustomerRefundTruth(BINDING,f.attempt,f.payment(),[...f.rawRefunds,...f.rawRefunds]).refundedMinor,'200');
  assert.throws(()=>verifyCustomerRefundFinancialProof(f.native,BINDING,f.attempt,ORDER,'100'));
});
test('Whop reader remains GET-only, officially pinned and bounded',async()=>{
  const seen=[], f=fixture(), key='isolated-test-only-provider-key';
  const env={WHOP_ENVIRONMENT:'production',WHOP_PLATFORM_ACCOUNT_ID:MERCHANT_WHOP_PARENT,WHOP_API_KEY:key};
  const reader=new CustomerRefundWhopReader(env,async(url,options)=>{seen.push({url,options});
    const v=url.includes('/refunds?')?{data:f.rawRefunds,page_info:{has_next_page:false,end_cursor:null}}:url.includes('/refunds/')?f.rawRefunds[0]:f.payment();
    return new Response(JSON.stringify(v),{status:200,headers:{'content-type':'application/json'}});});
  await reader.payment(BINDING.paymentId,Date.now()+1000);await reader.refund('rf_first',Date.now()+1000);await reader.refunds(BINDING.paymentId,BINDING.accountId,Date.now()+1000);
  assert.deepEqual(seen.map(x=>x.options.headers['Api-Version-Date']),['2026-12-07','2026-12-09-1','2026-12-08-5']);
  assert.ok(seen.every(x=>x.options.method==='GET'&&x.options.redirect==='error'&&!x.options.body));
  await assert.rejects(reader.refund('../accounts',Date.now()+1000));await assert.rejects(reader.refundRead('/accounts','2026-12-07',Date.now()+1000));
  await assert.rejects(reader.refundRead('/refunds?payment_id=pay_fixture&account_id=biz_childfixture&first=100&extra=1','2026-12-08-5',Date.now()+1000));
  assert.equal(seen.length,3);
  const bad=new CustomerRefundWhopReader({...env,MULCH_BILLING_API_KEY:key},()=>assert.fail('no network'));assert.equal(bad.configured,false);
  await assert.rejects(bad.payment(BINDING.paymentId,Date.now()+1000));
  const repeated=new CustomerRefundWhopReader(env,async()=>new Response(JSON.stringify({data:[],page_info:{has_next_page:true,end_cursor:'same'}})));
  await assert.rejects(repeated.refunds(BINDING.paymentId,BINDING.accountId,Date.now()+1000),e=>e.code==='customer_refund_evidence_mismatch');
});
test('retired native recorder fails precisely and never touches any injected mutation transport',async()=>{
  let touched=0;const recorder=createCustomerRefundNativeRecorder({graphql:()=>{touched++;},checkOwnership:()=>{touched++;}});
  for(const transactions of [[],[{orderId:ORDER,parentId:SALE,kind:'REFUND',gateway:'Whop',amount:'2.00'}]])
    await assert.rejects(recorder.recordExternalRefund({input:{orderId:ORDER,transactions}}),e=>e.code==='customer_refund_native_financial_posting_unsupported');
  assert.equal(touched,0);
});
test('default adapter executes existing real connection read API, confines scope and invalidates leaked closure',async()=>{
  const f=fixture();let wrappers=0,reads=0,leaked;
  const shopify={withPaidOrderOwnership:async(bound,work)=>{wrappers++;assert.deepEqual(bound,BINDING);
    return work({shop:ROW.shop_domain,shopId:SHOP,deadline:Date.now()+20000,read:async(query,variables)=>{reads++;assert.equal(query,CUSTOMER_REFUND_ORDER_QUERY);assert.deepEqual(variables,{id:ORDER});return structuredClone(f.native);},
      createOrder:()=>assert.fail('No financial/native write permitted')});}};
  const env={MULCH_CUSTOMER_REFUND_RECONCILIATION_ENABLED:'true'};
  const adapter=createCustomerRefundShopifyAdapter({pool:f.pool,models:f.models,shopify,env,transport:{graphql:()=>assert.fail('Transport seam must not exist')}});
  const intent={actorId:OWNER,confirmed:true,refundId:'rf_first',orderId:ORDER,inventoryPolicy:'no_restock',moneyMovement:false};
  const r=await adapter.withCustomerRefundOwnership(BINDING,intent,async native=>{leaked=native;
    assert.equal(Object.hasOwn(native,'accessToken'),false);assert.equal(Object.hasOwn(native,'recordExternalRefund'),false);
    await assert.rejects(native.read('query Arbitrary {}',{id:ORDER}));return native.read(CUSTOMER_REFUND_ORDER_QUERY,{id:ORDER});});
  assert.deepEqual(r,f.native);assert.equal(wrappers,1);assert.equal(reads,1);
  await assert.rejects(leaked.read(CUSTOMER_REFUND_ORDER_QUERY,{id:ORDER}));assert.equal(reads,1);
  await assert.rejects(adapter.withCustomerRefundOwnership(BINDING,{...intent,actorId:STORE},()=>assert.fail('not owned')));
  f.setDenyOwner();await assert.rejects(adapter.withCustomerRefundOwnership(BINDING,intent,n=>n.read(CUSTOMER_REFUND_ORDER_QUERY,{id:ORDER})));
});
test('loopback handler requires protected context and sanitizes failures, no query bypass',async()=>{
  const f=fixture(), server=createServer(async(req,res)=>{try{await f.controller.handle(req,res,new URL(req.url,'http://local'),
    req.headers['x-test-owner']==='yes'?{session:SESSION,row:ROW}:{});}catch(e){errorResponse(res,e);}});
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));const base=`http://127.0.0.1:${server.address().port}/api/stores/${STORE}/customer-refunds`;
  try {
    let r=await fetch(base);assert.equal(r.status,401);
    r=await fetch(`${base}/reconcile`,{method:'POST',headers:{'Content-Type':'application/json','x-test-owner':'yes'},body:JSON.stringify(body())});
    assert.equal(r.status,200);assert.equal((await r.json()).state,'recorded');
    r=await fetch(`${base}?anything=1`,{headers:{'x-test-owner':'yes'}});assert.equal(r.status,400);
    f.provider.payment=async()=>{throw Error('SECRET_PROVIDER_TOKEN SQL password');};
    r=await fetch(`${base}/inspect`,{method:'POST',headers:{'Content-Type':'application/json','x-test-owner':'yes'},body:JSON.stringify({attemptId:ATTEMPT})});
    assert.equal(r.status,503);assert.ok(!(await r.text()).includes('SECRET'));assert.equal(f.calls.nativeWrites,0);
  } finally {server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}
});
test('new migration is append-only, cumulative bounded and leaves all old money/order receipts untouched',async()=>{
  const sql=await readFile(new URL('../migrations/023_customer_refund_reconciliation.sql',import.meta.url),'utf8');
  assert.ok(sql.includes('CREATE TABLE IF NOT EXISTS mulch_customer_refund_reconciliations'));assert.ok(sql.includes('ON CONFLICT(version) DO NOTHING'));
  assert.ok(sql.includes("TG_OP <> 'INSERT'"));assert.ok(sql.includes('FOR UPDATE'));assert.ok(sql.includes('prior+NEW.amount_minor > original.gross_minor'));
  assert.ok(sql.includes('UNIQUE(shop_id,shopify_refund_id)'));assert.ok(sql.includes('IS TRUE'));
  assert.ok(!/\b(?:GRANT|DELETE FROM|TRUNCATE|DROP TABLE|ALTER TABLE mulch_fee|ALTER TABLE mulch_customer_refunds)\b/i.test(sql.replace(/--[^\n]*/g,'')));
});
test('automated order sync validates owner confirmation, surfaces no_refund_found, and reports already-recorded refunds without requiring manual refund IDs',async()=>{
  const f=fixture();
  const origQuery=f.pool.query;
  f.pool.query=async(sql,args=[])=>{
    if(sql.includes('mulch_customer_refund_posting_intents')&&sql.includes('to_regclass'))return {rows:[{intents:'table',receipts:'table'}]};
    if(sql.includes('version=27'))return {rows:[{version:27}]};
    if(sql.includes('UNION SELECT refund_id FROM mulch_customer_refund_reconciliations'))return {rows:[...f.records.keys()].map(refund_id=>({refund_id}))};
    return origQuery(sql,args);
  };
  await assert.rejects(f.controller.sync(SESSION,ROW,{attemptId:ATTEMPT,confirmed:false,inventoryPolicy:'no_restock'}),e=>e.code==='customer_refund_intent_required');
  const origStoreRow=f.models.storeRow;
  f.models.storeRow=async()=>({...structuredClone(ROW),plan:'standard'});
  await assert.rejects(f.controller.sync(SESSION,ROW,{attemptId:ATTEMPT,confirmed:true,inventoryPolicy:'no_restock'}),e=>e.code==='premium_required');
  f.models.storeRow=origStoreRow;
  f.rawRefunds.length=0;
  const empty=await f.controller.sync(SESSION,ROW,{attemptId:ATTEMPT,confirmed:true,inventoryPolicy:'no_restock'});
  assert.equal(empty.state,'no_refund_found');assert.deepEqual(empty.refunds,[]);assert.equal(f.calls.nativeWrites,0);
  f.rawRefunds.push(refund('rf_first','2.00'));
  await f.controller.reconcile(SESSION,ROW,body());
  const done=await f.controller.sync(SESSION,ROW,{attemptId:ATTEMPT,confirmed:true,inventoryPolicy:'no_restock'});
  assert.equal(done.state,'recorded');assert.equal(done.alreadyRecorded,true);assert.equal(done.refunds[0].refundId,'rf_first');
  assert.equal(f.calls.nativeWrites,0);
});
