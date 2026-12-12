import { useCallback, useEffect, useRef, useState } from 'react';
import type { ShopifyOrder, ShopifyProduct, ShopifyStatus, Store } from '../types';
import type { Requester } from '../lib/api';
import { describeError } from '../lib/api';
import { navigate } from '../lib/navigation';
import { canConnectShopify, canSyncShopify, isCurrentShopifyOperation, loadShopifyView, SHOPIFY_DISPLAY_LIMIT, SHOPIFY_DUPLICATE_CREDENTIALS_MESSAGE, shopifyAmount, shopifyAuthorizationCredentials, startShopifyAuthorization, syncShopifyView } from '../lib/shopify';
import type { ShopifyAppCredentials, ShopifyOperationScope, ShopifyView } from '../lib/shopify';
import { Badge, Empty, Field, Loading, Metric, Notice, Panel } from '../components/UI';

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

export function ShopifyMerchantAppGuide({ app }: { app: NonNullable<ShopifyStatus['merchantApp']> }) {
  const paidOrders = app.scopes.includes('write_orders');
  return <div className="stack" id="shopify-app-setup">
    <h3>Your Shopify setup, from connection to launch</h3>
    <p className="muted">Follow these steps for the selected store. Connection, verification, review and payment activation are separate; nothing goes live automatically.</p>
    <ol>
      <li><strong>Confirm your selected store.</strong> Check the shop domain shown above and in the connection form below. Use that same store in Shopify Admin throughout setup.</li>
      <li><strong>{app.saved ? 'Update this store’s saved Shopify app.' : 'Create this store’s Shopify app.'}</strong> Open this store’s Shopify Admin and its <strong>Dev Dashboard</strong>. {app.saved ? <>Open the saved, dedicated <strong>Mulch Dashboard Sync</strong> app and update that same app; do not create a replacement app or change another store’s apps.</> : <>Select <strong>Create app → Start from Dev Dashboard</strong>. Name the dedicated app <strong>Mulch Dashboard Sync</strong> and confirm it belongs to this store’s organization. Do not reuse a checkout, sandbox or shared app, or credentials from another store. Leave existing checkout and sandbox apps unchanged.</>} Create a version. Copy the displayed <strong>App URL</strong> and <strong>callback / redirect URL</strong> below exactly, and turn <strong>Embedded app OFF</strong>. Set the required access scopes to <strong>{app.scopes.join(', ')}</strong> only, with no optional scopes. Use Shopify API <strong>2026-10</strong>, then <strong>Release</strong> the version.{paidOrders && <> Shopify may report write_orders without read_orders because write_orders includes read_orders.</>}</li>
      <li><strong>Connect and approve Shopify.</strong> {app.saved ? <>Return to the connection form and reconnect with the saved credentials by leaving both credential fields blank. Select <strong>Connect Shopify</strong> or <strong>Reconnect Shopify</strong> as shown.</> : <>Return to Mulch, choose <strong>Enter app credentials</strong>, enter this app’s Client ID and Client Secret, and select <strong>Connect Shopify</strong>.</>} Approve Shopify OAuth for this same store in this tab, then check that the connection status confirms it.</li>
      <li><strong>Import your store data.</strong> Select <strong>Sync now</strong> after connection. Check the sync evidence and imported products and recent orders below; these are Shopify snapshots, not verified Mulch payments.</li>
      <li><strong>Accept the fee policy.</strong> Open <a href="/dashboard/settings/payments" onClick={event => { event.preventDefault(); navigate('/dashboard/settings/payments'); }}>Payments settings</a>, review the Mulch per-sale policy for this store, accept it and select <strong>Record fee-policy consent</strong>. Consent does not activate payments.</li>
      <li><strong>Complete payment verification.</strong> In Payments, select the actual registered country of the person or company being verified and select <strong>Connect payments</strong>. Complete identity, business and bank details in Whop’s hosted setup, then return to Mulch and select <strong>Refresh verification</strong>. If more information is needed, use <strong>Continue verification</strong> to resume the same store account, not create another one. Returning alone does not prove approval.</li>
      <li><strong>Review products, tax and shipping with Mulch.</strong> Ask Mulch to help review this store’s supported products and variants, tax and shipping settings in Payments. A saved connection or completed Whop verification is not store-review approval or payment activation.</li>
      <li><strong>Install the store-specific connector.</strong> Download this store’s connector ZIP from Payments. In Shopify → Online Store → Themes, duplicate your current theme and keep the duplicate unpublished. Follow the ZIP’s <strong>INSTALL.md</strong> to manually copy its files and update the checkout controls on that duplicate. The ZIP is not a full theme and cannot be uploaded as one. Remove accelerated and alternate checkout controls as instructed; there is no Shop Pay or native Shopify checkout fallback.</li>
      <li><strong>Check the handoff without a payment.</strong> Preview the unpublished duplicate and confirm that a supported cart reaches this store’s Mulch checkout without submitting a payment. A successful handoff does not prove payment or order completion.</li>
      <li><strong>Arrange separately authorized payment testing.</strong> Only after explicit authorization, run controlled payment testing with Mulch and reconcile the payment, fees and Shopify order records. Do not treat a redirect or Shopify-reported sale as a verified Mulch payment.</li>
      <li><strong>Publish only after approval.</strong> Keep the duplicate unpublished until store review and payment activation are explicitly approved and the controlled tests and reconciliation have been reviewed. Setup, sync and connector download do not publish a theme or automatically activate customer payments.</li>
    </ol>
    <div className="form-grid">
      <Field label="App URL" hint="Server-provided Mulch application origin. Select and copy exactly into Shopify; do not use your shop domain.">
        <input readOnly autoComplete="off" value={app.applicationUrl} placeholder="Application URL unavailable" onFocus={event => event.currentTarget.select()} />
      </Field>
      <Field label="Callback / redirect URL" hint="Server-provided callback. Select and copy exactly into the released app version.">
        <input readOnly autoComplete="off" value={app.callbackUrl} placeholder="Callback URL unavailable" onFocus={event => event.currentTarget.select()} />
      </Field>
    </div>
    <p className="fine-print">{paidOrders ? 'The additional order permission allows the separate completion controller to record verified external paid checkouts, using Shopify inventory policy and leaving fulfillment to Shopify. Granting it does not activate customer payments or prove an order has been recorded.' : 'This connector does not automatically install storefront scripts, write production orders or activate customer payments.'}</p>
  </div>;
}

// A presentational surface supports fixture-only SSR tests without API/provider calls.
export function ShopifyPanel({ shopDomain, view, operation = null, error = '', message = '', clientId = '', clientSecret = '', credentialsOpen = false, onOpenCredentials, onCloseCredentials, onClientId, onClientSecret, onConnect, onRefresh, onSync }: {
  shopDomain: string; view: ShopifyView | null; operation?: Operation; error?: string; message?: string;
  clientId?: string; clientSecret?: string; onClientId?: (value: string) => void; onClientSecret?: (value: string) => void;
  credentialsOpen?: boolean; onOpenCredentials?: () => void; onCloseCredentials?: () => void;
  onConnect?: () => void; onRefresh?: () => void; onSync?: () => void;
}) {
  const status = view?.status ?? null;
  const busy = operation !== null;
  const app = status?.merchantApp?.enabled === true ? status.merchantApp : null;
  const revoked = status && ['revoked', 'uninstalled', 'reauthorization_required'].includes(status.status);
  const redacted = status?.status === 'redacted';
  const partial = status?.sync.state === 'partial' || status?.sync.truncated === true;
  const paidOrders = status?.orderWriteRequested === true;
  const scopeError = [
    'Shopify must grant exactly read_products and read_orders.',
    'Shopify must grant exactly read_products, read_orders and write_orders for paid-order recording.',
    'Shopify must grant read_products and write_orders for paid-order recording; write_orders includes read_orders.',
  ].includes(status?.sync.message ?? '');
  const acceptedScopeSets = paidOrders
    ? [['read_products', 'write_orders'], ['read_products', 'read_orders', 'write_orders']]
    : [['read_products', 'read_orders']];
  const validGrantedConnection = status?.connected === true && status.status === 'connected'
    && acceptedScopeSets.some(scopes => status.scopes.length === scopes.length
      && new Set(status.scopes).size === scopes.length && scopes.every(scope => status.scopes.includes(scope)));
  const restoredAuthorization = scopeError && validGrantedConnection;
  const failed = status && ['error', 'failed'].includes(status.sync.state) && !restoredAuthorization;
  const incompatibleApp = scopeError && !restoredAuthorization;
  const duplicateCredentials = Boolean(app && credentialsOpen && clientId.trim() && clientSecret === clientId.trim());
  return <div className="stack">
    <Panel title="Shopify Store Sync" action={<button className="button small" disabled={busy} onClick={onRefresh}>Refresh status</button>}>
      <p><strong>{shopDomain}</strong></p>
      <p className="muted">Authorize ownership and explicitly import read-only products and recent orders. Authorization does not activate payments or native Shopify checkout.</p>
      {status && !status.connected && !revoked && !redacted && <div className="stack">
        <h3>Welcome — let’s set up your store</h3>
        <p>Begin by confirming your selected Shopify store, then follow the setup steps below. You can connect Shopify first and continue payment setup in Payments; nothing goes live automatically.</p>
        <div className="row wrap"><a className="button primary" href={app ? '#shopify-app-setup' : '#shopify-connection'}>Begin setup</a><a className="button" href="/dashboard/settings/payments" onClick={event => { event.preventDefault(); navigate('/dashboard/settings/payments'); }}>Open Payments settings</a></div>
      </div>}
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
        {app && !app.ready ? <Notice error>Merchant-created Shopify apps are unavailable: the server has not confirmed required credential infrastructure and database migration readiness. Contact Mulch support before connecting. Credentials cannot be submitted.</Notice>
          : !status.configured && <Notice>Shopify authorization is not configured on the server. Connection and sync are unavailable; no ownership has been verified.</Notice>}
        {revoked && <Notice error>Shopify access has expired, been revoked or the app was uninstalled. Reconnect before requesting another sync.</Notice>}
        {redacted && <Notice error>This Shopify connection was redacted. Authorization and sync are disabled for this binding.</Notice>}
        {incompatibleApp && <Notice error>{paidOrders ? 'The saved app needs the reviewed paid-order permissions. Update this same dedicated app to read_products, read_orders and write_orders, then reconnect using its saved credentials.' : 'This app does not match the required read-only permissions. Use a separate dedicated app, enter both of its credentials and start a fresh authorization. Do not remove permissions from an existing checkout or sandbox app.'}</Notice>}
        {paidOrders && !status.scopes.includes('write_orders') && <Notice>Paid-order recording is awaiting Shopify consent. Release the same dedicated app version with write_orders, then reconnect to approve the additional permission. Customer payments remain separately controlled.</Notice>}
        {status.status === 'authorization_pending' && <Notice>Authorization is pending. Only a fresh server status after the authenticated callback can confirm connection.</Notice>}
      </> : !error && <Loading text="Loading Shopify server evidence…" />}
      {app && <ShopifyMerchantAppGuide app={app} />}
      <form id="shopify-connection" className="form-stack" method="post" autoComplete="off" onSubmit={event => { event.preventDefault(); onConnect?.(); }}>
        {app && <>
          <Field label="Bound Shopify shop domain" hint="Read-only here. Initial unused-store typo recovery is a separate action; this form cannot rebind your store.">
            <input readOnly autoComplete="off" value={shopDomain} />
          </Field>
          {app.saved ? <>
            <div className="data-row"><span>Saved app Client ID (public)</span><strong>{app.clientId || 'Not reported'}</strong></div>
            <Notice>Reconnect using the saved app by leaving both credential fields blank. To replace credentials, enter both fields from the same owner-approved dedicated {paidOrders ? 'Mulch' : 'read-only'} app for this store using Replace app credentials. The saved Client Secret is never returned or refilled.</Notice>
          </> : <Notice>A first connection requires both your dedicated {paidOrders ? 'Mulch' : 'read-only'} app’s Client ID and Client Secret.</Notice>}
          {!credentialsOpen ? <button type="button" className="button" disabled={busy || !app.ready || !status?.configured || redacted} onClick={onOpenCredentials}>{app.saved ? 'Replace app credentials' : 'Enter app credentials'}</button> : <>
          <p className="fine-print">Enter Shopify app credentials manually. These are API credentials, not your Mulch sign-in email and password. Browser login autofill is not used.</p>
          {duplicateCredentials && <Notice error>{SHOPIFY_DUPLICATE_CREDENTIALS_MESSAGE}</Notice>}
          <div className="form-grid" data-1p-ignore="true" data-lpignore="true" data-bwignore="true">
            <Field label={app.saved ? 'Replacement Client ID' : 'Client ID'} hint={`Use this store’s dedicated ${paidOrders ? 'Mulch' : 'read-only'} app Client ID, not your Mulch email or a checkout/sandbox app ID. Saved IDs are not inserted into this input.`}>
              <input name="mulch-shopify-app-public-id" autoComplete="off" autoCapitalize="none" spellCheck={false} data-1p-ignore="true" data-lpignore="true" data-bwignore="true" disabled={busy || !app.ready || !status?.configured || redacted} required={!app.saved || !!clientSecret.trim()} value={clientId} onChange={event => onClientId?.(event.target.value)} />
            </Field>
            <Field label={app.saved ? 'Replacement Client Secret' : 'Client Secret'} hint="Sent only in the CSRF-protected request body. Typed credentials are cleared on submission or store change, not saved in browser storage.">
              <input name="mulch-shopify-app-private-key" type="password" autoComplete="new-password" spellCheck={false} data-1p-ignore="true" data-lpignore="true" data-bwignore="true" aria-invalid={duplicateCredentials || undefined} disabled={busy || !app.ready || !status?.configured || redacted} required={!app.saved || !!clientId.trim()} value={clientSecret} onChange={event => onClientSecret?.(event.target.value)} />
            </Field>
          </div>
          <button type="button" className="button small" disabled={busy} onClick={onCloseCredentials}>Cancel credential entry</button>
          </>}
        </>}
        <div className="row wrap">
          <button type="submit" className="button primary" disabled={!canConnectShopify(status, shopDomain, { clientId, clientSecret }, busy)}>{operation === 'connecting' ? 'Opening Shopify authorization…' : revoked || status?.connected ? 'Reconnect Shopify' : 'Connect Shopify'}</button>
          <button type="button" className="button" disabled={!canSyncShopify(status, busy)} onClick={onSync}>{operation === 'syncing' ? 'Syncing Shopify…' : 'Sync now'}</button>
        </div>
      </form>
    </Panel>
    {status && <Panel title="Read-only sync evidence">
      <div className="metrics compact">
        <Metric label="Product snapshots" value={status.sync.products} note="Current server snapshot count" />
        <Metric label="Order snapshots" value={status.sync.orders} note="Shopify imports, not Mulch paid orders" />
        <Metric label="Sync state" value={restoredAuthorization ? 'Awaiting sync' : status.sync.state} note={restoredAuthorization ? 'Connection restored; import not yet verified' : 'Server-reported outcome'} />
        <Metric label="Last synced at" value={status.sync.lastSyncedAt ?? 'Never synced'} />
      </div>
      {restoredAuthorization && <Notice>Read-only authorization is valid. Select Sync now to verify the product and recent-order import.</Notice>}
      {partial && <Notice>Partial sync: the bounded import did not establish a complete snapshot. Counts and rows may cover only part of the eligible records.</Notice>}
      {failed && <Notice error>Shopify sync failed. Previously saved snapshots, if shown, are not evidence of a successful current refresh.</Notice>}
      {status.sync.message && !restoredAuthorization && <Notice error={!!failed}>{status.sync.message}</Notice>}
      <p className="fine-print">These snapshots do not contribute to Mulch-verified collected revenue, paid-order counts or fees. Shopify-reported sales appear separately on Home and Analytics. No order writes, payment activation or fulfillment verification are performed by this snapshot import.</p>
      <a className="button small" href="/dashboard/analytics/orders">View Shopify sales and orders</a>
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
      <p className="muted">Provider-reported order totals and statuses are also available on Analytics → Orders, separately from Mulch-verified payments. Shopify fulfillment status is not verified fulfillment. No customer names, emails, phones or addresses are requested or shown.</p>
      {view?.ordersError ? <Notice error>Order snapshots unavailable: {view.ordersError}</Notice>
        : view?.orders ? <>
          {view.orders.truncated && <Notice>Order snapshot coverage is partial within the 60-day window.</Notice>}
          {view.orders.message && <Notice>{view.orders.message}</Notice>}
          {view.orders.items.length > SHOPIFY_DISPLAY_LIMIT && <Notice>Showing the first {SHOPIFY_DISPLAY_LIMIT} saved order snapshots here. Analytics → Orders provides pagination through every imported row.</Notice>}
          {view.orders.items.length ? <ShopifyOrdersTable items={view.orders.items} /> : <Empty title="No Shopify order snapshots">No saved orders were returned for the recent-order window. This is not payment evidence or a claim that the store has no orders. No synthetic orders are included.</Empty>}
        </> : <Empty title="Order snapshots not loaded">Connect Shopify to read this store’s saved recent-order snapshots. Existing verified fee-ledger records remain separate.</Empty>}
    </Panel>
  </div>;
}

export function ShopifyIntegration({ store, csrf, api }: { store: Store; csrf: string; api: Requester }) {
  const key = JSON.stringify([store.id, store.shopDomain, csrf]);
  const scope = useRef({ key, api, version: 0, pending: false, active: false });
  // Invalidate during render as well as effect cleanup: an old response must not
  // redirect in the gap between a new store binding and the next effect.
  if (scope.current.key !== key || scope.current.api !== api) {
    scope.current.active = false; scope.current.version++;
    scope.current = { key, api, version: 0, pending: false, active: false };
  }
  const [screen, setScreen] = useState<{ scope: ShopifyOperationScope; view: ShopifyView | null; operation: Operation; error: string; message: string }>({
    scope: scope.current, view: null, operation: 'loading', error: '', message: '',
  });
  const [draft, setDraft] = useState<{ scope: ShopifyOperationScope; fields: ShopifyAppCredentials } | null>(null);
  const { view, operation, error, message } = screen.scope === scope.current ? screen : { view: null, operation: 'loading' as Operation, error: '', message: '' };
  const fields = draft?.scope === scope.current ? draft.fields : { clientId: '', clientSecret: '' };

  const refresh = useCallback(async (sync = false, current: ShopifyStatus | null = null) => {
    const captured = scope.current;
    if (!captured.active || captured.pending || captured.key !== key || captured.api !== api) return;
    captured.pending = true;
    const version = ++captured.version;
    const isCurrent = () => isCurrentShopifyOperation(scope.current, captured, version);
    setScreen({ scope: captured, view: null, operation: sync ? 'syncing' : 'loading', error: '', message: '' });
    try {
      const next = sync ? await syncShopifyView(api, store, csrf, current, isCurrent) : await loadShopifyView(api, store, undefined, isCurrent);
      if (isCurrent()) setScreen(previous => ({ ...previous, view: next }));
    } catch (err) { if (isCurrent()) setScreen(previous => ({ ...previous, error: describeError(err) })); }
    finally { if (isCurrent()) { captured.pending = false; setScreen(previous => ({ ...previous, operation: null })); } }
  }, [api, key]);

  useEffect(() => {
    const captured = scope.current;
    captured.active = true; setDraft(null);
    void refresh();
    return () => { captured.active = false; captured.version++; captured.pending = false; setDraft(null); };
  }, [refresh]);

  async function connect() {
    const captured = scope.current;
    if (!captured.active || captured.pending || captured.key !== key || captured.api !== api || !view) return;
    const submitted = { ...fields }; // Capture request-only values, then clear the controlled inputs immediately.
    setDraft(null);
    captured.pending = true;
    const version = ++captured.version;
    const isCurrent = () => isCurrentShopifyOperation(scope.current, captured, version);
    setScreen(previous => ({ ...previous, operation: 'connecting', error: '', message: '' }));
    try {
      const credentials = shopifyAuthorizationCredentials(view.status, store.shopDomain, submitted);
      if (typeof window === 'undefined') throw new Error('Shopify authorization must continue in your browser.');
      const url = await startShopifyAuthorization(api, store, csrf, window.location.origin, credentials);
      if (!isCurrent()) return;
      setScreen(previous => ({ ...previous, message: 'Authorization is pending. Shopify will confirm permissions; connection is not yet verified.' }));
      window.location.assign(url); // Same-tab OAuth only; never a cart, payment or native checkout URL.
    } catch (err) { if (isCurrent()) setScreen(previous => ({ ...previous, error: describeError(err) })); }
    finally {
      submitted.clientId = ''; submitted.clientSecret = '';
      if (isCurrent()) { captured.pending = false; setScreen(previous => ({ ...previous, operation: null })); }
    }
  }

  function editCredential(field: keyof ShopifyAppCredentials, value: string) {
    if (!scope.current.active || scope.current.pending) return;
    setDraft({ scope: scope.current, fields: { ...fields, [field]: value } });
  }

  function openCredentials() {
    if (!scope.current.active || scope.current.pending) return;
    setDraft({ scope: scope.current, fields: { clientId: '', clientSecret: '' } });
  }

  return <ShopifyPanel shopDomain={store.shopDomain} view={view} operation={operation} error={error} message={message}
    credentialsOpen={draft?.scope === scope.current} onOpenCredentials={openCredentials} onCloseCredentials={() => setDraft(null)}
    clientId={fields.clientId} clientSecret={fields.clientSecret} onClientId={value => editCredential('clientId', value)} onClientSecret={value => editCredential('clientSecret', value)}
    onConnect={() => void connect()} onRefresh={() => void refresh()} onSync={() => void refresh(true, view?.status ?? null)} />;
}
