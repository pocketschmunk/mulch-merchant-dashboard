import { useEffect, useRef, useState } from 'react';
import { Badge, Brand, Loading, Notice, money } from '../components/UI';
import { continueShopperPayment, mountShopperCard } from '../lib/shopper-checkout';
import type { ShopperCard } from '../lib/shopper-checkout';
import { createCustomerOffersApi, customerAcceptanceCanSubmit, parseCustomerOfferRoute, parseCustomerOfferToken } from '../lib/customer-upsells';
import type { CustomerAcceptance, CustomerOffer, CustomerOffersApi } from '../lib/customer-upsells';

const safeError = (error: unknown) => error instanceof Error && error.name === 'CustomerOfferError' ? error.message
  : 'Offer verification is unavailable. Check this same acceptance later; do not submit another payment or discount.';
const snapshot = () => typeof window === 'undefined' ? '' : window.location.pathname + window.location.hash;
export function CustomerUpsellsPage({ api: suppliedApi }: { api?: CustomerOffersApi } = {}) {
  const api = useRef<CustomerOffersApi | null>(null);
  if (!api.current && typeof window !== 'undefined') api.current = suppliedApi ?? createCustomerOffersApi();
  const [location, setLocation] = useState(snapshot), [offers, setOffers] = useState<CustomerOffer[]>([]);
  const [acceptance, setAcceptance] = useState<CustomerAcceptance | null>(null), [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [consented, setConsented] = useState(false);
  const [ready, setReady] = useState(false), [complete, setComplete] = useState(false), [attempted, setAttempted] = useState(false);
  const [now, setNow] = useState(Date.now);
  const latest = useRef(acceptance); latest.current = acceptance;
  const card = useRef<ShopperCard | null>(null), cardNode = useRef<HTMLDivElement>(null), branding = useRef<HTMLDivElement>(null);
  const started = useRef(false), preparing = useRef(false), reading = useRef(false), handled = useRef(new Set<string>());
  const scope = useRef<AbortController | null>(null);
  useEffect(() => {
    if (window.location.search) window.history.replaceState(null, '', window.location.pathname + window.location.hash);
    const changed = () => { if (window.location.search) window.history.replaceState(null, '', window.location.pathname + window.location.hash); setLocation(snapshot()); };
    window.addEventListener('hashchange', changed); window.addEventListener('popstate', changed);
    return () => { window.removeEventListener('hashchange', changed); window.removeEventListener('popstate', changed); };
  }, []);
  useEffect(() => {
    const controller = new AbortController(); scope.current = controller;
    setLoading(true); setBusy(false); setAcceptance(null); setOffers([]); setError(''); setConsented(false); setAttempted(false);
    started.current = false; preparing.current = false; handled.current.clear();
    const hash = location.indexOf('#'), path = hash < 0 ? location : location.slice(0, hash);
    const route = parseCustomerOfferRoute(path);
    void (async () => {
      try {
        if (!route || !api.current) throw new Error('invalid route');
        const token = parseCustomerOfferToken(hash < 0 ? '' : location.slice(hash));
        if (route.kind === 'acceptances') { const value = await api.current.read(route.id, token); if (!controller.signal.aborted) setAcceptance(value); }
        else { const items = await api.current.list(route, token); if (!controller.signal.aborted) setOffers(items); }
      } catch (err) { if (!controller.signal.aborted) setError(safeError(err)); }
      finally { if (!controller.signal.aborted) setLoading(false); }
    })();
    return () => { controller.abort(); if (scope.current === controller) scope.current = null; card.current?.destroy(); card.current = null; };
  }, [location]);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  async function refresh() {
    const value = latest.current, signal = scope.current?.signal;
    if (!value || !api.current || signal?.aborted || reading.current) return;
    reading.current = true;
    try { const next = await api.current.read(value.acceptance.id, value.token); if (!signal?.aborted && latest.current?.acceptance.id === value.acceptance.id) {
      setAcceptance(next); if (!started.current || next.acceptance.state !== 'prepared') setError('');
    } }
    catch (err) { if (!signal?.aborted) setError(safeError(err)); }
    finally { reading.current = false; }
  }
  useEffect(() => {
    if (!acceptance || !['pending', 'unknown', 'submitting'].includes(acceptance.acceptance.state)) return;
    const timer = setInterval(() => { void refresh(); }, 3000); return () => clearInterval(timer);
  }, [acceptance?.acceptance.id, acceptance?.acceptance.state]);
  useEffect(() => {
    const secret = acceptance?.checkout?.clientSecret, signal = scope.current?.signal;
    if (!secret || acceptance?.checkout?.status !== 'pending' || !signal || signal.aborted || handled.current.has(secret)) return;
    handled.current.add(secret);
    void continueShopperPayment(secret, signal).catch(() => { if (!signal.aborted) setError('Card verification did not complete. Check this same acceptance; do not pay again.'); }).finally(() => { if (!signal.aborted) void refresh(); });
  }, [acceptance?.checkout?.clientSecret, acceptance?.checkout?.status]);
  const canSubmit = !!acceptance && customerAcceptanceCanSubmit(acceptance, now);
  const savedCard = acceptance?.paymentMode === 'saved_card';
  // Starting the one allowed attempt must not tear down the SDK while its token or submission is pending.
  const showCard = acceptance?.acceptance.kind === 'post_purchase' && !savedCard && (busy || canSubmit && !attempted);
  useEffect(() => {
    const value = latest.current;
    if (!showCard || !value?.checkout || !value.billing || !value.checkoutUrl || !cardNode.current || !branding.current) return;
    const controller = new AbortController(); let mounted: ShopperCard | null = null;
    setReady(false); setComplete(false);
    void mountShopperCard(value.checkout.checkout, value.checkoutUrl, { card: cardNode.current, branding: branding.current }, {
      onReady: () => setReady(true), onComplete: setComplete,
      onError: () => { setReady(false); setError('Secure card collection is unavailable. No saved-card or native checkout fallback is enabled.'); }
    }, controller.signal).then(next => { if (controller.signal.aborted) next.destroy(); else { mounted = next; card.current = next; } }).catch(() => {
      if (!controller.signal.aborted) setError('Secure card fields could not load. No payment was submitted.');
    });
    return () => { controller.abort(); mounted?.destroy(); if (card.current === mounted) card.current = null; };
  }, [acceptance?.acceptance.id, showCard]);
  async function prepare(offerId: string, paymentMode: 'confirmation_token' | 'saved_card' = 'confirmation_token') {
    const route = parseCustomerOfferRoute(window.location.pathname), signal = scope.current?.signal;
    if (!route || route.kind === 'acceptances' || !api.current || preparing.current || signal?.aborted) return;
    preparing.current = true; setBusy(true); setError('');
    try {
      const value = await api.current.prepare(route, offerId, parseCustomerOfferToken(window.location.hash), paymentMode);
      if (signal?.aborted) return;
      window.history.replaceState(null, '', `/customer-offers/acceptances/${value.acceptance.id}#token=${value.token}`);
      setAcceptance(value); setOffers([]); setConsented(false); preparing.current = false;
    } catch (err) { if (!signal?.aborted) setError(safeError(err) + ' Preparation was not automatically repeated.'); }
    finally { if (!signal?.aborted) setBusy(false); }
  }
  async function accept() {
    const value = latest.current, signal = scope.current?.signal, mounted = card.current;
    if (!value || !api.current || !signal || started.current || !consented || !customerAcceptanceCanSubmit(value) || signal.aborted
      || value.acceptance.kind === 'post_purchase' && value.paymentMode !== 'saved_card' && (!mounted || !value.billing || !ready || !complete)) return;
    started.current = true; setAttempted(true); setBusy(true); setError('');
    let submitted = false;
    try {
      let confirmationToken: string | undefined;
      if (value.acceptance.kind === 'post_purchase' && value.paymentMode !== 'saved_card') {
        const result = await mounted!.createConfirmationToken({ billingDetails: value.billing! });
        if (result.type !== 'card') throw new Error('unsupported method'); confirmationToken = result.confirmationToken;
      }
      if (signal.aborted) return;
      submitted = true;
      const result = await api.current.accept(value, confirmationToken);
      if (!signal.aborted) setAcceptance(result);
    } catch (err) { if (!signal.aborted) {
      setError(submitted ? safeError(err) : 'Secure card confirmation could not be created. No payment was submitted. Check this same acceptance or contact the merchant; do not submit another payment.');
      if (submitted) await refresh();
    } }
    finally { mounted?.destroy(); if (card.current === mounted) card.current = null; if (!signal.aborted) setBusy(false); }
  }
  const isRetention = acceptance?.acceptance.kind === 'retention' || (!acceptance && offers.length > 0 && offers.every(item => !item.terms.unitPriceMinor));
  const stateTone = acceptance?.acceptance.state === 'succeeded'
    ? 'good'
    : acceptance?.acceptance.state === 'failed' || acceptance?.acceptance.state === 'review'
      ? 'warn'
      : 'blue';
  return <div className="shopper-checkout"><header className="shopper-header"><Brand /><span>{isRetention ? 'Retention offer' : 'Optional customer offers'}</span></header>
    <main className="shopper-main shopper-main-narrow">
      <div className="shopper-heading">
        <span className="eyebrow">{isRetention ? 'ONE-CYCLE RETENTION OFFER' : 'YOUR CHOICE'}</span>
        <h1>{isRetention ? 'Review your retention offer' : 'An optional additional purchase'}</h1>
        <p className="muted">{isRetention ? 'No payment or plan change occurs on acceptance. Your agreed discount applies only to the next recurring cycle at this exact total; your existing recurring authorization remains unchanged.' : 'No additional purchase is charged without explicit acceptance. A completed original purchase is not permission to reuse your card.'}</p>
      </div>
      <section className="panel shopper-content">
      {loading ? <Loading text="Verifying customer offer access…" /> : <>
        {error && <Notice error>{error}</Notice>}
        {!acceptance && offers.length === 0 && <Notice>No currently verified published offers are available for this purchase or cancellation intent.</Notice>}
        {!acceptance && offers.map(offer => <article className="shopper-offer-card" key={offer.offerId}>
          <div className="shopper-section-head">
            <h2>{offer.title}</h2>
            {offer.terms.discountPercent > 0 && <Badge tone="good">{offer.terms.discountPercent}% off</Badge>}
          </div>
          {offer.description && <p className="muted">{offer.description}</p>}
          <p>{offer.terms.unitPriceMinor ? `Catalog price ${money(Number(offer.terms.unitPriceMinor))} per item · quantity ${offer.terms.quantity}${offer.terms.discountPercent ? ` · ${offer.terms.discountPercent}% goods discount` : ' · no discount'}. Exact discounted total, shipping and tax are verified next.` : `${offer.terms.discountPercent}% retention discount; review the server-owned next-renewal terms before accepting.`}</p>
          <div className="shopper-actions">
            <button className="button primary" disabled={busy || preparing.current} onClick={() => { void prepare(offer.offerId); }}>Review this offer</button>
            {offer.savedCardMayBeRequested && <button className="button" disabled={busy || preparing.current} onClick={() => { void prepare(offer.offerId, 'saved_card'); }}>Review with my previously authorized saved card</button>}
          </div>
          {offer.savedCardMayBeRequested && <p className="fine-print">Requires a current genuine buyer sign-in and prior saved-card consent on this store. This option will not save a new card or fall back to another payment.</p>}</article>)}
        {acceptance && <>
          {acceptance.acceptance.state === 'succeeded' && <div className="shopper-success-banner" role="status">
            <span className="shopper-success-icon" aria-hidden="true">✓</span>
            <div>
              <strong>{acceptance.acceptance.kind === 'retention' ? 'Retention discount locked in for your next cycle' : 'Additional purchase confirmed'}</strong>
              <p>{acceptance.acceptance.kind === 'retention' ? 'No charge was made today. Your accepted discount applies automatically to the next eligible renewal only.' : 'Your explicit additional purchase has been verified in the ledger.'}</p>
            </div>
          </div>}
          <div className="shopper-section-head">
            <h2>Acceptance status: {acceptance.acceptance.state}</h2>
            <Badge tone={stateTone}>{acceptance.acceptance.state}</Badge>
          </div>
          <p className="muted">{acceptance.message}</p>
          {acceptance.checkout && <div className="shopper-pricing-box">
            <span className="eyebrow">ADDITIONAL PURCHASE BREAKDOWN</span>
            <ul className="shopper-items">{acceptance.checkout.checkout.items.map(item => <li key={item.variantId}><div><strong>{item.title}</strong><small>Quantity {item.quantity}</small></div><span>{money(item.lineTotalMinor)}</span></li>)}</ul>
            <dl className="shopper-totals">
              <div className={acceptance.checkout.checkout.discountMinor > 0 ? 'shopper-discount-line' : undefined}><dt>Goods discount</dt><dd>−{money(acceptance.checkout.checkout.discountMinor)}</dd></div>
              <div><dt>Shipping</dt><dd>{money(acceptance.checkout.checkout.shippingMinor)}</dd></div>
              <div><dt>Tax</dt><dd>{money(acceptance.checkout.checkout.taxMinor)}</dd></div>
              <div className="shopper-total"><dt>Additional total</dt><dd>{money(acceptance.checkout.checkout.grossMinor)} USD</dd></div>
            </dl>
            <div className="shopper-meta-grid">
              <div className="shopper-meta-item"><span>Payment status</span><strong>{acceptance.checkout.status}</strong></div>
              <div className="shopper-meta-item"><span>Shopify order status</span><strong>{acceptance.order?.state ?? 'not recorded'}</strong></div>
            </div>
            <p className="fine-print">Payment status: {acceptance.checkout.status}. Shopify order status: {acceptance.order?.state ?? 'not recorded'}; fulfillment remains with Shopify.</p>
          </div>}
          {acceptance.terms && <Notice>{acceptance.terms}</Notice>}
          {acceptance.retentionPricing && <div className="shopper-pricing-box is-retention">
            <div className="shopper-section-head">
              <span className="eyebrow">NEXT-CYCLE PRICING SUMMARY</span>
              <Badge tone="good">No charge today</Badge>
            </div>
            <dl className="shopper-totals">
              <div><dt>Next-cycle goods</dt><dd>{money(Number(acceptance.retentionPricing.goodsMinor))}</dd></div>
              <div className="shopper-discount-line"><dt>Retention goods discount</dt><dd>−{money(Number(acceptance.retentionPricing.discountMinor))}</dd></div>
              <div><dt>Shipping</dt><dd>{money(Number(acceptance.retentionPricing.shippingMinor))}</dd></div>
              <div><dt>Tax</dt><dd>{money(Number(acceptance.retentionPricing.taxMinor))}</dd></div>
              <div className="shopper-total"><dt>Accepted next-cycle total</dt><dd>{money(Number(acceptance.retentionPricing.grossMinor))} USD</dd></div>
            </dl>
            <div className="shopper-trust-row">
              <span className="shopper-trust-chip">Next cycle only</span>
              <span className="shopper-trust-chip">Returns to regular price after</span>
              <span className="shopper-trust-chip">$0.00 charged now</span>
            </div>
            <p className="fine-print">This replaces the goods discount for one next cycle only. It does not stack discounts, charge now, change your recurring authorization or alter later-cycle original pricing. If goods, shipping, tax or the total change, renewal is blocked until new consent.</p>
          </div>}
          {showCard && <div className="shopper-sdk-box"><p className="fine-print">Supply a new secure card confirmation for this additional purchase. This is not a saved-card one-click charge.</p><div className="shopper-card" ref={cardNode} aria-label="Secure card details" /><div className="shopper-branding" ref={branding} /></div>}
          {savedCard && <Notice>Your previously authorized saved card is used only for this explicitly accepted total. Your bank may require an additional verification step. No card details are displayed or collected here.</Notice>}
          {canSubmit && !attempted && <><label className="shopper-consent-card"><input type="checkbox" checked={consented} onChange={event => setConsented(event.target.checked)} />
            <span>{acceptance.acceptance.kind === 'post_purchase' ? `I explicitly agree to this additional ${money(acceptance.checkout!.checkout.grossMinor)} USD purchase${savedCard ? ' using my previously authorized saved card' : ''}.` : 'I explicitly accept these next-renewal-only retention terms. No payment or plan change is performed now.'}</span></label>
            <button className="button primary shopper-pay" disabled={busy || !consented || acceptance.acceptance.kind === 'post_purchase' && !savedCard && (!ready || !complete)} onClick={() => { void accept(); }}>
              {acceptance.acceptance.kind === 'post_purchase' ? savedCard ? 'Accept and pay with my saved card' : 'Accept and pay this additional total' : 'Accept retention terms'}</button></>}
          {!canSubmit && acceptance.acceptance.state === 'prepared' && <Notice error>This offer expired. No new payment or discount may be submitted.</Notice>}
          {attempted && <p className="fine-print">The request will not be automatically repeated. Check the same acceptance if the outcome is unknown.</p>}
          <div className="shopper-actions">
            <button className="button" disabled={busy} onClick={() => { void refresh(); }}>Check this acceptance</button>
          </div>
          <p className="fine-print">Keep this URL until verification is complete. A browser redirect is not proof of payment or a retention discount.</p></>}
      </>}
    </section></main><footer className="shopper-footer">Powered by Mulch · Every offer requires your explicit approval before any change or charge.</footer></div>;
}
export default CustomerUpsellsPage;
