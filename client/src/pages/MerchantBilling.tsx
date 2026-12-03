import { useEffect, useState } from 'react';
import type { MerchantBillingSnapshot, Store } from '../types';
import type { Requester } from '../lib/api';
import { describeError } from '../lib/api';
import { currentMerchantBilling, loadMerchantBilling } from '../lib/merchant-billing';
import { Badge, Loading, Notice, Panel } from '../components/UI';
import { MerchantBillingRecovery } from '../components/MerchantBillingRecovery';
import { PlanCards } from './Purchase';

export function MerchantBillingSummary({ store, snapshot, error = '' }: { store: Store; snapshot: MerchantBillingSnapshot | null; error?: string }) {
  const current = currentMerchantBilling(snapshot, store);
  return <Panel title="Current paid store membership">
    {error ? <Notice error>{error}</Notice> : current ? <>
      <div className="row"><Badge tone="blue">{snapshot!.plan}</Badge><Badge tone="good">Active paid access verified</Badge></div>
      <div className="data-row"><span>Bound store</span><strong>{store.name}</strong></div>
      <div className="data-row"><span>Paid access through · UTC</span><span>{snapshot!.paidAccessUntil}</span></div>
      <div className="data-row"><span>Verification lease through · UTC</span><span>{snapshot!.verificationExpiresAt}</span></div>
      <p className="muted">These are the server-verified access boundaries for this store, not a new invoice, next charge date or guarantee of future payment. Membership checks refresh automatically while this tab is visible.</p>
    </> : snapshot ? <Notice>Refresh payment verification before displaying current paid membership details. Expired or mismatched evidence is not shown as active.</Notice> : <Loading />}
  </Panel>;
}

export function MerchantBillingPage({ store, api, refreshAccess }: { store: Store; api: Requester; refreshAccess: () => Promise<void> }) {
  const [snapshot, setSnapshot] = useState<MerchantBillingSnapshot | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    setSnapshot(null); setError('');
    loadMerchantBilling(api, store, () => active).then(value => {
      if (active && value) setSnapshot(value);
    }).catch(err => { if (active) { setSnapshot(null); setError(describeError(err)); } });
    return () => { active = false; };
  }, [api, store]);
  async function refresh() {
    if (busy) return;
    setBusy(true); setError(''); setSnapshot(null);
    try { await refreshAccess(); }
    catch (err) { setError(describeError(err)); }
    finally { setBusy(false); }
  }
  // A store switch immediately suppresses the previous store's summary, even
  // before the cleanup effect runs. Requests cannot authorize anything here.
  const visible = snapshot?.storeId === store.id && snapshot.plan === store.plan ? snapshot : null;
  return <div className="stack">
    <MerchantBillingSummary store={store} snapshot={visible} error={error} />
    <MerchantBillingRecovery mode="manage" />
    <Panel title="Refresh paid access"><p className="muted">Billing changes in Whop do not change your browser’s entitlement. Refresh payment verification to check the existing membership. This never creates a charge or replaces a store binding.</p><button className="button" onClick={refresh} disabled={busy}>{busy ? 'Checking payment evidence…' : 'Refresh payment verification'}</button></Panel>
    <Panel title="Published Mulch plan prices"><Notice>These are published Mulch prices, not provider-verified invoice or renewal amounts. Whop shows the actual invoice, saved billing method and effective cancellation date. Do not purchase an additional membership merely to update billing or change a bound plan.</Notice><PlanCards /></Panel>
    <Notice>Each purchased membership belongs to one store. Existing store bindings are preserved; a newly purchased unassigned membership does not silently replace this store’s plan. Merchant billing is separate from your shoppers’ subscriptions.</Notice>
  </div>;
}
