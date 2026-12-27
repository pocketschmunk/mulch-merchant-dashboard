import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { FeeEngine } from '../../fee-service/src/engine.js';
import { CustomerSubscriptionPaymentAdapter } from '../src/customer-subscriptions-provider.js';
import { Repository } from '../../fee-service/src/repository.js';
import { Vault } from '../../fee-service/src/vault.js';
import { API_VERSION_DATE } from '../../fee-service/src/whop.js';
import { POLICY_VERSION, decimalMinor, major } from '../../fee-service/src/policy.js';
import { ShopperWhopProvider } from '../src/shopper-whop.js';
import { createShopperCheckout } from '../src/shopper-checkout.js';
import { createShopperOrderWriteback } from '../src/shopper-orders.js';
import { openOrderSnapshot, verifyNativeOrder, buildShopperOrderPayload, snapshotMac } from '../src/shopper-order-contract.js';
import { customerSubscriptionTerms } from '../src/customer-subscriptions.js';
import { createCustomerUpsells, CUSTOMER_UPSELLS_CONSENT_VERSION } from '../src/customer-upsells.js';
import { createCustomerUpsellsProvider } from '../src/customer-upsells-provider.js';
import { createCustomerRetention, retentionBasisPoints, customerRetentionTermsHash as hash } from '../src/customer-retention.js';
import { MERCHANT_WHOP_PARENT } from '../src/merchant-whop.js';
import { createScopedPaymentAuthorization } from '../../fee-service/src/payment-transport.js';

const dsn=process.env.TEST_DATABASE_URL;
const future=()=>new Date(Date.now()+600000).toISOString();
const cents=v=>({currency:'usd',decimals:2,display_decimals:2,amount:major(String(v)).toFixed(2)});
const clone=v=>structuredClone(v);
function nativeOrder(payload,id){
  const o=payload.order,tx=o.transactions[0],money=amount=>({shopMoney:{amount,currencyCode:'USD'}});
  const tax=o.taxLines.reduce((s,t)=>s+decimalMinor(t.priceSet.shopMoney.amount),0n).toString();
  return {id,name:'#91',sourceIdentifier:o.sourceIdentifier,tags:o.tags,customAttributes:o.customAttributes,test:false,cancelledAt:null,
    displayFinancialStatus:'PAID',taxesIncluded:o.taxesIncluded,currencyCode:'USD',email:o.email,
    billingAddress:{...o.billingAddress,countryCodeV2:o.billingAddress.countryCode},shippingAddress:{...o.shippingAddress,countryCodeV2:o.shippingAddress.countryCode},
    totalPriceSet:tx.amountSet,currentTotalPriceSet:tx.amountSet,totalTaxSet:money(major(tax).toFixed(2)),currentTotalTaxSet:money(major(tax).toFixed(2)),
    totalDiscountsSet:o.discountCode?.itemFixedDiscountCode?.amountSet??money('0.00'),totalOutstandingSet:money('0.00'),
    totalReceivedSet:tx.amountSet,totalRefundedSet:money('0.00'),
    lineItems:{pageInfo:{hasNextPage:false},nodes:o.lineItems.map(l=>({variant:{id:l.variantId},quantity:l.quantity,currentQuantity:l.quantity,
      requiresShipping:true,taxable:true,originalUnitPriceSet:l.priceSet}))},
    shippingLines:{pageInfo:{hasNextPage:false},nodes:o.shippingLines.map(l=>({code:l.code,originalPriceSet:l.priceSet}))},
    transactionsCount:{count:1,precision:'EXACT'},transactions:[{id:'gid://shopify/OrderTransaction/91',...tx}]};
}
async function fixture({scoped=false,scopes=['one_time','subscription','retention']}={}){
  assert.equal(process.env.TEST_ALLOW_ISOLATED_DATABASE,'yes');const url=new URL(dsn);
  assert.ok(['127.0.0.1','localhost'].includes(url.hostname));assert.match(url.pathname,/_test$/);
  const schema=`retention_${randomUUID().replaceAll('-','')}`,admin=new pg.Pool({connectionString:dsn});
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool=new pg.Pool({connectionString:dsn,options:`-c search_path=${schema}`,max:12});
  const close=async()=>{await pool.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();};
  try {
    await pool.query(`CREATE TABLE mulch_users(id uuid PRIMARY KEY);
      CREATE TABLE mulch_app_stores(id uuid PRIMARY KEY,owner_id uuid,name text,shop_domain text,country text,plan text,consent boolean);
      CREATE TABLE mulch_app_resources(id uuid PRIMARY KEY,store_id uuid,kind text,version integer,status text,title text,config jsonb);
      CREATE TABLE mulch_app_consents(id uuid PRIMARY KEY,store_id uuid,user_id uuid,policy_version text);
      CREATE TABLE mulch_merchant_whop_accounts(store_id uuid,owner_id uuid,account_id text,shop_id text,shop_domain text,parent_account_id text,state text,external_id text);`);
    await pool.query(await readFile(new URL('../../fee-service/migrations/001_fee_ledger.sql',import.meta.url),'utf8'));
    for(const file of ['006_shopper_checkout.sql','007_shopper_orders.sql','009_customer_subscriptions.sql','011_customer_upsells.sql',
      '021_subscription_offer_extensions.sql','022_customer_offer_extensions.sql','026_customer_retention_execution.sql']){
      await pool.query(await readFile(new URL(`../migrations/${file}`,import.meta.url),'utf8'));
    }
    await pool.query(await readFile(new URL('../migrations/026_customer_retention_execution.sql',import.meta.url),'utf8'));
    if(scoped)await pool.query(await readFile(new URL('../migrations/030_merchant_payment_authorizations.sql',import.meta.url),'utf8'));
    const owner=randomUUID(),store=randomUUID(),flow=randomUUID(),offer=randomUUID(),shippingId=randomUUID(),reviewId=randomUUID(),subscriptionId=randomUUID();
    const account='biz_RetentionFixture',shopId='gid://shopify/Shop/91',domain='retention-fixture.myshopify.com',subject='user_RetentionFixture';
    const env={APP_ORIGIN:'https://retention.example.test',PAYLOAD_ENCRYPTION_KEY:'4'.repeat(64),WHOP_ENVIRONMENT:'production',
      WHOP_PLATFORM_ACCOUNT_ID:MERCHANT_WHOP_PARENT,WHOP_API_KEY:'SYNTHETIC_RETENTION_TRANSPORT_ONLY',MULCH_MERCHANT_WHOP_API_KEY:'SYNTHETIC_ONBOARDING_ONLY',
      MULCH_BILLING_API_KEY:'SYNTHETIC_BILLING_ONLY',MULCH_CUSTOMER_UPSELLS_ENABLED:'yes',MULCH_SHOPPER_CHECKOUT_ENABLED:'yes',
      MULCH_TRANSACTION_FEES_ENABLED:'yes',MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED:'true',LIVE_PAYMENT_ACTIVATION_APPROVED:'true',
      TAX_INCLUSIVE_SANDBOX_VERIFIED:'true',ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE:'true',BUYER_FEES_DISABLED_VERIFIED:'true'};
    if(scoped){env.MULCH_SCOPED_PAYMENT_VERIFICATION_ENABLED='yes';
      for(const key of ['TAX_INCLUSIVE_SANDBOX_VERIFIED','ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE','BUYER_FEES_DISABLED_VERIFIED'])delete env[key];}
    await pool.query('INSERT INTO mulch_users VALUES($1)',[owner]);
    await pool.query("INSERT INTO mulch_app_stores VALUES($1,$2,'Retention fixture',$3,'US','premium',true)",[store,owner,domain]);
    const shipping={currency:'usd',zones:[{country:'US',rateMinor:'100',freeOverMinor:'0'}]};
    const offerConfig={name:'Original rate',productId:'gid://shopify/Product/91',cadence:'monthly',discountPercent:0,trialDays:0,priceMinor:'1000',currency:'usd',taxMode:'exclusive'};
    await pool.query('INSERT INTO mulch_app_resources VALUES($1,$2,$3,1,$4,$5,$6),($7,$2,$8,1,$4,$9,$10),($11,$2,$12,1,$4,$13,$14)',
      [shippingId,store,'shipping','active','Shipping',JSON.stringify(shipping),offer,'subscription-rule','Original rate',JSON.stringify(offerConfig),
        flow,'cancel-flow','Stay for one next cycle',JSON.stringify({retentionDiscountPercent:15})]);
    await pool.query('INSERT INTO mulch_app_consents VALUES($1,$2,$3,$4)',[randomUUID(),store,owner,POLICY_VERSION]);
    await pool.query(`INSERT INTO mulch_shopper_checkout_reviews(id,store_id,owner_id,shop_domain,shop_id,account_id,product_id,tax_code_id,tax_mode,
      allowed_variants,shipping_resource_id,shipping_version,expires_at,approved_by,enabled)
      VALUES($1,$2,$3,$4,$5,$6,'prod_RetentionFixture','ptc_RetentionFixture','exclusive',ARRAY['gid://shopify/ProductVariant/91'],$7,1,$8,$3,true)`,
    [reviewId,store,owner,domain,shopId,account,shippingId,future()]);
    await pool.query('INSERT INTO mulch_merchant_whop_accounts VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[store,owner,account,shopId,domain,MERCHANT_WHOP_PARENT,'bound',`mulch-store:${store}`]);
    const controls={genuine:true,taxPoints:800,price:'10.00',stock:10,hold:null,quoteAccount:account,location:'shipping_address',throwAfterPayment:false};
    const calls={http:[],quotes:0,payments:0,orders:0};const quotes=new Map(),payments=new Map(),orders=new Map();
    const address={country:'US',state:'CA',postal_code:'94105',city:'Fixture City',line1:'PRIVATE RETENTION ADDRESS'};
    const input={requestId:randomUUID(),items:[{variantId:'gid://shopify/ProductVariant/91',quantity:1}],
      billing:{email:'PRIVATE_RETENTION@example.test',name:'Private retention buyer',address},shippingAddress:address};
    const transport=async(url,init)=>{
      assert.match(String(url),/^https:\/\/api\.whop\.com\/api\/v1\//);calls.http.push({url:String(url),method:init.method,body:init.body});
      const body=init.body?JSON.parse(init.body):null,path=new URL(url).pathname;
      let result;
      if(path==='/api/v1/payment_quotes'){
        assert.equal(init.headers['Api-Version-Date'],API_VERSION_DATE);assert.equal(body.account_id,account);assert.equal(body.presentment_currency,'usd');
        calls.quotes++;if(controls.hold)await controls.hold;
        const price=decimalMinor(String(body.variant.initial_price)),tax=(price*BigInt(controls.taxPoints)+5000n)/10000n,id=`pq_Retention${calls.quotes}`;
        result={id,account_id:controls.quoteAccount,currency:'usd',base_currency:'usd',tax_status:'calculated',tax_behavior:'exclusive',
          located_by:controls.location,shipping_address:body.shipping_address,address:body.address,payment_id:null,promo_code_id:null,
          total:cents(price+tax),tax_amount:cents(tax),expires_at:future()};quotes.set(id,result);
      }else if(path==='/api/v1/payments' && init.method==='POST'){
        calls.payments++;const q=quotes.get(body.quote_id),id=`pay_Retention${calls.payments}`;
        const quotedBody=JSON.parse(calls.http.findLast(c=>c.body&&JSON.parse(c.body).variant?.application_fee_amount!==undefined)?.body??'{}');
        result={id,account_id:account,quote_id:q.id,status:'paid',paid_at:new Date().toISOString(),amount_charged:q.total,tax_amount:q.tax_amount,
          presentment_refunded_amount:cents(0n),metadata:body.metadata,member_id:'mber_RetentionFixture',user:{id:subject},fee:decimalMinor(String(quotedBody.variant.application_fee_amount)).toString()};
        payments.set(id,result);if(controls.throwAfterPayment)throw new Error('synthetic ambiguous network');
      }else if(path.startsWith('/api/v1/payments/') && path.endsWith('/fees')){
        const p=payments.get(path.split('/')[4]);result={data:[{origin:'application_fee',collected_at:new Date().toISOString(),amount:cents(p.fee)}]};
      }else if(path.startsWith('/api/v1/payments/'))result=payments.get(path.split('/')[4]);
      else if(path==='/api/v1/products/prod_RetentionFixture')result={id:'prod_RetentionFixture',account:{id:account},visibility:'visible',product_tax_code:{id:'ptc_RetentionFixture'},collect_shipping_address:true};
      else if(path.startsWith('/api/v1/confirmation_tokens/'))result={id:'ctok_RetentionFixture',object:'confirmation_token',status:'pending',expires_at:future(),
        payment_method_preview:{type:'card',category:'card'},billing_address:address};
      else assert.fail(`Unimplemented native transport ${init.method} ${path}`);
      return new Response(JSON.stringify(result),{headers:{'Content-Type':'application/json'}});
    };
    const provider=new ShopperWhopProvider(env,transport),repository=new Repository(pool);
    const models={fees:{repository},async storeRow(who,id,client=pool,lock=false){
      const row=(await client.query(`SELECT * FROM mulch_app_stores WHERE id=$1 AND owner_id=$2${lock?' FOR UPDATE':''}`,[id,who])).rows[0];
      if(!row)throw new Error('paid owned store not found');return row;}};
    let authorization;
    if(scoped){authorization=createScopedPaymentAuthorization({pool,env});models.fees.paymentAuthorization=authorization;repository.paymentAuthorization=authorization;
      assert.equal(await authorization.schemaReady(),true);
      await authorization.approve({storeId:store,ownerId:owner,shopId,shopDomain:domain,parentAccountId:MERCHANT_WHOP_PARENT,
        accountId:account,productId:'prod_RetentionFixture',reviewId,shippingResourceId:shippingId,shippingVersion:1,
        scopes,mode:'verification',approvalReference:'isolated explicit retention verification',approvedBy:owner,
        expiresAt:future(),maxGrossMinor:'2214',maxPayments:2});}
    const binding={storeId:store,ownerId:owner,shopDomain:domain,shopId,accountId:account,parentAccountId:MERCHANT_WHOP_PARENT,
      email:'merchant-retention@example.test',registeredCountry:'US',expiresAt:Date.now()+600000};
    const node=()=>({__typename:'ProductVariant',id:input.items[0].variantId,price:controls.price,taxable:true,requiresComponents:false,
      availableForSale:true,inventoryPolicy:'DENY',sellableOnlineQuantity:controls.stock,inventoryItem:{tracked:true,requiresShipping:true},
      product:{id:offerConfig.productId,title:'Physical retention item',status:'ACTIVE',publishedAt:new Date(Date.now()-86400000).toISOString(),
        requiresSellingPlan:false,sellingPlanGroups:{nodes:[]}}});
    const native={shop:domain,shopId,deadline:Date.now()+600000,async read(query,args){
      if(query.includes('MulchShopperPaidOrder'))return {shop:{id:shopId,myshopifyDomain:domain,plan:{partnerDevelopment:false}},
        orders:{pageInfo:{hasNextPage:false},nodes:orders.has(args.query)?[orders.get(args.query)]:[]}};
      return {shop:{id:shopId,myshopifyDomain:domain,currencyCode:'USD',taxesIncluded:false,taxShipping:true},nodes:[node()]};},
      async createOrder(payload){calls.orders++;const result=nativeOrder(payload,`gid://shopify/Order/${90+calls.orders}`);
        verifyNativeOrder(result,payload);orders.set(`tag:${payload.order.tags[0]}`,result);return {order:{id:result.id},userErrors:[]};}};
    const authority={async withStore(id,work){assert.equal(id,store);const row=await models.storeRow(owner,id);
      const context={row,user:{id:owner},binding,native,async assertCurrent(){const current=await models.storeRow(owner,id);if(current.plan!=='premium'||current.shop_domain!==domain)throw new Error('store binding changed');return {row:current,binding,native};}};
      return work(context);}};
    const review={async current(){return (await pool.query('SELECT * FROM mulch_shopper_checkout_reviews WHERE id=$1',[reviewId])).rows[0];},
      async verify(row,cart,b){return {approved:true,storeId:row.id,ownerId:row.owner_id,shopId:b.shopId,accountId:b.accountId,productId:cart.productId,
        reference:`shopper-review:${reviewId}`,expiresAt:future()};}};
    const shopify={async withPaidOrderOwnership(proof,work){assert.equal(proof.storeId,store);assert.equal(proof.accountId,account);return work(native);}};
    const writeback=createShopperOrderWriteback({pool,models,shopify,env});
    let retention;
    const checkout=createShopperCheckout({pool,models,provider,authority,review,env,retentionPricing:args=>retention.resolvePricing(args)});assert.equal(checkout.configured,true);
    const initial=await checkout.create(store,input);assert.equal(initial.summary.grossMinor,'1188');
    assert.equal((await checkout.pay(initial.id,initial.token,{confirmationToken:'ctok_RetentionFixture'})).status,'succeeded');
    assert.equal((await writeback.complete(initial.id)).state,'recorded');
    const initialRow=await checkout.authorize(initial.id,initial.token),snapshot=openOrderSnapshot(initialRow,env.PAYLOAD_ENCRYPTION_KEY);
    const offerRow=(await pool.query('SELECT * FROM mulch_app_resources WHERE id=$1',[offer])).rows[0];
    const terms=customerSubscriptionTerms(offerRow,initialRow,snapshot),vault=new Vault(env.PAYLOAD_ENCRYPTION_KEY);
    const due=new Date(Date.now()+60000).toISOString();
    await pool.query(`INSERT INTO mulch_customer_subscriptions(id,store_id,owner_id,request_id,request_hash,offer_id,offer_version,initial_checkout_id,
      provider,environment,api_date,parent_account_id,account_id,shop_id,shop_domain,product_id,customer_subject,member_id,setup_intent_id,
      payment_method_id,terms,terms_hash,snapshot_ciphertext,accepted_at,state,current_cycle,next_renewal_at)
      VALUES($1,$2,$3,$4,$5,$6,1,$7,'whop','production',$8,$9,$10,$11,$12,'prod_RetentionFixture',$13,'mber_RetentionFixture','sint_RetentionFixture',
        'payt_RetentionFixture',$14,$15,$16,clock_timestamp(),'active',0,$17)`,[subscriptionId,store,owner,randomUUID(),hash(input),offer,initial.id,
      API_VERSION_DATE,MERCHANT_WHOP_PARENT,account,shopId,domain,subject,JSON.stringify(terms),hash(terms),
      vault.seal({input:snapshot.input,binding:snapshot.binding},`mulch-customer-subscription:${subscriptionId}`),due]);
    const a=(await pool.query('SELECT * FROM mulch_fee_attempts WHERE store_id=$1',[store])).rows[0];
    await pool.query(`INSERT INTO mulch_customer_subscription_cycles(id,subscription_id,cycle_number,due_at,checkout_id,submission_started_at,payment_id,attempt_id,state)
      VALUES($1,$2,0,clock_timestamp(),$3,clock_timestamp(),$4,$5,'paid')`,[randomUUID(),subscriptionId,initial.id,a.payment_id,a.id]);
    const req={method:'POST',headers:{origin:env.APP_ORIGIN,'x-mulch-customer-csrf':'C'.repeat(43)}};
    const customers={async authenticate(request,scope){assert.equal(scope.storeId,store);assert.equal(scope.accountId,account);
      if(!controls.genuine || request.method==='POST'&&request.headers['x-mulch-customer-csrf']!=='C'.repeat(43))throw new Error('buyer/CSRF rejected');
      return {provider:'whop',subject,accountId:account,expiresAt:future()};},async portalSession(){return {authenticated:true,csrfToken:'C'.repeat(43),expiresAt:future()};}};
    retention=createCustomerRetention({pool,env,models,provider,authority,review,shopperCheckout:checkout});
    const extensions=createCustomerUpsellsProvider({pool,env,models,provider,authority,review,customers,shopperCheckout:checkout,retentionRuntime:retention});
    const upsells=createCustomerUpsells({pool,env,models,shopperAuthority:authority,shopperCheckout:checkout,provider,review,customers,upsellsProvider:extensions});
    const storeRow=await models.storeRow(owner,store);
    await upsells.publish({user:{id:owner}},storeRow,flow,{version:1});
    const intent=await extensions.createCancellationIntent(req,subscriptionId,{requestId:randomUUID(),requested:true});
    const prepare=()=>upsells.prepare('retention',intent.id,flow,intent.token,{},req);
    const consent=p=>({accepted:true,consentVersion:CUSTOMER_UPSELLS_CONSENT_VERSION,expectedGrossMinor:p.retentionPricing.grossMinor,retentionTermsHash:p.retentionTermsHash});
    return {pool,close,env,models,provider,authority,review,checkout,writeback,retention,extensions,upsells,store,owner,flow,offer,subscriptionId,subject,
      initial,terms,due,req,input,intent,prepare,consent,calls,controls,orders,authorization};
  }catch(e){await close();throw e;}
}

test('retention rate supersedes the baseline without stacking or increasing original price',()=>{
  assert.equal(retentionBasisPoints(1000,15),1500);assert.equal(retentionBasisPoints(3000,15),3000);assert.equal(retentionBasisPoints(0,15),1500);
  assert.throws(()=>retentionBasisPoints(10000,15));assert.throws(()=>retentionBasisPoints(1000,0));
});

test('026 concrete transport and controller: quote -> explicit total/hash acceptance -> immutable one-next-cycle agreement, no immediate charge', {skip:!dsn},async()=>{
  const f=await fixture();try{
    const before=(await f.pool.query('SELECT * FROM mulch_customer_subscriptions')).rows[0],quotesBefore=f.calls.quotes,p=await f.prepare();
    assert.equal(p.retentionPricing.goodsMinor,'850');assert.equal(p.retentionPricing.shippingMinor,'100');assert.equal(p.retentionPricing.taxMinor,'76');
    assert.equal(p.retentionPricing.grossMinor,'1026');assert.equal(p.retentionPricing.discountMinor,'150');assert.match(p.retentionTermsHash,/^[a-f0-9]{64}$/);
    assert.equal(p.externallyVerified,false);assert.equal(f.calls.payments,1);assert.ok(f.calls.quotes>quotesBefore);
    await assert.rejects(f.upsells.accept(p.acceptance.id,p.token,{...f.consent(p),expectedGrossMinor:'1027'},f.req),{code:'customer_offer_changed'});
    await assert.rejects(f.upsells.accept(p.acceptance.id,p.token,{...f.consent(p),retentionTermsHash:'b'.repeat(64)},f.req),{code:'customer_offer_changed'});
    const accepted=await f.upsells.accept(p.acceptance.id,p.token,f.consent(p),f.req);assert.equal(accepted.acceptance.state,'pending');
    await f.upsells.accept(p.acceptance.id,p.token,f.consent(p),f.req);
    const rows=(await f.pool.query('SELECT * FROM mulch_customer_retention_agreements')).rows;assert.equal(rows.length,1);
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM mulch_customer_offer_retention_discounts')).rows[0].n,0,'022 prospective rows are not silently executable');
    assert.equal(f.calls.payments,1);assert.equal(f.calls.orders,1);assert.deepEqual((await f.pool.query('SELECT * FROM mulch_customer_subscriptions')).rows[0],before);
    for(const table of ['mulch_customer_retention_quotes','mulch_customer_retention_agreements']){
      await assert.rejects(f.pool.query(`UPDATE ${table} SET owner_id=$1`,[randomUUID()]),{code:'23514'});
      await assert.rejects(f.pool.query(`DELETE FROM ${table}`),{code:'23514'});
    }
    const quote=(await f.pool.query('SELECT * FROM mulch_customer_retention_quotes')).rows[0];
    assert.doesNotMatch(quote.proof_ciphertext,/PRIVATE_RETENTION|PRIVATE RETENTION ADDRESS|user_Retention/);
    const a=await f.retention.forCycle(f.subscriptionId,1);assert.equal(a.acceptanceId,p.acceptance.id);assert.equal(a.pricing.grossMinor,'1026');
    assert.equal(await f.retention.forCycle(f.subscriptionId,2),null);
  }finally{await f.close();}
});

test('changed native tax before acceptance, revoked ownership, wrong buyer, expired intent, and submitted cycle cannot agree', {skip:!dsn},async()=>{
  for(const mutate of [async f=>{f.controls.taxPoints=900;},async f=>{f.controls.genuine=false;},
    async f=>{await f.pool.query("UPDATE mulch_app_stores SET plan='standard'");},
    async f=>{await f.pool.query('UPDATE mulch_app_resources SET version=2 WHERE id=$1',[f.flow]);},
    async f=>{await f.pool.query('UPDATE mulch_customer_upsell_publications SET enabled=false');},
    async f=>{await f.pool.query(`INSERT INTO mulch_customer_subscription_cycles(id,subscription_id,cycle_number,due_at,submission_started_at,state)
      VALUES($1,$2,1,$3,clock_timestamp(),'submitting')`,[randomUUID(),f.subscriptionId,f.due]);}]){
    const f=await fixture();try{const p=await f.prepare();await mutate(f);await assert.rejects(f.upsells.accept(p.acceptance.id,p.token,f.consent(p),f.req));
      assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM mulch_customer_retention_agreements')).rows[0].n,0);assert.equal(f.calls.payments,1);
      if(f.controls.taxPoints===900)assert.equal((await f.pool.query('SELECT submission_started_at FROM mulch_customer_upsell_acceptances')).rows[0].submission_started_at,null);
    }finally{await f.close();}
  }
  const f=await fixture();try{
    await assert.rejects(f.extensions.retentionProvider.authorizeIntent(f.intent.id,'W'.repeat(43),f.req));
    const proof=await f.extensions.retentionProvider.authorizeIntent(f.intent.id,f.intent.token,f.req);
    await assert.rejects(f.retention.quoteControlledRetention({...proof,expiresAt:new Date(Date.now()-1).toISOString()},
      {offerId:f.flow,offerVersion:1,publicationId:(await f.pool.query('SELECT id FROM mulch_customer_upsell_publications')).rows[0].id,discountPercent:15}));
    f.controls.quoteAccount='biz_Foreign';await assert.rejects(f.prepare());assert.equal(f.calls.payments,1);
  }finally{await f.close();}
});

for(const scoped of [false,true])test(`accepted agreement changes REAL shared checkout and Shopify fixed goods-discount proof exactly once; original fee engine and later rate preserved (scoped=${scoped})`, {skip:!dsn},async t=>{
  const f=await fixture({scoped});try{
    const p=await f.prepare();await f.upsells.accept(p.acceptance.id,p.token,f.consent(p),f.req);
    const row=(await f.pool.query('SELECT * FROM mulch_customer_subscriptions')).rows[0],cycle=(await f.pool.query(`INSERT INTO mulch_customer_subscription_cycles(id,subscription_id,cycle_number,due_at)
      VALUES($1,$2,1,$3) RETURNING *`,[randomUUID(),f.subscriptionId,f.due])).rows[0];
    const result=await f.retention.createCycleCheckout(row,cycle,{...f.input,requestId:cycle.id});
    assert.equal(result.created.summary.grossMinor,'1026');assert.notEqual(result.created.summary.grossMinor,f.initial.summary.grossMinor);
    const replay=await f.retention.createCycleCheckout(row,cycle,{...f.input,requestId:cycle.id});assert.equal(replay.created.id,result.created.id);
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM mulch_customer_retention_consumptions')).rows[0].n,1);
    await assert.rejects(f.retention.createCycleCheckout({...row,owner_id:randomUUID()},cycle,{...f.input,requestId:cycle.id}));
    await assert.rejects(f.retention.createCycleCheckout(row,{...cycle,id:randomUUID()},{...f.input,requestId:randomUUID()}));
    await assert.rejects(f.pool.query('UPDATE mulch_customer_retention_consumptions SET checkout_id=$1',[f.initial.id]),{code:'23514'});
    await assert.rejects(f.pool.query('DELETE FROM mulch_customer_retention_consumptions'),{code:'23514'});
    const preparedCheckout=await f.checkout.authorize(result.created.id,result.created.token),preparedSnapshot=openOrderSnapshot(preparedCheckout,f.env.PAYLOAD_ENCRYPTION_KEY);
    await assert.rejects(f.retention.guardAcceptedCycle(row,cycle,preparedCheckout,preparedSnapshot,result.adjustment),{code:'customer_retention_changed'});
    t.mock.timers.enable({apis:['Date'],now:Date.now()+61000});
    await f.retention.guardAcceptedCycle(row,cycle,preparedCheckout,preparedSnapshot,result.adjustment);
    const intent={credential:{memberId:row.member_id,paymentMethodId:row.payment_method_id,offSession:true},
      orderReference:`mulch-checkout:${preparedCheckout.id}`,priceMinor:preparedSnapshot.cart.priceMinor,expectedGrossMinor:preparedSnapshot.cart.grossMinor,
      expectedTaxMinor:preparedSnapshot.cart.taxMinor,taxTreatment:preparedSnapshot.cart.overrideTaxType,billingAddress:preparedSnapshot.cart.billingAddress,
      shippingAddress:preparedSnapshot.cart.shippingAddress};
    const commandHash=snapshotMac(f.env.PAYLOAD_ENCRYPTION_KEY,'engine-command',intent),vault=new Vault(f.env.PAYLOAD_ENCRYPTION_KEY);
    await f.pool.query('UPDATE mulch_shopper_checkouts SET engine_input_ciphertext=$2,command_hash=$3 WHERE id=$1',
      [preparedCheckout.id,vault.seal(intent,`mulch-shopper-command:${preparedCheckout.id}`),commandHash]);
    await f.pool.query("UPDATE mulch_customer_subscription_cycles SET state='submitting',submission_started_at=clock_timestamp() WHERE id=$1",[cycle.id]);
    await f.pool.query('UPDATE mulch_customer_subscriptions SET current_cycle=1 WHERE id=$1',[row.id]);
    const liveCheckout=(await f.pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1',[preparedCheckout.id])).rows[0];
    const guard=()=>f.retention.guardAcceptedCycle(row,cycle,liveCheckout,preparedSnapshot,result.adjustment);
    await guard();
    await f.pool.query('UPDATE mulch_app_resources SET version=2 WHERE id=$1',[f.flow]);await assert.rejects(guard,{code:'customer_retention_changed'});
    await f.pool.query('UPDATE mulch_app_resources SET version=1 WHERE id=$1',[f.flow]);
    await assert.rejects(f.retention.createCycleCheckout(row,{...cycle,submission_started_at:new Date().toISOString(),id:randomUUID()},
      {...f.input,requestId:cycle.id}),{code:'customer_retention_changed'});
    const guarded={quote:async(...args)=>{await guard();const q=await f.provider.quote(...args);await guard();return q;},
      createPayment:async(...args)=>{await guard();return f.provider.createPayment(...args);},payment:id=>f.provider.payment(id),applicationFee:id=>f.provider.applicationFee(id)};
    const engine=new FeeEngine({repository:f.models.fees.repository,adapter:new CustomerSubscriptionPaymentAdapter({provider:guarded,
      env:{PUBLIC_APP_ORIGIN:f.env.APP_ORIGIN}}),vault,...(scoped?{paymentOperation:'retention',paymentBinding:{ownerId:row.owner_id,
        shopId:row.shop_id,shopDomain:row.shop_domain,parentAccountId:MERCHANT_WHOP_PARENT,accountId:row.account_id,
        productId:row.product_id,reviewId:preparedCheckout.review_id,shippingResourceId:preparedSnapshot.review.shipping_resource_id,
        shippingVersion:preparedSnapshot.review.shipping_version}}:{})});
    const paid=await engine.charge(row.store_id,`mulch-checkout-${preparedCheckout.id}`,intent,{requestHash:commandHash});assert.equal(paid.status,'succeeded');
    const post=JSON.parse(f.calls.http.findLast(c=>c.method==='POST'&&c.url.endsWith('/payments')).body);
    assert.equal(post.off_session,true);assert.equal(post.member_id,row.member_id);assert.equal('confirmation_token' in post,false);

    assert.equal((await f.writeback.complete(result.created.id)).state,'recorded');
    const checkout=await f.checkout.authorize(result.created.id,result.created.token),snapshot=openOrderSnapshot(checkout,f.env.PAYLOAD_ENCRYPTION_KEY),
      attempt=(await f.pool.query('SELECT * FROM mulch_fee_attempts WHERE command_key=$1',[`mulch-checkout-${checkout.id}`])).rows[0];
    const payload=buildShopperOrderPayload(checkout,attempt,snapshot);
    assert.equal(payload.order.discountCode.itemFixedDiscountCode.amountSet.shopMoney.amount,'1.50');
    assert.equal(payload.order.shippingLines[0].priceSet.shopMoney.amount,'1.00');assert.equal(payload.order.transactions[0].amountSet.shopMoney.amount,'10.26');
    const native=f.orders.get(`tag:${payload.order.tags[0]}`);assert.equal(verifyNativeOrder(native,payload).shopifyOrderId,'gid://shopify/Order/92');
    await f.pool.query(`UPDATE mulch_customer_subscription_cycles SET state='paid',submission_started_at=COALESCE(submission_started_at,clock_timestamp()),attempt_id=$2,payment_id=$3 WHERE id=$1`,[cycle.id,attempt.id,attempt.payment_id]);
    const proof={id:f.intent.id,subscriptionId:f.subscriptionId,storeId:f.store,ownerId:f.owner,accountId:row.account_id,
      shopId:row.shop_id,shopDomain:row.shop_domain,customerId:f.subject,termsHash:row.terms_hash};
    const read=await f.retention.readAgreement(proof,p.acceptance.id);assert.equal(read.status,'succeeded');assert.equal(read.operationId,p.acceptance.id);
    assert.equal(f.calls.payments,2);assert.equal(f.calls.orders,2);assert.equal(attempt.actual_fee_minor,attempt.fee_minor);
    const acceptance=await f.upsells.read(p.acceptance.id,p.token,f.req);assert.equal(acceptance.acceptance.state,'succeeded');
    assert.equal((await f.pool.query('SELECT terms_hash FROM mulch_customer_subscriptions')).rows[0].terms_hash,hash(f.terms));
    assert.equal(await f.retention.forCycle(f.subscriptionId,2),null);
    const mismatched=clone(native);mismatched.totalDiscountsSet.shopMoney.amount='0.00';assert.throws(()=>verifyNativeOrder(mismatched,payload));
    assert.equal(f.calls.payments,2);
    if(scoped){const budget=await f.authorization.status(f.store);assert.equal(budget.reservedGrossMinor,'2214');assert.equal(budget.reservedPayments,2);
      assert.equal(budget.disabledReason,'budget_exhausted');
      assert.deepEqual((await f.pool.query('SELECT operation FROM mulch_merchant_payment_reservations ORDER BY reserved_at')).rows.map(r=>r.operation),['one_time','retention']);
      await f.authorization.revoke({storeId:f.store,grantId:budget.grantId});
      assert.equal((await f.retention.readAgreement(proof,p.acceptance.id)).status,'succeeded','Historical reservation survives revocation, without new approval or cap reset');
      assert.equal((await f.authorization.status(f.store)).reservedGrossMinor,'2214');assert.equal(f.calls.payments,2);}
  }finally{await f.close();}
});

test('concurrent acceptance uses durable locks and one receipt, never a second payment', {skip:!dsn},async()=>{
  const f=await fixture();try{
    const p=await f.prepare();const results=await Promise.allSettled([f.upsells.accept(p.acceptance.id,p.token,f.consent(p),f.req),f.upsells.accept(p.acceptance.id,p.token,f.consent(p),f.req)]);
    assert.ok(results.some(r=>r.status==='fulfilled'));assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM mulch_customer_retention_agreements')).rows[0].n,1);
    assert.equal(f.calls.payments,1);
  }finally{await f.close();}
});


test('fresh changed-total checkout is not consumed or charged, and conflicting accepted delivery is explicitly blocked', {skip:!dsn},async()=>{
  const f=await fixture();try{
    const p=await f.prepare();await f.upsells.accept(p.acceptance.id,p.token,f.consent(p),f.req);
    const row=(await f.pool.query('SELECT * FROM mulch_customer_subscriptions')).rows[0],cycle=(await f.pool.query(`INSERT INTO mulch_customer_subscription_cycles(id,subscription_id,cycle_number,due_at)
      VALUES($1,$2,1,$3) RETURNING *`,[randomUUID(),f.subscriptionId,f.due])).rows[0];
    f.controls.taxPoints=900;
    await assert.rejects(f.retention.createCycleCheckout(row,cycle,{...f.input,requestId:cycle.id}),{code:'customer_retention_changed'});
    assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM mulch_customer_retention_consumptions')).rows[0].n,0);assert.equal(f.calls.payments,1);
    assert.equal((await f.pool.query('SELECT submission_started_at FROM mulch_customer_subscription_cycles WHERE id=$1',[cycle.id])).rows[0].submission_started_at,null);
    await assert.rejects(f.retention.createCycleCheckout(row,cycle,{...f.input,requestId:cycle.id}),{code:'customer_retention_changed'});assert.equal(f.calls.payments,1);
  }finally{await f.close();}
  const conflict=await fixture();try{
    await conflict.pool.query(`CREATE TABLE mulch_customer_delivery_acceptances(action_id uuid,delivery_id uuid,subscription_id uuid);
      CREATE TABLE mulch_customer_delivery_seeds(delivery_id uuid,cycle_number integer);`);
    const delivery=randomUUID();await conflict.pool.query('INSERT INTO mulch_customer_delivery_seeds VALUES($1,1)',[delivery]);
    await conflict.pool.query('INSERT INTO mulch_customer_delivery_acceptances VALUES($1,$2,$3)',[randomUUID(),delivery,conflict.subscriptionId]);
    await assert.rejects(conflict.prepare(),{code:'customer_retention_changed'});assert.equal(conflict.calls.payments,1);
  }finally{await conflict.close();}
});

test('actual verification grant missing retention or subscription scope cannot create a retained cycle or charge', {skip:!dsn}, async()=>{
  for(const scopes of [['one_time','subscription'],['one_time','retention']]){
    const f=await fixture({scoped:true,scopes});try{
      assert.equal(f.retention.configured,true);assert.equal(await f.retention.ready(),true,'Readiness is not operation approval');
      const p=await f.prepare();await f.upsells.accept(p.acceptance.id,p.token,f.consent(p),f.req);
      const row=(await f.pool.query('SELECT * FROM mulch_customer_subscriptions')).rows[0];
      const cycle=(await f.pool.query(`INSERT INTO mulch_customer_subscription_cycles(id,subscription_id,cycle_number,due_at)
        VALUES($1,$2,1,$3) RETURNING *`,[randomUUID(),f.subscriptionId,f.due])).rows[0];
      await assert.rejects(f.retention.createCycleCheckout(row,cycle,{...f.input,requestId:cycle.id}),{code:'payment_authorization_operation_not_approved'});
      assert.equal(f.calls.payments,1);assert.equal(f.calls.orders,1);
      assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM mulch_customer_retention_consumptions')).rows[0].n,0);
      const budget=await f.authorization.status(f.store);assert.equal(budget.reservedPayments,1);assert.equal(budget.reservedGrossMinor,'1188');
    }finally{await f.close();}
  }
});
