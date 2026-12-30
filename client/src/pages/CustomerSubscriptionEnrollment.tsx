import { useEffect, useRef, useState } from 'react';
import { Badge, Brand, Loading, Notice, money } from '../components/UI';
import { continueShopperPayment, createShopperApi, preloadShopperSdk } from '../lib/shopper-checkout';
import type { ShopperCard, ShopperCheckout } from '../lib/shopper-checkout';
import { createEnrollmentApi, enrollmentCapability, enrollmentOfferCheckoutRequired, enrollmentRequestId, mountSubscriptionSetup, parseEnrollmentRoute, setupFailureMessage } from '../lib/customer-subscription-enrollment';
import type { EnrollmentSession, EnrollmentTerms, SetupState, SubscriptionState } from '../lib/customer-subscription-enrollment';
const problem='The current customer enrollment could not be verified. No replacement payment will be submitted. Contact the merchant or check the same enrollment again.';
export function CustomerSubscriptionEnrollment(){
  const [loading,setLoading]=useState(true),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const [session,setSession]=useState<EnrollmentSession|null>(null),[terms,setTerms]=useState<EnrollmentTerms|null>(null),[checkout,setCheckout]=useState<ShopperCheckout|null>(null);
  const [setup,setSetup]=useState<SetupState|null>(null),[subscription,setSubscription]=useState<SubscriptionState|null>(null);
  const [accepted,setAccepted]=useState(false),[future,setFuture]=useState(false),[ready,setReady]=useState(false),[complete,setComplete]=useState(false),[storedMethodSelected,setStoredMethodSelected]=useState(false);
  const [setupStarted,setSetupStarted]=useState(false),[paymentStarted,setPaymentStarted]=useState(false),[enrollmentStarted,setEnrollmentStarted]=useState(false);
  const [setupPending,setSetupPending]=useState(false),[checkoutExpired,setCheckoutExpired]=useState(false),[offerRequired,setOfferRequired]=useState(false),[logoutAvailable,setLogoutAvailable]=useState(false);
  const setupAttempted=useRef(false),paymentAttempted=useRef(false),logoutAttempted=useRef(false),enrollmentAttempted=useRef(false);
  const scope=useRef<AbortController|null>(null),api=useRef<ReturnType<typeof createEnrollmentApi>|null>(null),route=useRef<ReturnType<typeof parseEnrollmentRoute>>(null),token=useRef('');
  const saved=useRef<ShopperCard|null>(null),setupId=useRef<string|null>(null),setupCount=useRef(0),handled=useRef(new Set<string>());
  const emailNode=useRef<HTMLDivElement>(null),setupNode=useRef<HTMLDivElement>(null),setupBrand=useRef<HTMLDivElement>(null);
  const key=(purpose:string)=>`mulch-customer-enrollment:${route.current?.checkoutId}:${route.current?.offerId}:${purpose}`;
  useEffect(()=>{
    const controller=new AbortController();scope.current=controller;
    async function initialize(){let signedIn=false;try{
      const current=parseEnrollmentRoute(window.location.pathname);if(!current)throw Error();route.current=current;
      token.current=enrollmentCapability(current,window.location.hash,window.sessionStorage);
      if(window.location.hash||window.location.search)window.history.replaceState(null,'',window.location.pathname);
      api.current=createEnrollmentApi(current,token.current);
      const next=await api.current.prepare(controller.signal);if(controller.signal.aborted)return;signedIn=next.signedIn;setSession(next);setLogoutAvailable(signedIn);
      setupAttempted.current=window.sessionStorage.getItem(key('setup-started'))==='yes';
      paymentAttempted.current=window.sessionStorage.getItem(key('payment-started'))==='yes';
      enrollmentAttempted.current=window.sessionStorage.getItem(key('enroll-started'))==='yes';
      setSetupStarted(setupAttempted.current);setPaymentStarted(paymentAttempted.current);setEnrollmentStarted(enrollmentAttempted.current);
      let restored:SubscriptionState|null=null;
      if(next.signedIn){
        restored=await restoreSubscription(controller.signal);if(controller.signal.aborted)return;
        try{const loadedTerms=await api.current.terms(controller.signal);if(controller.signal.aborted)return;setTerms(loadedTerms);}catch(error){if(!restored)throw error;}
        if(next.setupId&&!restored){setupId.current=next.setupId;await readSetup(controller.signal);}
      }
      await readCheckout(controller.signal,!!restored);
      if(restored&&!controller.signal.aborted){const currentSubscription=await api.current.subscription(restored.id,controller.signal);if(!controller.signal.aborted)setSubscription(currentSubscription);}
    }catch(error){if(!controller.signal.aborted){setError(problem);setOfferRequired(enrollmentOfferCheckoutRequired(error));if(!signedIn&&api.current){try{const available=await api.current.logoutSession(controller.signal);if(!controller.signal.aborted)setLogoutAvailable(available.logoutAvailable);}catch{}}}}
    finally{if(!controller.signal.aborted)setLoading(false);}}
    void initialize();return()=>{controller.abort();scope.current=null;};
  },[]);
  async function restoreSubscription(signal:AbortSignal){
    if(!api.current||signal.aborted)return null;
    const prior=subscription?.id||window.sessionStorage.getItem(key('subscription'));
    const requestId=window.sessionStorage.getItem(key('enroll'));
    const next=prior?await api.current.subscription(prior,signal):requestId?await api.current.enrollment(requestId,signal):null;
    if(next&&!signal.aborted){window.sessionStorage.setItem(key('subscription'),next.id);setSubscription(next);}return signal.aborted?null:next;
  }
  async function readCheckout(signal:AbortSignal,originalPayment=false){
    if(!route.current||signal.aborted)return;
    const shopper=createShopperApi();let read=await shopper.read(route.current.checkoutId,token.current,signal);if(signal.aborted)return;
    setCheckout({...read.checkout,status:read.status});
    if(originalPayment&&read.status==='pending'&&read.clientSecret&&!handled.current.has('payment:'+read.clientSecret)){
      handled.current.add('payment:'+read.clientSecret);await continueShopperPayment(read.clientSecret,signal);if(signal.aborted)return;
      read=await shopper.read(route.current.checkoutId,token.current,signal);if(!signal.aborted)setCheckout({...read.checkout,status:read.status});
    }
  }
  useEffect(()=>{if(!checkout)return;const remaining=Date.parse(checkout.expiresAt)-Date.now();setCheckoutExpired(remaining<=0);if(remaining<=0)return;const timer=setTimeout(()=>setCheckoutExpired(true),remaining);return()=>clearTimeout(timer);},[checkout?.expiresAt]);
  useEffect(()=>{if(setup&&terms&&setup.termsHash===terms.termsHash){setAccepted(true);setFuture(true);}},[setup?.termsHash,terms?.termsHash]);
  async function readSetup(signal:AbortSignal){if(!setupId.current||!api.current||signal.aborted||setupCount.current>=12)return;setupCount.current++;
    const next=await api.current.setup(setupId.current,signal);if(signal.aborted)return;setSetup(next);
    if(next.status==='requires_action'&&next.clientSecret&&!handled.current.has(next.clientSecret)){handled.current.add(next.clientSecret);await continueShopperPayment(next.clientSecret,signal);}
  }
  useEffect(()=>{preloadShopperSdk();},[]);
  useEffect(()=>{if(!setupId.current||!setup||setup.canCheckStatus===false||!['submitting','processing','requires_action'].includes(setup.status)||!scope.current)return;const signal=scope.current.signal;const timer=setTimeout(()=>{void readSetup(signal).catch(()=>{if(!signal.aborted)setError(problem);});},1500);return()=>clearTimeout(timer);},[setup]);
  // A started save must keep its secure SDK and DOM alive until the existing confirmation settles.
  const showSetupCard=(!checkoutExpired||setupPending)&&!subscription&&!setup&&accepted&&future&&(!setupStarted||setupPending);
  const showFirstPayment=!checkoutExpired&&subscription?.state==='enrolled'&&terms?.trialDays===0&&checkout?.status==='prepared'&&!paymentStarted;
  useEffect(()=>{
    if(!session?.signedIn||!terms||!checkout||!showSetupCard||!emailNode.current||!setupNode.current||!setupBrand.current||!scope.current)return;
    const controller=new AbortController(),parent=scope.current.signal;const abort=()=>controller.abort();parent.addEventListener('abort',abort,{once:true});setReady(false);setComplete(false);setStoredMethodSelected(false);let mounted:ShopperCard|null=null;
    void mountSubscriptionSetup(checkout.paymentAccountId,window.location.origin+window.location.pathname,{email:emailNode.current,payment:setupNode.current,branding:setupBrand.current},{onReady:()=>setReady(true),onComplete:setComplete,onStoredMethod:setStoredMethodSelected,onError:()=>setError('Secure saved-card setup is unavailable. No card has been charged.')},controller.signal).then(v=>{if(!controller.signal.aborted){mounted=v;saved.current=v;}}).catch(()=>{if(!controller.signal.aborted)setError(problem);});
    return()=>{parent.removeEventListener('abort',abort);controller.abort();if(saved.current===mounted)saved.current=null;};
  },[session?.signedIn,terms,checkout?.id,showSetupCard]);
  async function signIn(){if(!api.current||!scope.current||busy)return;setBusy(true);setError('');try{window.location.assign(await api.current.signIn(scope.current.signal));}catch{setError(problem);setBusy(false);}}
  async function signOut(){if(!api.current||!scope.current||scope.current.signal.aborted||busy||logoutAttempted.current)return;const controller=scope.current,signal=controller.signal;logoutAttempted.current=true;setBusy(true);setError('');
    try{const result=await api.current.signOut(signal);if(signal.aborted)return;if(result.signedOut!==true)throw Error();setSession(null);setLogoutAvailable(false);controller.abort();window.location.assign(window.location.pathname);}
    catch{if(!signal.aborted){logoutAttempted.current=false;setError('Sign-out could not be completed. No payment was submitted by this action.');setBusy(false);}}}
  async function prepareOffer(){if(!offerRequired||!api.current||!route.current||!scope.current||busy||setupStarted||enrollmentStarted||paymentStarted||subscription)return;
    setBusy(true);setError('');try{const path=await api.current.offerCheckout(enrollmentRequestId(route.current,'offer-checkout',window.sessionStorage),scope.current.signal);
      if(!scope.current.signal.aborted)window.location.assign(path);}catch{setError(problem);setBusy(false);}}
  async function saveMethod(){if(!api.current||!scope.current||scope.current.signal.aborted||!route.current||!terms||!saved.current||setupAttempted.current||setupStarted||checkoutExpired||!ready||!complete||storedMethodSelected||!accepted||!future||busy)return;
    const signal=scope.current.signal,mounted=saved.current;setupAttempted.current=true;setBusy(true);setSetupPending(true);setSetupStarted(true);window.sessionStorage.setItem(key('setup-started'),'yes');setError('');
    try{const ctok=await mounted.createConfirmationToken({});if(signal.aborted)return;if(ctok.type!=='card')throw Error();const next=await api.current.save({requestId:enrollmentRequestId(route.current,'setup',window.sessionStorage),termsHash:terms.termsHash,confirmationToken:ctok.confirmationToken,accepted:true,allowOffSession:true},signal);if(signal.aborted)return;setupId.current=next.setupId;setSetup(next);if(next.status==='requires_action')await readSetup(signal);
    }catch{if(!signal.aborted){try{const current=await api.current.session(signal);if(current.setupId){setupId.current=current.setupId;await readSetup(signal);}}catch{}if(!signal.aborted)setError(problem);}}
    finally{if(!signal.aborted){if(saved.current===mounted){mounted.destroy();saved.current=null;}setSetupPending(false);setBusy(false);}}}
  async function enroll(){
    if(setup?.termsHash!==terms?.termsHash||!api.current||!scope.current||scope.current.signal.aborted||!route.current||!terms||setup?.status!=='succeeded'||!setup.nativeSetupIntentId||busy||!accepted||!future||enrollmentAttempted.current||checkoutExpired)return;
    const signal=scope.current.signal;enrollmentAttempted.current=true;setEnrollmentStarted(true);window.sessionStorage.setItem(key('enroll-started'),'yes');setBusy(true);setError('');
    try{const next=await api.current.enroll(enrollmentRequestId(route.current,'enroll',window.sessionStorage),terms.termsHash,setup.nativeSetupIntentId,signal);if(signal.aborted)return;window.sessionStorage.setItem(key('subscription'),next.id);setSubscription(next);}
    catch{if(!signal.aborted)setError(problem);}finally{if(!signal.aborted)setBusy(false);}
  }
  async function firstPayment(){
    if(!api.current||!scope.current||scope.current.signal.aborted||!session?.signedIn||!subscription||subscription.state!=='enrolled'||terms?.trialDays!==0||!checkout||checkout.status!=='prepared'||paymentAttempted.current||paymentStarted||busy)return;
    if(Date.parse(checkout.expiresAt)<=Date.now()){setCheckoutExpired(true);setError('This checkout expired. No new payment was submitted. You can still check an existing subscription.');return;}
    const signal=scope.current.signal;paymentAttempted.current=true;setBusy(true);setError('');setPaymentStarted(true);window.sessionStorage.setItem(key('payment-started'),'yes');
    try{const next=await api.current.start(subscription.id,terms.termsHash,signal);if(signal.aborted)return;setSubscription(next);await readCheckout(signal,true);if(signal.aborted)return;const current=await api.current.subscription(subscription.id,signal);if(!signal.aborted)setSubscription(current);}
    catch{if(!signal.aborted)setError(problem);}finally{if(!signal.aborted)setBusy(false);}
  }
  async function check(){if(!scope.current||scope.current.signal.aborted||!api.current||busy||(!subscription&&setup?.canCheckStatus===false))return;const signal=scope.current.signal;setBusy(true);
    try{const restored=await restoreSubscription(signal);if(signal.aborted)return;
      if(restored){await readCheckout(signal,true);if(signal.aborted)return;const current=await api.current.subscription(restored.id,signal);if(!signal.aborted){setSubscription(current);if(current.state!=='enrolled'||!paymentAttempted.current)setError('');}}
      else if(setupId.current)await readSetup(signal);
      else{const s=await api.current.session(signal);if(signal.aborted)return;setSession(s);if(s.setupId){setupId.current=s.setupId;await readSetup(signal);}}
    }catch{if(!signal.aborted)setError(problem);}finally{if(!signal.aborted)setBusy(false);}
  }
  const portalStore=terms?.storeId||subscription?.storeId;
  const currentStep = !session?.signedIn ? 1 : !subscription && setup?.status !== 'succeeded' ? 2 : !subscription ? 3 : subscription.state === 'active' || subscription.state === 'trialing' ? 5 : 4;
  return <div className="shopper-checkout"><header className="shopper-header"><Brand/><span>Customer subscription</span></header><main className="shopper-main">
    <div className="shopper-heading">
      <span className="eyebrow">RECURRING SUBSCRIPTION</span>
      <h1>{terms?.title||'Set up your subscription'}</h1>
      <p className="muted">{terms ? `${money(Number(terms.grossMinor))} USD · ${terms.cadence}` : 'Sign in, verify your recurring terms, save a card with no charge, and confirm enrollment.'}</p>
    </div>
    {!loading && <ol className="shopper-steps" aria-label="Enrollment steps">
      <li className={`shopper-step ${currentStep > 1 ? 'is-done' : 'is-active'}`}><span className="shopper-step-num">{currentStep > 1 ? '✓' : '1'}</span>Sign in</li>
      <li className={`shopper-step ${currentStep > 2 ? 'is-done' : currentStep === 2 ? 'is-active' : ''}`}><span className="shopper-step-num">{currentStep > 2 ? '✓' : '2'}</span>Save card</li>
      <li className={`shopper-step ${currentStep > 3 ? 'is-done' : currentStep === 3 ? 'is-active' : ''}`}><span className="shopper-step-num">{currentStep > 3 ? '✓' : '3'}</span>Enroll</li>
      <li className={`shopper-step ${currentStep > 4 ? 'is-done' : currentStep === 4 ? 'is-active' : ''}`}><span className="shopper-step-num">{currentStep > 4 ? '✓' : '4'}</span>First payment</li>
    </ol>}
    {loading?<section className="panel shopper-content"><Loading text="Checking the current subscription and customer access…"/></section>:<div className={terms ? 'shopper-columns' : ''}>
    <section className="panel shopper-content">
      {logoutAvailable&&<div className="shopper-actions"><button className="button small" disabled={busy} onClick={()=>void signOut()}>Sign out</button> <span className="fine-print">Signing out does not cancel a subscription.</span></div>}
      {offerRequired&&!setupStarted&&!enrollmentStarted&&!paymentStarted&&!subscription&&<div className="shopper-section-card"><p>A subscription offer needs its own server-priced, subscription-bound checkout with a fresh tax and shipping quote, even without a discount. Preparing it does not charge, save a card or enroll you; the original cart remains unchanged.</p><button className="button primary" disabled={busy||!api.current} onClick={()=>void prepareOffer()}>Prepare published offer checkout — no charge</button></div>}
      {error&&<Notice error>{error}</Notice>}{!session?.signedIn?<div className="shopper-section-card">
        <span className="eyebrow">STEP 1 · CUSTOMER ACCOUNT</span>
        <h2>Sign in to bind your subscription</h2>
        {logoutAvailable&&<p>The existing customer session could not be verified for this checkout. Sign out before continuing.</p>}
        <p className="muted">Sign in with Whop to bind your subscription to your verified customer account.</p>
        <button className="button primary" disabled={busy||!session} onClick={()=>void signIn()}>Sign in with Whop</button>
      </div>:<>
        {terms&&<>
          {terms.trialDays>0&&<Notice>{terms.trialDays}-day free trial. No payment or paid order is created during the trial. Your first real saved-card charge is scheduled after the trial, with fresh verified pricing.</Notice>}
          {!subscription&&<div className="shopper-section-card">
            <span className="eyebrow">STEP 2 · TERMS &amp; AUTHORIZATION</span>
            <h2>Review and accept recurring terms</h2>
            <label className="shopper-consent-card"><input type="checkbox" checked={accepted} disabled={busy||setupStarted} onChange={e=>setAccepted(e.target.checked)}/><span>I accept these recurring subscription terms.</span></label>
            <label className="shopper-consent-card"><input type="checkbox" checked={future} disabled={busy||setupStarted} onChange={e=>setFuture(e.target.checked)}/><span>Save my payment method and authorize the agreed future off-session renewal charges.</span></label>
          </div>}
          {showSetupCard&&<div className="shopper-section-card">
            <span className="eyebrow">STEP 2 · PAYMENT METHOD</span>
            <h2>Save your card</h2>
            <p className="muted">Enter your card details directly below (previously saved Whop wallet cards cannot be submitted for new recurring setups). This step does not charge the first payment.</p>
            {storedMethodSelected&&<Notice error>A previously saved Whop card is selected. Click the Card option below and enter your card number, expiry, and CVC directly to enable Save card.</Notice>}
            <div className="shopper-sdk-box"><div ref={emailNode}/><div ref={setupNode}/><div ref={setupBrand}/></div>
            <button className="button primary shopper-pay" disabled={busy||checkoutExpired||!ready||!complete||storedMethodSelected} onClick={()=>void saveMethod()}>Save card — no charge</button>
          </div>}
          {setup&&setup.termsHash!==terms.termsHash&&<Notice error>The recurring terms changed after this card setup. Contact the merchant; these new terms have not been accepted.</Notice>}
          {setup&&<Notice>Saved-card setup: {setup.status}. Only provider-verified success permits enrollment.</Notice>}
          {setup&&setupFailureMessage(setup)&&<Notice error>{setupFailureMessage(setup)}</Notice>}
          {!subscription&&setup?.status==='succeeded'&&<div className="shopper-section-card">
            <span className="eyebrow">STEP 3 · ENROLLMENT</span>
            <h2>Complete your enrollment</h2>
            <p className="muted">Enrolling records your verified card and recurring terms. No payment is charged until the next step.</p>
            <button className="button primary shopper-pay" disabled={busy||!accepted||!future||enrollmentStarted||checkoutExpired||setup.termsHash!==terms.termsHash} onClick={()=>void enroll()}>Enroll with these terms</button>
          </div>}
          {subscription&&<>
            {(subscription.state==='active'||subscription.state==='trialing')&&<div className="shopper-success-banner" role="status"><span className="shopper-success-icon" aria-hidden="true">✓</span><div><strong>{subscription.state==='trialing'?'Subscription trial active':'Subscription active'}</strong><p>{subscription.nextRenewalAt?`Your subscription is verified. Next renewal is scheduled for ${new Date(subscription.nextRenewalAt).toLocaleDateString()}.`:'Your subscription is verified and ready to manage in the customer portal.'}</p></div></div>}
            {subscription.state==='trialing'&&<Notice>Trial active — no charge now{subscription.trialEndsAt?` · Ends ${new Date(subscription.trialEndsAt).toLocaleDateString()}`:''}. Saving a card is consent for the first real post-trial charge, not a purchase today.</Notice>}
            <Notice>Subscription status: {subscription.state}{subscription.nextRenewalAt?` · Next renewal ${new Date(subscription.nextRenewalAt).toLocaleDateString()}`:''}</Notice>
            {showFirstPayment&&<div className="shopper-section-card">
              <span className="eyebrow">STEP 4 · FIRST PAYMENT</span>
              <h2>Confirm the first payment</h2>
              <p className="muted">This charges the same verified card saved above, using the agreed checkout total and billing details. Saving the card and enrolling do not charge this first payment.</p>
              <button className="button primary shopper-pay" disabled={busy} onClick={()=>void firstPayment()}>Confirm {money(Number(terms.grossMinor))} USD first payment</button>
            </div>}
            {subscription.state==='enrolled'&&checkout?.status==='succeeded'&&<p>No new card payment is permitted for an already-paid checkout. Contact the merchant to reconcile this enrollment.</p>}
          </>}
        </>}
        {subscription&&!terms&&<><Notice>Subscription status: {subscription.state}{subscription.nextRenewalAt?` · Next renewal ${new Date(subscription.nextRenewalAt).toLocaleDateString()}`:''}</Notice><p>Existing subscription status remains available without preparing another checkout or accepting new terms.</p></>}
        {checkoutExpired&&<Notice>The initial checkout window ended. No new first payment is permitted. Existing subscription status can still be checked.</Notice>}
        {(setupStarted||enrollmentStarted||paymentStarted||subscription)&&<div className="shopper-actions">
          <button className="button" disabled={busy||(!subscription&&setup?.canCheckStatus===false)} onClick={()=>void check()}>Check this enrollment’s status</button>
          {subscription&&session?.signedIn&&!busy&&portalStore&&<a className="button primary" href={`/customer-portal/${portalStore}`} referrerPolicy="no-referrer">Manage my subscription</a>}
        </div>}
        {(setupStarted||enrollmentStarted||paymentStarted||subscription)&&<p className="fine-print">An uncertain submission is checked read-only, never automatically charged again.</p>}
      </>}
    </section>
    {terms && <aside className="panel shopper-summary" aria-label="Recurring subscription summary">
      <span className="eyebrow">VERIFIED RECURRING TERMS</span>
      <h2>{terms.title}</h2>
      <div className="shopper-actions">
        <Badge tone="blue">{terms.cadence}</Badge>
        {terms.discountPercent > 0 && <Badge tone="good">{terms.discountPercent}% discount</Badge>}
        {terms.trialDays > 0 && <Badge tone="good">{terms.trialDays}-day free trial</Badge>}
      </div>
      <dl className="shopper-totals">
        <div><dt>Quantity</dt><dd>{terms.quantity}</dd></div>
        <div><dt>Shipping</dt><dd>{money(Number(terms.shippingMinor))}</dd></div>
        <div><dt>Tax</dt><dd>{money(Number(terms.taxMinor))}</dd></div>
        <div className="shopper-total"><dt>Total · USD</dt><dd>{money(Number(terms.grossMinor))}</dd></div>
      </dl>
      {terms.discountPercent>0&&<p className="fine-print">{terms.discountPercent}% discount, rounded once on the merchandise total (quantity {terms.quantity}).</p>}
      <p className="fine-print">{money(Number(terms.grossMinor))} USD · {terms.cadence}. Includes tax {money(Number(terms.taxMinor))} and shipping {money(Number(terms.shippingMinor))}.</p>
      {terms.deliveryPolicy&&<p className="fine-print">Requested dispatch is {terms.deliveryPolicy.leadDays} days after each scheduled renewal. This is not a promised arrival date. Future unsubmitted dispatch dates and shipping addresses can be managed through the portal; changed totals must be explicitly accepted before a charge.</p>}
      <div className="shopper-trust-row">
        <span className="shopper-trust-chip">Verified recurring total</span>
        <span className="shopper-trust-chip">No silent price hikes</span>
        <span className="shopper-trust-chip">Portal self-service</span>
      </div>
      <p className="fine-print">Each charge uses the agreed saved card and the merchant’s verified total. Changed tax or shipping totals require new consent; they are not silently collected. No catch-up charges or failed-payment retries. Cancel future renewals through the customer portal.</p>
    </aside>}
    </div>}</main><footer className="shopper-footer">Powered by Mulch · Card saving, enrollment, and first payment are verified separately.</footer></div>;
}
