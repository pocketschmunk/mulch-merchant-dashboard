import test from 'node:test';
import assert from 'node:assert/strict';
import { createCustomerRefunds } from '../src/customer-refunds.js';
import { customerRefundCommandAllocation, CUSTOMER_REFUND_POSTING_QUERY, customerRefundReference } from '../src/customer-refunds-provider.js';
import { MERCHANT_WHOP_PARENT } from '../src/merchant-whop.js';

// Entirely synthetic: in-memory SQL/provider mocks, no HTTP, credentials or DB.
// These fixtures prove local command contracts, not live native acceptance.
const STORE='11111111-1111-4111-8111-111111111111', OWNER='22222222-2222-4222-8222-222222222222';
const CHECKOUT='33333333-3333-4333-8333-333333333333', ATTEMPT='44444444-4444-4444-8444-444444444444';
const SHOP='gid://shopify/Shop/10', ORDER='gid://shopify/Order/20', A='gid://shopify/LineItem/30', B='gid://shopify/LineItem/31';
const SALE='gid://shopify/OrderTransaction/40', REFUND='gid://shopify/Refund/50', NOW='2026-01-01T12:00:00.000Z';
const clone=value=>structuredClone(value);
const decimal=value=>{const n=BigInt(value);return `${n/100n}.${String(n%100n).padStart(2,'0')}`;};
const set=n=>({shopMoney:{amount:decimal(n),currencyCode:'USD'},presentmentMoney:{amount:decimal(n),currencyCode:'USD'}});
const money=n=>({amount:decimal(n),currency:'usd',decimals:2,display_decimals:2});
const allocation=()=>({lines:[{lineItemId:B,quantity:2},{lineItemId:A,quantity:1}],goodsMinor:'600',taxMinor:'60',shippingMinor:'0',otherMinor:'0'});
const sorted=()=>({...allocation(),lines:[{lineItemId:A,quantity:1},{lineItemId:B,quantity:2}]});
const allocationKeys=['lines','goodsMinor','taxMinor','shippingMinor','otherMinor'];

function fixture({inclusive=false,loss}={}) {
  const binding={checkoutId:CHECKOUT,attemptId:ATTEMPT,paymentId:'pay_commandfixture',storeId:STORE,ownerId:OWNER,
    shopDomain:'refund-command-fixture.myshopify.com',shopId:SHOP,accountId:'biz_commandfixture'};
  const session={user:{id:OWNER}},row={id:STORE,owner_id:OWNER,shop_domain:binding.shopDomain,consent:true,plan:'premium'};
  const attempt={id:ATTEMPT,store_id:STORE,payment_id:binding.paymentId,quote_id:'pq_commandfixture',
    command_key:`mulch-checkout-${CHECKOUT}`,order_reference:`mulch-checkout:${CHECKOUT}`,request_hash:'a'.repeat(64),
    gross_minor:'1000',tax_minor:'100',refunded_minor:'0',counted_at:NOW,fee_minor:'28',actual_fee_minor:'28',basis_points:280};
  const checkout={id:CHECKOUT,store_id:STORE,owner_id:OWNER,provider:'whop',environment:'production',parent_account_id:MERCHANT_WHOP_PARENT,
    account_id:binding.accountId,shop_id:SHOP,product_id:'prod_commandfixture',gross_minor:'1000',tax_minor:'100',command_hash:'a'.repeat(64)};
  const originalOrder={checkout_id:CHECKOUT,attempt_id:ATTEMPT,payment_id:binding.paymentId,store_id:STORE,owner_id:OWNER,
    account_id:binding.accountId,shop_id:SHOP,shop_domain:binding.shopDomain,shopify_order_id:ORDER,state:'recorded'};
  const fee={id:STORE,merchant_id:OWNER,shop_domain:binding.shopDomain,account_id:binding.accountId,product_id:checkout.product_id,
    lifetime_minor:'5000000',earned_basis_points:150};
  const account={store_id:STORE,owner_id:OWNER,parent_account_id:MERCHANT_WHOP_PARENT,external_id:`mulch-store:${STORE}`,
    shop_domain:binding.shopDomain,shop_id:SHOP,account_id:binding.accountId,state:'bound'};
  const refund={id:'rf_commandfixture',payment_id:binding.paymentId,account_id:binding.accountId,status:'succeeded',amount:money(660),
    original_amount:money(660),visa_rdr:false,created_at:NOW,updated_at:NOW,provider_created_at:NOW};
  const native={shop:{id:SHOP,myshopifyDomain:binding.shopDomain,plan:{partnerDevelopment:false}},order:{id:ORDER,taxesIncluded:inclusive,
    test:false,cancelledAt:null,currencyCode:'USD',presentmentCurrencyCode:'USD',sourceIdentifier:`mulch-checkout:${CHECKOUT}`,
    tags:[`mulch-checkout-${CHECKOUT}`],customAttributes:Object.entries({mulch_checkout_id:CHECKOUT,mulch_attempt_id:ATTEMPT,
      mulch_payment_id:binding.paymentId,mulch_store_id:STORE,mulch_account_id:binding.accountId,mulch_shop_id:SHOP}).map(([key,value])=>({key,value})),
    totalPriceSet:set(1000),totalTaxSet:set(100),totalReceivedSet:set(1000),totalRefundedSet:set(0),netPaymentSet:set(1000),
    subtotalPriceSet:set(inclusive?900:800),totalShippingPriceSet:set(100),
    transactions:[{id:SALE,kind:'SALE',status:'SUCCESS',gateway:'Whop',authorizationCode:binding.paymentId,manualPaymentGateway:true,
      test:false,amountSet:set(1000),parentTransaction:null}],transactionsCount:{count:1,precision:'EXACT'},
    lineItems:{pageInfo:{hasNextPage:false},nodes:[{id:A,quantity:4},{id:B,quantity:4}]},refunds:[]}};
  const intents=new Map(),receipts=new Map(),calls={writes:0,reads:0,intentInserts:0,receiptInserts:0,releases:0};
  let lost=false;
  const client={async query(sql,args=[]) {
    if(sql.includes('to_regclass'))return {rows:[{refunds:'table',financial:'table',migrations:'table',intents:'table',receipts:'table'}]};
    if(sql.includes('mulch_schema_migrations'))return {rows:sql.includes('version=27')?[{version:27}]:[{version:14},{version:23}]};
    if(sql.includes('pg_try_advisory_lock'))return {rows:[{locked:true}]};
    if(sql.includes('pg_advisory_unlock'))return {rows:[]};
    if(sql.startsWith('SELECT * FROM mulch_customer_refund_posting_intents'))return {rows:intents.has(args[0])?[clone(intents.get(args[0]))]:[]};
    if(sql.startsWith('SELECT * FROM mulch_customer_refund_posting_receipts'))return {rows:receipts.has(args[0])?[clone(receipts.get(args[0]))]:[]};
    if(sql.includes('SELECT i.refund_id'))return {rows:[...intents.values()].filter(i=>!receipts.has(i.refund_id)).map(i=>({refund_id:i.refund_id}))};
    if(sql.startsWith('SELECT * FROM mulch_customer_refund_reconciliations')||sql.startsWith('SELECT * FROM mulch_customer_refunds'))return {rows:[]};
    if(sql.startsWith('INSERT INTO mulch_customer_refund_posting_intents')) {
      calls.intentInserts++;
      const [refund_id,attempt_id,checkout_id,payment_id,store_id,owner_id,account_id,shop_id,shop_domain,shopify_order_id,
        original_transaction_id,amount_minor,reference,intent_hash,command,component_limits]=args;
      assert.equal(intents.has(refund_id),false,'no second intent insert on replay');
      const saved={refund_id,attempt_id,checkout_id,payment_id,store_id,owner_id,account_id,shop_id,shop_domain,shopify_order_id,
        original_transaction_id,amount_minor,reference,intent_hash,command:JSON.parse(command),component_limits:JSON.parse(component_limits),write_started_at:NOW};
      intents.set(refund_id,saved);
      if(loss==='intent'&&!lost){lost=true;throw Error('Synthetic lost intent ACK');}
      return {rows:[clone(saved)]};
    }
    if(sql.startsWith('INSERT INTO mulch_customer_refund_posting_receipts')) {
      calls.receiptInserts++;
      const [refund_id,shop_id,shopify_refund_id,receipt,receipt_hash]=args;
      assert.equal(receipts.has(refund_id),false,'no second receipt insert on replay');
      receipts.set(refund_id,{refund_id,shop_id,shopify_refund_id,receipt:JSON.parse(receipt),receipt_hash,recorded_at:NOW});
      if(loss==='receipt'&&!lost){lost=true;throw Error('Synthetic lost receipt ACK');}
      return {rows:[]};
    }
    for(const [table,value] of [['mulch_shopper_orders',originalOrder],['mulch_shopper_checkouts',checkout],['mulch_fee_attempts',attempt],
      ['mulch_app_stores',row],['mulch_fee_stores',fee],['mulch_merchant_whop_accounts',account]])if(sql.includes(`FROM ${table}`))return {rows:[clone(value)]};
    assert.fail(`Unexpected synthetic query: ${sql}`);
  },release(){calls.releases++;}};
  const pool={query:client.query,connect:async()=>client};
  const models={storeRow:async(id,store)=>{assert.equal(id,OWNER);assert.equal(store,STORE);return clone(row);},
    fees:{repository:{capture:async(id,total)=>{assert.equal(id,ATTEMPT);assert.ok(BigInt(total)>=BigInt(attempt.refunded_minor));attempt.refunded_minor=total;return clone(attempt);}}}};
  const provider={configured:true,refunds:async()=>[clone(refund)],refund:async id=>{assert.equal(id,refund.id);return clone(refund);},
    payment:async id=>{assert.equal(id,binding.paymentId);return {id,account_id:binding.accountId,status:'paid',quote_id:attempt.quote_id,paid_at:NOW,
      total:money(1000),presentment_total:money(1000),amount_charged:money(1000),refunded_amount:money(660),presentment_refunded_amount:money(660)};}};
  const nativeLines=lines=>lines.map(l=>({lineItem:{id:l.lineItemId},quantity:l.quantity,restockType:'NO_RESTOCK',restocked:false,
    subtotalSet:set(l.quantity*(inclusive?220:200)),totalTaxSet:set(l.quantity*20)}));
  const shopify={withCustomerRefundOwnership:async(bound,intent,work)=>{
    assert.deepEqual(bound,binding);assert.equal(intent.actorId,OWNER);assert.equal(intent.moneyMovement,false);assert.equal(intent.inventoryPolicy,'no_restock');
    return work({shop:binding.shopDomain,shopId:SHOP,deadline:Date.now()+20000,read:async(query,variables)=>{
      calls.reads++;assert.equal(query,CUSTOMER_REFUND_POSTING_QUERY);assert.equal(variables.id,ORDER);
      const result=clone(native),qty=variables.lines.reduce((sum,l)=>sum+l.quantity,0);
      result.order.suggestedRefund={amountSet:set(qty*220),totalTaxSet:set(qty*20),maximumRefundableSet:set(1000n-BigInt(native.order.totalRefundedSet.shopMoney.amount.replace('.',''))),
        refundLineItems:nativeLines(variables.lines),shipping:{amountSet:set(0),taxSet:set(0)}};
      return result;
    },recordExternalRefund:async command=>{
      calls.writes++;assert.deepEqual(command.binding,binding);assert.deepEqual(command.allocations,sorted());
      assert.deepEqual(command.payload.input.refundLineItems,sorted().lines.map(l=>({...l,restockType:'NO_RESTOCK'})));
      assert.equal(command.payload.input.notify,false);assert.equal(command.payload.input.allowOverRefunding,false);
      assert.deepEqual(command.payload.input.transactions,[{orderId:ORDER,parentId:SALE,kind:'REFUND',gateway:'Whop',amount:'6.60'}]);
      assert.equal(command.payload.input.note,customerRefundReference(binding,refund.id));
      if(loss==='before')throw Error('Synthetic lost outcome before commit');
      if(loss==='rejected')return {rejected:true};
      const transaction={id:'gid://shopify/OrderTransaction/60',kind:'REFUND',status:'SUCCESS',gateway:'Whop',authorizationCode:null,
        manualPaymentGateway:true,test:false,amountSet:set(660),parentTransaction:{id:SALE}};
      native.order.transactions.push(transaction);native.order.transactionsCount.count++;
      native.order.refunds.push({id:REFUND,note:command.payload.input.note,order:{id:ORDER},totalRefundedSet:set(660),
        transactions:{pageInfo:{hasNextPage:false},nodes:[clone(transaction)]},refundLineItems:{pageInfo:{hasNextPage:false},nodes:nativeLines(command.allocations.lines)},
        refundShippingLines:{pageInfo:{hasNextPage:false},nodes:[]}});
      native.order.totalRefundedSet=set(660);native.order.netPaymentSet=set(340);
      if(loss==='after')throw Error('Synthetic lost ACK after native commit');
      return {refundId:REFUND};
    }});
  }};
  const controller=createCustomerRefunds({pool,models,provider,shopify,env:{MULCH_CUSTOMER_REFUND_RECONCILIATION_ENABLED:'true'}});
  const input={attemptId:ATTEMPT,refundId:refund.id,confirmed:true,inventoryPolicy:'no_restock',...allocation()};
  return {controller,session,row,input,intents,receipts,calls,native,refund,originals:[originalOrder,checkout,fee,account],
    post:(body=input)=>controller.post(session,row,body)};
}

function invalidInputs(input) {
  return [
    {...input,unexpected:true}, {...input,lines:null}, {...input,lines:[null]}, {...input,lines:[input.lines[0],input.lines[0]]},
    {...input,lines:[...input.lines,{lineItemId:A,quantity:1}]},
    ...[undefined,0,-1,1.5,'1',100001,Number.MAX_SAFE_INTEGER+1].map(quantity=>({...input,lines:[{lineItemId:A,quantity}]})),
    {...input,lines:[{lineItemId:'gid://shopify/LineItem/0',quantity:1}]},
    {...input,lines:[{...input.lines[0],restockType:'NO_RESTOCK'},input.lines[1]]},
    {...input,lines:[{...input.lines[0],ignored:'forged'},input.lines[1]]},
    {...input,lines:Array(2)}, {...input,lines:Array(101).fill({lineItemId:A,quantity:1})},
    ...[600,'0600','600.0','-1','9223372036854775808',null].map(goodsMinor=>({...input,goodsMinor})),
    {...input,goodsMinor:'601'}, {...input,otherMinor:undefined}
  ];
}

test('strict command normalization sorts copied lines only and preserves exact components/quantities',()=>{
  const input=allocation(),before=clone(input),value=customerRefundCommandAllocation(input,{amountMinor:'660'});
  assert.deepEqual(value,sorted());assert.deepEqual(input,before);assert.notEqual(value.lines,input.lines);
  assert.notEqual(value.lines[0],input.lines[1]);
  assert.deepEqual(customerRefundCommandAllocation({...input,lines:[...input.lines].reverse()},{amountMinor:'660'}),value);
  for(const bad of invalidInputs(input))assert.throws(()=>customerRefundCommandAllocation(bad,{amountMinor:'660'}));
});

test('multi-line first posting, identical unsorted and reordered replay keep one immutable intent/receipt/write in both tax modes',async()=>{
  for(const inclusive of [false,true]) {
    const f=fixture({inclusive}),requestBefore=clone(f.input),originalsBefore=clone(f.originals);
    const first=await f.post();assert.equal(first.state,'recorded');assert.equal(first.nativeFinancialPostingVerified,true);
    assert.deepEqual(first.allocations,sorted());assert.equal(f.calls.writes,1);
    const marker=clone([...f.intents.values()][0]),receipt=clone([...f.receipts.values()][0]),nativeBefore=clone(f.native);
    for(const body of [f.input,{...f.input,lines:[...f.input.lines].reverse()},
      {...f.input,lines:f.input.lines.map(l=>({quantity:l.quantity,lineItemId:l.lineItemId}))},
      Object.fromEntries(Object.entries(f.input).filter(([key])=>!allocationKeys.includes(key)))]) {
      const result=await f.post(body);assert.equal(result.state,'recorded');assert.deepEqual(result.allocations,first.allocations);
      assert.deepEqual([...f.intents.values()][0],marker);assert.deepEqual([...f.receipts.values()][0],receipt);
    }
    assert.equal(f.calls.writes,1);assert.equal(f.calls.intentInserts,1);assert.equal(f.calls.receiptInserts,1);
    assert.deepEqual(f.input,requestBefore);assert.deepEqual(f.originals,originalsBefore);assert.deepEqual(f.native,nativeBefore);
  }
});

test('multiline lost native/local ACK recovers by original reference only and never repeats an uncertain claim',async()=>{
  for(const loss of ['after','before','intent','receipt','rejected']) {
    const f=fixture({loss});
    if(['intent','receipt'].includes(loss))await assert.rejects(f.post(),e=>e.code==='customer_refunds_unavailable');
    else assert.equal((await f.post()).state,'unknown');
    const marker=clone([...f.intents.values()][0]);assert.ok(marker.write_started_at);
    const expected=['after','receipt'].includes(loss)?'recorded':'unknown';
    for(const body of [f.input,{...f.input,lines:[...f.input.lines].reverse()}]) {
      assert.equal((await f.post(body)).state,expected);assert.deepEqual([...f.intents.values()][0],marker);
    }
    assert.equal(f.calls.writes,loss==='intent'?0:1);assert.equal(f.calls.intentInserts,1);
    assert.equal(f.receipts.size,expected==='recorded'?1:0);
  }
});

test('malformed/duplicate/unknown and genuinely changed allocations cannot create or replay a posting',async()=>{
  const fresh=fixture();
  for(const bad of invalidInputs(fresh.input))await assert.rejects(fresh.post(bad));
  assert.equal(fresh.calls.writes,0);assert.equal(fresh.intents.size,0);assert.equal(fresh.receipts.size,0);
  for(const loss of [undefined,'before']) {
    const f=fixture({loss});await f.post();const marker=clone([...f.intents.values()][0]),receipt=clone([...f.receipts.values()]);
    for(const bad of [...invalidInputs(f.input),
      {...f.input,goodsMinor:'599',otherMinor:'1'}, {...f.input,taxMinor:'59',otherMinor:'1'},
      {...f.input,shippingMinor:'1',otherMinor:'0',goodsMinor:'599'},
      {...f.input,lines:[{lineItemId:A,quantity:2},{lineItemId:B,quantity:1}]},
      {...f.input,lines:[{lineItemId:A,quantity:1},{lineItemId:'gid://shopify/LineItem/32',quantity:2}]},
      {...f.input,paymentId:'pay_foreign'}, {...f.input,inventoryPolicy:'restock'}])await assert.rejects(f.post(bad));
    const incomplete={...f.input};delete incomplete.taxMinor;await assert.rejects(f.post(incomplete));
    assert.equal(f.calls.writes,1);assert.deepEqual([...f.intents.values()][0],marker);assert.deepEqual([...f.receipts.values()],receipt);
  }
});
