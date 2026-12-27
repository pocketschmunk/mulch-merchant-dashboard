import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Brand, Field, Loading, Notice, money } from '../components/UI';
import { cleanShopperAddress, cleanShopperBilling, continueShopperPayment, createShopperApi, mountShopperCard, parseShopperCart, parseShopperRoute, parseShopperToken, shopperStatusCopy, shopperStoreEnabled, submitShopperPayment } from '../lib/shopper-checkout';
import type { ShopperAddress, ShopperApi, ShopperBilling, ShopperCard, ShopperCart, ShopperCheckout, ShopperRead, ShopperStatus, ShopperStore } from '../lib/shopper-checkout';
import { ShopperTrackingConsent } from '../components/ShopperTrackingConsent';
import { createShopperTrackingConsent, shopperTrackingStore } from '../lib/shopper-tracking-consent';
import type { ShopperTrackingController, ShopperTrackingNotice } from '../lib/shopper-tracking-consent';
import { publishedSubscriptionOffers } from '../lib/customer-subscription-offers';
import type { PublishedSubscriptionOffer } from '../lib/customer-subscription-offers';

type CheckoutSession = { checkout: ShopperCheckout; token: string; checkoutUrl: string; billing: ShopperBilling | null };
const blankAddress = (): ShopperAddress => ({ country: 'US', state: '', postal_code: '', city: '', line1: '', line2: '' });
const safeError = (error: unknown) => error instanceof Error && error.name === 'ShopperError' ? error.message : 'Checkout could not be verified. Please contact the merchant; do not start another payment.';
function snapshot() { return typeof window === 'undefined' ? '' : window.location.pathname + window.location.hash; }

export function ShopperSummary({ checkout }: { checkout: ShopperCheckout }) {
  return <aside className="shopper-summary panel" aria-label="Checkout summary"><span className="eyebrow">YOUR CHECKOUT</span><h2>{checkout.storeName}</h2>
    <ul className="shopper-items">{checkout.items.map(item => <li key={item.variantId}><div><strong>{item.title}</strong><small>Quantity {item.quantity} · {money(item.unitPriceMinor)} each</small></div><span>{money(item.lineTotalMinor)}</span></li>)}</ul>
    <dl className="shopper-totals"><div><dt>Subtotal</dt><dd>{money(checkout.subtotalMinor)}</dd></div><div><dt>Discount</dt><dd>−{money(checkout.discountMinor)}</dd></div><div><dt>Shipping</dt><dd>{money(checkout.shippingMinor)}</dd></div><div><dt>Tax</dt><dd>{money(checkout.taxMinor)}</dd></div><div className="shopper-total"><dt>Total · USD</dt><dd>{money(checkout.grossMinor)}</dd></div></dl>
    <p className="fine-print">The total comes from the merchant’s verified checkout. The Mulch fee is deducted from merchant proceeds, not added to your total.</p>
  </aside>;
}
export function ShopperBlocked({ store, message }: { store?: ShopperStore | null; message?: string }) {
  return <section className="panel shopper-empty"><span className="eyebrow">CHECKOUT UNAVAILABLE</span><h2>{store?.storeName || 'Shopper checkout'}</h2><p>{message || store?.message || 'The merchant must configure the Shopify source, payment account and checkout schema before accepting shopper payments.'}</p><p className="fine-print">Please contact the merchant. No payment fields have been loaded and no payment has been attempted.</p></section>;
}
export function ShopperCartConnection({ cart }: { cart: ShopperCart }) {
  return <section className="panel shopper-empty" aria-label="Read-only storefront connection check"><span className="eyebrow">CONNECTION CHECK ONLY</span><h2>Storefront cart received</h2><p role="status">The cart handoff reached Mulch with {cart.items.reduce((sum, item) => sum + item.quantity, 0)} item(s) across {cart.items.length} cart line(s).</p><p>This confirms receipt of the cart format, not prices, tax, inventory, store review or payment readiness. Customer checkout is not active yet.</p><p className="fine-print">No checkout was created, no card fields were loaded and no payment was attempted. Keep the replacement theme unpublished until Mulch completes review and controlled payment acceptance.</p></section>;
}
function AddressFields({ address, onChange, purpose }: { address: ShopperAddress; onChange: (next: ShopperAddress) => void; purpose: 'billing' | 'shipping' }) {
  const field = (key: keyof ShopperAddress, label: string, autocomplete: string, maxLength = 100, required = true) => <Field label={label}><input value={address[key] || ''} onChange={event => onChange({ ...address, [key]: event.target.value })} autoComplete={`${purpose} ${autocomplete}`} maxLength={maxLength} required={required} /></Field>;
  return <div className="shopper-fields"><div className="shopper-wide">{field('line1', 'Street address', 'address-line1', 200)}</div><div className="shopper-wide">{field('line2', 'Apartment, suite, etc. (optional)', 'address-line2', 200, false)}</div>{field('city', 'City', 'address-level2')}{field('state', 'State / province (where used)', 'address-level1', 100, false)}{field('postal_code', 'ZIP / postal code', 'postal-code')}<Field label="Country code"><input value={address.country} onChange={event => onChange({ ...address, country: event.target.value.toUpperCase() })} autoComplete={`${purpose} country`} maxLength={2} pattern="[A-Za-z]{2}" placeholder="US" required /><small>Two-letter country code, such as US.</small></Field></div>;
}
type PublishedDesign = { heading?: string; accent?: string; background?: string; blocks?: { id: string; type: string; title: string; body: string; visible: boolean }[] };
/** Preserve the existing published content/offers without mounting its legacy second CMP. */
function ShopperPublishedExtras({ checkoutId, token, status }: { checkoutId: string; token: string; status: ShopperStatus | null }) {
  const [design, setDesign] = useState<PublishedDesign | null>(null), [offers, setOffers] = useState<PublishedSubscriptionOffer[]>([]);
  useEffect(() => {
    const controller = new AbortController(); setDesign(null);
    void fetch(`/api/customer-presentation/checkouts/${checkoutId}`, { headers: { 'X-Mulch-Checkout-Token': token, Accept: 'application/json' },
      credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', signal: controller.signal }).then(async response => {
      if (!response.ok) return;
      const value = await response.json() as { presentation?: { design?: PublishedDesign } | null };
      if (!controller.signal.aborted && value?.presentation?.design) setDesign(value.presentation.design);
    }).catch(() => {});
    return () => controller.abort();
  }, [checkoutId, token]);
  useEffect(() => {
    const controller = new AbortController(); setOffers([]);
    if (status === 'prepared') void fetch(`/api/customer-subscriptions/checkouts/${checkoutId}/offers`, { headers: { 'X-Mulch-Checkout-Token': token, Accept: 'application/json' },
      credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', signal: controller.signal }).then(async response => {
      if (!response.ok) return;
      const value: unknown = await response.json();
      if (!controller.signal.aborted) setOffers(publishedSubscriptionOffers(value, checkoutId, window.location.origin));
    }).catch(() => {});
    return () => controller.abort();
  }, [checkoutId, token, status]);
  const color = (value: unknown) => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value) ? value : undefined;
  return <>{design && <section aria-label="Published checkout content" style={{ background: color(design.background), borderColor: color(design.accent) }}>
    {typeof design.heading === 'string' && <h2>{design.heading}</h2>}{Array.isArray(design.blocks) && design.blocks.filter(block => block && block.visible === true && ['text', 'announcement'].includes(block.type) && typeof block.title === 'string' && typeof block.body === 'string').map(block => <div key={block.id}><strong>{block.title}</strong><p>{block.body}</p></div>)}</section>}
    {status === 'prepared' && offers.length > 0 && <section aria-label="Optional recurring subscriptions"><h2>Subscribe instead</h2><p>Review the recurring terms and authorize saved-card use before any subscription payment.</p>{offers.map(offer => <a className="button" key={offer.offerId} referrerPolicy="no-referrer" href={`${offer.path}#token=${encodeURIComponent(token)}`}>{offer.title} · {offer.requiresOfferCheckout ? 'Review discounted total' : `${money(Number(offer.grossMinor))} USD`} · {offer.cadence}</a>)}</section>}
    {status === 'succeeded' && <a className="button" href={`/customer-offers/checkouts/${checkoutId}#token=${encodeURIComponent(token)}`}>View optional post-purchase offers</a>}
  </>;
}
export function ShopperCheckoutPage({ api: suppliedApi }: { api?: ShopperApi } = {}) {
  const [location, setLocation] = useState(snapshot);
  const apiRef = useRef<ShopperApi | null>(null);
  if (!apiRef.current && typeof window !== 'undefined') apiRef.current = suppliedApi || createShopperApi();
  const [store, setStore] = useState<ShopperStore | null>(null), [cart, setCart] = useState<ShopperCart | null>(null);
  const [session, setSession] = useState<CheckoutSession | null>(null), [ledgerStatus, setLedgerStatus] = useState<ShopperStatus | null>(null);
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false), [error, setError] = useState(''), [message, setMessage] = useState('');
  const [billing, setBilling] = useState<ShopperBilling>(() => ({ email: '', name: '', address: blankAddress() }));
  const [shipping, setShipping] = useState<ShopperAddress>(blankAddress), [sameAddress, setSameAddress] = useState(true), [discount, setDiscount] = useState('');
  const [cardComplete, setCardComplete] = useState(false), [elementsReady, setElementsReady] = useState(false), [cardError, setCardError] = useState(false);
  const [attempted, setAttempted] = useState(false), [creationAttempted, setCreationAttempted] = useState(false), [now, setNow] = useState(Date.now);
  const scope = useRef<AbortController | null>(null), card = useRef<ShopperCard | null>(null), payStarted = useRef(false), createStarted = useRef(false);
  const cardNode = useRef<HTMLDivElement>(null), brandingNode = useRef<HTMLDivElement>(null);
  const actionScope = useRef<AbortSignal | null>(null), readScope = useRef<AbortSignal | null>(null), handledSecrets = useRef(new Set<string>());
  const paidCheckout = useRef<string | null>(null);
  const tracking = useRef<ShopperTrackingController | null>(null);
  const [trackingStoreId, setTrackingStoreId] = useState(''), [trackingNotice, setTrackingNotice] = useState<ShopperTrackingNotice>('off');
  const sessionRef = useRef(session); sessionRef.current = session;

  useEffect(() => {
    // Provider query status/client_secret never authorizes payment. Strip returned query data before any API/SDK work.
    if (window.location.search) window.history.replaceState(null, '', window.location.pathname + window.location.hash);
    const changed = () => { if (window.location.search) window.history.replaceState(null, '', window.location.pathname + window.location.hash); setLocation(snapshot()); };
    window.addEventListener('hashchange', changed); window.addEventListener('popstate', changed);
    return () => { window.removeEventListener('hashchange', changed); window.removeEventListener('popstate', changed); };
  }, []);
  useEffect(() => {
    const controller = new AbortController(); scope.current = controller;
    setLoading(true); setBusy(false); setError(''); setMessage(''); setStore(null); setCart(null); setSession(null); setLedgerStatus(null);
    tracking.current?.dispose(); tracking.current = null; setTrackingStoreId(''); setTrackingNotice('off');
    setBilling({ email: '', name: '', address: blankAddress() }); setShipping(blankAddress()); setSameAddress(true); setDiscount('');
    payStarted.current = false; createStarted.current = false; setAttempted(false); setCreationAttempted(false);
    handledSecrets.current = new Set(); actionScope.current = null; readScope.current = null; paidCheckout.current = null; sessionRef.current = null;
    setCardComplete(false); setElementsReady(false); setCardError(false);
    const hashIndex = location.indexOf('#'), path = hashIndex < 0 ? location : location.slice(0, hashIndex), fragment = hashIndex < 0 ? '' : location.slice(hashIndex);
    const route = parseShopperRoute(path), api = apiRef.current;
    async function initialize() {
      try {
        if (!route || !api) throw new Error('Invalid shopper route');
        if (route.kind === 'store') {
          const next = await api.store(route.id, controller.signal);
          if (controller.signal.aborted) return;
          setStore(next);
          if (!shopperStoreEnabled(next) && next.sourceImplemented === true && next.schemaReady === true && fragment) {
            // Validate handoff format only; no buyer consent/tracking, pricing,
            // checkout creation or card SDK is permitted on this blocked path.
            setCart(parseShopperCart(fragment));
          }
          if (shopperStoreEnabled(next)) {
            setTrackingStoreId(route.id);
            if (!fragment) { setMessage('Your cart is empty or missing. Return to the merchant’s cart and use its Mulch checkout button.'); return; }
            setCart(parseShopperCart(fragment));
          }
        } else {
          const token = parseShopperToken(fragment);
          const result = await api.read(route.id, token, controller.signal);
          if (controller.signal.aborted) return;
          // Refresh has no original immutable billing PII. Never reconstruct it from query data or changed form fields.
          const next = { checkout: result.checkout, token, checkoutUrl: window.location.origin + path + fragment, billing: null };
          sessionRef.current = next; setSession(next);
          // A checkout UUID is not a store UUID. Resolve only through its genuine buyer capability.
          void shopperTrackingStore(result.checkout.id, token, controller.signal).then(id => { if (id && !controller.signal.aborted) setTrackingStoreId(id); });
          if (result.status === 'succeeded') paidCheckout.current = result.checkout.id;
          setLedgerStatus(result.status); setMessage(result.message || '');
          if (result.status === 'pending' && result.clientSecret) void nextAction(result, controller.signal);
        }
      } catch (err) { if (!controller.signal.aborted) setError(safeError(err)); }
      finally { if (!controller.signal.aborted) setLoading(false); }
    }
    void initialize();
    return () => { controller.abort(); if (scope.current === controller) scope.current = null; tracking.current?.dispose(); tracking.current = null; card.current?.destroy(); card.current = null; };
  }, [location]);

  useEffect(() => {
    if (!trackingStoreId) return;
    setTrackingNotice('off');
    const controller = createShopperTrackingConsent(trackingStoreId, window, setTrackingNotice); tracking.current = controller;
    if (cart) controller.cart(cart.requestId);
    const buyer = sessionRef.current; if (buyer) controller.checkout(buyer.checkout.id, buyer.token);
    return () => { controller.dispose(); if (tracking.current === controller) tracking.current = null; };
  }, [trackingStoreId, location]);
  useEffect(() => { if (cart) tracking.current?.cart(cart.requestId); }, [cart?.requestId, trackingStoreId]);
  useEffect(() => {
    if (!session) return;
    tracking.current?.checkout(session.checkout.id, session.token);
    // Only a scoped server read/pay result can set this status; never an SDK redirect or callback.
    if (ledgerStatus === 'succeeded') tracking.current?.verifiedPayment(session.checkout.id);
  }, [session?.checkout.id, session?.token, ledgerStatus, trackingStoreId]);

  async function nextAction(result: ShopperRead, signal: AbortSignal) {
    if (result.status !== 'pending' || !result.clientSecret || paidCheckout.current === result.checkout.id || actionScope.current === signal || handledSecrets.current.has(result.clientSecret) || signal.aborted) return;
    const secrets = handledSecrets.current; secrets.add(result.clientSecret); actionScope.current = signal;
    try { await continueShopperPayment(result.clientSecret, signal); }
    catch { if (!signal.aborted) setMessage('Card verification did not complete. The payment ledger will still be checked; do not pay again.'); }
    finally { if (actionScope.current === signal) actionScope.current = null; if (!signal.aborted) void readLedger(signal); }
  }
  async function readLedger(signal: AbortSignal) {
    const current = sessionRef.current, api = apiRef.current;
    if (!current || !api || signal.aborted || readScope.current === signal) return;
    readScope.current = signal;
    try {
      const result = await api.read(current.checkout.id, current.token, signal);
      if (signal.aborted || sessionRef.current?.checkout.id !== current.checkout.id) return;
      if (paidCheckout.current === current.checkout.id) return;
      if (result.status === 'succeeded') paidCheckout.current = result.checkout.id;
      setSession(previous => previous && previous.checkout.id === current.checkout.id ? { ...previous, checkout: result.checkout } : previous);
      setLedgerStatus(result.status); setMessage(result.message || ''); setError('');
      if (result.status === 'pending' && result.clientSecret) void nextAction(result, signal);
    } catch { if (!signal.aborted) setMessage('The ledger is temporarily unavailable. Keep this URL and check the same payment later; do not pay again.'); }
    finally { if (readScope.current === signal) readScope.current = null; }
  }
  useEffect(() => {
    if (!session || !ledgerStatus || !scope.current || !(['pending', 'unknown'].includes(ledgerStatus) || attempted && ledgerStatus === 'prepared')) return;
    const signal = scope.current.signal; let stopped = false; let timer: ReturnType<typeof setTimeout>;
    const poll = async () => { await readLedger(signal); if (!stopped && !signal.aborted) timer = setTimeout(poll, 3000); };
    timer = setTimeout(poll, 3000);
    return () => { stopped = true; clearTimeout(timer); };
  }, [session?.checkout.id, ledgerStatus, attempted, location]);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  const expired = !!session && Date.parse(session.checkout.expiresAt) <= now;
  // Use scalar scope dependencies: ledger refreshes must not remount card fields or mint a new attempt.
  useEffect(() => {
    if (!session?.billing || ledgerStatus !== 'prepared' || expired || cardError || !cardNode.current || !brandingNode.current || !scope.current) return;
    const controller = new AbortController(), parentSignal = scope.current.signal;
    const abort = () => controller.abort(); parentSignal.addEventListener('abort', abort, { once: true });
    setCardComplete(false); setElementsReady(false);
    let mounted: ShopperCard | null = null;
    void mountShopperCard(session.checkout, session.checkoutUrl, { card: cardNode.current, branding: brandingNode.current }, {
      onComplete: setCardComplete, onReady: () => setElementsReady(true), onError: () => { setCardError(true); setElementsReady(false); setError('Secure card fields are unavailable. No native checkout fallback is enabled. Please contact the merchant.'); }
    }, controller.signal).then(next => { if (controller.signal.aborted) next.destroy(); else { mounted = next; card.current = next; } }).catch(() => {
      if (!controller.signal.aborted) { setCardError(true); setElementsReady(false); setError('Secure card fields could not load. Please contact the merchant.'); }
    });
    return () => { parentSignal.removeEventListener('abort', abort); controller.abort(); mounted?.destroy(); if (card.current === mounted) card.current = null; };
  }, [session?.checkout.id, session?.billing, ledgerStatus, expired, cardError, location]);

  async function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const api = apiRef.current, controller = scope.current, route = parseShopperRoute(window.location.pathname);
    if (!api || !controller || !route || route.kind !== 'store' || !cart || !shopperStoreEnabled(store) || createStarted.current) return;
    let frozenBilling: ShopperBilling, frozenShipping: ShopperAddress;
    try { frozenBilling = cleanShopperBilling(billing); frozenShipping = cleanShopperAddress(sameAddress ? frozenBilling.address : shipping); }
    catch (err) { setError(safeError(err)); return; }
    createStarted.current = true; setCreationAttempted(true); setBusy(true); setError('');
    try {
      const result = await api.create(route.id, cart, frozenBilling, frozenShipping, discount || undefined, controller.signal);
      if (controller.signal.aborted) return;
      window.history.replaceState(null, '', result.checkoutUrl);
      const next = { ...result, billing: frozenBilling }; sessionRef.current = next; setSession(next); setLedgerStatus('unknown'); setCart(null);
      tracking.current?.checkout(result.checkout.id, result.token);
      // Creation may return an idempotent existing checkout. Its scoped ledger, not an absent summary status, decides whether card collection is still safe.
      await readLedger(controller.signal);
    } catch (err) { if (!controller.signal.aborted) setError(safeError(err) + ' The create request will not be automatically repeated.'); }
    finally { if (!controller.signal.aborted) setBusy(false); }
  }
  async function pay() {
    const current = sessionRef.current, api = apiRef.current, controller = scope.current, mounted = card.current;
    if (!current?.billing || !api || !controller || !mounted || payStarted.current || ledgerStatus !== 'prepared' || expired || !cardComplete || !elementsReady || cardError) return;
    payStarted.current = true; setAttempted(true); setBusy(true); setError('');
    try {
      const attemptApi: ShopperApi = { ...api, pay: (id, token, confirmationToken, signal) => {
        // Report an actual API payment attempt, not card mounting, a ledger poll or an SDK callback.
        if (!signal.aborted) { try { tracking.current?.paymentAttempt(id); } catch { /* Optional tracking never controls payment. */ } }
        return api.pay(id, token, confirmationToken, signal);
      } };
      const result = await submitShopperPayment(mounted, current.billing, attemptApi, current.checkout.id, current.token, controller.signal);
      if (controller.signal.aborted) return;
      if (paidCheckout.current === current.checkout.id) return;
      if (result.status === 'succeeded') paidCheckout.current = result.checkout.id;
      setSession(previous => previous ? { ...previous, checkout: result.checkout } : previous); setLedgerStatus(result.status); setMessage(result.message || '');
      if (result.status === 'pending' && result.clientSecret) void nextAction(result, controller.signal);
    } catch { if (!controller.signal.aborted && paidCheckout.current !== current.checkout.id) { setLedgerStatus('unknown'); setMessage('The payment response could not be verified. Do not pay again. Keep this URL to read the same checkout status.'); } }
    finally { if (!controller.signal.aborted) { setBusy(false); mounted.destroy(); if (card.current === mounted) card.current = null; setElementsReady(false); } }
  }
  const showCard = !!session?.billing && ledgerStatus === 'prepared' && !expired && !cardError;
  return <div className="shopper-checkout"><header className="shopper-header"><Brand /><span>Secure shopper checkout</span></header><main className="shopper-main"><div className="shopper-heading"><span className="eyebrow">SHOPPER CHECKOUT</span><h1>{session?.checkout.storeName || store?.storeName || 'A simpler way to checkout.'}</h1><p className="muted">Your cart. Your verified total. One card payment.</p></div>
    {loading ? <Loading text="Checking merchant checkout availability…" /> : <>{error && <Notice error>{error}</Notice>}
      {!session && !shopperStoreEnabled(store) ? <>{cart && !error && <ShopperCartConnection cart={cart} />}<ShopperBlocked store={store} message={error || undefined} /></> : !session && !cart ? <ShopperBlocked store={store} message={message || 'No verified cart is available.'} /> : <div className="shopper-columns"><section className="panel shopper-content">
        {!session && cart && <form onSubmit={prepare} className="shopper-form"><fieldset disabled={busy || creationAttempted}><legend>Contact & billing</legend><div className="shopper-fields"><Field label="Email"><input type="email" autoComplete="email" value={billing.email} onChange={event => setBilling({ ...billing, email: event.target.value })} maxLength={254} required /></Field><Field label="Full cardholder name"><input autoComplete="billing name" value={billing.name} onChange={event => setBilling({ ...billing, name: event.target.value })} maxLength={120} required /></Field></div><AddressFields address={billing.address} onChange={address => setBilling({ ...billing, address })} purpose="billing" /><label className="shopper-check"><input type="checkbox" checked={sameAddress} onChange={event => setSameAddress(event.target.checked)} />Shipping address is the same as billing</label>{!sameAddress && <><h2>Shipping address</h2><AddressFields address={shipping} onChange={setShipping} purpose="shipping" /></>}<Field label="Discount code (optional)"><input value={discount} onChange={event => setDiscount(event.target.value)} maxLength={100} autoComplete="off" /></Field><button className="button primary shopper-pay" type="submit">{busy ? 'Preparing verified total…' : 'Continue to card payment'}</button></fieldset><p className="fine-print">Prices, shipping, discounts and tax are verified by the merchant’s server before card fields load. {cart.items.reduce((sum, item) => sum + item.quantity, 0)} item(s) in your cart.</p></form>}
        {session && <><span className="eyebrow">PAYMENT STATUS</span><h2>{ledgerStatus === 'succeeded' ? 'Payment verified' : ledgerStatus === 'prepared' ? 'Card payment' : 'Verification in progress'}</h2><Notice>{shopperStatusCopy(ledgerStatus || 'unknown')}</Notice>{message && <p className="fine-print" role="status">{message}</p>}
          {ledgerStatus === 'prepared' && !session.billing && <Notice error>Original billing details are no longer in memory. For your safety this prepared checkout cannot be charged after refresh. Contact the merchant to restart with the original cart and address; do not enter changed billing details here.</Notice>}
          {expired && ledgerStatus === 'prepared' && <Notice error>This checkout has expired. No new payment can be started here. Contact the merchant.</Notice>}
          {showCard && <><div className="shopper-frozen"><strong>{session.billing!.name}</strong><span>{session.billing!.email}</span><small>Billing location and shipping are fixed to the verified checkout. To change them, contact the merchant before paying.</small></div><div className="shopper-card" ref={cardNode} aria-label="Secure card details" /><div className="shopper-branding" ref={brandingNode} /><button className="button primary shopper-pay" onClick={() => void pay()} disabled={busy || attempted || !cardComplete || !elementsReady || cardError}>{busy ? 'Checking payment…' : attempted ? 'Payment submitted — checking ledger' : `Pay ${money(session.checkout.grossMinor)} USD`}</button></>}
          {attempted && ledgerStatus === 'prepared' && <p className="fine-print">A payment request was attempted. It will not be repeated. The same checkout ledger is being checked.</p>}
          {ledgerStatus !== 'succeeded' && <button className="button shopper-status-button" disabled={busy} onClick={() => { const signal = scope.current?.signal; if (signal) void readLedger(signal); }}>Check this checkout’s status</button>}
          <p className="fine-print">Keep this checkout URL to check status. A bank redirect or card verification is not proof of payment. Order synchronization and fulfillment are separate merchant operations.</p>
          <ShopperPublishedExtras checkoutId={session.checkout.id} token={session.token} status={ledgerStatus} /></>}
      </section>{session ? <ShopperSummary checkout={session.checkout} /> : <aside className="panel shopper-summary"><span className="eyebrow">BEFORE YOU PAY</span><h2>First, verify your total.</h2><p className="muted">We’ll check the current product prices and calculate shipping, discounts and tax using your address.</p><hr /><p className="fine-print">Card only. No Shop Pay, wallet, native checkout fallback, or extra buyer fee.</p></aside>}</div>}
      {trackingStoreId && (session || cart) && <ShopperTrackingConsent key={`${location}:${trackingStoreId}`} state={trackingNotice} onConsent={choices => {
        tracking.current?.consent(choices);
        const buyer = sessionRef.current;
        if (buyer && ledgerStatus === 'succeeded') tracking.current?.verifiedPayment(buyer.checkout.id);
      }} />}
    </>}</main><footer className="shopper-footer">Powered by Mulch · Payment confirmation comes from the verified ledger.</footer></div>;
}
