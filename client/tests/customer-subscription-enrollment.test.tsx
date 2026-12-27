import React from 'react';
(globalThis as typeof globalThis & {React: typeof React}).React=React;
import test from 'node:test';
import assert from 'node:assert/strict';
import {renderToStaticMarkup} from 'react-dom/server';
import {CustomerSubscriptionEnrollment} from '../src/pages/CustomerSubscriptionEnrollment';
import {createEnrollmentApi,enrollmentCapability,enrollmentRequestId,mountSubscriptionSetup,parseEnrollmentRoute} from '../src/lib/customer-subscription-enrollment';
const checkoutId='f6fffe8a-c003-43da-a14b-970bcae57664',offerId='00000000-0000-4000-8000-000000000101',setupId='93b48ba8-0066-4b37-88c9-42ad9c311b94';
const route={checkoutId,offerId},token='isolated-test-capability-token',csrf='isolated-test-customer-csrf',termsHash='3'.repeat(64);
function storage(){const values=new Map<string,string>();return{getItem:(k:string)=>values.get(k)??null,setItem:(k:string,v:string)=>{values.set(k,v);},values};}
test('customer enrollment dispatch requires exact checkout and offer UUIDs',()=>{assert.deepEqual(parseEnrollmentRoute(`/customer-subscriptions/checkouts/${checkoutId}/offers/${offerId}`),route);for(const p of ['/customer-subscriptions/checkouts/x/offers/y',`/customer-subscriptions/checkouts/${checkoutId}/offers/${offerId}/extra`, '/dashboard/customer-subscriptions'])assert.equal(parseEnrollmentRoute(p),null);});
test('OAuth return recovers only the original exact-route buyer capability; provider query data cannot replace it',()=>{const s=storage();assert.equal(enrollmentCapability(route,'#token='+token,s),token);assert.equal(enrollmentCapability(route,'',s),token);assert.throws(()=>enrollmentCapability({...route,offerId:setupId},'',s));assert.throws(()=>enrollmentCapability(route,'#token=x&status=succeeded',s));});
test('setup and enrollment use distinct stable request UUIDs, not replacement retries',()=>{const s=storage();assert.equal(enrollmentRequestId(route,'setup',s,()=>setupId),setupId);assert.equal(enrollmentRequestId(route,'setup',s,()=>offerId),setupId);assert.equal(enrollmentRequestId(route,'enroll',s,()=>offerId),offerId);});
test('cookie sessions and independent customer CSRF reach subscription mutations without merchant auth or query tokens',async()=>{const calls:{path:string;request:RequestInit}[]=[];const fetcher=(async(path:RequestInfo|URL,request:RequestInit)=>{calls.push({path:String(path),request});return new Response(JSON.stringify(String(path).endsWith('/prepare')?{signedIn:true,csrf}:{id:setupId,state:'enrolled'}),{headers:{'content-type':'application/json'}});}) as typeof fetch;const api=createEnrollmentApi(route,token,fetcher),signal=new AbortController().signal;await api.prepare(signal);await api.enroll(setupId,termsHash,'sint_Fixture',signal);assert.equal(calls[1].path,'/api/customer-subscriptions/enrollments');assert.equal(calls[1].request.credentials,'same-origin');const headers=calls[1].request.headers as Record<string,string>;assert.equal(headers['X-Mulch-Customer-CSRF'],csrf);assert.equal(headers['X-Mulch-Checkout-Token'],token);assert.equal(JSON.parse(String(calls[1].request.body)).allowOffSession,true);assert.ok(!calls[1].path.includes(token));});
test('setup requires explicit future-use consent and strips raw provider records from responses',async()=>{let count=0;const fetcher=(async()=>{count++;return new Response(JSON.stringify({setupId,status:'succeeded',termsHash,nativeSetupIntentId:'sint_Fixture',payment_method_id:'payt_Secret',user:{id:'user_Private'},access_token:'provider-secret'}),{headers:{'content-type':'application/json'}});}) as typeof fetch;const api=createEnrollmentApi(route,token,fetcher),signal=new AbortController().signal;await assert.rejects(api.save({requestId:setupId,termsHash,confirmationToken:'ctok_Fixture',accepted:false,allowOffSession:true},signal));assert.equal(count,0);const result=await api.save({requestId:setupId,termsHash,confirmationToken:'ctok_Fixture',accepted:true,allowOffSession:true},signal);assert.deepEqual(result,{setupId,status:'succeeded',termsHash,nativeSetupIntentId:'sint_Fixture'});});
test('an unknown setup cannot promote a returned native ID or client secret into success',async()=>{const fetcher=(async()=>new Response(JSON.stringify({setupId,status:'unknown',termsHash,nativeSetupIntentId:'sint_Fixture'}),{headers:{'content-type':'application/json'}})) as typeof fetch;const result=await createEnrollmentApi(route,token,fetcher).setup(setupId,new AbortController().signal);assert.equal(result.nativeSetupIntentId,undefined);});
test('hosted setup mode has no charge amount and can never submit a shopper payment',async()=>{let options:unknown;let confirmationCount=0,destroyCount=0;const events:Record<string,()=>void>={};const loader=(async()=>()=>({payments:{create:(input:unknown)=>{options=input;return{create:(kind:string,settings:{onReady:()=>void})=>{events[kind]=settings.onReady;return{mount(){}};},destroy(){destroyCount++;},async createConfirmationToken(){confirmationCount++;return{type:'card',confirmationToken:'ctok_Fixture'};}};}}})) as never;let ready=false;const c=new AbortController();const element=await mountSubscriptionSetup('biz_Fixture','https://merchant.example.test/customer-subscriptions', {email:{} as HTMLElement,payment:{} as HTMLElement,branding:{} as HTMLElement},{onReady(){ready=true;},onComplete(){},onError(){}},c.signal,loader);assert.equal((options as {mode:string}).mode,'setup');assert.ok(!('amount' in (options as object)));assert.equal(confirmationCount,0);events.email();events.email();events.email();assert.equal(ready,false);events.payment();assert.equal(ready,false);events.branding();assert.equal(ready,true);c.abort();element.destroy();assert.equal(destroyCount,1);await assert.rejects(element.createConfirmationToken({}));});
test('initial page shows verification, never a fictitious live subscription or customer refund action',()=>{const html=renderToStaticMarkup(<CustomerSubscriptionEnrollment/>);assert.match(html,/Checking the current subscription/);assert.doesNotMatch(html,/Subscription status: active|Refund yourself|Payment verified/);});


test('enrollment terms expose only a validated store UUID for same-origin portal navigation', async () => {
  const signal = new AbortController().signal;
  const terms = { storeId: setupId, title: 'Fixture subscription', cadence: 'monthly', grossMinor: '10800', taxMinor: '800', shippingMinor: '0' };
  const fetcher = (async () => new Response(JSON.stringify({ terms, termsHash }), { headers: { 'content-type': 'application/json' } })) as typeof fetch;
  const value = await createEnrollmentApi(route, token, fetcher).terms(signal);
  assert.equal(value.storeId, setupId);
  for (const storeId of ['https://provider.invalid/private', 'user_Public', '', '../other']) {
    const invalid = (async () => new Response(JSON.stringify({ terms: { ...terms, storeId }, termsHash }), { headers: { 'content-type': 'application/json' } })) as typeof fetch;
    await assert.rejects(createEnrollmentApi(route, token, invalid).terms(signal));
  }
});

test('zero-discount scope rejection exposes the existing explicit no-charge offer conversion, not setup or payment', async () => {
  const { JSDOM } = await import('jsdom');
  const dom = new JSDOM('<div id="enrollment-root"></div>', { url: `https://enrollment.example.test/customer-subscriptions/checkouts/${checkoutId}/offers/${offerId}#token=${'a'.repeat(43)}` });
  const win = dom.window, names = ['window', 'document', 'navigator', 'HTMLElement', 'IS_REACT_ACT_ENVIRONMENT', 'fetch'] as const;
  const previous = new Map<string, PropertyDescriptor | undefined>(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const calls: { path: string; method: string; body?: string }[] = [];
  const fetcher: typeof fetch = async (url, init) => {
    const path = String(url); calls.push({ path, method: String(init?.method), body: init?.body === undefined ? undefined : String(init.body) });
    const prepared = path.endsWith('/prepare');
    return new Response(JSON.stringify(prepared ? { signedIn: true, csrf } : { error: 'customer_subscription_offer_checkout_required' }),
      { status: prepared ? 200 : 409, headers: { 'content-type': 'application/json' } });
  };
  for (const [name, value] of Object.entries({ window: win, document: win.document, navigator: win.navigator,
    HTMLElement: win.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true, fetch: fetcher })) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import('react-dom/client'), root = createRoot(win.document.getElementById('enrollment-root')!);
  try {
    await React.act(async () => { root.render(<CustomerSubscriptionEnrollment/>); });
    await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
    const html = win.document.body.innerHTML;
    assert.match(html, /subscription-bound checkout/); assert.match(html, /even without a discount/);
    assert.doesNotMatch(html, /Save card — no charge|Confirm .* USD first payment|Enroll with these terms/);
    const button = [...win.document.querySelectorAll('button')].find(v => v.textContent === 'Prepare published offer checkout — no charge');
    assert.ok(button); assert.equal(button.disabled, false);
    await React.act(async () => { button.click(); });
    const conversion = calls.find(v => v.method === 'POST' && v.path === `/api/customer-subscriptions/checkouts/${checkoutId}/offers/${offerId}`);
    assert.ok(conversion); assert.deepEqual(Object.keys(JSON.parse(conversion.body!)).sort(), ['confirmed', 'requestId']);
    assert.equal(JSON.parse(conversion.body!).confirmed, true);
    assert.ok(calls.every(v => !/\/setup$|\/enrollments$|\/start$|\/pay$/.test(v.path)));
  } finally {
    await React.act(async () => { root.unmount(); }); dom.window.close();
    for (const name of names) { const descriptor = previous.get(name); if (descriptor) Object.defineProperty(globalThis, name, descriptor); else Reflect.deleteProperty(globalThis, name); }
  }
});
