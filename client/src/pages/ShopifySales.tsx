import { useCallback, useEffect, useRef, useState } from 'react';
import type { Store } from '../types';
import type { Requester } from '../lib/api';
import { Badge, Empty, Loading, Metric, Notice, Panel } from '../components/UI';
import { shopifyOrderAccessDescription } from '../lib/shopify-access';
import {
  createShopifySalesScope, hasShopifySalesImport, invalidateShopifySalesScope, matchesShopifySalesScope,
  runShopifySales, salesAmount, salesLastSuccess, salesMoney, salesSyncError, shopifySalesPage,
  SHOPIFY_SALES_REFRESH_MS, SHOPIFY_SALES_UNKNOWN,
} from '../lib/shopifySales';
import type { ShopifySalesDTO, ShopifySalesOrder, ShopifySalesReason, ShopifySalesScope, ShopifySalesStore } from '../lib/shopifySales';

export interface ShopifySalesProps {
  store: Pick<Store, 'id' | 'shopDomain'>;
  api: Requester;
  csrf: string;
  showOrders?: boolean;
}

export function ShopifySalesOrdersTable({ items, page = 1, onPage }: {
  items: ShopifySalesOrder[]; page?: number; onPage?: (page: number) => void;
}) {
  const pagination = shopifySalesPage(items, page);
  return <div className="stack">
    <p className="fine-print" aria-live="polite">Showing {pagination.start}–{pagination.end} of {pagination.total} imported orders · Page {pagination.page} of {pagination.pages}</p>
    <div className="table-scroll"><table>
      <caption className="sr-only">All imported Shopify orders, 50 per page. Read-only provider reports; not verified fee-ledger records.</caption>
      <thead><tr>
        <th scope="col">Order reference</th><th scope="col">Created</th><th scope="col">Financial status</th>
        <th scope="col">Test</th><th scope="col">Cancellation</th><th scope="col">Current total</th>
        <th scope="col">Received</th><th scope="col">Refunded</th><th scope="col">Tax</th>
        <th scope="col">Shipping</th><th scope="col">Discounts</th><th scope="col">Fulfillment</th>
      </tr></thead>
      <tbody>{pagination.items.map(item => <tr key={item.id}>
        <th scope="row">{item.name || item.id}</th>
        <td><time dateTime={item.createdAt} title={item.createdAt}>{item.createdAt.slice(0, 10)}</time></td>
        <td>{item.displayFinancialStatus || 'Not reported'}</td>
        <td>{item.test === true ? 'Yes' : item.test === false ? 'No (live)' : SHOPIFY_SALES_UNKNOWN}</td>
        <td>{item.cancelledAt ? <time dateTime={item.cancelledAt}>{item.cancelledAt.slice(0, 10)}</time>
          : item.cancelledAt === null ? 'Not cancelled' : SHOPIFY_SALES_UNKNOWN}</td>
        <td>{salesMoney(item.currentTotalPrice)}</td><td>{salesMoney(item.totalReceived)}</td>
        <td>{salesMoney(item.totalRefunded)}</td><td>{salesMoney(item.currentTotalTax)}</td>
        <td>{salesMoney(item.currentShippingPrice)}</td><td>{salesMoney(item.currentTotalDiscounts)}</td>
        <td>{item.displayFulfillmentStatus || 'Not reported'}</td>
      </tr>)}</tbody>
    </table></div>
    <nav className="row wrap" aria-label="Shopify imported order pagination">
      <button type="button" className="button small" aria-label="Previous page of Shopify orders" disabled={!pagination.hasPrevious} onClick={() => onPage?.(pagination.page - 1)}>Previous</button>
      <span>Page {pagination.page} of {pagination.pages}</span>
      <button type="button" className="button small" aria-label="Next page of Shopify orders" disabled={!pagination.hasNext} onClick={() => onPage?.(pagination.page + 1)}>Next</button>
    </nav>
  </div>;
}

// Fixture-friendly presentation: no hooks, provider calls, customer fields or ledger calculations.
export function ShopifySalesPanel({ store, sales, busy = false, stopped = false, error = '', message = '',
  showOrders = false, page = 1, onPage, onRefresh }: {
  store: ShopifySalesStore; sales: ShopifySalesDTO | null; busy?: boolean; stopped?: boolean;
  error?: string; message?: string; showOrders?: boolean; page?: number; onPage?: (page: number) => void; onRefresh?: () => void;
}) {
  const identityMismatch = !!sales && (sales.storeId !== store.id || sales.shopDomain !== store.shopDomain || sales.source !== 'shopify-read-only');
  const snapshot = identityMismatch ? null : sales;
  const connected = !!snapshot && snapshot.configured && snapshot.connected && snapshot.status === 'connected';
  const imported = hasShopifySalesImport(snapshot);
  const lastSuccess = salesLastSuccess(snapshot);
  const syncError = error || salesSyncError(snapshot);
  const partial = !!snapshot && (snapshot.coverage.partial || snapshot.sync.truncated === true || snapshot.sync.state === 'partial');
  return <div className="stack">
    <Panel title="Shopify sales · read-only" action={<button type="button" className="button small" disabled={busy || stopped} onClick={onRefresh}>{busy ? 'Refreshing Shopify sales…' : 'Refresh Shopify sales'}</button>}>
      <p><strong>{store.shopDomain}</strong></p>
      <p className="muted">Reported by Shopify, not settled Whop cash, a Mulch fee or a processor deduction. These read-only imports are separate from the Mulch fee ledger; no records are added to that ledger and no currency is converted to USD.</p>
      <Notice>Order data access: {shopifyOrderAccessDescription(snapshot)} Totals describe only saved imported orders, not a complete lifetime sales report.</Notice>
      {identityMismatch && <Notice error>Shopify sales identity did not match this store. No snapshot is displayed.</Notice>}
      {syncError && <Notice error>{syncError} Previously saved data, if shown, is not evidence that this refresh succeeded.</Notice>}
      {message && !syncError && <Notice>{message}</Notice>}
      {stopped && <Notice error>Automatic Shopify requests have stopped because session or paid access is no longer valid. Sign in or restore access before loading private sales again.</Notice>}
      <div className="readiness-list">
        <div className="data-row"><span>Connection</span><Badge tone={connected ? 'good' : 'warn'}>{snapshot ? `${snapshot.status} · ${connected ? 'Connected' : 'Not connected'}` : 'Not yet confirmed'}</Badge></div>
        <div className="data-row"><span>Import status</span><Badge tone={syncError || !imported || partial ? 'warn' : 'blue'}>{snapshot?.sync.state || 'Not yet reported'}</Badge></div>
        <div className="data-row"><span>Last successful sync</span>{lastSuccess ? <time dateTime={lastSuccess}>{lastSuccess}</time> : <span>Never successfully imported / Refresh required</span>}</div>
      </div>
      {snapshot && !connected && <Notice error>Shopify is disconnected or authorization is unavailable. Any saved sales are historical snapshots, not a live connection. Connect or reconnect in Shopify settings.</Notice>}
      {partial && <Notice>Partial coverage: the bounded import may not contain every eligible order within the granted date range. These totals describe only the saved imported snapshot.</Notice>}
      {snapshot?.sync.message && snapshot.sync.message !== syncError && <Notice>{snapshot.sync.message}</Notice>}
      {(!connected || !imported) && <div className="row wrap"><a className="button primary" href="/dashboard/settings/shopify">{connected ? 'Open Shopify connection settings' : 'Connect Shopify'}</a></div>}
      {busy && <Loading text="Loading Shopify server sales evidence…" />}
      {!imported && <Empty title="No successful Shopify sales import yet">Connect Shopify and complete a bounded refresh to see reported sales. Missing import evidence is not zero sales, and no live zero metrics or sample orders are shown.</Empty>}
      {imported && snapshot && <div className="metrics compact">
        <Metric label="Imported orders" value={snapshot.summary.importedOrders} note="All saved records, including test and unclassified" />
        <Metric label="Non-test orders" value={snapshot.summary.liveOrders} />
        <Metric label="Test orders" value={snapshot.summary.testOrders} />
        <Metric label="Unclassified orders" value={snapshot.summary.unclassifiedOrders} note="Test flag not reported; excluded from non-test totals" />
        <Metric label="Cancelled orders" value={snapshot.summary.cancelledOrders} note="Server-reported count; not subtracted again" />
      </div>}
      <p className="fine-print">While this sales view is visible and its connection has been confirmed, stale data can trigger one bounded refresh at most once per minute. Hidden tabs do not initiate requests. A failed import retains saved evidence and does not prove current sales.</p>
    </Panel>
    {imported && snapshot && <>
      <p className="muted">Currency groups below are the server’s exact summary of non-test Shopify orders. Test and unclassified records are excluded from these totals. Received, refunds and net received are Shopify-reported order amounts, not verified settlement or payout balances. Current totals can change with edits, cancellation and refunds.</p>
      {snapshot.summary.currencies.length ? snapshot.summary.currencies.map(group => <Panel key={group.currencyCode} title={`${group.currencyCode} · non-test Shopify sales`}>
        <div className="metrics compact">
          <Metric label="Received" value={salesAmount(group.received, group.currencyCode)} note="Shopify-reported, before any unreported fees" />
          <Metric label="Refunded" value={salesAmount(group.refunded, group.currencyCode)} />
          <Metric label="Net received" value={salesAmount(group.netReceived, group.currencyCode)} note="Server-reported received less refunded" />
          <Metric label="Current order totals" value={salesAmount(group.currentTotal, group.currencyCode)} />
          <Metric label="Current subtotal" value={salesAmount(group.subtotal, group.currencyCode)} />
          <Metric label="Current tax" value={salesAmount(group.tax, group.currencyCode)} />
          <Metric label="Current shipping" value={salesAmount(group.shipping, group.currencyCode)} />
          <Metric label="Current discounts" value={salesAmount(group.discounts, group.currencyCode)} />
          <Metric label="Average received (AOV)" value={salesAmount(group.averageReceived, group.currencyCode)} note="Server-reported average; not a current-total average" />
          <Metric label="Non-test orders in currency" value={group.orders} />
          <Metric label="Orders with payments" value={group.ordersWithPayments ?? SHOPIFY_SALES_UNKNOWN} />
        </div>
      </Panel>) : <Panel title="Non-test Shopify sales"><Empty title="No currency summary reported">No non-test currency group was returned. This is not a claim of zero sales in any currency.</Empty></Panel>}
    </>}
    {showOrders && <Panel title="All imported Shopify orders">
      <p className="muted">Includes non-test, test, unclassified and cancelled records. Every imported record is available through pagination. Fulfillment is reported by Shopify, not verified by Mulch. No customer names, email addresses, phones or contact information are shown.</p>
      {imported && snapshot?.items.length ? <ShopifySalesOrdersTable items={snapshot.items} page={page} onPage={onPage} />
        : <Empty title={imported ? 'No imported orders in this snapshot' : 'Orders require a successful import'}>No synthetic records are shown. The bounded window does not establish that the store has no orders outside it.</Empty>}
    </Panel>}
  </div>;
}

interface SalesScreen {
  scope: ShopifySalesScope;
  sales: ShopifySalesDTO | null;
  busy: boolean;
  stopped: boolean;
  confirmed: boolean;
  error: string;
  message: string;
}
const visibleSalesTab = () => typeof document !== 'undefined' && document.visibilityState === 'visible';

export function ShopifySales({ store, api, csrf, showOrders = false }: ShopifySalesProps) {
  const identity = useRef<ShopifySalesScope>(createShopifySalesScope(store, api, csrf));
  // Render-time invalidation closes the gap before effects/cleanup on a store, API or session/CSRF change.
  if (!matchesShopifySalesScope(identity.current, store, api, csrf)) {
    invalidateShopifySalesScope(identity.current);
    identity.current = createShopifySalesScope(store, api, csrf);
  }
  const capturedIdentity = identity.current;
  const [screen, setScreen] = useState<SalesScreen | null>(null);
  const [pagination, setPagination] = useState<{ scope: ShopifySalesScope; page: number } | null>(null);
  const current = screen?.scope === capturedIdentity ? screen : null;
  const page = pagination?.scope === capturedIdentity ? pagination.page : 1;

  const refresh = useCallback((reason: ShopifySalesReason) => {
    const captured = capturedIdentity;
    if (identity.current !== captured) return Promise.resolve();
    return runShopifySales(captured, { reason, visible: visibleSalesTab, current: () => identity.current,
      onChange: next => setScreen({ scope: next, sales: next.snapshot, busy: next.pending, stopped: next.stopped,
        confirmed: next.connectionConfirmed, error: next.error, message: next.message }) });
  }, [capturedIdentity]);

  useEffect(() => {
    const captured = capturedIdentity;
    captured.active = true;
    void refresh('initial');
    const onReturn = () => { if (visibleSalesTab()) void refresh('auto'); };
    document.addEventListener('visibilitychange', onReturn);
    window.addEventListener('focus', onReturn);
    window.addEventListener('pageshow', onReturn);
    window.addEventListener('online', onReturn);
    window.addEventListener('pointerdown', onReturn, { passive: true });
    window.addEventListener('keydown', onReturn, { passive: true });
    return () => {
      invalidateShopifySalesScope(captured);
      document.removeEventListener('visibilitychange', onReturn);
      window.removeEventListener('focus', onReturn);
      window.removeEventListener('pageshow', onReturn);
      window.removeEventListener('online', onReturn);
      window.removeEventListener('pointerdown', onReturn);
      window.removeEventListener('keydown', onReturn);
    };
  }, [capturedIdentity, refresh]);

  useEffect(() => {
    // No interval exists before a validated connected GET, after access loss, or while hidden.
    if (!current?.confirmed || current.stopped) return;
    let timer: number | null = null;
    const updateTimer = () => {
      if (visibleSalesTab() && timer === null) timer = window.setInterval(() => void refresh('auto'), SHOPIFY_SALES_REFRESH_MS);
      if (!visibleSalesTab() && timer !== null) { window.clearInterval(timer); timer = null; }
    };
    updateTimer();
    document.addEventListener('visibilitychange', updateTimer);
    return () => { if (timer !== null) window.clearInterval(timer); document.removeEventListener('visibilitychange', updateTimer); };
  }, [capturedIdentity, current?.confirmed, current?.stopped, refresh]);

  return <ShopifySalesPanel store={store} sales={current?.sales ?? null} busy={current?.busy ?? true}
    stopped={current?.stopped ?? false} error={current?.error ?? ''} message={current?.message ?? ''}
    showOrders={showOrders} page={page} onPage={next => setPagination({ scope: capturedIdentity, page: next })}
    onRefresh={() => void refresh('manual')} />;
}
