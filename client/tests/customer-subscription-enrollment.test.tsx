import React from 'react';
(globalThis as typeof globalThis & {React: typeof React}).React=React;
import test from 'node:test';
import assert from 'node:assert/strict';
import {renderToStaticMarkup} from 'react-dom/server';
import {CustomerSubscriptionEnrollment} from '../src/pages/CustomerSubscriptionEnrollment';
import {CustomerSubscriptionOfferEntry} from '../src/pages/CustomerSubscriptionOfferEntry';
import {createEnrollmentApi,createStoreOfferApi,enrollmentCapability,enrollmentRequestId,mountSubscriptionSetup,parseEnrollmentRoute,parseStoreOfferRoute} from '../src/lib/customer-subscription-enrollment';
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


test('logout gets fresh cookie-bound CSRF without borrowing identity or making a financial request',async()=>{
  const calls:{path:string;request:RequestInit}[]=[],currentCsrf='isolated-current-logout-csrf';
  const fetcher=(async(path:RequestInfo|URL,request:RequestInit)=>{calls.push({path:String(path),request});return new Response(JSON.stringify(request.method==='GET'?{logoutAvailable:true,csrf:currentCsrf,user:{id:'user_Private'},access_token:'private'}:{signedIn:false}),{headers:{'content-type':'application/json'}});}) as typeof fetch;
  const api=createEnrollmentApi(route,token,fetcher),signal=new AbortController().signal;
  assert.deepEqual(await api.logoutSession(signal),{logoutAvailable:true});await api.signOut(signal);
  assert.deepEqual(calls.map(v=>[v.path,v.request.method]),[['/api/customer-auth/logout','GET'],['/api/customer-auth/logout','GET'],['/api/customer-auth/logout','POST']]);
  assert.equal((calls[2].request.headers as Record<string,string>)['X-Mulch-Customer-CSRF'],currentCsrf);assert.equal(calls[2].request.body,'{}');
  for(const call of calls){assert.equal(call.request.credentials,'same-origin');assert.equal(call.request.cache,'no-store');assert.equal(call.request.redirect,'error');assert.equal(call.request.referrerPolicy,'no-referrer');}
});
test('missing logout cookie has no mutation, and malformed logout state cannot fabricate CSRF',async()=>{
  for(const value of [{logoutAvailable:false},{logoutAvailable:true,csrf:''},{logoutAvailable:true,csrf:'invalid\ncsrf'},{signedIn:true,csrf}]){
    let count=0;const fetcher=(async()=>{count++;return new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}});}) as typeof fetch;
    const api=createEnrollmentApi(route,token,fetcher),signal=new AbortController().signal;
    await assert.rejects(api.signOut(signal));assert.equal(count,1);
  }
});
test('logout does not claim completion from a denied or malformed POST',async()=>{
  for(const failed of [true,false]){const fetcher=(async(_path:RequestInfo|URL,request:RequestInit)=>new Response(JSON.stringify(request.method==='GET'?{logoutAvailable:true,csrf}:{signedIn:true}),{status:request.method==='POST'&&failed?403:200,headers:{'content-type':'application/json'}})) as typeof fetch;
    await assert.rejects(createEnrollmentApi(route,token,fetcher).signOut(new AbortController().signal));}
});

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

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
type CardResult = { type: 'card'; confirmationToken: string };
let sdkCreate: (options: Record<string, unknown>) => unknown;
let sdkAction:(input:{clientSecret:string})=>Promise<void>;
// loadWhop caches its constructor; each fixture supplies a fresh, entirely local SDK handle.
const localSdk = () => ({ payments: { create: (options: Record<string, unknown>) => sdkCreate(options),handleNextAction:(input:{clientSecret:string})=>sdkAction(input) } });
const syntheticCardResult: CardResult = { type: 'card', confirmationToken: 'ctok_DeferredFixture' };
const subscriptionId = '00000000-0000-4000-8000-000000000102';
const originalBilling = { email: 'buyer@example.test', name: 'Fixture Buyer',
  address: { country: 'US', state: 'CA', postal_code: '94105', city: 'Fixture City', line1: 'TEST ADDRESS' } };
async function mountEnrollment(mode: 'setup' | 'payment', alreadyAttempted = false, boundary?:'terms'|'prepare', logoutFails=false, logoutWait?:ReturnType<typeof deferred<Record<string,unknown>>>, fullFlow:false|'success'|'lost'=false,recovery:false|'expired'|'pending'|'lost-start'=false) {
  const { JSDOM, VirtualConsole } = await import('jsdom');
  const path = `/customer-subscriptions/checkouts/${checkoutId}/offers/${offerId}`;
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: `https://enrollment.example.test${path}#token=${token}`, pretendToBeVisual: true, virtualConsole:new VirtualConsole() });
  const win = dom.window, descriptors = new Map<string, PropertyDescriptor | undefined>();
  const tokenResult = deferred<CardResult>(), submissionResult = deferred<Record<string, unknown>>();
  const calls: { path: string; request: RequestInit }[] = [], nodes: Record<string, HTMLElement> = {};
  let mounts = 0, tokenCalls = 0, submissions = 0, destroys = 0, closed = false;
  let enrolled=false, firstPaid=false, enrollmentSubmissions=0, firstPaymentSubmissions=0;
  let originalPending=recovery==='pending',actionCalls=0,reloads=0;const actionResult=deferred<void>();
  let logoutAvailable=true;
  const marker = `mulch-customer-enrollment:${checkoutId}:${offerId}:${mode === 'setup' ? 'setup' : 'payment'}-started`;
  if (mode === 'payment') win.sessionStorage.setItem(`mulch-customer-enrollment:${checkoutId}:${offerId}:subscription`, subscriptionId);
  if (alreadyAttempted) win.sessionStorage.setItem(marker, 'yes');
  const auth = `/api/customer-auth/checkouts/${checkoutId}/offers/${offerId}`;
  const mutationPath = mode === 'setup' ? auth + '/setup' : `/api/customer-subscriptions/${subscriptionId}/start`;
  const savedSetup = { setupId, status: 'succeeded', termsHash, nativeSetupIntentId: 'sint_Fixture' };
  const fetcher: typeof fetch = async (url, init = {}) => {
    const current = String(url); calls.push({ path: current, request: init });
    let value: unknown;
    if(current==='/api/customer-auth/logout'){
      value=init.method==='GET'?(logoutAvailable?{logoutAvailable:true,csrf:'isolated-current-logout-csrf'}:{logoutAvailable:false}):{signedIn:false};
      if(init.method==='POST'&&logoutFails)return new Response(JSON.stringify({error:'csrf_invalid'}),{status:403,headers:{'content-type':'application/json'}});
      if(init.method==='POST'&&logoutWait)value=await logoutWait.promise;
    }
    else if(boundary==='prepare'&&current===auth+'/prepare'||(boundary==='terms'||recovery==='expired')&&current===`/api/customer-subscriptions/checkouts/${checkoutId}/offers/${offerId}`)return new Response(JSON.stringify({error:'customer_auth_required'}),{status:401,headers:{'content-type':'application/json'}});
    else if(fullFlow&&current==='/api/customer-subscriptions/enrollments') {
      assert.equal(init.method,'POST');enrollmentSubmissions++;enrolled=true;
      const body=JSON.parse(String(init.body));assert.equal(body.setupIntentId,'sint_Fixture');assert.equal(body.checkoutId,checkoutId);assert.equal(body.offerId,offerId);assert.equal(body.termsHash,termsHash);
      assert.equal(body.accepted,true);assert.equal(body.allowOffSession,true);
      assert.equal((init.headers as Record<string,string>)['X-Mulch-Customer-CSRF'],csrf);
      assert.equal(body.requestId,win.sessionStorage.getItem(`mulch-customer-enrollment:${checkoutId}:${offerId}:enroll`));
      if(fullFlow==='lost')throw new Error('Synthetic response lost after enrollment commit');
      value={id:subscriptionId,state:'enrolled'};
    }
    else if(fullFlow&&current.startsWith(`/api/customer-subscriptions/checkouts/${checkoutId}/offers/${offerId}/enrollments/`)) {
      assert.equal(init.method,'GET');assert.equal(current.split('/').at(-1),win.sessionStorage.getItem(`mulch-customer-enrollment:${checkoutId}:${offerId}:enroll`));
      value={enrollment:enrolled?{id:subscriptionId,state:firstPaid?'active':'enrolled'}:null};
    }
    else if(fullFlow&&current===`/api/customer-subscriptions/${subscriptionId}/start`) {
      assert.equal(init.method,'POST');assert.equal(enrolled,true);firstPaymentSubmissions++;firstPaid=true;
      assert.deepEqual(JSON.parse(String(init.body)),{confirmed:true,termsHash});value={id:subscriptionId,state:'active'};
    }
    else if (current === mutationPath) { submissions++;if(recovery==='lost-start')originalPending=true;value = await submissionResult.promise;if(mode==='payment'&&(value as Record<string,unknown>).state==='active')firstPaid=true; }
    else if (current === auth + '/prepare' || current === auth + '/session') value = { signedIn: true, csrf };
    else if (current === `/api/customer-subscriptions/checkouts/${checkoutId}/offers/${offerId}`) value = {
      terms: { storeId: setupId, title: 'Fixture subscription', cadence: 'monthly', grossMinor: '10800', taxMinor: '800', shippingMinor: '0', trialDays: 0 }, termsHash };
    else if (current === `/api/customer-auth/setups/${setupId}`) value = savedSetup;
    else if (current === `/api/customer-subscriptions/${subscriptionId}`) value = { id: subscriptionId,storeId:setupId, state: firstPaid?'active':'enrolled' };
    else if (current === `/api/shopper/checkouts/${checkoutId}`) value = { status:firstPaid?'succeeded':originalPending?'pending':'prepared',...(originalPending&&!firstPaid?{clientSecret:'pay_Fixture_secret_OriginalAction'}:{}), checkout: {
      id: checkoutId, storeName: 'Fixture Store', currency: 'usd', paymentAccountId: 'biz_Fixture',
      grossMinor: 10800, taxMinor: 800, subtotalMinor: 10000, shippingMinor: 0, discountMinor: 0,
      expiresAt: new Date(recovery==='expired'?0:Date.now() + 600000).toISOString(),
      items: [{ variantId: 'gid://shopify/ProductVariant/12', quantity: 1, title: 'Fixture item', unitPriceMinor: 10000, lineTotalMinor: 10000 }] } };
    else assert.fail('No unscoped or external request is allowed');
    return new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
  };
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'Event', 'MouseEvent', 'IS_REACT_ACT_ENVIRONMENT', 'fetch']) {
    descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    const value = key === 'window' ? win : key === 'document' ? win.document : key === 'navigator' ? win.navigator
      : key === 'IS_REACT_ACT_ENVIRONMENT' ? true : key === 'fetch' ? fetcher : (win as any)[key];
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  (win as any).WhopElements = localSdk;
  sdkAction=async input=>{actionCalls++;assert.deepEqual(input,{clientSecret:'pay_Fixture_secret_OriginalAction'});await actionResult.promise;firstPaid=true;originalPending=false;};
  sdkCreate = options => {
    mounts++;assert.equal(mode,'setup','Initial saved-card confirmation must not mount a second card form'); assert.equal(options.accountId, 'biz_Fixture'); assert.equal(options.mode,'setup');
    assert.deepEqual(options.paymentMethodConfiguration, { enabled: ['card'], disabled: ['shop_pay'], include_platform_defaults: false });
    assert.equal(options.returnUrl, win.location.origin + path);
    assert.equal('amount' in options, false);
    return {
      create(kind: string, callbacks: { onReady: () => void; onChange?: (event: { complete: boolean }) => void }) {
        return { mount(node: HTMLElement) { nodes[kind] = node; callbacks.onReady(); callbacks.onChange?.({ complete: true }); } };
      },
      createConfirmationToken(input: unknown) {
        assert.equal(destroys,0,'The current mounted SDK must be alive when token creation starts');
        assert.deepEqual(input,{}); tokenCalls++;
        return tokenResult.promise;
      },
      destroy() { destroys++; }
    };
  };
  const { createRoot } = await import('react-dom/client'), root = createRoot(win.document.getElementById('root')!);
  async function settle() { await React.act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); }
  async function click(node: Element) { await React.act(async () => { node.dispatchEvent(new win.MouseEvent('click', { bubbles: true })); }); await settle(); }
  function button(text: string) { const found = [...win.document.querySelectorAll('button')].find(node => node.textContent === text); assert.ok(found); return found; }
  await React.act(async () => root.render(<CustomerSubscriptionEnrollment/>)); await settle();
  async function start() {
    if (mode === 'setup') {
      const consent = win.document.querySelectorAll('input[type="checkbox"]');
      assert.equal(consent.length, 2); assert.equal(mounts, 0, 'Neither terms nor future-use consent may be inferred');
      await click(consent[0]); assert.equal(mounts, 0, 'Both genuine consents are required'); await click(consent[1]);
    } else {
      assert.equal(win.document.querySelectorAll('input').length,0,'The saved-card first payment must not ask for billing or card details again');
    }
    const submit = button(mode === 'setup' ? 'Save card — no charge' : 'Confirm $108.00 USD first payment');
    assert.equal(submit.disabled, false);
    await React.act(async () => {
      // Both clicks run before React commits state; only the synchronous attempt ref can block the second.
      submit.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
      submit.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
    }); await settle();
    assert.equal(win.sessionStorage.getItem(marker), 'yes');
  }
  async function unmount() { if (!closed) { closed = true; await React.act(async () => root.unmount()); } }
  async function replaceRoute() {
    win.history.pushState(null, '', '/customer-portal/' + setupId);
    await React.act(async () => root.render(<p>Fixture destination</p>)); await settle();
  }
  async function reload(){await React.act(async()=>root.render(<CustomerSubscriptionEnrollment key={++reloads}/>));await settle();}
  async function close() {
    await unmount(); dom.window.close();
    for (const [key, descriptor] of descriptors) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  }
  return { win, calls, nodes, tokenResult, submissionResult, savedSetup, mutationPath, button, click, start, settle, unmount, replaceRoute, close,
    expireLogoutCookie:()=>{logoutAvailable=false;},
    reload,actionResult,actions:()=>actionCalls,
    flowCounts:()=>({enrollmentSubmissions,firstPaymentSubmissions}),
    counts: () => ({ mounts, tokenCalls, submissions, destroys }) };
}
for(const boundary of ['terms','prepare'] as const){
  test(`explicit logout remains available after ${boundary} rejection, preserves attempts, and does not prepare a replacement cart`,async()=>{
    const f=await mountEnrollment('payment',true,boundary);
    try{
      assert.match(f.win.document.body.textContent!,/Signing out does not cancel a subscription/);
      assert.doesNotMatch(f.win.document.body.textContent!,/Save card — no charge|Confirm .* USD first payment/);
      const before=new Map(Array.from({length:f.win.sessionStorage.length},(_,i)=>{const key=f.win.sessionStorage.key(i)!;return[key,f.win.sessionStorage.getItem(key)] as const;}));
      const button=f.button('Sign out');assert.equal(button.disabled,false);
      await React.act(async()=>{button.click();button.click();});await f.settle();
      const posts=f.calls.filter(v=>v.request.method==='POST'&&v.path==='/api/customer-auth/logout');assert.equal(posts.length,1);
      assert.equal((posts[0].request.headers as Record<string,string>)['X-Mulch-Customer-CSRF'],'isolated-current-logout-csrf');
      for(const[key,value]of before)assert.equal(f.win.sessionStorage.getItem(key),value);
      assert.deepEqual(f.counts(),{mounts:0,tokenCalls:0,submissions:0,destroys:0});
      assert.ok(f.calls.every(v=>v.request.method==='GET'||v.path.endsWith('/prepare')||v.path==='/api/customer-auth/logout'));
      assert.ok(![...f.win.document.querySelectorAll('button')].some(v=>v.textContent==='Sign out'));
    }finally{await f.close();}
  });
}
test('a failed explicit logout stays visible and never claims signed-out success or creates a payment',async()=>{
  const f=await mountEnrollment('setup',true,'terms',true);
  try{await f.click(f.button('Sign out'));assert.match(f.win.document.body.textContent!,/Sign-out could not be completed/);assert.equal(f.button('Sign out').disabled,false);assert.deepEqual(f.counts(),{mounts:0,tokenCalls:0,submissions:0,destroys:0});}
  finally{await f.close();}
});
test('a session disappearing before explicit logout cannot masquerade as confirmed POST completion',async()=>{
  const f=await mountEnrollment('setup',true,'terms');
  try{f.expireLogoutCookie();await f.click(f.button('Sign out'));assert.match(f.win.document.body.textContent!,/Sign-out could not be completed/);assert.equal(f.button('Sign out').disabled,false);
    assert.equal(f.calls.filter(v=>v.path==='/api/customer-auth/logout'&&v.request.method==='POST').length,0);
    assert.equal(f.win.sessionStorage.getItem(`mulch-customer-enrollment:${checkoutId}:${offerId}:setup-started`),'yes');
  }finally{await f.close();}
});
test('route replacement ignores a late logout rejection without touching another route or financial state',async()=>{
  const pending=deferred<Record<string,unknown>>(),f=await mountEnrollment('setup',true,'terms',false,pending);
  try{await f.click(f.button('Sign out'));assert.equal(f.button('Sign out').disabled,true);await f.replaceRoute();
    await React.act(async()=>pending.reject(new Error('Synthetic late logout failure')));await f.settle();
    assert.equal(f.win.document.body.textContent,'Fixture destination');assert.deepEqual(f.counts(),{mounts:0,tokenCalls:0,submissions:0,destroys:0});
  }finally{await f.close();}
});
for (const mode of ['setup'] as const) {
  test(`deferred ${mode} token survives same-batch double click with exactly one scoped API submission`, async () => {
    const f = await mountEnrollment(mode);
    try {
      await f.start();
      assert.deepEqual(f.counts(), { mounts: 1, tokenCalls: 1, submissions: 0, destroys: 0 });
      for (const node of Object.values(f.nodes)) assert.equal(node.isConnected, true);
      assert.equal(f.button('Check this enrollment’s status').disabled, true);
      assert.equal(f.button('Sign out').disabled, true);
      await React.act(async () => f.tokenResult.resolve(syntheticCardResult)); await f.settle();
      assert.deepEqual(f.counts(), { mounts: 1, tokenCalls: 1, submissions: 1, destroys: 0 });
      for (const node of Object.values(f.nodes)) assert.equal(node.isConnected, true);
      const submission = f.calls.find(v => v.path === f.mutationPath)!;
      assert.equal(submission.request.method, 'POST'); assert.equal(submission.request.credentials, 'same-origin');
      const headers = submission.request.headers as Record<string, string>;
      assert.equal(headers['X-Mulch-Customer-CSRF'], csrf); assert.equal(headers['X-Mulch-Checkout-Token'], token);
      const body = JSON.parse(String(submission.request.body));
      if (mode === 'setup') {
        assert.deepEqual(Object.keys(body).sort(), ['accepted', 'allowOffSession', 'confirmationToken', 'requestId', 'termsHash']);
        assert.equal(body.accepted, true); assert.equal(body.allowOffSession, true); assert.equal(body.termsHash, termsHash);
      } else assert.deepEqual(Object.keys(body), ['confirmationToken']);
      assert.equal(body.confirmationToken, syntheticCardResult.confirmationToken);
      await React.act(async () => f.submissionResult.resolve(mode === 'setup' ? f.savedSetup : { id: subscriptionId, state: 'enrolled' })); await f.settle();
      assert.deepEqual(f.counts(), { mounts: 1, tokenCalls: 1, submissions: 1, destroys: 1 });
      for (const node of Object.values(f.nodes)) assert.equal(node.isConnected, false);
      await f.click(f.button('Check this enrollment’s status')); await f.click(f.button('Check this enrollment’s status'));
      assert.deepEqual(f.counts(), { mounts: 1, tokenCalls: 1, submissions: 1, destroys: 1 });
      assert.ok(f.calls.every(v => !/\/pay$|\/enrollments$|\/customer-auth\/.*\/start$/.test(v.path)));
    } finally { await f.close(); }
  });
  test(`failed deferred ${mode} token preserves the safe error and permits only read-only recovery`, async () => {
    const f = await mountEnrollment(mode);
    try {
      await f.start(); assert.equal(f.counts().destroys, 0);
      await React.act(async () => f.tokenResult.reject(new Error('Synthetic private provider failure'))); await f.settle();
      assert.deepEqual(f.counts(), { mounts: 1, tokenCalls: 1, submissions: 0, destroys: 1 });
      assert.match(f.win.document.body.textContent!, /No replacement payment will be submitted/);
      assert.doesNotMatch(f.win.document.body.textContent!, /Synthetic private provider failure/);
      await f.click(f.button('Check this enrollment’s status')); await f.click(f.button('Check this enrollment’s status'));
      assert.match(f.win.document.body.textContent!, /No replacement payment will be submitted/);
      assert.deepEqual(f.counts(), { mounts: 1, tokenCalls: 1, submissions: 0, destroys: 1 });
      for (const node of Object.values(f.nodes)) assert.equal(node.isConnected, false);
      assert.ok(f.calls.every(v => v.request.method === 'GET' || v.path.endsWith('/prepare')));
    } finally { await f.close(); }
  });
  test(`route replacement cleans up a pending ${mode} SDK and ignores its late token`, async () => {
    const f = await mountEnrollment(mode);
    try {
      await f.start(); assert.equal(f.counts().destroys, 0); await f.replaceRoute();
      assert.equal(f.counts().destroys, 1);
      await React.act(async () => f.tokenResult.resolve(syntheticCardResult)); await f.settle();
      assert.deepEqual(f.counts(), { mounts: 1, tokenCalls: 1, submissions: 0, destroys: 1 });
      assert.equal(f.win.document.body.textContent, 'Fixture destination');
    } finally { await f.close(); }
  });
  test(`unmount cleans up a pending ${mode} SDK and ignores its late rejection`, async () => {
    const f = await mountEnrollment(mode);
    try {
      await f.start(); assert.equal(f.counts().destroys, 0); await f.unmount();
      assert.equal(f.counts().destroys, 1);
      await React.act(async () => f.tokenResult.reject(new Error('Synthetic late provider failure'))); await f.settle();
      assert.deepEqual(f.counts(), { mounts: 1, tokenCalls: 1, submissions: 0, destroys: 1 });
      assert.equal(f.win.document.getElementById('root')!.textContent, '');
    } finally { await f.close(); }
  });
  test(`persisted ${mode} attempt cannot remount or resubmit after reload`, async () => {
    const f = await mountEnrollment(mode, true);
    try {
      assert.deepEqual(f.counts(), { mounts: 0, tokenCalls: 0, submissions: 0, destroys: 0 });
      assert.doesNotMatch(f.win.document.body.textContent!, /Save card — no charge|Confirm .* USD first payment/);
      await f.click(f.button('Check this enrollment’s status'));
      assert.deepEqual(f.counts(), { mounts: 0, tokenCalls: 0, submissions: 0, destroys: 0 });
    } finally { await f.close(); }
  });
}

test('one mounted page transitions through consent, saved setup, native-ID enrollment and one separately confirmed first payment',async()=>{
  const f=await mountEnrollment('setup',false,undefined,false,undefined,'success');
  try{
    await f.start();await React.act(async()=>f.tokenResult.resolve(syntheticCardResult));await f.settle();
    await React.act(async()=>f.submissionResult.resolve(f.savedSetup));await f.settle();
    assert.match(f.win.document.body.textContent!,/Saved-card setup: succeeded/);
    assert.deepEqual(f.flowCounts(),{enrollmentSubmissions:0,firstPaymentSubmissions:0});
    await f.click(f.button('Enroll with these terms'));
    assert.match(f.win.document.body.textContent!,/Subscription status: enrolled/);
    assert.match(f.win.document.body.textContent!,/Confirm the first payment/);
    assert.deepEqual(f.counts(),{mounts:1,tokenCalls:1,submissions:1,destroys:1});
    assert.equal(f.win.document.querySelectorAll('input').length,0,'No second card or billing entry is required');
    const pay=f.button('Confirm $108.00 USD first payment');assert.equal(pay.disabled,false);
    await React.act(async()=>{pay.click();pay.click();});await f.settle();
    assert.match(f.win.document.body.textContent!,/Subscription status: active/);
    assert.deepEqual(f.flowCounts(),{enrollmentSubmissions:1,firstPaymentSubmissions:1});
    assert.deepEqual(f.counts(),{mounts:1,tokenCalls:1,submissions:1,destroys:1});
    await f.click(f.button('Check this enrollment’s status'));
    assert.deepEqual(f.flowCounts(),{enrollmentSubmissions:1,firstPaymentSubmissions:1});
  }finally{await f.close();}
});
test('a lost enrollment response is recovered by the advertised status check without another enrollment or payment submission',async()=>{
  const f=await mountEnrollment('setup',false,undefined,false,undefined,'lost');
  try{
    await f.start();await React.act(async()=>f.tokenResult.resolve(syntheticCardResult));await f.settle();
    await React.act(async()=>f.submissionResult.resolve(f.savedSetup));await f.settle();
    await f.click(f.button('Enroll with these terms'));
    assert.match(f.win.document.body.textContent!,/No replacement payment will be submitted/);
    assert.equal(f.win.sessionStorage.getItem(`mulch-customer-enrollment:${checkoutId}:${offerId}:subscription`),null);
    await f.click(f.button('Check this enrollment’s status'));
    assert.match(f.win.document.body.textContent!,/Subscription status: enrolled/);
    assert.deepEqual(f.flowCounts(),{enrollmentSubmissions:1,firstPaymentSubmissions:0});
    assert.ok(f.calls.some(v=>v.request.method==='GET'&&v.path.includes('/enrollments/')));
    assert.equal(f.win.sessionStorage.getItem(`mulch-customer-enrollment:${checkoutId}:${offerId}:subscription`),subscriptionId);
  }finally{await f.close();}
});

test('explicit saved-card confirmation sends one accepted-terms POST without a new card SDK or token',async()=>{
  const f=await mountEnrollment('payment');try{
    assert.deepEqual(f.counts(),{mounts:0,tokenCalls:0,submissions:0,destroys:0});
    assert.match(f.win.document.body.textContent!,/same verified card saved above/);await f.start();
    assert.deepEqual(f.counts(),{mounts:0,tokenCalls:0,submissions:1,destroys:0});
    const call=f.calls.find(v=>v.path===f.mutationPath)!;assert.deepEqual(JSON.parse(String(call.request.body)),{confirmed:true,termsHash});
    assert.equal((call.request.headers as Record<string,string>)['X-Mulch-Customer-CSRF'],csrf);
    assert.equal(f.button('Check this enrollment’s status').disabled,true);
    await React.act(async()=>f.submissionResult.resolve({id:subscriptionId,state:'active'}));await f.settle();
    assert.match(f.win.document.body.textContent!,/Subscription status: active/);
    await f.click(f.button('Check this enrollment’s status'));await f.reload();
    assert.deepEqual(f.counts(),{mounts:0,tokenCalls:0,submissions:1,destroys:0});
  }finally{await f.close();}
});
test('lost saved-card start response stays one-attempt and status check resumes only the original authentication',async()=>{
  const f=await mountEnrollment('payment',false,undefined,false,undefined,false,'lost-start');try{
    await f.start();await React.act(async()=>f.submissionResult.reject(new Error('Synthetic response lost after original payment creation')));await f.settle();
    assert.match(f.win.document.body.textContent!,/No replacement payment will be submitted/);
    await f.click(f.button('Check this enrollment’s status'));assert.equal(f.actions(),1);
    assert.deepEqual(f.counts(),{mounts:0,tokenCalls:0,submissions:1,destroys:0});
    await React.act(async()=>f.actionResult.resolve());await f.settle();
    assert.match(f.win.document.body.textContent!,/Subscription status: active/);
    await f.click(f.button('Check this enrollment’s status'));assert.equal(f.actions(),1);
    assert.deepEqual(f.counts(),{mounts:0,tokenCalls:0,submissions:1,destroys:0});
    assert.ok(!f.calls.some(v=>/\/pay$/.test(v.path)));
  }finally{await f.close();}
});
test('reload with a recorded payment attempt handles its original action once without any payment POST',async()=>{
  const f=await mountEnrollment('payment',true,undefined,false,undefined,false,'pending');try{
    assert.equal(f.actions(),1);assert.deepEqual(f.counts(),{mounts:0,tokenCalls:0,submissions:0,destroys:0});
    await React.act(async()=>f.actionResult.resolve());await f.settle();
    assert.match(f.win.document.body.textContent!,/Subscription status: active/);
    await f.click(f.button('Check this enrollment’s status'));await f.click(f.button('Check this enrollment’s status'));
    assert.equal(f.actions(),1);assert.ok(f.calls.every(v=>v.request.method==='GET'||v.path.endsWith('/prepare')));
  }finally{await f.close();}
});
test('known subscription survives an expired cart and denied terms without another offer, card, enrollment or first payment',async()=>{
  const f=await mountEnrollment('payment',true,undefined,false,undefined,false,'expired');try{
    assert.match(f.win.document.body.textContent!,/Subscription status: enrolled/);
    assert.match(f.win.document.body.textContent!,/initial checkout window ended/);
    assert.doesNotMatch(f.win.document.body.textContent!,/Save card — no charge|Confirm \$108\.00 USD first payment|Prepare published offer checkout/);
    assert.equal(f.win.document.querySelector('a')?.getAttribute('href'),`/customer-portal/${setupId}`);
    const paths=f.calls.map(v=>v.path);assert.ok(paths.indexOf(`/api/customer-subscriptions/${subscriptionId}`)<paths.indexOf(`/api/customer-subscriptions/checkouts/${checkoutId}/offers/${offerId}`));
    await f.click(f.button('Check this enrollment’s status'));assert.deepEqual(f.counts(),{mounts:0,tokenCalls:0,submissions:0,destroys:0});
    assert.ok(f.calls.every(v=>v.request.method==='GET'||v.path.endsWith('/prepare')));
  }finally{await f.close();}
});
test('an authentication rejection cannot offer a replacement checkout and late saved-card start cannot touch another route',async()=>{
  const rejected=await mountEnrollment('setup',false,'prepare');try{
    assert.doesNotMatch(rejected.win.document.body.textContent!,/Prepare published offer checkout/);
    assert.equal(rejected.button('Sign in with Whop').disabled,true);assert.equal(rejected.button('Sign out').disabled,false);
  }finally{await rejected.close();}
  const f=await mountEnrollment('payment');try{
    await f.start();await f.replaceRoute();await React.act(async()=>f.submissionResult.reject(new Error('Synthetic late start response')));await f.settle();
    assert.equal(f.win.document.body.textContent,'Fixture destination');assert.deepEqual(f.counts(),{mounts:0,tokenCalls:0,submissions:1,destroys:0});
  }finally{await f.close();}
});
test('reload after a lost enrollment reply restores its exact receipt without repeating enrollment',async()=>{
  const f=await mountEnrollment('setup',false,undefined,false,undefined,'lost');try{
    await f.start();await React.act(async()=>f.tokenResult.resolve(syntheticCardResult));await f.settle();
    await React.act(async()=>f.submissionResult.resolve(f.savedSetup));await f.settle();
    await f.click(f.button('Enroll with these terms'));assert.equal(f.button('Enroll with these terms').disabled,true);
    await f.reload();assert.match(f.win.document.body.textContent!,/Subscription status: enrolled/);
    assert.deepEqual(f.flowCounts(),{enrollmentSubmissions:1,firstPaymentSubmissions:0});assert.equal(f.counts().mounts,1);assert.equal(f.counts().tokenCalls,1);
  }finally{await f.close();}
});

test('fresh signed-out checkout exposes a working exact-flow sign-in button without card, enrollment or replacement-checkout prompts',async()=>{
  const {JSDOM,VirtualConsole}=await import('jsdom');const path=`/customer-subscriptions/checkouts/${checkoutId}/offers/${offerId}`;
  const dom=new JSDOM('<div id="root"></div>',{url:`https://enrollment.example.test${path}#token=${token}`,virtualConsole:new VirtualConsole()}),win=dom.window;
  const names=['window','document','navigator','HTMLElement','IS_REACT_ACT_ENVIRONMENT','fetch'] as const,previous=new Map(names.map(n=>[n,Object.getOwnPropertyDescriptor(globalThis,n)]));
  const calls:{path:string;request:RequestInit}[]=[],auth=`/api/customer-auth/checkouts/${checkoutId}/offers/${offerId}`;
  const authorize=new URL('https://api.whop.com/oauth/authorize');for(const[k,v]of Object.entries({client_id:'app_Fixture',response_type:'code',redirect_uri:win.location.origin+'/api/customer-auth/callback',state:'synthetic-state',code_challenge:'synthetic-challenge',code_challenge_method:'S256',scope:'openid member:payment_methods:use'}))authorize.searchParams.set(k,v);
  const fetcher:typeof fetch=async(url,request={})=>{const current=String(url);calls.push({path:current,request});let value:unknown;
    if(current===auth+'/prepare')value={signedIn:false,csrf};
    else if(current===auth+'/start'){assert.deepEqual(JSON.parse(String(request.body)),{});assert.equal((request.headers as Record<string,string>)['X-Mulch-Customer-CSRF'],csrf);value={authorizeUrl:authorize.href};}
    else if(current===`/api/shopper/checkouts/${checkoutId}`)value={status:'prepared',checkout:{id:checkoutId,storeName:'Fixture Store',currency:'usd',paymentAccountId:'biz_Fixture',grossMinor:200,taxMinor:0,subtotalMinor:200,shippingMinor:0,discountMinor:0,expiresAt:new Date(Date.now()+600000).toISOString(),items:[{variantId:'gid://shopify/ProductVariant/12',quantity:1,title:'Fixture item',unitPriceMinor:200,lineTotalMinor:200}]}};
    else assert.fail('No unscoped, setup, enrollment or payment request is allowed before sign-in');return new Response(JSON.stringify(value),{headers:{'content-type':'application/json'}});
  };
  for(const[name,value]of Object.entries({window:win,document:win.document,navigator:win.navigator,HTMLElement:win.HTMLElement,IS_REACT_ACT_ENVIRONMENT:true,fetch:fetcher}))Object.defineProperty(globalThis,name,{configurable:true,writable:true,value});
  const {createRoot}=await import('react-dom/client'),root=createRoot(win.document.getElementById('root')!);
  try{
    await React.act(async()=>root.render(<CustomerSubscriptionEnrollment/>));await React.act(async()=>{await new Promise(r=>setTimeout(r,0));});
    const signIn=[...win.document.querySelectorAll('button')].find(v=>v.textContent==='Sign in with Whop')!;assert.ok(signIn);assert.equal(signIn.disabled,false);
    assert.equal(win.location.hash,'');assert.doesNotMatch(win.document.body.textContent!,/Prepare published offer checkout|Save card — no charge|Enroll with these terms|Confirm .*first payment/);
    await React.act(async()=>signIn.click());assert.equal(calls.filter(v=>v.path===auth+'/start').length,1);
    assert.ok(calls.every(v=>v.request.method==='GET'||v.path===auth+'/prepare'||v.path===auth+'/start'));
  }finally{await React.act(async()=>root.unmount());win.close();for(const name of names){const d=previous.get(name);if(d)Object.defineProperty(globalThis,name,d);else Reflect.deleteProperty(globalThis,name);}}
});
test('saved-card start rejects card tokens or malformed terms before fetching and sends no buyer or payment-method IDs',async()=>{
  const calls:{path:string;request:RequestInit}[]=[];const fetcher=(async(path:RequestInfo|URL,request:RequestInit)=>{calls.push({path:String(path),request});return new Response(JSON.stringify(String(path).endsWith('/prepare')?{signedIn:true,csrf}:{id:subscriptionId,state:'enrolled',payment_method_id:'private',member_id:'private',user:{id:'private'}}),{headers:{'content-type':'application/json'}});}) as typeof fetch;
  const api=createEnrollmentApi(route,token,fetcher),signal=new AbortController().signal;await api.prepare(signal);
  for(const bad of ['ctok_Fixture','',termsHash+'0','x'.repeat(64)])await assert.rejects(api.start(subscriptionId,bad,signal));assert.equal(calls.length,1);
  const result=await api.start(subscriptionId,termsHash,signal);assert.deepEqual(result,{id:subscriptionId,state:'enrolled'});
  assert.deepEqual(JSON.parse(String(calls[1].request.body)),{confirmed:true,termsHash});assert.equal(calls[1].path,`/api/customer-subscriptions/${subscriptionId}/start`);
});
test('read-only enrollment lookup accepts only a validated receipt or explicit absence, and strips provider objects',async()=>{
  const signal=new AbortController().signal;for(const enrollment of [null,{id:subscriptionId,storeId:setupId,state:'enrolled',payment_method_id:'private',access_token:'private'}]){
    const fetcher=(async(_path:RequestInfo|URL,request:RequestInit)=>{assert.equal(request.method,'GET');assert.equal(request.body,undefined);return new Response(JSON.stringify({enrollment}),{headers:{'content-type':'application/json'}});}) as typeof fetch;
    const value=await createEnrollmentApi(route,token,fetcher).enrollment(setupId,signal);assert.deepEqual(value,enrollment===null?null:{id:subscriptionId,storeId:setupId,state:'enrolled'});
  }
  for(const enrollment of [undefined,{},true,{id:subscriptionId,state:'enrolled',storeId:'../private'}]){
    const fetcher=(async()=>new Response(JSON.stringify({enrollment}),{headers:{'content-type':'application/json'}})) as typeof fetch;
    await assert.rejects(createEnrollmentApi(route,token,fetcher).enrollment(setupId,signal));
  }
});


test('setup diagnostics decode fixed reasons only and never expose native evidence',async()=>{
  const {setupFailureMessage}=await import('../src/lib/customer-subscription-enrollment');
  const signal=new AbortController().signal;
  const response=(failureReason:unknown,canCheckStatus:unknown=false)=>((async()=>new Response(JSON.stringify({setupId,status:'unknown',termsHash,failureReason,canCheckStatus,
    providerCode:'private',providerRequestId:'private',outcome:{raw:'secret'}}),{headers:{'content-type':'application/json'}})) as typeof fetch);
  const saved=await createEnrollmentApi(route,token,response('provider_refused')).setup(setupId,signal);
  assert.deepEqual(saved,{setupId,status:'unknown',termsHash,failureReason:'provider_refused',canCheckStatus:false});
  assert.match(setupFailureMessage(saved),/Whop refused/);assert.match(setupFailureMessage(saved),/Do not save again or make a payment/);
  assert.doesNotMatch(JSON.stringify(saved),/private|secret|providerCode|providerRequestId/);
  for(const reason of ['raw provider message', '__proto__',{},'ctok_Secret'])await assert.rejects(createEnrollmentApi(route,token,response(reason)).setup(setupId,signal));
  await assert.rejects(createEnrollmentApi(route,token,response('provider_refused','false')).setup(setupId,signal));
  assert.match(setupFailureMessage({setupId,termsHash,status:'unknown'}),/has not been verified/);
  assert.equal(setupFailureMessage({setupId,termsHash,status:'succeeded'}),'');
});

test('unverifiable saved setup stops status checks and cannot offer another save, enrollment or payment',async()=>{
  const f=await mountEnrollment('setup');
  try{
    await f.start();
    await React.act(async()=>{f.tokenResult.resolve(syntheticCardResult);});
    await React.act(async()=>{f.submissionResult.resolve({setupId,status:'unknown',termsHash,failureReason:'response_invalid',canCheckStatus:false});});
    assert.match(f.win.document.body.textContent||'',/incomplete or invalid saved-card response/);
    assert.match(f.win.document.body.textContent||'',/Do not save again or make a payment/);
    const status=[...f.win.document.querySelectorAll('button')].find(v=>v.textContent==='Check this enrollment’s status');
    assert.ok(status);assert.equal(status.disabled,true);
    assert.doesNotMatch(f.win.document.body.textContent||'',/Save card — no charge|Enroll with these terms|Confirm .* USD first payment/);
    const before=f.calls.length;await React.act(async()=>{status.click();});assert.equal(f.calls.length,before);
    assert.equal(f.calls.filter(v=>v.path.endsWith('/setup')&&v.request.method==='POST').length,1);
  }finally{await f.close();}
});

test('published storefront offer route and API validate strict payloads without performing any charge',async()=>{
  const storeId='b853bec8-7176-4562-badb-5afedb17b15f',variantId='gid://shopify/ProductVariant/68657535156478';
  assert.deepEqual(parseStoreOfferRoute(`/customer-subscriptions/stores/${storeId}/offers/${offerId}`),{storeId,offerId});
  for(const bad of ['/customer-subscriptions/stores/x/offers/y',`/customer-subscriptions/stores/${storeId}/offers/${offerId}/extra`,'/dashboard'])assert.equal(parseStoreOfferRoute(bad),null);
  const calls:{path:string;request:RequestInit}[]=[];
  const cap='Z'.repeat(43);
  const fetcher=(async(path:RequestInfo|URL,request:RequestInit)=>{
    calls.push({path:String(path),request});
    if(request.method==='GET')return new Response(JSON.stringify({
      available:true,storeId,storeName:'Test Store',offerId,offerVersion:1,title:'Weekly test',
      cadence:'weekly',billingPeriodDays:7,catalogUnitMinor:'200',unitGoodsMinor:'200',
      discountPercent:0,trialDays:0,taxMode:'exclusive',currency:'usd',
      allowedVariants:[variantId],supportedQuantity:{min:1,max:20},accountId:'biz_Private'
    }),{headers:{'content-type':'application/json'}});
    return new Response(JSON.stringify({
      id:checkoutId,offerId,token:cap,chargePerformed:false,
      enrollmentPath:`/customer-subscriptions/checkouts/${checkoutId}/offers/${offerId}`
    }),{status:201,headers:{'content-type':'application/json'}});
  }) as typeof fetch;
  const api=createStoreOfferApi({storeId,offerId},fetcher),signal=new AbortController().signal;
  const loaded=await api.read(signal);
  assert.equal(loaded.storeName,'Test Store');assert.equal(loaded.cadence,'weekly');assert.equal('accountId' in loaded,false);
  const target=await api.prepareCheckout({requestId:setupId,variantId,quantity:1,billing:originalBilling,shippingAddress:originalBilling.address},signal);
  assert.equal(target,`/customer-subscriptions/checkouts/${checkoutId}/offers/${offerId}#token=${cap}`);
  assert.equal(calls[1].path,`/api/customer-subscriptions/stores/${storeId}/offers/${offerId}/checkouts`);
  assert.equal(JSON.parse(String(calls[1].request.body)).confirmed,true);
  const html=renderToStaticMarkup(<CustomerSubscriptionOfferEntry/>);
  assert.match(html,/Checking the published subscription offer/);
  assert.doesNotMatch(html,/Save card|Confirm .* first payment|Shop Pay/);
});

test('hosted setup disables autoSelect, selects fresh card on ready, and refuses stored Whop cards',async()=>{
  let paymentOptions:Record<string,unknown>|undefined;
  const selected:string[]=[],completes:boolean[]=[],storedEvents:boolean[]=[];
  let tokenCalls=0;
  const events:Record<string,{onReady?:()=>void;onChange?:(v:unknown)=>void}>={};
  const loader=(async()=>()=>({payments:{create:()=>({
    create:(kind:string,settings:{autoSelect?:boolean;onReady?:()=>void;onChange?:(v:unknown)=>void})=>{
      events[kind]=settings;
      if(kind==='payment'){paymentOptions=settings as Record<string,unknown>;return{mount(){},async select(v:string){selected.push(v);}};}
      return{mount(){}};
    },
    destroy(){},
    async createConfirmationToken(){tokenCalls++;return{type:'card',confirmationToken:'ctok_FreshCard'};}
  })}})) as never;
  const c=new AbortController();
  const element=await mountSubscriptionSetup('biz_Fixture','https://merchant.example.test/customer-subscriptions',
    {email:{} as HTMLElement,payment:{} as HTMLElement,branding:{} as HTMLElement},
    {onReady(){},onComplete(v){completes.push(v);},onStoredMethod(v){storedEvents.push(v);},onError(){assert.fail('Unexpected error');}},
    c.signal,loader);
  assert.equal(paymentOptions?.autoSelect,false);
  events.payment.onReady?.();
  assert.deepEqual(selected,['card']);
  events.payment.onChange?.({complete:true,paymentMethod:{id:'payt_AlreadySaved',type:'card'}});
  assert.equal(completes.at(-1),false);
  assert.equal(storedEvents.at(-1),true);
  await assert.rejects(element.createConfirmationToken({}));
  assert.equal(tokenCalls,0);
  events.payment.onChange?.({complete:true,paymentMethod:{id:null,type:'cashapp'}});
  assert.equal(completes.at(-1),false);
  assert.equal(storedEvents.at(-1),false);
  events.payment.onChange?.({complete:true,paymentMethod:{id:null,type:'card'}});
  assert.equal(completes.at(-1),true);
  assert.equal(storedEvents.at(-1),false);
  assert.equal((await element.createConfirmationToken({})).confirmationToken,'ctok_FreshCard');
  assert.equal(tokenCalls,1);
  c.abort();
});
