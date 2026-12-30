import * as React from 'react';
import type { Requester } from '../lib/api';
import { describeError, storePath } from '../lib/api';
import type { ShopifyStatus, Store } from '../types';
import { Badge, Field, Loading, Notice, Panel } from '../components/UI';
import { ShopperReview } from './ShopperReview';
import { ShopperOperations } from './ShopperOperations';
import {
  canConnectMerchantPayments, isCurrentMerchantPaymentOperation, loadMerchantPayments,
  merchantCountries, merchantCountryName, merchantVerificationFresh,
  configureMerchantPaymentTax, requestMerchantPaymentAction, safeMerchantWhopUrl,
} from '../lib/merchant-payments';
import type { MerchantPaymentAction, MerchantPaymentScope, MerchantPaymentsStatus, MerchantTaxRemittedBy } from '../lib/merchant-payments';

export function MerchantPaymentsPanel({ status, shopifyReady, country, busy = false, error = '', message = '', readiness,
  onCountryChange, onAction, onConfigureTax, onReload }: {
  status: MerchantPaymentsStatus | null; shopifyReady: boolean; country: string; busy?: boolean;
  error?: string; message?: string; readiness?: React.ReactNode;
  onCountryChange?: (country: string) => void; onAction?: (action: MerchantPaymentAction) => void;
  onConfigureTax?: (taxRemittedBy: MerchantTaxRemittedBy) => void; onReload?: () => void;
}) {
  const available = canConnectMerchantPayments(status, shopifyReady);
  const verified = merchantVerificationFresh(status);
  const countryLocked = status?.accountCreated || status?.state === 'provisioning' || status?.state === 'blocked';
  const label = !status?.configured || !status.ready ? 'Not configured' : verified ? 'Whop verification complete' :
    status.state === 'blocked' ? 'Onboarding needs review' : status.accountCreated ? 'Verification not finished' :
    status.state === 'provisioning' ? 'Account creation pending' : 'Not connected';
  const taxLabel = status?.taxRemittedBy === 'whop' ? 'Whop collects and remits' :
    status?.taxRemittedBy === 'self' ? 'Whop calculates, merchant remits' :
    status?.taxRemittedBy === 'none' ? 'Not configured (quotes $0.00)' : null;
  return <Panel title="Connect merchant payments" action={onReload && <button type="button" className="button small" disabled={busy} onClick={onReload}>Reload status</button>}>
    {readiness}
    {error && <Notice error>{error}</Notice>}
    {message && <Notice>{message}</Notice>}
    {status === null ? error ? <p className="muted">Current status could not be confirmed. Reload status before continuing; this does not create another account.</p> : <Loading text="Loading merchant onboarding status…" /> : <>
      <div className="data-row"><span>Whop account for this store</span><Badge tone={verified ? 'good' : 'warn'}>{label}</Badge></div>
      {status.accountCreated && taxLabel && <div className="data-row"><span>Whop sales tax collection</span><Badge tone={status.taxRemittedBy === 'none' ? 'warn' : 'good'}>{taxLabel}</Badge></div>}
      {!status.configured || !status.ready ? <Notice>The merchant-account provider or database setup is not ready. No account can be created yet.</Notice> : null}
      {!shopifyReady && <Notice>Connect and approve this store’s Shopify app in Store &amp; Shopify first.</Notice>}
      {status.accountCreated && status.taxRemittedBy === 'none' && <Notice>Whop initialized this connected account with tax collection off. Enable Whop tax collection so US checkouts calculate sales tax.</Notice>}
      <p>Each store has its own Whop account and balance. Connect creates a new account for this store using your verified Mulch sign-in email. An existing Whop login can be reused, but a separately created business cannot be attached here.</p>
      <Field label="Country of the person or company being verified" hint="Use the actual registered country, not your customers’ location. Availability is confirmed by Whop during onboarding.">
        <select value={status.registeredCountry ?? country} disabled={busy || !available || Boolean(countryLocked)}
          onChange={event => onCountryChange?.(event.target.value)}>
          {!country && !status.registeredCountry && <option value="">Select a country</option>}
          {merchantCountries.map(item => <option key={item.code} value={item.code}>{item.name}</option>)}
        </select>
      </Field>
      {status.registeredCountry && <p className="muted">This account is bound to {merchantCountryName(status.registeredCountry)}. Account and country replacement are support-only.</p>}
      <ol>
        <li>Start Whop’s hosted setup from the Mulch Connect payments or Continue verification link in this tab.</li>
        <li>Use a mobile phone rather than the desktop browser for identity document and selfie verification.</li>
        <li>If Whop provides its own QR code or phone handoff, use it to continue verification on your phone for the same store account.</li>
        <li>Complete identity, business and bank details truthfully at Whop, not in Mulch.</li>
        <li>After completing verification on your phone, return to the original Mulch browser/tab and click Refresh verification to read Whop’s current decision. Returning does not prove approval.</li>
        <li>Continue verification resumes the same store account; do not create another account.</li>
      </ol>
      <div className="row wrap">
        <button type="button" className="button primary" disabled={busy || !available || !(status.registeredCountry ?? country)} onClick={() => onAction?.('connect')}>
          {status.accountCreated ? 'Continue verification' : status.state === 'provisioning' ? 'Resume connection' : 'Connect payments'}
        </button>
        <button type="button" className="button" disabled={busy || !available || !status.accountCreated} onClick={() => onAction?.('refresh')}>Refresh verification</button>
        <button type="button" className="button" disabled={busy || !available || !verified} onClick={() => onAction?.('payouts')}>Manage payouts</button>
        {status.accountCreated && status.taxRemittedBy === 'none' && <button type="button" className="button" disabled={busy || !available} onClick={() => onConfigureTax?.('whop')}>Enable Whop tax collection</button>}
      </div>
      {status.checkedAt && <p className="muted">Last verification check: {status.checkedAt}. Evidence expires after five minutes.</p>}
      {status.message && <p className="muted">{status.message}</p>}
      {verified && <Notice>Whop verification is complete. Live checkout still requires store review and separate payment activation; this step does not enable customer charges.</Notice>}
      <p className="fine-print">Identity documents and bank details are entered at Whop, not Mulch. Payments and payouts remain subject to provider availability, review, holds, reserves and timing. Forecast revenue is not available bank cash.</p>
    </>}
  </Panel>;
}

export function MerchantPayments({ store, ownerId, csrf, api, onChanged, readiness, showOperations = true }: {
  store: Store; ownerId: string; csrf: string; api: Requester; onChanged: () => Promise<void>; readiness?: React.ReactNode; showOperations?: boolean;
}) {
  const [status, setStatus] = React.useState<MerchantPaymentsStatus | null>(null);
  const [shopifyReady, setShopifyReady] = React.useState(false);
  const [country, setCountry] = React.useState(store.country);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState('');
  const [message, setMessage] = React.useState('');
  const [revision, setRevision] = React.useState(0);
  const generation = React.useRef(0);
  const binding = React.useRef({ storeId: store.id, shopDomain: store.shopDomain, ownerId, csrf });
  binding.current = { storeId: store.id, shopDomain: store.shopDomain, ownerId, csrf };
  const current = (start: MerchantPaymentScope) => isCurrentMerchantPaymentOperation(start, { ...binding.current, generation: generation.current });

  React.useEffect(() => {
    const scope = { ...binding.current, generation: ++generation.current };
    setStatus(null); setShopifyReady(false); setCountry(store.country); setBusy(false); setError(''); setMessage('');
    Promise.all([
      loadMerchantPayments(api, scope.storeId),
      api<ShopifyStatus>(storePath(scope.storeId, 'shopify/status')),
    ]).then(([payments, shopify]) => {
      if (!current(scope)) return;
      setStatus(payments); setCountry(payments.registeredCountry ?? store.country);
      setShopifyReady(shopify.connected === true && shopify.status === 'connected' && shopify.shopDomain === scope.shopDomain);
    }).catch(err => { if (current(scope)) setError(describeError(err)); });
    return () => { generation.current++; };
  }, [api, store.id, store.shopDomain, store.country, ownerId, csrf, revision]);

  async function act(action: MerchantPaymentAction) {
    if (busy || !canConnectMerchantPayments(status, shopifyReady)) return;
    const scope = { ...binding.current, generation: ++generation.current };
    const selectedCountry = status?.registeredCountry ?? country;
    setBusy(true); setError(''); setMessage('');
    try {
      const response = await requestMerchantPaymentAction(api, scope, action, selectedCountry);
      if (!current(scope)) return;
      setStatus(response); setCountry(response.registeredCountry ?? selectedCountry);
      await onChanged();
      if (!current(scope)) return;
      if (response.url) {
        const safe = safeMerchantWhopUrl(response.url, response.expiresAt);
        if (!safe) throw new Error('Whop returned an unsafe or expired link. No redirect was opened.');
        setMessage('Opening this store’s Whop account in the same tab…');
        window.location.assign(safe);
      } else {
        setMessage(action === 'refresh' ? 'Current provider verification checked. No new account was created.' : 'Onboarding state saved. No customer payments were activated.');
      }
    } catch (err) {
      if (current(scope)) { setError(describeError(err)); setStatus(null); }
    } finally { if (current(scope)) setBusy(false); }
  }
  async function configureTax(taxRemittedBy: MerchantTaxRemittedBy) {
    if (busy || !canConnectMerchantPayments(status, shopifyReady) || !status?.accountCreated) return;
    const scope = { ...binding.current, generation: ++generation.current };
    setBusy(true); setError(''); setMessage('');
    try {
      const response = await configureMerchantPaymentTax(api, scope, taxRemittedBy);
      if (!current(scope)) return;
      setStatus(response);
      await onChanged();
      if (!current(scope)) return;
      setMessage('Whop sales tax configuration updated and verification evidence refreshed.');
    } catch (err) {
      if (current(scope)) { setError(describeError(err)); setStatus(null); }
    } finally { if (current(scope)) setBusy(false); }
  }

  return <><MerchantPaymentsPanel status={status} shopifyReady={shopifyReady} country={country} busy={busy}
    error={error} message={message} readiness={readiness} onCountryChange={setCountry} onAction={action => { void act(action); }}
    onConfigureTax={mode => { void configureTax(mode); }} onReload={() => setRevision(value => value + 1)} />
    {showOperations && <><ShopperReview storeId={store.id} csrf={csrf} api={api} />
      <ShopperOperations key={store.id} storeId={store.id} api={api} /></>}</>;
}
