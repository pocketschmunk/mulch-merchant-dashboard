import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID, randomBytes, createHash, webcrypto } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { readFile } from 'node:fs/promises';
import { createCustomerTracking, isCustomerTrackingPublicPath, CUSTOMER_TRACKING_POLICY } from '../src/customer-tracking.js';
import { createCustomerTrackingCapi, trackingProviderPayload } from '../src/customer-tracking-capi.js';
import { CustomerTrackingRepository } from '../src/customer-tracking-repository.js';
import { renderCustomerTrackingScript } from '../src/customer-tracking-script.js';
import { fail, send } from '../src/security.js';

const STORE = randomUUID(), OWNER = randomUUID(), PUBLICATION = randomUUID(), CHECKOUT = randomUUID();
const ORIGIN = 'https://store.tracking.test', APP = 'https://app.tracking.test';
const ENV = { APP_ORIGIN: APP, MULCH_CUSTOMER_TRACKING_ENABLED: 'yes', MULCH_TRACKING_RATE_KEY: 'a'.repeat(64) };
const capability = () => randomBytes(32).toString('base64url');
const sha = value => createHash('sha256').update(value).digest('hex');
const choice = extra => ({ requestId: randomUUID(), policyVersion: CUSTOMER_TRACKING_POLICY, analytics: true,
  googleAnalytics: false, metaAds: false, adUserData: false, adPersonalization: false, ...extra });
const published = () => ({ storeId: STORE, publicationId: PUBLICATION, origin: ORIGIN, published: true, verified: true, paidAccess: true, expiresAt: new Date(Date.now() + 60000).toISOString() });

// Explicit isolated persistence fixture. No app runtime/sample analytics or native DB/provider is used.
class MemoryRepository {
  sessions = new Map(); bindings = new Map(); events = new Map(); jobs = new Map(); payments = new Map();
  enabled = true; targetList = []; rates = new Map(); chain = Promise.resolve();
  async schemaReady() { return this.enabled; }
  async transaction(work) {
    let release; const previous = this.chain; this.chain = new Promise(resolve => { release = resolve; }); await previous;
    const snapshot = structuredClone([this.sessions,this.bindings,this.events,this.jobs]);
    try { return await work(this); }
    catch (error) { [this.sessions,this.bindings,this.events,this.jobs] = snapshot; throw error; }
    finally { release(); }
  }
  async rateLimit(key, limit) { const hits = (this.rates.get(key) ?? 0) + 1; this.rates.set(key,hits); if (hits > limit) fail('tracking_rate_limited','Tracking request limit exceeded.',429); }
  async createSession(value) {
    const old = [...this.sessions.values()].find(row => row.store_id === value.store_id && row.request_id === value.request_id);
    const fixed = ['token_hash','origin','publication_id','policy_version','analytics','google_analytics','meta_ads','ad_user_data','ad_personalization'];
    if (old && (old.revoked_at || fixed.some(key => old[key] !== value[key]))) fail('tracking_consent_conflict','Consent conflict.',409);
    if (old) return old;
    if ([...this.sessions.values()].some(row => row.store_id === value.store_id && row.token_hash === value.token_hash)) fail('conflict','Capability already used.',409);
    this.sessions.set(value.id,{ ...value }); return this.sessions.get(value.id);
  }
  async sessionByToken(store,hash) { return [...this.sessions.values()].find(row => row.store_id === store && row.token_hash === hash) ?? null; }
  async sessionById(id) { return this.sessions.get(id) ?? null; }
  async knownOrigin(store,origin) { return [...this.sessions.values()].some(row => row.store_id === store && row.origin === origin); }
  async revokeSession(id) {
    const row = this.sessions.get(id); row.revoked_at ??= new Date().toISOString(); row.user_agent = null;
    for (const job of this.jobs.values()) if (job.session_id === id && ['pending','sending'].includes(job.state)) { job.state='cancelled'; job.last_issue='consent_revoked'; }
  }
  async bindCheckout(id,session) {
    const old = this.bindings.get(id);
    if (old && (old.session_id !== session.id || old.store_id !== session.store_id)) fail('tracking_checkout_conflict','Original attribution preserved.',409);
    this.bindings.set(id,{ checkout_id:id,session_id:session.id,store_id:session.store_id });
  }
  async checkoutBinding(id) { return this.bindings.get(id) ?? null; }
  async insertEvent(value) {
    if ([...this.events.values()].some(row => (row.store_id === value.store_id && row.event_key === value.event_key)
      || (value.payment_id && row.payment_id === value.payment_id) || (value.checkout_id && row.checkout_id === value.checkout_id && row.kind === value.kind))) return null;
    this.events.set(value.id,{ ...value }); return this.events.get(value.id);
  }
  async targets() { return this.targetList; }
  async enqueue(event,target) {
    const id=randomUUID(); this.jobs.set(id,{ id,event_id:event.id,store_id:event.store_id,session_id:event.session_id,
      provider:target.provider,destination_id:target.destinationId,state:'pending',attempts:0,next:0 }); return true;
  }
  async verifiedPayment(id) { return this.payments.get(id) ?? null; }
  async statistics(store,days) {
    const rows=[...this.events.values()].filter(row=>row.store_id===store && Date.parse(row.occurred_at)>=Date.now()-days*86400000);
    const count=kind=>rows.filter(row=>row.kind===kind).length;
    return { sessions:count('session'),carts:count('cart'),checkouts:count('checkout'),payment_attempts:count('payment_attempt'),paid:count('payment'),
      revenue_minor:rows.reduce((sum,row)=>sum+BigInt(row.gross_minor??'0'),0n).toString(),fee_minor:rows.reduce((sum,row)=>sum+BigInt(row.fee_minor??'0'),0n).toString(),series:[] };
  }
  async deliveryStatistics() { return []; }
  async claim() { const job=[...this.jobs.values()].find(row=>row.state==='pending'&&row.next<=Date.now()&&row.attempts<5); if(!job)return null; job.state='sending';job.attempts+=1;return {...job}; }
  async job(id) { return this.jobs.get(id)??null; }
  async event(id) { return this.events.get(id)??null; }
  async finishJob(id,state,issue,delay=0) { Object.assign(this.jobs.get(id),{state,last_issue:issue,next:Date.now()+delay*1000}); }
}
function fixture(options={}) {
  const repository=options.repository??new MemoryRepository(); let live=true, proofOverrides={}; const sends=[];
  const provider=options.provider??{ configured:true,canSend:async()=>true,send:async(target,event,session)=>{sends.push({target,event,session});return{state:'received'};} };
  const models=options.models??{storeRow:async(user,id)=>{if(user!==OWNER||id!==STORE)fail('not_found','Store not found.',404);return{id:STORE,owner_id:OWNER,owner_admin_access:true,plan:'premium'};}};
  const storefront={publishedStore:async()=>live?{...published(),...proofOverrides}:null};
  const shopperCheckout=options.shopperCheckout??{authorize:async(id,token)=>{if(id!==CHECKOUT||token!=='genuine-checkout-token')fail('not_found','Checkout not found.',404);return{id,store_id:STORE};}};
  const controller=createCustomerTracking({env:{...ENV,...options.env},repository,provider,models,storefront,shopperCheckout});
  return{controller,repository,sends,models,setLive:value=>{live=value;},setProof:value=>{proofOverrides=value;}};
}
async function server(f,work) {
  const http=createServer(async(req,res)=>{
    const url=new URL(req.url,'http://test.invalid');
    const context=req.headers['x-test-merchant']==='yes'?{session:{user:{id:OWNER}},row:{id:STORE,owner_id:OWNER}}:{};
    if(!(await f.controller.handle(req,res,url,context)))send(res,404,{error:'not_found'});
  });
  await new Promise(resolve=>http.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${http.address().port}`;
  const request=async(action,{body,method='POST',access,origin=ORIGIN,headers={},privateRoute=false}={})=>{
    const response=await fetch(`${base}${privateRoute?`/api/stores/${STORE}/customer-tracking${action}`:`/api/tracking/stores/${STORE}/${action}`}`,{
      method,headers:{...(origin?{Origin:origin}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{}),...(access?{'X-Mulch-Tracking-Token':access}:{}),...headers},...(body!==undefined?{body:JSON.stringify(body)}:{})});
    const text=await response.text();let data;try{data=JSON.parse(text);}catch{data=text;}return{status:response.status,data,headers:response.headers};
  };
  try{return await work(request);}finally{http.closeAllConnections();await new Promise(resolve=>http.close(resolve));}
}
async function establish(request,extra={}) { const access=capability();const input=choice(extra);const result=await request('consent',{body:input,access});assert.equal(result.status,200);return{access,input,sessionId:result.data.sessionId}; }
async function bind(request,access) { return request('events',{access,body:{kind:'checkout',checkoutId:CHECKOUT},headers:{'X-Mulch-Checkout-Token':'genuine-checkout-token'}}); }
function paymentProof(extra={}) { return{checkout_id:CHECKOUT,store_id:STORE,status:'succeeded',payment_id:'pay_trackingtest',gross_minor:'123456',checkout_gross_minor:'123456',tax_minor:'3456',checkout_tax_minor:'3456',fee_minor:'3457',actual_fee_minor:'3457',refunded_minor:'0',counted_at:new Date().toISOString(),summary:{currency:'usd',items:[{variantId:'gid://shopify/ProductVariant/123',quantity:2}]},...extra}; }

test('public matcher exposes only exact tracking paths, never generic authentication bypass',()=>{
  assert.equal(isCustomerTrackingPublicPath(`/api/tracking/stores/${STORE}/consent`),true);
  for(const path of ['/api/shopper/checkouts/anything','/api/stores/anything','/api/tracking/stores/x/events',`/api/tracking/stores/${STORE}/events/nested`,`/api/tracking/stores/${STORE}/unknown`])assert.equal(isCustomerTrackingPublicPath(path),false);
});
test('unconfigured construction is safe; optional absent schema does not imply availability',async()=>{
  const c=createCustomerTracking();assert.equal(c.configured,false);assert.equal((await c.status({id:STORE})).firstParty.available,false);
  assert.deepEqual(await c.recordPaymentCompletion({checkoutId:CHECKOUT}),{recorded:false,reason:'tracking_unavailable'});
  assert.equal(await c.handle({}, {},new URL('https://test.invalid/unrelated')),false);
});
test('missing optional schema blocks collection without creating ephemeral authority',async()=>{const f=fixture();f.repository.enabled=false;await server(f,async request=>{const r=await request('consent',{access:capability(),body:choice()});assert.equal(r.status,503);assert.equal(f.repository.sessions.size,0);});});
test('explicit analytics consent and supported purpose choices are mandatory; PII fields rejected',async()=>{
  const f=fixture();await server(f,async request=>{
    for(const input of[choice({analytics:false}),choice({policyVersion:'old'})])assert.equal((await request('consent',{access:capability(),body:input})).status,403);
    assert.equal((await request('consent',{access:capability(),body:choice({email:'never-retained@example.test'})})).status,400);
    assert.equal((await request('consent',{access:capability(),body:choice({adUserData:false,adPersonalization:true})})).status,400);
    assert.equal(f.repository.sessions.size,0);
  });
});
test('exact published-store origin and verified publication/paid proof required',async()=>{
  const f=fixture();await server(f,async request=>{
    assert.equal((await request('consent',{body:choice(),access:capability(),origin:'https://foreign.test'})).status,403);
    for(const override of[{paidAccess:false},{verified:false},{publicationId:randomUUID(),expiresAt:'invalid'},{storeId:randomUUID()}]){f.setProof(override);assert.equal((await request('consent',{body:choice(),access:capability()})).status,503);}assert.equal(f.repository.sessions.size,0);
  });
});
test('consent creates only a hashed capability and one durable session across retries/controllers',async()=>{
  const f=fixture();await server(f,async request=>{
    const s=await establish(request);const row=f.repository.sessions.get(s.sessionId);assert.equal(row.token_hash,sha(s.access));assert.equal(row.user_agent,null);
    const again=await request('consent',{body:s.input,access:s.access});assert.equal(again.data.sessionId,s.sessionId);
    const c=fixture({repository:f.repository});assert.equal((await c.controller.statistics({id:STORE})).analytics.sessions,1);assert.equal(f.sends.length,0);
    assert.equal((await request('consent',{body:{...s.input,googleAnalytics:true},access:s.access})).status,409);
  });
});
test('semantic cart identity deduplicates concurrent replays without browser revenue',async()=>{
  const f=fixture();await server(f,async request=>{
    const s=await establish(request),cartId=randomUUID();const replies=await Promise.all(Array.from({length:12},()=>request('events',{body:{kind:'cart',cartId},access:s.access})));
    assert.equal(replies.filter(r=>r.data.recorded).length,1);const stats=(await f.controller.statistics({id:STORE})).analytics;assert.equal(stats.carts,1);assert.equal(stats.paid,0);assert.equal(stats.revenue_minor,'0');
    assert.equal((await request('events',{body:{kind:'cart',cartId},access:capability()})).status,403);
  });
});
test('browser cannot submit captured-payment kind, revenue, fees, PII or imported Shopify order identity',async()=>{
  const f=fixture();await server(f,async request=>{const s=await establish(request);
    assert.equal((await request('events',{access:s.access,body:{kind:'payment',checkoutId:CHECKOUT}})).status,403);
    for(const field of['grossMinor','feeMinor','email','orderId','url'])assert.equal((await request('events',{access:s.access,body:{kind:'cart',cartId:randomUUID(),[field]:'untrusted'}})).status,400);
    assert.equal(f.repository.events.size,1);
  });
});
test('checkout and payment-attempt events require genuine exact-store buyer capability',async()=>{
  const f=fixture();await server(f,async request=>{const s=await establish(request);
    assert.equal((await request('events',{access:s.access,body:{kind:'checkout',checkoutId:CHECKOUT}})).status,403);
    assert.equal((await bind(request,s.access)).status,200);
    const attempt=await request('events',{access:s.access,body:{kind:'payment_attempt',checkoutId:CHECKOUT},headers:{'X-Mulch-Checkout-Token':'genuine-checkout-token'}});assert.equal(attempt.status,200);
    const second=await establish(request);assert.equal((await bind(request,second.access)).status,409);
    assert.equal((await f.controller.statistics({id:STORE})).analytics.paid,0);
  });
});
test('foreign-store checkout authorization cannot create attribution',async()=>{
  const f=fixture({shopperCheckout:{authorize:async()=>({id:CHECKOUT,store_id:randomUUID()})}});await server(f,async request=>{const s=await establish(request);assert.equal((await bind(request,s.access)).status,403);assert.equal(f.repository.bindings.size,0);});
});
test('server completion with no shopper consent cannot collect payment identity',async()=>{const f=fixture();f.repository.payments.set(CHECKOUT,paymentProof());assert.deepEqual(await f.controller.recordPaymentCompletion({checkoutId:CHECKOUT}),{recorded:false,reason:'consent_missing'});assert.equal(f.repository.events.size,0);});
test('original verified completion records exact revenue/fees once, never an imported order',async()=>{
  const f=fixture();await server(f,async request=>{const s=await establish(request);await bind(request,s.access);f.repository.payments.set(CHECKOUT,paymentProof());
    assert.equal((await f.controller.recordPaymentCompletion({checkoutId:CHECKOUT})).recorded,true);
    assert.equal((await f.controller.recordPaymentCompletion({checkoutId:CHECKOUT})).duplicate,true);
    const stats=await f.controller.statistics({id:STORE});assert.equal(stats.analytics.paid,1);assert.equal(stats.analytics.revenue_minor,'123456');assert.equal(stats.analytics.fee_minor,'3457');assert.equal(stats.importedShopifyOrdersIncluded,false);
  });
});
test('server rejects pending/refunded/mismatched fee or capture proof, stale consent, and pre-consent capture',async()=>{
  const f=fixture();await server(f,async request=>{const s=await establish(request);await bind(request,s.access);
    for(const extra of[{status:'pending'},{refunded_minor:'1'},{actual_fee_minor:'0'},{gross_minor:'999'},{tax_minor:'999'},{store_id:randomUUID()},{counted_at:new Date(Date.now()-86400000).toISOString()}]){f.repository.payments.set(CHECKOUT,paymentProof(extra));assert.equal((await f.controller.recordPaymentCompletion({checkoutId:CHECKOUT})).recorded,false);}
    f.repository.payments.set(CHECKOUT,paymentProof());f.repository.sessions.get(s.sessionId).expires_at=new Date(Date.now()-1).toISOString();assert.equal((await f.controller.recordPaymentCompletion({checkoutId:CHECKOUT})).reason,'consent_missing');
  });
});
test('revocation scrubs optional agent, cancels unsent provider work and denies further collection',async()=>{
  const f=fixture();f.repository.targetList=[{provider:'meta',destinationId:'123456'}];await server(f,async request=>{
    const s=await establish(request,{metaAds:true});assert.equal(f.repository.jobs.size,1);
    assert.equal((await request('revoke',{access:s.access,body:{}})).status,200);assert.equal(f.repository.sessions.get(s.sessionId).user_agent,null);
    assert.equal([...f.repository.jobs.values()][0].state,'cancelled');assert.equal((await request('events',{access:s.access,body:{kind:'cart',cartId:randomUUID()}})).status,403);
    await f.controller.dispatchOutbox();assert.equal(f.sends.length,0);assert.equal((await request('consent',{access:s.access,body:s.input})).status,409);
  });
});
test('revocation remains executable after unpublish/collection disable and expired consent',async()=>{
  const f=fixture();await server(f,async request=>{const s=await establish(request);f.setLive(false);f.repository.sessions.get(s.sessionId).expires_at=new Date(0).toISOString();
    f.controller=fixture({repository:f.repository,env:{MULCH_CUSTOMER_TRACKING_ENABLED:'no'}}).controller;
    assert.equal((await request('revoke',{access:s.access,method:'OPTIONS'})).status,204);assert.equal((await request('revoke',{access:s.access,body:{}})).status,200);
  });
});
test('revocation requires original capability/origin, without widening CORS or foreign mutation',async()=>{
  const f=fixture();await server(f,async request=>{const s=await establish(request);
    assert.equal((await request('revoke',{access:capability(),body:{}})).status,403);
    const bad=await request('revoke',{access:s.access,body:{},origin:'https://foreign.test'});assert.equal(bad.status,403);assert.equal(bad.headers.get('access-control-allow-origin'),null);
    assert.equal(f.repository.sessions.get(s.sessionId).revoked_at,undefined);
  });
});
test('separate external purposes enqueue only consented providers; collection never sends analytics',async()=>{
  const f=fixture();f.repository.targetList=[{provider:'meta',destinationId:'123456'},{provider:'google',destinationId:'G-TRACKING'}];await server(f,async request=>{
    await establish(request,{googleAnalytics:true});assert.equal(f.repository.jobs.size,1);assert.equal([...f.repository.jobs.values()][0].provider,'google');assert.equal(f.sends.length,0);
    await f.controller.dispatchOutbox();assert.equal(f.sends.length,1);assert.equal([...f.repository.jobs.values()][0].state,'received');
  });
});
test('saved provider IDs without approved server secrets do not create available delivery',async()=>{
  const f=fixture({provider:createCustomerTrackingCapi({env:{}})});f.repository.targetList=[{provider:'meta',destinationId:'123456'}];await server(f,async request=>{await establish(request,{metaAds:true});assert.equal(f.repository.jobs.size,0);assert.equal((await f.controller.status({id:STORE})).destinations[0].configured,false);assert.equal((await f.controller.status({id:STORE})).nativeVerified,false);});
});
test('bounded worker never sends after original publication or provider destination changes',async()=>{
  const f=fixture();f.repository.targetList=[{provider:'meta',destinationId:'123456'}];await server(f,async request=>{await establish(request,{metaAds:true});f.setLive(false);await f.controller.dispatchOutbox();assert.equal(f.sends.length,0);assert.equal([...f.repository.jobs.values()][0].last_issue,'publication_unavailable');});
  await assert.rejects(()=>f.controller.dispatchOutbox({limit:11}),/batch size/);
});
test('Meta retries are bounded and Google unknown/non-2xx outcomes are never automatically replayed',async()=>{
  for(const providerName of['meta','google']){
    const provider={configured:true,canSend:async()=>true,send:async()=>({state:'retry',issue:'provider_retry'})};const f=fixture({provider});f.repository.targetList=[{provider:providerName,destinationId:providerName==='meta'?'123456':'G-TRACKING'}];
    await server(f,async request=>{await establish(request,{metaAds:true,googleAnalytics:true});const job=[...f.repository.jobs.values()][0];job.attempts=4;await f.controller.dispatchOutbox();assert.equal(job.state,providerName==='meta'?'exhausted':'unknown');assert.equal(job.attempts,5);});
  }
});
test('merchant routes require protected owned context and recheck existing access including admin exception',async()=>{
  const f=fixture();await server(f,async request=>{
    assert.equal((await request('',{method:'GET',privateRoute:true})).status,401);
    const status=await request('',{method:'GET',privateRoute:true,headers:{'X-Test-Merchant':'yes'}});assert.equal(status.status,200);assert.equal(status.data.firstParty.available,true);assert.equal(status.data.nativeVerified,false);
    assert.equal((await request('/statistics?period=365d',{method:'GET',privateRoute:true,headers:{'X-Test-Merchant':'yes'}})).status,400);
  });
});
test('provider/database exceptions are sanitized and never returned as secrets or addresses',async()=>{
  const f=fixture({models:{storeRow:async()=>{throw new Error('secret-token email@example.test SQL password');}}});await server(f,async request=>{const r=await request('',{method:'GET',privateRoute:true,headers:{'X-Test-Merchant':'yes'}});assert.equal(r.status,503);assert.doesNotMatch(JSON.stringify(r.data),/secret-token|email@|password|SQL/);});
});

const CAPI_ENV={MULCH_TRACKING_CAPI_ENABLED:'yes',MULCH_TRACKING_CAPI_APPROVED:'yes',MULCH_TRACKING_META_STORE_ID:STORE,MULCH_TRACKING_META_PIXEL_ID:'123456',MULCH_TRACKING_META_ACCESS_TOKEN:'isolated-test-token',MULCH_TRACKING_META_GRAPH_VERSION:'v25.0',MULCH_TRACKING_GOOGLE_STORE_ID:STORE,MULCH_TRACKING_GOOGLE_MEASUREMENT_ID:'G-TRACKING',MULCH_TRACKING_GOOGLE_API_SECRET:'isolated-test-secret'};
const PROVIDER_SESSION = randomUUID();
const providerSession=()=>({id:PROVIDER_SESSION,store_id:STORE,origin:ORIGIN,analytics:true,meta_ads:true,google_analytics:true,ad_user_data:false,ad_personalization:false,user_agent:'Tracking test agent',consent_at:new Date(Date.now()-1000).toISOString()});
const providerEvent=()=>({id:randomUUID(),store_id:STORE,session_id:PROVIDER_SESSION,source:'verified-fee-ledger',currency:'USD',kind:'payment',payment_id:'pay_trackingtest',gross_minor:'123456',occurred_at:new Date().toISOString(),items:[{variantId:'gid://shopify/ProductVariant/123',quantity:2}]});
test('Meta schema uses required website fields, hashed opaque ID and stable deduplication ID; no contact PII',()=>{
  const event=providerEvent(),payload=trackingProviderPayload('meta',event,providerSession());assert.equal(payload.data[0].event_id,event.id);assert.equal(payload.data[0].action_source,'website');assert.equal(payload.data[0].event_name,'Purchase');assert.equal(payload.data[0].custom_data.value,1234.56);assert.match(payload.data[0].user_data.external_id[0],/^[a-f0-9]{64}$/);assert.doesNotMatch(JSON.stringify(payload),/email|address|client_ip|token/);
});
test('Google schema uses explicit ad consent, transaction deduplication and verified items without guessed net revenue',()=>{
  const payload=trackingProviderPayload('google',providerEvent(),providerSession());assert.deepEqual(payload.consent,{ad_user_data:'DENIED',ad_personalization:'DENIED'});assert.equal(payload.events[0].name,'purchase');assert.equal(payload.events[0].params.transaction_id,'pay_trackingtest');assert.equal(payload.events[0].params.value,undefined);assert.equal(payload.events[0].params.items[0].item_id,'gid://shopify/ProductVariant/123');
});
test('CAPI approval and exact secret store/ID binding are required; no credentials are exposed by status',async()=>{
  const denied=createCustomerTrackingCapi({env:{...CAPI_ENV,MULCH_TRACKING_CAPI_APPROVED:'no'}});assert.equal(await denied.canSend({provider:'meta',storeId:STORE,destinationId:'123456'}),false);
  const adapter=createCustomerTrackingCapi({env:CAPI_ENV});assert.equal(await adapter.canSend({provider:'meta',storeId:randomUUID(),destinationId:'123456'}),false);assert.equal(await adapter.canSend({provider:'meta',storeId:STORE,destinationId:'999999'}),false);assert.equal(await adapter.canSend({provider:'meta',storeId:STORE,destinationId:'123456'}),true);
});
test('mock Meta transport enforces official endpoint, bearer secret only server-side, receipt and retry semantics',async()=>{
  let call;const adapter=createCustomerTrackingCapi({env:CAPI_ENV,fetchImpl:async(url,options)=>{call={url,options};return new Response(JSON.stringify({events_received:1}),{status:200});}});
  const result=await adapter.send({provider:'meta',storeId:STORE,destinationId:'123456'},providerEvent(),providerSession());assert.equal(result.state,'received');assert.equal(call.url,'https://graph.facebook.com/v25.0/123456/events');assert.equal(call.options.redirect,'error');assert.ok(call.options.signal);assert.equal(call.options.headers.Authorization,'Bearer isolated-test-token');
  const retry=createCustomerTrackingCapi({env:CAPI_ENV,fetchImpl:async()=>new Response('',{status:429})});assert.equal((await retry.send({provider:'meta',storeId:STORE,destinationId:'123456'},providerEvent(),providerSession())).state,'retry');
});
test('mock Google receipt remains transport-only, non-2xx is terminal, timeout is unknown',async()=>{
  for(const [response,state]of[[()=>new Response(null,{status:204}),'received'],[()=>new Response('',{status:500}),'rejected'],[()=>{throw new Error('isolated-timeout-secret');},'unknown']]){
    const adapter=createCustomerTrackingCapi({env:CAPI_ENV,fetchImpl:async(url,options)=>{assert.match(url,/^https:\/\/www\.google-analytics\.com\/mp\/collect\?/);assert.equal(options.redirect,'error');return response();}});
    const result=await adapter.send({provider:'google',storeId:STORE,destinationId:'G-TRACKING'},providerEvent(),providerSession());assert.equal(result.state,state);assert.doesNotMatch(JSON.stringify(result),/isolated-timeout-secret|api_secret/);
  }
});
test('CAPI refuses missing external consent and stale events without any transport calls',async()=>{
  let calls=0;const adapter=createCustomerTrackingCapi({env:CAPI_ENV,fetchImpl:async()=>{calls++;return new Response(null,{status:204});}});
  assert.equal((await adapter.send({provider:'google',storeId:STORE,destinationId:'G-TRACKING'},providerEvent(),{...providerSession(),google_analytics:false})).state,'rejected');
  assert.equal((await adapter.send({provider:'google',storeId:STORE,destinationId:'G-TRACKING'},{...providerEvent(),occurred_at:new Date(Date.now()-73*3600000).toISOString()},providerSession())).issue,'expired');assert.equal(calls,0);
});
test('PostgreSQL repository checks optional schema before reads and uses only original ledger joins, not Shopify imports',async()=>{
  const statements=[];const pool={query:async(sql,params)=>{statements.push({sql,params});return{rows:[]};}};const repo=new CustomerTrackingRepository(pool);assert.equal(await repo.schemaReady(),false);await repo.verifiedPayment(CHECKOUT);
  const statement=statements.at(-1);assert.match(statement.sql,/a\.store_id=c\.store_id::text/);assert.match(statement.sql,/a\.request_hash=c\.command_hash/);assert.match(statement.sql,/a\.actual_fee_minor=a\.fee_minor/);assert.match(statement.sql,/a\.refunded_minor=0/);assert.doesNotMatch(statement.sql,/a\.account_id|mulch_shopify_orders|INSERT|UPDATE/);assert.equal(statement.params[0],CHECKOUT);
});
test('PostgreSQL transaction always rolls back/releases and sanitization is owned by HTTP handler',async()=>{
  const statements=[];let released=false;const client={query:async sql=>{statements.push(sql);return{rows:[]};},release:()=>{released=true;}};const repo=new CustomerTrackingRepository({connect:async()=>client});await assert.rejects(()=>repo.transaction(async()=>{throw new Error('isolated failure');}));assert.equal(statements[0],'BEGIN');assert.equal(statements.at(-1),'ROLLBACK');assert.equal(released,true);
});
test('migration is additive/idempotent with durable unique event/payment keys and no privilege or ledger mutation',async()=>{
  const sql=await readFile(new URL('../migrations/013_customer_tracking.sql',import.meta.url),'utf8');assert.match(sql,/CREATE TABLE IF NOT EXISTS mulch_tracking_sessions/);assert.match(sql,/UNIQUE\(store_id,event_key\)/);assert.match(sql,/mulch_tracking_payment_once/);assert.match(sql,/attempts BETWEEN 0 AND 5/);assert.doesNotMatch(sql,/^\s*(?:DROP|DELETE|GRANT|TRUNCATE)\b|UPDATE mulch_fee_/im);
});
function scriptHarness(origin=ORIGIN) {
  const calls=[];const window={location:{origin},crypto:webcrypto,fetch:async(url,options)=>{calls.push({url,options});return new Response(JSON.stringify(url.endsWith('/consent')?{sessionId:randomUUID()}:{recorded:true,revoked:true}),{status:200,headers:{'Content-Type':'application/json'}});}};
  Object.defineProperty(window,'localStorage',{get(){throw new Error('No storage allowed');}});const document={};Object.defineProperty(document,'cookie',{get(){throw new Error('No cookies allowed');},set(){throw new Error('No cookies allowed');}});
  runInNewContext(renderCustomerTrackingScript({storeId:STORE,appOrigin:APP,publishedOrigin:ORIGIN}),{window,document,btoa:value=>Buffer.from(value,'binary').toString('base64'),AbortController,Uint8Array});return{window,calls};
}
test('rendered script does not collect, create IDs or touch cookies/storage before explicit consent',async()=>{
  const {window,calls}=scriptHarness();assert.ok(window.MulchTracking);assert.equal(calls.length,0);const result=await window.MulchTracking.trackCart(randomUUID());assert.equal(result.recorded,false);assert.equal(calls.length,0);assert.equal(scriptHarness('https://foreign.test').window.MulchTracking,undefined);
});
test('rendered script honors purpose choices, sends only opaque event IDs with capability headers, and supports revocation',async()=>{
  const {window,calls}=scriptHarness();await window.MulchTracking.setConsent({...choice(),requestId:undefined}).catch(()=>{});assert.equal(calls.length,0);
  const {requestId,...consent}=choice({googleAnalytics:true});await window.MulchTracking.setConsent(consent);assert.equal(calls.length,1);assert.equal(calls[0].options.credentials,'omit');assert.equal(calls[0].options.referrerPolicy,'no-referrer');assert.match(calls[0].options.headers['X-Mulch-Tracking-Token'],/^[A-Za-z0-9_-]{43}$/);
  await window.MulchTracking.trackCart(randomUUID());await window.MulchTracking.revoke();assert.equal(calls.at(-1).url.endsWith('/revoke'),true);const size=calls.length;assert.equal((await window.MulchTracking.trackCart(randomUUID())).recorded,false);assert.equal(calls.length,size);
});
test('script endpoint is exact-origin restricted and query/secret injection is rejected',async()=>{
  const f=fixture();await server(f,async request=>{const r=await request('script.js',{method:'GET'});assert.equal(r.status,200);assert.equal(r.headers.get('content-type'),'application/javascript; charset=utf-8');assert.equal(r.headers.get('access-control-allow-origin'),ORIGIN);assert.doesNotMatch(r.data,/MULCH_TRACKING_RATE_KEY|ACCESS_TOKEN|API_SECRET/);
    assert.equal((await request('script.js?token=secret',{method:'GET'})).status,400);assert.equal((await request('script.js',{method:'GET',origin:'https://foreign.test'})).status,403);
  });
});

test('collection availability is never earned by schema/configuration alone without a current published store', async () => {
  const f = fixture();
  f.setLive(false);
  const status = await f.controller.status({ id: STORE });
  assert.equal(status.firstParty.schemaReady, true);
  assert.equal(status.firstParty.available, false);
  assert.equal(status.nativeVerified, false);
});

test('gap release: GA4 worker revalidates immutable receipt and sends exact net prices once after genuine buyer consent', async () => {
  const calls = [];
  const provider = createCustomerTrackingCapi({ env: CAPI_ENV, fetchImpl: async (url, options) => {
    calls.push({ url, payload: JSON.parse(options.body) }); return new Response(null, { status: 204 });
  } });
  const f = fixture({ provider }); f.repository.targetList = [{ provider: 'google', destinationId: 'G-TRACKING' }];
  await server(f, async request => {
    const s = await establish(request, { googleAnalytics: true }); await bind(request, s.access);
    f.repository.payments.set(CHECKOUT, paymentProof({ summary: { currency: 'usd', goodsMinor: '120000', shippingMinor: '0', priceMinor: '120000',
      grossMinor: '123456', taxMinor: '3456', taxMode: 'exclusive', addedBuyerFeeMinor: '0',
      items: [{ variantId: 'gid://shopify/ProductVariant/123', quantity: 2, unitPriceMinor: '60000' }] } }));
    assert.equal((await f.controller.recordPaymentCompletion({ checkoutId: CHECKOUT })).recorded, true);
    await f.controller.dispatchOutbox(); await f.controller.dispatchOutbox();
    const purchases = calls.filter(call => call.payload.events[0].name === 'purchase'); assert.equal(purchases.length, 1);
    assert.equal(purchases[0].payload.events[0].params.value, 1200); assert.equal(purchases[0].payload.events[0].params.tax, 34.56);
    assert.equal(purchases[0].payload.events[0].params.items[0].price, 600);
    assert.equal((await f.controller.recordPaymentCompletion({ checkoutId: CHECKOUT })).duplicate, true);
    assert.equal((await f.controller.status({ id: STORE })).nativeVerified, false);
  });
});
test('gap release: a changed or refunded immutable payment receipt prevents pending conversion sends', async () => {
  const f = fixture(); f.repository.targetList = [{ provider: 'meta', destinationId: '123456' }];
  await server(f, async request => {
    const s = await establish(request, { metaAds: true }); await bind(request, s.access);
    f.repository.payments.set(CHECKOUT, paymentProof()); await f.controller.recordPaymentCompletion({ checkoutId: CHECKOUT });
    f.repository.payments.set(CHECKOUT, paymentProof({ refunded_minor: '1' })); await f.controller.dispatchOutbox();
    assert.equal(f.sends.filter(call => call.event.kind === 'payment').length, 0);
    const job = [...f.repository.jobs.values()].find(row => f.repository.events.get(row.event_id).kind === 'payment');
    assert.equal(job.state, 'rejected'); assert.equal(job.last_issue, 'provider_rejected');
  });
});
test('gap release: uncertain/throwing Meta outcomes are terminal and never become a retry, even with stable event IDs', async () => {
  for (const outcome of ['throw','unknown','retry']) {
    let calls = 0; const provider = { configured: true, canSend: async () => true, send: async () => {
      calls++; if (outcome === 'throw') throw new Error('private-provider-error'); return { state: outcome, issue: 'provider_unknown' };
    } };
    const f = fixture({ provider }); f.repository.targetList = [{ provider: 'meta', destinationId: '123456' }];
    await server(f, async request => { await establish(request, { metaAds: true }); await f.controller.dispatchOutbox(); await f.controller.dispatchOutbox();
      assert.equal(calls, 1); assert.equal([...f.repository.jobs.values()][0].state, 'unknown'); });
  }
});
test('gap release: explicit Meta retries preserve the original payload and exhaust at five synthetic responses', async () => {
  const payloads = []; const provider = createCustomerTrackingCapi({ env: CAPI_ENV, fetchImpl: async (_url, options) => {
    payloads.push(options.body); return new Response('', { status: 429 });
  } });
  const f = fixture({ provider }); f.repository.targetList = [{ provider: 'meta', destinationId: '123456' }];
  await server(f, async request => { await establish(request, { metaAds: true }); const job = [...f.repository.jobs.values()][0];
    for (let i = 0; i < 6; i++) { job.next = 0; await f.controller.dispatchOutbox({ limit: 1 }); }
    assert.equal(payloads.length, 5); assert.equal(new Set(payloads).size, 1); assert.equal(job.state, 'exhausted'); assert.equal(job.attempts, 5);
  });
});
test('gap release: blocked destinations remain visible with sanitized diagnostics when publication is unavailable', async () => {
  const f = fixture({ provider: createCustomerTrackingCapi({ env: {} }) }); f.repository.targetList = [{ provider: 'google', destinationId: 'G-TRACKING' }]; f.setLive(false);
  const status = await f.controller.status({ id: STORE }); assert.equal(status.firstParty.available, false);
  assert.equal(status.destinations[0].issue, 'delivery_disabled'); assert.equal(status.destinations[0].nativeVerified, false);
  assert.equal(status.destinations[0].protocol, 'ga4-measurement-protocol'); assert.equal(status.deliveryPolicy.unknownOutcomeReplay, false);
});
