import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createNetServer } from 'node:net';
import { createServer } from 'node:http';
import { mkdtemp,readFile,rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID,createHash } from 'node:crypto';
import { Pool } from 'pg';
import { Vault } from '../../fee-service/src/vault.js';
import { API_VERSION_DATE } from '../../fee-service/src/whop.js';
import { POLICY_VERSION } from '../../fee-service/src/policy.js';
import { MERCHANT_WHOP_PARENT } from '../src/merchant-whop.js';
import { ShopperWhopProvider } from '../src/shopper-whop.js';
import { createShopperCheckout } from '../src/shopper-checkout.js';
import { createCustomerFutureDeliveries,customerDeliveryOrderAttributes } from '../src/customer-future-deliveries.js';
import { createCustomerSubscriptionPortalAdapter } from '../src/customer-subscription-portal-adapter.js';
import { openOrderSnapshot } from '../src/shopper-order-contract.js';
import { createShopperOrderWriteback } from '../src/shopper-orders.js';

const run=promisify(execFile),bin='/usr/lib/postgresql/16/bin';
const canon=v=>Array.isArray(v)?v.map(canon):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canon(v[k])])):v;
const digest=v=>createHash('sha256').update(JSON.stringify(canon(v))).digest('hex');
const future=(days=2)=>new Date(Date.now()+days*86400000).toISOString();
const errorCode=code=>e=>e.code===code;
const nativeMoney=value=>({currency:'usd',decimals:2,display_decimals:2,amount:`${value/100n}.${String(value%100n).padStart(2,'0')}`});
const available=existsSync(join(bin,'initdb'))&&process.getuid?.()!==0;
function nativeOrder(payload) {
  const p=payload.order,zero={shopMoney:{amount:'0.00',currencyCode:'USD'}};
  const tax=p.taxLines[0]?.priceSet ?? zero,gross=p.transactions[0].amountSet;
  const address=a=>({...a,countryCodeV2:a.countryCode});
  return {id:'gid://shopify/Order/701',name:'#701',sourceIdentifier:p.sourceIdentifier,tags:p.tags,customAttributes:p.customAttributes,
    test:false,cancelledAt:null,displayFinancialStatus:'PAID',taxesIncluded:p.taxesIncluded,currencyCode:'USD',email:p.email,
    billingAddress:address(p.billingAddress),shippingAddress:address(p.shippingAddress),totalPriceSet:gross,currentTotalPriceSet:gross,
    totalTaxSet:tax,currentTotalTaxSet:tax,totalDiscountsSet:zero,totalOutstandingSet:zero,totalReceivedSet:gross,totalRefundedSet:zero,
    lineItems:{pageInfo:{hasNextPage:false},nodes:p.lineItems.map(l=>({variant:{id:l.variantId},quantity:l.quantity,currentQuantity:l.quantity,
      requiresShipping:l.requiresShipping,taxable:l.taxable,originalUnitPriceSet:l.priceSet}))},
    shippingLines:{pageInfo:{hasNextPage:false},nodes:p.shippingLines.map(l=>({code:l.code,originalPriceSet:l.priceSet}))},
    transactions:p.transactions.map(tr=>({...tr,id:'gid://shopify/OrderTransaction/702'})),transactionsCount:{count:p.transactions.length,precision:'EXACT'}};
}

test('concrete delivery engine: original encrypted seed -> native transport quote -> exact buyer consent -> one immutable PG cycle',{
  timeout:120000,skip:!available&&'Disposable PG16/non-root user required; ambient DB is never used'
},async t=>{
  const directory=await mkdtemp(join(tmpdir(),'mulch-delivery-execution-')),net=createNetServer();
  await new Promise(resolve=>net.listen(0,'127.0.0.1',resolve));const port=net.address().port;await new Promise(resolve=>net.close(resolve));
  let pool,started=false,http;
  try {
    await run(join(bin,'initdb'),['-D',directory,'-A','trust','-U','delivery_test','--no-locale','--encoding=UTF8']);
    await run(join(bin,'pg_ctl'),['-D',directory,'-l',join(directory,'server.log'),'-o',`-h 127.0.0.1 -p ${port} -k ${directory}`,'-w','start']);started=true;
    pool=new Pool({host:'127.0.0.1',port,user:'delivery_test',database:'postgres',max:8,statement_timeout:10000});
    await pool.query(`CREATE TABLE mulch_schema_migrations(version integer PRIMARY KEY);
      CREATE TABLE mulch_users(id uuid PRIMARY KEY);
      CREATE TABLE mulch_app_stores(id uuid PRIMARY KEY,owner_id uuid,shop_domain text,name text,plan text,consent boolean);
      CREATE TABLE mulch_app_resources(id uuid PRIMARY KEY,store_id uuid,kind text,version integer,status text,config jsonb);
      CREATE TABLE mulch_app_consents(id uuid PRIMARY KEY,store_id uuid,user_id uuid,policy_version text);
      CREATE TABLE mulch_fee_attempts(id uuid PRIMARY KEY,store_id text,command_key text,order_reference text,request_hash text,
        status text,payment_id text,quote_id text,counted_at timestamptz,gross_minor text,tax_minor text,fee_minor text,actual_fee_minor text,refunded_minor text);
      CREATE TABLE mulch_fee_stores(id text PRIMARY KEY,merchant_id text,shop_domain text,account_id text,product_id text);
      CREATE TABLE mulch_merchant_whop_accounts(store_id uuid,owner_id uuid,account_id text,parent_account_id text,external_id text,shop_domain text,shop_id text,state text);`);
    for(const file of ['006_shopper_checkout','007_shopper_orders','009_customer_subscriptions','010_customer_portal',
      '018_customer_subscription_portal_changes','020_customer_portal_updates','021_subscription_offer_extensions','025_customer_delivery_execution','025_customer_delivery_execution'])
      await pool.query(await readFile(new URL('../migrations/'+file+'.sql',import.meta.url),'utf8'));
    const env={APP_ORIGIN:'https://delivery.example.test',MULCH_SHOPPER_CHECKOUT_ENABLED:'yes',MULCH_TRANSACTION_FEES_ENABLED:'yes',
      WHOP_ENVIRONMENT:'production',WHOP_PLATFORM_ACCOUNT_ID:MERCHANT_WHOP_PARENT,WHOP_API_KEY:'SYNTHETIC_DELIVERY_ONLY_NOT_REAL',
      MULCH_MERCHANT_WHOP_API_KEY:'SYNTHETIC_SEPARATE_MERCHANT',MULCH_BILLING_API_KEY:'SYNTHETIC_SEPARATE_BILLING',PAYLOAD_ENCRYPTION_KEY:'83'.repeat(32),
      LIVE_PAYMENT_ACTIVATION_APPROVED:'true',TAX_INCLUSIVE_SANDBOX_VERIFIED:'true',ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE:'true',BUYER_FEES_DISABLED_VERIFIED:'true'};
    const vault=new Vault(env.PAYLOAD_ENCRYPTION_KEY),storeId=randomUUID(),ownerId=randomUUID(),subscriptionId=randomUUID();
    const row={id:storeId,owner_id:ownerId,shop_domain:'delivery-pg.myshopify.com',name:'Synthetic delivery test',plan:'premium',consent:true};
    const accountId='biz_DeliveryIsolated',customerId='user_DeliveryIsolated';
    const binding={storeId,ownerId,shopDomain:row.shop_domain,shopId:'gid://shopify/Shop/43',parentAccountId:MERCHANT_WHOP_PARENT,
      accountId,email:'merchant@example.test',registeredCountry:'US',expiresAt:Date.now()+3600000};
    const permanent=Object.fromEntries(Object.entries(binding).filter(([k])=>k!=='expiresAt'));
    const reviewRow={id:randomUUID(),store_id:storeId,owner_id:ownerId,shop_domain:row.shop_domain,shop_id:binding.shopId,account_id:accountId,
      product_id:'prod_DeliveryPhysical',tax_code_id:'ptc_DeliveryPhysical',tax_mode:'exclusive',allowed_variants:['gid://shopify/ProductVariant/1'],
      shipping_resource_id:randomUUID(),shipping_version:1,expires_at:future(1),approved_by:ownerId,enabled:true};
    const shipping={id:reviewRow.shipping_resource_id,store_id:storeId,kind:'shipping',version:1,status:'configured',
      config:{currency:'usd',zones:[{country:'US',rateMinor:'500',freeOverMinor:'0'},{country:'CA',rateMinor:'1000',freeOverMinor:'0'}]}};
    await pool.query('INSERT INTO mulch_users VALUES($1)',[ownerId]);
    await pool.query('INSERT INTO mulch_app_stores VALUES($1,$2,$3,$4,$5,$6)',Object.values(row));
    await pool.query('INSERT INTO mulch_app_resources VALUES($1,$2,$3,$4,$5,$6)',[shipping.id,storeId,'shipping',1,'configured',shipping.config]);
    await pool.query('INSERT INTO mulch_app_consents VALUES($1,$2,$3,$4)',[randomUUID(),storeId,ownerId,POLICY_VERSION]);
    await pool.query('INSERT INTO mulch_merchant_whop_accounts VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[storeId,ownerId,accountId,MERCHANT_WHOP_PARENT,`mulch-store:${storeId}`,row.shop_domain,binding.shopId,'bound']);
    const rk=Object.keys(reviewRow);await pool.query(`INSERT INTO mulch_shopper_checkout_reviews(${rk.join(',')}) VALUES(${rk.map((_,i)=>'$'+(i+1)).join(',')})`,rk.map(k=>reviewRow[k]));
    const originalAddress={country:'US',state:'CA',postal_code:'94105',city:'Private Test City',line1:'DELIVERY_PRIVATE_ORIGINAL_ADDRESS'};
    const originalInput={requestId:randomUUID(),items:[{variantId:'gid://shopify/ProductVariant/1',quantity:1}],
      billing:{name:'DELIVERY_PRIVATE_BUYER',email:'private-delivery@example.test',address:originalAddress},shippingAddress:originalAddress};
    const calls=[];let refuseQuotes=false,postedOrder,recordedNative;
    http=createServer(async(req,res)=>{
      const chunks=[];for await(const c of req) chunks.push(c);const body=chunks.length?JSON.parse(Buffer.concat(chunks)):null;
      calls.push({method:req.method,path:req.url,body,headers:req.headers});res.setHeader('Content-Type','application/json');
      if(req.url==='/api/v1/products/prod_DeliveryPhysical') return res.end(JSON.stringify({id:'prod_DeliveryPhysical',account:{id:accountId},visibility:'visible',product_tax_code:{id:'ptc_DeliveryPhysical'},collect_shipping_address:true}));
      if(req.url==='/api/v1/payment_quotes') {
        if(refuseQuotes){res.statusCode=503;return res.end(JSON.stringify({error:{code:'synthetic_quote_unavailable'}}));}
        const subtotal=BigInt(Math.round(body.variant.initial_price*100)),rate=body.shipping_address.country==='CA'?10n:8n,tax=(subtotal*rate+50n)/100n;
        return res.end(JSON.stringify({id:`pq_Delivery${calls.length}`,account_id:body.account_id,currency:'usd',tax_status:'calculated',located_by:'shipping_address',
          tax_amount:nativeMoney(tax),total:nativeMoney(subtotal+tax),expires_at:future(1)}));
      }
      if(req.url==='/shopify/read') return res.end(JSON.stringify({shop:{id:binding.shopId,myshopifyDomain:row.shop_domain,plan:{partnerDevelopment:false}},
        orders:{pageInfo:{hasNextPage:false},nodes:recordedNative?[recordedNative]:[]}}));
      if(req.url==='/shopify/order') {postedOrder=body;recordedNative=nativeOrder(body);return res.end(JSON.stringify({order:{id:recordedNative.id},userErrors:[]}));}
      res.statusCode=500;res.end(JSON.stringify({error:{code:'unexpected_financial_or_provider_path'}}));
    });await new Promise(resolve=>http.listen(0,'127.0.0.1',resolve));const httpPort=http.address().port;
    const provider=new ShopperWhopProvider(env,(url,init)=>{
      assert.equal(new URL(url).origin,'https://api.whop.com');
      assert.ok(!new URL(url).pathname.endsWith('/payments'),'NO PAYMENT POST');
      return fetch(`http://127.0.0.1:${httpPort}${new URL(url).pathname}`,init);
    });
    const models={fees:{repository:{}},async storeRow(owner,id,client=pool,lock=false){
      const found=(await client.query('SELECT * FROM mulch_app_stores WHERE id=$1 AND owner_id=$2'+(lock?' FOR SHARE':''),[id,owner])).rows[0];
      if(!found) {const e=new Error('Synthetic ownership gone');e.code='not_found';throw e;}return found;}};
    const catalogData={shop:{id:binding.shopId,myshopifyDomain:row.shop_domain,currencyCode:'USD',taxesIncluded:false,taxShipping:true},nodes:[{
      __typename:'ProductVariant',id:'gid://shopify/ProductVariant/1',price:'100.00',taxable:true,requiresComponents:false,inventoryItem:{requiresShipping:true},
      product:{id:'gid://shopify/Product/1',title:'Physical synthetic product',status:'ACTIVE',requiresSellingPlan:false,sellingPlanGroups:{nodes:[]}}}]};
    const native={shop:row.shop_domain,shopId:binding.shopId,deadline:Date.now()+3600000,async read(){return structuredClone(catalogData);}};
    const authority={async withStore(id,work){assert.equal(id,storeId);const current=await models.storeRow(ownerId,id);
      const context={row:current,user:{id:ownerId},binding,native,async assertCurrent(){return {row:await models.storeRow(ownerId,id),user:{id:ownerId},binding,native};}};return work(context);}};
    const review={async current(){return (await pool.query('SELECT * FROM mulch_shopper_checkout_reviews WHERE id=$1',[reviewRow.id])).rows[0];},
      async verify(r,c,b){const actual=await this.current();if(!actual.enabled)throw Error('Synthetic revoked review');return {approved:true,storeId:r.id,ownerId:r.owner_id,shopId:b.shopId,accountId:b.accountId,productId:c.productId,reference:`shopper-review:${actual.id}`,expiresAt:actual.expires_at};}};
    const checkout=createShopperCheckout({pool,models,authority,review,provider,env});assert.equal(checkout.configured,true);
    const initial=await checkout.create(storeId,originalInput);
    const initialRow=(await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1',[initial.id])).rows[0];
    const initialSnap=openOrderSnapshot(initialRow,env.PAYLOAD_ENCRYPTION_KEY);
    const terms={...initial.summary,variantId:originalInput.items[0].variantId,quantity:1,discountBasisPoints:0,storeId,initialCheckoutId:initial.id,
      collectionMode:'mulch-controlled-saved-method',cadence:'monthly',billingPeriodDays:30,maximumCycles:120,noCatchupCharges:true,failedPaymentRetries:false,
      cancelFutureRenewals:true,pauseFutureRenewals:true,trialDays:0};
    const s={id:subscriptionId,store_id:storeId,owner_id:ownerId,request_id:randomUUID(),request_hash:'a'.repeat(64),offer_id:randomUUID(),offer_version:1,
      initial_checkout_id:initial.id,provider:'whop',environment:'production',api_date:API_VERSION_DATE,parent_account_id:MERCHANT_WHOP_PARENT,account_id:accountId,
      shop_id:binding.shopId,shop_domain:row.shop_domain,product_id:reviewRow.product_id,customer_subject:customerId,member_id:'mber_DeliveryBuyer',setup_intent_id:'sint_DeliverySetup',
      payment_method_id:'payt_DeliveryOriginal',terms,terms_hash:digest(terms),snapshot_ciphertext:vault.seal({input:initialSnap.input,binding:permanent},`mulch-customer-subscription:${subscriptionId}`),
      accepted_at:new Date().toISOString(),state:'active',current_cycle:0,next_renewal_at:future(30)};
    const sk=Object.keys(s);await pool.query(`INSERT INTO mulch_customer_subscriptions(${sk.join(',')}) VALUES(${sk.map((_,i)=>'$'+(i+1)).join(',')})`,sk.map(k=>s[k]));
    const scope={row,storeId,accountId,customerId,subscriptionId};
    const engine=createCustomerFutureDeliveries({pool,models,deliveryVault:vault,shopperCheckout:checkout,executionHooksInstalled:true});
    const adapter=createCustomerSubscriptionPortalAdapter({pool,models,deliveryVault:vault,futureDeliveryEngine:engine});
    const before=(await pool.query('SELECT * FROM mulch_customer_subscriptions WHERE id=$1',[subscriptionId])).rows[0];
    assert.equal(await engine.hasDelivery({...scope,cycleNumber:1}),false);
    assert.equal(await engine.prepareCycle({...scope,cycleId:randomUUID(),cycleNumber:1}),null);
    await assert.rejects(engine.seedFutureDelivery({...scope,cycleNumber:1,deliveryAt:future(3),source:'accepted-subscription-delivery-policy',policyHash:'a'.repeat(64)}),errorCode('portal_delivery_policy_required'));
    const seedInput={...scope,cycleNumber:1,deliveryAt:future(3)},seed=await engine.seedFutureDelivery(seedInput);
    assert.equal(await engine.hasDelivery({...scope,cycleNumber:1}),true);
    const seedReceipt=(await pool.query('SELECT * FROM mulch_customer_delivery_seeds WHERE delivery_id=$1',[seed.deliveryId])).rows[0];
    assert.equal(seedReceipt.source,'explicit-customer-fulfillment-date');assert.equal(seedReceipt.policy_hash,null);
    assert.deepEqual(await engine.seedFutureDelivery(seedInput),seed);
    await assert.rejects(engine.seedFutureDelivery({...seedInput,deliveryAt:future(4)}),errorCode('portal_idempotency_conflict'));
    await assert.rejects(engine.seedFutureDelivery({...scope,cycleNumber:2,deliveryAt:future(3)}),errorCode('portal_delivery_immutable'));
    let quote,accepted,overlay,cycleId;
    const changedAddress={country:'CA',state:'ON',postal_code:'M5V 3L9',city:'Private Other City',line1:'DELIVERY_PRIVATE_CHANGED_ADDRESS'};
    const quoteInput={...scope,deliveryId:seed.deliveryId,expectedVersion:1,requestId:randomUUID(),address:changedAddress,deliveryAt:future(4)};
    await t.test('readiness rejects a configured-only seam; native quote uses real transport and current shipping/tax contracts',async()=>{
      const seam=createCustomerSubscriptionPortalAdapter({pool,models,deliveryVault:vault,futureDeliveryEngine:{configured:true}});
      assert.equal((await seam.getSubscription(scope)).capabilities.delivery,false);
      assert.equal((await adapter.getSubscription(scope)).capabilities.delivery,true);
      quote=await adapter.quoteAddressChange(quoteInput);
      assert.equal(quote.prices.shippingMinor,'1000');assert.equal(quote.prices.taxMinor,'1100');assert.equal(quote.prices.grossMinor,'12100');
      assert.equal(quote.chargePerformed,false);assert.equal(quote.nativeVerified,false);
      assert.doesNotMatch(JSON.stringify(quote),/DELIVERY_PRIVATE|Private Other|M5V|snapshot|payt_/);
      const nativeCall=calls.filter(c=>c.path==='/api/v1/payment_quotes').at(-1);
      assert.equal(nativeCall.headers['api-version-date'],API_VERSION_DATE);assert.equal(nativeCall.body.account_id,accountId);
      assert.deepEqual(nativeCall.body.shipping_address,changedAddress);assert.deepEqual(nativeCall.body.address,originalAddress);
      const n=calls.length;assert.deepEqual(await adapter.quoteAddressChange(quoteInput),quote);assert.equal(calls.length,n);
      await assert.rejects(adapter.quoteAddressChange({...quoteInput,address:{...changedAddress,city:'Changed replay'}}),errorCode('portal_idempotency_conflict'));
      await assert.rejects(adapter.quoteAddressChange({...quoteInput,requestId:randomUUID(),address:{...changedAddress,line1:'\nControl'}}));
      refuseQuotes=true;await assert.rejects(adapter.quoteAddressChange({...quoteInput,requestId:randomUUID()}));refuseQuotes=false;
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_customer_delivery_proposals')).rows[0].n,1);
      assert.equal((await pool.query('SELECT version FROM mulch_customer_portal_deliveries WHERE id=$1',[seed.deliveryId])).rows[0].version,1);
    });
    async function reserve(expectedVersion=1){const id=randomUUID();await pool.query(`INSERT INTO mulch_portal_actions(id,store_id,customer_key,account_id,subscription_id,delivery_id,
      request_id,request_hash,type,expected_version,state) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'delivery',$9,'submitting')`,[id,storeId,customerId,accountId,subscriptionId,seed.deliveryId,randomUUID(),'f'.repeat(64),expectedVersion]);
      return {...scope,deliveryId:seed.deliveryId,expectedVersion,actionId:id,idempotencyKey:id,onlyFuture:true,proposalId:quote.proposalId,accepted:true,
        acceptedTotalMinor:quote.prices.grossMinor,acceptedQuoteHash:quote.quoteHash};}
    await t.test('exact explicit acceptance changes address/date/version atomically with immutable encrypted receipt and no money',async()=>{
      const p=(await pool.query('SELECT * FROM mulch_customer_delivery_proposals WHERE id=$1',[quote.proposalId])).rows[0];
      const expiredId=randomUUID(),expiry=new Date(Date.now()+80).toISOString();
      const expired={...p,id:expiredId,request_id:randomUUID(),expires_at:expiry,created_at:new Date().toISOString(),
        proposal_hash:digest({id:expiredId,inputHash:p.input_hash,prices:p.prices,quoteHash:p.quote_hash,expiresAt:expiry})};
      expired.quote_ciphertext=vault.seal(vault.open(p.quote_ciphertext,`mulch-customer-delivery-proposal:${p.id}`),`mulch-customer-delivery-proposal:${expiredId}`);
      const pk=Object.keys(expired);await pool.query(`INSERT INTO mulch_customer_delivery_proposals(${pk.join(',')}) VALUES(${pk.map((_,i)=>'$'+(i+1)).join(',')})`,pk.map(k=>expired[k]));
      const expiredInput={...await reserve(),proposalId:expiredId,acceptedQuoteHash:expired.proposal_hash};await pool.query('SELECT pg_sleep(0.12)');
      await assert.rejects(adapter.acceptAddressChange(expiredInput),errorCode('portal_delivery_quote_expired'));
      await pool.query("UPDATE mulch_portal_actions SET state='rejected' WHERE id=$1",[expiredInput.actionId]);
      const input=await reserve();
      await assert.rejects(adapter.acceptAddressChange({...input,acceptedTotalMinor:'12101'}),errorCode('portal_delivery_consent_required'));
      await assert.rejects(adapter.acceptAddressChange({...input,acceptedQuoteHash:'0'.repeat(64)}),errorCode('portal_delivery_consent_required'));
      await assert.rejects(adapter.acceptAddressChange({...input,accepted:false}),errorCode('portal_delivery_consent_required'));
      // Real COMMIT executes first; only its client response is deliberately lost.
      let lost=false;const ambiguousPool={query:pool.query.bind(pool),async connect(){const c=await pool.connect();return {
        async query(sql,values){const result=await c.query(sql,values);if(sql==='COMMIT'&&!lost){lost=true;throw Error('Synthetic response lost AFTER actual PostgreSQL commit');}return result;},release:broken=>c.release(broken)};}};
      const ambiguousEngine=createCustomerFutureDeliveries({pool:ambiguousPool,models,deliveryVault:vault,shopperCheckout:checkout,executionHooksInstalled:true});
      await assert.rejects(ambiguousEngine.acceptAddressChange(input));assert.equal(lost,true);
      const recovered=await engine.reconcileAddressChange({...scope,deliveryId:seed.deliveryId,actionId:input.actionId});assert.equal(recovered.delivery.version,2);
      accepted=await adapter.acceptAddressChange(input);assert.equal(accepted.delivery.version,2);assert.equal(accepted.chargePerformed,false);
      assert.deepEqual(accepted,recovered);
      assert.deepEqual(accepted.acceptedPrices,quote.prices);assert.doesNotMatch(JSON.stringify(accepted),/DELIVERY_PRIVATE|Private Other|M5V/);
      assert.deepEqual(await adapter.acceptAddressChange(input),accepted);
      await assert.rejects(adapter.acceptAddressChange({...input,acceptedTotalMinor:'12101'}),errorCode('portal_idempotency_conflict'));
      const d=(await pool.query('SELECT * FROM mulch_customer_portal_deliveries WHERE id=$1',[seed.deliveryId])).rows[0];
      assert.deepEqual(vault.open(d.address_ciphertext,`mulch-customer-portal-delivery:${d.id}`).address,changedAddress);
      const receipt=(await pool.query('SELECT * FROM mulch_customer_portal_delivery_receipts WHERE action_id=$1',[input.actionId])).rows[0];
      assert.doesNotMatch(JSON.stringify(receipt),/DELIVERY_PRIVATE/);
      await assert.rejects(pool.query('UPDATE mulch_customer_delivery_acceptances SET accepted_total_minor=$2 WHERE action_id=$1',[input.actionId,'1']),errorCode('23514'));
      await assert.rejects(pool.query('DELETE FROM mulch_customer_portal_delivery_receipts WHERE action_id=$1',[input.actionId]),errorCode('23514'));
      await assert.rejects(pool.query('UPDATE mulch_customer_portal_deliveries SET address_ciphertext=$2,version=version+1 WHERE id=$1',[d.id,
        vault.seal({address:originalAddress,prices:quote.prices},`mulch-customer-portal-delivery:${d.id}`)]),errorCode('23514'));
      await pool.query("UPDATE mulch_portal_actions SET state='rejected' WHERE id=$1",[input.actionId]);
      assert.deepEqual((await pool.query('SELECT * FROM mulch_customer_subscriptions WHERE id=$1',[subscriptionId])).rows[0],before);
    });
    await t.test('same advisory key serializes renewal; one frozen cycle consumption preserves changed consent and requested date, never cadence',async()=>{
      cycleId=randomUUID();await pool.query('INSERT INTO mulch_customer_subscription_cycles(id,subscription_id,cycle_number,due_at) VALUES($1,$2,1,$3)',[cycleId,subscriptionId,s.next_renewal_at]);
      const client=await pool.connect();try{await client.query('SELECT pg_advisory_lock(hashtextextended($1,0))',[`mulch-customer-subscription:${subscriptionId}`]);
        await assert.rejects(engine.prepareCycle({...scope,cycleId,cycleNumber:1}),errorCode('customer_subscription_busy'));
        overlay=await engine.prepareCycle({...scope,cycleId,cycleNumber:1},{client});
      }finally{await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))',[`mulch-customer-subscription:${subscriptionId}`]);client.release();}
      assert.ok(Object.isFrozen(overlay)&&Object.isFrozen(overlay.input)&&Object.isFrozen(overlay.expectedPrices));
      assert.deepEqual(overlay.input.shippingAddress,changedAddress);assert.deepEqual(overlay.expectedPrices,quote.prices);
      assert.equal(overlay.fulfillment.requestedDeliveryAt,quoteInput.deliveryAt);assert.equal(overlay.input.requestId,cycleId);
      assert.deepEqual(await engine.prepareCycle({...scope,cycleId,cycleNumber:1}),overlay);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_customer_delivery_consumptions')).rows[0].n,1);
      await assert.rejects(adapter.quoteAddressChange({...quoteInput,requestId:randomUUID(),expectedVersion:2}),errorCode('portal_delivery_immutable'));
      const updateId=randomUUID();await assert.rejects(adapter.updateFutureDelivery({...scope,deliveryId:seed.deliveryId,actionId:updateId,idempotencyKey:updateId,
        expectedVersion:2,deliveryAt:future(5),onlyFuture:true}),errorCode('portal_delivery_immutable'));
      assert.equal((await adapter.listDeliveries(scope))[0].dateEditable,false);
      assert.equal((await pool.query('SELECT due_at FROM mulch_customer_subscription_cycles WHERE id=$1',[cycleId])).rows[0].due_at.toISOString(),before.next_renewal_at.toISOString());
      await assert.rejects(pool.query('UPDATE mulch_customer_delivery_consumptions SET cycle_number=2 WHERE cycle_id=$1',[cycleId]),errorCode('23514'));
      await assert.rejects(pool.query('DELETE FROM mulch_customer_delivery_seeds WHERE delivery_id=$1',[seed.deliveryId]),errorCode('23514'));
    });
    await t.test('trusted concrete checkout and original Shopify order shipping/date metadata are verified then permanently finalized',async()=>{
      const created=await checkout.createForSubscription(storeId,overlay.input,{delivery:overlay.fulfillment});
      const bound=await engine.bindCycleCheckout({...scope,cycleId,checkoutId:created.id});
      assert.deepEqual(bound.fulfillment,overlay.fulfillment);assert.deepEqual(bound.expectedPrices,quote.prices);
      assert.deepEqual(await engine.bindCycleCheckout({...scope,cycleId,checkoutId:created.id}),bound);
      await assert.rejects(engine.bindCycleCheckout({...scope,cycleId,checkoutId:initial.id}),errorCode('portal_idempotency_conflict'));
      const originalRow=(await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1',[created.id])).rows[0];
      const snapshot=openOrderSnapshot(originalRow,env.PAYLOAD_ENCRYPTION_KEY);
      assert.deepEqual(snapshot.input.shippingAddress,changedAddress);assert.deepEqual(snapshot.config.delivery,overlay.fulfillment);
      await assert.rejects(engine.finalizeOrder({...scope,checkoutId:created.id,shopifyOrderId:'gid://shopify/Order/701'}),errorCode('customer_delivery_unavailable'));
      const attemptId=randomUUID(),paymentId='pay_DeliveryOriginalCycle',commandHash='b'.repeat(64),capturedAt=new Date().toISOString();
      await pool.query('INSERT INTO mulch_fee_stores VALUES($1,$2,$3,$4,$5)',[storeId,ownerId,row.shop_domain,accountId,reviewRow.product_id]);
      await pool.query(`UPDATE mulch_shopper_checkouts SET command_hash=$2,engine_input_ciphertext=$3 WHERE id=$1`,[created.id,commandHash,
        vault.seal({fixture:'synthetic original captured command'},`mulch-shopper-command:${created.id}`)]);
      await pool.query(`INSERT INTO mulch_fee_attempts(id,store_id,command_key,order_reference,request_hash,status,payment_id,quote_id,counted_at,gross_minor,tax_minor,fee_minor,actual_fee_minor,refunded_minor)
        VALUES($1,$2,$3,$4,$5,'succeeded',$6,'pq_DeliveryCaptured',$7,$8,$9,'182','182','0')`,[attemptId,storeId,`mulch-checkout-${created.id}`,
        `mulch-checkout:${created.id}`,commandHash,paymentId,capturedAt,quote.prices.grossMinor,quote.prices.taxMinor]);
      await pool.query(`UPDATE mulch_customer_subscription_cycles SET submission_started_at=clock_timestamp(),state='pending',payment_id=$2,attempt_id=$3 WHERE id=$1`,[cycleId,paymentId,attemptId]);
      const post=async(path,body)=>(await fetch(`http://127.0.0.1:${httpPort}${path}`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})).json();
      const shopify={async withPaidOrderOwnership(proof,work){assert.equal(proof.accountId,accountId);assert.equal(proof.checkoutId,created.id);
        return work({shop:row.shop_domain,shopId:binding.shopId,deadline:Date.now()+600000,
          read:(query,variables)=>post('/shopify/read',{query,variables}),createOrder:payload=>post('/shopify/order',payload)});}};
      const writeback=createShopperOrderWriteback({pool,models,shopify,env:{...env,MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED:'true'}});
      const complete=await writeback.complete(created.id);assert.equal(complete.state,'recorded');
      assert.equal(postedOrder.order.shippingAddress.address1,changedAddress.line1);assert.equal(postedOrder.order.shippingAddress.countryCode,'CA');
      assert.equal(postedOrder.order.customAttributes.find(a=>a.key==='mulch_requested_delivery_at').value,quoteInput.deliveryAt);
      assert.equal(postedOrder.order.sourceIdentifier,`mulch-checkout:${created.id}`);assert.equal(postedOrder.order.transactions[0].authorizationCode,paymentId);
      const final=await engine.finalizeOrder({...scope,checkoutId:created.id,shopifyOrderId:complete.shopifyOrderId});
      assert.equal(final.consumed,true);assert.equal(final.nativeVerified,false);
      assert.deepEqual(await engine.finalizeOrder({...scope,checkoutId:created.id,shopifyOrderId:complete.shopifyOrderId}),final);
      await assert.rejects(engine.finalizeOrder({...scope,checkoutId:created.id,shopifyOrderId:'gid://shopify/Order/999'}),errorCode('portal_idempotency_conflict'));
      const receipt=(await pool.query('SELECT * FROM mulch_customer_delivery_orders WHERE checkout_id=$1',[created.id])).rows[0];
      assert.doesNotMatch(JSON.stringify(receipt),/DELIVERY_PRIVATE/);await assert.rejects(pool.query('DELETE FROM mulch_customer_delivery_orders WHERE checkout_id=$1',[created.id]),errorCode('23514'));
      assert.equal((await pool.query('SELECT state FROM mulch_customer_portal_deliveries WHERE id=$1',[seed.deliveryId])).rows[0].state,'billed');
      assert.equal(calls.filter(c=>c.path==='/shopify/order').length,1);assert.equal(calls.filter(c=>c.path==='/api/v1/payments').length,0);
    });
    await t.test('an independently submitted unconsumed cycle is fenced before native pricing or checkout consumption',async()=>{
      const initialOther=await checkout.create(storeId,{...originalInput,requestId:randomUUID()});
      const otherId=randomUUID(),otherTerms={...terms,initialCheckoutId:initialOther.id};
      const other={...s,id:otherId,initial_checkout_id:initialOther.id,request_id:randomUUID(),setup_intent_id:'sint_DeliverySubmittedOnly',
        terms:otherTerms,terms_hash:digest(otherTerms),snapshot_ciphertext:vault.seal({input:{...originalInput,requestId:initialOther.id},binding:permanent},`mulch-customer-subscription:${otherId}`)};
      const keys=Object.keys(other);await pool.query(`INSERT INTO mulch_customer_subscriptions(${keys.join(',')}) VALUES(${keys.map((_,i)=>'$'+(i+1)).join(',')})`,keys.map(k=>other[k]));
      const otherScope={...scope,subscriptionId:otherId},otherSeed=await engine.seedFutureDelivery({...otherScope,cycleNumber:1,deliveryAt:future(3)}),otherCycle=randomUUID();
      await pool.query(`INSERT INTO mulch_customer_subscription_cycles(id,subscription_id,cycle_number,due_at,submission_started_at,state)
        VALUES($1,$2,1,$3,clock_timestamp(),'unknown')`,[otherCycle,otherId,s.next_renewal_at]);
      const quoteCount=calls.filter(c=>c.path==='/api/v1/payment_quotes').length;
      await assert.rejects(engine.quoteAddressChange({...otherScope,deliveryId:otherSeed.deliveryId,expectedVersion:1,requestId:randomUUID(),
        address:changedAddress,deliveryAt:future(4)}),errorCode('portal_delivery_immutable'));
      await assert.rejects(engine.prepareCycle({...otherScope,cycleId:otherCycle,cycleNumber:1}),errorCode('portal_delivery_immutable'));
      await assert.rejects(pool.query('UPDATE mulch_customer_portal_deliveries SET delivery_at=$2,version=version+1 WHERE id=$1',
        [otherSeed.deliveryId,future(5)]),errorCode('23514'));
      assert.equal(calls.filter(c=>c.path==='/api/v1/payment_quotes').length,quoteCount);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_customer_delivery_consumptions WHERE subscription_id=$1',[otherId])).rows[0].n,0);
      await pool.query("UPDATE mulch_customer_subscriptions SET state='paused',next_renewal_at=NULL WHERE id=$1",[otherId]);
      await assert.rejects(engine.prepareCycle({...otherScope,cycleId:otherCycle,cycleNumber:1}),errorCode('portal_delivery_immutable'));
    });
    await t.test('cross-child, canceled/paused and submitted cycle fences do not mutate receipts or original payment identity',async()=>{
      await assert.rejects(engine.prepareCycle({...scope,accountId:'biz_Foreign',cycleId,cycleNumber:1}));
      await assert.rejects(engine.prepareCycle({...scope,customerId:'user_Foreign',cycleId,cycleNumber:1}),errorCode('not_found'));
      const submittedId=randomUUID();
      await pool.query("UPDATE mulch_customer_subscription_cycles SET state='unknown' WHERE id=$1",[cycleId]);
      await assert.rejects(pool.query('UPDATE mulch_customer_portal_deliveries SET delivery_at=$2,version=version+1 WHERE id=$1',[seed.deliveryId,future(7)]),errorCode('23514'));
      await assert.rejects(engine.seedFutureDelivery({...scope,cycleNumber:1,deliveryAt:future(7)}),errorCode('portal_idempotency_conflict'));
      for(const state of ['paused','canceled']){await pool.query(`UPDATE mulch_customer_subscriptions SET state=$2,next_renewal_at=NULL${state==='canceled'?',canceled_at=clock_timestamp()':''} WHERE id=$1`,[subscriptionId,state]);
        assert.equal((await adapter.getSubscription(scope)).capabilities.delivery,false);
        await assert.rejects(adapter.quoteAddressChange({...quoteInput,requestId:randomUUID(),expectedVersion:2}),errorCode('portal_delivery_immutable'));}
      const after=(await pool.query('SELECT * FROM mulch_customer_subscriptions WHERE id=$1',[subscriptionId])).rows[0];
      for(const k of ['snapshot_ciphertext','terms','terms_hash','payment_method_id','setup_intent_id','member_id','initial_checkout_id','current_cycle'])assert.deepEqual(after[k],before[k]);
      assert.equal(calls.filter(c=>c.path==='/api/v1/payments').length,0);
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_fee_attempts')).rows[0].n,1);
      assert.equal(customerDeliveryOrderAttributes(overlay.fulfillment).find(a=>a.key==='mulch_requested_delivery_at').value,quoteInput.deliveryAt);
      assert.ok(submittedId);
    });
  } finally {
    if(http)await new Promise(resolve=>http.close(resolve));if(pool)await pool.end();
    if(started)await run(join(bin,'pg_ctl'),['-D',directory,'-m','immediate','-w','stop']);await rm(directory,{recursive:true,force:true});
  }
});
