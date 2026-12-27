import { useEffect, useRef, useState } from 'react';
import { Brand, Loading, Notice, money } from '../components/UI';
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
  return <div className="shopper-checkout"><header className="shopper-header"><Brand /><span>Optional customer offers</span></header>
    <main className="shopper-main"><section className="panel"><span className="eyebrow">YOUR CHOICE</span><h1>{acceptance?.acceptance.kind === 'retention' ? 'Review your retention offer' : 'An optional additional purchase'}</h1>
      <p>{acceptance?.acceptance.kind === 'retention' ? 'No payment or plan change occurs on acceptance. Your agreed discount applies only to the next recurring cycle at this exact total; your existing recurring authorization remains unchanged.' : 'No additional purchase is charged without explicit acceptance. A completed original purchase is not permission to reuse your card.'}</p>
      {loading ? <Loading text="Verifying customer offer access…" /> : <>
        {error && <Notice error>{error}</Notice>}
        {!acceptance && offers.length === 0 && <Notice>No currently verified published offers are available for this purchase or cancellation intent.</Notice>}
        {!acceptance && offers.map(offer => <article key={offer.offerId}><h2>{offer.title}</h2><p>{offer.description}</p>
          <p>{offer.terms.unitPriceMinor ? `Catalog price ${money(Number(offer.terms.unitPriceMinor))} per item · quantity ${offer.terms.quantity}${offer.terms.discountPercent ? ` · ${offer.terms.discountPercent}% goods discount` : ' · no discount'}. Exact discounted total, shipping and tax are verified next.` : `${offer.terms.discountPercent}% retention discount; review the server-owned next-renewal terms before accepting.`}</p>
          <button className="button primary" disabled={busy || preparing.current} onClick={() => { void prepare(offer.offerId); }}>Review this offer</button>
          {offer.savedCardMayBeRequested && <><button className="button" disabled={busy || preparing.current} onClick={() => { void prepare(offer.offerId, 'saved_card'); }}>Review with my previously authorized saved card</button>
            <p className="fine-print">Requires a current genuine buyer sign-in and prior saved-card consent on this store. This option will not save a new card or fall back to another payment.</p></>}</article>)}
        {acceptance && <><h2>Acceptance status: {acceptance.acceptance.state}</h2><p>{acceptance.message}</p>
          {acceptance.checkout && <><ul>{acceptance.checkout.checkout.items.map(item => <li key={item.variantId}>{item.title} · quantity {item.quantity} · {money(item.lineTotalMinor)}</li>)}</ul>
            <p>Goods discount {money(acceptance.checkout.checkout.discountMinor)} · shipping {money(acceptance.checkout.checkout.shippingMinor)} · tax {money(acceptance.checkout.checkout.taxMinor)}</p><strong>Additional total: {money(acceptance.checkout.checkout.grossMinor)} USD</strong>
            <p>Payment status: {acceptance.checkout.status}. Shopify order status: {acceptance.order?.state ?? 'not recorded'}; fulfillment remains with Shopify.</p></>}
          {acceptance.terms && <Notice>{acceptance.terms}</Notice>}
          {acceptance.retentionPricing && <><p>Next-cycle goods {money(Number(acceptance.retentionPricing.goodsMinor))} · goods discount {money(Number(acceptance.retentionPricing.discountMinor))} · shipping {money(Number(acceptance.retentionPricing.shippingMinor))} · tax {money(Number(acceptance.retentionPricing.taxMinor))}</p>
            <strong>Accepted next-cycle total: {money(Number(acceptance.retentionPricing.grossMinor))} USD</strong>
            <p>This replaces the goods discount for one next cycle only. It does not stack discounts, charge now, change your recurring authorization or alter later-cycle original pricing. If goods, shipping, tax or the total change, renewal is blocked until new consent.</p></>}
          {showCard && <><p>Supply a new secure card confirmation for this additional purchase. This is not a saved-card one-click charge.</p><div ref={cardNode} aria-label="Secure card details" /><div ref={branding} /></>}
          {savedCard && <Notice>Your previously authorized saved card is used only for this explicitly accepted total. Your bank may require an additional verification step. No card details are displayed or collected here.</Notice>}
          {canSubmit && !attempted && <><label className="shopper-check"><input type="checkbox" checked={consented} onChange={event => setConsented(event.target.checked)} />
            {acceptance.acceptance.kind === 'post_purchase' ? `I explicitly agree to this additional ${money(acceptance.checkout!.checkout.grossMinor)} USD purchase${savedCard ? ' using my previously authorized saved card' : ''}.` : 'I explicitly accept these next-renewal-only retention terms. No payment or plan change is performed now.'}</label>
            <button className="button primary" disabled={busy || !consented || acceptance.acceptance.kind === 'post_purchase' && !savedCard && (!ready || !complete)} onClick={() => { void accept(); }}>
              {acceptance.acceptance.kind === 'post_purchase' ? savedCard ? 'Accept and pay with my saved card' : 'Accept and pay this additional total' : 'Accept retention terms'}</button></>}
          {!canSubmit && acceptance.acceptance.state === 'prepared' && <Notice error>This offer expired. No new payment or discount may be submitted.</Notice>}
          {attempted && <p>The request will not be automatically repeated. Check the same acceptance if the outcome is unknown.</p>}
          <button className="button" disabled={busy} onClick={() => { void refresh(); }}>Check this acceptance</button>
          <p className="fine-print">Keep this URL until verification is complete. A browser redirect is not proof of payment or a retention discount.</p></>}
      </>}
    </section></main></div>;
}
export default CustomerUpsellsPage;
