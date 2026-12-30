import * as React from 'react';
import { createCustomerPortalClient, customerPortalPolicy, CustomerPortalError, readCustomerPortalAccessFragment } from '../lib/customer-portal';
import type { PendingPortalAction, PortalAction, PortalAddress, PortalDelivery, PortalDeliveryAddress, PortalDeliveryProposal, PortalPaymentMethodSetup, PortalPaymentMethodStatus, PortalSession, PortalSubscription, PortalTransport } from '../lib/customer-portal';
import { Badge, Brand, Field, Notice, Panel } from '../components/UI';
import { CustomerAddressFields } from '../components/CustomerAddressFields';
import { customerCountryName } from '../lib/address-options';
import type { Requester } from '../lib/api';
import { mountSubscriptionSetup } from '../lib/customer-subscription-enrollment';
import { continueShopperPayment } from '../lib/shopper-checkout';
import type { ShopperCard } from '../lib/shopper-checkout';

const blankAddress: PortalAddress = { name: '', line1: '', line2: '', city: '', region: '', postalCode: '', country: 'US' };
const errorText = (error: unknown) => error instanceof CustomerPortalError ? error.message : 'The operation could not be confirmed. Keep the same action request; do not submit a duplicate.';
function formatPortalDate(iso: string | null | undefined) {
  if (!iso) return 'Not verified';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return iso;
  return new Date(parsed).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }) + ' UTC';
}

/** Mount at /customer-portal/:storeId, outside merchant dashboard auth. No email or
 * membership ID input is an authorization mechanism. Capabilities live in memory,
 * never URL queries, cookies, localStorage, telemetry or native billing links. */
export function CustomerPortal({ storeId, transport = fetch, customerSignInCsrf }: { storeId: string; transport?: PortalTransport; customerSignInCsrf?: string }) {
  const client = React.useMemo(() => createCustomerPortalClient(storeId, transport), [storeId, transport]);
  const identity = React.useRef({ storeId, client, generation: 0 });
  if (identity.current.storeId !== storeId || identity.current.client !== client) identity.current = { storeId, client, generation: identity.current.generation + 1 };
  const [access, setAccess] = React.useState(() => typeof window === 'undefined' ? '' : readCustomerPortalAccessFragment(window.location));
  const [accepted, setAccepted] = React.useState(false);
  const [loaded, setLoaded] = React.useState<{ storeId: string; client: typeof client; session: PortalSession; subscriptions: PortalSubscription[]; nativeVerified: boolean } | null>(null);
  const [customerSignIn, setCustomerSignIn] = React.useState<{ storeId: string; client: typeof client; csrfToken: string; expiresAt: string } | null>(null);
  const [selected, setSelected] = React.useState('');
  const [deliveries, setDeliveries] = React.useState<PortalDelivery[]>([]);
  const [paymentMethod, setPaymentMethod] = React.useState<PortalPaymentMethodStatus | null>(null);
  const [pending, setPending] = React.useState<PendingPortalAction | null>(null);
  const [action, setAction] = React.useState<PortalAction | null>(null);
  const [confirmed, setConfirmed] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [message, setMessage] = React.useState('');
  const accessStore = React.useRef(storeId);
  const display = loaded?.storeId === storeId && loaded.client === client ? loaded : null;
  const subscription = display?.subscriptions.find(value => value.id === selected);
  const bound = () => ({ ...identity.current });
  const current = (scope: ReturnType<typeof bound>) => scope.storeId === identity.current.storeId && scope.client === identity.current.client && scope.generation === identity.current.generation;
  const signInCsrf = customerSignInCsrf || (customerSignIn?.storeId === storeId && customerSignIn.client === client
    && Date.parse(customerSignIn.expiresAt) > Date.now() ? customerSignIn.csrfToken : '');

  React.useEffect(() => {
    // Remove the secret BEFORE sending any network requests. StrictMode does not
    // automatically consume a single-use access link: exchange is user-triggered.
    if (accessStore.current !== storeId) {
      accessStore.current = storeId;
      setAccess(typeof window === 'undefined' ? '' : readCustomerPortalAccessFragment(window.location));
      setAccepted(false);
    }
    // SDK redirects may carry native setup metadata. It is never authorization
    // or completion proof; durable same-buyer status is read instead.
    if (typeof window !== 'undefined' && (window.location.hash || window.location.search)) window.history.replaceState(null, '', window.location.pathname);
    setLoaded(null); setSelected(''); setDeliveries([]); setPaymentMethod(null); setPending(null); setAction(null); setConfirmed(false); setError(''); setMessage(''); setBusy(false);
    setCustomerSignIn(null);
    const scope = bound();
    if (!customerSignInCsrf) void client.signInSession().then(value => {
      if (current(scope) && value.authenticated) setCustomerSignIn({ storeId, client, csrfToken: value.csrfToken, expiresAt: value.expiresAt });
    }).catch(() => { /* Owner-issued links remain usable without a current Whop session. */ });
    return () => { identity.current.generation++; };
  }, [storeId, client, customerSignInCsrf]);

  async function enter(signIn = false) {
    if (!accepted || busy || (signIn ? !signInCsrf : !access)) return;
    const scope = bound(); setBusy(true); setError('');
    try {
      const session = signIn ? await client.signIn(signInCsrf) : await client.exchange(access);
      if (!current(scope)) return;
      setAccess('');
      // Keep an established session if the list read fails, allowing safe refresh.
      setLoaded({ storeId, client, session, subscriptions: [], nativeVerified: false });
      const data = await client.subscriptions(session);
      if (current(scope)) setLoaded({ storeId, client, session, ...data });
    } catch (err) { if (current(scope)) setError(errorText(err)); }
    finally { if (current(scope)) setBusy(false); }
  }
  async function startSignIn() {
    if (!accepted || busy) return;
    const scope = bound(); setBusy(true); setError('');
    try {
      const authorizeUrl = await client.startSignIn(true);
      if (current(scope)) window.location.assign(authorizeUrl);
    } catch (err) { if (current(scope)) setError(errorText(err)); }
    finally { if (current(scope)) setBusy(false); }
  }
  async function reload() {
    if (!display || busy) return;
    const scope = bound(); setBusy(true); setError('');
    try {
      const data = await client.subscriptions(display.session);
      if (current(scope)) { setLoaded({ ...display, ...data }); setConfirmed(false); }
      if (selected) {
        const method = await client.paymentMethodStatus(display.session, selected);
        if (current(scope)) setPaymentMethod(method);
        if (data.subscriptions.find(value => value.id === selected)?.capabilities.delivery) {
          const deliveries = await client.deliveries(display.session, selected);
          if (current(scope)) setDeliveries(deliveries.deliveries);
        }
      }
    } catch (err) { if (current(scope)) setError(errorText(err)); }
    finally { if (current(scope)) setBusy(false); }
  }
  async function choose(value: PortalSubscription) {
    if (!display || busy || pending) return;
    const scope = bound(); setSelected(value.id); setDeliveries([]); setPaymentMethod(null); setConfirmed(false); setError('');
    setBusy(true);
    try {
      const status = await client.paymentMethodStatus(display.session, value.id); if (current(scope)) setPaymentMethod(status);
      if (value.capabilities.delivery) {
        const data = await client.deliveries(display.session, value.id); if (current(scope)) setDeliveries(data.deliveries);
      }
    }
    catch (err) { if (current(scope)) setError(errorText(err)); }
    finally { if (current(scope)) setBusy(false); }
  }
  async function consentToMethod() {
    if (!display || !subscription || busy || pending || !signInCsrf || !paymentMethod?.consentAvailable) return;
    const scope = bound(); setBusy(true); setError('');
    try {
      const url = await client.beginPaymentMethodConsent(display.session, subscription.id, signInCsrf, true);
      if (current(scope)) window.location.assign(url);
    } catch (err) { if (current(scope)) setError(errorText(err)); }
    finally { if (current(scope)) setBusy(false); }
  }
  async function reviewRetentionOffer() {
    if (!display || !subscription || busy || pending || !signInCsrf) return;
    const scope = bound(); setBusy(true); setError(''); setMessage('');
    try {
      const url = await client.createRetentionIntent(subscription.id, signInCsrf, crypto.randomUUID());
      if (current(scope)) window.location.assign(url);
    } catch (err) { if (current(scope)) { setError(errorText(err)); if (typeof window !== 'undefined') window.scrollTo?.({ top: 0, behavior: 'smooth' }); } }
    finally { if (current(scope)) setBusy(false); }
  }
  async function methodOperation(input: { requestId: string; confirmationToken: string; expectedVersion: number; accepted: boolean } | string): Promise<PortalPaymentMethodSetup> {
    if (!display || !subscription || busy || pending || !signInCsrf) throw new CustomerPortalError('portal_unauthorized', 401);
    const scope = bound(); setBusy(true); setError('');
    try {
      const result = typeof input === 'string'
        ? await client.completePaymentMethodSetup(display.session, subscription.id, signInCsrf, input)
        : await client.createPaymentMethodSetup(display.session, subscription.id, signInCsrf, input);
      if (!current(scope)) throw new CustomerPortalError('portal_unauthorized', 401);
      return result;
    } finally { if (current(scope)) setBusy(false); }
  }
  async function submit(next: PendingPortalAction) {
    if (!display || busy) return;
    const scope = bound(); setPending(next); setBusy(true); setError(''); setMessage('');
    try {
      const result = await client.perform(display.session, next);
      if (!current(scope)) return;
      setAction(result);
      if (result.state === 'succeeded' || result.state === 'rejected') {
        setPending(null); setConfirmed(false);
        if (result.result?.subscription) setLoaded({ ...display, subscriptions: display.subscriptions.map(value => value.id === result.result?.subscription?.id ? result.result.subscription : value) });
        if (result.result?.delivery) setDeliveries(values => values.map(value => value.id === result.result?.delivery?.id ? result.result.delivery : value));
        setMessage(result.state === 'succeeded' ? 'The subscription action was confirmed.' : 'The action was rejected before provider submission.');
      }
    } catch (err) {
      if (current(scope)) {
        setError(errorText(err));
        // Only explicit pre-submission errors permit correction/new requests.
        // Network/503/unresolved/idempotency conflicts retain the original command.
        if (err instanceof CustomerPortalError && ([400, 401, 403, 404].includes(err.status)
          || ['portal_action_unsupported', 'portal_delivery_immutable', 'portal_delivery_version_conflict', 'portal_delivery_pricing_required'].includes(err.code))) {
          setPending(null); setAction(null); setConfirmed(false);
        }
      }
    }
    finally { if (current(scope)) setBusy(false); }
  }
  async function check() {
    if (!display || busy || !pending) return;
    // If the first response was lost, replay EXACT command/request ID. The server
    // returns its durable state and never submits a second provider call.
    if (!action) return submit(pending);
    const scope = bound(); setBusy(true); setError('');
    try {
      const result = await client.action(display.session, action.id);
      if (!current(scope)) return;
      setAction(result);
      if (result.state === 'succeeded' || result.state === 'rejected') {
        setPending(null); setConfirmed(false); setMessage(result.state === 'succeeded' ? 'This action is confirmed. Refresh the subscription details.' : 'This action was rejected before provider submission.');
      }
    } catch (err) { if (current(scope)) setError(errorText(err)); }
    finally { if (current(scope)) setBusy(false); }
  }
  async function leave() {
    if (!display || busy) return;
    const scope = bound(); setBusy(true);
    try { await client.logout(display.session); if (current(scope)) { setLoaded(null); setPending(null); setAction(null); setDeliveries([]); setAccepted(false); setMessage('Portal access ended. Confirm access again with your customer sign-in or a new owner-issued link.'); } }
    catch (err) { if (current(scope)) setError(errorText(err)); }
    finally { if (current(scope)) setBusy(false); }
  }
  return <div className="shopper-checkout">
    <header className="shopper-header"><Brand /><span>Customer subscription portal</span></header>
    <main className="shopper-main shopper-main-narrow stack">
      <div className="shopper-heading">
        <span className="eyebrow">SUBSCRIPTION MANAGEMENT</span>
        <h1>Customer subscription portal</h1>
        <p className="muted">Manage future renewals and eligible deliveries. No self-service refunds are available; contact your merchant about refund requests.</p>
      </div>
      {error && <Notice error>{error}</Notice>}{message && <Notice>{message}</Notice>}
      {!display ? <Panel title="Secure customer access">
        <p>Use your current verified Whop customer sign-in or a short-lived, single-use access link issued by the store owner. An email address or membership ID alone cannot authorize access.</p>
        <p className="muted">Portal access is valid for up to one hour and held only in this page. After refreshing, confirm access again using your current customer sign-in or a new owner-issued link.</p>
        <label className="shopper-consent-card"><input type="checkbox" checked={accepted} onChange={event => setAccepted(event.target.checked)} /><span>I authorize this portal to show and manage my store-bound subscriptions under policy {customerPortalPolicy}.</span></label>
        <div className="shopper-actions"><button type="button" className="button primary" disabled={!access || !accepted || busy} onClick={() => { void enter(); }}>Open my subscriptions</button>
          {signInCsrf ? <button type="button" className="button primary" disabled={!accepted || busy} onClick={() => { void enter(true); }}>Use verified customer sign-in</button>
            : <button type="button" className="button primary" disabled={!accepted || busy} onClick={() => { void startSignIn(); }}>Sign in with Whop</button>}</div>
        {!access && !signInCsrf && <Notice>Sign in with the Whop account used for this store’s subscription. No new purchase or checkout is required. A store-owner access link is also supported.</Notice>}
      </Panel> : <>
        <Panel title="Your subscriptions" action={<div className="row"><button type="button" className="button small" disabled={busy} onClick={() => { void reload(); }}>Refresh</button><button type="button" className="button small" disabled={busy} onClick={() => { void leave(); }}>End access</button></div>}>
          <p className="fine-print">Access expires {formatPortalDate(display.session.expiresAt)}. Subscription details are checked against this store’s saved records.</p>
          {display.subscriptions.length === 0 && <p>No store-bound subscriptions were returned for this customer.</p>}
          {display.subscriptions.map(value => <div className={`shopper-sub-row ${selected === value.id ? 'is-selected' : ''}`} key={value.id}>
            <div>
              <strong>{value.title}</strong>
              <div className="shopper-actions" style={{ margin: '6px 0 0' }}>
                <Badge tone={value.status === 'active' ? 'good' : 'warn'}>{value.status}</Badge>
                <span className="fine-print">{value.paused ? 'Billing paused' : value.cancelAtPeriodEnd ? 'Cancels at period end' : 'Recurring billing'}</span>
              </div>
            </div>
            <button type="button" className={`button small ${selected === value.id ? 'primary' : ''}`} disabled={busy || !!pending} onClick={() => { void choose(value); }}>Manage</button>
          </div>)}
        </Panel>
        {pending && <Notice>Action outcome must be checked before any new action. Request {pending.requestId}; state {action?.state || 'response not received'}. No duplicate financial action will be submitted.
          <button type="button" className="button small" disabled={busy} onClick={() => { void check(); }}>Check same action</button></Notice>}
        {subscription && <Panel title={subscription.title}>
          <div className="shopper-meta-grid">
            <div className="shopper-meta-item"><span>Status</span><strong>{subscription.status}</strong></div>
            <div className="shopper-meta-item"><span>Billing</span><strong>{subscription.paused ? 'Paused' : subscription.cancelAtPeriodEnd ? 'Cancels at period end' : 'Recurring'}</strong></div>
            <div className="shopper-meta-item"><span>Current paid period ends</span><strong>{formatPortalDate(subscription.currentPeriodEnd)}</strong></div>
          </div>
          <p className="fine-print">Cancellation stops future renewals at the end of this period; it does not refund paid orders. Pause stops future payment collection until resumed; it does not change billed shipments or create a refund.</p>
          <CustomerPortalPaymentMethodControls key={subscription.id} status={paymentMethod} disabled={busy || !!pending || !signInCsrf}
            onConsent={() => { void consentToMethod(); }} onCreate={methodOperation} onComplete={methodOperation} />
          <section className="shopper-section-card">
            <div className="shopper-section-head">
              <h3>Subscription actions</h3>
              {subscription.cancelAtPeriodEnd && <Badge tone="warn">Cancels at period end</Badge>}
            </div>
            {subscription.pauseReason && <Notice>{subscription.pauseReason}</Notice>}
            {signInCsrf && subscription.capabilities.cancelAtPeriodEnd && !subscription.cancelAtPeriodEnd && !subscription.paused && <div className="shopper-retention-callout">
              <div>
                <strong>Considering canceling? Review an exclusive retention offer</strong>
                <p>Check whether a one-cycle discount is available for your next renewal — zero charge today and no change to later cycles.</p>
              </div>
              <button type="button" className="button shopper-retention-btn" disabled={busy || !!pending} onClick={() => { void reviewRetentionOffer(); }}>Review retention offer</button>
            </div>}
            <label className="shopper-consent-card"><input type="checkbox" disabled={busy || !!pending} checked={confirmed} onChange={event => setConfirmed(event.target.checked)} /><span>I confirm the selected subscription action and understand it affects future billing.</span></label>
            <div className="shopper-actions">{(['cancel', 'pause', 'resume'] as const).map(type => <button key={type} type="button" className={`button ${type === 'cancel' ? 'danger' : ''}`} disabled={busy || !!pending || !confirmed || !(type === 'cancel' ? subscription.capabilities.cancelAtPeriodEnd && !subscription.cancelAtPeriodEnd : type === 'pause' ? subscription.capabilities.pause && !subscription.paused : subscription.capabilities.resume && subscription.paused)}
              onClick={() => { setAction(null); void submit({ subscriptionId: subscription.id, type, requestId: crypto.randomUUID(), confirmed: true }); }}>{type === 'cancel' ? 'Cancel at period end' : type === 'pause' ? 'Pause billing' : 'Resume billing'}</button>)}</div>
          </section>
          {subscription.capabilities.delivery && <section className="shopper-section-card">
            <div className="shopper-section-head">
              <h3>Delivery management</h3>
              <Badge tone="blue">{deliveries.length} {deliveries.length === 1 ? 'delivery' : 'deliveries'}</Badge>
            </div>
            <p className="fine-print">Billed, past, paid and Shopify-order-bound deliveries are immutable. Eligible future fulfillment dates can be changed without moving billing cadence or changing accepted totals.</p>
            {deliveries.length === 0 && <p className="muted">No deliveries were returned.</p>}
            {!deliveries.some(value=>value.editable)&&<CustomerPortalDeliverySchedule key={subscription.id} disabled={busy||!!pending} onSchedule={async input=>{
              const scope=bound();const result=await client.scheduleDelivery(display.session,subscription.id,input);
              if(!current(scope))throw new CustomerPortalError('portal_unauthorized',401);
              if(result.chargePerformed!==false||result.nativeVerified!==false||result.delivery.subscriptionId!==subscription.id)throw new CustomerPortalError('portal_unavailable',503);
              setDeliveries(values=>[...values.filter(value=>value.id!==result.delivery.id),result.delivery]);return result.delivery;
            }}/ >}
            {deliveries.map(value => <CustomerPortalDelivery key={`${value.id}:${value.version}`} delivery={value} disabled={busy || !!pending}
              onQuote={async input => { const scope=bound(); const proposal=await client.quoteDelivery(display.session,subscription.id,value.id,input);
                if (!current(scope)) throw new CustomerPortalError('portal_unauthorized',401); return proposal; }}
              onSubmit={update => { setAction(null); void submit({ subscriptionId: subscription.id, deliveryId: value.id, type: 'delivery', requestId: crypto.randomUUID(), expectedVersion: value.version, ...update, confirmed: true }); }} />)}
          </section>}
        </Panel>}
      </>}
    </main>
    <footer className="shopper-footer">Powered by Mulch · Subscription changes apply only to future unsubmitted renewals.</footer>
  </div>;
}

export function CustomerPortalDeliverySchedule({disabled,onSchedule}:{disabled:boolean;
  onSchedule:(input:{requestId:string;confirmed:true;deliveryAt:string})=>Promise<PortalDelivery>}){
  const [date,setDate]=React.useState(''),[confirmed,setConfirmed]=React.useState(false),[working,setWorking]=React.useState(false),[error,setError]=React.useState('');
  const command=React.useRef<{requestId:string;confirmed:true;deliveryAt:string}|null>(null);
  const mounted=React.useRef(true);React.useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;};},[]);
  async function save(){if(disabled||working)return;
    if(!command.current){const parsed=new Date(`${date}:00Z`);if(!confirmed||!Number.isFinite(parsed.getTime())||parsed.getTime()<=Date.now())return;
      command.current={requestId:crypto.randomUUID(),confirmed:true,deliveryAt:parsed.toISOString()};}
    setWorking(true);setError('');try{await onSchedule(command.current);}catch(err){if(mounted.current)setError(errorText(err));}
    finally{if(mounted.current)setWorking(false);}}
  return <section className="shopper-offer-card form-stack"><h4>Schedule the next eligible dispatch</h4>
    <p className="muted">Choose an explicit future dispatch date. The current saved shipping address and accepted totals are retained. Billing cadence does not imply a delivery date or promised arrival.</p>
    {error&&<Notice error>{error}</Notice>}<Field label="Requested dispatch date and time (UTC)"><input type="datetime-local" value={date} disabled={disabled||working||!!command.current} onChange={event=>{setDate(event.target.value);setConfirmed(false);}}/></Field>
    <label className="shopper-consent-card"><input type="checkbox" disabled={disabled||working||!!command.current} checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}/><span>I explicitly request this date for the next unsubmitted renewal only. No charge occurs now.</span></label>
    {command.current&&<p>A scheduling response was not confirmed. Check the same date; do not start a different request.</p>}
    <div className="shopper-actions"><button type="button" className="button primary" disabled={disabled||working||(!command.current&&(!confirmed||!date))} onClick={()=>{void save();}}>{command.current?'Check same requested date':'Schedule future dispatch'}</button></div>
  </section>;
}

export function CustomerPortalDelivery({ delivery, disabled, onSubmit, onQuote }: { delivery: PortalDelivery; disabled: boolean;
  onSubmit: (value: { address?: PortalAddress; deliveryAt?: string; proposalId?: string; acceptedTotalMinor?: string; acceptedQuoteHash?: string }) => void;
  onQuote?: (input: { requestId:string;expectedVersion:number;address:PortalDeliveryAddress;deliveryAt:string }) => Promise<PortalDeliveryProposal> }) {
  const [address, setAddress] = React.useState<PortalAddress>(() => {
    if (delivery.address) return { ...blankAddress, ...delivery.address, country: delivery.address.country || delivery.addressSummary?.country || 'US' };
    return { ...blankAddress, country: delivery.addressSummary?.country || 'US' };
  });
  const [date, setDate] = React.useState(delivery.deliveryAt.slice(0, 16));
  const [confirm, setConfirm] = React.useState(false);
  const [changeAddress,setChangeAddress]=React.useState(!onQuote);
  const [proposal,setProposal]=React.useState<PortalDeliveryProposal|null>(null);
  const [working,setWorking]=React.useState(false),[error,setError]=React.useState('');
  const revision=React.useRef(0);
  React.useEffect(()=>()=>{revision.current++;},[]);
  const changed=()=>{revision.current++;setProposal(null);setConfirm(false);setError('');};
  const quoted=!!onQuote&&changeAddress;
  const money=(minor:string)=>{const digits=minor.padStart(3,'0');return `$${digits.slice(0,-2)}.${digits.slice(-2)}`;};
  async function quote(){
    if (!onQuote || disabled || working || !delivery.editable) return;
    const parsed=new Date(`${date}:00Z`);if(!Number.isFinite(parsed.getTime())||parsed.getTime()<=Date.now())return;
    const version=revision.current;setWorking(true);setError('');setProposal(null);setConfirm(false);
    try { const result=await onQuote({requestId:crypto.randomUUID(),expectedVersion:delivery.version,deliveryAt:parsed.toISOString(),
      address:{country:address.country,state:address.region||'',postal_code:address.postalCode,city:address.city,line1:address.line1,...(address.line2?{line2:address.line2}:{})}});
      if(version===revision.current)setProposal(result);
    }catch(err){if(version===revision.current)setError(errorText(err));}finally{setWorking(false);}
  }
  return <form className={`shopper-offer-card form-stack ${delivery.editable ? '' : 'is-immutable'}`} onSubmit={event => {
    event.preventDefault(); const parsed = new Date(`${date}:00Z`);
    if (!confirm || !delivery.editable || disabled || working) return;
    if(quoted){if(proposal&&Date.parse(proposal.expiresAt)>Date.now())onSubmit({proposalId:proposal.proposalId,
      acceptedTotalMinor:proposal.prices.grossMinor,acceptedQuoteHash:proposal.quoteHash});else setError('This address quote expired. Request a fresh quote.');}
    else if (Number.isFinite(parsed.getTime()) && parsed.getTime() > Date.now())
      onSubmit({ ...(!onQuote&&delivery.addressEditable!==false?{address}:{}), deliveryAt: parsed.toISOString() });
  }}>
    <div className="shopper-section-head">
      <h4>{formatPortalDate(delivery.deliveryAt)}</h4>
      <Badge tone={delivery.editable ? 'blue' : 'good'}>{delivery.state}{delivery.editable ? '' : ' · immutable'}</Badge>
    </div>
    {delivery.addressSummary&&<p className="fine-print">Saved shipping country: {customerCountryName(delivery.addressSummary.country)} ({delivery.addressSummary.country}). The full address is not disclosed.</p>}
    <p className="fine-print">This is a requested dispatch date, not a promised arrival date. Existing billed orders and renewal cadence remain unchanged.</p>
    {error&&<Notice error>{error}</Notice>}
    {delivery.addressEditable === false && <Notice>{delivery.addressReason || 'Address changes require fresh tax/shipping pricing and consent to changed totals. Only the future delivery date can change here.'}</Notice>}
    <fieldset disabled={disabled || working || !delivery.editable} style={{ border: 0, padding: 0 }}>
      {onQuote&&<label className="shopper-check"><input type="checkbox" disabled={delivery.addressEditable===false} checked={changeAddress}
        onChange={event=>{changed();setChangeAddress(event.target.checked);}}/>Change shipping address and review fresh shipping/tax totals</label>}
      <div className="shopper-fields">
        <div className="shopper-wide"><Field label="Delivery date and time (UTC)"><input required type="datetime-local" value={date} onChange={event => {changed();setDate(event.target.value);}} /></Field></div>
      </div>
      {(!onQuote||changeAddress)&&<CustomerAddressFields
        purpose="shipping"
        includeName={!onQuote}
        disabled={delivery.addressEditable === false}
        readOnly={delivery.addressEditable === false}
        value={{
          name: address.name || '',
          line1: address.line1,
          line2: address.line2 || '',
          city: address.city,
          region: address.region || '',
          postalCode: address.postalCode,
          country: address.country,
        }}
        onChange={next => {
          changed();
          setAddress({
            name: next.name || '',
            line1: next.line1,
            line2: next.line2 || '',
            city: next.city,
            region: next.region,
            postalCode: next.postalCode,
            country: next.country,
          });
        }}
      />}
      {quoted&&<div className="shopper-actions"><button className="button" type="button" disabled={working} onClick={()=>{void quote();}}>{working ? 'Calculating quote…' : 'Get address quote'}</button></div>}
      {proposal&&<div className="shopper-pricing-box">
        <div className="shopper-section-head">
          <span className="eyebrow">FRESH ADDRESS QUOTE</span>
          <Badge tone="good">No charge now</Badge>
        </div>
        <dl className="shopper-totals">
          <div><dt>Requested dispatch</dt><dd>{formatPortalDate(proposal.deliveryAt)}</dd></div>
          <div><dt>Shipping country</dt><dd>{customerCountryName(proposal.addressSummary.country)} ({proposal.addressSummary.country})</dd></div>
          <div><dt>Goods</dt><dd>{money(proposal.prices.goodsMinor)}</dd></div>
          <div><dt>Shipping</dt><dd>{money(proposal.prices.shippingMinor)}</dd></div>
          <div><dt>Tax ({proposal.prices.taxMode})</dt><dd>{money(proposal.prices.taxMinor)}</dd></div>
          <div className="shopper-total"><dt>Quoted next-renewal total</dt><dd>{money(proposal.prices.grossMinor)} USD</dd></div>
        </dl>
        <p className="fine-print">Quote expires {formatPortalDate(proposal.expiresAt)}. No payment is charged now.</p>
      </div>}
      <label className="shopper-consent-card"><input type="checkbox" disabled={quoted&&!proposal} checked={confirm} onChange={event => setConfirm(event.target.checked)} />
        <span>{quoted?'I accept this exact quoted total, shipping address and requested dispatch date for the next eligible renewal only.':'I confirm this future delivery change. Billing cadence, accepted totals and existing billed orders will not change.'}</span></label>
    </fieldset><div className="shopper-actions"><button className="button primary" type="submit" disabled={disabled || working || !delivery.editable || !confirm || (quoted&&!proposal)}>Update future delivery</button></div>
  </form>;
}

export function CustomerPortalPaymentMethodControls({ status, disabled, onConsent, onCreate, onComplete }: {
  status: PortalPaymentMethodStatus | null; disabled: boolean; onConsent: () => void;
  onCreate?: (input: { requestId: string; confirmationToken: string; expectedVersion: number; accepted: boolean }) => Promise<PortalPaymentMethodSetup>;
  onComplete?: (setupId: string) => Promise<PortalPaymentMethodSetup>;
}) {
  const [consent, setConsent] = React.useState(false);
  const authorized = status?.state === 'buyer_oauth_authorized_setup_unavailable';
  const canSetup = status?.setupCreationAvailable === true && !!onCreate && !!onComplete;
  const email = React.useRef<HTMLDivElement>(null), payment = React.useRef<HTMLDivElement>(null), branding = React.useRef<HTMLDivElement>(null);
  const card = React.useRef<ShopperCard | null>(null), abort = React.useRef<AbortController | null>(null);
  const [ready, setReady] = React.useState(false), [complete, setComplete] = React.useState(false), [storedMethodSelected, setStoredMethodSelected] = React.useState(false), [working, setWorking] = React.useState(false);
  const [error, setError] = React.useState(''), [setup, setSetup] = React.useState<PortalPaymentMethodSetup | null>(null);
  const command = React.useRef<{ requestId: string; confirmationToken: string; expectedVersion: number; accepted: boolean } | null>(null);
  const active = setup || status?.setup;
  const unresolved = !!command.current || (!!active && !['succeeded','canceled','conflict'].includes(active.state));
  React.useEffect(() => {
    const controller = new AbortController(); abort.current = controller; setReady(false); setComplete(false); setStoredMethodSelected(false);
    if (canSetup && email.current && payment.current && branding.current && status?.paymentAccountId && status.returnUrl) {
      void mountSubscriptionSetup(status.paymentAccountId, status.returnUrl, { email: email.current, payment: payment.current, branding: branding.current },
        { onReady: () => setReady(true), onComplete: setComplete, onStoredMethod: setStoredMethodSelected, onError: () => setError('Whop card setup is unavailable. No card was replaced.') }, controller.signal)
        .then(value => { if (!controller.signal.aborted) card.current = value; else value.destroy(); })
        .catch(() => { if (!controller.signal.aborted) setError('Whop card setup is unavailable. No card was replaced.'); });
    }
    return () => { controller.abort(); card.current?.destroy(); card.current = null; };
  }, [canSetup, status?.paymentAccountId, status?.returnUrl]);
  async function finish(value: PortalPaymentMethodSetup) {
    const signal = abort.current?.signal;
    if (!signal || signal.aborted) return;
    setSetup(value);
    // SDK output and redirect are never completion evidence. Only this scoped
    // server complete operation does a native GET and optimistic receipt commit.
    if (onComplete && !['succeeded','canceled','conflict'].includes(value.state)
      && !(value.state === 'requires_action' && value.clientSecret)) {
      value = await onComplete(value.setupId);
      if (signal.aborted) return;
      setSetup(value);
    }
    // Creation may have no secret: use the action first discovered by verified
    // GET. One SDK action per invocation; a rotated/repeated action remains on
    // this same intent for an explicit check, never an automatic polling loop.
    if (value.state === 'requires_action' && value.clientSecret) {
      await continueShopperPayment(value.clientSecret, signal);
      if (signal.aborted) return;
      if (onComplete) value = await onComplete(value.setupId);
    }
    if (!signal.aborted) { setSetup(value); if (['succeeded','canceled','conflict'].includes(value.state)) command.current = null; }
  }
  async function save(check = false) {
    if (disabled || working || !onCreate || !onComplete || !abort.current) return;
    const signal = abort.current.signal; setWorking(true); setError('');
    try {
      if (check && active) { await finish(await onComplete(active.setupId)); return; }
      if (!command.current) {
        if (!consent || !ready || !complete || storedMethodSelected || !card.current || status?.version === undefined) return;
        const result = await card.current.createConfirmationToken({});
        if (signal.aborted) return;
        if (result.type !== 'card') throw new CustomerPortalError('portal_method_unavailable', 503);
        command.current = { requestId: crypto.randomUUID(), confirmationToken: result.confirmationToken, expectedVersion: status.version, accepted: true };
      }
      await finish(await onCreate(command.current));
    } catch (err) { if (!signal.aborted) setError(errorText(err)); }
    finally { if (!signal.aborted) setWorking(false); }
  }
  const methodBadge = active?.state === 'succeeded'
    ? { tone: 'good' as const, label: `Verified · v${active.version}` }
    : canSetup
      ? { tone: 'blue' as const, label: 'Ready to replace' }
      : authorized
        ? { tone: 'blue' as const, label: 'Permission verified' }
        : { tone: 'warn' as const, label: 'Permission required' };
  return <section className="shopper-section-card">
    <div className="shopper-section-head">
      <h3>Saved payment method</h3>
      <Badge tone={methodBadge.tone}>{methodBadge.label}</Badge>
    </div>
    <p className="fine-print">A replacement applies only to future renewals not yet submitted. Original payments keep their original card identity. No payment is charged by card setup.</p>
    {!status?.replacementImplemented && <p className="muted">Replacing an existing subscription’s saved card is not available until the secure setup runtime is configured. The initial enrollment does not prove a replacement.</p>}
    {error && <Notice error>{error}</Notice>}
    {authorized && <Notice>Whop buyer permission was verified for this subscription. A new setup has not been created and your current saved method has not changed.</Notice>}
    {!authorized && !canSetup && <><p className="fine-print">Permission alone does not replace a card or charge you. Additional displayed OAuth permission: member:payment_methods:use (use your saved payment methods), alongside openid sign-in.</p>
      <label className="shopper-consent-card"><input type="checkbox" disabled={disabled || !status?.consentAvailable} checked={consent}
      onChange={event => setConsent(event.target.checked)} /><span>I authorize Whop buyer permission for a new saved method for this subscription’s future off-session charges. I understand no card is replaced now.</span></label>
      <button type="button" className="button" disabled={disabled || !status?.consentAvailable || !consent} onClick={onConsent}>Request Whop buyer permission</button></>}
    {canSetup && <><div className="shopper-sdk-box"><div ref={email} /><div ref={payment} />{storedMethodSelected && <Notice>Select the Card option and enter your replacement card details directly. Previously saved Whop cards cannot be submitted in this setup form.</Notice>}<div ref={branding} /></div>
      <label className="shopper-consent-card"><input type="checkbox" disabled={disabled || working || unresolved} checked={consent} onChange={event => setConsent(event.target.checked)} />
        <span>I explicitly authorize this new card for this subscription’s future recurring off-session charges under the existing accepted terms. Setup charges nothing and does not enroll a new subscription.</span></label>
      <button type="button" className="button primary" disabled={disabled || working || !ready || !complete || storedMethodSelected || !consent || unresolved || active?.state === 'succeeded'} onClick={() => { void save(); }}>Save replacement card</button></>}
    {active?.state === 'succeeded' && <><div className="shopper-success-banner" role="status"><span className="shopper-success-icon" aria-hidden="true">✓</span><div><strong>Replacement card verified</strong><p>Future unsubmitted renewals will use saved method version {active.version}. No charge was made today.</p></div></div><Notice>Native card setup and replacement were verified. Future unsubmitted renewals use method version {active.version}. Submitted payments are unchanged.</Notice></>}
    {(active?.state === 'canceled' || active?.state === 'conflict') && <Notice>The card was not replaced. Reload and reauthorize before starting another setup.</Notice>}
    {unresolved && <Notice>Card setup outcome is {active?.state || 'response not received'}. Do not start another setup. A redirect or buyer permission is not proof of replacement.
      <button type="button" className="button" disabled={disabled || working || !onComplete} onClick={() => { void save(true); }}>Check same card setup</button></Notice>}
  </section>;
}

/** Mount only within the parent's paid-owned Premium merchant gate. These are
 * executable link issue/revoke operations, not a settings draft or email send. */
export function CustomerPortalAccessLinks({ storeId, csrf, api }: { storeId: string; csrf: string; api: Requester }) {
  const [customerId, setCustomerId] = React.useState('');
  const [confirmed, setConfirmed] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [result, setResult] = React.useState<{ storeId: string; csrf: string; api: Requester; url: string; expiresAt: string } | null>(null);
  const [error, setError] = React.useState('');
  const [message, setMessage] = React.useState('');
  const scope = React.useRef({ storeId, csrf, api }); scope.current = { storeId, csrf, api };
  React.useEffect(() => { setCustomerId(''); setConfirmed(false); setResult(null); setError(''); setMessage(''); setBusy(false); }, [storeId, csrf, api]);
  async function perform(revoke: boolean) {
    if (!confirmed || busy || !customerId.trim()) return;
    const bound = scope.current; setBusy(true); setResult(null); setError(''); setMessage('');
    try {
      const value = await api<{ url?: string; expiresAt?: string; revoked?: boolean }>(`/api/stores/${encodeURIComponent(storeId)}/customer-portal/${revoke ? 'revoke' : 'access-links'}`,
        { method: 'POST', csrf, body: { customerId: customerId.trim(), confirmed: true, ...(revoke ? {} : { expiresMinutes: 15 }) } });
      if (scope.current.storeId !== bound.storeId || scope.current.csrf !== bound.csrf || scope.current.api !== bound.api) return;
      if (revoke) { if (value.revoked !== true) throw new Error(); setMessage('All current portal links and sessions for this customer were revoked.'); }
      else {
        const url = new URL(value.url || '');
        if (typeof window !== 'undefined' && url.origin !== window.location.origin) throw new Error();
        if (url.pathname !== `/customer-portal/${storeId}` || !readCustomerPortalAccessFragment(url) || !value.expiresAt) throw new Error();
        setResult({ storeId, csrf, api, url: url.href, expiresAt: value.expiresAt });
      }
      setConfirmed(false);
    } catch { if (scope.current.storeId === bound.storeId && scope.current.csrf === bound.csrf && scope.current.api === bound.api) setError('Customer ownership or the link operation could not be verified. No customer access or provider success is implied.'); }
    finally { if (scope.current.storeId === bound.storeId && scope.current.csrf === bound.csrf && scope.current.api === bound.api) setBusy(false); }
  }
  return <Panel title="Customer portal access">
    <p>Issue access only to an exact customer already verified by this store’s subscription adapter. Deliver the secret link to the intended customer using your approved channel. No message is sent automatically.</p>
    {error && <Notice error>{error}</Notice>}{message && <Notice>{message}</Notice>}
    <Field label="Verified store-bound customer ID"><input maxLength={200} value={customerId} disabled={busy} onChange={event => { setCustomerId(event.target.value); setResult(null); setConfirmed(false); }} /></Field>
    <label className="check-field"><input type="checkbox" checked={confirmed} disabled={busy} onChange={event => setConfirmed(event.target.checked)} />I confirm this is the intended customer and authorize the selected access operation.</label>
    <div className="row wrap"><button type="button" className="button" disabled={busy || !confirmed || !customerId.trim()} onClick={() => { void perform(false); }}>Issue single-use access link</button>
      <button type="button" className="button" disabled={busy || !confirmed || !customerId.trim()} onClick={() => { void perform(true); }}>Revoke customer portal access</button></div>
    {result?.storeId === storeId && result.csrf === csrf && result.api === api && <div><Field label={`Secret customer access link · expires ${result.expiresAt}`}><input readOnly value={result.url} /></Field><p>Keep this link private. It can be used once and does not contain a native provider token.</p></div>}
  </Panel>;
}
