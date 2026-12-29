import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { USER, withServer, fakeEntitlements } from './api-fixtures.mjs';
import { send } from '../src/security.js';
import { isProductRuntimePublicPath, createProductRuntimes } from '../src/product-runtimes.js';
const features=[['subscriptions','customer-subscriptions'],['portal','customer-portal'],['upsells','customer-upsells'],['engagement','customer-engagement'],['tracking','customer-tracking'],['refunds','customer-refunds'],['domains','checkout-domain']];
function fixture(){const row={id:randomUUID(),owner_id:USER.id,shop_domain:'runtime-test.myshopify.com',plan:'premium',verification_expires_at:new Date(Date.now()+3600000),paid_until:new Date(Date.now()+3600000)};const calls=[];
 const runtimeAdapters=Object.fromEntries(features.map(([key,section])=>[key,{configured:false,async handle(req,res,url,ctx={}){if(url.pathname.split('/')[4]!==section)return false;calls.push(section);assert.equal(ctx.row?.id,row.id);assert.equal(ctx.session?.user.id,USER.id);send(res,200,{section,implemented:true,nativeVerified:false});return true;},startWorker(){return false;},async stopWorker(){},async recordOutcome(){},async recordPaymentCompletion(){},async guardHost(){return{custom:false};}}]));
 return{row,calls,runtimeAdapters,pool:{async query(sql,values){assert.match(sql,/^SELECT s\.\*/);return{rows:values[0]===row.owner_id&&values[2]===row.id?[row]:[]};},async connect(){assert.fail('No transaction is expected in parent routing');}}};}
for(const[,section]of features)test(`${section}: integrated route retains authentication, CSRF and exact paid-owned store gates`,async()=>{const f=fixture();await withServer(async request=>{const path=`/api/stores/${f.row.id}/${section}`;assert.equal((await request(path,{authenticated:false})).status,401);assert.equal((await request(path,{method:'POST',body:{},csrf:null})).status,403);assert.equal((await request(`/api/stores/${randomUUID()}/${section}`)).status,404);assert.deepEqual(f.calls,[]);const result=await request(path);assert.equal(result.status,200);assert.equal(result.data.nativeVerified,false);assert.deepEqual(f.calls,[section]);},f);const unpaid=fixture();await withServer(async request=>{assert.equal((await request(`/api/stores/${unpaid.row.id}/${section}`)).status,402);}, {...unpaid,entitlements:fakeEntitlements(false)});assert.deepEqual(unpaid.calls,[]);});
test('only exact customer namespaces dispatch before merchant session auth',()=>{for(const path of ['/api/customer-subscriptions/enrollments','/api/customer-presentation/checkouts/'+randomUUID(),'/api/engagement/links/'+randomUUID(),'/api/tracking/stores/'+randomUUID()+'/consent'])assert.equal(isProductRuntimePublicPath(path),true,path);for(const path of ['/api/auth/login','/api/stores','/api/admin/shopper-reviews','/api/recovery','/api/customer-subscriptions-extra/enrollments'])assert.equal(isProductRuntimePublicPath(path),false,path);});
test('unconfigured new controllers preserve health and fail closed instead of manufacturing customer authority',async()=>{await withServer(async request=>{assert.equal((await request('/healthz',{authenticated:false})).status,200);assert.equal((await request('/api/customer-subscriptions/enrollments',{method:'POST',body:{},authenticated:false})).status,503);assert.equal((await request(`/api/customer-presentation/checkouts/${randomUUID()}`,{authenticated:false})).status,404);});});
test('nonfinancial attribution failures cannot change the original completed payment or recorded order',async()=>{const f=fixture();let count=0;for(const key of ['engagement','tracking']){f.runtimeAdapters[key].recordOutcome=async()=>{count++;throw Error('Synthetic attribution error');};f.runtimeAdapters[key].recordPaymentCompletion=f.runtimeAdapters[key].recordOutcome;}const runtimes=createProductRuntimes({pool:f.pool,env:{},models:{},shopperCheckout:{},adapters:f.runtimeAdapters});const result={paymentStatus:'succeeded',orderState:'recorded'};const before=structuredClone(result);await runtimes.completed({checkoutId:randomUUID()},result);assert.deepEqual(result,before);assert.equal(count,2);await runtimes.completed({checkoutId:randomUUID()},{paymentStatus:'pending'});assert.equal(count,2);});

for(const saved of [[],[{status:'prepared',payment_id:null}],[{status:'quoting',payment_id:null}]])test(`new or prepared submission validates its immutable publication snapshot (${saved[0]?.status??'new'})`,async()=>{const f=fixture();let paid=false;const row={id:randomUUID(),store_id:f.row.id,request_id:randomUUID()};const pool={...f.pool,async query(sql,values){assert.match(sql,/FROM mulch_fee_attempts/);assert.deepEqual(values,[row.store_id,`mulch-checkout-${row.id}`]);return{rows:saved};}};f.runtimeAdapters.engagement.configured=true;const runtime=createProductRuntimes({pool,env:{PAYLOAD_ENCRYPTION_KEY:'7'.repeat(64)},models:{},shopperCheckout:{async authorize(){return row;},async pay(){paid=true;}},adapters:f.runtimeAdapters});await assert.rejects(runtime.checkout.pay(row.id,'fixture-capability',{confirmationToken:'ctok_Fixture'}));assert.equal(paid,false);});
for(const saved of [{status:'unknown',payment_id:null},{status:'submitting',payment_id:null},{status:'succeeded',payment_id:'pay_Fixture'},{status:'pending',payment_id:'pay_Fixture'}])test(`already submitted ${saved.status} attempt never requires a new publication lease`,async()=>{const f=fixture();const row={id:randomUUID(),store_id:f.row.id,request_id:randomUUID()};const result={id:row.id,status:saved.status};const pool={...f.pool,async query(){return{rows:[saved]};}};f.runtimeAdapters.engagement.configured=true;f.runtimeAdapters.engagement.resolveCheckout=async()=>assert.fail('Submitted attempt must retain its original reconciliation');const runtime=createProductRuntimes({pool,env:{},models:{},shopperCheckout:{async authorize(){return row;},async pay(){return result;}},adapters:f.runtimeAdapters});assert.equal(await runtime.checkout.pay(row.id,'fixture-capability',{confirmationToken:'ctok_Fixture'}),result);});

test('exact customer OAuth paths are public-dispatch only; unconfigured auth does not become merchant authentication',async()=>{
 const id=randomUUID(),offer=randomUUID();assert.equal(isProductRuntimePublicPath(`/api/customer-auth/checkouts/${id}/offers/${offer}/prepare`),true);assert.equal(isProductRuntimePublicPath('/api/customer-auth/callback'),true);assert.equal(isProductRuntimePublicPath('/api/customer-auth-extra/callback'),false);
 await withServer(async request=>{assert.equal((await request(`/api/customer-auth/checkouts/${id}/offers/${offer}/prepare`,{method:'POST',body:{},authenticated:false})).status,503);assert.equal((await request('/api/bootstrap',{authenticated:false})).status,401);});
});

function portalAuthRuntime(existing, standalone, override) {
 const f=fixture();
 return createProductRuntimes({pool:f.pool,env:{},models:{},shopperCheckout:{},adapters:{...f.runtimeAdapters,
   customerWhopAuth:existing,portalWhopAuth:standalone,...(override?{customerAuth:override}:{})}});
}
test('standalone genuine portal sign-in works without checkout identity and CSRF retains exact issuer/request provenance',async()=>{
 const storeId=randomUUID(),req={headers:{origin:'https://merchant.example.test'}},identity=Object.freeze({verified:true,storeId,customerId:'user_SyntheticBuyer',expiresAt:'2099-01-01T00:00:00.000Z'});
 const session={authenticated:true,csrfToken:'s'.repeat(43),expiresAt:identity.expiresAt};let csrfCalls=0;
 const runtime=portalAuthRuntime({async portalSession(){throw Error('No checkout session');},async verify(){throw Error('No checkout session');},async verifyCsrf(){assert.fail('Wrong identity issuer');}},
   {async portalSession(){return session;},async verify(request,scope){assert.equal(request,req);assert.deepEqual(scope,{storeId});return identity;},async verifyCsrf(request,value){csrfCalls++;assert.equal(request,req);assert.equal(value,identity);return true;}});
 assert.equal(await runtime.customerPortalAuth.portalSession(req,{storeId}),session);
 assert.equal(await runtime.customerPortalAuth.verify(req,{storeId}),identity);
 assert.equal(await runtime.customerPortalAuth.verifyCsrf(req,{...identity}),false);
 assert.equal(await runtime.customerPortalAuth.verifyCsrf({...req},identity),false);
 assert.equal(await runtime.customerPortalAuth.verifyCsrf(req,identity),true);assert.equal(csrfCalls,1);
});
test('existing enrollment identity is preserved and explicit customer auth adapters are not replaced',async()=>{
 const storeId=randomUUID(),req={},identity={verified:true,storeId,customerId:'user_ExistingBuyer'},session={authenticated:true,csrfToken:'s'.repeat(43),expiresAt:'2099-01-01T00:00:00.000Z'};
 const standalone={async verify(){throw Error('No portal session');},async portalSession(){return{authenticated:false};},async verifyCsrf(){assert.fail('Wrong issuer');}};
 const existing={async verify(){return identity;},async portalSession(){return session;},async verifyCsrf(){return true;}};
 const runtime=portalAuthRuntime(existing,standalone);
 assert.equal(await runtime.customerPortalAuth.portalSession(req,{storeId}),session);assert.equal(await runtime.customerPortalAuth.verify(req,{storeId}),identity);
 assert.equal(await runtime.customerPortalAuth.verifyCsrf(req,identity),true);
 const override={verify(){},verifyCsrf(){},portalSession(){}};assert.equal(portalAuthRuntime(existing,standalone,override).customerPortalAuth,override);
});
test('standalone portal session takes precedence over an older enrollment session and enrollment sessions can start card-replacement OAuth consent',async()=>{
 const storeId=randomUUID(),subscriptionId=randomUUID(),req={headers:{origin:'https://merchant.example.test'}},res={};
 const enrollmentId=Object.freeze({verified:true,storeId,customerId:'user_Buyer1',expiresAt:'2099-01-01T00:00:00.000Z'});
 const portalId=Object.freeze({verified:true,storeId,customerId:'user_Buyer1',expiresAt:'2099-01-01T00:00:00.000Z'});
 const enrollmentSession={authenticated:true,csrfToken:'e'.repeat(43),expiresAt:enrollmentId.expiresAt};
 const portalSession={authenticated:true,csrfToken:'p'.repeat(43),expiresAt:portalId.expiresAt};
 const runtimeBoth=portalAuthRuntime(
   {async portalSession(){return enrollmentSession;},async verify(){return enrollmentId;},async verifyCsrf(){assert.fail('Portal session should win');}},
   {async portalSession(){return portalSession;},async verify(){return portalId;},async verifyCsrf(_r,id){return id===portalId;}});
 assert.equal(await runtimeBoth.customerPortalAuth.portalSession(req,{storeId}),portalSession);
 const verified=await runtimeBoth.customerPortalAuth.verify(req,{storeId});
 assert.equal(verified,portalId);
 assert.equal(await runtimeBoth.customerPortalAuth.verifyCsrf(req,verified),true);
 const scope={storeId,subscriptionId,customerId:'user_Buyer1',accountId:'biz_Child1'};
 const calls=[];
 const runtimeBridge=portalAuthRuntime(
   {async verify(){return enrollmentId;},async verifyCsrf(_r,id){return id===enrollmentId;}},
   {async paymentMethodStatus(_r,_s,vb){calls.push(['status',Boolean(vb)]);return vb?{state:'buyer_oauth_consent_required',consentAvailable:true,replacementImplemented:true}:{state:'buyer_sign_in_required',consentAvailable:false,replacementImplemented:false};},
    async beginPaymentMethodConsent(_r,_res,_s,vb){calls.push(['consent',Boolean(vb?.csrfVerified)]);if(!vb){const e=Error('auth');e.code='customer_portal_auth_required';throw e;}return{authorizeUrl:'https://api.whop.com/oauth/authorize?test=1'};}});
 const status=await runtimeBridge.customerPortalAuth.paymentMethodStatus(req,scope);
 assert.equal(status.state,'buyer_oauth_consent_required');assert.equal(status.consentAvailable,true);assert.equal(status.replacementImplemented,true);
 const consent=await runtimeBridge.customerPortalAuth.beginPaymentMethodConsent(req,res,scope);
 assert.equal(consent.authorizeUrl,'https://api.whop.com/oauth/authorize?test=1');
 assert.deepEqual(calls,[['status',false],['status',true],['consent',false],['consent',true]]);
});
test('unauthenticated or wrong-store provider identities cannot become a customer portal identity',async()=>{
 const storeId=randomUUID(),runtime=portalAuthRuntime({async portalSession(){return{authenticated:false};},async verify(){return{verified:true,storeId:randomUUID(),customerId:'user_WrongStore'};}},
   {async portalSession(){return{authenticated:false};},async verify(){return{verified:false,storeId,customerId:'user_PublicIdentifier'};}});
 assert.deepEqual(await runtime.customerPortalAuth.portalSession({}, {storeId}),{authenticated:false});
 await assert.rejects(()=>runtime.customerPortalAuth.verify({}, {storeId}),error=>error.code==='portal_unauthorized');
});
test('standalone start and its callback dispatch before checkout auth, without claiming ordinary checkout callbacks',async()=>{
 const storeId=randomUUID(),calls=[],response=()=>({writeHead(){},end(){},setHeader(){}});
 const runtime=portalAuthRuntime({async handle(req,res,url){if(url.pathname!=='/api/customer-auth/callback')return false;calls.push('checkout-callback');send(res,200,{handled:true});return true;}},
   {async handleStart(req,res,url){if(url.pathname!==`/api/customer-portal/stores/${storeId}/sign-in-start`)return false;calls.push('portal-start');send(res,200,{handled:true});return true;},
    async maybeHandleCallback(req,res,url){if(url.pathname!=='/api/customer-auth/callback'||req.headers.cookie!=='synthetic-own-flow')return false;calls.push('portal-callback');send(res,200,{handled:true});return true;}});
 assert.equal(isProductRuntimePublicPath(`/api/customer-portal/stores/${storeId}/sign-in-start`),true);
 assert.equal(isProductRuntimePublicPath(`/api/customer-portal/stores/${storeId}/sign-in-start-extra`),false);
 assert.equal(await runtime.handle({headers:{}},response(),new URL(`https://merchant.example.test/api/customer-portal/stores/${storeId}/sign-in-start`)),true);
 assert.equal(await runtime.handle({headers:{cookie:'synthetic-own-flow'}},response(),new URL('https://merchant.example.test/api/customer-auth/callback')),true);
 assert.equal(await runtime.handle({headers:{}},response(),new URL('https://merchant.example.test/api/customer-auth/callback')),true);
 assert.deepEqual(calls,['portal-start','portal-callback','checkout-callback']);
});


test('card replacement setup delegates preserve the exact combined buyer scope and argument contract',async()=>{
 const req={headers:{}},res={},scope={storeId:randomUUID(),subscriptionId:randomUUID(),input:{confirmationToken:'ctok_Synthetic'}};
 const seen=[];const standalone=Object.fromEntries(['paymentMethodStatus','createPaymentMethodSetup','completePaymentMethodSetup'].map(method=>[method,async(...args)=>{assert.deepEqual(args,[req,scope]);seen.push(method);return scope;} ]));
 standalone.beginPaymentMethodConsent=async(...args)=>{assert.deepEqual(args,[req,res,scope]);seen.push('consent');return scope;};
 const runtime=portalAuthRuntime({},standalone);
 for(const method of ['paymentMethodStatus','createPaymentMethodSetup','completePaymentMethodSetup'])assert.equal(await runtime.customerPortalAuth[method](req,scope),scope);
 assert.equal(await runtime.customerPortalAuth.beginPaymentMethodConsent(req,res,scope),scope);assert.equal(seen.length,4);
});

test('customerUpsellAuth bridges portalWhopAuth and customerWhopAuth for retention authenticate and portalSession',async()=>{
 const storeId=randomUUID(),accountId='biz_SyntheticChild',req={headers:{}};
 const expected={provider:'whop',subject:'user_PortalBuyer',accountId,expiresAt:'2027-01-01T00:00:00.000Z'};
 const runtime=portalAuthRuntime({async authenticate(){throw Error('no checkout session');},async portalSession(){return{authenticated:false};}},
   {async authenticate(r,scope){assert.equal(r,req);assert.deepEqual(scope,{storeId,accountId});return expected;},
    async portalSession(){return{authenticated:true,csrfToken:'c'.repeat(43),expiresAt:'2027-01-01T00:00:00.000Z'};}});
 assert.deepEqual(await runtime.customerUpsellAuth.authenticate(req,{storeId,accountId}),expected);
 assert.equal((await runtime.customerUpsellAuth.portalSession(req,{storeId})).authenticated,true);
 const denied=portalAuthRuntime({async authenticate(){throw Error('denied');}},{async authenticate(){throw Error('denied');}});
 await assert.rejects(()=>denied.customerUpsellAuth.authenticate(req,{storeId,accountId}),error=>error.code==='customer_auth_required');
});

test('automatic Shopify monetary posting scans at most five original recorded orders, rotates fairly, isolates failures and revisits old orders',async()=>{
 const f=fixture(),rows=Array.from({length:7},()=>({attempt_id:randomUUID(),store_id:f.row.id,payment_id:'pay_Synthetic',account_id:'biz_SyntheticChild'})).sort((a,b)=>a.attempt_id.localeCompare(b.attempt_id));
 const scanned=[],posted=[];f.runtimeAdapters.refunds={...f.runtimeAdapters.refunds,configured:true,async postingSchemaReady(){return true;},async postEvent(job){posted.push(job);if(job.attemptId===rows[0].attempt_id)throw Error('Synthetic native read failure');}};
 const pool={...f.pool,async query(sql,params){assert.match(sql,/o\.state='recorded'/);assert.match(sql,/a\.status='succeeded'/);assert.match(sql,/LIMIT 5/);scanned.push(params[0]);return{rows:rows.filter(row=>row.attempt_id>params[0]).slice(0,5)};}};
 const runtime=createProductRuntimes({pool,env:{},models:{},shopperCheckout:{},adapters:f.runtimeAdapters});
 const counts=[];for(let i=0;i<4;i++)counts.push(await runtime.dispatchRefunds());assert.deepEqual(counts,[4,2,0,4]);
 assert.equal(posted.length,12);assert.equal(scanned[0],scanned[3]);assert.deepEqual(posted[0],{attemptId:rows[0].attempt_id,storeId:f.row.id,paymentId:'pay_Synthetic',accountId:'biz_SyntheticChild'});
 f.runtimeAdapters.refunds.configured=false;assert.equal(await runtime.dispatchRefunds(),0);assert.equal(scanned.length,4);
});
