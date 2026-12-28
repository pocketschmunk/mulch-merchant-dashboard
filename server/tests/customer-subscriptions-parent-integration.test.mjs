import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { createCustomerWhopAuth } from '../src/customer-whop-auth.js';
import { readFile, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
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
import { createCustomerSubscriptions, customerSubscriptionTerms } from '../src/customer-subscriptions.js';
import { createCustomerUpsells, CUSTOMER_UPSELLS_CONSENT_VERSION } from '../src/customer-upsells.js';
import { createCustomerUpsellsProvider } from '../src/customer-upsells-provider.js';
import { createCustomerRetention, retentionBasisPoints, customerRetentionTermsHash as hash } from '../src/customer-retention.js';
import { createCustomerFutureDeliveries } from '../src/customer-future-deliveries.js';
import { createCustomerSubscriptionPortalAdapter } from '../src/customer-subscription-portal-adapter.js';
import { discountedGoodsMinor, offerDiscountBasisPoints } from '../src/shopper-offer-pricing.js';
import { errorResponse } from '../src/security.js';
import { MERCHANT_WHOP_PARENT } from '../src/merchant-whop.js';

// Derived only from our own disposable PG16 cluster, never ambient DB URLs.
let dsn;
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
async function fixture({trialDays=0,deliveryLeadDays,freshInitial=false,priceMinor='1000',cadence='monthly',discountPercent=0,
  retentionPercent=15,shippingRate='100',taxMode='exclusive',taxPoints=800}={}){
  const url=new URL(dsn);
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
    for(const file of ['006_shopper_checkout.sql','007_shopper_orders.sql','008_shopper_completion.sql','009_customer_subscriptions.sql','010_customer_portal.sql','011_customer_upsells.sql','018_customer_subscription_portal_changes.sql','020_customer_portal_updates.sql','025_customer_delivery_execution.sql',
      '017_customer_whop_auth.sql','021_subscription_offer_extensions.sql','022_customer_offer_extensions.sql','026_customer_retention_execution.sql','031_customer_setup_outcomes.sql']){
      await pool.query(await readFile(new URL(`../migrations/${file}`,import.meta.url),'utf8'));
    }
    await pool.query(await readFile(new URL('../migrations/026_customer_retention_execution.sql',import.meta.url),'utf8'));
    const owner=randomUUID(),store=randomUUID(),flow=randomUUID(),offer=randomUUID(),shippingId=randomUUID(),reviewId=randomUUID(),subscriptionId=randomUUID();
    const account='biz_RetentionFixture',shopId='gid://shopify/Shop/91',domain='retention-fixture.myshopify.com',subject='user_RetentionFixture';
    const env={APP_ORIGIN:'https://retention.example.test',PAYLOAD_ENCRYPTION_KEY:'4'.repeat(64),WHOP_ENVIRONMENT:'production',
      WHOP_PLATFORM_ACCOUNT_ID:MERCHANT_WHOP_PARENT,WHOP_API_KEY:'SYNTHETIC_RETENTION_TRANSPORT_ONLY',MULCH_MERCHANT_WHOP_API_KEY:'SYNTHETIC_ONBOARDING_ONLY',
      MULCH_BILLING_API_KEY:'SYNTHETIC_BILLING_ONLY',MULCH_CUSTOMER_SUBSCRIPTIONS_ENABLED:'yes',MULCH_CUSTOMER_UPSELLS_ENABLED:'yes',MULCH_SHOPPER_CHECKOUT_ENABLED:'yes',
      MULCH_TRANSACTION_FEES_ENABLED:'yes',MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED:'true',LIVE_PAYMENT_ACTIVATION_APPROVED:'true',
      TAX_INCLUSIVE_SANDBOX_VERIFIED:'true',ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE:'true',BUYER_FEES_DISABLED_VERIFIED:'true', ...(freshInitial ? { APP_ORIGIN:'https://mulch-merchant-dashboard.onrender.com',
        MULCH_CUSTOMER_AUTH_ENABLED:'yes',MULCH_CUSTOMER_OAUTH_APP_ID:'app_kvKMQEHEskWmPe',MULCH_CUSTOMER_AUTH_KEY:'5'.repeat(64) } : {})};
    await pool.query('INSERT INTO mulch_users VALUES($1)',[owner]);
    await pool.query("INSERT INTO mulch_app_stores VALUES($1,$2,'Retention fixture',$3,'US','premium',true)",[store,owner,domain]);
    const shipping={currency:'usd',zones:[{country:'US',rateMinor:shippingRate,freeOverMinor:'0'}]};
    const offerConfig={name:'Original rate',productId:'gid://shopify/Product/91',cadence,discountPercent,trialDays,priceMinor,currency:'usd',taxMode,...(deliveryLeadDays===undefined?{}:{deliveryLeadDays})};
    await pool.query('INSERT INTO mulch_app_resources VALUES($1,$2,$3,1,$4,$5,$6),($7,$2,$8,1,$4,$9,$10),($11,$2,$12,1,$4,$13,$14)',
      [shippingId,store,'shipping','active','Shipping',JSON.stringify(shipping),offer,'subscription-rule','Original rate',JSON.stringify(offerConfig),
        flow,'cancel-flow','Stay for one next cycle',JSON.stringify({retentionDiscountPercent:retentionPercent})]);
    await pool.query('INSERT INTO mulch_app_consents VALUES($1,$2,$3,$4)',[randomUUID(),store,owner,POLICY_VERSION]);
    await pool.query(`INSERT INTO mulch_shopper_checkout_reviews(id,store_id,owner_id,shop_domain,shop_id,account_id,product_id,tax_code_id,tax_mode,
      allowed_variants,shipping_resource_id,shipping_version,expires_at,approved_by,enabled)
      VALUES($1,$2,$3,$4,$5,$6,'prod_RetentionFixture','ptc_RetentionFixture',$9,ARRAY['gid://shopify/ProductVariant/91'],$7,1,$8,$3,true)`,
    [reviewId,store,owner,domain,shopId,account,shippingId,new Date(Date.now()+60*86400000).toISOString(),taxMode]);
    await pool.query('INSERT INTO mulch_merchant_whop_accounts VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[store,owner,account,shopId,domain,MERCHANT_WHOP_PARENT,'bound',`mulch-store:${store}`]);
    const controls={genuine:true,taxPoints,price:major(priceMinor).toFixed(2),stock:10,hold:null,quoteAccount:account,location:'shipping_address',throwAfterPayment:false};
    const calls={http:[],quotes:0,payments:0,orders:0,nativeCounts:[]};const quotes=new Map(),payments=new Map(),orders=new Map();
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
        const price=decimalMinor(String(body.variant.initial_price)),points=BigInt(controls.taxPoints),denominator=taxMode==='inclusive'?10000n+points:10000n;
        const tax=(price*points+denominator/2n)/denominator,id=`pq_Retention${calls.quotes}`;
        result={id,account_id:controls.quoteAccount,currency:'usd',base_currency:'usd',tax_status:'calculated',tax_behavior:taxMode,
          located_by:controls.location,shipping_address:body.shipping_address,address:body.address,payment_id:null,promo_code_id:null,
          total:cents(price+(taxMode==='exclusive'?tax:0n)),tax_amount:cents(tax),expires_at:future()};quotes.set(id,result);
      }else if(path==='/api/v1/payments' && init.method==='POST'){
        calls.payments++;const q=quotes.get(body.quote_id),id=`pay_Retention${calls.payments}`;
        const quotedBody=JSON.parse(calls.http.findLast(c=>c.body&&JSON.parse(c.body).variant?.application_fee_amount!==undefined)?.body??'{}');
        result={id,account_id:account,quote_id:q.id,status:'paid',paid_at:new Date().toISOString(),amount_charged:q.total,tax_amount:q.tax_amount,
          presentment_refunded_amount:cents(0n),metadata:body.metadata,member_id:controls.paymentMemberNull?null:'mber_RetentionFixture',user:{id:subject},payment_method_id:body.payment_method_id??'payt_RetentionFixture',fee:decimalMinor(String(quotedBody.variant.application_fee_amount)).toString()};
        if(controls.paymentStatus){result.status=controls.paymentStatus;result.paid_at=null;result.client_secret='SYNTHETIC_SCA_SECRET';}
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
    const binding={storeId:store,ownerId:owner,shopDomain:domain,shopId,accountId:account,parentAccountId:MERCHANT_WHOP_PARENT,
      email:'merchant-retention@example.test',registeredCountry:'US',expiresAt:Date.now()+600000};
    const node=()=>({__typename:'ProductVariant',id:input.items[0].variantId,price:controls.price,taxable:true,requiresComponents:false,
      availableForSale:true,inventoryPolicy:'DENY',sellableOnlineQuantity:controls.stock,inventoryItem:{tracked:true,requiresShipping:true},
      product:{id:offerConfig.productId,title:'Physical retention item',status:'ACTIVE',publishedAt:new Date(Date.now()-86400000).toISOString(),
        requiresSellingPlan:false,sellingPlanGroups:{nodes:[]}}});
    const native={shop:domain,shopId,deadline:Date.now()+600000,async read(query,args){
      if(query.includes('MulchShopperPaidOrder'))return {shop:{id:shopId,myshopifyDomain:domain,plan:{partnerDevelopment:false}},
        orders:{pageInfo:{hasNextPage:false},nodes:orders.has(args.query)?[orders.get(args.query)]:[]}};
      return {shop:{id:shopId,myshopifyDomain:domain,currencyCode:'USD',taxesIncluded:taxMode==='inclusive',taxShipping:true},nodes:[node()]};},
      async createOrder(payload){calls.orders++;const result=nativeOrder(payload,`gid://shopify/Order/${90+calls.orders}`);
        verifyNativeOrder(result,payload);orders.set(`tag:${payload.order.tags[0]}`,result);return {order:{id:result.id},userErrors:[]};}};
    let ownershipActive=false;
    const context=async id=>{
      assert.equal(id,store);const row=await models.storeRow(owner,id),count={reads:0,catalog:0};calls.nativeCounts.push(count);
      const scopedNative={...native,deadline:Date.now()+24000,async read(query,args){
        assert.ok(++count.reads<=16,'Native ownership capability stays within sixteen reads');
        if(query.includes('Catalog'))count.catalog++;
        return native.read(query,args);
      }};
      const c={row,user:{id:owner},binding:{...binding,expiresAt:scopedNative.deadline},native:scopedNative,
        async assertCurrent(){await scopedNative.read('query SyntheticOwnershipIdentity',{});
          const current=await models.storeRow(owner,id);if(current.plan!=='premium'||current.shop_domain!==domain)throw new Error('store binding changed');
          return {row:current,binding:c.binding,native:scopedNative};}};return c;
    };
    const authority={context,async withStore(id,work){assert.equal(ownershipActive,false,'Concrete Shopify lock is nonreentrant');ownershipActive=true;
      try{return await work(await context(id));}finally{ownershipActive=false;}}};
    const review={async current(){return (await pool.query('SELECT * FROM mulch_shopper_checkout_reviews WHERE id=$1',[reviewId])).rows[0];},
      async verify(row,cart,b){return {approved:true,storeId:row.id,ownerId:row.owner_id,shopId:b.shopId,accountId:b.accountId,productId:cart.productId,
        reference:`shopper-review:${reviewId}`,expiresAt:future()};}};
    const shopify={async withPaidOrderOwnership(proof,work){assert.equal(proof.storeId,store);assert.equal(proof.accountId,account);
      return work({...native,deadline:Date.now()+24000});}};
    const writeback=createShopperOrderWriteback({pool,models,shopify,env});
    let retention;
    const checkout=createShopperCheckout({pool,models,provider,authority,review,env,retentionPricing:args=>retention.resolvePricing(args)});assert.equal(checkout.configured,true);
    const initial=discountPercent>0?await checkout.createWithOffer(store,input,{offerId:offer,offerVersion:1}):await checkout.create(store,input);
    const baseline=BigInt(discountedGoodsMinor(priceMinor,offerDiscountBasisPoints(discountPercent)).goodsMinor)+BigInt(shippingRate);
    assert.equal(initial.summary.grossMinor,(baseline+(taxMode==='exclusive'?(baseline*BigInt(taxPoints)+5000n)/10000n:0n)).toString());
    if(!trialDays&&!freshInitial){assert.equal((await checkout.pay(initial.id,initial.token,{confirmationToken:'ctok_RetentionFixture'})).status,'succeeded');
    assert.equal((await writeback.complete(initial.id)).state,'recorded');}
    const initialRow=await checkout.authorize(initial.id,initial.token),snapshot=openOrderSnapshot(initialRow,env.PAYLOAD_ENCRYPTION_KEY);
    const offerRow=(await pool.query('SELECT * FROM mulch_app_resources WHERE id=$1',[offer])).rows[0];
    const terms=customerSubscriptionTerms(offerRow,initialRow,snapshot),vault=new Vault(env.PAYLOAD_ENCRYPTION_KEY);
    const due=new Date(Date.now()+60000).toISOString();
    if(!trialDays&&!freshInitial){
    await pool.query(`INSERT INTO mulch_customer_subscriptions(id,store_id,owner_id,request_id,request_hash,offer_id,offer_version,initial_checkout_id,
      provider,environment,api_date,parent_account_id,account_id,shop_id,shop_domain,product_id,customer_subject,member_id,setup_intent_id,
      payment_method_id,terms,terms_hash,snapshot_ciphertext,accepted_at,state,current_cycle,next_renewal_at)
      VALUES($1,$2,$3,$4,$5,$6,1,$7,'whop','production',$8,$9,$10,$11,$12,'prod_RetentionFixture',$13,'mber_RetentionFixture','sint_RetentionFixture',
        'payt_RetentionFixture',$14,$15,$16,clock_timestamp(),'active',0,$17)`,[subscriptionId,store,owner,randomUUID(),hash(input),offer,initial.id,
      API_VERSION_DATE,MERCHANT_WHOP_PARENT,account,shopId,domain,subject,JSON.stringify(terms),hash(terms),
      vault.seal({input:snapshot.input,binding:snapshot.binding},`mulch-customer-subscription:${subscriptionId}`),due]);
    const a=(await pool.query('SELECT * FROM mulch_fee_attempts WHERE store_id=$1',[store])).rows[0];
    await pool.query(`INSERT INTO mulch_customer_subscription_cycles(id,subscription_id,cycle_number,due_at,checkout_id,submission_started_at,payment_id,attempt_id,state)
      VALUES($1,$2,0,$6,$3,$6,$4,$5,'paid')`,[randomUUID(),subscriptionId,initial.id,a.payment_id,a.id,a.counted_at]);
    }
    const req={method:'POST',headers:{origin:env.APP_ORIGIN,'x-mulch-customer-csrf':'C'.repeat(43)}};
    const customers={async authenticate(request,scope){assert.equal(scope.storeId,store);assert.equal(scope.accountId,account);
      if(!controls.genuine || request.method==='POST'&&request.headers['x-mulch-customer-csrf']!=='C'.repeat(43))throw new Error('buyer/CSRF rejected');
      return {provider:'whop',subject,accountId:account,expiresAt:future()};},async portalSession(){return {authenticated:true,csrfToken:'C'.repeat(43),expiresAt:future()};}};
    retention=createCustomerRetention({pool,env,models,provider,authority,review,shopperCheckout:checkout});
    const extensions=createCustomerUpsellsProvider({pool,env,models,provider,authority,review,customers,shopperCheckout:checkout,retentionRuntime:retention});
    const upsells=createCustomerUpsells({pool,env,models,shopperAuthority:authority,shopperCheckout:checkout,provider,review,customers,upsellsProvider:extensions});
    const storeRow=await models.storeRow(owner,store);
    await upsells.publish({user:{id:owner}},storeRow,flow,{version:1});
    const intent=trialDays||freshInitial?null:await extensions.createCancellationIntent(req,subscriptionId,{requestId:randomUUID(),requested:true});
    let customerAuth;
    const authCalls = [];
    if (freshInitial) {
      customerAuth = createCustomerWhopAuth({ pool, models, env, shopperCheckout: checkout, authority, fetcher: async (url, init) => {
        const path = new URL(url).pathname; authCalls.push({ path, method: init.method, body: init.body && JSON.parse(init.body) });
        let result;
        if (path === '/oauth/token') result = { token_type: 'Bearer', access_token: 'SYNTHETIC_REAL_AUTH_TRANSPORT',
          expires_in: 3600, scope: 'openid member:payment_methods:use' };
        else if (path === '/oauth/userinfo') result = { sub: controls.authSubject ?? subject };
        else if (path === '/api/v1/setup_intents') result = { id: 'sint_RetentionFixture', account_id: account,
          user: { id: subject }, member_id: 'mber_RetentionFixture', payment_method_id: 'payt_RetentionFixture',
          payment_method_type: 'card', status: 'succeeded' };
        else assert.fail(`Unexpected synthetic auth path ${path}`);
        return new Response(JSON.stringify(result), { headers: { 'Content-Type': 'application/json' } });
      } });
      assert.equal(customerAuth.configured, true); assert.equal(await customerAuth.ready(), true);
    }
    let cookie, csrf;
    const authCall = async (suffix, body, query = '') => {
      const method = suffix === 'callback' || suffix === 'session' ? 'GET' : 'POST';
      const path = suffix === 'callback' ? '/api/customer-auth/callback' + query
        : `/api/customer-auth/checkouts/${initial.id}/offers/${offer}/${suffix}`;
      const request = Readable.from(method === 'GET' ? [] : [Buffer.from(JSON.stringify(body ?? {}))]);
      Object.assign(request, { method, headers: { origin: env.APP_ORIGIN, 'content-type': 'application/json',
        'x-mulch-checkout-token': initial.token, ...(cookie ? { cookie } : {}), ...(csrf ? { 'x-mulch-customer-csrf': csrf } : {}) } });
      const response = { status: 0, headers: {}, raw: '', setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
        writeHead(status, headers) { this.status = status; Object.assign(this.headers, headers); }, end(raw = '') { this.raw += raw; } };
      assert.equal(await customerAuth.handle(request, response, new URL(path, env.APP_ORIGIN)), true);
      if (response.headers['set-cookie']) cookie = response.headers['set-cookie'].split(';')[0];
      const data = response.raw ? JSON.parse(response.raw) : null;
      if (data?.csrf) csrf = data.csrf;
      req.headers = { ...req.headers, cookie, 'x-mulch-customer-csrf': csrf, 'x-mulch-checkout-token': initial.token };
      return { status: response.status, data };
    };
    const signIn = async () => {
      assert.equal((await authCall('prepare')).status, 200);
      const started = await authCall('start'); assert.equal(started.status, 200);
      const state = new URL(started.data.authorizeUrl).searchParams.get('state');
      assert.equal((await authCall('callback', null, '?' + new URLSearchParams({ state, code: 'synthetic-parent-auth-code' }))).status, 303);
      assert.equal((await authCall('session')).data.signedIn, true);
    };
    const prepare=()=>upsells.prepare('retention',intent.id,flow,intent.token,{},req);
    const consent=p=>({accepted:true,consentVersion:CUSTOMER_UPSELLS_CONSENT_VERSION,expectedGrossMinor:p.retentionPricing.grossMinor,retentionTermsHash:p.retentionTermsHash});
    return {pool,close,env,models,provider,authority,review,checkout,writeback,retention,extensions,upsells,store,owner,flow,offer,subscriptionId,subject,
      initial,terms,due,req,input,intent,prepare,consent,calls,controls,orders,payments,vault,repository,storeRow,account,shopId,domain,
      customerAuth,authCalls,authCall,signIn};
  }catch(e){await close();throw e;}
}

function integration(f, { delivery = false, retention = false, retentionRuntime: suppliedRetention, retentionReadFailure = false,
  loseSeedResponse = false, missingMember = false } = {}) {
  const trace = [], clients = new Set(); let sequence = 0, lost = false;
  const trackedPool = { query: f.pool.query.bind(f.pool), async connect() {
    const actual = await f.pool.connect();
    const client = { id: ++sequence, inTransaction: false, locks: new Map(), async query(sql, values) {
      if (retentionReadFailure && sql.includes('FROM mulch_customer_retention_agreements')) throw Error('Synthetic private agreement read failure');
      const result = await actual.query(sql, values), q = sql.replace(/\s+/g, ' ').trim();
      trace.push({ kind: 'sql', client: client.id, sql: q });
      if (q === 'BEGIN') { assert.equal(client.inTransaction, false, 'Lifecycle hooks must not nest a parent transaction'); client.inTransaction = true; }
      if (q === 'COMMIT' || q === 'ROLLBACK') client.inTransaction = false;
      if (q.includes('pg_try_advisory_lock') && result.rows[0]?.locked) client.locks.set(values[0], (client.locks.get(values[0]) ?? 0) + 1);
      if (q.includes('pg_advisory_unlock')) client.locks.set(values[0], client.locks.get(values[0]) - 1);
      return result;
    }, release(broken) { assert.equal(client.inTransaction, false); actual.release(broken); } };
    clients.add(client); return client;
  } };
  const hook = (name, work) => async (input, options) => {
    const client = options?.client;
    assert.ok(client && clients.has(client), `${name} uses the parent's actual locked connection`);
    assert.equal(client.inTransaction, false, `${name} runs outside any parent transaction`);
    assert.equal(client.locks.get(`mulch-customer-subscription:${input.subscriptionId}`), 1, `${name} retains the original subscription session lock`);
    trace.push({ kind: name, client: client.id, input: clone(input) });
    const result = await work(input, options);
    if (name === 'seedFutureDelivery' && loseSeedResponse && !lost) { lost = true; throw Error('Synthetic response lost AFTER delivery seed COMMIT'); }
    return result;
  };
  const engine = createCustomerFutureDeliveries({ pool: trackedPool, models: f.models, deliveryVault: f.vault,
    shopperCheckout: f.checkout, executionHooksInstalled: true });
  const futureDeliveries = Object.fromEntries(Object.entries(engine).map(([name, value]) => [name,
    ['hasDelivery','seedFutureDelivery','prepareCycle','bindCycleCheckout','finalizeOrder'].includes(name) ? hook(name, value) : value]));
  const checkout = { ...f.checkout, async createForSubscription(...args) {
    const held = [...clients].filter(c => [...c.locks.values()].some(v => v === 1));
    assert.equal(held.length, 1, 'Concrete checkout creation retains the parent subscription lock, but owns its own Shopify/SQL transaction');
    trace.push({ kind: 'createForSubscription', client: held[0].id, input: clone(args[1]) });
    return f.checkout.createForSubscription(...args);
  } };
  const retentionRuntime = suppliedRetention === undefined ? { ...f.retention, async guardAcceptedCycle(...args) {
    const options = args[5]; assert.ok(options.context); assert.equal(typeof options.readCatalog, 'boolean');
    trace.push({ kind: 'guardAcceptedCycle', readCatalog: options.readCatalog });
    return f.retention.guardAcceptedCycle(...args);
  } } : suppliedRetention;
  const subscriptionProvider = { paymentProvider: f.provider, guard() {}, async permissions(_account, actions) {
    return { data: actions.map(action => ({ action, granted: true })) };
  }, async setupIntent(id) { return { id, account_id: f.account, user: { id: f.subject }, member_id: 'mber_RetentionFixture',
    status: 'succeeded', payment_method_id: 'payt_RetentionFixture', payment_method_type: 'card' };
  }, async member(id) {
    trace.push({ kind: 'member' });
    if (missingMember) throw new Error('Synthetic pre-purchase member has not materialized.');
    return { id, account_id: f.account, user: { id: f.subject }, status: 'joined' };
  } };
  const customers = f.customerAuth ?? { async authenticate() { return { provider: 'whop', subject: f.subject, accountId: f.account, expiresAt: future() }; } };
  const controller = createCustomerSubscriptions({ pool: trackedPool, env: f.env, models: f.models, provider: f.provider,
    shopperCheckout: checkout, shopperOrders: f.writeback, authority: f.authority, review: f.review, customers,
    subscriptionProvider, completion: { async enqueueCheckout() { return true; } },
    ...(delivery ? { futureDeliveries } : {}), ...(retention ? { retention: retentionRuntime } : {}) });
  assert.equal(controller.configured, true);
  return { controller, engine, trace };
}
async function withHttp(f, controller, work) {
  const server = createServer((req, res) => { void controller.handle(req, res, new URL(req.url, f.env.APP_ORIGIN))
    .then(handled => { if (!handled) res.writeHead(404).end(); }).catch(error => errorResponse(res, error)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { return await work(async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: body ? 'POST' : 'GET',
      headers: { Origin: f.env.APP_ORIGIN, 'Content-Type': 'application/json', 'x-mulch-checkout-token': f.initial.token,
        ...(f.req.headers.cookie ? { cookie:f.req.headers.cookie, 'x-mulch-customer-csrf':f.req.headers['x-mulch-customer-csrf'] } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json() };
  }); } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
async function clockAt(f, due, work) {
  const original = Date.now; Date.now = () => Date.parse(due) + 1000;
  try {
    return await work();
  } finally { Date.now = original; }
}
async function row(f, table, field, id) { return (await f.pool.query(`SELECT * FROM ${table} WHERE ${field}=$1`, [id])).rows[0]; }

test('parent concrete integration owns one disposable PG16 cluster and never uses ambient databases', { timeout: 120000 }, async t => {
  const run = promisify(execFile), bin = '/usr/lib/postgresql/16/bin', directory = await mkdtemp(join(tmpdir(), 'mulch-subscription-parent-'));
  const net = createNetServer(); await new Promise(resolve => net.listen(0, '127.0.0.1', resolve));
  const port = net.address().port; await new Promise(resolve => net.close(resolve)); let started = false;
  try {
    await run(join(bin, 'initdb'), ['-D', directory, '-A', 'trust', '-U', 'subscription_parent', '--no-locale', '--encoding=UTF8']);
    await run(join(bin, 'pg_ctl'), ['-D', directory, '-l', join(directory, 'server.log'), '-o', `-h 127.0.0.1 -p ${port} -k ${directory}`, '-w', 'start']); started = true;
    const admin = new pg.Pool({ host: '127.0.0.1', port, user: 'subscription_parent', database: 'postgres' });
    try { await admin.query('CREATE DATABASE subscription_parent_test'); } finally { await admin.end(); }
    dsn = `postgresql://subscription_parent@127.0.0.1:${port}/subscription_parent_test`;

    for(const scenario of ['paid','sca-lost-start-response','unknown-post','revoked-pre-post','expired-pre-post']) {
      await t.test(`genuine OAuth/setup + exact private initial payer: ${scenario}`,async()=>{
        const f=await fixture({freshInitial:true});
        try {
          const i=integration(f,{missingMember:true});
          await f.signIn();
          const setup=await f.authCall('setup',{requestId:randomUUID(),termsHash:hash(f.terms),confirmationToken:'ctok_SetupOnly',accepted:true,allowOffSession:true});
          assert.equal(setup.status,200,JSON.stringify(setup));assert.equal(setup.data.status,'succeeded');
          const acceptedSetup=(await f.pool.query('SELECT * FROM mulch_customer_setup_intents')).rows[0];
          assert.equal(acceptedSetup.native_id,'sint_RetentionFixture');assert.equal(acceptedSetup.subject,f.subject);
          assert.equal(acceptedSetup.member_id,'mber_RetentionFixture');assert.equal(acceptedSetup.payment_method_id,'payt_RetentionFixture');
          assert.equal(f.calls.payments,0);
          f.controls.paymentMemberNull=true; // Exact same synthetic setup/subject/method, before a Member joins.
          if(scenario==='sca-lost-start-response')f.controls.paymentStatus='requires_action';
          if(scenario==='unknown-post')f.controls.throwAfterPayment=true;
          const nativePost=f.provider.createPayment.bind(f.provider);
          f.provider.createPayment=async(...args)=>{
            const c=(await f.pool.query('SELECT * FROM mulch_customer_subscription_cycles WHERE cycle_number=0')).rows[0];
            assert.ok(c.submission_started_at,'Submission marker is visible on another connection BEFORE native POST');
            assert.equal(c.state,'submitting');
            assert.equal(args[0].member_id,acceptedSetup.member_id);assert.equal(args[0].payment_method_id,acceptedSetup.payment_method_id);
            assert.equal(args[0].off_session,false);assert.equal('confirmation_token' in args[0],false);
            return nativePost(...args);
          };
          if(scenario.endsWith('pre-post')){
            const claim=f.repository.claim.bind(f.repository);
            f.repository.claim=async(...args)=>{const result=await claim(...args);
              if(result)await f.pool.query(scenario==='revoked-pre-post'
                ? 'UPDATE mulch_customer_auth_sessions SET revoked_at=clock_timestamp()'
                : "UPDATE mulch_customer_auth_sessions SET expires_at=created_at+interval '1 microsecond'");
              return result;};
          }
          await withHttp(f,i.controller,async request=>{
            const e=await request('/api/customer-subscriptions/enrollments',{requestId:randomUUID(),checkoutId:f.initial.id,offerId:f.offer,
              setupIntentId:setup.data.nativeSetupIntentId,termsHash:setup.data.termsHash,accepted:true,allowOffSession:true});
            assert.equal(e.status,201,JSON.stringify(e));assert.equal(e.data.state,'enrolled');
            const path=`/api/customer-subscriptions/${e.data.id}`,body={confirmed:true,termsHash:setup.data.termsHash};
            const result=await request(path+'/start',body);assert.equal(result.status,200,JSON.stringify(result));
            const nativePayment=f.payments.get('pay_Retention1');
            if(nativePayment){assert.equal(nativePayment.member_id,null);assert.equal(nativePayment.user.id,acceptedSetup.subject);
              assert.equal(nativePayment.payment_method_id,acceptedSetup.payment_method_id);assert.equal(nativePayment.account_id,acceptedSetup.account_id);}
            if(scenario==='sca-lost-start-response'){
              const action=await f.checkout.get(f.initial.id,f.initial.token);
              assert.equal(action.status,'pending');assert.equal(action.action.clientSecret,'SYNTHETIC_SCA_SECRET');
              const actionRow=(await f.pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1',[f.initial.id])).rows[0];
              assert.equal(f.vault.open(actionRow.action_ciphertext,`mulch-shopper-action:${f.initial.id}`).paymentId,nativePayment.id);
              assert.equal((await request(path)).data.state,'enrolled');assert.equal(f.calls.payments,1);
            }
            const original=(await f.pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1',[f.initial.id])).rows[0];
            const command=f.vault.open(original.engine_input_ciphertext,`mulch-shopper-command:${original.id}`);
            assert.deepEqual(command.credential,{memberId:acceptedSetup.member_id,paymentMethodId:acceptedSetup.payment_method_id,offSession:false});
            assert.deepEqual(command.savedBuyer,{subject:f.subject,accountId:f.account,memberId:acceptedSetup.member_id,paymentMethodId:acceptedSetup.payment_method_id,methodVersion:0});
            assert.equal(i.trace.filter(v=>v.kind==='member').length,0,'A joined member is never needed for first purchase');
            assert.ok(f.calls.nativeCounts.every(c=>c.reads<=16),'Real private auth hook never duplicates ownership reads or nests a lock');
            if(scenario==='paid'){
              assert.equal(result.data.state,'active',JSON.stringify(result));assert.equal(f.calls.payments,1);assert.equal(f.calls.orders,1);
            }else if(scenario==='sca-lost-start-response'){
              assert.equal(result.data.state,'enrolled');assert.equal(f.calls.payments,1);assert.equal(f.calls.orders,0);
              const payment=f.payments.get('pay_Retention1');payment.status='paid';payment.paid_at=new Date().toISOString();
              const recovered=await request(path);assert.equal(recovered.status,200,JSON.stringify(recovered));assert.equal(recovered.data.state,'active');
              assert.equal(f.calls.payments,1);assert.equal(f.calls.orders,1);
              await f.pool.query("UPDATE mulch_customer_subscriptions SET next_renewal_at=clock_timestamp()-interval '1 second' WHERE id=$1",[e.data.id]);
              assert.equal((await request(path)).status,200);assert.equal(f.calls.payments,1);assert.equal(f.calls.orders,1);
            }else if(scenario==='unknown-post'){
              const a=(await f.pool.query('SELECT * FROM mulch_fee_attempts')).rows[0];assert.equal(a.payment_id,null);assert.ok(a.first_submit_at);
              const slot=(await f.repository.getStore(f.store)).pending_attempt_id;
              assert.equal((await request(path)).status,200);assert.equal((await request(path+'/start',body)).status,200);
              assert.equal(f.calls.payments,1);assert.equal((await f.repository.getStore(f.store)).pending_attempt_id,slot);
              const event=await i.controller.paymentEvent({type:'payment.succeeded',paymentId:'pay_Retention1',accountId:f.account,attemptId:a.id});
              assert.equal(event.state,'active');assert.equal(f.calls.orders,1);assert.equal(f.calls.payments,1);
            }else{
              assert.equal(f.calls.payments,0);assert.equal(f.calls.orders,0);
              const a=(await f.pool.query('SELECT * FROM mulch_fee_attempts')).rows[0];assert.equal(a.status,'unknown');assert.ok(a.first_submit_at);assert.equal(a.payment_id,null);
              const slot=(await f.repository.getStore(f.store)).pending_attempt_id;assert.equal(slot,a.id);
              await f.pool.query("UPDATE mulch_customer_auth_sessions SET revoked_at=NULL,expires_at=created_at+interval '1 hour'");
              assert.equal((await request(path+'/start',body)).status,200);assert.equal((await request(path)).status,200);
              assert.equal((await f.repository.getStore(f.store)).pending_attempt_id,slot);assert.equal(f.calls.payments,0);
            }
            assert.equal((await f.pool.query('SELECT count(*)::int n FROM mulch_customer_subscription_cycles')).rows[0].n,1);
            assert.deepEqual((await f.pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1',[f.initial.id])).rows[0],original);
            assert.equal(f.authCalls.filter(c=>c.path==='/api/v1/setup_intents').length,1);
            assert.ok(f.authCalls.filter(c=>c.path==='/oauth/userinfo').length>5,'The payer rechecks real native session identity');
          });
        }finally{await f.close();}
      });
    }

    await t.test('trial enrollment commits before same-client policy seeding; replay recovers lost seed reply without any payment or duplicate receipt', async () => {
      for (const loseSeedResponse of [false, true]) {
        const f = await fixture({ trialDays: 1, deliveryLeadDays: 2 });
        try {
          const i = integration(f, { delivery: true, loseSeedResponse, missingMember: true });
          await withHttp(f, i.controller, async request => {
            const terms = await request(`/api/customer-subscriptions/checkouts/${f.initial.id}/offers/${f.offer}`); assert.equal(terms.status, 200);
            const input = { requestId: randomUUID(), checkoutId: f.initial.id, offerId: f.offer, setupIntentId: 'sint_RetentionFixture',
              termsHash: terms.data.termsHash, accepted: true, allowOffSession: true };
            const enrolled = await request('/api/customer-subscriptions/enrollments', input);
            assert.equal(enrolled.status, loseSeedResponse ? 503 : 201, JSON.stringify(enrolled));
            const s = (await f.pool.query('SELECT * FROM mulch_customer_subscriptions')).rows[0];
            assert.equal(s.state, 'trialing'); assert.equal(s.current_cycle, 0); assert.equal(f.calls.payments, 0); assert.equal(f.calls.orders, 0);
            const insertion = i.trace.findIndex(e => e.kind === 'sql' && e.sql.startsWith('INSERT INTO mulch_customer_subscriptions('));
            const commit = i.trace.findIndex((e, n) => n > insertion && e.kind === 'sql' && e.sql === 'COMMIT');
            const seed = i.trace.findIndex(e => e.kind === 'seedFutureDelivery');
            assert.ok(commit > insertion && seed > commit); assert.equal(i.trace[seed].client, i.trace[commit].client);
            const delivery = (await f.pool.query('SELECT * FROM mulch_customer_portal_deliveries')).rows[0];
            assert.equal(delivery.cycle_number, 1); assert.equal(delivery.delivery_at.toISOString(), new Date(s.trial_ends_at.getTime() + 2 * 86400000).toISOString());
            const receipt = await row(f, 'mulch_customer_delivery_seeds', 'delivery_id', delivery.id);
            assert.equal(receipt.source, 'accepted-subscription-delivery-policy'); assert.equal(receipt.policy_hash, hash(s.terms.deliveryPolicy));
            const originalNow = Date.now, afterCartExpiry = originalNow() + 20*60000;
            let replay; Date.now = () => afterCartExpiry;
            try { replay = await request('/api/customer-subscriptions/enrollments', input); } finally { Date.now = originalNow; }
            assert.equal(replay.status, 201, JSON.stringify(replay)); assert.equal(replay.data.id, s.id);
            assert.equal((await f.pool.query('SELECT count(*)::int n FROM mulch_customer_delivery_seeds')).rows[0].n, 1);
            assert.equal((await f.pool.query('SELECT count(*)::int n FROM mulch_customer_subscription_cycles')).rows[0].n, 1);
            assert.equal(f.calls.payments, 0); assert.equal(f.calls.orders, 0);
            assert.equal(i.trace.filter(e => e.kind === 'member').length, 0, 'Native succeeded setup suffices before the first purchase');
            const bad = await request('/api/customer-subscriptions/enrollments', { ...input, setupIntentId: 'sint_Changed' }); assert.equal(bad.status, 409);
          });
        } finally { await f.close(); }
      }
    });
    await t.test('legacy trial with no accepted delivery policy never invents a date or calls a seed hook', async () => {
      const f = await fixture({ trialDays: 1 });
      try {
        const i = integration(f, { delivery: true });
        await withHttp(f, i.controller, async request => {
          const terms = await request(`/api/customer-subscriptions/checkouts/${f.initial.id}/offers/${f.offer}`); assert.equal(terms.status, 200);
          const result = await request('/api/customer-subscriptions/enrollments', { requestId: randomUUID(), checkoutId: f.initial.id, offerId: f.offer,
            setupIntentId: 'sint_RetentionFixture', termsHash: terms.data.termsHash, accepted: true, allowOffSession: true }); assert.equal(result.status, 201);
        });
        assert.equal(i.trace.filter(e => ['hasDelivery','seedFutureDelivery'].includes(e.kind)).length, 0);
        assert.equal((await f.pool.query('SELECT count(*)::int n FROM mulch_customer_delivery_seeds')).rows[0].n, 0);
        assert.equal(f.calls.payments, 0);
      } finally { await f.close(); }
    });
    await t.test('actual delivery prepare -> trusted createForSubscription -> bind -> captured original order finalization shares the parent lock; unknown never reposts', async () => {
      for (const unknown of [false, true]) {
        const f = await fixture({ deliveryLeadDays: 2 });
        try {
          const i = integration(f, { delivery: true });
          const scope = { row: f.storeRow, storeId: f.store, accountId: f.account, customerId: f.subject, subscriptionId: f.subscriptionId };
          const seed = await i.engine.seedFutureDelivery({ ...scope, cycleNumber: 1, deliveryAt: new Date(Date.parse(f.due) + 2 * 86400000).toISOString() });
          f.controls.throwAfterPayment = unknown;
          await clockAt(f, f.due, async () => {
            let result = await i.controller.processSubscription(f.subscriptionId);
            if (unknown) {
              const a = (await f.pool.query('SELECT * FROM mulch_fee_attempts ORDER BY created_at')).rows[1];
              assert.equal(a.payment_id, null); await i.controller.processSubscription(f.subscriptionId);
              assert.equal(f.calls.payments, 2); assert.equal(f.calls.orders, 1);
              result = await i.controller.paymentEvent({ type: 'payment.succeeded', paymentId: 'pay_Retention2', accountId: f.account, attemptId: a.id });
            }
            assert.equal(result.state, 'active', JSON.stringify(result)); assert.equal(result.currentCycle, 1);
            assert.equal(f.calls.payments, 2); assert.equal(f.calls.orders, 2);
            const hooks = i.trace.filter(e => ['prepareCycle','createForSubscription','bindCycleCheckout','finalizeOrder'].includes(e.kind));
            assert.deepEqual(hooks.map(e => e.kind), ['prepareCycle','createForSubscription','bindCycleCheckout','finalizeOrder']);
            // Event reconciliation legitimately reacquires a new session after an unknown result.
            assert.ok(hooks.slice(0, 3).every(e => e.client === hooks[0].client));
            if (!unknown) assert.equal(hooks[3].client, hooks[0].client);
            const d = await row(f, 'mulch_customer_portal_deliveries', 'id', seed.deliveryId); assert.equal(d.state, 'billed');
            const c = (await f.pool.query('SELECT * FROM mulch_customer_subscription_cycles WHERE cycle_number=1')).rows[0]; assert.equal(c.state, 'paid');
            const o = await row(f, 'mulch_shopper_orders', 'checkout_id', c.checkout_id);
            const originalOrder = [...f.orders.values()][1];
            assert.equal(originalOrder.customAttributes.find(a => a.key === 'mulch_delivery_id').value, seed.deliveryId);
            assert.equal(originalOrder.customAttributes.find(a => a.key === 'mulch_requested_delivery_at').value, d.delivery_at.toISOString());
            assert.equal(o.shopify_order_id, originalOrder.id);
            assert.equal((await f.pool.query('SELECT count(*)::int n FROM mulch_customer_delivery_orders')).rows[0].n, 1);
            const nextDelivery = (await f.pool.query('SELECT * FROM mulch_customer_portal_deliveries WHERE cycle_number=2')).rows[0];
            assert.equal(nextDelivery.delivery_at.toISOString(), new Date(Date.parse(result.nextRenewalAt) + 2*86400000).toISOString());
            const nextSeed = await row(f, 'mulch_customer_delivery_seeds', 'delivery_id', nextDelivery.id);
            assert.equal(nextSeed.source, 'accepted-subscription-delivery-policy'); assert.equal(nextSeed.policy_hash, hash(f.terms.deliveryPolicy));
            await i.controller.processSubscription(f.subscriptionId); assert.equal(f.calls.payments, 2); assert.equal(f.calls.orders, 2);
          });
        } finally { await f.close(); }
      }
    });
    await t.test('actual accepted retention runs one cycle at exact accepted totals within sixteen reads, then restores the original renewal', async () => {
      for (const unknown of [false, true]) {
      const f = await fixture();
      try {
        const p = await f.prepare(); await f.upsells.accept(p.acceptance.id, p.token, f.consent(p), f.req);
        const i = integration(f, { retention: true });
        f.controls.throwAfterPayment = unknown;
        await clockAt(f, f.due, async () => {
          let result = await i.controller.processSubscription(f.subscriptionId);
          if (unknown) {
            const a = (await f.pool.query('SELECT * FROM mulch_fee_attempts ORDER BY created_at')).rows[1];
            assert.equal(a.payment_id, null); await i.controller.processSubscription(f.subscriptionId);
            assert.equal(f.calls.payments, 2); assert.equal(f.calls.orders, 1);
            result = await i.controller.paymentEvent({ type: 'payment.succeeded', paymentId: 'pay_Retention2', accountId: f.account, attemptId: a.id });
          }
          assert.equal(result.state, 'active', JSON.stringify(result)); assert.equal(result.currentCycle, 1);
        });
        f.controls.throwAfterPayment = false;
        assert.deepEqual(i.trace.filter(e => e.kind === 'guardAcceptedCycle').map(e => e.readCatalog), [true, false, false, false, false, true]);
        assert.ok(f.calls.nativeCounts.some(c => c.reads === 14), JSON.stringify(f.calls.nativeCounts));
        assert.ok(f.calls.nativeCounts.every(c => c.reads <= 16));
        const retainedCycle = (await f.pool.query('SELECT * FROM mulch_customer_subscription_cycles WHERE cycle_number=1')).rows[0];
        const retainedCheckout = await row(f, 'mulch_shopper_checkouts', 'id', retainedCycle.checkout_id);
        assert.equal(retainedCheckout.gross_minor, '1026'); assert.equal(retainedCheckout.price_minor, '950'); assert.equal(retainedCheckout.tax_minor, '76');
        const retainedSnapshot = openOrderSnapshot(retainedCheckout, f.env.PAYLOAD_ENCRYPTION_KEY);
        assert.equal(retainedSnapshot.discountMinor, '150'); assert.equal(retainedSnapshot.shippingMinor, '100');
        const s = await row(f, 'mulch_customer_subscriptions', 'id', f.subscriptionId);
        assert.deepEqual(s.terms, f.terms); assert.equal(s.terms.grossMinor, '1188');
        const guards = i.trace.filter(e => e.kind === 'guardAcceptedCycle').length;
        await clockAt(f, s.next_renewal_at.toISOString(), async () => {
          const result = await i.controller.processSubscription(f.subscriptionId); assert.equal(result.state, 'active', JSON.stringify(result)); assert.equal(result.currentCycle, 2);
        });
        const restoredCycle = (await f.pool.query('SELECT * FROM mulch_customer_subscription_cycles WHERE cycle_number=2')).rows[0];
        const restored = await row(f, 'mulch_shopper_checkouts', 'id', restoredCycle.checkout_id); assert.equal(restored.gross_minor, '1188');
        assert.equal(openOrderSnapshot(restored, f.env.PAYLOAD_ENCRYPTION_KEY).config.offerPricing, undefined);
        assert.equal(i.trace.filter(e => e.kind === 'guardAcceptedCycle').length, guards);
        assert.deepEqual(await row(f, 'mulch_shopper_checkouts', 'id', retainedCheckout.id), retainedCheckout);
        assert.equal((await f.pool.query('SELECT count(*)::int n FROM mulch_customer_retention_consumptions')).rows[0].n, 1);
        assert.equal(f.calls.payments, 3); assert.equal(f.calls.orders, 3);
        const portal = createCustomerSubscriptionPortalAdapter({ pool:f.pool, models:f.models, deliveryVault:f.vault });
        const scope = { row:f.storeRow, storeId:f.store, accountId:f.account, customerId:f.subject, subscriptionId:f.subscriptionId };
        const actionId = randomUUID();
        await portal.pause({ ...scope, actionId, idempotencyKey:actionId });
        const paused = await portal.getSubscription(scope);
        // This fast-forward fixture intentionally has a one-minute first renewal,
        // not a genuine monthly cadence. All persisted adjusted-price/order proof
        // must pass first, before the independent cadence guard rejects it.
        assert.equal(paused.capabilities.resume, false);
        assert.equal(paused.capabilityReasons.resume, 'paid_cycle_cadence_mismatch', JSON.stringify(paused));
        assert.equal(f.calls.payments, 3); assert.equal(f.calls.orders, 3);
      } finally { await f.close(); }
      }
    });
    await t.test('retention quote bracketing skips stock reads but the actual immediate POST guard catches changed stock without another payment', async () => {
      const f = await fixture();
      try {
        const p = await f.prepare(); await f.upsells.accept(p.acceptance.id, p.token, f.consent(p), f.req);
        const originalQuote = f.provider.quote.bind(f.provider);
        f.provider.quote = async (body, key) => { const result = await originalQuote(body, key);
          if (body.variant.application_fee_amount !== undefined) f.controls.stock = 0;
          return result;
        };
        const i = integration(f, { retention: true });
        await clockAt(f, f.due, async () => { await i.controller.processSubscription(f.subscriptionId); await i.controller.processSubscription(f.subscriptionId); });
        assert.deepEqual(i.trace.filter(e => e.kind === 'guardAcceptedCycle').map(e => e.readCatalog), [true, false, false, false, false, true]);
        assert.equal(f.calls.payments, 1); assert.equal(f.calls.orders, 1); assert.ok(f.calls.nativeCounts.every(c => c.reads <= 16));
      } finally { await f.close(); }
    });
    await t.test('durable accepted retention blocks disabled, missing, unavailable runtime and failed agreement reads before any checkout/payment', async () => {
      for (const mode of ['disabled', 'missing', 'unavailable', 'read-failure']) {
        const f = await fixture();
        try {
          const p = await f.prepare(); await f.upsells.accept(p.acceptance.id, p.token, f.consent(p), f.req);
          const original = await row(f, 'mulch_shopper_checkouts', 'id', f.initial.id);
          const agreement = await row(f, 'mulch_customer_retention_agreements', 'id', p.acceptance.id), quotes = f.calls.quotes;
          const disabled = createCustomerRetention({ pool: f.pool, env: { ...f.env, MULCH_CUSTOMER_UPSELLS_ENABLED: 'no' },
            models: f.models, provider: f.provider, authority: f.authority, review: f.review, shopperCheckout: f.checkout });
          assert.equal(disabled.configured, false);
          const runtime = mode === 'disabled' ? disabled : mode === 'missing' ? null
            : mode === 'unavailable' ? { ...f.retention, async ready() { return false; } } : f.retention;
          const i = integration(f, { retention: true, retentionRuntime: runtime, retentionReadFailure: mode === 'read-failure' });
          await clockAt(f, f.due, async () => {
            const result = await i.controller.processSubscription(f.subscriptionId); assert.equal(result.state, 'blocked');
          });
          const next = (await f.pool.query('SELECT * FROM mulch_customer_subscription_cycles WHERE cycle_number=1')).rows[0];
          assert.equal(next.checkout_id, null); assert.equal(next.submission_started_at, null); assert.equal(next.attempt_id, null);
          assert.equal((await f.pool.query('SELECT count(*)::int n FROM mulch_shopper_checkouts')).rows[0].n, 1);
          assert.equal((await f.pool.query('SELECT count(*)::int n FROM mulch_customer_retention_consumptions')).rows[0].n, 0);
          assert.equal(f.calls.quotes, quotes); assert.equal(f.calls.payments, 1); assert.equal(f.calls.orders, 1);
          assert.deepEqual(await row(f, 'mulch_shopper_checkouts', 'id', f.initial.id), original);
          assert.deepEqual(await row(f, 'mulch_customer_retention_agreements', 'id', p.acceptance.id), agreement);
        } finally { await f.close(); }
      }
    });
    await t.test('ordinary no-agreement subscription renews under its existing authority with retention disabled', async () => {
      const f = await fixture();
      try {
        const disabled = createCustomerRetention({ pool: f.pool, env: { ...f.env, MULCH_CUSTOMER_UPSELLS_ENABLED: 'no' },
          models: f.models, provider: f.provider, authority: f.authority, review: f.review, shopperCheckout: f.checkout });
        const i = integration(f, { retention: true, retentionRuntime: disabled });
        await clockAt(f, f.due, async () => {
          const result = await i.controller.processSubscription(f.subscriptionId); assert.equal(result.state, 'active', JSON.stringify(result));
          assert.equal(result.currentCycle, 1);
        });
        assert.equal(f.calls.payments, 2); assert.equal(f.calls.orders, 2);
        assert.equal((await f.pool.query('SELECT count(*)::int n FROM mulch_customer_retention_consumptions')).rows[0].n, 0);
      } finally { await f.close(); }
    });
    await t.test('exact 20-percent weekly inclusive retention bills 160 cents once and restores 200 cents or the original nonzero discount', async () => {
      for (const discountPercent of [0, 10]) for (const taxPoints of [0, 800]) {
        const f = await fixture({ priceMinor: '200', cadence: 'weekly', discountPercent, retentionPercent: 20,
          shippingRate: '0', taxMode: 'inclusive', taxPoints });
        try {
          const original = await row(f, 'mulch_shopper_checkouts', 'id', f.initial.id);
          const p = await f.prepare(); assert.equal(p.retentionPricing.grossMinor, '160');
          assert.equal(p.retentionPricing.goodsMinor, '160'); assert.equal(p.retentionPricing.shippingMinor, '0');
          await f.upsells.accept(p.acceptance.id, p.token, f.consent(p), f.req);
          assert.equal(f.calls.payments, 1, 'Consent performs no collection');
          const agreement = await row(f, 'mulch_customer_retention_agreements', 'id', p.acceptance.id);
          const i = integration(f, { retention: true });
          await clockAt(f, f.due, async () => {
            const result = await i.controller.processSubscription(f.subscriptionId); assert.equal(result.state, 'active', JSON.stringify(result));
            assert.equal(Date.parse(result.nextRenewalAt), Date.parse(f.due) + 7 * 86400000);
            await i.controller.processSubscription(f.subscriptionId); assert.equal(f.calls.payments, 2);
          });
          const cycle = (await f.pool.query('SELECT * FROM mulch_customer_subscription_cycles WHERE cycle_number=1')).rows[0];
          const retained = await row(f, 'mulch_shopper_checkouts', 'id', cycle.checkout_id), snapshot = openOrderSnapshot(retained, f.env.PAYLOAD_ENCRYPTION_KEY);
          assert.equal(cycle.state, 'paid'); assert.equal(retained.gross_minor, '160'); assert.equal(snapshot.discountMinor, '40');
          assert.equal(retained.tax_minor, taxPoints ? '12' : '0'); assert.equal(snapshot.config.offerPricing.retentionAgreementId, agreement.id);
          const s = await row(f, 'mulch_customer_subscriptions', 'id', f.subscriptionId);
          assert.deepEqual(s.terms, f.terms); assert.equal(s.terms.billingPeriodDays, 7);
          await clockAt(f, s.next_renewal_at.toISOString(), async () => {
            const result = await i.controller.processSubscription(f.subscriptionId); assert.equal(result.currentCycle, 2, JSON.stringify(result));
          });
          const restoredCycle = (await f.pool.query('SELECT * FROM mulch_customer_subscription_cycles WHERE cycle_number=2')).rows[0];
          const restored = await row(f, 'mulch_shopper_checkouts', 'id', restoredCycle.checkout_id);
          assert.equal(restored.gross_minor, discountPercent ? '180' : '200');
          assert.equal(openOrderSnapshot(restored, f.env.PAYLOAD_ENCRYPTION_KEY).discountMinor, discountPercent ? '20' : '0');
          assert.equal((await f.pool.query('SELECT count(*)::int n FROM mulch_customer_retention_consumptions')).rows[0].n, 1);
          assert.equal(f.calls.payments, 3); assert.equal(f.calls.orders, 3); assert.ok(f.calls.nativeCounts.every(c => c.reads <= 16));
          assert.deepEqual(await row(f, 'mulch_shopper_checkouts', 'id', retained.id), retained);
          assert.deepEqual(await row(f, 'mulch_shopper_checkouts', 'id', f.initial.id), original);
          assert.deepEqual(await row(f, 'mulch_customer_retention_agreements', 'id', agreement.id), agreement);
        } finally { await f.close(); }
      }
    });
    await t.test('cancellation interleaved after retained checkout consumption prevents submission and preserves the one-cycle receipt', async () => {
      const f = await fixture();
      try {
        const p = await f.prepare(); await f.upsells.accept(p.acceptance.id, p.token, f.consent(p), f.req);
        let consumed;
        const runtime = { ...f.retention, async createCycleCheckout(...args) {
          const result = await f.retention.createCycleCheckout(...args);
          consumed = await row(f, 'mulch_customer_retention_consumptions', 'agreement_id', p.acceptance.id);
          await f.pool.query("UPDATE mulch_customer_subscriptions SET state='canceled',canceled_at=clock_timestamp(),next_renewal_at=NULL WHERE id=$1", [f.subscriptionId]);
          return result;
        } };
        const i = integration(f, { retention: true, retentionRuntime: runtime });
        await clockAt(f, f.due, async () => {
          assert.equal((await i.controller.processSubscription(f.subscriptionId)).state, 'blocked');
          assert.equal((await i.controller.processSubscription(f.subscriptionId)).state, 'canceled');
        });
        const cycle = (await f.pool.query('SELECT * FROM mulch_customer_subscription_cycles WHERE cycle_number=1')).rows[0];
        assert.equal(cycle.submission_started_at, null); assert.equal(cycle.attempt_id, null); assert.equal(cycle.payment_id, null);
        assert.equal(f.calls.payments, 1); assert.equal(f.calls.orders, 1);
        assert.deepEqual(await row(f, 'mulch_customer_retention_consumptions', 'agreement_id', p.acceptance.id), consumed);
      } finally { await f.close(); }
    });
    await t.test('persisted initial and paid post-trial histories resume on their original cadence without a payment', async () => {
      for (const trial of [false, true]) {
        const f = await fixture({ trialDays:trial ? 1 : 0, cadence:'weekly', priceMinor:'200', shippingRate:'0', taxMode:'inclusive', taxPoints:0 });
        try {
          let anchor;
          if (trial) {
            // Seed a valid already-elapsed trial in this fixture schema only.
            // The first paid cycle is then produced by the actual controller.
            const accepted = new Date(Date.now() - 86400000 - 1000), end = new Date(accepted.getTime() + 86400000);
            const initial = await row(f, 'mulch_shopper_checkouts', 'id', f.initial.id);
            const snapshot = openOrderSnapshot(initial, f.env.PAYLOAD_ENCRYPTION_KEY);
            await f.pool.query(`INSERT INTO mulch_customer_subscriptions(id,store_id,owner_id,request_id,request_hash,offer_id,offer_version,initial_checkout_id,
              provider,environment,api_date,parent_account_id,account_id,shop_id,shop_domain,product_id,customer_subject,member_id,setup_intent_id,
              payment_method_id,terms,terms_hash,snapshot_ciphertext,accepted_at,state,current_cycle,next_renewal_at,trial_ends_at)
              VALUES($1,$2,$3,$4,$5,$6,1,$7,'whop','production',$8,$9,$10,$11,$12,'prod_RetentionFixture',$13,'mber_RetentionFixture','sint_RetentionFixture',
              'payt_RetentionFixture',$14,$15,$16,$17,'trialing',0,$18,$18)`,
            [f.subscriptionId,f.store,f.owner,randomUUID(),hash(f.input),f.offer,f.initial.id,API_VERSION_DATE,MERCHANT_WHOP_PARENT,
              f.account,f.shopId,f.domain,f.subject,JSON.stringify(f.terms),hash(f.terms),
              f.vault.seal({input:snapshot.input,binding:snapshot.binding},`mulch-customer-subscription:${f.subscriptionId}`),accepted,end]);
            await f.pool.query(`INSERT INTO mulch_customer_subscription_cycles(id,subscription_id,cycle_number,due_at,state)
              VALUES($1,$2,0,$3,'trial')`,[randomUUID(),f.subscriptionId,accepted]);
            // This minimal fixture bypasses merchant payment preparation. A
            // trial has no initial charge to populate its already-bound ledger.
            await f.pool.query(`INSERT INTO mulch_fee_stores(id,merchant_id,shop_domain,login_email,country,account_id,product_id,
              access_verified,shopify_verified,store_review_approved,provider_verified,consent_reference,consent_policy_version)
              SELECT $1::uuid::text,$2::uuid::text,$3,'merchant-retention@example.test','US',$4,'prod_RetentionFixture',true,true,true,true,id::text,$5
              FROM mulch_app_consents WHERE store_id=$1::uuid AND user_id=$2::uuid AND policy_version=$5`,
            [f.store,f.owner,f.domain,f.account,POLICY_VERSION]);
            const i = integration(f);
            const paid = await i.controller.processSubscription(f.subscriptionId);
            assert.equal(paid.state,'active',JSON.stringify(paid)); assert.equal(paid.currentCycle,1);
            const zero = (await f.pool.query('SELECT * FROM mulch_customer_subscription_cycles WHERE subscription_id=$1 AND cycle_number=0',[f.subscriptionId])).rows[0];
            assert.equal(zero.state,'trial'); assert.equal(zero.payment_id,null); anchor=end;
          } else {
            const a = (await f.pool.query('SELECT counted_at FROM mulch_fee_attempts WHERE store_id=$1',[f.store])).rows[0];
            anchor=a.counted_at;
          }
          const portal = createCustomerSubscriptionPortalAdapter({ pool:f.pool, models:f.models, deliveryVault:f.vault });
          const scope = { row:f.storeRow, storeId:f.store, accountId:f.account, customerId:f.subject, subscriptionId:f.subscriptionId };
          const before = { payments:f.calls.payments, orders:f.calls.orders };
          const pauseId=randomUUID(); await portal.pause({...scope,actionId:pauseId,idempotencyKey:pauseId});
          const paused=await portal.getSubscription(scope);
          assert.equal(paused.capabilities.resume,true,JSON.stringify(paused));
          const resumeId=randomUUID(); const resumed=await portal.resume({...scope,actionId:resumeId,idempotencyKey:resumeId});
          assert.equal(resumed.subscription.paused,false); assert.equal(resumed.subscription.currentPeriodEnd,new Date(anchor.getTime()+7*86400000).toISOString());
          assert.deepEqual({payments:f.calls.payments,orders:f.calls.orders},before,'Resume is never a financial operation');
        } finally { await f.close(); }
      }
    });
  } finally {
    if (started) await run(join(bin, 'pg_ctl'), ['-D', directory, '-m', 'immediate', '-w', 'stop']);
    await rm(directory, { recursive: true, force: true }); dsn = undefined;
  }
});
