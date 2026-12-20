import { useEffect, useRef, useState } from 'react';
import { describeError, request } from '../lib/api';
import type { Requester } from '../lib/api';
import { customerTrackingStatus, customerTrackingStatistics, customerTrackingDeliveryLabel, customerTrackingIssueLabel, saveTrackingDestination, verifyTrackingDestination, disconnectTrackingDestination } from '../lib/customer-tracking';
import type { CustomerTrackingStatus, CustomerTrackingStatistics, TrackingDestination } from '../lib/customer-tracking';

const exactUsd = (minor: string) => {
  if (!/^(0|[1-9][0-9]*)$/.test(minor)) return 'Unavailable';
  const cents = BigInt(minor);
  return `$${(cents / 100n).toLocaleString('en-US')}.${(cents % 100n).toString().padStart(2, '0')}`;
};
export function CustomerTrackingDelivery({ status }: { status: CustomerTrackingStatus }) {
  const destinations = status.destinations.filter(target => target.provider === 'meta');
  const delivery = status.delivery.filter(item => item.provider === 'meta');
  return <><p>{status.retention}</p><p>Meta delivery has not been externally verified. {status.receiptMeaning}.</p>
    <h2>Meta server destinations</h2>{destinations.length === 0 ? <p>No unique enabled exact-store Meta server destination has been configured.</p> :
      <ul>{destinations.map(target => <li key={target.provider}>Meta Conversions API: {target.configured
        ? 'Approved server credentials configured; reporting unverified' : `Blocked: ${customerTrackingIssueLabel(target.issue) || 'approved exact-store credentials unavailable'}`}</li>)}</ul>}
    <p>Unknown outcomes are never replayed. Only explicit retryable Meta responses permit up to five attempts with the original event ID.</p>
    <table><caption>Durable Meta delivery outcomes (last 90 days)</caption><thead><tr><th>Provider</th><th>Acceptance</th><th>Diagnostic</th><th>Events</th><th>Maximum attempts</th></tr></thead>
      <tbody>{delivery.length === 0 ? <tr><td colSpan={5}>No Meta delivery receipts recorded. This is not proof of a native connection.</td></tr> :
        delivery.map((item, index) => <tr key={`${item.provider}:${item.state}:${item.issue ?? ''}:${index}`}><td>Meta Conversions API</td>
          <td>{customerTrackingDeliveryLabel(item)}</td><td>{customerTrackingIssueLabel(item.issue) || '—'}</td><td>{item.count}</td><td>{item.maximum_attempts ?? '—'}</td></tr>)}</tbody></table>
  </>;
}
export function CustomerTrackingDestinations({ storeId, csrf, requester, status, onChanged }: {
  storeId: string; csrf: string; requester: Requester; status: CustomerTrackingStatus; onChanged: () => Promise<void>;
}) {
  const [mode,setMode] = useState<TrackingDestination['mode']>('server');
  const [destinationId,setDestinationId] = useState(''); const [secret,setSecret] = useState('');
  const [graphVersion,setGraphVersion] = useState('v27.0');
  const [busy,setBusy] = useState(false), [notice,setNotice] = useState<string | null>(null);
  const lease = useRef(0); useEffect(() => () => { lease.current += 1; },[storeId,csrf,requester]);
  const run = async (work: () => Promise<unknown>) => {
    if (busy || !csrf) return; const stamp = lease.current; setBusy(true); setNotice(null);
    try { await work(); if (stamp === lease.current) { setSecret(''); setNotice('Configuration operation confirmed. Meta reporting remains unverified.'); await onChanged(); } }
    catch { if (stamp === lease.current) { setSecret(''); setNotice('The operation was not confirmed. Check current status and re-enter credentials if needed. No Meta success is implied.'); } }
    finally { if (stamp === lease.current) setBusy(false); }
  };
  const configured = (status.configuration ?? []).filter(target => target.provider === 'meta');
  return <section aria-labelledby="advertising-destinations-heading"><h2 id="advertising-destinations-heading">Meta Pixel and Conversions API</h2>
    <p>Credentials are write-only, encrypted, and bound to this paid owned store. Public integration drafts above do not activate delivery.</p>
    <p>Saving validates format, not Meta credentials or reporting. Verify reads a Meta Pixel without sending events; browser-only Pixel IDs have no native verification API here.</p>
    <p>Use your Meta Pixel ID and, for server delivery, your Conversions API access token from Events Manager.</p>
    {!status.destinationSchemaReady && <p role="status">Destination migration 028 is not installed. No credentials can be saved.</p>}
    {!status.credentialStorageReady && <p role="status">The existing server payload encryption key is unavailable. No credentials can be saved.</p>}
    <form onSubmit={event => { event.preventDefault(); void run(() => saveTrackingDestination(storeId,{ requestId:crypto.randomUUID(), provider:'meta',destinationId,mode,
      ...(mode !== 'browser' ? { secret,graphVersion } : {}) },csrf,requester)); }}>
      <fieldset disabled={busy || !csrf || !status.destinationSchemaReady || !status.credentialStorageReady}><legend>Configure or replace a Meta destination</legend>
        <label>Delivery channel <select value={mode} onChange={event => { setMode(event.target.value as TrackingDestination['mode']); setSecret(''); }}>
          <option value="server">Conversions API only (server)</option><option value="browser">Meta Pixel only (consented browser)</option><option value="both">Meta Pixel + CAPI (deduplicated)</option></select></label>
        <label>Pixel ID <input required maxLength={100} value={destinationId} onChange={event => setDestinationId(event.target.value)} autoComplete="off" /></label>
        {mode !== 'browser' && <label>Meta CAPI access token <input type="password" required maxLength={4096} value={secret} onChange={event => setSecret(event.target.value)} autoComplete="new-password" spellCheck={false} /></label>}
        {mode !== 'browser' && <label>Meta Graph API version <input required value={graphVersion} maxLength={6} onChange={event => setGraphVersion(event.target.value)} /></label>}
        <p>Meta Pixel and Conversions API share the same event ID for deduplication when both channels are enabled.</p>
        <button type="submit">Save encrypted destination</button>
      </fieldset>
    </form>
    {notice && <p role="status">{notice}</p>}
    {configured.length === 0 ? <p>No merchant Meta destination is configured.</p> : <ul>{configured.map(target => <li key={target.id}>
      <strong>Meta Pixel / Conversions API</strong>: {target.destinationId} · {target.mode} · {target.validationState.replaceAll('_',' ')} · {target.credentialPresent ? 'Credential stored (never returned)' : 'Public browser tag; no server credential'}
      <p>Native event acceptance and reporting: unverified. {target.verificationMeaning.replaceAll('-',' ')}.</p>
      <button type="button" disabled={busy || !csrf} onClick={() => { void run(() => verifyTrackingDestination(storeId,target.id,csrf,requester)); }}>Verify configuration (no reporting event)</button>{' '}
      <button type="button" disabled={busy || !csrf} onClick={() => { void run(() => disconnectTrackingDestination(storeId,target.id,csrf,requester)); }}>Disconnect destination</button>
    </li>)}</ul>}
    <p>Meta Pixel browser tags load only after explicit Meta advertising and browser-tag consent; they may use Meta cookies. No customer email, address, arbitrary page URL, or browser-asserted payment amount is supplied by Mulch. Unknown outcomes are not replayed, including lost browser command receipts.</p>
  </section>;
}
export function CustomerTracking({ storeId, csrf = '', requester = request }: { storeId: string; csrf?: string; requester?: Requester }) {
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
    {status && <><CustomerTrackingDestinations key={`${storeId}:${csrf}`} storeId={storeId} csrf={csrf} requester={requester} status={status} onChanged={load} /><CustomerTrackingDelivery status={status} /></>}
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
