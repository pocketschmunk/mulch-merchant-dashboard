import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { Vault } from '../../fee-service/src/vault.js';
import { createShopperOrderWriteback } from '../src/shopper-orders.js';
import { createShopify } from '../src/shopify.js';
import { SHOP_QUERY, ORDER_CREATE_MUTATION } from '../src/shopify-provider.js';
import { shopifyConfiguration, encryptToken } from '../src/shopify-security.js';
import { merchantUse } from '../src/shopify-merchant-apps.js';
import { snapshotMac, checkoutTag, orderDecimal, openOrderSnapshot, verifyCapturedCheckout,
  buildShopperOrderPayload, verifyNativeOrder, SHOPPER_ORDER_LOOKUP } from '../src/shopper-order-contract.js';

const parent = 'biz_9mMz04b8KEJcd7';
const env = Object.freeze({MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED:'true',MULCH_TRANSACTION_FEES_ENABLED:'yes',
  WHOP_ENVIRONMENT:'production',WHOP_PLATFORM_ACCOUNT_ID:parent,WHOP_API_KEY:'SYNTHETIC_SHOPPER_ONLY',
  MULCH_MERCHANT_WHOP_API_KEY:'SYNTHETIC_MERCHANT_ONLY',MULCH_BILLING_API_KEY:'SYNTHETIC_BILLING_ONLY',PAYLOAD_ENCRYPTION_KEY:'4'.repeat(64),
  LIVE_PAYMENT_ACTIVATION_APPROVED:'true',TAX_INCLUSIVE_SANDBOX_VERIFIED:'true',ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE:'true',BUYER_FEES_DISABLED_VERIFIED:'true'});
const clone = value => structuredClone(value);
const money = amount => ({shopMoney:{amount,currencyCode:'USD'}});
function fixture(mode = 'exclusive') {
  const id = randomUUID(), store = randomUUID(), owner = randomUUID(), reviewId = randomUUID(), shipping = randomUUID();
  const account = `biz_${store.replaceAll('-','')}`, domain = `fixture-${store}.myshopify.com`;
  const binding = {storeId:store,ownerId:owner,shopId:`gid://shopify/Shop/${BigInt('0x'+store.replaceAll('-','').slice(0,12))}`,shopDomain:domain,accountId:account,parentAccountId:parent,
    email:'SYNTHETIC_PRIVATE_MERCHANT@example.test',registeredCountry:'US'};
  const input = {requestId:randomUUID(),items:[{variantId:'gid://shopify/ProductVariant/11',quantity:2},{variantId:'gid://shopify/ProductVariant/12',quantity:3}],
    billing:{email:'synthetic-private-buyer@example.test',name:'Original Full 林 Name',address:{country:'US',state:'CA',postal_code:'94105',city:'San Francisco',line1:'SYNTHETIC PRIVATE ADDRESS',line2:'Suite 4'}},
    shippingAddress:{country:'US',state:'CA',postal_code:'94107',city:'San Francisco',line1:'SYNTHETIC SHIPPING ADDRESS'}};
  const review = {id:reviewId,store_id:store,owner_id:owner,shop_domain:domain,shop_id:binding.shopId,account_id:account,product_id:'prod_Fixture',
    tax_code_id:'ptc_Fixture',tax_mode:mode,allowed_variants:input.items.map(i => i.variantId),shipping_resource_id:shipping,shipping_version:1,
    expires_at:new Date(Date.now()+600000).toISOString(),approved_by:owner,enabled:true};
  const catalog = {shop:{id:binding.shopId,domain,currency:'USD',taxesIncluded:mode === 'inclusive',taxShipping:true},items:clone(input.items),
    variants:[{id:input.items[0].variantId,productId:'gid://shopify/Product/1',title:'Fixture A',priceMinor:'1001'},
      {id:input.items[1].variantId,productId:'gid://shopify/Product/2',title:'Fixture B',priceMinor:'333'}]};
  const config = {shipping:{id:shipping,version:1,status:'configured',config:{currency:'usd',zones:[{country:'US',rateMinor:'499',freeOverMinor:'0'}]}},plan:'standard'};
  const cart = {id,storeId:store,ownerId:owner,shopDomain:domain,shopId:binding.shopId,accountId:account,parentAccountId:parent,currency:'usd',
    priceMinor:'3500',grossMinor:mode === 'inclusive' ? '3500' : '3780',taxMinor:mode === 'inclusive' ? '259' : '280',overrideTaxType:mode,
    productId:'prod_Fixture',productVerified:true,taxVerified:true,locationVerified:true,billingAddress:input.billing.address,shippingAddress:input.shippingAddress,
    expiresAt:new Date(Date.now()+14*60000).toISOString(),reviewId};
  const snapshot = {input,binding,review,catalog,config,cart};
  const row = {id,store_id:store,owner_id:owner,request_id:input.requestId,request_hash:'1'.repeat(64),capability_hash:'2'.repeat(64),
    capability_expires_at:new Date(Date.now()+86400000).toISOString(),provider:'whop',environment:'production',parent_account_id:parent,account_id:account,
    product_id:'prod_Fixture',api_date:'2026-11-23-3',payload_version:1,shop_id:binding.shopId,review_id:reviewId,
    review_hash:snapshotMac(env.PAYLOAD_ENCRYPTION_KEY,'review',review),binding_hash:snapshotMac(env.PAYLOAD_ENCRYPTION_KEY,'binding',binding),
    cart_hash:snapshotMac(env.PAYLOAD_ENCRYPTION_KEY,'catalog',catalog),config_hash:snapshotMac(env.PAYLOAD_ENCRYPTION_KEY,'config',config),
    price_minor:cart.priceMinor,gross_minor:cart.grossMinor,tax_minor:cart.taxMinor,tax_mode:mode,summary:{addedBuyerFeeMinor:'0'},
    snapshot_ciphertext:new Vault(env.PAYLOAD_ENCRYPTION_KEY).seal(snapshot,`mulch-shopper-snapshot:${id}`),
    engine_input_ciphertext:'SYNTHETIC_ENCRYPTED_COMMAND',command_hash:'3'.repeat(64),expires_at:cart.expiresAt};
  const attempt = {id:randomUUID(),store_id:store,command_key:`mulch-checkout-${id}`,request_hash:row.command_hash,order_reference:`mulch-checkout:${id}`,
    policy_version:'fixture',status:'succeeded',quote_id:'pq_Fixture',payment_id:`pay_${id.replaceAll('-','')}`,gross_minor:cart.grossMinor,tax_minor:cart.taxMinor,
    fee_minor:'57',actual_fee_minor:'57',refunded_minor:'0',basis_points:150,counted_at:new Date().toISOString(),issue:null};
  const ledgerStore = {id:store,merchant_id:owner,shop_domain:domain,account_id:account,product_id:'prod_Fixture'};
  return {row,attempt,ledgerStore,snapshot,binding};
}
const payloadFor = f => buildShopperOrderPayload(f.row,f.attempt,openOrderSnapshot(f.row,env.PAYLOAD_ENCRYPTION_KEY));
function nativeOrder(payload, suffix = '1') {
  const p = payload.order, gross = clone(p.transactions[0].amountSet), tax = clone(p.taxLines[0]?.priceSet || money('0.00'));
  const address = value => { const {countryCode,...rest} = value; return {...rest,countryCodeV2:countryCode}; };
  return {id:`gid://shopify/Order/${suffix}`,name:`#${1000+Number(suffix)}`,sourceIdentifier:p.sourceIdentifier,tags:clone(p.tags),customAttributes:clone(p.customAttributes),
    test:false,cancelledAt:null,displayFinancialStatus:'PAID',taxesIncluded:p.taxesIncluded,currencyCode:'USD',email:p.email,
    billingAddress:address(p.billingAddress),shippingAddress:address(p.shippingAddress),
    totalPriceSet:gross,totalTaxSet:tax,currentTotalPriceSet:clone(gross),currentTotalTaxSet:clone(tax),
    totalDiscountsSet:money('0'),totalOutstandingSet:money('0'),totalReceivedSet:clone(gross),totalRefundedSet:money('0'),
    lineItems:{pageInfo:{hasNextPage:false},nodes:p.lineItems.map(l => ({variant:{id:l.variantId},quantity:l.quantity,currentQuantity:l.quantity,requiresShipping:true,taxable:true,originalUnitPriceSet:clone(l.priceSet)}))},
    shippingLines:{pageInfo:{hasNextPage:false},nodes:p.shippingLines.map(l => ({code:l.code,originalPriceSet:clone(l.priceSet)}))},
    transactionsCount:{count:1,precision:'EXACT'},transactions:[{id:`gid://shopify/OrderTransaction/${suffix}`,...clone(p.transactions[0])}]};
}

test('inclusive/exclusive frozen prices, exact decimal strings, original name, aggregate tax and no buyer fee', () => {
  for (const mode of ['inclusive','exclusive']) {
    const f = fixture(mode), payload = payloadFor(f), p = payload.order;
    assert.equal(p.taxesIncluded,mode === 'inclusive');
    assert.deepEqual(p.lineItems.map(l => [l.variantId,l.quantity,l.priceSet.shopMoney.amount]),[
      ['gid://shopify/ProductVariant/11',2,'10.01'],['gid://shopify/ProductVariant/12',3,'3.33']]);
    assert.equal(p.shippingLines[0].priceSet.shopMoney.amount,'4.99');
    assert.equal(p.taxLines[0].priceSet.shopMoney.amount,mode === 'inclusive' ? '2.59' : '2.80');
    assert.equal(p.transactions[0].amountSet.shopMoney.amount,mode === 'inclusive' ? '35.00' : '37.80');
    assert.equal(p.taxLines[0].title,'Captured tax'); assert.match(p.taxLines[0].rate,/^0\.[0-9]+$/);
    if (mode === 'exclusive') assert.equal(p.taxLines[0].rate,'0.08');
    assert.equal(p.email,f.snapshot.input.billing.email); assert.equal(p.billingAddress.firstName,f.snapshot.input.billing.name);
    assert.equal(p.shippingAddress.firstName,f.snapshot.input.billing.name); assert.equal(p.shippingAddress.lastName,'');
    assert.equal(p.customer,undefined); assert.equal(p.discountCode,undefined); assert.equal(p.financialStatus,undefined);
    assert.equal(p.fulfillment,undefined); assert.equal(p.fulfillmentStatus,undefined);
    assert.equal(p.lineItems.length,2); assert.ok(p.lineItems.every(l => !Object.hasOwn(l,'taxLines')));
    assert.deepEqual(payload.options,{inventoryBehaviour:'DECREMENT_OBEYING_POLICY',sendReceipt:false,sendFulfillmentReceipt:false});
    assert.deepEqual(verifyNativeOrder(nativeOrder(payload),payload),{shopifyOrderId:'gid://shopify/Order/1',shopifyOrderName:'#1001'});
    const before = clone(payload); f.attempt.fee_minor = '999'; f.attempt.actual_fee_minor = '1'; assert.deepEqual(payloadFor(f),before);
  }
  assert.equal(orderDecimal('1'),'0.01'); assert.equal(orderDecimal('9007199254740993'),'90071992547409.93');
  for (const value of [1,'1.0','01','-1','1e3']) assert.throws(() => orderDecimal(value));
});

test('captured gate independently holds identity/gross/tax/refunds but permits fee pending or fee-only review', () => {
  for (const mutate of [f => {f.attempt.counted_at=null;},f => {f.attempt.status='failed';},f => {f.attempt.issue='provider_identity_mismatch';},
    f => {f.attempt.counted_at=new Date(Date.now()+60000).toISOString();},
    f => {f.attempt.issue='captured_gross_or_tax_mismatch';},f => {f.attempt.gross_minor='3779';},f => {f.attempt.tax_minor='281';},
    f => {f.attempt.refunded_minor='1';},f => {f.attempt.order_reference='other';},f => {f.attempt.command_key='other';},
    f => {f.attempt.request_hash='0'.repeat(64);},f => {f.attempt.quote_id=null;},f => {f.ledgerStore.account_id='biz_Foreign';},f => {f.attempt.store_id=randomUUID();}]) {
    const f = fixture(); mutate(f); assert.throws(() => verifyCapturedCheckout(f.row,f.attempt,f.ledgerStore));
  }
  for (const [status,issue] of [['pending',null],['review','application_fee_collection_mismatch']]) {
    const f=fixture(); Object.assign(f.attempt,{status,issue,actual_fee_minor:null});
    assert.equal(verifyCapturedCheckout(f.row,f.attempt,f.ledgerStore).paymentId,f.attempt.payment_id);
  }
});

test('encrypted frozen snapshot is consistency-checked before contact or catalog mapping', () => {
  for (const mutate of [f => {f.row.gross_minor='9999';},f => {f.row.cart_hash='0'.repeat(64);},f => {f.row.account_id='biz_Foreign';},
    f => {f.row.shop_id='gid://shopify/Shop/999';},f => {f.row.tax_mode='inclusive';},f => {f.row.snapshot_ciphertext='broken';}]) {
    const f=fixture(); mutate(f); assert.throws(() => openOrderSnapshot(f.row,env.PAYLOAD_ENCRYPTION_KEY),{orderIssue:'snapshot_mismatch'});
  }
  const f=fixture(); f.snapshot.catalog.items[0].quantity=4;
  f.row.cart_hash=snapshotMac(env.PAYLOAD_ENCRYPTION_KEY,'catalog',f.snapshot.catalog);
  f.row.snapshot_ciphertext=new Vault(env.PAYLOAD_ENCRYPTION_KEY).seal(f.snapshot,`mulch-shopper-snapshot:${f.row.id}`);
  assert.throws(() => openOrderSnapshot(f.row,env.PAYLOAD_ENCRYPTION_KEY),{orderIssue:'snapshot_mismatch'});
});

test('full native proof rejects incomplete, edited, foreign, unpaid or refunded order and transaction evidence', () => {
  const f=fixture(), payload=payloadFor(f);
  for (const mutate of [o => {o.tags=[];},o => {o.sourceIdentifier='foreign';},o => {o.customAttributes[2].value='pay_Foreign';},
    o => {o.customAttributes.push(o.customAttributes[0]);},o => {o.test=true;},o => {o.cancelledAt=new Date().toISOString();},
    o => {o.displayFinancialStatus='AUTHORIZED';},o => {o.taxesIncluded=true;},o => {o.totalPriceSet=money('37.81');},
    o => {o.currentTotalPriceSet=money('37.81');},o => {o.currentTotalTaxSet=money('2.79');},
    o => {o.totalTaxSet=money('2.81');},o => {o.totalRefundedSet=money('0.01');},o => {o.totalOutstandingSet=money('1');},
    o => {o.totalDiscountsSet=money('0.01');},o => {o.lineItems.pageInfo.hasNextPage=true;},o => {o.lineItems.nodes[0].quantity=1;},
    o => {o.lineItems.nodes[0].variant.id='gid://shopify/ProductVariant/999';},o => {o.lineItems.nodes[0].originalUnitPriceSet=money('10.02');},
    o => {o.shippingLines.nodes[0].originalPriceSet=money('5.00');},o => {o.transactions=[];},o => {o.transactionsCount.precision='AT_LEAST';},
    o => {o.transactions[0].authorizationCode='pay_Foreign';},o => {o.transactions[0].status='PENDING';},o => {o.transactions[0].kind='AUTHORIZATION';},
    o => {o.transactions[0].amountSet=money('37.79');},o => {o.shippingAddress.firstName='Retained Other Name';},o => {o.email='foreign@example.test';},
    o => {o.billingAddress=null;},o => {o.shippingAddress=null;},o => {o.billingAddress=null;o.shippingAddress=null;}]) {
    const order=nativeOrder(payload); mutate(order); assert.throws(() => verifyNativeOrder(order,payload),{orderIssue:'native_proof_mismatch'});
  }
  const order=nativeOrder(payload); order.name='Unsafe merchant-defined free text';
  assert.deepEqual(verifyNativeOrder(order,payload),{shopifyOrderId:order.id});
});

test('disabled and missing schema are inert and dashboard status fails closed without constructor I/O', async () => {
  let reads=0;
  const pool={async query(){reads++; throw new Error('missing table');}};
  const disabled=createShopperOrderWriteback({pool,env:{}}); assert.equal(reads,0); assert.equal(await disabled.ready(),false);
  assert.equal((await disabled.complete(randomUUID())).issue,'writes_disabled'); assert.equal(reads,0);
  assert.equal((await disabled.status(randomUUID())).issue,'schema_unavailable');
  assert.deepEqual(await disabled.forAttempts(randomUUID(),[randomUUID()]),{});
  const before=reads;
  assert.deepEqual(await disabled.forAttempts(randomUUID(),Array.from({length:101},randomUUID)),{});
  assert.deepEqual(await disabled.forAttempts('invalid',[randomUUID()]),{}); assert.equal(reads,before);
  for (const change of [{MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED:'yes'},{MULCH_TRANSACTION_FEES_ENABLED:'no'},{WHOP_ENVIRONMENT:'sandbox'},
    {WHOP_API_KEY:env.MULCH_MERCHANT_WHOP_API_KEY},{PAYLOAD_ENCRYPTION_KEY:'0'.repeat(64)},...['LIVE_PAYMENT_ACTIVATION_APPROVED','TAX_INCLUSIVE_SANDBOX_VERIFIED','ALL_MERCHANT_PAYMENTS_USE_FEE_SERVICE','BUYER_FEES_DISABLED_VERIFIED'].map(key => ({[key]:'false'}))]) {
    const service=createShopperOrderWriteback({pool,shopify:{withPaidOrderOwnership() {assert.fail('No native access');}},env:{...env,...change}});
    assert.equal(await service.ready(),false); assert.equal((await service.complete(randomUUID())).issue,'writes_disabled');
  }
});

test('disposable Unix-socket PostgreSQL: journal, concurrency, uncertainty recovery and store isolation', {timeout:45000}, async t => {
  const bin='/usr/lib/postgresql/16/bin';
  if (!existsSync(join(bin,'initdb')) || process.getuid?.()===0) return t.skip('Nonroot disposable PostgreSQL 16 is unavailable.');
  const root=mkdtempSync(join(tmpdir(),'mulch-shopper-orders-')), data=join(root,'data');
  const port=Number(process.env.TEST_PG_PORT || 6546);
  assert.ok(Number.isSafeInteger(port) && port >= 1024 && port <= 65535);
  let started=false,pool;
  // This test NEVER reads a DSN/environment file. Only this unique temporary Unix socket is used.
  try {
    execFileSync(join(bin,'initdb'),['-D',data,'-A','trust','-U','fixture','--no-locale'],{stdio:'pipe'});
    execFileSync(join(bin,'pg_ctl'),['-D',data,'-l',join(root,'postgres.log'),'-o',`-F -c listen_addresses='' -k ${root} -p ${port}`,'-w','start'],{stdio:'pipe'}); started=true;
    pool=new pg.Pool({host:root,port,user:'fixture',database:'postgres',max:8});
    t.mock.method(globalThis,'fetch',() => assert.fail('No native network calls are allowed'));
    await pool.query(readFileSync(new URL('../../fee-service/migrations/001_fee_ledger.sql',import.meta.url),'utf8'));
    await pool.query(`CREATE TABLE mulch_users(id uuid PRIMARY KEY); CREATE TABLE mulch_app_stores(id uuid PRIMARY KEY);
      CREATE TABLE mulch_app_resources(id uuid PRIMARY KEY);`);
    await pool.query(readFileSync(new URL('../migrations/006_shopper_checkout.sql',import.meta.url),'utf8'));
    const absent=createShopperOrderWriteback({pool,env,shopify:{withPaidOrderOwnership(){assert.fail('No native access');}}});
    assert.equal(await absent.ready(),false); assert.equal((await absent.status(randomUUID())).issue,'schema_unavailable');
    const migration=readFileSync(new URL('../migrations/007_shopper_orders.sql',import.meta.url),'utf8');
    await pool.query(migration); await pool.query(migration); assert.equal(await absent.ready(),true);
    async function seed(f=fixture()) {
      const {row:r,attempt:a,ledgerStore:s,snapshot}=f;
      await pool.query('INSERT INTO mulch_users(id) VALUES($1)',[r.owner_id]);
      await pool.query('INSERT INTO mulch_app_stores(id) VALUES($1)',[r.store_id]);
      await pool.query('INSERT INTO mulch_app_resources(id) VALUES($1)',[snapshot.review.shipping_resource_id]);
      await pool.query(`INSERT INTO mulch_fee_stores(id,merchant_id,shop_domain,login_email,country,account_id,product_id)
        VALUES($1,$2,$3,'synthetic@example.test','US',$4,$5)`,[s.id,s.merchant_id,s.shop_domain,s.account_id,s.product_id]);
      const reviewKeys=Object.keys(snapshot.review);
      await pool.query(`INSERT INTO mulch_shopper_checkout_reviews(${reviewKeys.join(',')}) VALUES(${reviewKeys.map((_,i)=>`$${i+1}`).join(',')})`,reviewKeys.map(k=>snapshot.review[k]));
      const keys=Object.keys(r);
      await pool.query(`INSERT INTO mulch_shopper_checkouts(${keys.join(',')}) VALUES(${keys.map((_,i)=>`$${i+1}`).join(',')})`,keys.map(k=>k==='summary'?JSON.stringify(r[k]):r[k]));
      const attemptKeys=Object.keys(a);
      await pool.query(`INSERT INTO mulch_fee_attempts(${attemptKeys.join(',')}) VALUES(${attemptKeys.map((_,i)=>`$${i+1}`).join(',')})`,attemptKeys.map(k=>a[k]));
      return f;
    }
    function provider(f,options={}) {
      const calls={owners:0,reads:0,posts:0,payloads:[],bindings:[]}, orders=[];
      const native={shop:f.binding.shopDomain,shopId:f.binding.shopId,deadline:Date.now()+60000,
        async read(query,variables) {
          calls.reads++; assert.equal(query,SHOPPER_ORDER_LOOKUP); assert.deepEqual(variables,{query:`tag:${checkoutTag(f.row.id)}`});
          await options.onRead?.(calls,orders);
          return {shop:{id:native.shopId,myshopifyDomain:native.shop,plan:{partnerDevelopment:!!options.development}},
            orders:{pageInfo:{hasNextPage:!!options.partial},nodes:clone(orders)}};
        },
        async createOrder(payload) {
          calls.posts++; calls.payloads.push(clone(payload));
          const durable=(await pool.query('SELECT * FROM mulch_shopper_orders WHERE checkout_id=$1',[f.row.id])).rows[0];
          assert.ok(durable.write_started_at); assert.equal(durable.state,'submitting');
          assert.deepEqual(payload.options,{inventoryBehaviour:'DECREMENT_OBEYING_POLICY',sendReceipt:false,sendFulfillmentReceipt:false});
          await options.beforePost?.(payload);
          if (options.rejected) return {order:null,userErrors:[{field:['private'],message:'SYNTHETIC_PRIVATE_RAW_MESSAGE'}]};
          if (options.malformed) return {};
          const order=nativeOrder(payload); options.mutateOrder?.(order); orders.push(order);
          if (options.timeout) throw new Error('SYNTHETIC_PRIVATE_TRANSPORT');
          return {order:{id:order.id},userErrors:[]};
        }};
      const shopify={async withPaidOrderOwnership(binding,work){calls.owners++; calls.bindings.push(clone(binding));
        if (options.noGrant) throw new Error('SYNTHETIC_PRIVATE_GRANT'); return work(native);}};
      return {service:createShopperOrderWriteback({pool,env,shopify}),calls,orders,native,options};
    }
    const journal=async f=>(await pool.query('SELECT * FROM mulch_shopper_orders WHERE checkout_id=$1',[f.row.id])).rows[0];
    await t.test('real paid-owned adapter safely classifies original proof mismatch and transient lookup in legacy and scoped modes',async()=>{
      for (const scoped of [false,true]) for (const failure of ['both_addresses_null','billing_null','shipping_null','transient']) {
        const f=fixture('inclusive'); f.snapshot.config.paymentOperation='one_time';
        f.snapshot.input.items=[{variantId:'gid://shopify/ProductVariant/11',quantity:1}];
        f.snapshot.catalog.items=clone(f.snapshot.input.items);
        f.snapshot.catalog.variants=[{...f.snapshot.catalog.variants[0],priceMinor:'200'}];
        f.snapshot.config.shipping.config.zones[0].rateMinor='0';
        Object.assign(f.snapshot.cart,{priceMinor:'200',grossMinor:'200',taxMinor:'0'});
        Object.assign(f.row,{price_minor:'200',gross_minor:'200',tax_minor:'0',cart_hash:snapshotMac(env.PAYLOAD_ENCRYPTION_KEY,'catalog',f.snapshot.catalog)});
        Object.assign(f.attempt,{gross_minor:'200',tax_minor:'0'});
        f.row.config_hash=snapshotMac(env.PAYLOAD_ENCRYPTION_KEY,'config',f.snapshot.config);
        f.row.snapshot_ciphertext=new Vault(env.PAYLOAD_ENCRYPTION_KEY).seal(f.snapshot,`mulch-shopper-snapshot:${f.row.id}`);
        await seed(f);
        const inert=provider(f,{noGrant:true}); await inert.service.complete(f.row.id);
        await pool.query("UPDATE mulch_shopper_orders SET state='submitting',issue=NULL,write_started_at=clock_timestamp() WHERE checkout_id=$1",[f.row.id]);
        const before=await journal(f), captureBefore=(await pool.query('SELECT * FROM mulch_fee_attempts WHERE id=$1',[f.attempt.id])).rows[0];
        const runtime={...env,APP_ORIGIN:'https://merchant.example.test',SHOPIFY_SYNC_ENABLED:'yes',SHOPIFY_ALLOWED_SHOPS:'paid-owned',
          SHOPIFY_MERCHANT_APPS_ENABLED:'yes',MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY:Buffer.alloc(32,7).toString('base64')};
        const config=shopifyConfiguration(runtime), credential={owner_id:f.row.owner_id,client_id:'fixture-merchant-client-1111',generation:5};
        const current={store_id:f.row.store_id,owner_id:f.row.owner_id,shop_domain:f.binding.shopDomain,shop_id:f.binding.shopId,
          status:'connected',generation:7,active_merchant_generation:5,merchant_client_id:credential.client_id,scopes:config.scopes,
          access_expires_at:new Date(Date.now()+3600000),refresh_expires_at:new Date(Date.now()+86400000)};
        for (const [field,use,value] of [['merchant_secret_ciphertext','client-secret','SYNTHETIC_PRIVATE_MERCHANT_SECRET'],
          ['access_ciphertext','access','SYNTHETIC_PRIVATE_ACCESS'],['refresh_ciphertext','refresh','SYNTHETIC_PRIVATE_REFRESH']])
          current[field]=encryptToken(config.key,value,f.binding.shopDomain,f.row.store_id,merchantUse(credential,use));
        // Only adapter infrastructure is stubbed. Captured checkout/attempt/fee reads,
        // journal updates and the immutable trigger use this disposable PostgreSQL.
        const adapterQuery=async(reader,sql,values)=>{
          const q=sql.replace(/\s+/g,' ').trim();
          if(q.startsWith('SELECT EXISTS(SELECT 1 FROM mulch_schema_migrations WHERE version=4)'))return {rows:[{ready:true,inherited:true}]};
          if(q.startsWith('SELECT c.active_merchant_generation'))return {rows:[]};
          if(q.includes('FROM mulch_shopify_connections'))return {rows:[structuredClone(current)]};
          if(q.startsWith('SELECT id,owner_id,shop_domain FROM mulch_app_stores'))return {rows:[{id:f.row.store_id,owner_id:f.row.owner_id,shop_domain:f.binding.shopDomain}]};
          if(q.includes('FROM mulch_merchant_whop_accounts'))return {rows:[{store_id:f.row.store_id,owner_id:f.row.owner_id,parent_account_id:parent,
            external_id:`mulch-store:${f.row.store_id}`,shop_domain:f.binding.shopDomain,shop_id:f.binding.shopId,account_id:f.row.account_id,state:'bound'}]};
          return reader.query(sql,values);
        };
        const adapterPool={query:(sql,values)=>adapterQuery(pool,sql,values),async connect(){const client=await pool.connect();
          return {query:(sql,values)=>adapterQuery(client,sql,values),release:discard=>client.release(discard)};}};
        let lookups=0,posts=0,reservations=0;
        const payload=payloadFor(f), native=nativeOrder(payload);
        assert.equal(native.customAttributes.length,7); assert.equal(verifyNativeOrder(native,payload).shopifyOrderId,native.id);
        assert.equal(native.displayFinancialStatus,'PAID');assert.equal(native.totalPriceSet.shopMoney.amount,'2.00');
        assert.equal(native.totalTaxSet.shopMoney.amount,'0.00');assert.equal(native.transactions[0].gateway,'Whop');
        assert.equal(native.lineItems.nodes[0].quantity,1);
        if(failure==='billing_null'||failure==='both_addresses_null')native.billingAddress=null;
        if(failure==='shipping_null'||failure==='both_addresses_null')native.shippingAddress=null;
        const transport={oauth:()=>assert.fail('No token refresh or authorization'),async graphql({query,variables}){
          if(query===SHOP_QUERY)return {data:{shop:{id:f.binding.shopId,myshopifyDomain:f.binding.shopDomain},
            currentAppInstallation:{accessScopes:config.scopes.map(handle=>({handle}))}}};
          if(query===ORDER_CREATE_MUTATION){posts++;assert.fail('Existing original marker forbids another POST');}
          assert.equal(query,SHOPPER_ORDER_LOOKUP);assert.deepEqual(variables,{query:`tag:${checkoutTag(f.row.id)}`});lookups++;
          if(failure==='transient')throw Object.assign(new Error('SYNTHETIC_PRIVATE_PROVIDER@example.test Bearer PRIVATE'),{userData:{address:'SYNTHETIC_PRIVATE_ADDRESS'}});
          return {data:{shop:{id:f.binding.shopId,myshopifyDomain:f.binding.shopDomain,plan:{partnerDevelopment:false}},
            orders:{pageInfo:{hasNextPage:false},nodes:[structuredClone(native)]}}};
        }};
        const models={storeRow:()=>assert.fail('No synthesized merchant session or SaaS authority'),fees:{paymentAuthorization:{
          schemaReady:async()=>true,async assertReserved(value,client){reservations++;assert.ok(client);assert.equal(value.attemptId,f.attempt.id);
            assert.equal(value.operation,'one_time');assert.equal(value.grossMinor,f.attempt.gross_minor);}}}};
        const shopify=createShopify({pool:adapterPool,env:runtime,models,transport});
        const settings=scoped?{...env,MULCH_SCOPED_PAYMENT_VERIFICATION_ENABLED:'yes',LIVE_PAYMENT_ACTIVATION_APPROVED:'false'}:env;
        const service=createShopperOrderWriteback({pool,env:settings,models,shopify});
        for(let repeat=0;repeat<2;repeat++){
          const result=await service.complete(f.row.id);
          assert.equal(result.state,failure==='transient'?'unknown':'review');
          assert.equal(result.issue,failure==='transient'?'native_lookup_unavailable':'native_proof_mismatch');
          assert.equal(result.shopifyOrderId,undefined);assert.equal(result.userData,undefined);
          assert.equal((await journal(f)).shopify_order_id,null);
          assert.doesNotMatch(JSON.stringify(result)+JSON.stringify(await service.status(f.row.id))+JSON.stringify(await journal(f)),
            /synthetic-private-buyer|Original Full|SYNTHETIC_PRIVATE|PRIVATE ADDRESS|PRIVATE_MERCHANT|ENCRYPTED_COMMAND|Bearer/);
        }
        assert.equal(lookups,2);assert.equal(posts,0);assert.equal(scoped?reservations>0:reservations===0,true);
        const after=await journal(f),mutable=['state','issue','updated_at'];
        const immutable=row=>Object.fromEntries(Object.entries(row).filter(([key])=>!mutable.includes(key)));
        assert.deepEqual(immutable(after),immutable(before),'Original marker, binding, payload hash and native identity are unchanged');
        assert.deepEqual((await pool.query('SELECT * FROM mulch_fee_attempts WHERE id=$1',[f.attempt.id])).rows[0],captureBefore,'No financial ledger mutation');
        await assert.rejects(pool.query('UPDATE mulch_shopper_orders SET write_started_at=NULL WHERE checkout_id=$1',[f.row.id]),{code:'23514'});
      }
    });
    await t.test('v2 sealed native payload retains full Unicode name and mononym; correct full proof records, missing or wrong names hold',async()=>{
      for(const [name,mutation] of [['María José O’Neill-Smith',null],['Björk',null],
        ['María José O’Neill-Smith',o=>{o.shippingAddress.lastName='';}],
        ['María José O’Neill-Smith',o=>{delete o.billingAddress.lastName;}],
        ['María José O’Neill-Smith',o=>{o.billingAddress.lastName='Wrong';}],
        ['María José O’Neill-Smith',o=>{o.shippingAddress.firstName='Wrong';}],
        ['María José O’Neill-Smith',o=>{o.shippingAddress=null;}]]) {
        const f=fixture();f.snapshot.config.orderAddressVersion=2;f.snapshot.input.billing.name=name;
        f.row.config_hash=snapshotMac(env.PAYLOAD_ENCRYPTION_KEY,'config',f.snapshot.config);
        f.row.snapshot_ciphertext=new Vault(env.PAYLOAD_ENCRYPTION_KEY).seal(f.snapshot,`mulch-shopper-snapshot:${f.row.id}`);
        await seed(f);const p=provider(f,{mutateOrder:mutation??undefined});
        const capture=(await pool.query('SELECT * FROM mulch_fee_attempts WHERE id=$1',[f.attempt.id])).rows[0];
        const result=await p.service.complete(f.row.id);
        assert.equal(result.state,mutation?'review':'recorded');
        if(mutation)assert.equal(result.issue,'native_proof_mismatch');
        assert.equal(p.calls.posts,1);assert.equal(f.row.payload_version,1);
        for(const field of ['billingAddress','shippingAddress']) {
          const address=p.calls.payloads[0].order[field];assert.ok(address.lastName.length>0);
          assert.equal([address.firstName,address.lastName].filter(Boolean).join(' '),name);
        }
        assert.equal((await p.service.complete(f.row.id)).state,mutation?'review':'recorded');assert.equal(p.calls.posts,1);
        assert.deepEqual((await pool.query('SELECT * FROM mulch_fee_attempts WHERE id=$1',[f.attempt.id])).rows[0],capture);
      }
    });
    await t.test('captured legacy snapshot keeps journal hash, original submission marker and legacy full proof during read-only reconcile',async()=>{
      const f=await seed(),p=provider(f,{noGrant:true}),payload=payloadFor(f);
      assert.equal(f.snapshot.config.orderAddressVersion,undefined);
      assert.equal(payload.order.billingAddress.firstName,f.snapshot.input.billing.name);assert.equal(payload.order.shippingAddress.lastName,'');
      const hash=createHmac('sha256',Buffer.from(env.PAYLOAD_ENCRYPTION_KEY,'hex'))
        .update('mulch-shopper-order-v1\0').update(JSON.stringify(payload)).digest('hex');
      await p.service.complete(f.row.id);
      await pool.query("UPDATE mulch_shopper_orders SET state='submitting',issue=NULL,write_started_at=clock_timestamp() WHERE checkout_id=$1",[f.row.id]);
      const original=await journal(f),capture=(await pool.query('SELECT * FROM mulch_fee_attempts WHERE id=$1',[f.attempt.id])).rows[0];
      assert.equal(original.payload_hash,hash);p.options.noGrant=false;p.orders.push(nativeOrder(payload));
      assert.equal((await p.service.complete(f.row.id)).state,'recorded');assert.equal(p.calls.posts,0);
      const saved=await journal(f);
      for(const field of ['payload_hash','write_started_at','attempt_id','payment_id','checkout_id','account_id'])assert.deepEqual(saved[field],original[field]);
      assert.deepEqual((await pool.query('SELECT * FROM mulch_fee_attempts WHERE id=$1',[f.attempt.id])).rows[0],capture);
      assert.equal((await p.service.complete(f.row.id)).state,'recorded');assert.equal(p.calls.posts,0);
    });
    await t.test('duplicate/concurrent delivery commits exactly one POST and durable original identity',async()=>{
      const f=await seed(),p=provider(f,{beforePost:()=>new Promise(resolve=>setTimeout(resolve,30))});
      const before=(await pool.query('SELECT * FROM mulch_fee_attempts WHERE id=$1',[f.attempt.id])).rows[0];
      const results=await Promise.all(Array.from({length:16},()=>p.service.complete(f.row.id)));
      assert.ok(results.some(r=>r.state==='recorded')); assert.equal(p.calls.posts,1);
      assert.equal((await p.service.complete(f.row.id)).state,'recorded'); assert.equal(p.calls.posts,1);
      const durable=await journal(f); assert.equal(durable.attempt_id,f.attempt.id); assert.equal(durable.payment_id,f.attempt.payment_id);
      assert.equal(durable.checkout_tag,checkoutTag(f.row.id)); assert.ok(durable.recorded_at);
      assert.deepEqual((await pool.query('SELECT * FROM mulch_fee_attempts WHERE id=$1',[f.attempt.id])).rows[0],before,'No financial ledger mutation');
      const serialized=JSON.stringify(durable)+JSON.stringify(await p.service.status(f.row.id));
      for (const secret of ['synthetic-private-buyer','Original Full','PRIVATE ADDRESS','PRIVATE_MERCHANT','ENCRYPTED_COMMAND']) assert.equal(serialized.includes(secret),false);
      assert.equal((await p.service.status(f.row.id)).shopifyFulfillmentVerified,false);
      for (const clause of ["payment_id='pay_Foreign'","payload_hash='"+'0'.repeat(64)+"'",'write_started_at=NULL',"shopify_order_id='gid://shopify/Order/999'"])
        await assert.rejects(()=>pool.query(`UPDATE mulch_shopper_orders SET ${clause} WHERE checkout_id=$1`,[f.row.id]),{code:'23514'});
      await assert.rejects(()=>pool.query('DELETE FROM mulch_shopper_orders WHERE checkout_id=$1',[f.row.id]),{code:'23514'});
    });
    await t.test('captured gate excludes pending authorization, stale counted identity holds, wrong money and refunds',async()=>{
      for (const patch of [{counted_at:null,status:'pending'},{status:'review',issue:'provider_identity_mismatch'},
        {status:'review',issue:'captured_gross_or_tax_mismatch'},{gross_minor:'3779'},{tax_minor:'281'},{refunded_minor:'1'},{quote_id:null}]) {
        const f=fixture(); Object.assign(f.attempt,patch); await seed(f); const p=provider(f);
        assert.notEqual((await p.service.complete(f.row.id)).state,'recorded'); assert.equal(p.calls.posts,0); assert.equal(p.calls.owners,0);
      }
    });
    await t.test('captured fee pending and fee-only mismatch write full shopper gross without claiming fee collected',async()=>{
      for (const [status,issue,actual] of [['pending',null,null],['review','application_fee_collection_mismatch','1']]) {
        const f=fixture('inclusive'); Object.assign(f.attempt,{status,issue,actual_fee_minor:actual}); await seed(f); const p=provider(f);
        assert.equal((await p.service.complete(f.row.id)).state,'recorded'); assert.equal(p.calls.posts,1);
        assert.equal(p.calls.payloads[0].order.transactions[0].amountSet.shopMoney.amount,'35.00');
        const saved=(await pool.query('SELECT status,actual_fee_minor FROM mulch_fee_attempts WHERE id=$1',[f.attempt.id])).rows[0];
        assert.equal(saved.status,status); assert.equal(saved.actual_fee_minor,actual);
      }
    });
    await t.test('lost native response later recovers by read-only tag and reference without another POST',async()=>{
      const f=await seed(),p=provider(f,{timeout:true}); assert.equal((await p.service.complete(f.row.id)).state,'unknown'); assert.equal(p.calls.posts,1);
      const original=p.orders.pop();
      assert.equal((await p.service.complete(f.row.id)).state,'unknown'); assert.equal(p.calls.posts,1);
      p.orders.push(original);
      assert.equal((await p.service.complete(f.row.id)).state,'recorded'); assert.equal(p.calls.posts,1);
      assert.equal(p.calls.bindings[0].paymentId,f.attempt.payment_id);
    });
    await t.test('malformed reply or crash after durable marker remains read-only even with empty lookup',async()=>{
      const f=await seed(),p=provider(f,{malformed:true}); assert.equal((await p.service.complete(f.row.id)).state,'unknown');
      assert.equal((await p.service.complete(f.row.id)).state,'unknown'); assert.equal(p.calls.posts,1);
      // Simulate a process that stopped after the committed marker, before any response.
      const crashed=await seed(),q=provider(crashed,{noGrant:true}); await q.service.complete(crashed.row.id);
      await pool.query("UPDATE mulch_shopper_orders SET state='submitting',issue=NULL,write_started_at=clock_timestamp() WHERE checkout_id=$1",[crashed.row.id]);
      q.options.noGrant=false;
      assert.equal((await q.service.complete(crashed.row.id)).state,'unknown'); assert.equal(q.calls.posts,0);
      q.orders.push(nativeOrder(payloadFor(crashed)));
      assert.equal((await q.service.complete(crashed.row.id)).state,'recorded'); assert.equal(q.calls.posts,0);
    });
    await t.test('original quote identity cannot change after an uncertain native submission',async()=>{
      const f=await seed(),p=provider(f,{malformed:true}); assert.equal((await p.service.complete(f.row.id)).state,'unknown');
      await pool.query("UPDATE mulch_fee_attempts SET quote_id='pq_Changed' WHERE id=$1",[f.attempt.id]);
      assert.equal((await p.service.complete(f.row.id)).issue,'identity_mismatch'); assert.equal(p.calls.posts,1);
    });
    await t.test('explicit native rejection is a durable safe review, never a repeat creation',async()=>{
      const f=await seed(),p=provider(f,{rejected:true}); assert.equal((await p.service.complete(f.row.id)).issue,'native_rejected');
      assert.equal((await p.service.complete(f.row.id)).issue,'native_rejected'); assert.equal(p.calls.posts,1);
      assert.equal(JSON.stringify(await journal(f)).includes('SYNTHETIC_PRIVATE_RAW_MESSAGE'),false);
    });
    await t.test('existing original order is verified before creation; partial/multiple/foreign/missing transaction proofs hold',async()=>{
      const f=await seed(),p=provider(f); p.orders.push(nativeOrder(payloadFor(f)));
      assert.equal((await p.service.complete(f.row.id)).state,'recorded'); assert.equal(p.calls.posts,0);
      for (const mutation of [q=>{q.options.partial=true;},q=>{q.orders.push(clone(q.orders[0]));},q=>{q.orders[0].customAttributes[2].value='pay_Foreign';},
        q=>{q.orders[0].transactions=[];},q=>{q.orders[0].lineItems.nodes[0].quantity=7;}]) {
        const next=await seed(),q=provider(next); q.orders.push(nativeOrder(payloadFor(next))); mutation(q);
        assert.equal((await q.service.complete(next.row.id)).state,'review'); assert.equal(q.calls.posts,0);
      }
    });
    await t.test('foreign native shop, missing grant and development-store capture never create or reconnect',async()=>{
      for (const options of [{noGrant:true},{development:true}]) {
        const f=await seed(),p=provider(f,options); const value=await p.service.complete(f.row.id);
        assert.equal(value.state,'blocked'); assert.equal(p.calls.posts,0); assert.equal(value.shopifyOrderId,undefined);
      }
      const f=await seed(),p=provider(f); p.native.shopId='gid://shopify/Shop/999';
      assert.equal((await p.service.complete(f.row.id)).state,'review'); assert.equal(p.calls.reads,0); assert.equal(p.calls.posts,0);
    });
    await t.test('post-return order mismatch does not claim recorded proof; retries remain read-only',async()=>{
      const f=await seed(),p=provider(f,{mutateOrder:o=>{o.totalTaxSet=money('9.99');}});
      assert.equal((await p.service.complete(f.row.id)).state,'review'); assert.equal((await p.service.complete(f.row.id)).state,'review');
      assert.equal(p.calls.posts,1); assert.equal((await journal(f)).shopify_order_id,null);
    });
    await t.test('capture changes while lookup awaits are independently reread before the marker and POST',async()=>{
      const f=await seed(),p=provider(f,{onRead:async()=>{await pool.query("UPDATE mulch_fee_attempts SET refunded_minor=1 WHERE id=$1",[f.attempt.id]);}});
      assert.equal((await p.service.complete(f.row.id)).issue,'refund_review'); assert.equal(p.calls.posts,0); assert.equal((await journal(f)).write_started_at,null);
    });
    await t.test('per-store journal/payment isolation, changed encrypted snapshot and shared payment uniqueness',async()=>{
      const a=await seed(),b=await seed(),p=provider(a),q=provider(b);
      // A foreign-store order with the other checkout's proof cannot be adopted.
      q.orders.push(nativeOrder(payloadFor(a)));
      assert.equal((await q.service.complete(b.row.id)).state,'review'); assert.equal(q.calls.posts,0);
      assert.equal((await p.service.complete(a.row.id)).state,'recorded'); assert.equal(p.calls.posts,1);
      assert.equal((await journal(a)).store_id,a.row.store_id); assert.equal((await journal(b)).shopify_order_id,null);
      const batch=await p.service.forAttempts(a.row.store_id,[a.attempt.id,b.attempt.id]);
      assert.deepEqual(Object.keys(batch),[a.attempt.id]); assert.deepEqual(batch[a.attempt.id],await p.service.status(a.row.id));
      const c=fixture(); c.row.cart_hash='0'.repeat(64); await seed(c); const r=provider(c);
      assert.equal((await r.service.complete(c.row.id)).issue,'snapshot_mismatch'); assert.equal(r.calls.posts,0);
      await assert.rejects(()=>pool.query(`INSERT INTO mulch_shopper_orders(checkout_id,attempt_id,payment_id,store_id,owner_id,shop_domain,shop_id,account_id,checkout_tag,payload_hash)
        SELECT $1,$2,payment_id,$3,$4,$5,shop_id,$6,$7,payload_hash FROM mulch_shopper_orders WHERE checkout_id=$8`,
      [c.row.id,c.attempt.id,c.row.store_id,c.row.owner_id,c.binding.shopDomain,c.row.account_id,checkoutTag(c.row.id),a.row.id]),{code:'23505'});
    });
  } finally {
    if (pool) await pool.end();
    if (started) execFileSync(join(bin,'pg_ctl'),['-D',data,'-m','immediate','-w','stop'],{stdio:'pipe'});
    rmSync(root,{recursive:true,force:true});
  }
});

test('frozen published discount maps to a real Shopify fixed item discount with exact captured totals',()=>{
  const f=fixture('exclusive'), pricing={offerId:randomUUID(),offerVersion:1,kind:'subscription-rule',basisPoints:1000,
    productId:'gid://shopify/Product/1',originalGoodsMinor:'3001',discountMinor:'300',goodsMinor:'2701'};
  // This discount fixture uses variants from one published product, not a forged cross-product offer.
  f.snapshot.catalog.variants[1].productId=pricing.productId;
  f.snapshot.config.offerPricing=pricing;
  f.snapshot.cart.priceMinor='3200';f.snapshot.cart.grossMinor='3456';f.snapshot.cart.taxMinor='256';
  Object.assign(f.row,{price_minor:'3200',gross_minor:'3456',tax_minor:'256',
    cart_hash:snapshotMac(env.PAYLOAD_ENCRYPTION_KEY,'catalog',f.snapshot.catalog),
    config_hash:snapshotMac(env.PAYLOAD_ENCRYPTION_KEY,'config',f.snapshot.config),
    snapshot_ciphertext:new Vault(env.PAYLOAD_ENCRYPTION_KEY).seal(f.snapshot,`mulch-shopper-snapshot:${f.row.id}`)});
  Object.assign(f.attempt,{gross_minor:'3456',tax_minor:'256'});
  const payload=payloadFor(f);
  assert.equal(payload.order.discountCode.itemFixedDiscountCode.amountSet.shopMoney.amount,'3.00');
  assert.equal(payload.order.transactions[0].amountSet.shopMoney.amount,'34.56');
  assert.equal(payload.order.lineItems[0].priceSet.shopMoney.amount,'10.01');
  const order=nativeOrder(payload);order.totalDiscountsSet=money('3.00');
  assert.equal(verifyNativeOrder(order,payload).shopifyOrderId,order.id);
  order.totalDiscountsSet=money('2.99');assert.throws(()=>verifyNativeOrder(order,payload));
  f.snapshot.config.offerPricing.discountMinor='301';
  f.row.config_hash=snapshotMac(env.PAYLOAD_ENCRYPTION_KEY,'config',f.snapshot.config);
  f.row.snapshot_ciphertext=new Vault(env.PAYLOAD_ENCRYPTION_KEY).seal(f.snapshot,`mulch-shopper-snapshot:${f.row.id}`);
  assert.throws(()=>openOrderSnapshot(f.row,env.PAYLOAD_ENCRYPTION_KEY));
});
