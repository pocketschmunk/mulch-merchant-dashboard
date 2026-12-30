import { useState } from 'react';
import type { FormEvent } from 'react';
import type { Access, Session, Store } from '../types';
import type { Requester } from '../lib/api';
import { describeError } from '../lib/api';
import { unassignedEntitlements } from '../lib/routes';
import { Brand, Badge, Field, Notice } from '../components/UI';
import { MerchantBillingRecovery } from '../components/MerchantBillingRecovery';
import { merchantCountries } from '../lib/merchant-payments';
export const purchasePlans = [
  { code: 'standard', name: 'Standard', price: '$150', detail: 'One-time checkout operations', features: ['Checkout block builder and branding', 'One-time offers, discounts and surveys', 'Checkout analytics and configuration', 'Shipping, integration and design-test drafts'] },
  { code: 'premium', name: 'Premium', price: '$250', detail: 'Standard + recurring subscriptions', features: ['Everything in Standard', 'Customer subscription rules', 'Portal and cancellation configuration', 'Subscription-specific MRR and renewal reporting'] },
];
export function PlanCards() {
  return <div className="plan-grid">{purchasePlans.map(plan => <section className="plan-card" key={plan.code}><div className="row between"><h3>{plan.name}</h3>{plan.code === 'premium' && <Badge tone="blue">Recurring</Badge>}</div><p className="plan-price">{plan.price}<small>/ month per store</small></p><p className="muted">{plan.detail}</p><ul>{plan.features.map(feature => <li key={feature}>{feature}</li>)}</ul><a className={`button ${plan.code === 'premium' ? 'primary' : ''}`} href={`https://pay.mulchcheckout.com/?plan=${plan.code}`} target="_blank" rel="noopener noreferrer">Purchase {plan.name} ↗</a></section>)}</div>;
}
export function PurchasePage({ session, access, error, busy, refresh, logout }: { session: Session; access: Access | null; error: string; busy: boolean; refresh: () => Promise<void>; logout: () => Promise<void> }) {
  return <div className="gate-page">
    <header className="gate-header"><Brand /><div className="row"><span className="muted">{session.user?.email}</span><button className="button small" onClick={logout}>Sign out</button></div></header>
    <main className="gate-content">
      <span className="eyebrow">PAID MEMBERSHIP REQUIRED</span>
      <h1>Your money, when you need it</h1><p className="lead">Choose a plan or repair your existing subscription to open your merchant workspace.</p>
      <Notice>Signing in is not dashboard access. Each store needs its own active paid membership, verified by the server. There is no free workspace or public dashboard.</Notice>
      {error && <Notice error>{error}</Notice>}
      <MerchantBillingRecovery />
      <PlanCards />
      <section className="panel"><h2>Already purchased?</h2><p className="muted">Return here and refresh verification. A checkout return URL or success message cannot activate your account.</p><div className="row wrap"><button className="button primary" onClick={refresh} disabled={busy}>{busy ? 'Verifying payment…' : 'Refresh payment verification'}</button><Badge tone={access?.verification.configured ? 'warn' : 'neutral'}>{access?.verification.configured ? 'Awaiting active paid proof' : 'Provider verification unavailable'}</Badge></div><p className="muted">{access?.verification.message ?? 'No server payment proof is available. Access remains closed.'}</p></section>
      <p className="fine-print">Both plans share the earned tax-inclusive per-sale rate: 2.8% below $50,000; 1.5% from $50,000; 0.5% from $250,000 lifetime Mulch-processed gross per store. The entire crossing payment receives the lower rate; earned rates never increase. Whop processing charges are separate. Configuration is not provider activation.</p>
    </main>
  </div>;
}
export function StoreCreator({ access, csrf, api, onCreated, onCancel }: { access: Access; csrf: string; api: Requester; onCreated: (store: Store) => Promise<void>; onCancel?: () => void }) {
  const available = unassignedEntitlements(access);
  const [name, setName] = useState(''); const [shopDomain, setShopDomain] = useState(''); const [country, setCountry] = useState('US');
  const [entitlementId, setEntitlementId] = useState(available[0]?.id ?? ''); const [busy, setBusy] = useState(false); const [error, setError] = useState('');
  async function submit(event: FormEvent) {
    event.preventDefault(); setError('');
    if (!available.some(item => item.id === entitlementId)) { setError('Select an active unassigned membership returned by the server.'); return; }
    setBusy(true);
    try { const { store } = await api<{ store: Store }>('/api/stores', { method: 'POST', csrf, body: { name, shopDomain, country, entitlementId } }); await onCreated(store); }
    catch (err) { setError(describeError(err)); } finally { setBusy(false); }
  }
  return <section className="panel"><div className="panel-head"><h2>Bind a purchased membership to your store</h2>{onCancel && <button className="button small" onClick={onCancel}>Close</button>}</div><p className="muted">Each verified paid membership can be bound once. The server chooses the plan from that membership, never from a browser field.</p>{error && <Notice error>{error}</Notice>}{available.length ? <form className="form-grid" onSubmit={submit}><Field label="Store name"><input required maxLength={100} value={name} onChange={event => setName(event.target.value)} /></Field><Field label="Shopify domain" hint="Your store’s myshopify.com domain."><input required placeholder="your-store.myshopify.com" value={shopDomain} onChange={event => setShopDomain(event.target.value)} pattern="[a-zA-Z0-9-]+\.myshopify\.com" /></Field><Field label="Declared country" hint="Select your store’s country for setup; business country remains unverified until provider review."><select required value={country} onChange={event => setCountry(event.target.value)}>{!country && <option value="">Select a country</option>}{merchantCountries.map(item => <option key={item.code} value={item.code}>{item.name}</option>)}</select></Field><Field label="Purchased membership"><select required value={entitlementId} onChange={event => setEntitlementId(event.target.value)}>{available.map(item => <option key={item.id} value={item.id}>{item.plan === 'premium' ? 'Premium' : 'Standard'} · {item.id.slice(0, 8)}</option>)}</select></Field><div className="span-all"><button className="button primary" disabled={busy}>{busy ? 'Binding membership…' : 'Create paid store'}</button></div></form> : <Notice>No active unassigned membership is available. Purchase an additional membership for another store, then refresh payment verification. Existing bindings cannot be reused.</Notice>}</section>;
}
