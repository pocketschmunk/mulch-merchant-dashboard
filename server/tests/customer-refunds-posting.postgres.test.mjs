import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer as netServer } from 'node:net';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { createAdminApiClient } from '@shopify/admin-api-client';
import { Repository } from '../../fee-service/src/repository.js';
import { createCustomerRefunds, CustomerRefundWhopReader } from '../src/customer-refunds.js';
import { createCustomerRefundNativeRecorder, CUSTOMER_REFUND_CREATE_MUTATION, CUSTOMER_REFUND_POSTING_QUERY,
  customerRefundReference } from '../src/customer-refunds-provider.js';
import { assertPaidOrderBinding } from '../src/shopify-paid-order-access.js';
import { errorResponse } from '../src/security.js';
import { MERCHANT_WHOP_PARENT } from '../src/merchant-whop.js';

// Every test owns a temporary cluster and synthetic HTTP responses. No environment
// DSN, credentials, production provider, engine replacement or native proof claim.
const BIN='/usr/lib/postgresql/16/bin', NOW='2026-01-01T12:00:00Z';
const decimal=n=>`${BigInt(n)/100n}.${String(BigInt(n)%100n).padStart(2,'0')}`;
const SET=n=>({shopMoney:{amount:decimal(n),currencyCode:'USD'},presentmentMoney:{amount:decimal(n),currencyCode:'USD'}});
const MONEY=n=>({amount:decimal(n),currency:'usd',decimals:2,display_decimals:2});
const clone=v=>structuredClone(v);
async function freePort() { const s=netServer();await new Promise(r=>s.listen(0,'127.0.0.1',r));const p=s.address().port;await new Promise(r=>s.close(r));return p; }
const schema=`CREATE TABLE mulch_schema_migrations(version integer PRIMARY KEY);
  CREATE TABLE mulch_users(id uuid PRIMARY KEY);
  CREATE TABLE mulch_app_stores(id uuid PRIMARY KEY,owner_id uuid,shop_domain text,consent boolean,plan text,paid boolean);
  CREATE TABLE mulch_fee_stores(id uuid PRIMARY KEY,merchant_id uuid,shop_domain text,account_id text,product_id text,lifetime_minor bigint,earned_basis_points integer,pending_attempt_id uuid,updated_at timestamptz);
  CREATE TABLE mulch_fee_attempts(id uuid PRIMARY KEY,store_id uuid,command_key text,request_hash text,order_reference text,payment_id text,quote_id text,gross_minor bigint,tax_minor bigint,refunded_minor bigint,counted_at timestamptz,fee_minor bigint,actual_fee_minor bigint,basis_points integer,status text,updated_at timestamptz);
  CREATE TABLE mulch_shopper_checkouts(id uuid PRIMARY KEY,store_id uuid,owner_id uuid,provider text,environment text,parent_account_id text,account_id text,product_id text,shop_id text,gross_minor bigint,tax_minor bigint,command_hash text);
  CREATE TABLE mulch_shopper_orders(checkout_id uuid PRIMARY KEY,attempt_id uuid,payment_id text,store_id uuid,owner_id uuid,account_id text,shop_id text,shop_domain text,shopify_order_id text,state text);
  CREATE TABLE mulch_merchant_whop_accounts(store_id uuid PRIMARY KEY,owner_id uuid,parent_account_id text,external_id text,shop_domain text,shop_id text,account_id text,state text);`;
let suffix=100;
async function fixture(pool,{amount=200,inclusive=false,multipleLines=false}={}) {
  const n=++suffix, store=randomUUID(),owner=randomUUID(),checkout=randomUUID(),attempt=randomUUID();
  const shop=`gid://shopify/Shop/${n}`,order=`gid://shopify/Order/${n}`,sale=`gid://shopify/OrderTransaction/${n}`,line=`gid://shopify/LineItem/${n}`;
  const binding={storeId:store,ownerId:owner,checkoutId:checkout,attemptId:attempt,shopId:shop,shopDomain:`fixture-${n}.myshopify.com`,paymentId:`pay_fixture${n}`,accountId:`biz_child${n}`};
  const session={user:{id:owner}},row={id:store,owner_id:owner,shop_domain:binding.shopDomain,consent:true,plan:'premium',paid:true};
  await pool.query('INSERT INTO mulch_users VALUES($1)',[owner]);
  await pool.query('INSERT INTO mulch_app_stores VALUES($1,$2,$3,true,\'premium\',true)',[store,owner,binding.shopDomain]);
  await pool.query(`INSERT INTO mulch_fee_stores VALUES($1,$2,$3,$4,'prod_fixture',5000000,150,NULL,now())`,[store,owner,binding.shopDomain,binding.accountId]);
  await pool.query(`INSERT INTO mulch_fee_attempts VALUES($1,$2,$3,$4,$5,$6,'pq_fixture',1000,100,0,$7,28,28,280,'succeeded',now())`,[attempt,store,`mulch-checkout-${checkout}`,'a'.repeat(64),`mulch-checkout:${checkout}`,binding.paymentId,NOW]);
  await pool.query(`INSERT INTO mulch_shopper_checkouts VALUES($1,$2,$3,'whop','production',$4,$5,'prod_fixture',$6,1000,100,$7)`,[checkout,store,owner,MERCHANT_WHOP_PARENT,binding.accountId,shop,'a'.repeat(64)]);
  await pool.query(`INSERT INTO mulch_shopper_orders VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'recorded')`,[checkout,attempt,binding.paymentId,store,owner,binding.accountId,shop,binding.shopDomain,order]);
  await pool.query(`INSERT INTO mulch_merchant_whop_accounts VALUES($1,$2,$3,$4,$5,$6,$7,'bound')`,[store,owner,MERCHANT_WHOP_PARENT,`mulch-store:${store}`,binding.shopDomain,shop,binding.accountId]);
  function refund(id,minor=amount) { return {id,payment_id:binding.paymentId,account_id:binding.accountId,status:'succeeded',amount:MONEY(minor),original_amount:MONEY(minor),visa_rdr:false,created_at:NOW,updated_at:NOW,provider_created_at:NOW}; }
  const refunds=[refund(`rf_fixture${n}`)],calls={whop:[],shopify:[],writes:0,checks:0},flags={};
  function payment() { const total=refunds.filter(r=>r.status==='succeeded').reduce((v,r)=>v+BigInt(r.amount.amount.replace('.','')),0n);
    return {id:binding.paymentId,account_id:binding.accountId,status:'paid',quote_id:'pq_fixture',paid_at:NOW,total:MONEY(1000),presentment_total:MONEY(1000),amount_charged:MONEY(1000),refunded_amount:MONEY(total),presentment_refunded_amount:MONEY(total)}; }
  const native={shop:{id:shop,myshopifyDomain:binding.shopDomain,plan:{partnerDevelopment:false}},order:{id:order,test:false,cancelledAt:null,currencyCode:'USD',presentmentCurrencyCode:'USD',taxesIncluded:inclusive,
    sourceIdentifier:`mulch-checkout:${checkout}`,tags:[`mulch-checkout-${checkout}`],customAttributes:Object.entries({mulch_checkout_id:checkout,mulch_attempt_id:attempt,mulch_payment_id:binding.paymentId,mulch_store_id:store,mulch_account_id:binding.accountId,mulch_shop_id:shop}).map(([key,value])=>({key,value})),
    totalPriceSet:SET(1000),totalTaxSet:SET(100),totalReceivedSet:SET(1000),totalRefundedSet:SET(0),netPaymentSet:SET(1000),subtotalPriceSet:SET(inclusive?900:800),totalShippingPriceSet:SET(100),
    transactions:[{id:sale,kind:'SALE',status:'SUCCESS',gateway:'Whop',authorizationCode:binding.paymentId,manualPaymentGateway:true,test:false,amountSet:SET(1000),parentTransaction:null}],transactionsCount:{count:1,precision:'EXACT'},lineItems:{pageInfo:{hasNextPage:false},nodes:[{id:line,quantity:4}]},refunds:[]}};
  if(multipleLines)native.order.lineItems.nodes.push({id:`gid://shopify/LineItem/${n}1`,quantity:4});
  const models={storeRow:async(id,s)=>{const r=(await pool.query('SELECT * FROM mulch_app_stores WHERE id=$1 AND owner_id=$2 AND paid=true',[s,id])).rows[0];if(!r)throw Error('Synthetic paid ownership denied');return r;},fees:{repository:new Repository(pool)}};
  const check=async()=>{calls.checks++;await assertPaidOrderBinding(pool,binding);await models.storeRow(owner,store);};
  function suggest(variables) {
    const selected=variables.lines??[];const qty=selected.reduce((v,l)=>v+l.quantity,0),goods=qty*200,tax=qty*20,shipping=Number(variables.shipping)*100,st=shipping?(inclusive?Math.round(shipping/5):20):0;
    const result=clone(native);
    result.order.suggestedRefund={amountSet:SET(goods+tax+shipping+(inclusive?0:st)),totalTaxSet:SET(tax+st),maximumRefundableSet:SET(1000-Number(native.order.totalRefundedSet.shopMoney.amount)*100),
      refundLineItems:selected.map(l=>({lineItem:{id:l.lineItemId},quantity:l.quantity,restockType:'NO_RESTOCK',restocked:false,subtotalSet:SET(l.quantity*(inclusive?220:200)),totalTaxSet:SET(l.quantity*20)})),shipping:{amountSet:SET(shipping),taxSet:SET(st)}};
    return result;
  }
  function addNative(input,id=`gid://shopify/Refund/${n*100+native.order.refunds.length}`) {
    const tx={id:`gid://shopify/OrderTransaction/${n*100+native.order.refunds.length}`,kind:'REFUND',status:'SUCCESS',gateway:'Whop',authorizationCode:null,manualPaymentGateway:true,test:false,amountSet:SET(input.transactions[0].amount.replace('.','')),parentTransaction:{id:sale}};
    const shipping=input.shipping?Number(input.shipping.amount)*100:0;
    const record={id,note:input.note,order:{id:order},totalRefundedSet:clone(tx.amountSet),transactions:{pageInfo:{hasNextPage:false},nodes:[clone(tx)]},refundLineItems:{pageInfo:{hasNextPage:false},nodes:input.refundLineItems.map(l=>({lineItem:{id:l.lineItemId},quantity:l.quantity,restockType:l.restockType,restocked:false,subtotalSet:SET(l.quantity*(inclusive?220:200)),totalTaxSet:SET(l.quantity*20)}))},refundShippingLines:{pageInfo:{hasNextPage:false},nodes:shipping?[{id:`gid://shopify/RefundShippingLine/${n}`,subtotalAmountSet:SET(shipping),taxAmountSet:SET(20)}]:[]}};
    native.order.transactions.push(tx);native.order.refunds.push(record);native.order.transactionsCount.count++;
    const total=native.order.refunds.reduce((v,r)=>v+BigInt(r.totalRefundedSet.shopMoney.amount.replace('.','')),0n);native.order.totalRefundedSet=SET(total);native.order.netPaymentSet=SET(1000n-total);return id;
  }
  const fetcher=async(url,options)=>{
    assert.equal(url,`https://${binding.shopDomain}/admin/api/2026-10/graphql.json`);assert.equal(options.method,'POST');assert.equal(options.redirect,'error');
    assert.equal(new Headers(options.headers).get('X-Shopify-Access-Token'),'synthetic-offline-token');
    const body=JSON.parse(options.body);calls.shopify.push(clone(body));
    if(body.query===CUSTOMER_REFUND_CREATE_MUTATION) {
      calls.writes++;assert.equal(body.variables.input.notify,false);assert.equal(body.variables.input.allowOverRefunding,false);
      assert.equal(body.variables.input.transactions.length,1);assert.deepEqual(body.variables.input.transactions[0],{orderId:order,parentId:sale,kind:'REFUND',gateway:'Whop',amount:decimal(amount)});
      assert.match(body.variables.key,/^[a-f0-9]{64}$/);assert.ok(body.variables.input.refundLineItems.every(l=>l.restockType==='NO_RESTOCK'&&!l.locationId));
      if(flags.reject)return response({refundCreate:{refund:null,userErrors:[{field:['input'],message:'SYNTHETIC_PRIVATE_ERROR'}]}});
      if(flags.lostBefore)throw Error('Synthetic lost before native commit');
      const id=addNative(body.variables.input);if(flags.tamper)flags.tamper(native);if(flags.lostAfter)throw Error('Synthetic lost after native commit');
      return response({refundCreate:{refund:{id},userErrors:[]}});
    }
    assert.equal(body.query,CUSTOMER_REFUND_POSTING_QUERY);if(flags.beforeRead)await flags.beforeRead(native,calls.shopify.length);
    return response(suggest(body.variables));
  };
  function response(data) { return new Response(JSON.stringify({data}),{status:200,headers:{'content-type':'application/json','x-shopify-api-version':'2026-10'}}); }
  const sdk=createAdminApiClient({storeDomain:binding.shopDomain,apiVersion:'2026-10',accessToken:'synthetic-offline-token',retries:0,logger:()=>{},customFetchApi:(url,o)=>fetcher(url,{...o,redirect:'error'})});
  const shopify={withPaidOrderOwnership:async(bound,work)=>{
    assert.deepEqual(bound,binding);await check();const deadline=Date.now()+24000;
    return work({shop:binding.shopDomain,shopId:shop,deadline,read:async(query,variables)=>{await check();const r=await sdk.request(query,{variables,retries:0});assert.ok(!r.errors);await check();return r.data;},
      recordExternalRefund:command=>createCustomerRefundNativeRecorder({shop:binding.shopDomain,accessToken:'synthetic-offline-token',deadline,checkOwnership:check,fetcher}).recordExternalRefund(command)});
  }};
  const env={MULCH_CUSTOMER_REFUND_RECONCILIATION_ENABLED:'true',WHOP_ENVIRONMENT:'production',WHOP_PLATFORM_ACCOUNT_ID:MERCHANT_WHOP_PARENT,WHOP_API_KEY:'synthetic-shopper-key'};
  const reader=new CustomerRefundWhopReader(env,async(url,options)=>{
    calls.whop.push({url,method:options.method,version:options.headers['Api-Version-Date']});assert.equal(options.method,'GET');assert.equal(options.body,undefined);
    const u=new URL(url),data=u.pathname.includes('/payments/')?payment():u.pathname.includes('/refunds/')?refunds.find(r=>u.pathname.endsWith(`/${r.id}`)):{data:refunds,page_info:{has_next_page:false,end_cursor:null}};
    return new Response(JSON.stringify(data),{status:200,headers:{'content-type':'application/json'}});
  });
  const controller=createCustomerRefunds({pool,models,provider:reader,shopify,env});
  const input={attemptId:attempt,refundId:refunds[0].id,confirmed:true,inventoryPolicy:'no_restock'};
  return {pool,controller,binding,session,row,native,refunds,calls,flags,input,refund,addNative,reader,models,shopify,
    post:()=>controller.post(session,row,input),event:()=>controller.postEvent({attemptId:attempt,storeId:store,paymentId:binding.paymentId,accountId:binding.accountId}),
    intent:async()=> (await pool.query('SELECT * FROM mulch_customer_refund_posting_intents WHERE refund_id=$1',[input.refundId])).rows[0],
    receipt:async()=> (await pool.query('SELECT * FROM mulch_customer_refund_posting_receipts WHERE refund_id=$1',[input.refundId])).rows[0]};
}

test('isolated PG: concrete monetary refund posting and permanent one-write contracts',{timeout:60000},async t=>{
  const directory=await mkdtemp(join(tmpdir(),'mulch-refund-posting-pg-')),data=join(directory,'data'),port=await freePort();let running=false,pool;
  try {
    execFileSync(`${BIN}/initdb`,['-D',data,'--auth=trust','--no-locale','--encoding=UTF8'],{stdio:'pipe'});
    execFileSync(`${BIN}/pg_ctl`,['-D',data,'-l',join(directory,'postgres.log'),'-o',`-h 127.0.0.1 -p ${port} -k ${directory}`,'-w','start'],{stdio:'pipe'});running=true;
    pool=new pg.Pool({host:'127.0.0.1',port,user:'ubuntu',database:'postgres',max:8,connectionTimeoutMillis:2000});
    await pool.query(schema);
    for(const file of ['014_customer_refunds.sql','023_customer_refund_reconciliation.sql','027_customer_refund_posting.sql'])await pool.query(await readFile(new URL(`../migrations/${file}`,import.meta.url),'utf8'));
    await t.test('additive migration is idempotent and native marker/receipt indexes exist',async()=>{
      await pool.query(await readFile(new URL('../migrations/027_customer_refund_posting.sql',import.meta.url),'utf8'));
      assert.deepEqual((await pool.query('SELECT version FROM mulch_schema_migrations ORDER BY version')).rows,[{version:14},{version:23},{version:27}]);
      const indexes=(await pool.query("SELECT indexdef FROM pg_indexes WHERE tablename LIKE 'mulch_customer_refund_posting_%'")).rows.map(r=>r.indexdef).join('\n');
      assert.match(indexes,/UNIQUE.*shop_id, reference/);assert.match(indexes,/UNIQUE.*shop_id, shopify_refund_id/);
    });
    await t.test('automatic monetary-only posting executes SDK native mutation once and reads exact money proof; fee engine unchanged',async()=>{
      const f=await fixture(pool);const before=(await pool.query('SELECT fee_minor,actual_fee_minor,basis_points FROM mulch_fee_attempts WHERE id=$1',[f.binding.attemptId])).rows[0];
      const r=await f.event();assert.equal(r.state,'recorded');assert.equal(r.nativeFinancialPostingVerified,true);assert.equal(f.calls.writes,1);
      assert.deepEqual(r.items[0].allocations,{lines:[],goodsMinor:'0',taxMinor:'0',shippingMinor:'0',otherMinor:'200'});
      const intent=await f.intent(),receipt=await f.receipt();assert.ok(intent.write_started_at);assert.equal(receipt.receipt.moneyMovement,false);assert.equal(receipt.receipt.nativeMutation,true);
      assert.equal(receipt.receipt.transactions[0].parentId,intent.original_transaction_id);assert.equal(receipt.receipt.transactions[0].manualPaymentGateway,true);
      assert.equal((await pool.query('SELECT refunded_minor FROM mulch_fee_attempts WHERE id=$1',[f.binding.attemptId])).rows[0].refunded_minor,'200');
      assert.deepEqual((await pool.query('SELECT fee_minor,actual_fee_minor,basis_points FROM mulch_fee_attempts WHERE id=$1',[f.binding.attemptId])).rows[0],before);
      assert.equal((await pool.query('SELECT lifetime_minor,earned_basis_points FROM mulch_fee_stores WHERE id=$1',[f.binding.storeId])).rows[0].lifetime_minor,'5000000');
      assert.ok(f.calls.whop.every(r=>r.method==='GET'));assert.ok(!JSON.stringify(receipt).includes('synthetic-offline-token'));
      await f.event();assert.equal(f.calls.writes,1);assert.deepEqual(await f.intent(),intent);assert.deepEqual(await f.receipt(),receipt);
    });
    await t.test('explicit owner quantity/goods/tax allocation matches native calculation with NO_RESTOCK and no notification',async()=>{
      const f=await fixture(pool,{amount:220});Object.assign(f.input,{lines:[{lineItemId:f.native.order.lineItems.nodes[0].id,quantity:1}],goodsMinor:'200',taxMinor:'20',shippingMinor:'0',otherMinor:'0'});
      const r=await f.post();assert.equal(r.state,'recorded');assert.equal(r.nativeFinancialPostingVerified,true);assert.equal(f.calls.writes,1);
      assert.equal((await f.receipt()).receipt.allocations.taxMinor,'20');await f.post();assert.equal(f.calls.writes,1);
      await assert.rejects(f.controller.post(f.session,f.row,{...f.input,goodsMinor:'100',otherMinor:'100'}));assert.equal(f.calls.writes,1);
    });
    await t.test('unsorted multiline first request and identical/reversed replay keep the same immutable command and one native write',async()=>{
      for(const inclusive of [false,true]) {
        const f=await fixture(pool,{amount:660,inclusive,multipleLines:true});
        const [a,b]=f.native.order.lineItems.nodes;
        Object.assign(f.input,{lines:[{lineItemId:b.id,quantity:2},{lineItemId:a.id,quantity:1}],goodsMinor:'600',taxMinor:'60',shippingMinor:'0',otherMinor:'0'});
        const request=clone(f.input),original=(await pool.query('SELECT * FROM mulch_shopper_orders WHERE attempt_id=$1',[f.binding.attemptId])).rows[0];
        const first=await f.post();assert.equal(first.state,'recorded');assert.equal(first.nativeFinancialPostingVerified,true);
        assert.deepEqual(first.allocations.lines,[{lineItemId:a.id,quantity:1},{lineItemId:b.id,quantity:2}]);
        const marker=await f.intent(),receipt=await f.receipt();
        for(const input of [f.input,{...f.input,lines:[...f.input.lines].reverse()}]) {
          const r=await f.controller.post(f.session,f.row,input);assert.equal(r.state,'recorded');assert.deepEqual(r.allocations,first.allocations);
          assert.deepEqual(await f.intent(),marker);assert.deepEqual(await f.receipt(),receipt);
        }
        assert.equal(f.calls.writes,1);assert.deepEqual(f.input,request);
        assert.deepEqual((await pool.query('SELECT * FROM mulch_shopper_orders WHERE attempt_id=$1',[f.binding.attemptId])).rows[0],original);
        assert.equal(receipt.receipt.transactions[0].parentId,marker.original_transaction_id);
        assert.equal(receipt.receipt.moneyMovement,false);assert.equal(receipt.receipt.inventoryMutation,false);
      }
    });
    await t.test('multiline lost native and real-DB intent/receipt ACKs recover by reordered reference reads without repost',async()=>{
      for(const loss of ['lostAfter','lostBefore','intent','receipt']) {
        let lost=true;
        const table=loss==='intent'?'mulch_customer_refund_posting_intents':loss==='receipt'?'mulch_customer_refund_posting_receipts':null;
        const wrapped=table?{query:pool.query.bind(pool),connect:async()=>{const c=await pool.connect();return {release:c.release.bind(c),query:async(sql,args)=>{
          const r=await c.query(sql,args);if(lost&&sql.startsWith(`INSERT INTO ${table}(`)){lost=false;throw Error('Synthetic multiline lost ACK after real PG commit');}return r;
        }};}}:pool;
        const f=await fixture(wrapped,{amount:660,multipleLines:true}),[a,b]=f.native.order.lineItems.nodes;
        Object.assign(f.input,{lines:[{lineItemId:b.id,quantity:2},{lineItemId:a.id,quantity:1}],goodsMinor:'600',taxMinor:'60',shippingMinor:'0',otherMinor:'0'});
        if(table)await assert.rejects(f.post(),e=>e.code==='customer_refunds_unavailable');
        else {f.flags[loss]=true;assert.equal((await f.post()).state,'unknown');f.flags[loss]=false;}
        const marker=await f.intent();assert.ok(marker.write_started_at);
        const expected=['lostAfter','receipt'].includes(loss)?'recorded':'unknown';
        for(const input of [f.input,{...f.input,lines:[...f.input.lines].reverse()}]) {
          assert.equal((await f.controller.post(f.session,f.row,input)).state,expected);assert.deepEqual(await f.intent(),marker);
        }
        assert.equal(f.calls.writes,loss==='intent'?0:1);
        if(expected==='unknown')assert.equal(await f.receipt(),undefined);else assert.equal((await f.receipt()).receipt.nativeFinancialPostingVerified,true);
      }
    });
    await t.test('multiline malformed/duplicate/unknown or changed components/quantities reject before first claim and on replay',async()=>{
      for(const claimed of [false,true]) {
        const f=await fixture(pool,{amount:660,multipleLines:true}),[a,b]=f.native.order.lineItems.nodes;
        Object.assign(f.input,{lines:[{lineItemId:b.id,quantity:2},{lineItemId:a.id,quantity:1}],goodsMinor:'600',taxMinor:'60',shippingMinor:'0',otherMinor:'0'});
        if(claimed)await f.post();const marker=await f.intent(),receipt=await f.receipt();
        for(const patch of [
          {lines:null},{lines:[null]},{lines:[f.input.lines[0],f.input.lines[0]]},
          {lines:[{...f.input.lines[0],quantity:'2'},f.input.lines[1]]},{lines:[{...f.input.lines[0],quantity:0},f.input.lines[1]]},
          {lines:[{...f.input.lines[0],ignored:'forged'},f.input.lines[1]]},{goodsMinor:600},{goodsMinor:'0600'},
          {goodsMinor:'599',otherMinor:'1'},{taxMinor:'59',otherMinor:'1'},{shippingMinor:'1',goodsMinor:'599'},
          ...(claimed?[{lines:[{lineItemId:a.id,quantity:2},{lineItemId:b.id,quantity:1}]}]:[]),{unexpected:true}
        ])await assert.rejects(f.controller.post(f.session,f.row,{...f.input,...patch}));
        const incomplete={...f.input};delete incomplete.otherMinor;await assert.rejects(f.controller.post(f.session,f.row,incomplete));
        assert.equal(f.calls.writes,claimed?1:0);assert.deepEqual(await f.intent(),marker);assert.deepEqual(await f.receipt(),receipt);
      }
    });
    await t.test('full gross and multiple partial native monetary postings preserve original identity and immutable earlier receipts',async()=>{
      const full=await fixture(pool,{amount:1000});assert.equal((await full.post()).state,'recorded');assert.equal(full.native.order.netPaymentSet.shopMoney.amount,'0.00');
      const f=await fixture(pool);await f.post();const old=await f.receipt(),marker=await f.intent();
      f.refunds.push(f.refund(`rf_second${suffix}`,200));const r=await f.event();assert.equal(r.items.length,1);assert.equal(r.items[0].nativeFinancialPostingVerified,true);
      assert.equal(f.calls.writes,2);assert.equal(f.native.order.totalRefundedSet.shopMoney.amount,'4.00');assert.deepEqual(await f.intent(),marker);assert.deepEqual(await f.receipt(),old);
      const list=await f.controller.list(f.session,f.row);assert.equal(list.postingItems.length,2);assert.equal(list.postingConfigured,true);assert.ok(list.postingItems.every(r=>r.nativeFinancialPostingVerified));
    });
    await t.test('native shipping and shipping tax are posted exactly within original shipping/tax bounds',async()=>{
      const f=await fixture(pool,{amount:120});Object.assign(f.input,{lines:[],goodsMinor:'0',taxMinor:'20',shippingMinor:'100',otherMinor:'0'});
      assert.equal((await f.post()).nativeFinancialPostingVerified,true);assert.equal(f.calls.writes,1);
      const input=f.calls.shopify.find(c=>c.query===CUSTOMER_REFUND_CREATE_MUTATION).variables.input;assert.deepEqual(input.shipping,{amount:'1.00'});
      assert.equal((await f.receipt()).receipt.allocations.taxMinor,'20');
    });
    await t.test('inclusive tax allocation is independently normalized without duplicate tax',async()=>{
      const f=await fixture(pool,{amount:220,inclusive:true});Object.assign(f.input,{lines:[{lineItemId:f.native.order.lineItems.nodes[0].id,quantity:1}],goodsMinor:'200',taxMinor:'20',shippingMinor:'0',otherMinor:'0'});
      const r=await f.post();assert.equal(r.state,'recorded');assert.equal((await f.receipt()).receipt.amountMinor,'220');
    });
    await t.test('inclusive shipping uses a second exact native calculation, never an approximate monetary posting',async()=>{
      const f=await fixture(pool,{amount:100,inclusive:true});Object.assign(f.input,{lines:[],goodsMinor:'0',taxMinor:'20',shippingMinor:'80',otherMinor:'0'});
      assert.equal((await f.post()).state,'recorded');assert.equal(f.calls.writes,1);
      assert.deepEqual(f.calls.shopify.find(c=>c.query===CUSTOMER_REFUND_CREATE_MUTATION).variables.input.shipping,{amount:'1.00'});
      const receipt=await f.receipt();assert.deepEqual(receipt.receipt.allocations,{lines:[],goodsMinor:'0',taxMinor:'20',shippingMinor:'80',otherMinor:'0'});
      await f.post();assert.equal(f.calls.writes,1);assert.deepEqual(await f.receipt(),receipt);
    });
    await t.test('lost native acknowledgment after commit gets only reference reads on replay',async()=>{
      const f=await fixture(pool);f.flags.lostAfter=true;const r=await f.post();assert.equal(r.state,'unknown');assert.equal(r.nativeFinancialPostingVerified,false);
      const marker=await f.intent();assert.ok(marker.write_started_at);assert.equal(await f.receipt(),undefined);
      f.flags.lostAfter=false;assert.equal((await f.post()).state,'recorded');assert.equal(f.calls.writes,1);assert.deepEqual(await f.intent(),marker);
    });
    await t.test('lost native outcome before commit never retries even after configuration/error changes',async()=>{
      const f=await fixture(pool);f.flags.lostBefore=true;assert.equal((await f.post()).state,'unknown');const marker=await f.intent();f.flags.lostBefore=false;
      for(let i=0;i<3;i++){const r=await f.post();assert.equal(r.state,'unknown');assert.equal(r.nativeFinancialPostingVerified,false);}
      assert.equal(f.calls.writes,1);assert.deepEqual(await f.intent(),marker);assert.equal(await f.receipt(),undefined);
      f.refunds.push(f.refund(`rf_later${suffix}`,100));const later=await f.controller.post(f.session,f.row,{...f.input,refundId:f.refunds[1].id});
      assert.equal(later.issue,'earlier_posting_outcome_unresolved');assert.equal(f.calls.writes,1);
    });
    await t.test('definite native rejection is sanitized and consumes one-write claim permanently',async()=>{
      const f=await fixture(pool);f.flags.reject=true;const r=await f.post();assert.equal(r.issue,'native_rejected');assert.ok(!JSON.stringify(r).includes('PRIVATE_ERROR'));
      f.flags.reject=false;assert.equal((await f.post()).state,'unknown');assert.equal(f.calls.writes,1);
    });
    await t.test('lost real-DB intent acknowledgment cannot issue a native write; receipt acknowledgment recovers by read only',async()=>{
      for(const table of ['mulch_customer_refund_posting_intents','mulch_customer_refund_posting_receipts']) {
        let lost=true;
        const wrapped={query:pool.query.bind(pool),connect:async()=>{const c=await pool.connect();return {release:c.release.bind(c),query:async(sql,args)=>{const r=await c.query(sql,args);
          if(lost&&sql.startsWith(`INSERT INTO ${table}(`)){lost=false;throw Error('Synthetic acknowledgment lost AFTER real PG commit');}return r;}};}};
        const f=await fixture(wrapped);await assert.rejects(f.post(),e=>e.code==='customer_refunds_unavailable');const intent=await f.intent();assert.ok(intent.write_started_at);
        const result=await f.post();assert.equal(f.calls.writes,table.endsWith('intents')?0:1);assert.equal(result.state,table.endsWith('intents')?'unknown':'recorded');assert.deepEqual(await f.intent(),intent);
      }
    });
    await t.test('lookup by deterministic exact reference precedes mutation and imports existing financial proof without write',async()=>{
      const f=await fixture(pool);f.addNative({note:customerRefundReference(f.binding,f.input.refundId),refundLineItems:[],transactions:[{amount:'2.00'}]});
      const r=await f.post();assert.equal(r.state,'recorded');assert.equal(f.calls.writes,0);assert.equal(r.nativeFinancialPostingVerified,true);
    });
    await t.test('missing/false original manual gateway, payment identity, test shop, currency and cumulative totals fail before claim or write',async()=>{
      for(const mutate of [n=>{n.order.transactions[0].manualPaymentGateway=false;},n=>{delete n.order.transactions[0].manualPaymentGateway;},n=>{n.order.transactions[0].authorizationCode='pay_foreign';},n=>{n.order.transactions[0].gateway='manual';},n=>{n.shop.plan.partnerDevelopment=true;},n=>{n.order.currencyCode='EUR';},n=>{n.order.totalReceivedSet=SET(999);}]) {
        const f=await fixture(pool);mutate(f.native);await assert.rejects(f.post());assert.equal(f.calls.writes,0);assert.equal(await f.intent(),undefined);
      }
    });
    await t.test('foreign/network/pending Whop refunds and wrong trusted event binding never post',async()=>{
      for(const mutate of [r=>{r.visa_rdr=true;},r=>{r.account_id='biz_foreign';},r=>{r.payment_id='pay_foreign';},r=>{r.status='pending';},r=>{r.original_amount=MONEY(201);},r=>{r.amount.currency='eur';}]) {
        const f=await fixture(pool);mutate(f.refunds[0]);await assert.rejects(f.post());assert.equal(f.calls.writes,0);assert.equal(await f.intent(),undefined);
      }
      const f=await fixture(pool);await assert.rejects(f.controller.postEvent({attemptId:f.binding.attemptId,storeId:f.binding.storeId,paymentId:'pay_foreign',accountId:f.binding.accountId}));assert.equal(f.calls.writes,0);
    });
    await t.test('owner/child binding changes between verification and write cannot create native write or receipt',async()=>{
      const f=await fixture(pool);f.flags.beforeRead=async(n,count)=>{if(count===2)await pool.query('UPDATE mulch_merchant_whop_accounts SET account_id=\'biz_foreign\' WHERE store_id=$1',[f.binding.storeId]);};
      await assert.rejects(f.post());assert.equal(f.calls.writes,0);assert.equal(await f.intent(),undefined);
    });
    await t.test('unsafe native refund parent/manual/status/currency and zero monetary result remain false after mutation',async()=>{
      for(const mutate of [n=>{n.order.transactions[1].parentTransaction.id='gid://shopify/OrderTransaction/999';n.order.refunds[0].transactions.nodes[0].parentTransaction.id='gid://shopify/OrderTransaction/999';},n=>{n.order.transactions[1].manualPaymentGateway=false;n.order.refunds[0].transactions.nodes[0].manualPaymentGateway=false;},n=>{n.order.transactions[1].status='PENDING';n.order.refunds[0].transactions.nodes[0].status='PENDING';},n=>{n.order.totalRefundedSet=SET(0);}]) {
        const f=await fixture(pool);f.flags.tamper=mutate;const r=await f.post();assert.equal(r.nativeFinancialPostingVerified,false);assert.equal(f.calls.writes,1);assert.equal(await f.receipt(),undefined);
        await assert.rejects(f.post());assert.equal(f.calls.writes,1);
      }
    });
    await t.test('bounds check actual native calculated goods/tax/shipping and quantities before any posting claim',async()=>{
      for(const patch of [{lines:[],goodsMinor:'200',taxMinor:'0',shippingMinor:'0',otherMinor:'0'},
        {lines:[],goodsMinor:'0',taxMinor:'200',shippingMinor:'0',otherMinor:'0'},
        {lines:[],goodsMinor:'0',taxMinor:'0',shippingMinor:'200',otherMinor:'0'},
        {lines:[{lineItemId:'gid://shopify/LineItem/999',quantity:1}],goodsMinor:'200',taxMinor:'0',shippingMinor:'0',otherMinor:'0'}]) {
        const f=await fixture(pool);await assert.rejects(f.controller.post(f.session,f.row,{...f.input,...patch}));assert.equal(f.calls.writes,0);assert.equal(await f.intent(),undefined);
      }
    });
    await t.test('real DB prohibits intent/marker/receipt resets, deletions, identity reassignment and native double assignment',async()=>{
      const f=await fixture(pool);await f.post();const marker=await f.intent(),receipt=await f.receipt();
      for(const q of ['UPDATE mulch_customer_refund_posting_intents SET write_started_at=clock_timestamp() WHERE refund_id=$1','UPDATE mulch_customer_refund_posting_intents SET owner_id=\'00000000-0000-4000-8000-000000000001\' WHERE refund_id=$1','DELETE FROM mulch_customer_refund_posting_intents WHERE refund_id=$1','UPDATE mulch_customer_refund_posting_receipts SET receipt=\'{}\' WHERE refund_id=$1','DELETE FROM mulch_customer_refund_posting_receipts WHERE refund_id=$1'])await assert.rejects(pool.query(q,[f.input.refundId]),e=>e.code==='23514');
      assert.deepEqual(await f.intent(),marker);assert.deepEqual(await f.receipt(),receipt);
      const g=await fixture(pool);await g.post();const gr=await g.receipt();
      await assert.rejects(pool.query('INSERT INTO mulch_customer_refund_posting_receipts SELECT refund_id,$1,$2,receipt,receipt_hash,recorded_at FROM mulch_customer_refund_posting_receipts WHERE refund_id=$3',[receipt.shop_id,receipt.shopify_refund_id,gr.refund_id]));
    });
    await t.test('raw PG contract independently rejects excess components/quantities and missing transaction proof',async()=>{
      const f=await fixture(pool);await f.post();const intent=await f.intent(),saved=await f.receipt();await pool.query('UPDATE mulch_fee_attempts SET refunded_minor=1000 WHERE id=$1',[f.binding.attemptId]);
      let seq=0;
      for(const mutate of [c=>{c.allocations.taxMinor='110';c.allocations.otherMinor='90';},c=>{c.allocations.shippingMinor='110';c.allocations.otherMinor='90';},
        c=>{c.allocations.goodsMinor='200';c.allocations.otherMinor='0';c.allocations.lines=[{lineItemId:f.native.order.lineItems.nodes[0].id,quantity:5}];c.payload.input.refundLineItems=[{...c.allocations.lines[0],restockType:'NO_RESTOCK'}];},
        c=>{c.originalSale.manualPaymentGateway=false;},c=>{delete c.refund.originalMinor;},c=>{delete c.whopRefundedMinor;},c=>{c.payload.input.notify=true;},c=>{c.payload.input.transactions[0].parentId='gid://shopify/OrderTransaction/999';}]) {
        const command=clone(intent.command),id=`rf_raw${suffix}${++seq}`,reference=customerRefundReference(f.binding,id);command.refund.id=id;command.payload.input.note=reference;command.whopRefundedMinor='1000';mutate(command);
        await assert.rejects(pool.query(`INSERT INTO mulch_customer_refund_posting_intents(refund_id,attempt_id,checkout_id,payment_id,store_id,owner_id,account_id,shop_id,shop_domain,shopify_order_id,original_transaction_id,amount_minor,reference,intent_hash,command,component_limits)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,200,$12,$13,$14::jsonb,$15::jsonb)`,[id,intent.attempt_id,intent.checkout_id,intent.payment_id,intent.store_id,intent.owner_id,intent.account_id,intent.shop_id,intent.shop_domain,intent.shopify_order_id,intent.original_transaction_id,reference,'a'.repeat(64),JSON.stringify(command),JSON.stringify(intent.component_limits)]),e=>e.code==='23514');
      }
      for(const mutate of [r=>{delete r.transactions[0].amountMinor;},r=>{r.transactions[0].manualPaymentGateway=false;},r=>{r.transactions[0].parentId='gid://shopify/OrderTransaction/999';},r=>{delete r.whopRefundedMinor;},r=>{r.moneyMovement=true;}]) {
        const receipt=clone(saved.receipt);mutate(receipt);
        await assert.rejects(pool.query('INSERT INTO mulch_customer_refund_posting_receipts(refund_id,shop_id,shopify_refund_id,receipt,receipt_hash) VALUES($1,$2,$3,$4::jsonb,$5)',[saved.refund_id,saved.shop_id,saved.shopify_refund_id,JSON.stringify(receipt),'b'.repeat(64)]),e=>e.code==='23514');
      }
    });
    await t.test('a currently paid Premium owner is required even for internal events',async()=>{
      const f=await fixture(pool);await pool.query("UPDATE mulch_app_stores SET plan='standard' WHERE id=$1",[f.binding.storeId]);await assert.rejects(f.event(),e=>e.code==='premium_required');assert.equal(f.calls.writes,0);
    });
    await t.test('concurrent concrete controller calls cannot claim twice',async()=>{
      const f=await fixture(pool);const results=await Promise.all([f.post(),f.post()]);assert.equal(f.calls.writes,1);assert.ok(results.some(r=>r.state==='recorded'));assert.equal((await pool.query('SELECT count(*) FROM mulch_customer_refund_posting_intents WHERE refund_id=$1',[f.input.refundId])).rows[0].count,'1');
    });
    await t.test('protected owner HTTP posting route is executable and no customer self-refund/query/intent bypass exists',async()=>{
      const f=await fixture(pool),server=createServer(async(req,res)=>{try{await f.controller.handle(req,res,new URL(req.url,'http://local'),req.headers['x-fixture-owner']==='yes'?{session:f.session,row:f.row}:{});}catch(e){errorResponse(res,e);}});
      await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}/api/stores/${f.binding.storeId}/customer-refunds/post`;
      try {
        let r=await fetch(base,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(f.input)});assert.equal(r.status,401);
        r=await fetch(base,{method:'POST',headers:{'content-type':'application/json','x-fixture-owner':'yes'},body:JSON.stringify({...f.input,confirmed:false})});assert.equal(r.status,409);assert.equal(f.calls.writes,0);
        r=await fetch(base,{method:'POST',headers:{'content-type':'application/json','x-fixture-owner':'yes'},body:JSON.stringify(f.input)});assert.equal(r.status,200);assert.equal((await r.json()).nativeFinancialPostingVerified,true);assert.equal(f.calls.writes,1);
        r=await fetch(`${base}?refund=1`,{method:'POST',headers:{'x-fixture-owner':'yes'}});assert.equal(r.status,400);assert.equal(f.calls.writes,1);
      }finally{server.closeAllConnections();await new Promise(r=>server.close(r));}
    });
  }finally{if(pool)await pool.end();if(running)execFileSync(`${BIN}/pg_ctl`,['-D',data,'-w','stop','-m','fast'],{stdio:'pipe'});await rm(directory,{recursive:true,force:true});}
});
