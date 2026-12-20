import { useEffect, useRef, useState } from 'react';
import { describeError, request } from '../lib/api';
import type { Requester } from '../lib/api';
import { customerTrackingStatus, customerTrackingStatistics, customerTrackingDeliveryLabel, customerTrackingIssueLabel } from '../lib/customer-tracking';
import type { CustomerTrackingStatus, CustomerTrackingStatistics } from '../lib/customer-tracking';

const exactUsd = (minor: string) => {
  if (!/^(0|[1-9][0-9]*)$/.test(minor)) return 'Unavailable';
  const cents = BigInt(minor);
  return `$${(cents / 100n).toLocaleString('en-US')}.${(cents % 100n).toString().padStart(2, '0')}`;
};
export function CustomerTrackingDelivery({ status }: { status: CustomerTrackingStatus }) {
  const name = (provider: 'meta' | 'google') => provider === 'meta' ? 'Meta Conversions API' : 'Google Analytics 4';
  return <><p>{status.retention}</p><p>Provider delivery has not been externally verified. {status.receiptMeaning}.</p>
    <h2>Server destinations</h2>{status.destinations.length === 0 ? <p>No unique enabled exact-store destination has been configured.</p> :
      <ul>{status.destinations.map(target => <li key={target.provider}>{name(target.provider)}: {target.configured
        ? 'Approved server credentials configured; reporting unverified' : `Blocked: ${customerTrackingIssueLabel(target.issue) || 'approved exact-store credentials unavailable'}`}</li>)}</ul>}
    <p>Google delivery uses GA4 Measurement Protocol, not a Google Ads conversion action. GA4 revenue excludes tax and shipping; tax-inclusive or order-level discounted purchases without verified net item prices are count-only.</p>
    <p>Unknown outcomes are never replayed. Google requests have one attempt. Only explicit retryable Meta responses permit up to five attempts with the original event ID.</p>
    <table><caption>Durable delivery outcomes (last 90 days)</caption><thead><tr><th>Provider</th><th>Acceptance</th><th>Diagnostic</th><th>Events</th><th>Maximum attempts</th></tr></thead>
      <tbody>{status.delivery.length === 0 ? <tr><td colSpan={5}>No external delivery receipts recorded. This is not proof of a native connection.</td></tr> :
        status.delivery.map((item, index) => <tr key={`${item.provider}:${item.state}:${item.issue ?? ''}:${index}`}><td>{name(item.provider)}</td>
          <td>{customerTrackingDeliveryLabel(item)}</td><td>{customerTrackingIssueLabel(item.issue) || '—'}</td><td>{item.count}</td><td>{item.maximum_attempts ?? '—'}</td></tr>)}</tbody></table>
  </>;
}
export function CustomerTracking({ storeId, requester = request }: { storeId: string; requester?: Requester }) {
  const [status, setStatus] = useState<CustomerTrackingStatus | null>(null);
  const [statistics, setStatistics] = useState<CustomerTrackingStatistics | null>(null);
  const [period, setPeriod] = useState<CustomerTrackingStatistics['period']>('30d');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const generation = useRef(0);
  const load = async () => {
    const current = ++generation.current; setLoading(true); setError(null); setStatistics(null); setStatus(null);
    try {
      const nextStatus = await customerTrackingStatus(storeId, requester);
      if (generation.current !== current) return;
      setStatus(nextStatus);
      if (nextStatus.firstParty.available) {
        const nextStatistics = await customerTrackingStatistics(storeId, period, requester);
        if (generation.current === current) setStatistics(nextStatistics);
      }
    } catch (failure) { if (generation.current === current) setError(describeError(failure)); }
    finally { if (generation.current === current) setLoading(false); }
  };
  useEffect(() => { void load(); return () => { generation.current += 1; }; }, [storeId, period, requester]);
  return <section aria-labelledby="customer-tracking-heading">
    <header><h1 id="customer-tracking-heading">Customer tracking</h1>
      <p>Consented first-party activity and server-verified original Mulch payments. Imported Shopify orders are not counted again.</p></header>
    <label>Period <select value={period} onChange={event => setPeriod(event.target.value as CustomerTrackingStatistics['period'])}>
      <option value="7d">Last 7 days</option><option value="30d">Last 30 days</option><option value="90d">Last 90 days</option>
    </select></label> <button type="button" disabled={loading} onClick={() => { void load(); }}>Refresh</button>
    {loading && <p role="status">Loading current tracking data…</p>}
    {error && <p role="alert">{error}</p>}
    {status && !status.firstParty.available && <p role="status">{status.firstParty.reason ?? 'Tracking is unavailable.'}</p>}
    {status && <CustomerTrackingDelivery status={status} />}
    {statistics && <><h2>Consented activity</h2><dl>
      <dt>Sessions</dt><dd>{statistics.analytics.sessions}</dd><dt>Carts</dt><dd>{statistics.analytics.carts}</dd>
      <dt>Checkouts</dt><dd>{statistics.analytics.checkouts}</dd><dt>Payment attempts</dt><dd>{statistics.analytics.payment_attempts}</dd>
      <dt>Verified paid orders</dt><dd>{statistics.analytics.paid}</dd><dt>Verified gross revenue</dt><dd>{exactUsd(statistics.analytics.revenue_minor)}</dd>
      <dt>Verified collected application fees</dt><dd>{exactUsd(statistics.analytics.fee_minor)}</dd>
    </dl><p>These are consent-limited activity counts, not all-store sales totals or spendable balances. Browser activity cannot verify payment success.</p>
      <table><caption>Recorded daily activity (UTC)</caption><thead><tr><th>Date</th><th>Sessions</th><th>Verified paid orders</th><th>Gross revenue</th></tr></thead>
        <tbody>{statistics.analytics.series.length === 0 ? <tr><td colSpan={4}>No consented activity was recorded in this period.</td></tr> :
          statistics.analytics.series.map(day => <tr key={day.date}><td>{day.date}</td><td>{day.sessions}</td><td>{day.paid}</td><td>{exactUsd(day.revenue_minor)}</td></tr>)}</tbody></table></>}
  </section>;
}
export default CustomerTracking;
