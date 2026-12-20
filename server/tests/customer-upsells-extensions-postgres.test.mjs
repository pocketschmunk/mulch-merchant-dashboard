import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { createCustomerUpsellsProvider } from '../src/customer-upsells-provider.js';
import { API_VERSION_DATE } from '../../fee-service/src/whop.js';
import { MERCHANT_WHOP_PARENT } from '../src/merchant-whop.js';

const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
const hash=v=>createHash('sha256').update(JSON.stringify(canonical(v))).digest('hex');
const dsn=process.env.TEST_DATABASE_URL;
test('022 isolated PostgreSQL upgrades real 011 constraints idempotently and receipts local retention without plan or payment mutation', { skip: !dsn }, async()=>{
  assert.equal(process.env.TEST_ALLOW_ISOLATED_DATABASE,'yes');
  const url=new URL(dsn);assert.ok(['127.0.0.1','localhost'].includes(url.hostname));assert.match(url.pathname,/_test$/);
  const schema=`upsells_gap_${randomUUID().replaceAll('-','')}`;
  const admin=new pg.Pool({connectionString:dsn});await admin.query(`CREATE SCHEMA ${schema}`);
  const pool=new pg.Pool({connectionString:dsn,options:`-c search_path=${schema}`,max:4});
  try {
    await pool.query(`CREATE TABLE mulch_schema_migrations(version integer PRIMARY KEY);
      CREATE TABLE mulch_users(id uuid PRIMARY KEY);
      CREATE TABLE mulch_app_stores(id uuid PRIMARY KEY,owner_id uuid,shop_domain text,plan text);
      CREATE TABLE mulch_app_resources(id uuid PRIMARY KEY,store_id uuid,kind text,version integer,config jsonb);
      CREATE TABLE mulch_shopper_checkouts(id uuid PRIMARY KEY);
      CREATE TABLE mulch_customer_subscriptions(id uuid PRIMARY KEY,store_id uuid,owner_id uuid,account_id text,shop_id text,shop_domain text,
        customer_subject text,provider text,environment text,api_date text,parent_account_id text,state text,canceled_at timestamptz,issue text,
        current_cycle integer,next_renewal_at timestamptz,terms jsonb,terms_hash text,initial_checkout_id uuid);
      CREATE TABLE mulch_customer_subscription_cycles(id uuid PRIMARY KEY,subscription_id uuid,cycle_number integer,state text,checkout_id uuid,attempt_id uuid,payment_id text);
      CREATE TABLE mulch_fee_attempts(id uuid PRIMARY KEY,store_id text,command_key text,payment_id text,status text,counted_at timestamptz,
        actual_fee_minor bigint,fee_minor bigint,refunded_minor bigint);
      CREATE TABLE mulch_shopper_orders(checkout_id uuid PRIMARY KEY,attempt_id uuid,payment_id text,state text,recorded_at timestamptz,shopify_order_id text);
      CREATE TABLE mulch_merchant_whop_accounts(store_id uuid,owner_id uuid,account_id text,shop_id text,shop_domain text,parent_account_id text,state text,external_id text);`);
    const base=await readFile(new URL('../migrations/011_customer_upsells.sql',import.meta.url),'utf8');
    const extension=await readFile(new URL('../migrations/022_customer_offer_extensions.sql',import.meta.url),'utf8');
    await pool.query(base);await pool.query(extension);await pool.query(extension);
    const owner=randomUUID(),store=randomUUID(),checkout=randomUUID(),subscriptionId=randomUUID(),offer=randomUUID(),publication=randomUUID(),flow=randomUUID();
    const account='biz_IsolatedOfferChild',shopId='gid://shopify/Shop/91',domain='isolated-offer.myshopify.com';
    await pool.query('INSERT INTO mulch_users VALUES($1)',[owner]);
    await pool.query('INSERT INTO mulch_app_stores VALUES($1,$2,$3,$4)',[store,owner,domain,'premium']);
    await pool.query('INSERT INTO mulch_shopper_checkouts VALUES($1)',[checkout]);
    await pool.query('INSERT INTO mulch_app_resources VALUES($1,$2,$3,1,$4),($5,$2,$6,1,$7)',[offer,store,'offer',JSON.stringify({type:'upsell',discountPercent:10}),flow,'cancel-flow',JSON.stringify({retentionDiscountPercent:10})]);
    const terms={discountPercent:10,productId:'gid://shopify/Product/7',variantId:'gid://shopify/ProductVariant/8',quantity:1,unitPriceMinor:'1000',title:'Isolated offer'};
    await pool.query(`INSERT INTO mulch_customer_upsell_publications(id,store_id,owner_id,shop_domain,shop_id,account_id,kind,offer_id,offer_version,config_hash,terms)
      VALUES($1,$2,$3,$4,$5,$6,'post_purchase',$7,1,$8,$9)`,[publication,store,owner,domain,shopId,account,offer,'a'.repeat(64),JSON.stringify(terms)]);
    const savedAcceptance=randomUUID();
    await pool.query(`INSERT INTO mulch_customer_upsell_acceptances(id,store_id,owner_id,shop_domain,shop_id,account_id,kind,source_id,offer_id,publication_id,
      offer_version,capability_hash,capability_expires_at,state,prepared_ciphertext,child_checkout_id,payment_mode)
      VALUES($1,$2,$3,$4,$5,$6,'post_purchase',$7,$8,$9,1,$10,clock_timestamp()+interval '10 minutes','prepared','synthetic ciphertext',$7,'saved_card')`,
    [savedAcceptance,store,owner,domain,shopId,account,checkout,offer,publication,'b'.repeat(64)]);
    await pool.query(`UPDATE mulch_customer_upsell_acceptances SET state='submitting',accepted_at=clock_timestamp(),submission_started_at=clock_timestamp(),consent_hash=$2 WHERE id=$1`,[savedAcceptance,'c'.repeat(64)]);
    await assert.rejects(pool.query("UPDATE mulch_customer_upsell_acceptances SET payment_mode='confirmation_token' WHERE id=$1",[savedAcceptance]));
    await assert.rejects(pool.query('UPDATE mulch_customer_upsell_acceptances SET submission_started_at=NULL WHERE id=$1',[savedAcceptance]));
    const subject='user_IsolatedRetentionBuyer';
    const subscriptionTerms={storeId:store,initialCheckoutId:checkout,collectionMode:'mulch-controlled-saved-method',noCatchupCharges:true,failedPaymentRetries:false,cancelFutureRenewals:true};
    await pool.query(`INSERT INTO mulch_customer_subscriptions VALUES($1,$2,$3,$4,$5,$6,$7,'whop','production',$8,$9,'active',NULL,NULL,0,clock_timestamp()+interval '30 days',$10,$11,$12)`,
    [subscriptionId,store,owner,account,shopId,domain,subject,API_VERSION_DATE,MERCHANT_WHOP_PARENT,JSON.stringify(subscriptionTerms),hash(subscriptionTerms),checkout]);
    await pool.query('INSERT INTO mulch_merchant_whop_accounts VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[store,owner,account,shopId,domain,MERCHANT_WHOP_PARENT,'bound',`mulch-store:${store}`]);
    const attempt=randomUUID(),cycle=randomUUID();
    await pool.query(`INSERT INTO mulch_fee_attempts VALUES($1,$2,$3,'pay_IsolatedOriginal','succeeded',clock_timestamp(),28,28,0)`,[attempt,store,`mulch-checkout-${checkout}`]);
    await pool.query("INSERT INTO mulch_shopper_orders VALUES($1,$2,'pay_IsolatedOriginal','recorded',clock_timestamp(),'gid://shopify/Order/91')",[checkout,attempt]);
    await pool.query("INSERT INTO mulch_customer_subscription_cycles VALUES($1,$2,0,'paid',$3,$4,'pay_IsolatedOriginal')",[cycle,subscriptionId,checkout,attempt]);
    const req={method:'POST',headers:{'x-mulch-customer-csrf':'D'.repeat(43)}},principal={provider:'whop',subject,accountId:account,expiresAt:new Date(Date.now()+600000).toISOString()};
    const service=createCustomerUpsellsProvider({pool,env:{PAYLOAD_ENCRYPTION_KEY:'5'.repeat(64)},models:{async storeRow(who,id){assert.equal(who,owner);assert.equal(id,store);return {id,owner_id:owner,shop_domain:domain,plan:'premium'};}},
      customers:{async authenticate(request){assert.equal(request,req);assert.equal(request.headers['x-mulch-customer-csrf'],'D'.repeat(43));return principal;}},
      shopperCheckout:{async quoteControlledRetention(id,input){assert.equal(id,subscriptionId);return {...input,subscriptionId:id,discountPercent:10,
        goodsMinor:'900',shippingMinor:'100',priceMinor:'1000',taxMinor:'80',grossMinor:'1080',discountMinor:'100',taxMode:'exclusive',nativeTotalsMatched:true,shopifyTotalsMatched:true};}}});
    const before=(await pool.query('SELECT * FROM mulch_customer_subscriptions WHERE id=$1',[subscriptionId])).rows[0];
    const intent=await service.createCancellationIntent(req,subscriptionId,{requestId:randomUUID(),requested:true});assert.equal(intent.cancellationPerformed,false);
    assert.doesNotMatch(JSON.stringify(intent),/user_|payt_|mber_|sint_/);
    const again=await service.createCancellationIntent(req,subscriptionId,{requestId:randomUUID(),requested:true});assert.equal(again.id,intent.id);
    await assert.rejects(service.retentionProvider.authorizeIntent(intent.id,'W'.repeat(43),req));
    const proof=await service.retentionProvider.authorizeIntent(intent.id,intent.token,req),quote=await service.retentionProvider.quoteRetention(proof,{discountPercent:10});
    const retentionAcceptance=randomUUID();
    await pool.query(`INSERT INTO mulch_customer_upsell_acceptances(id,store_id,owner_id,shop_domain,shop_id,account_id,kind,source_id,offer_id,publication_id,
      offer_version,capability_hash,capability_expires_at,state,prepared_ciphertext,payment_mode) VALUES($1,$2,$3,$4,$5,$6,'retention',$7,$8,$9,1,$10,clock_timestamp()+interval '10 minutes','prepared','synthetic ciphertext','none')`,
    [retentionAcceptance,store,owner,domain,shopId,account,intent.id,flow,publication,'d'.repeat(64)]);
    const command={quoteId:quote.id,discountPercent:10,accepted:true,idempotencyKey:`mulch-retention-${retentionAcceptance}`,quote};
    await service.retentionProvider.acceptRetention(proof,command);await service.retentionProvider.acceptRetention(proof,command);
    const receipt=(await pool.query('SELECT * FROM mulch_customer_offer_retention_discounts')).rows;assert.equal(receipt.length,1);
    assert.doesNotMatch(receipt[0].proof_ciphertext,/user_|sint_|payt_|account_id/);
    assert.equal((await service.retentionProvider.readRetention(proof,command)).status,'pending');
    const adjustment=await service.retentionForCycle(subscriptionId,1);assert.equal(adjustment.acceptanceId,retentionAcceptance);assert.equal(adjustment.pricing.grossMinor,'1080');
    await assert.rejects(pool.query('UPDATE mulch_customer_offer_retention_discounts SET discount_percent=20 WHERE id=$1',[retentionAcceptance]));
    const after=(await pool.query('SELECT * FROM mulch_customer_subscriptions WHERE id=$1',[subscriptionId])).rows[0];assert.deepEqual(after,before);
    assert.equal((await pool.query('SELECT count(*)::integer AS count FROM mulch_fee_attempts')).rows[0].count,1);
    assert.equal((await pool.query('SELECT count(*)::integer AS count FROM mulch_shopper_orders')).rows[0].count,1);
  } finally {await pool.end();await admin.query(`DROP SCHEMA ${schema} CASCADE`);await admin.end();}
});
