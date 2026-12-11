import { useEffect, useRef, useState } from 'react';
import { Brand, Field, Loading, Notice, money } from '../components/UI';
import { cleanShopperBilling, continueShopperPayment, createShopperApi, mountShopperCard } from '../lib/shopper-checkout';
import type { ShopperBilling, ShopperCard, ShopperCheckout } from '../lib/shopper-checkout';
import { createEnrollmentApi, enrollmentCapability, enrollmentRequestId, mountSubscriptionSetup, parseEnrollmentRoute } from '../lib/customer-subscription-enrollment';
import type { EnrollmentSession, EnrollmentTerms, SetupState, SubscriptionState } from '../lib/customer-subscription-enrollment';
const blankBilling = ():ShopperBilling=>({email:'',name:'',address:{country:'US',state:'',postal_code:'',city:'',line1:'',line2:''}});
const problem='The current customer enrollment could not be verified. No replacement payment will be submitted. Contact the merchant or check the same enrollment again.';
export function CustomerSubscriptionEnrollment(){
  const [loading,setLoading]=useState(true),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const [session,setSession]=useState<EnrollmentSession|null>(null),[terms,setTerms]=useState<EnrollmentTerms|null>(null),[checkout,setCheckout]=useState<ShopperCheckout|null>(null);
  const [setup,setSetup]=useState<SetupState|null>(null),[subscription,setSubscription]=useState<SubscriptionState|null>(null);
  const [accepted,setAccepted]=useState(false),[future,setFuture]=useState(false),[ready,setReady]=useState(false),[complete,setComplete]=useState(false),[billing,setBilling]=useState(blankBilling);
  const [setupStarted,setSetupStarted]=useState(false),[paymentStarted,setPaymentStarted]=useState(false);
  const scope=useRef<AbortController|null>(null),api=useRef<ReturnType<typeof createEnrollmentApi>|null>(null),route=useRef<ReturnType<typeof parseEnrollmentRoute>>(null),token=useRef('');
  const saved=useRef<ShopperCard|null>(null),payment=useRef<ShopperCard|null>(null),setupId=useRef<string|null>(null),setupCount=useRef(0),handled=useRef(new Set<string>());
  const emailNode=useRef<HTMLDivElement>(null),setupNode=useRef<HTMLDivElement>(null),setupBrand=useRef<HTMLDivElement>(null),paymentNode=useRef<HTMLDivElement>(null),paymentBrand=useRef<HTMLDivElement>(null);
  const key=(purpose:string)=>`mulch-customer-enrollment:${route.current?.checkoutId}:${route.current?.offerId}:${purpose}`;
  useEffect(()=>{
    const controller=new AbortController();scope.current=controller;
    async function initialize(){try{
      const current=parseEnrollmentRoute(window.location.pathname);if(!current)throw Error();route.current=current;
      token.current=enrollmentCapability(current,window.location.hash,window.sessionStorage);
      if(window.location.hash||window.location.search)window.history.replaceState(null,'',window.location.pathname);
      api.current=createEnrollmentApi(current,token.current);
      const next=await api.current.prepare(controller.signal);if(controller.signal.aborted)return;setSession(next);
      const prior=window.sessionStorage.getItem(key('subscription'));setSetupStarted(window.sessionStorage.getItem(key('setup-started'))==='yes');setPaymentStarted(window.sessionStorage.getItem(key('payment-started'))==='yes');
      if(next.signedIn){const loadedTerms=await api.current.terms(controller.signal);if(controller.signal.aborted)return;setTerms(loadedTerms);if(next.setupId){setupId.current=next.setupId;await readSetup(controller.signal);}if(prior){const loadedSubscription=await api.current.subscription(prior,controller.signal);if(controller.signal.aborted)return;setSubscription(loadedSubscription);}}
      const read=await createShopperApi().read(current.checkoutId,token.current,controller.signal);if(controller.signal.aborted)return;setCheckout({...read.checkout,status:read.status});
    }catch{if(!controller.signal.aborted)setError(problem);}finally{if(!controller.signal.aborted)setLoading(false);}}
    void initialize();return()=>{controller.abort();saved.current?.destroy();payment.current?.destroy();scope.current=null;};
  },[]);
  useEffect(()=>{if(setup&&terms&&setup.termsHash===terms.termsHash){setAccepted(true);setFuture(true);}},[setup?.termsHash,terms?.termsHash]);
  async function readSetup(signal:AbortSignal){if(!setupId.current||!api.current||signal.aborted||setupCount.current>=12)return;setupCount.current++;
    const next=await api.current.setup(setupId.current,signal);if(signal.aborted)return;setSetup(next);
    if(next.status==='requires_action'&&next.clientSecret&&!handled.current.has(next.clientSecret)){handled.current.add(next.clientSecret);await continueShopperPayment(next.clientSecret,signal);}
  }
  useEffect(()=>{if(!setupId.current||!setup||!['submitting','processing','requires_action'].includes(setup.status)||!scope.current)return;const signal=scope.current.signal;const timer=setTimeout(()=>{void readSetup(signal).catch(()=>{if(!signal.aborted)setError(problem);});},3000);return()=>clearTimeout(timer);},[setup]);
  useEffect(()=>{
    if(!session?.signedIn||!terms||!checkout||!accepted||!future||setupStarted||setup||!emailNode.current||!setupNode.current||!setupBrand.current||!scope.current)return;
    const controller=new AbortController(),parent=scope.current.signal;const abort=()=>controller.abort();parent.addEventListener('abort',abort,{once:true});setReady(false);setComplete(false);let mounted:ShopperCard|null=null;
    void mountSubscriptionSetup(checkout.paymentAccountId,window.location.origin+window.location.pathname,{email:emailNode.current,payment:setupNode.current,branding:setupBrand.current},{onReady:()=>setReady(true),onComplete:setComplete,onError:()=>setError('Secure saved-card setup is unavailable. No card has been charged.')},controller.signal).then(v=>{if(controller.signal.aborted)v.destroy();else{mounted=v;saved.current=v;}}).catch(()=>{if(!controller.signal.aborted)setError(problem);});
    return()=>{parent.removeEventListener('abort',abort);controller.abort();mounted?.destroy();if(saved.current===mounted)saved.current=null;};
  },[session?.signedIn,terms,checkout?.id,accepted,future,setupStarted,setup]);
  useEffect(()=>{
    if(!subscription||subscription.state!=='enrolled'||!checkout||checkout.status!=='prepared'||paymentStarted||!paymentNode.current||!paymentBrand.current||!scope.current)return;
    const controller=new AbortController(),parent=scope.current.signal;const abort=()=>controller.abort();parent.addEventListener('abort',abort,{once:true});setReady(false);setComplete(false);let mounted:ShopperCard|null=null;
    void mountShopperCard(checkout,window.location.origin+window.location.pathname,{card:paymentNode.current,branding:paymentBrand.current},{onReady:()=>setReady(true),onComplete:setComplete,onError:()=>setError(problem)},controller.signal).then(v=>{if(controller.signal.aborted)v.destroy();else{mounted=v;payment.current=v;}}).catch(()=>{if(!controller.signal.aborted)setError(problem);});
    return()=>{parent.removeEventListener('abort',abort);controller.abort();mounted?.destroy();if(payment.current===mounted)payment.current=null;};
  },[subscription?.id,subscription?.state,checkout?.id,checkout?.status,paymentStarted]);
  async function signIn(){if(!api.current||!scope.current||busy)return;setBusy(true);setError('');try{window.location.assign(await api.current.signIn(scope.current.signal));}catch{setError(problem);setBusy(false);}}
  async function saveMethod(){if(!api.current||!scope.current||!route.current||!terms||!saved.current||setupStarted||!ready||!complete||!accepted||!future||busy)return;
    const signal=scope.current.signal;setBusy(true);setSetupStarted(true);window.sessionStorage.setItem(key('setup-started'),'yes');setError('');
    try{const ctok=await saved.current.createConfirmationToken({});if(signal.aborted)return;if(ctok.type!=='card')throw Error();const next=await api.current.save({requestId:enrollmentRequestId(route.current,'setup',window.sessionStorage),termsHash:terms.termsHash,confirmationToken:ctok.confirmationToken,accepted:true,allowOffSession:true},signal);if(signal.aborted)return;setupId.current=next.setupId;setSetup(next);if(next.status==='requires_action')await readSetup(signal);
    }catch{if(!signal.aborted){try{const current=await api.current.session(signal);if(current.setupId){setupId.current=current.setupId;await readSetup(signal);}}catch{}setError(problem);}}
    finally{saved.current?.destroy();saved.current=null;if(!signal.aborted)setBusy(false);}}
  async function enroll(){if(setup?.termsHash!==terms?.termsHash)return;if(!api.current||!scope.current||!route.current||!terms||setup?.status!=='succeeded'||!setup.nativeSetupIntentId||busy||!accepted||!future)return;setBusy(true);setError('');try{const next=await api.current.enroll(enrollmentRequestId(route.current,'enroll',window.sessionStorage),terms.termsHash,setup.nativeSetupIntentId,scope.current.signal);if(scope.current.signal.aborted)return;window.sessionStorage.setItem(key('subscription'),next.id);setSubscription(next);}catch{setError(problem);}finally{setBusy(false);}}
  async function firstPayment(){if(!api.current||!scope.current||!subscription||subscription.state!=='enrolled'||!checkout||checkout.status!=='prepared'||paymentStarted||!payment.current||!ready||!complete||busy)return;
    let original:ShopperBilling;try{original=cleanShopperBilling(billing);}catch{setError('Enter the same billing details used for the original checkout.');return;}
    const signal=scope.current.signal;setBusy(true);setError('');setPaymentStarted(true);window.sessionStorage.setItem(key('payment-started'),'yes');
    try{const ctok=await payment.current.createConfirmationToken({billingDetails:original});if(signal.aborted)return;if(ctok.type!=='card')throw Error();const next=await api.current.start(subscription.id,ctok.confirmationToken,signal);if(signal.aborted)return;setSubscription(next);
      const read=await createShopperApi().read(checkout.id,token.current,signal);if(read.status==='pending'&&read.clientSecret)await continueShopperPayment(read.clientSecret,signal);setSubscription(await api.current.subscription(subscription.id,signal));
    }catch{if(!signal.aborted)setError(problem);}finally{payment.current?.destroy();payment.current=null;if(!signal.aborted)setBusy(false);}}
  async function check(){if(!scope.current||!api.current||busy)return;setBusy(true);try{if(subscription)setSubscription(await api.current.subscription(subscription.id,scope.current.signal));else if(setupId.current)await readSetup(scope.current.signal);else{const s=await api.current.session(scope.current.signal);setSession(s);if(s.setupId){setupId.current=s.setupId;await readSetup(scope.current.signal);}}}catch{setError(problem);}finally{setBusy(false);}}
  const field=(name:'email'|'name',label:string)=> <Field label={label}><input autoComplete={name==='name'?'billing name':'email'} value={billing[name]} onChange={e=>setBilling({...billing,[name]:e.target.value})} maxLength={name==='email'?254:120}/></Field>;
  return <div className="shopper-checkout"><header className="shopper-header"><Brand/><span>Customer subscription</span></header><main className="shopper-main"><section className="panel shopper-content"><h1>{terms?.title||'Set up your subscription'}</h1>{loading?<Loading text="Checking the current subscription and customer access…"/>:<>
    {error&&<Notice error>{error}</Notice>}{!session?.signedIn?<><p>Sign in with Whop to bind your subscription to your verified customer account.</p><button className="button primary" disabled={busy||!session} onClick={()=>void signIn()}>Sign in with Whop</button></>:<>
      {terms&&<><p>{money(Number(terms.grossMinor))} USD · {terms.cadence}. Includes tax {money(Number(terms.taxMinor))} and shipping {money(Number(terms.shippingMinor))}.</p><p className="fine-print">Each renewal uses the agreed saved card and the merchant’s verified total. No catch-up charges or failed-payment retries. Cancel future renewals through the customer portal.</p>
        {!subscription&&<><label className="shopper-check"><input type="checkbox" checked={accepted} disabled={busy||setupStarted} onChange={e=>setAccepted(e.target.checked)}/>I accept these recurring subscription terms.</label><label className="shopper-check"><input type="checkbox" checked={future} disabled={busy||setupStarted} onChange={e=>setFuture(e.target.checked)}/>Save my payment method and authorize the agreed future off-session renewal charges.</label></>}
        {!subscription&&!setupStarted&&!setup&&accepted&&future&&<><h2>Save your card</h2><p>This step saves the method only. It does not charge the first payment.</p><div ref={emailNode}/><div ref={setupNode}/><div ref={setupBrand}/><button className="button primary" disabled={busy||!ready||!complete} onClick={()=>void saveMethod()}>Save card — no charge</button></>}
        {setup&&terms&&setup.termsHash!==terms.termsHash&&<Notice error>The recurring terms changed after this card setup. Contact the merchant; these new terms have not been accepted.</Notice>}{setup&&<Notice>Saved-card setup: {setup.status}. Only provider-verified success permits enrollment.</Notice>}{!subscription&&setup?.status==='succeeded'&&<button className="button primary" disabled={busy||!accepted||!future} onClick={()=>void enroll()}>Enroll with these terms</button>}
        {subscription&&<><Notice>Subscription status: {subscription.state}{subscription.nextRenewalAt?` · Next renewal ${new Date(subscription.nextRenewalAt).toLocaleDateString()}`:''}</Notice>{subscription.state==='enrolled'&&checkout?.status==='prepared'&&!paymentStarted&&<><h2>Confirm the first payment</h2><p>Use the original checkout’s exact billing details. This is a separate one-time payment; saving a card above was not a purchase.</p>{field('email','Original billing email')}{field('name','Original cardholder name')}{(['line1','line2','city','state','postal_code','country'] as const).map(k=><Field key={k} label={{line1:'Street address',line2:'Apartment (optional)',city:'City',state:'State',postal_code:'ZIP / postal code',country:'Country code'}[k]}><input value={billing.address[k]||''} autoComplete="off" maxLength={k==='country'?2:200} onChange={e=>setBilling({...billing,address:{...billing.address,[k]:e.target.value}})}/></Field>)}<div ref={paymentNode}/><div ref={paymentBrand}/><button className="button primary" disabled={busy||!ready||!complete} onClick={()=>void firstPayment()}>Confirm {money(Number(terms.grossMinor))} USD first payment</button></>}{subscription.state==='enrolled'&&checkout?.status==='succeeded'&&<p>No new card payment is permitted for an already-paid checkout. Contact the merchant to reconcile this enrollment.</p>}</>}
        {(setupStarted||paymentStarted||subscription)&&<><p className="fine-print">An uncertain submission is checked read-only, never automatically charged again.</p><button className="button" disabled={busy} onClick={()=>void check()}>Check this enrollment’s status</button></>}
        {subscription&&session?.signedIn&&!busy&&<p><a className="button" href={`/customer-portal/${terms.storeId}`} referrerPolicy="no-referrer">Manage my subscription</a></p>}
      </>}
    </>}
  </>}</section></main></div>;
}
