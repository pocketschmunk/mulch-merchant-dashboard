import { loadWhop } from '@whop/elements';
import { cleanShopperAddress, cleanShopperBilling } from './shopper-checkout';
import type { ShopperAddress, ShopperBilling, ShopperCard, WhopLoader } from './shopper-checkout';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const VARIANT = /^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]{0,19}$/;
const TOKEN = /^[A-Za-z0-9_-]{16,512}$/;
export type EnrollmentRoute = { checkoutId: string; offerId: string };
export type StoreOfferRoute = { storeId: string; offerId: string };
export type PublishedStoreOffer = {
  available: true; storeId: string; storeName: string; offerId: string; offerVersion: number;
  title: string; cadence: 'weekly' | 'monthly' | 'quarterly'; billingPeriodDays: number;
  catalogUnitMinor: string; unitGoodsMinor: string; discountPercent: number; trialDays: number;
  taxMode: 'exclusive' | 'inclusive'; currency: 'usd'; allowedVariants: string[];
  deliveryLeadDays?: number; supportedQuantity: { min: number; max: number };
};
export type EnrollmentSession = { signedIn: boolean; csrf: string; setupId?: string };
export type EnrollmentDeliveryPolicy = { version: 1; kind: 'requested-dispatch'; anchor: 'renewal-due-at'; leadDays: number; promisedArrival: false };
export type EnrollmentTerms = { storeId: string; title: string; cadence: string; grossMinor: string; taxMinor: string; shippingMinor: string; termsHash: string; trialDays: number; discountPercent: number; quantity: number; deliveryPolicy?: EnrollmentDeliveryPolicy };
export type SetupState = { setupId: string; termsHash: string; status: string; nativeSetupIntentId?: string; clientSecret?: string; failureReason?: string; canCheckStatus?: boolean };
export type SubscriptionState = { id: string; storeId?: string; state: string; nextRenewalAt?: string | null; trialEndsAt?: string | null };
const invalid = () => new Error('Customer enrollment could not be verified. Contact the merchant; do not submit another payment.');
const setupFailures:Record<string,string>={
  provider_refused:'Whop refused the saved-card request. The save has not been verified.',
  provider_unavailable:'Whop could not confirm the saved-card setup.',
  response_invalid:'Whop returned an incomplete or invalid saved-card response.',
  identity_mismatch:'The saved-card response did not match the verified customer and store.',
  method_unverified:'The saved-card response did not verify the required card and member.',
  evidence_unavailable:'The original card save could not be verified, and its error details are unavailable.'
};
export function setupFailureMessage(value:SetupState):string{
  const message=value.failureReason&&Object.hasOwn(setupFailures,value.failureReason)?setupFailures[value.failureReason]
    :['unknown','review','rejected'].includes(value.status)?'The saved-card setup has not been verified.':'';
  return message?message+' Do not save again or make a payment. Contact the merchant.':'';
}
class OfferCheckoutRequired extends Error {}
export const enrollmentOfferCheckoutRequired = (error:unknown) => error instanceof OfferCheckoutRequired;
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const string = (v: unknown, max = 512): v is string => typeof v === 'string' && v.length > 0 && v.length <= max && !/[\p{Cc}\p{Cf}]/u.test(v);
export function parseEnrollmentRoute(path: string): EnrollmentRoute | null {
  const m = /^\/customer-subscriptions\/checkouts\/([^/]+)\/offers\/([^/]+)$/.exec(path);
  return m && UUID.test(m[1]) && UUID.test(m[2]) ? { checkoutId: m[1].toLowerCase(), offerId: m[2].toLowerCase() } : null;
}
export function parseStoreOfferRoute(path: string): StoreOfferRoute | null {
  const m = /^\/customer-subscriptions\/stores\/([^/]+)\/offers\/([^/]+)$/.exec(path);
  return m && UUID.test(m[1]) && UUID.test(m[2]) ? { storeId: m[1].toLowerCase(), offerId: m[2].toLowerCase() } : null;
}
export function createStoreOfferApi(route: StoreOfferRoute, fetcher: typeof fetch = fetch) {
  if (!UUID.test(route.storeId) || !UUID.test(route.offerId)) throw invalid();
  const base = `/api/customer-subscriptions/stores/${route.storeId}/offers/${route.offerId}`;
  async function request(path: string, method: 'GET'|'POST', signal: AbortSignal, body?: unknown) {
    const response = await fetcher(path, { method, credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', signal,
      headers: { Accept: 'application/json', ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.headers.get('content-type')?.includes('application/json')) throw invalid();
    if (!response.ok) throw invalid();
    const value: unknown = await response.json(); if (!record(value)) throw invalid(); return value;
  }
  return {
    async read(signal: AbortSignal): Promise<PublishedStoreOffer> {
      const v = await request(base, 'GET', signal);
      if (v.available !== true || !string(v.storeId, 36) || v.storeId.toLowerCase() !== route.storeId
        || !string(v.offerId, 36) || v.offerId.toLowerCase() !== route.offerId || !string(v.storeName, 200)
        || !string(v.title, 200) || !Number.isSafeInteger(v.offerVersion) || Number(v.offerVersion) < 1
        || !['weekly', 'monthly', 'quarterly'].includes(String(v.cadence))
        || !Number.isSafeInteger(v.billingPeriodDays) || ![7, 30, 90].includes(Number(v.billingPeriodDays))
        || !['catalogUnitMinor', 'unitGoodsMinor'].every(k => typeof v[k] === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(String(v[k])))
        || typeof v.discountPercent !== 'number' || !Number.isFinite(v.discountPercent) || v.discountPercent < 0 || v.discountPercent > 100
        || !Number.isSafeInteger(v.trialDays) || Number(v.trialDays) < 0 || Number(v.trialDays) > 90
        || !['exclusive', 'inclusive'].includes(String(v.taxMode)) || v.currency !== 'usd'
        || !Array.isArray(v.allowedVariants) || v.allowedVariants.length < 1 || v.allowedVariants.length > 100
        || v.allowedVariants.some(id => !string(id, 100) || !VARIANT.test(id))
        || !record(v.supportedQuantity) || v.supportedQuantity.min !== 1 || v.supportedQuantity.max !== 20) throw invalid();
      if (v.deliveryLeadDays !== undefined && (!Number.isSafeInteger(v.deliveryLeadDays) || Number(v.deliveryLeadDays) < 1 || Number(v.deliveryLeadDays) > 90)) throw invalid();
      return {
        available: true, storeId: route.storeId, storeName: v.storeName, offerId: route.offerId,
        offerVersion: Number(v.offerVersion), title: v.title, cadence: v.cadence as PublishedStoreOffer['cadence'],
        billingPeriodDays: Number(v.billingPeriodDays), catalogUnitMinor: String(v.catalogUnitMinor),
        unitGoodsMinor: String(v.unitGoodsMinor), discountPercent: v.discountPercent, trialDays: Number(v.trialDays),
        taxMode: v.taxMode as PublishedStoreOffer['taxMode'], currency: 'usd',
        allowedVariants: v.allowedVariants.map(String),
        ...(v.deliveryLeadDays === undefined ? {} : { deliveryLeadDays: Number(v.deliveryLeadDays) }),
        supportedQuantity: { min: 1, max: 20 }
      };
    },
    async prepareCheckout(input: { requestId: string; variantId: string; quantity: number; billing: ShopperBilling; shippingAddress: ShopperAddress }, signal: AbortSignal): Promise<string> {
      if (!UUID.test(input.requestId) || !VARIANT.test(input.variantId) || !Number.isSafeInteger(input.quantity) || input.quantity < 1 || input.quantity > 20) throw invalid();
      const body = {
        requestId: input.requestId.toLowerCase(), confirmed: true, variantId: input.variantId, quantity: input.quantity,
        billing: cleanShopperBilling(input.billing), shippingAddress: cleanShopperAddress(input.shippingAddress),
      };
      const v = await request(`${base}/checkouts`, 'POST', signal, body);
      if (!string(v.id, 36) || !UUID.test(v.id) || v.offerId !== route.offerId || !string(v.token, 43) || !/^[A-Za-z0-9_-]{43}$/.test(v.token)
        || v.chargePerformed !== false || v.enrollmentPath !== `/customer-subscriptions/checkouts/${v.id}/offers/${route.offerId}`) throw invalid();
      return `${v.enrollmentPath}#token=${v.token}`;
    }
  };
}
export function enrollmentCapability(route: EnrollmentRoute, fragment: string, storage: Pick<Storage,'getItem'|'setItem'>): string {
  const key = `mulch-customer-enrollment:${route.checkoutId}:${route.offerId}:capability`;
  const m = /^#token=([A-Za-z0-9_-]{16,512})$/.exec(fragment);
  if (fragment && !m) throw invalid();
  const token = m?.[1] || storage.getItem(key);
  if (!token || !TOKEN.test(token)) throw invalid();
  storage.setItem(key, token); return token;
}
export function enrollmentRequestId(route: EnrollmentRoute, purpose: 'setup'|'enroll'|'offer-checkout', storage: Pick<Storage,'getItem'|'setItem'>, create = () => crypto.randomUUID()): string {
  const key = `mulch-customer-enrollment:${route.checkoutId}:${route.offerId}:${purpose}`;
  const old = storage.getItem(key); if (old) { if (!UUID.test(old)) throw invalid(); return old; }
  const id = create(); if (!UUID.test(id)) throw invalid(); storage.setItem(key,id); return id;
}
export function safeCustomerAuthorizeUrl(value: unknown, appId?: string): string {
  if (!string(value,4096)) throw invalid();
  const u = new URL(value);
  if (u.origin !== 'https://api.whop.com' || u.pathname !== '/oauth/authorize' || u.username || u.password || u.hash || u.searchParams.get('response_type') !== 'code'
    || u.searchParams.get('code_challenge_method') !== 'S256' || !u.searchParams.get('state') || !u.searchParams.get('code_challenge')
    || !/^app_[A-Za-z0-9]+$/.test(u.searchParams.get('client_id') || '') || (appId && u.searchParams.get('client_id') !== appId)) throw invalid();
  const callback = new URL(u.searchParams.get('redirect_uri') || '');
  if (callback.origin !== window.location.origin || callback.pathname !== '/api/customer-auth/callback' || callback.search || callback.hash) throw invalid();
  return u.href;
}
export function createEnrollmentApi(route: EnrollmentRoute, token: string, fetcher: typeof fetch = fetch) {
  if (!UUID.test(route.checkoutId) || !UUID.test(route.offerId) || !TOKEN.test(token)) throw invalid();
  const auth = `/api/customer-auth/checkouts/${route.checkoutId}/offers/${route.offerId}`;
  let csrf = '';
  async function request(path: string, method: 'GET'|'POST', signal: AbortSignal, body?: unknown, requestCsrf = csrf) {
    const response = await fetcher(path, { method, credentials:'same-origin', cache:'no-store', redirect:'error', referrerPolicy:'no-referrer', signal,
      headers:{Accept:'application/json','X-Mulch-Checkout-Token':token,...(requestCsrf?{'X-Mulch-Customer-CSRF':requestCsrf}:{}),...(method==='POST'?{'Content-Type':'application/json'}:{})},
      ...(body === undefined ? {} : {body:JSON.stringify(body)}) });
    if (!response.headers.get('content-type')?.includes('application/json')) throw invalid();
    if(!response.ok){
      if(response.status===409&&method==='GET'&&path===`/api/customer-subscriptions/checkouts/${route.checkoutId}/offers/${route.offerId}`){
        const rejection:unknown=await response.json();
        if(record(rejection)&&['customer_subscription_offer_checkout_required','customer_subscription_discount_checkout_required'].includes(String(rejection.error)))throw new OfferCheckoutRequired();
      }
      throw invalid();
    }
    const value: unknown = await response.json(); if (!record(value)) throw invalid(); return value;
  }
  function session(value: Record<string,unknown>): EnrollmentSession {
    if (typeof value.signedIn !== 'boolean' || !string(value.csrf,512) || (value.setupId !== undefined && (!string(value.setupId,36)||!UUID.test(value.setupId)))) throw invalid();
    csrf=value.csrf;return{signedIn:value.signedIn,csrf,...(value.setupId?{setupId:String(value.setupId)}:{})};
  }
  function setup(value: Record<string,unknown>): SetupState {
    const status = value.status ?? value.state;
    if (!string(value.termsHash,64) || !/^[a-f0-9]{64}$/.test(value.termsHash)) throw invalid();
    if (!string(value.setupId,36) || !UUID.test(value.setupId) || !['reserved','submitting','unknown','processing','requires_action','succeeded','canceled','review','rejected'].includes(String(status))) throw invalid();
    if (value.nativeSetupIntentId !== undefined && !/^sint_[A-Za-z0-9]{1,100}$/.test(String(value.nativeSetupIntentId))) throw invalid();
    if (value.clientSecret !== undefined && (status!=='requires_action' || !string(value.clientSecret,4096))) throw invalid();
    if(value.failureReason!==undefined&&(typeof value.failureReason!=='string'||!Object.hasOwn(setupFailures,value.failureReason)))throw invalid();
    if(value.canCheckStatus!==undefined&&typeof value.canCheckStatus!=='boolean')throw invalid();
    return{setupId:value.setupId,termsHash:value.termsHash,status:String(status),...(status==='succeeded'&&value.nativeSetupIntentId?{nativeSetupIntentId:String(value.nativeSetupIntentId)}:{}),...(value.clientSecret?{clientSecret:String(value.clientSecret)}:{}),...(value.failureReason?{failureReason:String(value.failureReason)}:{}),...(value.canCheckStatus!==undefined?{canCheckStatus:value.canCheckStatus as boolean}:{})};
  }
  function subscription(value: Record<string,unknown>): SubscriptionState {
    if (!string(value.id,36)||!UUID.test(value.id)||!['enrolled','trialing','active','paused','canceling','canceled','failed','review'].includes(String(value.state))) throw invalid();
    if(value.storeId!==undefined&&(!string(value.storeId,36)||!UUID.test(value.storeId)))throw invalid();
    for (const key of ['nextRenewalAt','trialEndsAt']) if (value[key] != null && (typeof value[key] !== 'string' || !Number.isFinite(Date.parse(String(value[key]))))) throw invalid();
    return{id:value.id,...(value.storeId?{storeId:String(value.storeId)}:{}),state:String(value.state),...(typeof value.nextRenewalAt==='string'?{nextRenewalAt:value.nextRenewalAt}:{}),...(typeof value.trialEndsAt==='string'?{trialEndsAt:value.trialEndsAt}:{})};
  }
  async function logoutState(signal:AbortSignal) {
    const value=await request('/api/customer-auth/logout','GET',signal);
    if(value.logoutAvailable===false)return{logoutAvailable:false as const};
    if(value.logoutAvailable!==true||!string(value.csrf,512)||!TOKEN.test(value.csrf))throw invalid();
    return{logoutAvailable:true as const,csrf:value.csrf};
  }
  return {
    prepare: async(signal:AbortSignal)=>session(await request(auth+'/prepare','POST',signal,{})),
    session: async(signal:AbortSignal)=>session(await request(auth+'/session','GET',signal)),
    async logoutSession(signal:AbortSignal){return{logoutAvailable:(await logoutState(signal)).logoutAvailable};},
    async signOut(signal:AbortSignal){
      const current=await logoutState(signal);if(!current.logoutAvailable)throw invalid();
      const value=await request('/api/customer-auth/logout','POST',signal,{},current.csrf);
      if(value.signedIn!==false)throw invalid();csrf='';return{signedOut:true as const};
    },
    async offerCheckout(requestId:string,signal:AbortSignal) {
      if(!UUID.test(requestId))throw invalid();
      const v=await request(`/api/customer-subscriptions/checkouts/${route.checkoutId}/offers/${route.offerId}`,'POST',signal,{requestId,confirmed:true});
      if(!string(v.id,36)||!UUID.test(v.id)||v.offerId!==route.offerId||!string(v.token,43)||!/^[A-Za-z0-9_-]{43}$/.test(v.token)
        ||v.chargePerformed!==false||v.enrollmentPath!==`/customer-subscriptions/checkouts/${v.id}/offers/${route.offerId}`)throw invalid();
      return `${v.enrollmentPath}#token=${v.token}`;
    },
    async signIn(signal:AbortSignal){const v=await request(auth+'/start','POST',signal,{});return safeCustomerAuthorizeUrl(v.authorizeUrl);},
    async terms(signal:AbortSignal):Promise<EnrollmentTerms>{
      const v=await request(`/api/customer-subscriptions/checkouts/${route.checkoutId}/offers/${route.offerId}`,'GET',signal);
      if(!record(v.terms)||!string(v.terms.storeId,36)||!UUID.test(v.terms.storeId)||!string(v.termsHash,64)||!/^[a-f0-9]{64}$/.test(v.termsHash)||!string(v.terms.title,200)||!['weekly','monthly','quarterly'].includes(String(v.terms.cadence))||!['grossMinor','taxMinor','shippingMinor'].every(k=>typeof (v.terms as Record<string,unknown>)[k]==='string'&&/^(0|[1-9][0-9]{0,15})$/.test(String((v.terms as Record<string,unknown>)[k]))))throw invalid();
      const trialDays=v.terms.trialDays??0,discountPercent=v.terms.discountPercent??0,quantity=v.terms.quantity??1;
      if(typeof trialDays!=='number'||!Number.isSafeInteger(trialDays)||trialDays<0||trialDays>90||typeof discountPercent!=='number'||!Number.isFinite(discountPercent)||discountPercent<0||discountPercent>100||!/^\d+(?:\.\d{1,2})?$/.test(String(discountPercent))||typeof quantity!=='number'||!Number.isSafeInteger(quantity)||quantity<1||quantity>20)throw invalid();
      if(trialDays>0&&(v.terms.trialChargeMinor!=='0'||v.terms.trialCreatesOrder!==false||v.terms.firstPayment!=='saved-card-after-trial'))throw invalid();
      const policy=v.terms.deliveryPolicy;
      if(policy!==undefined&&(!record(policy)||Object.keys(policy).some(k=>!['version','kind','anchor','leadDays','promisedArrival'].includes(k))
        ||policy.version!==1||policy.kind!=='requested-dispatch'||policy.anchor!=='renewal-due-at'||policy.promisedArrival!==false
        ||typeof policy.leadDays!=='number'||!Number.isSafeInteger(policy.leadDays)||policy.leadDays<1||policy.leadDays>90))throw invalid();
      return{storeId:v.terms.storeId,title:v.terms.title,cadence:String(v.terms.cadence),grossMinor:String(v.terms.grossMinor),taxMinor:String(v.terms.taxMinor),shippingMinor:String(v.terms.shippingMinor),termsHash:v.termsHash,trialDays,discountPercent,quantity,
        ...(policy===undefined?{}:{deliveryPolicy:policy as EnrollmentDeliveryPolicy})};
    },
    async save(input:{requestId:string;termsHash:string;confirmationToken:string;accepted:boolean;allowOffSession:boolean},signal:AbortSignal){if(input.accepted!==true||input.allowOffSession!==true||!UUID.test(input.requestId)||!/^ctok_[A-Za-z0-9]{1,512}$/.test(input.confirmationToken))throw invalid();return setup(await request(auth+'/setup','POST',signal,input));},
    async setup(id:string,signal:AbortSignal){if(!UUID.test(id))throw invalid();return setup(await request(`/api/customer-auth/setups/${id}`,'GET',signal));},
    async enrollment(requestId:string,signal:AbortSignal){if(!UUID.test(requestId))throw invalid();const value=await request(`/api/customer-subscriptions/checkouts/${route.checkoutId}/offers/${route.offerId}/enrollments/${requestId}`,'GET',signal);if(value.enrollment===null)return null;if(!record(value.enrollment))throw invalid();return subscription(value.enrollment);},
    async enroll(requestId:string,termsHash:string,nativeId:string,signal:AbortSignal){if(!UUID.test(requestId)||!/^sint_[A-Za-z0-9]{1,100}$/.test(nativeId))throw invalid();return subscription(await request('/api/customer-subscriptions/enrollments','POST',signal,{requestId,checkoutId:route.checkoutId,offerId:route.offerId,setupIntentId:nativeId,termsHash,accepted:true,allowOffSession:true}));},
    async start(id:string,termsHash:string,signal:AbortSignal){if(!UUID.test(id)||!/^[a-f0-9]{64}$/.test(termsHash))throw invalid();return subscription(await request(`/api/customer-subscriptions/${id}/start`,'POST',signal,{confirmed:true,termsHash}));},
    async subscription(id:string,signal:AbortSignal){if(!UUID.test(id))throw invalid();return subscription(await request(`/api/customer-subscriptions/${id}`,'GET',signal));}
  };
}
export async function mountSubscriptionSetup(accountId:string,returnUrl:string,nodes:{email:HTMLElement;payment:HTMLElement;branding:HTMLElement},callbacks:{onReady:()=>void;onComplete:(v:boolean)=>void;onError:()=>void;onStoredMethod?:(v:boolean)=>void},signal:AbortSignal,loader:WhopLoader=loadWhop):Promise<ShopperCard>{
  if(!/^biz_[A-Za-z0-9]+$/.test(accountId)||signal.aborted)throw invalid();
  const make=await loader();if(signal.aborted)throw invalid();
  const payments=make({environment:'production'}).payments.create({accountId,mode:'setup',currency:'usd',returnUrl,paymentMethodConfiguration:{enabled:['card'],disabled:['shop_pay'],include_platform_defaults:false}});
  let destroyed=false;const destroy=()=>{if(destroyed)return;destroyed=true;signal.removeEventListener('abort',destroy);payments.destroy();};signal.addEventListener('abort',destroy,{once:true});
  const ready=new Set<string>();const onReady=(kind:string)=>()=>{if(signal.aborted||destroyed)return;const prior=ready.size;ready.add(kind);if(prior!==3&&ready.size===3)callbacks.onReady();};
  const onError=()=>{if(!signal.aborted&&!destroyed)callbacks.onError();};
  let storedSelected=false;
  let payment:{mount:(target:HTMLElement)=>void;select?:(input:string|null)=>Promise<void>}|null=null;
  try{
    payments.create('email',{onReady:onReady('email'),onError}).mount(nodes.email);
    payment=payments.create('payment',{autoSelect:false,onReady:()=>{if(!signal.aborted&&!destroyed&&typeof payment?.select==='function')void Promise.resolve(payment.select('card')).catch(()=>{});onReady('payment')();},onError,onChange:e=>{
      if(signal.aborted||destroyed)return;
      const method=e.paymentMethod;
      const stored=typeof method?.id==='string'&&method.id.length>0;
      const freshCard=method===undefined?true:method!==null&&method.id==null&&method.type==='card';
      storedSelected=stored;
      callbacks.onStoredMethod?.(stored);
      callbacks.onComplete(e.complete===true&&!stored&&freshCard);
    }});
    payment.mount(nodes.payment);
    payments.create('branding',{onReady:onReady('branding'),onError}).mount(nodes.branding);
    if(signal.aborted){destroy();throw invalid();}
    return{createConfirmationToken:v=>{if(destroyed||signal.aborted||storedSelected)return Promise.reject(invalid());return payments.createConfirmationToken(v);},destroy};
  }catch(e){destroy();throw e;}
}
