import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash, webcrypto } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import pg from 'pg';
import { createCustomerTracking } from '../src/customer-tracking.js';
import { CustomerTrackingRepository } from '../src/customer-tracking-repository.js';
import { createCustomerTrackingCapi, validateTrackingDestination, createTrackingDestinationVault, trackingBrowserCommand } from '../src/customer-tracking-capi.js';
import { renderCustomerTrackingScript } from '../src/customer-tracking-script.js';
import { Models } from '../src/models.js';
import { withServer, fakeAuth, fakeEntitlements, CSRF } from './api-fixtures.mjs';
import { fail } from '../src/security.js';

const STORE = randomUUID(), OWNER = randomUUID(), SESSION = randomUUID();
const APP = 'https://merchant.example.test', ORIGIN = 'https://tracking-store.example.test';
const KEY = 'b'.repeat(64), sha = value => createHash('sha256').update(value).digest('hex');
const nativeEnv = { MULCH_TRACKING_CAPI_ENABLED:'yes', MULCH_TRACKING_CAPI_APPROVED:'yes' };
const input = patch => ({ requestId:randomUUID(),provider:'meta',destinationId:'123456',mode:'both',secret:'isolated-test-only-access-token',graphVersion:'v27.0',...patch });
const session = patch => ({ id:SESSION,store_id:STORE,analytics:true,meta_ads:true,google_analytics:true,google_ads:true,browser_tags:true,ad_user_data:true,ad_personalization:false,
  origin:ORIGIN,user_agent:'Isolated contract browser',consent_at:new Date(Date.now()-10000).toISOString(),expires_at:new Date(Date.now()+60000).toISOString(),...patch });
const event = patch => ({ id:randomUUID(),session_id:SESSION,store_id:STORE,kind:'payment',source:'verified-fee-ledger',currency:'USD',gross_minor:'1234',payment_id:'pay_fixture',
  items:[{variantId:'gid://shopify/ProductVariant/1',quantity:1}],occurred_at:new Date().toISOString(),...patch });

test('destination strict native IDs, secrets, channel exclusivity and unsupported Ads uploads fail closed', () => {
  assert.equal(validateTrackingDestination(input()).config.graphVersion,'v27.0');
  for (const patch of [{provider:'google_ads'},{provider:'google',destinationId:'G-TESTING'}, {secret:'short'}, {graphVersion:'latest'}, {destinationId:'https://evil.test'},
    {mode:'browser'}, {provider:'google_ads',destinationId:'G-TESTING',mode:'browser',secret:undefined,graphVersion:undefined}, {connected:true}]) {
    const value = input(patch); for (const key of Object.keys(value)) if (value[key] === undefined) delete value[key];
    assert.throws(() => validateTrackingDestination(value));
  }
  assert.equal(validateTrackingDestination({requestId:randomUUID(),provider:'google_ads',mode:'browser',destinationId:'AW-12345/Actual_Label'}).mode,'browser');
});
test('write-only destination encryption is authenticated to original store, owner, provider, ID and credential fingerprint', () => {
  const vault = createTrackingDestinationVault(KEY), row = { id:randomUUID(),store_id:STORE,owner_id:OWNER,provider:'meta',destination_id:'123456',config_hash:'a'.repeat(64) };
  row.credentials_ciphertext = vault.seal('test-only-credential',row);
  assert.doesNotMatch(row.credentials_ciphertext,/test-only-credential/); assert.equal(vault.open(row),'test-only-credential');
  for (const patch of [{id:randomUUID()},{store_id:randomUUID()},{owner_id:randomUUID()},{provider:'google'},{destination_id:'99999'},{config_hash:'c'.repeat(64)}]) assert.throws(() => vault.open({...row,...patch}));
  assert.notEqual(vault.fingerprint(input()),sha(JSON.stringify(input()))); assert.equal(createTrackingDestinationVault('0'.repeat(64)),null);
});
test('Meta verification performs a bounded authenticated Pixel GET, never a test event or native reporting assertion', async () => {
  const calls=[]; const target={id:randomUUID(),storeId:STORE,provider:'meta',destinationId:'123456'};
  const capi=createCustomerTrackingCapi({env:nativeEnv,secrets:{resolveTrackingDestination:async value=>({...value,approved:true,secret:'isolated-token',graphVersion:'v27.0',mode:'both'})},
    fetchImpl:async(url,options)=>{calls.push({url,options});return Response.json({id:'123456',secret:'must-not-return'});}});
  assert.deepEqual(await capi.verify(target),{state:'verified_read',meaning:'pixel-read-access-not-event-acceptance'});
  assert.equal(calls.length,1); assert.equal(calls[0].url,'https://graph.facebook.com/v27.0/123456?fields=id'); assert.equal(calls[0].options.method,'GET');
  assert.equal(calls[0].options.body,undefined); assert.equal(calls[0].options.headers.Authorization,'Bearer isolated-token');
});
test('GA4 verification validates non-reporting payload only, handles malformed/large/private errors without claiming API-secret proof', async () => {
  for (const [result,state] of [[{validationMessages:[]},'payload_valid'],[{validationMessages:[{description:'private-token buyer@example.test'}]},'rejected'],[{},'rejected']]) {
    const capi=createCustomerTrackingCapi({env:nativeEnv,secrets:{resolveTrackingDestination:async value=>({...value,approved:true,secret:'isolated-api-secret',mode:'server',region:'eu'})},
      fetchImpl:async(url,options)=>{assert.match(url,/^https:\/\/region1.google-analytics.com\/debug\/mp\/collect\?/);assert.doesNotMatch(options.body,/pay_|purchase|buyer@example/);return Response.json(result);}});
    const outcome=await capi.verify({storeId:STORE,provider:'google',destinationId:'G-TESTING'}); assert.equal(outcome.state,state);
    assert.doesNotMatch(JSON.stringify(outcome),/private-token|buyer@/); if (state==='payload_valid') assert.equal(outcome.meaning,'payload-only-api-secret-not-validated');
  }
});
test('real Google Ads website action is separate from GA4 and only receives verified actual money plus explicit Ads consent', () => {
  const target={provider:'google_ads',destinationId:'AW-12345/Actual_Label',mode:'browser'};
  const command=trackingBrowserCommand(target,event(),session()); assert.equal(command.name,'conversion'); assert.equal(command.params.value,12.34);
  assert.equal(command.params.send_to,'AW-12345/Actual_Label'); assert.equal(command.params.transaction_id,'pay_fixture');
  assert.equal(trackingBrowserCommand(target,event({kind:'checkout'}),session()),null);
  for (const patch of [{google_ads:false},{browser_tags:false},{ad_user_data:false},{analytics:false},{revoked_at:new Date().toISOString()}]) assert.equal(trackingBrowserCommand(target,event(),session(patch)),null);
  assert.throws(()=>trackingBrowserCommand(target,event({source:'browser'}),session()));
});

function browserHarness(provider, patch = {}) {
  const network=[],scripts=[],native=[], sid=randomUUID(),eid=randomUUID();
  const command={provider,destinationId:provider==='meta'?'123456':provider==='google'?'G-TESTING':'AW-12345/Actual_Label',eventId:eid,
    name:provider==='meta'?'PageView':provider==='google'?'mulch_session':'conversion',clientId:sid,...patch,params:{...(provider==='google_ads'?{send_to:'AW-12345/Actual_Label',value:12.34,currency:'USD',transaction_id:'pay_fixture'}:{})}};
  const window={location:{origin:ORIGIN},crypto:webcrypto,fetch:async(url,options)=>{network.push({url,options});return Response.json(url.endsWith('/consent')?{sessionId:sid,browserCommands:provider==='google_ads'?[]:[command]}:
    url.endsWith('/receipt')?{recorded:true,browserCommands:[command]}:{recorded:true,revoked:true,browserCommands:[]});}};
  const document={createElement:()=>({remove(){this.removed=true;}}),head:{appendChild(element){scripts.push(element); if (element.src.includes('facebook')) window.fbq.callMethod=(...args)=>native.push(args); else { window.gtag=(...args)=>native.push(args); } queueMicrotask(()=>element.onload());}}};
  Object.defineProperty(window,'localStorage',{get(){throw new Error('No storage allowed');}});
  runInNewContext(renderCustomerTrackingScript({storeId:STORE,appOrigin:APP,publishedOrigin:ORIGIN}),{window,document,btoa:value=>Buffer.from(value,'binary').toString('base64'),AbortController,Uint8Array,setTimeout,clearTimeout});
  return {window,scripts,network,native,eid};
}
test('browser tags do not load before purpose consent, use one native ID/event ID, and stop on revoke', async () => {
  for (const provider of ['meta','google','google_ads']) {
    const h=browserHarness(provider); assert.equal(h.scripts.length,0);
    const choice={policyVersion:'mulch-tracking-2026-12-10',analytics:true,browserTags:true,metaAds:provider==='meta',googleAnalytics:provider==='google',googleAds:provider==='google_ads',adUserData:provider==='google_ads',adPersonalization:false};
    await h.window.MulchTracking.setConsent(choice);
    if (provider==='google_ads') { assert.equal(h.scripts.length,0); await h.window.MulchTracking.trackVerifiedPayment(randomUUID(),'x'.repeat(43)); }
    assert.equal(h.scripts.length,1); assert.match(h.scripts[0].src,provider==='meta'?/connect.facebook.net/:/googletagmanager.com/);
    const sent=h.native.find(args=>args[0]===(provider==='meta'?'trackSingle':'event')); assert.ok(sent);
    if (provider==='meta') assert.equal(sent[4].eventID,h.eid); else assert.equal(sent[1],provider==='google'?'mulch_session':'conversion');
    await h.window.MulchTracking.revoke(); const size=h.network.length;
    assert.equal((await h.window.MulchTracking.trackCart(randomUUID())).reason,'consent_required'); assert.equal(h.network.length,size);
    assert.ok(h.scripts[0].removed); assert.ok(h.native.some(args=>args[0]==='consent' && args[1]===(provider==='meta'?'revoke':'update')));
  }
});

test('old cookieless consents and denied browser-tag purpose make no native tag requests', async () => {
  for (const extra of [{}, {browserTags:false}]) {
    const h=browserHarness('google');
    await h.window.MulchTracking.setConsent({policyVersion:'mulch-tracking-2026-12-10',analytics:true,metaAds:false,googleAnalytics:true,adUserData:false,adPersonalization:false,...extra});
    assert.equal(h.scripts.length,0); assert.equal(h.native.length,0);
  }
});

test('expired browser commands never load provider tags or retry reservations', async () => {
  const h=browserHarness('google',{expiresAt:new Date(0).toISOString()});
  await h.window.MulchTracking.setConsent({policyVersion:'mulch-tracking-2026-12-10',analytics:true,browserTags:true,metaAds:false,googleAnalytics:true,adUserData:false,adPersonalization:false});
  assert.equal(h.scripts.length,0); assert.equal(h.native.length,0); assert.equal(h.network.length,1);
});

const connectionString=process.env.TEST_DATABASE_URL;
if (connectionString) {
  const url=new URL(connectionString);
  if (url.hostname!=='127.0.0.1' || !/^\/mulch_[a-z0-9_]+_test$/.test(url.pathname) || process.env.TEST_ALLOW_ISOLATED_DATABASE!=='yes') throw new Error('Tracking tests require an explicitly allowed local isolated database; no connection opened.');
}
test('PostgreSQL tracking destination controller: paid-owned CSRF, encrypted storage, real ledger purchase, immutable outbox binding and browser reservations', {skip:!connectionString}, async t => {
  const pool=new pg.Pool({connectionString,max:10});
  const owner={id:OWNER,email:'tracking-owner@example.test',name:'Tracking fixture'}, other={id:randomUUID(),email:'tracking-other@example.test',name:'Other fixture'};
  const storeId=STORE, checkoutId=randomUUID(), reviewId=randomUUID(), pubId=randomUUID(), buyerToken=randomBytes(32).toString('base64url'), trackingToken=randomBytes(32).toString('base64url');
  const env={...nativeEnv,APP_ORIGIN:APP,PAYLOAD_ENCRYPTION_KEY:KEY,MULCH_CUSTOMER_TRACKING_ENABLED:'yes',MULCH_TRACKING_RATE_KEY:'a'.repeat(64),WHOP_ENVIRONMENT:'disabled'};
  const models=new Models(pool,env), repo=new CustomerTrackingRepository(pool), nativeCalls=[];
  let transport='success';
  const controller=createCustomerTracking({pool,env,models,repository:repo,storefront:{publishedStore:async()=>({storeId,publicationId:pubId,origin:ORIGIN,published:true,verified:true,paidAccess:true,expiresAt:new Date(Date.now()+60000).toISOString()})},
    shopperCheckout:{authorize:async(id,token)=>{const row=(await pool.query('SELECT * FROM mulch_shopper_checkouts WHERE id=$1 AND capability_hash=$2',[id,sha(token)])).rows[0];if(!row)fail('not_found','Checkout not found.',404);return row;}},
    fetchImpl:async(url,options)=>{nativeCalls.push({url,options,payload:options.body?JSON.parse(options.body):null});if(transport==='unknown')throw new Error('private-token buyer@example.test');
      return url.includes('/debug/')?Response.json({validationMessages:[]}):options.method==='GET'?Response.json({id:'123456'}):url.includes('facebook')?Response.json({events_received:1}):new Response(null,{status:204});}});
  try {
    for (const relative of ['../migrations/000_auth.sql','../migrations/001_entitlements.sql','../../fee-service/migrations/001_fee_ledger.sql','../migrations/002_app.sql','../migrations/006_shopper_checkout.sql','../migrations/013_customer_tracking.sql','../migrations/028_customer_tracking_destinations.sql','../migrations/028_customer_tracking_destinations.sql']) await pool.query(await readFile(new URL(relative,import.meta.url),'utf8'));
    for (const user of [owner,other]) await pool.query("INSERT INTO mulch_users(id,email,name,auth_provider,email_verified_at) VALUES($1,$2,$3,'email',now())",[user.id,user.email,user.name]);
    await pool.query("INSERT INTO mulch_app_stores(id,owner_id,name,shop_domain,country) VALUES($1,$2,'Tracking fixture','tracking-fixture.myshopify.com','US')",[storeId,OWNER]);
    for (const [user,id] of [[owner,storeId],[other,null]]) await pool.query(`INSERT INTO mulch_entitlements(id,user_id,provider_membership_id,provider_member_id,provider_user_id,provider_account_id,provider_variant_id,payment_id,plan,status,active,store_id,paid_until,verified_at,verification_expires_at)
      VALUES($1,$2,$3,'mbr_Test','usr_Test','biz_Test','var_Test','pay_Test','standard','active',true,$4,now()+interval '30 days',now(),now()+interval '1 hour')`,[randomUUID(),user.id,'mem_'+randomUUID(),id]);
    const options={pool,env,auth:fakeAuth(owner),entitlements:fakeEntitlements(),runtimeAdapters:{tracking:controller}};
    const path=`/api/stores/${storeId}/customer-tracking/destinations`;
    let metaId, googleId;
    await t.test('mutations reject missing/invalid CSRF, foreign owner, unpaid access and arbitrary connected claims before storage',async()=>{
      await withServer(async request=>{
        for (const csrf of [null,'bad-csrf']) assert.equal((await request(path,{method:'POST',body:input(),csrf})).status,403);
        assert.equal((await request(path,{method:'POST',body:input({connected:true})})).status,400);
        assert.equal((await request(path,{method:'POST',body:input(),origin:'https://foreign.example.test'})).status,403);
      },options);
      await withServer(async request=>assert.equal((await request(path,{method:'POST',body:input()})).status,404),{...options,auth:fakeAuth(other)});
      await withServer(async request=>assert.equal((await request(path,{method:'POST',body:input()})).status,402),{...options,entitlements:fakeEntitlements(false)});
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_tracking_destinations')).rows[0].n,0); assert.equal(nativeCalls.length,0);
    });
    await t.test('concurrent identical configuration retries store one exact encrypted record; response/status never expose credentials',async()=>{
      await withServer(async request=>{
        const body=input(), results=await Promise.all([request(path,{method:'POST',body}),request(path,{method:'POST',body})]);
        assert.deepEqual(results.map(r=>r.status),[200,200]);metaId=results[0].data.destination.id;assert.equal(results[1].data.destination.id,metaId);
        assert.doesNotMatch(JSON.stringify(results),/isolated-test-only-access-token|ciphertext|config_hash/);
        assert.equal((await request(path,{method:'POST',body:{...body,secret:'changed-test-only-token'}})).status,409);
        const google=await request(path,{method:'POST',body:{requestId:randomUUID(),provider:'google',destinationId:'G-TESTING',mode:'server',secret:'isolated-ga4-secret',region:'eu'}}); assert.equal(google.status,200); googleId=google.data.destination.id;
        const ads=await request(path,{method:'POST',body:{requestId:randomUUID(),provider:'google_ads',destinationId:'AW-12345/Actual_Label',mode:'browser'}});assert.equal(ads.status,200);
        const status=await request(`/api/stores/${storeId}/customer-tracking`); assert.equal(status.data.nativeVerified,false);assert.equal(status.data.configuration.length,3);
        assert.doesNotMatch(JSON.stringify(status.data),/isolated-ga4-secret|isolated-test-only|ciphertext|config_hash/);
      },options);
      const row=(await repo.destination(storeId,metaId));assert.equal(createTrackingDestinationVault(KEY).open(row),'isolated-test-only-access-token');assert.equal(nativeCalls.length,0);
      await assert.rejects(()=>pool.query('UPDATE mulch_tracking_destinations SET owner_id=$2 WHERE id=$1',[metaId,other.id]),/immutable/);
      await assert.rejects(()=>pool.query('UPDATE mulch_tracking_destinations SET destination_id=$2 WHERE id=$1',[metaId,'99999']),/immutable/);
    });
    await t.test('native verify stores sanitized read/payload status; GA4 cannot claim secret or report proof',async()=>{
      await withServer(async request=>{
        const meta=await request(`${path}/${metaId}/verify`,{method:'POST',body:{}}); assert.equal(meta.status,200); assert.equal(meta.data.destination.validationState,'verified_read');
        const google=await request(`${path}/${googleId}/verify`,{method:'POST',body:{}}); assert.equal(google.status,200);assert.equal(google.data.destination.validationState,'payload_valid');assert.match(google.data.destination.verificationMeaning,/api-secret-not-validated/);
      },options); assert.equal(nativeCalls.length,2);
    });
    // Explicit isolated original checkout/fee-ledger fixture: never invokes a charge.
    await pool.query(`INSERT INTO mulch_shopper_checkout_reviews(id,store_id,owner_id,shop_domain,shop_id,account_id,product_id,tax_code_id,tax_mode,allowed_variants,expires_at,approved_by)
      VALUES($1,$2,$3,'tracking-fixture.myshopify.com','gid://shopify/Shop/1','biz_Tracking','prod_Tracking','tax','exclusive',ARRAY['gid://shopify/ProductVariant/1'],now()+interval '1 day',$3)`,[reviewId,storeId,OWNER]);
    const summary={currency:'usd',goodsMinor:'1200',shippingMinor:'0',priceMinor:'1200',grossMinor:'1234',taxMinor:'34',taxMode:'exclusive',addedBuyerFeeMinor:'0',items:[{variantId:'gid://shopify/ProductVariant/1',quantity:1,unitPriceMinor:'1200'}]};
    await pool.query(`INSERT INTO mulch_shopper_checkouts(id,store_id,owner_id,request_id,request_hash,capability_hash,capability_expires_at,provider,environment,parent_account_id,account_id,product_id,api_date,payload_version,shop_id,review_id,review_hash,binding_hash,cart_hash,config_hash,price_minor,gross_minor,tax_minor,tax_mode,summary,snapshot_ciphertext,engine_input_ciphertext,command_hash,expires_at)
      VALUES($1,$2,$3,$4,$5,$6,now()+interval '1 day','whop','production','biz_9mMz04b8KEJcd7','biz_Tracking','prod_Tracking','2026-11-23-3',1,'gid://shopify/Shop/1',$7,$5,$5,$5,$5,1200,1234,34,'exclusive',$8::jsonb,'isolated-snapshot','isolated-engine',$5,now()+interval '10 minutes')`,[checkoutId,storeId,OWNER,randomUUID(),'d'.repeat(64),sha(buyerToken),reviewId,JSON.stringify(summary)]);
    await pool.query(`INSERT INTO mulch_fee_stores(id,merchant_id,shop_domain,login_email,country,account_id,product_id) VALUES($1,$2,'tracking-fixture.myshopify.com','isolated@example.test','US','biz_Tracking','prod_Tracking')`,[storeId,OWNER]);
    let sessionId;
    await withServer(async request=>{
      const consent=await request(`/api/tracking/stores/${storeId}/consent`,{method:'POST',origin:ORIGIN,headers:{'X-Mulch-Tracking-Token':trackingToken},body:{requestId:randomUUID(),policyVersion:'mulch-tracking-2026-12-10',analytics:true,metaAds:true,googleAnalytics:true,googleAds:true,browserTags:true,adUserData:true,adPersonalization:false}});
      assert.equal(consent.status,200,JSON.stringify(consent.data));sessionId=consent.data.sessionId;assert.equal(consent.data.browserCommands.length,1);assert.equal(consent.data.browserCommands[0].provider,'meta');
      const headers={'X-Mulch-Tracking-Token':trackingToken,'X-Mulch-Checkout-Token':buyerToken};
      const attempt=await request(`/api/tracking/stores/${storeId}/events`,{method:'POST',origin:ORIGIN,headers,body:{kind:'payment_attempt',checkoutId}});assert.equal(attempt.status,409);
      const checkout=await request(`/api/tracking/stores/${storeId}/events`,{method:'POST',origin:ORIGIN,headers,body:{kind:'checkout',checkoutId}});assert.equal(checkout.status,200);
      const pending=await request(`/api/tracking/stores/${storeId}/receipt`,{method:'POST',origin:ORIGIN,headers,body:{checkoutId}});assert.equal(pending.data.reason,'payment_unverified');
      await pool.query(`INSERT INTO mulch_fee_attempts(id,store_id,command_key,request_hash,order_reference,policy_version,status,payment_id,gross_minor,tax_minor,fee_minor,actual_fee_minor,counted_at)
        VALUES($1,$2,$3,$4,$5,'isolated-policy','succeeded','pay_trackingFixture',1234,34,35,35,clock_timestamp())`,[randomUUID(),storeId,`mulch-checkout-${checkoutId}`,'d'.repeat(64),`mulch-checkout:${checkoutId}`]);
      const completion=await controller.recordPaymentCompletion({checkoutId});assert.equal(completion.recorded,true);
      assert.equal((await controller.recordPaymentCompletion({checkoutId})).duplicate,true);
      const receipts=await Promise.all([request(`/api/tracking/stores/${storeId}/receipt`,{method:'POST',origin:ORIGIN,headers,body:{checkoutId}}),request(`/api/tracking/stores/${storeId}/receipt`,{method:'POST',origin:ORIGIN,headers,body:{checkoutId}})]);
      assert.equal(receipts.reduce((n,r)=>n+r.data.browserCommands.length,0),2);
      const commands=receipts.flatMap(r=>r.data.browserCommands);assert.deepEqual(new Set(commands.map(c=>c.provider)),new Set(['meta','google_ads']));
      assert.equal(commands.find(c=>c.provider==='google_ads').params.value,12.34);assert.equal(commands.find(c=>c.provider==='meta').params.value,12.34);
      assert.equal((await request(`/api/tracking/stores/${storeId}/receipt`,{method:'POST',origin:ORIGIN,headers:{...headers,'X-Mulch-Checkout-Token':'foreign'},body:{checkoutId}})).status,404);
    },options);
    await t.test('real DB claim sends ordered original payloads once with encrypted credentials, exact verified money and shared Meta dedup ID',async()=>{
      await controller.dispatchOutbox({limit:10});await controller.dispatchOutbox({limit:10});
      const purchases=nativeCalls.filter(c=>c.payload?.events?.[0]?.name==='purchase'||c.payload?.data?.[0]?.event_name==='Purchase');assert.equal(purchases.length,2);
      const ga=purchases.find(c=>c.url.includes('google'));assert.equal(ga.payload.events[0].params.value,12);assert.equal(ga.payload.events[0].params.tax,0.34);assert.equal(ga.payload.events[0].params.transaction_id,'pay_trackingFixture');
      const meta=purchases.find(c=>c.url.includes('facebook'));assert.equal(meta.payload.data[0].custom_data.value,12.34);
      const original=(await repo.checkoutEvent(checkoutId,'payment'));assert.equal(meta.payload.data[0].event_id,original.id);
      assert.doesNotMatch(JSON.stringify(purchases.map(c=>c.payload)),/login_email|isolated@example|fee_minor|snapshot|address/);
      const jobs=(await pool.query('SELECT * FROM mulch_tracking_outbox WHERE store_id=$1',[storeId])).rows;assert.ok(jobs.every(j=>j.state==='received'&&j.attempts===1));
      assert.equal((await pool.query('SELECT count(*)::int AS n FROM mulch_tracking_outbox_destinations')).rows[0].n,jobs.length);
      const googleEvents=nativeCalls.filter(c=>c.payload?.events && !c.url.includes('/debug')).map(c=>c.payload.events[0].name);assert.deepEqual(googleEvents,['mulch_session','mulch_checkout','purchase']);
      await assert.rejects(()=>pool.query('UPDATE mulch_tracking_browser_receipts SET session_id=$1',[randomUUID()]),/immutable/);
    });
    await t.test('credential rotation cancels old pending work with same public ID; uncertain operation remains terminal and cannot be replayed',async()=>{
      const sessionRow=await repo.sessionById(sessionId,false);
      await repo.transaction(async tx=>{const e=await tx.insertEvent({id:randomUUID(),store_id:storeId,session_id:sessionId,event_key:'cart:rotation',kind:'cart',source:'browser',items:[]});await tx.enqueue(e,{id:metaId,provider:'meta',destinationId:'123456'});});
      await withServer(async request=>{const replacement=await request(path,{method:'POST',body:input({secret:'replacement-isolated-token'})});assert.equal(replacement.status,200);assert.notEqual(replacement.data.destination.id,metaId);},options);
      const oldJob=(await pool.query("SELECT * FROM mulch_tracking_outbox WHERE event_id=(SELECT id FROM mulch_tracking_events WHERE event_key='cart:rotation')")).rows[0];assert.equal(oldJob.state,'cancelled');
      const current=(await repo.targets(storeId)).find(r=>r.provider==='meta');
      await repo.transaction(async tx=>{const e=await tx.insertEvent({id:randomUUID(),store_id:storeId,session_id:sessionId,event_key:'cart:unknown',kind:'cart',source:'browser',items:[]});await tx.enqueue(e,current);});
      transport='unknown'; const before=nativeCalls.length;await controller.dispatchOutbox({limit:10});await controller.dispatchOutbox({limit:10});assert.equal(nativeCalls.length,before+1);
      assert.equal((await pool.query("SELECT o.state FROM mulch_tracking_outbox o JOIN mulch_tracking_events e ON e.id=o.event_id WHERE e.event_key='cart:unknown'")).rows[0].state,'unknown');
      assert.equal(sessionRow.google_ads,undefined); // Ads consent is stored separately; no broad original-session ALTER.
    });
    await t.test('disconnect cannot resurrect credentials; revoked consent prevents further collection and browser conversion replay',async()=>{
      await withServer(async request=>{
        const current=(await repo.targets(storeId)).find(r=>r.provider==='meta');assert.equal((await request(`${path}/${current.id}/disconnect`,{method:'POST',body:{}})).status,200);
        assert.equal((await request(`${path}/${current.id}/verify`,{method:'POST',body:{}})).status,404);
        const headers={'X-Mulch-Tracking-Token':trackingToken,'X-Mulch-Checkout-Token':buyerToken};
        assert.equal((await request(`/api/tracking/stores/${storeId}/revoke`,{method:'POST',origin:ORIGIN,headers,body:{}})).status,200);
        assert.equal((await request(`/api/tracking/stores/${storeId}/receipt`,{method:'POST',origin:ORIGIN,headers,body:{checkoutId}})).status,403);
      },options);
      const disconnected=(await pool.query('SELECT id FROM mulch_tracking_destinations WHERE disconnected_at IS NOT NULL LIMIT 1')).rows[0];
      await assert.rejects(()=>pool.query('UPDATE mulch_tracking_destinations SET enabled=true,disconnected_at=NULL WHERE id=$1',[disconnected.id]),/cannot reactivate/);
    });
  } finally { await pool.end(); }
});
