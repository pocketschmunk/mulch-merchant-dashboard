import { useCallback, useEffect, useRef, useState } from 'react';
import type { MerchantBillingSnapshot, Store } from '../types';
import type { Requester } from '../lib/api';
import { describeError } from '../lib/api';
import { currentMerchantBilling, loadMerchantBilling } from '../lib/merchant-billing';
import { useBusinessDataRefresh } from '../lib/business-refresh';
import { Badge, Loading, Notice, Panel } from '../components/UI';
import { MerchantBillingRecovery } from '../components/MerchantBillingRecovery';
import { PlanCards } from './Purchase';

export function MerchantBillingSummary({ store, snapshot, error = '' }: { store: Store; snapshot: MerchantBillingSnapshot | null; error?: string }) {
  const current = currentMerchantBilling(snapshot, store);
  const administrator = store.accessSource === 'owner-admin';
  const complimentary = store.accessSource === 'complimentary';
  return <Panel title={administrator ? 'Administrator access' : complimentary ? 'Complimentary Premium access' : 'Current paid store membership'}>
    {error ? <Notice error>{error}</Notice> : current ? complimentary ? <>
      <div className="row"><Badge tone="blue">Premium</Badge><Badge tone="good">Complimentary access</Badge></div>
      <div className="data-row"><span>Bound store</span><strong>{store.name}</strong></div>
      <div className="data-row"><span>Subscription payment</span><span>Waived · no expiry</span></div>
      <p className="muted">The owner approved complimentary Premium access for this one store. Normal transaction fees apply. This is not a paid Whop subscription or administrator access.</p>
    </> : administrator ? <>
      <div className="row"><Badge tone="blue">Premium</Badge><Badge tone="good">Administrator access</Badge></div>
      <div className="data-row"><span>Bound store</span><strong>{store.name}</strong></div>
      <div className="data-row"><span>Subscription requirement</span><span>Exempt</span></div>
      <p className="muted">This store has permanent owner-administrator access. Subscription payment is exempt, so there is no paid period or expiry to display.</p>
      <Notice>The original Whop subscription is independent and is not automatically canceled by this exemption. No repayment is required for a refunded subscription.</Notice>
    </> : <>
      <div className="row"><Badge tone="blue">{snapshot!.plan}</Badge><Badge tone="good">Active paid access verified</Badge></div>
      <div className="data-row"><span>Bound store</span><strong>{store.name}</strong></div>
      <div className="data-row"><span>Paid access through · UTC</span><span>{snapshot!.paidAccessUntil}</span></div>
      <div className="data-row"><span>Verification lease through · UTC</span><span>{snapshot!.verificationExpiresAt}</span></div>
      <p className="muted">These are the server-verified access boundaries for this store, not a new invoice, next charge date or guarantee of future payment. Membership checks refresh automatically while this tab is visible.</p>
    </> : snapshot ? <Notice>Refresh payment verification before displaying current membership details. Expired or mismatched evidence is not shown as active.</Notice> : <Loading />}
  </Panel>;
}

export function MerchantBillingPage({ store, api, refreshAccess }: { store: Store; api: Requester; refreshAccess: () => Promise<void> }) {
  const [snapshot, setSnapshot] = useState<MerchantBillingSnapshot | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  const loadBilling = useCallback(async (background = false) => {
    const version = ++generation.current;
    if (!background) { setSnapshot(null); setError(''); }
    try {
      const value = await loadMerchantBilling(api, store, () => version === generation.current);
      if (version === generation.current && value) { setSnapshot(value); setError(''); }
    } catch (err) {
      if (version === generation.current) { if (!background) setSnapshot(null); setError(describeError(err)); }
    }
  }, [api, store]);
  useEffect(() => {
    void loadBilling(false);
    return () => { generation.current++; };
  }, [loadBilling]);
  useBusinessDataRefresh(() => loadBilling(true), { enabled: !!store.id, runOnMount: false, scopeKey: `billing:${store.id}:${store.plan}` });
  async function refresh() {
    if (busy) return;
    setBusy(true); setError(''); setSnapshot(null);
    try { await refreshAccess(); }
    catch (err) { setError(describeError(err)); }
    finally { setBusy(false); }
  }
  // Suppress the previous store's snapshot immediately on a store switch.
  const visible = snapshot?.storeId === store.id && snapshot.plan === store.plan ? snapshot : null;
  const administrator = store.accessSource === 'owner-admin';
  const complimentary = store.accessSource === 'complimentary';
  return <div className="stack">
    <MerchantBillingSummary store={store} snapshot={visible} error={error} />
    {!administrator && !complimentary && <>
      <MerchantBillingRecovery mode="manage" />
      <Panel title="Refresh paid access"><p className="muted">Billing changes in Whop do not change your browser’s entitlement. Refresh payment verification to check the existing membership. This never creates a charge or replaces a store binding.</p><button className="button" onClick={refresh} disabled={busy}>{busy ? 'Checking payment evidence…' : 'Refresh payment verification'}</button></Panel>
      <Panel title="Published Mulch plan prices"><Notice>These are published Mulch prices, not provider-verified invoice or renewal amounts. Whop shows the actual invoice, saved billing method and effective cancellation date. Do not purchase an additional membership merely to update billing or change a bound plan.</Notice><PlanCards /></Panel>
      <Notice>Each purchased membership belongs to one store. Existing store bindings are preserved; a newly purchased unassigned membership does not silently replace this store’s plan. Merchant billing is separate from your shoppers’ subscriptions.</Notice>
    </>}
    {administrator && <Panel title="Administrator billing status"><p className="muted">This owner-admin store does not require a paid membership. The original Whop subscription remains independent and is not automatically canceled; this screen does not expose or invent payment evidence.</p><button className="button" onClick={refresh} disabled={busy}>{busy ? 'Refreshing access…' : 'Refresh access status'}</button></Panel>}
    {complimentary && <Panel title="Complimentary billing status"><p className="muted">Your Premium subscription fee is waived for one store with no end date. Normal transaction fees and store verification requirements remain unchanged.</p><button className="button" onClick={refresh} disabled={busy}>{busy ? 'Refreshing access…' : 'Refresh access status'}</button></Panel>}
  </div>;
}
