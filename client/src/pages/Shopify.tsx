import { useCallback, useEffect, useRef, useState } from 'react';
import type { ShopifyOrder, ShopifyProduct, ShopifyStatus, Store } from '../types';
import type { Requester } from '../lib/api';
import { describeError } from '../lib/api';
import { canSyncShopify, loadShopifyView, SHOPIFY_DISPLAY_LIMIT, shopifyAmount, startShopifyAuthorization, syncShopifyView } from '../lib/shopify';
import type { ShopifyView } from '../lib/shopify';
import { Badge, Empty, Loading, Metric, Notice, Panel } from '../components/UI';
import { SandboxCheckout } from './SandboxCheckout';
import { SandboxCartBuilder } from './SandboxCartCheckout';

type Operation = 'loading' | 'syncing' | 'connecting' | null;

export function ShopifyProductsTable({ items }: { items: ShopifyProduct[] }) {
  return <div className="table-scroll"><table>
    <caption className="sr-only">Shopify read-only product snapshots</caption>
    <thead><tr><th>Product</th><th>Handle</th><th>Shopify status</th><th>Updated at</th></tr></thead>
    <tbody>{items.slice(0, SHOPIFY_DISPLAY_LIMIT).map(item => <tr key={item.id}>
      <td>{item.title || item.id}</td><td>{item.handle || 'Not reported'}</td><td>{item.status}</td><td>{item.updatedAt}</td>
    </tr>)}</tbody>
  </table></div>;
}

export function ShopifyOrdersTable({ items }: { items: ShopifyOrder[] }) {
  return <div className="table-scroll"><table>
    <caption className="sr-only">Shopify read-only order snapshots, not verified fee-ledger orders</caption>
    <thead><tr><th>Order reference</th><th>Shopify financial status</th><th>Shopify fulfillment status</th><th>Reported total</th><th>Reported subtotal / tax</th><th>Created / updated</th><th>Source</th></tr></thead>
    <tbody>{items.slice(0, SHOPIFY_DISPLAY_LIMIT).map(item => <tr key={item.id}>
      <td>{item.name || item.id}</td><td>{item.displayFinancialStatus ?? 'Not reported'}</td><td>{item.displayFulfillmentStatus ?? 'Not reported'}</td>
      <td>{shopifyAmount(item.currentTotalPrice?.amount ?? null, item.currentTotalPrice?.currencyCode ?? item.currencyCode)}</td>
      <td>{shopifyAmount(item.currentSubtotalPrice?.amount ?? null, item.currentSubtotalPrice?.currencyCode ?? item.currencyCode)} / {shopifyAmount(item.currentTotalTax?.amount ?? null, item.currentTotalTax?.currencyCode ?? item.currencyCode)}</td>
      <td>{item.createdAt}<br />{item.updatedAt}</td><td>Shopify read-only snapshot</td>
    </tr>)}</tbody>
  </table></div>;
}

// A presentational surface supports fixture-only SSR tests without API/provider calls.
export function ShopifyPanel({ shopDomain, view, operation = null, error = '', message = '', onConnect, onRefresh, onSync }: {
  shopDomain: string; view: ShopifyView | null; operation?: Operation; error?: string; message?: string;
  onConnect?: () => void; onRefresh?: () => void; onSync?: () => void;
}) {
  const status = view?.status ?? null;
  const busy = operation !== null;
  const revoked = status && ['revoked', 'uninstalled', 'reauthorization_required'].includes(status.status);
  const redacted = status?.status === 'redacted';
  const partial = status?.sync.state === 'partial' || status?.sync.truncated === true;
  const failed = status && ['error', 'failed'].includes(status.sync.state);
  return <div className="stack">
    <Panel title="Shopify Store Sync" action={<button className="button small" disabled={busy} onClick={onRefresh}>Refresh status</button>}>
      <p><strong>{shopDomain}</strong></p>
      <p className="muted">Authorize ownership and explicitly import read-only products and recent orders. Authorization does not activate payments or native Shopify checkout.</p>
      {error && <Notice error>{error}</Notice>}{message && <Notice>{message}</Notice>}
      {status ? <>
        <div className="readiness-list">
          <div className="data-row"><span>Connection status</span><Badge tone={status.connected && !revoked ? 'good' : 'warn'}>{status.status} · {status.connected && !revoked ? 'Connected' : 'Not connected'}</Badge></div>
          <div className="data-row"><span>Authorization adapter</span><Badge tone={status.configured ? 'blue' : 'warn'}>{status.configured ? 'Configured' : 'Unconfigured'}</Badge></div>
          {status.shopId && <div className="data-row"><span>Provider shop ID</span><span>{status.shopId}</span></div>}
          <div className="data-row"><span>{status.connected ? 'Granted permissions' : 'Requested permissions'}</span><span>{status.scopes.length ? status.scopes.join(', ') : 'None reported'}</span></div>
          <div className="data-row"><span>Shopify API version</span><span>{status.apiVersion || 'Not reported'}</span></div>
          <div className="data-row"><span>Order import window</span><span>Last {status.orderWindowDays} days · no older-order access requested</span></div>
        </div>
        {!status.configured && <Notice>Shopify authorization is not configured on the server. Connection and sync are unavailable; no ownership has been verified.</Notice>}
        {revoked && <Notice error>Shopify access has expired, been revoked or the app was uninstalled. Reconnect before requesting another sync.</Notice>}
        {redacted && <Notice error>This Shopify connection was redacted. Authorization and sync are disabled for this binding.</Notice>}
        {status.status === 'authorization_pending' && <Notice>Authorization is pending. Only a fresh server status after the authenticated callback can confirm connection.</Notice>}
      </> : !error && <Loading text="Loading Shopify server evidence…" />}
      <div className="row wrap">
        <button className="button primary" disabled={busy || !status?.configured || redacted} onClick={onConnect}>{operation === 'connecting' ? 'Opening Shopify authorization…' : revoked || status?.connected ? 'Reconnect Shopify' : 'Connect Shopify'}</button>
        <button className="button" disabled={!canSyncShopify(status, busy)} onClick={onSync}>{operation === 'syncing' ? 'Syncing Shopify…' : 'Sync now'}</button>
      </div>
      <p className="fine-print">Continue in this tab to this store’s Shopify authorization screen. A submitted domain or OAuth return query is not proof of connection. Sync is explicit and bounded; nothing runs on a schedule.</p>
    </Panel>
    {status && <Panel title="Read-only sync evidence">
      <div className="metrics compact">
        <Metric label="Product snapshots" value={status.sync.products} note="Current server snapshot count" />
        <Metric label="Order snapshots" value={status.sync.orders} note="Shopify imports, not Mulch paid orders" />
        <Metric label="Sync state" value={status.sync.state} note="Server-reported outcome" />
        <Metric label="Last synced at" value={status.sync.lastSyncedAt ?? 'Never synced'} />
      </div>
      {partial && <Notice>Partial sync: the bounded import did not establish a complete snapshot. Counts and rows may cover only part of the eligible records.</Notice>}
      {failed && <Notice error>Shopify sync failed. Previously saved snapshots, if shown, are not evidence of a successful current refresh.</Notice>}
      {status.sync.message && <Notice error={!!failed}>{status.sync.message}</Notice>}
      <p className="muted">These snapshots do not contribute to collected revenue, paid-order counts or Mulch fees. No order writes, payment activation or fulfillment verification are performed.</p>
    </Panel>}
    <Panel title="Shopify products · read-only">
      {view?.productsError ? <Notice error>Product snapshots unavailable: {view.productsError}</Notice>
        : view?.products ? <>
          {view.products.truncated && <Notice>Product snapshot coverage is partial.</Notice>}
          {view.products.message && <Notice>{view.products.message}</Notice>}
          {view.products.items.length > SHOPIFY_DISPLAY_LIMIT && <Notice>Showing the first {SHOPIFY_DISPLAY_LIMIT} saved product snapshots only.</Notice>}
          {view.products.items.length ? <ShopifyProductsTable items={view.products.items} /> : <Empty title="No Shopify product snapshots">No saved products were returned. This does not prove a successful sync; check the server sync evidence above. No sample products are included.</Empty>}
        </> : <Empty title="Product snapshots not loaded">Connect Shopify to read this store’s saved snapshots. No provider import is performed by opening this screen.</Empty>}
    </Panel>
    <Panel title="Shopify orders · read-only">
      <p className="muted">Provider-reported order totals and statuses are separate from the verified fee-ledger Orders screen. Shopify fulfillment status is not verified fulfillment. No customer names, emails, phones or addresses are requested or shown.</p>
      {view?.ordersError ? <Notice error>Order snapshots unavailable: {view.ordersError}</Notice>
        : view?.orders ? <>
          {view.orders.truncated && <Notice>Order snapshot coverage is partial within the 60-day window.</Notice>}
          {view.orders.message && <Notice>{view.orders.message}</Notice>}
          {view.orders.items.length > SHOPIFY_DISPLAY_LIMIT && <Notice>Showing the first {SHOPIFY_DISPLAY_LIMIT} saved order snapshots only.</Notice>}
          {view.orders.items.length ? <ShopifyOrdersTable items={view.orders.items} /> : <Empty title="No Shopify order snapshots">No saved orders were returned for the recent-order window. This is not payment evidence or a claim that the store has no orders. No synthetic orders are included.</Empty>}
        </> : <Empty title="Order snapshots not loaded">Connect Shopify to read this store’s saved recent-order snapshots. Existing verified fee-ledger records remain separate.</Empty>}
    </Panel>
  </div>;
}

export function ShopifyIntegration({ store, csrf, api }: { store: Store; csrf: string; api: Requester }) {
  const [view, setView] = useState<ShopifyView | null>(null);
  const [operation, setOperation] = useState<Operation>('loading');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const generation = useRef(0), pending = useRef(false);

  const refresh = useCallback(async (sync = false, current: ShopifyStatus | null = null) => {
    if (pending.current) return;
    pending.current = true;
    const version = ++generation.current;
    setOperation(sync ? 'syncing' : 'loading'); setError(''); setMessage(''); setView(null);
    try {
      const isCurrent = () => version === generation.current;
      const next = sync ? await syncShopifyView(api, store, csrf, current, isCurrent) : await loadShopifyView(api, store, undefined, isCurrent);
      if (version === generation.current) setView(next);
    } catch (err) { if (version === generation.current) setError(describeError(err)); }
    finally { if (version === generation.current) { pending.current = false; setOperation(null); } }
  }, [api, store.id, store.shopDomain, csrf]);

  useEffect(() => {
    void refresh();
    return () => { generation.current++; pending.current = false; };
  }, [refresh]);

  async function connect() {
    if (pending.current || !view?.status.configured) return;
    pending.current = true;
    const version = ++generation.current;
    setOperation('connecting'); setError(''); setMessage('');
    try {
      if (typeof window === 'undefined') throw new Error('Shopify authorization must continue in your browser.');
      const url = await startShopifyAuthorization(api, store, csrf, window.location.origin);
      if (version !== generation.current) return;
      setMessage('Authorization is pending. Shopify will confirm permissions; connection is not yet verified.');
      window.location.assign(url); // Same-tab OAuth only; never a cart, payment or native checkout URL.
    } catch (err) { if (version === generation.current) setError(describeError(err)); }
    finally { if (version === generation.current) { pending.current = false; setOperation(null); } }
  }

  return <div className="stack"><ShopifyPanel shopDomain={store.shopDomain} view={view} operation={operation} error={error} message={message}
    onConnect={() => void connect()} onRefresh={() => void refresh()} onSync={() => void refresh(true, view?.status ?? null)} />
    <SandboxCheckout store={store} csrf={csrf} api={api} />
    <SandboxCartBuilder store={store} csrf={csrf} api={api} />
  </div>;
}
