import * as React from 'react';
import type { Requester } from '../lib/api';
import { describeError, storePath } from '../lib/api';
import { Badge, Panel, Field, Notice, money } from '../components/UI';
import { StorefrontConnectorInstall } from './StorefrontConnector';
type Review = { id: string; storeId: string; accountId: string; productId: string; taxCodeId: string; taxMode: string; allowedVariants: string[]; shippingResourceId: string; shippingVersion: number; expiresAt: string };
type Activation = { schemaReady: boolean; enabled: boolean; current: boolean; mode: 'verification' | 'live' | null; scopes: string[]; maxGrossMinor: string | null; reservedGrossMinor: string; reservedPayments: number; maxPayments: number | null; expiresAt: string | null; reason: string | null };
type Status = { sourceImplemented: boolean; schemaReady: boolean; canApprove: boolean; review: Review | null; reviewCurrent?: boolean; paymentsEnabled?: boolean; storefrontUrl: string; message: string; activation?: Activation };
const activationFeatures = [
  { scope: 'one_time', label: 'One-time checkout' },
  { scope: 'subscription', label: 'Subscriptions' },
  { scope: 'upsell', label: 'Saved-card upsells' },
  { scope: 'retention', label: 'Retention' },
];
function remainingSpend(activation: Activation | undefined): string | null {
  if (!activation || typeof activation.maxGrossMinor !== 'string' || typeof activation.reservedGrossMinor !== 'string'
    || !/^\d+$/.test(activation.maxGrossMinor) || !/^\d+$/.test(activation.reservedGrossMinor)) return null;
  const remaining = BigInt(activation.maxGrossMinor) - BigInt(activation.reservedGrossMinor);
  return money((remaining > 0n ? remaining : 0n).toString());
}
function remainingAttempts(activation: Activation | undefined): number | null {
  if (!activation || activation.maxPayments === null || !Number.isSafeInteger(activation.maxPayments) || activation.maxPayments < 0
    || !Number.isSafeInteger(activation.reservedPayments) || activation.reservedPayments < 0) return null;
  return Math.max(0, activation.maxPayments - activation.reservedPayments);
}
export function ShopperReview({ storeId, shopDomain = '', csrf, api, showConnector = true }: { storeId: string; shopDomain?: string; csrf: string; api: Requester; showConnector?: boolean }) {
  const [status, setStatus] = React.useState<Status | null>(null);
  const [error, setError] = React.useState(''); const [message, setMessage] = React.useState(''); const [busy, setBusy] = React.useState(false);
  const [productId, setProductId] = React.useState(''); const [variants, setVariants] = React.useState('');
  const [taxMode, setTaxMode] = React.useState('exclusive'); const [shippingId, setShippingId] = React.useState(''); const [shippingVersion, setShippingVersion] = React.useState('1');
  const [confirmed, setConfirmed] = React.useState(false); const [revision, setRevision] = React.useState(0);
  const generation = React.useRef(0);
  const scope = React.useRef({ storeId, csrf, api });
  if (scope.current.storeId !== storeId || scope.current.csrf !== csrf || scope.current.api !== api) {
    generation.current++;
    scope.current = { storeId, csrf, api };
  }
  function applyStatus(value: Status) {
    setStatus(value); const review = value.review;
    setProductId(review?.productId ?? ''); setVariants(review?.allowedVariants.join('\n') ?? ''); setTaxMode(review?.taxMode ?? 'exclusive');
    setShippingId(review?.shippingResourceId ?? ''); setShippingVersion(String(review?.shippingVersion ?? 1));
  }
  React.useEffect(() => {
    const version = ++generation.current; setStatus(null); setError(''); setMessage(''); setBusy(false); setConfirmed(false);
    api<Status>(storePath(storeId, 'shopper-checkout')).then(value => {
      if (version === generation.current) applyStatus(value);
    }).catch(err => { if (version === generation.current) setError(describeError(err)); });
    return () => { generation.current++; };
  }, [api, storeId, csrf, revision]);
  async function save(revoke = false) {
    if (busy || !confirmed || !status?.canApprove || !status.schemaReady) return;
    const version = generation.current; setBusy(true); setError(''); setMessage('');
    try {
      await api(revoke ? '/api/admin/shopper-reviews/revoke' : '/api/admin/shopper-reviews', { method: 'POST', csrf,
        body: revoke ? { storeId } : { storeId, productId, taxMode, allowedVariants: variants.split(/[\s,]+/).filter(Boolean),
          shippingResourceId: shippingId, shippingVersion: Number(shippingVersion), expiresAt: new Date(Date.now() + 29 * 86400000).toISOString() } });
      if (version !== generation.current) return;
      setStatus(null); setConfirmed(false);
      setMessage(revoke ? 'Checkout review revoked. No refund or replacement payment was made.' : 'Exact native store review saved. Customer payments have not been activated.');
      // A successful POST is not the current selected store's status. Read it
      // again before showing approval, especially after revocation/version changes.
      const next = await api<Status>(storePath(storeId, 'shopper-checkout'));
      if (version === generation.current) applyStatus(next);
    } catch (err) { if (version === generation.current) setError(describeError(err)); }
    finally { if (version === generation.current) setBusy(false); }
  }
  const reviewApproved = status?.review !== null && status?.review !== undefined && status.reviewCurrent === true;
  const activation = status?.activation;
  const activationEnabled = activation?.enabled === true && status?.paymentsEnabled === true;
  const spendRemaining = remainingSpend(activation);
  const attemptsRemaining = remainingAttempts(activation);
  return <Panel title="Storefront checkout connection" action={<button className="button small" disabled={busy} onClick={() => setRevision(value => value + 1)}>Reload review</button>}>
    {error && <Notice error>{error}</Notice>}{message && <Notice>{message}</Notice>}
    <p>The hosted script sends this store’s Shopify cart to its Mulch checkout. Connecting Shopify or copying the destination URL does not activate customer payments. Mulch’s fee comes from merchant proceeds; buyers pay no extra Mulch fee.</p>
    {!status && !error && <p role="status">Checking this store’s checkout connection…</p>}
    {status && <>
      <div className="readiness-list" aria-label="Storefront connection status">
        <div className="data-row"><span>Checkout database</span><Badge tone={status.schemaReady ? 'good' : 'warn'}>{status.schemaReady ? 'Ready' : 'Not ready'}</Badge></div>
        <div className="data-row"><span>Store review</span><Badge tone={reviewApproved ? 'good' : 'warn'}>{reviewApproved ? `Approved through ${status.review!.expiresAt}` : status.review ? 'Needs review again' : 'Not approved'}</Badge></div>
        <div className="data-row"><span>Customer payments</span><Badge tone={status.paymentsEnabled === true ? 'blue' : 'warn'}>{status.paymentsEnabled === true ? 'Configured — each cart is verified separately' : 'Disabled'}</Badge></div>
      </div>
      {!status.schemaReady && <Notice>The checkout database installation is not complete. Mulch must resolve this before review or checkout can proceed.</Notice>}
      {!reviewApproved && <Notice>{status.review ? 'The saved review no longer matches current setup. Mulch must review the current shipping configuration again.' : 'This store has no approved catalog, tax and shipping review yet. Save shipping zones, then have Mulch approve the exact store review. A successful payment test is not required to save this review.'}</Notice>}
      {status.paymentsEnabled !== true && <Notice>Customer payments are still disabled. Use the Mulch checkout button in your storefront preview: the destination can confirm receipt of the cart without creating a checkout or starting a payment. Payment fields stay unavailable until Mulch completes controlled payment acceptance and activates checkout. Do not publish the replacement checkout yet.</Notice>}
      <section aria-label="Staged activation">
        <h3>Staged activation</h3>
        <div className="readiness-list">
          <div className="data-row"><span>Activation status</span><Badge tone={activationEnabled ? 'good' : 'warn'}>{activationEnabled ? 'One-time payments enabled' : 'Disabled'}</Badge></div>
          {activation?.mode && <div className="data-row"><span>Activation mode</span><Badge>{activation.mode === 'verification' ? 'Controlled verification' : 'Approved live scope'}</Badge></div>}
          {activationFeatures.map(feature => <div className="data-row" key={feature.scope}><span>{feature.label} ({feature.scope})</span><Badge tone={activation?.current === true && activation.scopes.includes(feature.scope) ? 'blue' : 'warn'}>{activation?.current === true && activation.scopes.includes(feature.scope) ? 'Approved scope' : 'Disabled'}</Badge></div>)}
          {spendRemaining !== null && <div className="data-row"><span>Remaining spend (USD)</span><span>{spendRemaining}</span></div>}
          {attemptsRemaining !== null && <div className="data-row"><span>Remaining payment attempts</span><span>{attemptsRemaining}</span></div>}
        </div>
        <p>One-time checkout is verified first. Subscriptions, saved-card upsells and retention stay disabled until separately approved.</p>
        <p className="fine-print">Scope approval does not verify a cart or payment. This read-only status does not start a payment.</p>
        {activation?.reason && <p className="muted">{activation.reason}</p>}
      </section>
      <Field label="Portable storefront URL" hint="Destination used by this store’s hosted script, not a connection or activation link. Opening it directly has no cart; use the storefront’s Mulch checkout button for cart handoff."><input readOnly value={status.storefrontUrl} /></Field>
      <a className="button small" href={`/checkout/store/${encodeURIComponent(storeId)}`} target="_blank" rel="noopener noreferrer">Check checkout availability</a>
      <p className="fine-print">On an unpublished theme, save the script and open the storefront preview from Online Store → Themes → Preview. The theme editor intentionally disables checkout; a password-protected storefront also needs your store password. This check does not create a checkout, start a payment or publish a theme.</p>
      <p className="muted">{status.message}</p>
      {status.review && <p className="fine-print">Whop product {status.review.productId}; tax classification {status.review.taxCodeId}; shipping version {status.review.shippingVersion}.</p>}
      {showConnector && <StorefrontConnectorInstall key={storeId} storeId={storeId} shopDomain={shopDomain} />}
      {status.canApprove ? <>
        <h3>Owner checkout review</h3>
        <p>Use the actual store-bound Whop product with the correct tax classification for every allowed physical variant. This form reads native store/account/product data; it cannot create a product or enable payments.</p>
        <Field label="Store UUID"><input readOnly value={storeId} autoComplete="off" /></Field>
        <Field label="Store-bound Whop product ID"><input value={productId} onChange={event => setProductId(event.target.value)} placeholder="prod_…" autoComplete="off" /></Field>
        <Field label="Allowed Shopify Variant GIDs" hint="One per line. Only ACTIVE, taxable, physical, nonbundle, one-time variants are supported."><textarea value={variants} onChange={event => setVariants(event.target.value)} rows={4} /></Field>
        <Field label="Shopify native tax treatment"><select value={taxMode} onChange={event => setTaxMode(event.target.value)}><option value="exclusive">Tax added to prices</option><option value="inclusive">Tax included in prices</option></select></Field>
        <Field label="Saved Mulch shipping resource UUID"><input value={shippingId} onChange={event => setShippingId(event.target.value)} /></Field>
        <Field label="Reviewed shipping version"><input inputMode="numeric" value={shippingVersion} onChange={event => setShippingVersion(event.target.value)} /></Field>
        <label><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} /> I reviewed the native catalog, product tax classification and shipping configuration.</label>
        <div className="row wrap"><button className="button primary" disabled={busy || !confirmed || !status.schemaReady} onClick={() => { void save(); }}>Approve exact review</button><button className="button" disabled={busy || !confirmed || !status.schemaReady} onClick={() => { void save(true); }}>Revoke review</button></div>
      </> : <p>Mulch must review this store’s catalog, shipping and payment setup before activation. <a href={`mailto:main@mulchcheckout.com?subject=${encodeURIComponent(`Checkout review for ${shopDomain || storeId}`)}`}>Contact Mulch for store review</a>.</p>}
    </>}
  </Panel>;
}
