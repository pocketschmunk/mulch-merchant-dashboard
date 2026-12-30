import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { Badge, Brand, Field, Loading, Notice, money } from '../components/UI';
import { CustomerAddressFields } from '../components/CustomerAddressFields';
import { cleanShopperAddress, cleanShopperBilling } from '../lib/shopper-checkout';
import type { ShopperAddress, ShopperBilling } from '../lib/shopper-checkout';
import { createStoreOfferApi, parseStoreOfferRoute } from '../lib/customer-subscription-enrollment';
import type { PublishedStoreOffer } from '../lib/customer-subscription-enrollment';

const blankAddress = (): ShopperAddress => ({ country: 'US', state: '', postal_code: '', city: '', line1: '', line2: '' });
const safeError = (error: unknown) => error instanceof Error && error.name === 'ShopperError'
  ? error.message
  : 'This published subscription offer is unavailable or could not be prepared. No card was saved and no payment was submitted.';

function AddressInputs({ address, onChange, purpose }: { address: ShopperAddress; onChange: (next: ShopperAddress) => void; purpose: 'billing' | 'shipping' }) {
  return (
    <CustomerAddressFields
      purpose={purpose}
      value={{
        line1: address.line1,
        line2: address.line2 || '',
        city: address.city,
        region: address.state,
        postalCode: address.postal_code,
        country: address.country,
      }}
      onChange={next => onChange({
        country: next.country,
        state: next.region,
        postal_code: next.postalCode,
        city: next.city,
        line1: next.line1,
        ...(next.line2 ? { line2: next.line2 } : { line2: '' }),
      })}
    />
  );
}

export function CustomerSubscriptionOfferEntry() {
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [offer, setOffer] = useState<PublishedStoreOffer | null>(null);
  const [variantId, setVariantId] = useState('');
  const [quantity, setQuantity] = useState(1);
  const [billing, setBilling] = useState<ShopperBilling>(() => ({ email: '', name: '', address: blankAddress() }));
  const [shipping, setShipping] = useState<ShopperAddress>(blankAddress);
  const [sameAddress, setSameAddress] = useState(true);
  const scope = useRef<AbortController | null>(null);
  const api = useRef<ReturnType<typeof createStoreOfferApi> | null>(null);
  const submitted = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    scope.current = controller;
    async function initialize() {
      try {
        if (window.location.search) window.history.replaceState(null, '', window.location.pathname + window.location.hash);
        const route = parseStoreOfferRoute(window.location.pathname);
        if (!route) throw new Error('Invalid subscription offer route');
        api.current = createStoreOfferApi(route);
        const loaded = await api.current.read(controller.signal);
        if (controller.signal.aborted) return;
        setOffer(loaded);
        const hashVariant = /^#variant=(gid:\/\/shopify\/ProductVariant\/[1-9][0-9]{0,19})$/.exec(window.location.hash)?.[1];
        if (hashVariant && loaded.allowedVariants.includes(hashVariant)) {
          setVariantId(hashVariant);
        } else {
          setVariantId(loaded.allowedVariants[0] || '');
        }
        if (window.location.hash) window.history.replaceState(null, '', window.location.pathname);
      } catch (err) {
        if (!controller.signal.aborted) setError(safeError(err));
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    }
    void initialize();
    return () => { controller.abort(); scope.current = null; };
  }, []);

  async function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!offer || !api.current || !scope.current || busy || submitted.current) return;
    let frozenBilling: ShopperBilling;
    let frozenShipping: ShopperAddress;
    try {
      frozenBilling = cleanShopperBilling(billing);
      frozenShipping = cleanShopperAddress(sameAddress ? frozenBilling.address : shipping);
    } catch (err) {
      setError(safeError(err));
      return;
    }
    const signal = scope.current.signal;
    setBusy(true);
    setError('');
    try {
      const target = await api.current.prepareCheckout({
        requestId: crypto.randomUUID(),
        variantId,
        quantity,
        billing: frozenBilling,
        shippingAddress: frozenShipping,
      }, signal);
      if (signal.aborted) return;
      submitted.current = true;
      window.location.assign(target);
    } catch (err) {
      if (!signal.aborted) {
        setError(safeError(err));
        setBusy(false);
      }
    }
  }

  return (
    <div className="shopper-checkout">
      <header className="shopper-header">
        <Brand />
        <span>Published subscription offer</span>
      </header>
      <main className="shopper-main">
        <div className="shopper-heading">
          <span className="eyebrow">SUBSCRIPTION SETUP</span>
          <h1>{offer?.title || 'Start your subscription'}</h1>
          <p className="muted">
            {offer ? `${offer.storeName} · ${money(Number(offer.unitGoodsMinor))} USD each · ${offer.cadence} (every ${offer.billingPeriodDays} days)` : 'Verify your address to prepare exact recurring terms.'}
          </p>
        </div>
        {offer && (
          <ol className="shopper-steps" aria-label="Subscription setup progress">
            <li className="shopper-step is-active"><span className="shopper-step-num">1</span>Address &amp; pricing</li>
            <li className="shopper-step"><span className="shopper-step-num">2</span>Sign in &amp; save card</li>
            <li className="shopper-step"><span className="shopper-step-num">3</span>Enroll &amp; confirm</li>
          </ol>
        )}
        {loading ? (
          <Loading text="Checking the published subscription offer…" />
        ) : (
          <>
            {error && <Notice error>{error}</Notice>}
            {offer && (
              <div className="shopper-columns">
                <section className="panel shopper-content">
                  <form onSubmit={prepare} className="shopper-form">
                    <fieldset disabled={busy}>
                      <legend>Contact &amp; address</legend>
                      {offer.allowedVariants.length > 1 && (
                        <Field label="Product variant">
                          <select value={variantId} onChange={event => setVariantId(event.target.value)} required>
                            {offer.allowedVariants.map(id => <option key={id} value={id}>{id}</option>)}
                          </select>
                        </Field>
                      )}
                      <div className="shopper-fields">
                        <Field label="Email">
                          <input type="email" autoComplete="email" value={billing.email} onChange={event => setBilling({ ...billing, email: event.target.value })} maxLength={254} required />
                        </Field>
                        <Field label="Full cardholder name">
                          <input autoComplete="billing name" value={billing.name} onChange={event => setBilling({ ...billing, name: event.target.value })} maxLength={120} required />
                        </Field>
                        <div className="shopper-wide">
                          <Field label="Quantity" hint={`Allowed: ${offer.supportedQuantity.min}–${offer.supportedQuantity.max} per renewal cycle.`}>
                            <input
                              type="number"
                              min={offer.supportedQuantity.min}
                              max={offer.supportedQuantity.max}
                              value={quantity}
                              onChange={event => setQuantity(Math.min(offer.supportedQuantity.max, Math.max(offer.supportedQuantity.min, Number(event.target.value) || 1)))}
                              required
                            />
                          </Field>
                        </div>
                      </div>
                      <AddressInputs address={billing.address} onChange={address => setBilling({ ...billing, address })} purpose="billing" />
                      <label className="shopper-check">
                        <input type="checkbox" checked={sameAddress} onChange={event => setSameAddress(event.target.checked)} />
                        Shipping address is the same as billing
                      </label>
                      {!sameAddress && (
                        <>
                          <h2>Shipping address</h2>
                          <AddressInputs address={shipping} onChange={setShipping} purpose="shipping" />
                        </>
                      )}
                      <button className="button primary shopper-pay" type="submit">
                        {busy ? 'Preparing verified subscription checkout…' : 'Continue to subscription setup — no charge'}
                      </button>
                    </fieldset>
                    <p className="fine-print">
                      Continuing verifies live Shopify product pricing, shipping, and tax for your address. It does not save a card, enroll you, or charge any payment.
                    </p>
                  </form>
                </section>
                <aside className="panel shopper-summary" aria-label="Published offer summary">
                  <span className="eyebrow">PUBLISHED OFFER</span>
                  <h2>{offer.title}</h2>
                  <div className="shopper-actions">
                    <Badge tone="blue">{offer.cadence}</Badge>
                    {offer.discountPercent > 0 && <Badge tone="good">{offer.discountPercent}% off goods</Badge>}
                    {offer.trialDays > 0 && <Badge tone="good">{offer.trialDays}-day free trial</Badge>}
                  </div>
                  <dl className="shopper-totals">
                    <div><dt>Unit price</dt><dd>{money(Number(offer.unitGoodsMinor))} USD</dd></div>
                    <div><dt>Quantity</dt><dd>{quantity}</dd></div>
                    <div><dt>Billing cycle</dt><dd>Every {offer.billingPeriodDays} days</dd></div>
                    <div className="shopper-total"><dt>Estimated goods</dt><dd>{money(Number(offer.unitGoodsMinor) * quantity)} USD</dd></div>
                  </dl>
                  {offer.discountPercent > 0 && <p>{offer.discountPercent}% subscription discount applied on the goods total.</p>}
                  {offer.trialDays > 0 && <Notice>{offer.trialDays}-day free trial. No charge during the trial.</Notice>}
                  <p className="fine-print">
                    {offer.taxMode === 'exclusive'
                      ? 'Tax-exclusive: actual tax and shipping are verified on the next step for your address.'
                      : 'Tax-inclusive: actual shipping and tax breakdown are verified on the next step for your address.'}
                  </p>
                  {offer.deliveryLeadDays !== undefined && (
                    <p className="fine-print">Requested dispatch: {offer.deliveryLeadDays} days after each scheduled renewal (not a promised arrival date).</p>
                  )}
                  <div className="shopper-trust-row">
                    <span className="shopper-trust-chip">No charge on this step</span>
                    <span className="shopper-trust-chip">Cancel anytime in portal</span>
                  </div>
                  <p className="fine-print">Next step: sign in with Whop in your browser, review exact recurring terms, save a card with no charge, enroll, and confirm the first payment. Card only; no Shop Pay.</p>
                </aside>
              </div>
            )}
          </>
        )}
      </main>
      <footer className="shopper-footer">Powered by Mulch · No card is charged on this step.</footer>
    </div>
  );
}
