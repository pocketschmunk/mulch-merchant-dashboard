import * as React from 'react';
import type { Requester } from '../lib/api';
import { describeError, storePath } from '../lib/api';
import { Panel, Field, Notice } from '../components/UI';
import { StorefrontConnectorInstall } from './StorefrontConnector';
type Review = { id: string; storeId: string; accountId: string; productId: string; taxCodeId: string; taxMode: string; allowedVariants: string[]; shippingResourceId: string; shippingVersion: number; expiresAt: string };
type Status = { sourceImplemented: boolean; schemaReady: boolean; canApprove: boolean; review: Review | null; storefrontUrl: string; message: string };
export function ShopperReview({ storeId, shopDomain = '', csrf, api, showConnector = true }: { storeId: string; shopDomain?: string; csrf: string; api: Requester; showConnector?: boolean }) {
  const [status, setStatus] = React.useState<Status | null>(null);
  const [error, setError] = React.useState(''); const [message, setMessage] = React.useState(''); const [busy, setBusy] = React.useState(false);
  const [productId, setProductId] = React.useState(''); const [variants, setVariants] = React.useState('');
  const [taxMode, setTaxMode] = React.useState('exclusive'); const [shippingId, setShippingId] = React.useState(''); const [shippingVersion, setShippingVersion] = React.useState('1');
  const [target, setTarget] = React.useState(storeId); const [confirmed, setConfirmed] = React.useState(false); const [revision, setRevision] = React.useState(0);
  const generation = React.useRef(0);
  React.useEffect(() => {
    const version = ++generation.current; setStatus(null); setError(''); setMessage(''); setBusy(false); setTarget(storeId); setConfirmed(false);
    api<Status>(storePath(storeId, 'shopper-checkout')).then(value => {
      if (version !== generation.current) return;
      setStatus(value); const review = value.review;
      setProductId(review?.productId ?? ''); setVariants(review?.allowedVariants.join('\n') ?? ''); setTaxMode(review?.taxMode ?? 'exclusive');
      setShippingId(review?.shippingResourceId ?? ''); setShippingVersion(String(review?.shippingVersion ?? 1));
    }).catch(err => { if (version === generation.current) setError(describeError(err)); });
    return () => { generation.current++; };
  }, [api, storeId, csrf, revision]);
  async function save(revoke = false) {
    const version = generation.current; setBusy(true); setError(''); setMessage('');
    try {
      await api(revoke ? '/api/admin/shopper-reviews/revoke' : '/api/admin/shopper-reviews', { method: 'POST', csrf,
        body: revoke ? { storeId: target } : { storeId: target, productId, taxMode, allowedVariants: variants.split(/[\s,]+/).filter(Boolean),
          shippingResourceId: shippingId, shippingVersion: Number(shippingVersion), expiresAt: new Date(Date.now() + 29 * 86400000).toISOString() } });
      if (version !== generation.current) return;
      setMessage(revoke ? 'Checkout review revoked. No refund or replacement payment was made.' : 'Exact native store review saved. Customer payments have not been activated.');
      setConfirmed(false);
    } catch (err) { if (version === generation.current) setError(describeError(err)); }
    finally { if (version === generation.current) setBusy(false); }
  }
  return <Panel title="Storefront checkout connection" action={<button className="button small" disabled={busy} onClick={() => setRevision(value => value + 1)}>Reload review</button>}>
    {error && <Notice error>{error}</Notice>}{message && <Notice>{message}</Notice>}
    <p>The Shopify cart connects to this store’s public Whop checkout. Mulch’s fee is deducted from merchant proceeds; buyers pay no extra Mulch fee. Merchant subscription billing stays separate.</p>
    {status && <>
      {!status.schemaReady && <Notice>The explicit checkout database installation is not complete. No review can be saved yet.</Notice>}
      <p><strong>Store review:</strong> {status.review ? `Approved through ${status.review.expiresAt}` : 'Not approved'}</p>
      <Field label="Portable storefront URL" hint="Public checkout destination for this store’s hosted checkout script. It is not live until the script is added and the store review is approved."><input readOnly value={status.storefrontUrl} /></Field>
      <p className="muted">{status.message}</p>
      {status.review && <p className="fine-print">Whop product {status.review.productId}; tax classification {status.review.taxCodeId}; shipping version {status.review.shippingVersion}.</p>}
      {showConnector && <StorefrontConnectorInstall key={storeId} storeId={storeId} shopDomain={shopDomain} />}
      {status.canApprove ? <>
        <h3>Owner checkout review</h3>
        <p>Use the actual store-bound Whop product with the correct tax classification for every allowed physical variant. This form reads native store/account/product data; it cannot create a product or enable payments.</p>
        <Field label="Store UUID"><input value={target} onChange={event => setTarget(event.target.value)} autoComplete="off" /></Field>
        <Field label="Store-bound Whop product ID"><input value={productId} onChange={event => setProductId(event.target.value)} placeholder="prod_…" autoComplete="off" /></Field>
        <Field label="Allowed Shopify Variant GIDs" hint="One per line. Only ACTIVE, taxable, physical, nonbundle, one-time variants are supported."><textarea value={variants} onChange={event => setVariants(event.target.value)} rows={4} /></Field>
        <Field label="Shopify native tax treatment"><select value={taxMode} onChange={event => setTaxMode(event.target.value)}><option value="exclusive">Tax added to prices</option><option value="inclusive">Tax included in prices</option></select></Field>
        <Field label="Saved Mulch shipping resource UUID"><input value={shippingId} onChange={event => setShippingId(event.target.value)} /></Field>
        <Field label="Reviewed shipping version"><input inputMode="numeric" value={shippingVersion} onChange={event => setShippingVersion(event.target.value)} /></Field>
        <label><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} /> I reviewed the native catalog, product tax classification and shipping configuration.</label>
        <div className="row wrap"><button className="button primary" disabled={busy || !confirmed || !status.schemaReady} onClick={() => { void save(); }}>Approve exact review</button><button className="button" disabled={busy || !confirmed || !status.schemaReady} onClick={() => { void save(true); }}>Revoke review</button></div>
      </> : <p>Contact Mulch to review this store’s catalog, shipping and payment setup before activation.</p>}
    </>}
  </Panel>;
}
