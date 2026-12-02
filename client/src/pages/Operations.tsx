import { useEffect, useRef, useState } from 'react';
import type { Analytics, Bootstrap, Check, Order, Store } from '../types';
import type { Requester } from '../lib/api';
import { describeError, storePath } from '../lib/api';
import { createMerchantOnboardingController, initialMerchantOnboardingState, isSandboxMerchantEnvironment, merchantEnvironment, merchantStateLabel, merchantVerificationLabel, readSandboxMerchantEvidence, safeSandboxMerchantUrl } from '../lib/merchant-onboarding';
import type { MerchantEvidence, MerchantOnboardingState } from '../lib/merchant-onboarding';
import { navigate } from '../lib/navigation';
import { Badge, Empty, Loading, Metric, Notice, Panel, feeRate, money, percent } from '../components/UI';
export function Overview({ bootstrap, full = false }: { bootstrap: Bootstrap; full?: boolean }) {
  const { store, analytics, fees } = bootstrap;
  return <div className="stack"><div className="metrics"><Metric label="Collected revenue" value={money(analytics.revenueMinor)} note="Confirmed customer-payment gross" /><Metric label="Paid orders" value={analytics.orders} note="No sample orders" /><Metric label="Average order value" value={money(analytics.averageOrderMinor)} /><Metric label="Checkout conversion" value={percent(analytics.checkoutConversion)} note="— means insufficient evidence" /></div><div className="two-column"><Panel title={full ? 'Revenue evidence · last 30 days' : 'A clear view of your checkout'}>{analytics.series.length ? <div className="revenue-series">{analytics.series.map(point => <div className="data-row" key={point.date}><span>{point.date}</span><strong>{money(point.revenueMinor)}</strong></div>)}</div> : <Empty title="No captured revenue yet">Your paid account has no recorded customer-payment evidence. Connect and verify the store before taking payments.</Empty>}</Panel><Panel title="Store readiness"><Readiness store={store} /><button className="button small" onClick={() => navigate('/dashboard/settings/setup-check')}>Review setup checks →</button></Panel></div><Panel title="Checkout funnel"><div className="funnel">{[['Sessions', analytics.sessions], ['Carts', analytics.carts], ['Checkouts', analytics.checkouts], ['Paid', analytics.paid]].map(([label, count]) => <Metric key={label} label={String(label)} value={count} />)}</div><p className="muted">Store conversion: {percent(analytics.storeConversion)}. These are server-recorded events, not a traffic forecast.</p></Panel>{store.plan === 'premium' && <SubscriptionMetrics analytics={analytics} />}<Panel title="Earned fee progress"><div className="metrics compact"><Metric label="Lifetime gross" value={money(fees.lifetimeGrossMinor)} /><Metric label="Earned rate" value={feeRate(fees.earnedBasisPoints)} /><Metric label="Collected Mulch fees" value={money(fees.collectedFeeMinor)} /><Metric label="Refunded" value={money(fees.refundedMinor)} /></div><p className="muted">2.8% below $50,000 · 1.5% from $50,000 · 0.5% from $250,000. Tax-inclusive gross before processor deductions, independently earned per store. The entire crossing payment receives the lower rate, which never increases.</p>{fees.reviewRequired && <Notice error>A fee attempt requires review. Resolve server evidence before continuing.</Notice>}</Panel><Panel title="Needs attention">{Object.entries(bootstrap.capabilities).map(([key, capability]) => <div className="data-row" key={key}><div><strong>{key.replaceAll('-', ' ').replaceAll('_', ' ')}</strong><p className="muted">{capability.reason ?? (capability.available ? 'Server reports this capability available.' : 'No verified runtime is available.')}</p></div><Badge tone={capability.available ? 'good' : 'warn'}>{capability.available ? 'Available' : 'Not ready'}</Badge></div>)}{!Object.keys(bootstrap.capabilities).length && <Empty title="No capability evidence">The server has not reported operational readiness.</Empty>}</Panel></div>;
}
export function Readiness({ store }: { store: Store }) {
  return <div className="readiness-list">{[['Shopify ownership', store.readiness.shopify], ['Connected payments', store.readiness.payments], ['Store review', store.readiness.storeReview], ['Fee-policy consent', store.readiness.consent ? 'accepted' : 'missing']].map(([label, status]) => <div className="data-row" key={String(label)}><span>{label}</span><Badge tone={status === 'verified' || status === 'approved' || status === 'accepted' ? 'good' : 'warn'}>{status}</Badge></div>)}</div>;
}
export function SubscriptionMetrics({ analytics }: { analytics: Analytics }) {
  return <Panel title="Recurring customer subscriptions · Premium"><div className="metrics compact"><Metric label="MRR" value={money(analytics.mrrMinor)} note="Customer subscriptions, not SaaS membership" /><Metric label="Subscribers" value={analytics.subscribers ?? 'Unavailable'} /><Metric label="Churn" value={percent(analytics.churn)} /><Metric label="Upcoming renewals" value={analytics.upcomingRenewals?.length ?? 'Unavailable'} note="Forecast is not spendable bank cash" /></div></Panel>;
}
export function OrderTable({ items }: { items: Order[] }) {
  return <div className="table-scroll"><table>
    <thead><tr><th>Order reference</th><th>Status</th><th>Captured gross</th><th>Refunded</th><th>Paid at</th><th>Evidence</th></tr></thead>
    <tbody>{items.map(item => <tr key={item.id}>
      <td>{item.orderReference || item.id}</td><td>{item.status}</td>
      <td>{money(item.grossMinor)}</td><td>{money(item.refundedMinor)}</td><td>{item.paidAt || 'Not reported'}</td>
      <td>{item.source === 'verified-fee-ledger' ? 'Verified fee ledger' : 'Source not reported'}<br />
        {item.shopifyFulfillmentVerified === true ? 'Shopify fulfillment verified' : 'Shopify sync unverified'}</td>
    </tr>)}</tbody>
  </table></div>;
}
export function Records({ storeId, api, endpoint, title, description }: { storeId: string; api: Requester; endpoint: 'orders' | 'abandoned' | 'subscribers' | 'recovery'; title: string; description: string }) {
  const [items, setItems] = useState<Record<string, unknown>[] | null>(null); const [error, setError] = useState('');
  useEffect(() => { let active = true; setItems(null); setError(''); api<{ items: Record<string, unknown>[] }>(storePath(storeId, endpoint)).then(response => { if (active) setItems(response.items); }).catch(err => { if (active) setError(describeError(err)); }); return () => { active = false; }; }, [api, storeId, endpoint]);
  return <Panel title={title}>{error ? <Notice error>{error}</Notice> : items === null ? <Loading text="Loading server records…" /> : !items.length ? <Empty title={`No ${title.toLowerCase()} yet`}>{description} No synthetic records are included.</Empty> : endpoint === 'orders' ? <OrderTable items={items as unknown as Order[]} /> : <div className="table-scroll"><table><thead><tr><th>Record</th><th>Status</th><th>Recorded amount</th><th>Created</th></tr></thead><tbody>{items.map((item, index) => <tr key={String(item.id ?? index)}><td>{String(item.id ?? 'Unidentified record')}</td><td>{typeof item.status === 'string' ? item.status : 'Not reported'}</td><td>{typeof item.totalMinor === 'string' ? money(item.totalMinor) : typeof item.amountMinor === 'string' ? money(item.amountMinor) : 'Not reported'}</td><td>{typeof item.createdAt === 'string' ? item.createdAt : 'Not reported'}</td></tr>)}</tbody></table></div>}</Panel>;
}
export function SetupCheck({ storeId, api }: { storeId: string; api: Requester }) {
  const [checks, setChecks] = useState<Check[] | null>(null); const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  async function refresh() { setBusy(true); setError(''); try { const response = await api<{ checks: Check[] }>(storePath(storeId, 'setup-check')); setChecks(response.checks); } catch (err) { setError(describeError(err)); } finally { setBusy(false); } }
  useEffect(() => { let active = true; api<{ checks: Check[] }>(storePath(storeId, 'setup-check')).then(response => { if (active) setChecks(response.checks); }).catch(err => { if (active) setError(describeError(err)); }); return () => { active = false; }; }, [api, storeId]);
  return <Panel title="Server readiness evidence" action={<button className="button small" onClick={refresh} disabled={busy}>Refresh checks</button>}><p className="muted">Read-only checks do not contact payment providers or activate anything.</p>{error && <Notice error>{error}</Notice>}{checks ? checks.map(check => <div className="data-row" key={check.id}><div><strong>{check.label}</strong><p className="muted">{check.detail}</p></div><Badge tone={check.status === 'verified' ? 'good' : 'warn'}>{check.status}</Badge></div>) : !error && <Loading />}</Panel>;
}

export function MerchantPaymentEvidence({ status }: { status: MerchantEvidence }) {
  const approved = status.verificationApproved && status.state === 'verified';
  return <div className="stack">
    <Notice>Sandbox merchant onboarding only. Live payments remain disabled. Production store review remains pending; this is not production payment readiness.</Notice>
    <div className="readiness-list">
      <div className="data-row"><span>Sandbox connection</span><Badge tone={approved ? 'good' : 'warn'}>{merchantStateLabel(status)}</Badge></div>
      <div className="data-row"><span>Sandbox account</span><Badge tone={status.accountCreated ? 'blue' : 'warn'}>{status.accountCreated ? 'Created' : 'Not created'}</Badge></div>
      <div className="data-row"><span>Card-payment capability · sandbox</span><Badge tone="blue">{status.cardPaymentsStatus}</Badge></div>
      <div className="data-row"><span>Identity / business verification (KYC)</span><Badge tone={approved ? 'good' : 'warn'}>{merchantVerificationLabel(status)}</Badge></div>
      <div className="data-row"><span>Account country configuration</span><Badge tone={status.accountCountryMatches ? 'blue' : 'warn'}>{status.accountCountryMatches ? 'Matches configured sandbox country' : 'Configured country does not match'}</Badge></div>
      <div className="data-row"><span>Sandbox payouts</span><Badge tone="warn">Unavailable in sandbox</Badge></div>
      <div className="data-row"><span>Live payments</span><Badge tone="warn">Disabled</Badge></div>
      <div className="data-row"><span>Last server check</span><span>{status.checkedAt ?? 'Not checked'}</span></div>
    </div>
    <p className="muted">An active card capability does not mean identity or business verification is approved. A configuration match is not merchant-country verification.</p>
    {!status.configured && <Notice error>Sandbox merchant onboarding is not configured on the server. No hosted link is available.</Notice>}
    {status.requiredActionCount > 0 && <Notice>Provider action required. Complete the outstanding checks in Whop, then refresh verification.</Notice>}
  </div>;
}

type ConnectionsProps = { bootstrap: Bootstrap; csrf: string; api: Requester; type: 'payments'; onChanged: () => Promise<void> };
export function Connections(props: ConnectionsProps) {
  const identity = `${props.bootstrap.store.id}:${props.csrf}`;
  const selected = useRef(identity); selected.current = identity;
  // New store/session = new consent, busy, result, error and hosted-link state.
  return <StoreConnections key={identity} {...props} isSelected={() => selected.current === identity} />;
}
function StoreConnections({ bootstrap, csrf, api, onChanged, isSelected }: ConnectionsProps & { isSelected: () => boolean }) {
  const store = bootstrap.store;
  const canMutate = !!csrf && store.planStatus === 'active' && (store.plan === 'standard' || store.plan === 'premium');
  const [state, setState] = useState<MerchantOnboardingState>(initialMerchantOnboardingState);
  const [controller] = useState(() => createMerchantOnboardingController({
    storeId: store.id, csrf, api, canMutate, sandbox: isSandboxMerchantEnvironment() || store.paymentConnection?.environment === 'sandbox',
    isCurrent: isSelected, onChanged, onState: setState,
  }));
  useEffect(() => { controller.activate(); return () => controller.dispose(); }, [controller]);
  const status = state.status ?? readSandboxMerchantEvidence(store.paymentConnection);
  const sandbox = isSandboxMerchantEnvironment() || store.paymentConnection?.environment === 'sandbox' || status !== null;
  const url = state.url && safeSandboxMerchantUrl({ environment: state.status?.environment, url: state.url, ...(state.expiresAt ? { expiresAt: state.expiresAt } : {}) }, merchantEnvironment());
  const disabled = state.busy || !canMutate;
  return <div className="stack">
    <Panel title="Connected merchant payments">
      <Readiness store={store} />
      {status ? <MerchantPaymentEvidence status={status} /> : sandbox && <Notice>Sandbox merchant onboarding only. No current merchant verification evidence is available. Live payments remain disabled; payouts are unavailable in sandbox.</Notice>}
      {state.error && <Notice error>{state.error}</Notice>}
      {state.message && <Notice>{state.message}</Notice>}
      <p className="muted">Connect a new merchant-owned Whop account for this store. Complete identity, business and bank verification, then refresh. Existing Whop users can retain their login; pasting an unrelated business ID or API key is not supported.</p>
      <div className="row wrap">
        <button className="button primary" disabled={disabled || (status !== null && !status.configured)} onClick={() => void controller.connect('connect')}>Connect payments</button>
        <button className="button" disabled={disabled} onClick={() => void controller.connect('refresh')}>Refresh verification</button>
        {sandbox ? <button className="button" disabled aria-describedby="sandbox-payout-explanation">Payouts unavailable in sandbox</button> : <button className="button" disabled={disabled} onClick={() => void controller.connect('payouts')}>Manage payouts</button>}
      </div>
      {sandbox && <p className="muted" id="sandbox-payout-explanation">Sandbox payouts are unavailable. This dashboard cannot enable live payments or promise a payout.</p>}
      <p className="muted">Refresh verification checks the existing connection only; it does not create a payment. Nothing connects or refreshes automatically on page load or return. A return URL is not proof of verification.</p>
      <p className="fine-print">Payments remain subject to provider availability, review, holds, reserves and payout timing. Forecast revenue is not available bank cash.</p>
      {url && <a className="button primary" href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Continue at sandbox Whop ↗</a>}
      {url && state.expiresAt && <p className="fine-print">Hosted link expires at {state.expiresAt}. Open it explicitly; no external page is opened automatically.</p>}
    </Panel>
    <Panel title="Mulch per-sale policy">
      <p>2.8% below $50,000; 1.5% from $50,000; 0.5% from $250,000 lifetime Mulch-processed customer-payment gross, tax-inclusive before processor deductions. The whole threshold-crossing payment uses the lower rate; earned rates never increase. Processing fees are separate.</p>
      <div className="metrics compact"><Metric label="Earned rate" value={feeRate(bootstrap.fees.earnedBasisPoints)} /><Metric label="Expected fee ledger" value={money(bootstrap.fees.expectedFeeMinor)} /><Metric label="Collected fee ledger" value={money(bootstrap.fees.collectedFeeMinor)} /></div>
      {!store.readiness.consent ? <><label className="check-field"><input type="checkbox" checked={state.accepted} disabled={disabled} onChange={event => controller.setAccepted(event.target.checked)} />I accept the Mulch fee policy above for this store.</label><button className="button" disabled={!state.accepted || disabled} onClick={() => void controller.consent()}>Record fee-policy consent</button></> : <Badge tone="good">Fee policy accepted</Badge>}
      <p className="muted">Consent does not activate payments. Live collection still requires server-verified account, paid plan and store review.</p>
    </Panel>
  </div>;
}
