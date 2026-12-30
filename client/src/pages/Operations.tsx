import { useCallback, useEffect, useRef, useState } from 'react';
import type { Analytics, Bootstrap, Check, Order, Store } from '../types';
import type { Requester } from '../lib/api';
import { describeError, storePath } from '../lib/api';
import { navigate } from '../lib/navigation';
import { isCurrentSetupCheckRequest, loadSetupChecks, setupCheckDestination } from '../lib/setup-check';
import { useBusinessDataRefresh } from '../lib/business-refresh';
import { Badge, Empty, Loading, Metric, Notice, Panel, feeRate, money, percent } from '../components/UI';
import { MerchantPayments } from './MerchantPayments';
export function Overview({ bootstrap, full = false, includeHeroMetrics = true }: { bootstrap: Bootstrap; full?: boolean; includeHeroMetrics?: boolean }) {
  const { store, analytics, fees } = bootstrap;
  return <div className="stack">
    {includeHeroMetrics && <div className="metrics"><Metric label="Collected revenue" value={money(analytics.revenueMinor)} note="Confirmed customer-payment gross" /><Metric label="Paid orders" value={analytics.orders} note="No sample orders" /><Metric label="Average order value" value={money(analytics.averageOrderMinor)} /><Metric label="Checkout conversion" value={percent(analytics.checkoutConversion)} note="— means insufficient evidence" /></div>}
    <div className="two-column">
      {includeHeroMetrics ? (
        <Panel title={full ? 'Revenue evidence · last 30 days' : 'A clear view of your checkout'}>{analytics.series.length ? <div className="revenue-series">{analytics.series.map(point => <div className="data-row" key={point.date}><span>{point.date}</span><strong>{money(point.revenueMinor)}</strong></div>)}</div> : <Empty title="No captured revenue yet">Your paid account has no recorded customer-payment evidence. Connect and verify the store before taking payments.</Empty>}</Panel>
      ) : (
        <Panel title="Checkout funnel"><div className="funnel">{[['Sessions', analytics.sessions], ['Carts', analytics.carts], ['Checkouts', analytics.checkouts], ['Paid', analytics.paid]].map(([label, count]) => <Metric key={label} label={String(label)} value={count} />)}</div><p className="muted">Store conversion: {percent(analytics.storeConversion)}. These are server-recorded events, not a traffic forecast.</p></Panel>
      )}
      <Panel title="Store readiness"><Readiness store={store} /><button className="button small" onClick={() => navigate('/dashboard/settings/setup-check')}>Review setup checks →</button></Panel>
    </div>
    {includeHeroMetrics && <Panel title="Checkout funnel"><div className="funnel">{[['Sessions', analytics.sessions], ['Carts', analytics.carts], ['Checkouts', analytics.checkouts], ['Paid', analytics.paid]].map(([label, count]) => <Metric key={label} label={String(label)} value={count} />)}</div><p className="muted">Store conversion: {percent(analytics.storeConversion)}. These are server-recorded events, not a traffic forecast.</p></Panel>}
    {store.plan === 'premium' && <SubscriptionMetrics analytics={analytics} />}
    <Panel title="Earned fee progress"><div className="metrics compact"><Metric label="Lifetime gross" value={money(fees.lifetimeGrossMinor)} /><Metric label="Earned rate" value={feeRate(fees.earnedBasisPoints)} /><Metric label="Collected Mulch fees" value={money(fees.collectedFeeMinor)} /><Metric label="Refunded" value={money(fees.refundedMinor)} /></div><p className="muted">2.8% below $50,000 · 1.5% from $50,000 · 0.5% from $250,000. Tax-inclusive gross before processor deductions, independently earned per store. The entire crossing payment receives the lower rate, which never increases.</p>{fees.reviewRequired && <Notice error>A fee attempt requires review. Resolve server evidence before continuing.</Notice>}</Panel>
    <Panel title="Needs attention">{Object.entries(bootstrap.capabilities).map(([key, capability]) => <div className="data-row" key={key}><div><strong>{key.replaceAll('-', ' ').replaceAll('_', ' ')}</strong><p className="muted">{capability.reason ?? (capability.available ? 'Server reports this capability available.' : 'No verified runtime is available.')}</p></div><Badge tone={capability.available ? 'good' : 'warn'}>{capability.available ? 'Available' : 'Not ready'}</Badge></div>)}{!Object.keys(bootstrap.capabilities).length && <Empty title="No capability evidence">The server has not reported operational readiness.</Empty>}</Panel>
  </div>;
}
export function Readiness({ store }: { store: Store }) {
  return <div className="readiness-list">{[['Shopify ownership', store.readiness.shopify], ['Connected payments', store.readiness.payments], ['Store review', store.readiness.storeReview], ['Fee-policy consent', store.readiness.consent ? 'accepted' : 'missing']].map(([label, status]) => <div className="data-row" key={String(label)}><span>{label}</span><Badge tone={status === 'verified' || status === 'approved' || status === 'accepted' ? 'good' : 'warn'}>{status}</Badge></div>)}</div>;
}
export function SubscriptionMetrics({ analytics }: { analytics: Analytics }) {
  return <Panel title="Recurring customer subscriptions · Premium"><div className="metrics compact"><Metric label="MRR" value={money(analytics.mrrMinor)} note="Customer subscriptions, not SaaS membership" /><Metric label="Subscribers" value={analytics.subscribers ?? 'Unavailable'} /><Metric label="Churn" value={percent(analytics.churn)} /><Metric label="Upcoming renewals" value={analytics.upcomingRenewals?.length ?? 'Unavailable'} note="Forecast is not spendable bank cash" /></div></Panel>;
}
export function OrderTable({ items }: { items: Order[] }) {
  return <div className="table-scroll"><table>
    <thead><tr><th>Order reference</th><th>Status</th><th>Captured gross</th><th>Mulch fee</th><th>Refunded</th><th>Shopify order</th><th>Paid at</th><th>Evidence</th></tr></thead>
    <tbody>{items.map(item => <tr key={item.id}>
      <td>{item.orderReference || item.id}</td><td>{item.status}</td>
      <td>{money(item.grossMinor)}</td>
      <td>{item.collectedFeeMinor != null ? money(item.collectedFeeMinor) : 'Collection not yet verified'}
        {item.expectedFeeMinor != null && <><br /><small>Expected: {money(item.expectedFeeMinor)}</small></>}</td>
      <td>{money(item.refundedMinor)}</td>
      <td>{item.shopifyOrder?.state === 'recorded' ? <>{item.shopifyOrder.shopifyOrderName || item.shopifyOrder.shopifyOrderId}<br /><small>Recorded · inventory managed by Shopify</small></>
        : item.shopifyOrder?.state === 'review' ? 'Needs order review — do not repay'
        : item.shopifyOrder?.state === 'unknown' || item.shopifyOrder?.state === 'submitting' ? 'Reconciling original order — do not repay'
        : 'Not yet recorded in Shopify'}</td>
      <td>{item.paidAt || 'Not reported'}</td>
      <td>{item.source === 'verified-fee-ledger' ? 'Verified fee ledger' : 'Source not reported'}<br />
        {item.shopifyFulfillmentVerified === true ? 'Shopify fulfillment verified' : item.shopifyOrder?.state === 'recorded' ? 'Fulfillment handled in Shopify; not verified here' : 'Shopify sync unverified'}</td>
    </tr>)}</tbody>
  </table></div>;
}
export function Records({ storeId, api, endpoint, title, description }: { storeId: string; api: Requester; endpoint: 'orders' | 'abandoned' | 'subscribers'; title: string; description: string }) {
  const [items, setItems] = useState<Record<string, unknown>[] | null>(null); const [error, setError] = useState(''); const [refreshing, setRefreshing] = useState(false);
  const generation = useRef(0);
  const load = useCallback(async (background = false) => {
    const version = ++generation.current;
    if (!background) { setItems(null); setError(''); } else { setRefreshing(true); }
    try {
      const response = await api<{ items: Record<string, unknown>[] }>(storePath(storeId, endpoint));
      if (version !== generation.current) return;
      setItems(response.items); setError('');
    } catch (err) {
      if (version === generation.current) setError(describeError(err));
    } finally {
      if (version === generation.current) setRefreshing(false);
    }
  }, [api, storeId, endpoint]);
  useEffect(() => {
    void load(false);
    return () => { generation.current++; };
  }, [load]);
  useBusinessDataRefresh(() => load(true), { enabled: !!storeId, runOnMount: false, scopeKey: `${storeId}:${endpoint}` });
  return <Panel title={title} action={<button type="button" className="button small" disabled={refreshing || items === null} onClick={() => void load(true)}>{refreshing ? 'Refreshing…' : 'Refresh'}</button>}>{error ? <Notice error>{error}</Notice> : items === null ? <Loading text="Loading server records…" /> : !items.length ? <Empty title={`No ${title.toLowerCase()} yet`}>{description} No synthetic records are included.</Empty> : endpoint === 'orders' ? <OrderTable items={items as unknown as Order[]} /> : <div className="table-scroll"><table><thead><tr><th>Record</th><th>Status</th><th>Recorded amount</th><th>Created</th></tr></thead><tbody>{items.map((item, index) => <tr key={String(item.id ?? index)}><td>{String(item.id ?? 'Unidentified record')}</td><td>{typeof item.status === 'string' ? item.status : 'Not reported'}</td><td>{typeof item.totalMinor === 'string' ? money(item.totalMinor) : typeof item.amountMinor === 'string' ? money(item.amountMinor) : 'Not reported'}</td><td>{typeof item.createdAt === 'string' ? item.createdAt : 'Not reported'}</td></tr>)}</tbody></table></div>}</Panel>;
}
export function SetupCheck({ storeId, api }: { storeId: string; api: Requester }) {
  const current = useRef({ storeId, api, generation: 0 });
  if (current.current.storeId !== storeId || current.current.api !== api) {
    current.current = { storeId, api, generation: current.current.generation + 1 };
  }
  const [result, setResult] = useState<{ storeId: string; api: Requester; checks: Check[] | null; error: string; busy: boolean } | null>(null);
  const refresh = useCallback(async (background = false) => {
    const captured = { storeId, api, generation: ++current.current.generation };
    setResult(prev => ({
      storeId,
      api,
      checks: background && prev?.storeId === storeId && prev.api === api ? prev.checks : null,
      error: '',
      busy: true,
    }));
    try {
      const response = await loadSetupChecks(api, storeId);
      if (!isCurrentSetupCheckRequest(captured, current.current)) return;
      setResult({ storeId, api, checks: response.checks, error: '', busy: false });
    } catch (error) {
      if (!isCurrentSetupCheckRequest(captured, current.current)) return;
      setResult({ storeId, api, checks: null, error: describeError(error), busy: false });
    }
  }, [api, storeId]);
  useEffect(() => {
    void refresh(false);
    return () => { current.current.generation += 1; };
  }, [refresh]);
  useBusinessDataRefresh(() => refresh(true), { enabled: !!storeId, runOnMount: false, scopeKey: `setup-check:${storeId}` });
  const visible = result?.storeId === storeId && result.api === api ? result : null;
  return <SetupChecksPanel checks={visible?.checks ?? null} error={visible?.error ?? ''} busy={visible?.busy ?? true} refresh={() => void refresh()} />;
}
export function SetupChecksPanel({ checks, error = '', busy = false, refresh }: { checks: Check[] | null; error?: string; busy?: boolean; refresh?: () => void }) {
  return <Panel title="Server readiness evidence" action={<button className="button small" onClick={refresh} disabled={busy || !refresh}>Refresh checks</button>}>
    <p className="muted">Read-only checks use saved store evidence. They do not contact payment providers, create an account or activate payments. Refresh Whop verification explicitly in Payments settings after completing its hosted setup.</p>
    {error && <Notice error>{error}</Notice>}
    {checks ? checks.map(check => {
      const destination = setupCheckDestination(check.id);
      return <div className="data-row" key={check.id}><div><strong>{check.label}</strong><p className="muted">{check.detail}</p>
        {destination && <button className="button small" onClick={() => navigate(destination.path)}>{destination.label}</button>}
      </div><Badge tone={check.status === 'verified' ? 'good' : 'warn'}>{check.status}</Badge></div>;
    }) : !error && <Loading text="Loading this store’s saved setup evidence…" />}
  </Panel>;
}
export function Connections({ bootstrap, csrf, api, onChanged, compact = false }: { bootstrap: Bootstrap; csrf: string; api: Requester; type: 'payments'; onChanged: () => Promise<void>; compact?: boolean }) {
  const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [message, setMessage] = useState(''); const [accepted, setAccepted] = useState(false);
  const store = bootstrap.store;
  async function consent() {
    setBusy(true); setError('');
    try { await api(storePath(store.id, 'consent'), { method: 'POST', csrf, body: { policyVersion: 'mulch-2026-11-24-280-150-50', accepted: true } }); await onChanged(); setMessage('Fee-policy consent recorded. This is not payment connection or merchant verification.'); }
    catch (err) { setError(describeError(err)); } finally { setBusy(false); }
  }
  return <div className="stack">
    {!compact && <MerchantPayments store={store} ownerId={bootstrap.user.id} csrf={csrf} api={api} onChanged={onChanged} readiness={<Readiness store={store} />} />}
    <Panel title="Mulch per-sale policy">
      {error && <Notice error>{error}</Notice>}{message && <Notice>{message}</Notice>}
      <p>2.8% below $50,000; 1.5% from $50,000; 0.5% from $250,000 lifetime Mulch-processed customer-payment gross, tax-inclusive before processor deductions. The whole threshold-crossing payment uses the lower rate; earned rates never increase. Processing fees are separate.</p>
      <div className="metrics compact"><Metric label="Earned rate" value={feeRate(bootstrap.fees.earnedBasisPoints)} /><Metric label="Expected fee ledger" value={money(bootstrap.fees.expectedFeeMinor)} /><Metric label="Collected fee ledger" value={money(bootstrap.fees.collectedFeeMinor)} /></div>
      {!store.readiness.consent ? <><label className="check-field"><input type="checkbox" checked={accepted} onChange={event => setAccepted(event.target.checked)} />I accept the Mulch fee policy above for this store.</label><button className="button" disabled={!accepted || busy} onClick={consent}>Record fee-policy consent</button></> : <Badge tone="good">Fee policy accepted</Badge>}
      <p className="muted">Consent does not activate payments. Live collection still requires server-verified account, paid plan and store review.</p>
    </Panel>
    {compact && <MerchantPayments store={store} ownerId={bootstrap.user.id} csrf={csrf} api={api} onChanged={onChanged} showOperations={false} />}
  </div>;
}
