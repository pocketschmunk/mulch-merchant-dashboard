import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { ShopifyOrder, ShopifyProduct, ShopifyStatus, Store } from '../types';
import type { Requester } from '../lib/api';
import { describeError } from '../lib/api';
import { canConnectShopify, canSyncShopify, isCurrentShopifyOperation, loadShopifyView, SHOPIFY_DISPLAY_LIMIT, SHOPIFY_DUPLICATE_CREDENTIALS_MESSAGE, shopifyAmount, shopifyAuthorizationCredentials, startShopifyAuthorization, syncShopifyView } from '../lib/shopify';
import type { ShopifyAppCredentials, ShopifyOperationScope, ShopifyView } from '../lib/shopify';
import { Badge, Empty, Field, Loading, Metric, Notice, Panel } from '../components/UI';
import { openShopifyWalkthrough, ShopifySetupWalkthrough } from '../components/ShopifySetupWalkthrough';
import { SHOPIFY_PROTECTED_DATA_APPROVAL, SHOPIFY_PROTECTED_DATA_PATH, shopifyOrderAccessDescription, shopifyProtectedDataSelection, validShopifyGrantedScopes } from '../lib/shopify-access';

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

export { ShopifySetupWalkthrough as ShopifyMerchantAppGuide } from '../components/ShopifySetupWalkthrough';

// A presentational surface supports fixture-only SSR tests without API/provider calls.
export function ShopifyPanel({ shopDomain, storeId = '', view, operation = null, error = '', message = '', clientId = '', clientSecret = '', credentialsOpen = false, paymentsContent, reviewContent, embedContent, storefrontContent, walkthroughOnly = false, onWalkthroughClose, onOpenCredentials, onCloseCredentials, onClientId, onClientSecret, onConnect, onRefresh, onSync }: {
  shopDomain: string; storeId?: string; view: ShopifyView | null; operation?: Operation; error?: string; message?: string;
  clientId?: string; clientSecret?: string; onClientId?: (value: string) => void; onClientSecret?: (value: string) => void;
  paymentsContent?: ReactNode; reviewContent?: ReactNode; embedContent?: ReactNode; storefrontContent?: ReactNode;
  credentialsOpen?: boolean; onOpenCredentials?: () => void; onCloseCredentials?: () => void;
  onConnect?: () => void; onRefresh?: () => void; onSync?: () => void;
  walkthroughOnly?: boolean; onWalkthroughClose?: () => void;
}) {
  const [wizardOpen, setWizardOpen] = useState(false);
  const status = view?.status ?? null;
  const busy = operation !== null;
  const app = status?.merchantApp?.enabled === true ? status.merchantApp : null;
  const revoked = status && ['revoked', 'uninstalled', 'reauthorization_required'].includes(status.status);
  const redacted = status?.status === 'redacted';
  const partial = status?.sync.state === 'partial' || status?.sync.truncated === true;
  const paidOrders = status?.orderWriteRequested === true;
  const scopeError = [
    'Shopify must grant exactly read_products and read_orders.',
    'Shopify must grant read_products and read_orders, with only optional read_all_orders.',
    'Shopify must grant exactly read_products, read_orders and write_orders for paid-order recording.',
    'Shopify must grant read_products and write_orders for paid-order recording; write_orders includes read_orders.',
  ].includes(status?.sync.message ?? '');
  const validGrantedConnection = status?.connected === true && status.status === 'connected'
    && validShopifyGrantedScopes(status);
  const restoredAuthorization = scopeError && validGrantedConnection;
  const failed = status && ['error', 'failed'].includes(status.sync.state) && !restoredAuthorization;
  const incompatibleApp = scopeError && !restoredAuthorization || !!status?.connected && !validShopifyGrantedScopes(status);
  const pendingCredentials = status?.status === 'authorization_pending';
  const reusableCredentials = Boolean(app?.saved || pendingCredentials);
  const showCredentials = credentialsOpen || Boolean((wizardOpen || walkthroughOnly) && app && !reusableCredentials);
  const duplicateCredentials = Boolean(app && showCredentials && clientId.trim() && clientSecret === clientId.trim());
  const connectionContent = <form id="shopify-connection" className="form-stack" method="post" autoComplete="off" onSubmit={event => { event.preventDefault(); onConnect?.(); }}>
    {app && <>
      <Field label="Bound Shopify shop domain" hint="This form cannot rebind your store. Initial unused-store typo recovery is a separate action."><input readOnly autoComplete="off" value={shopDomain} /></Field>
      {app.saved ? <>
        <div className="data-row"><span>Saved app Client ID (public)</span><strong>{app.clientId || 'Not reported'}</strong></div>
        <Notice>Reconnect by leaving both credential fields blank. The saved Client Secret is never returned or refilled. To replace credentials, enter both fields from this same store’s dedicated app.</Notice>
      </> : pendingCredentials ? <Notice>Retry the unfinished connection in this same tab without re-entering credentials. The server must confirm the original live session and unexpired draft; this is not an active connection. If the draft expired or the app changed, enter both credentials again.</Notice>
        : <Notice>A first connection requires both the Client ID and Client Secret from your dedicated {paidOrders ? 'Mulch' : 'read-only'} app. You do not need a second app.</Notice>}
      {!showCredentials ? <button type="button" className="button" disabled={busy || !app.ready || !status?.configured || redacted} onClick={onOpenCredentials}>{app.saved ? 'Replace app credentials' : 'Enter app credentials'}</button> : <>
        <p className="fine-print">These are Shopify API credentials, not your Mulch email or password. Do not reuse checkout, sandbox or another store’s credentials. Browser login autofill is not used.</p>
        {duplicateCredentials && <Notice error>{SHOPIFY_DUPLICATE_CREDENTIALS_MESSAGE}</Notice>}
        <div className="form-grid" data-1p-ignore="true" data-lpignore="true" data-bwignore="true">
          <Field label={app.saved ? 'Replacement Client ID' : 'Client ID'} hint="Use the Client ID from this store’s same dedicated app."><input name="mulch-shopify-app-public-id" autoComplete="off" autoCapitalize="none" spellCheck={false} data-1p-ignore="true" data-lpignore="true" data-bwignore="true" disabled={busy || !app.ready || !status?.configured || redacted} required={!reusableCredentials || !!clientSecret.trim()} value={clientId} onChange={event => onClientId?.(event.target.value)} /></Field>
          <Field label={app.saved ? 'Replacement Client Secret' : 'Client Secret'} hint="Sent only in the CSRF-protected request. Cleared on submission or store change; never stored in the browser."><input name="mulch-shopify-app-private-key" type="password" autoComplete="new-password" spellCheck={false} data-1p-ignore="true" data-lpignore="true" data-bwignore="true" aria-invalid={duplicateCredentials || undefined} disabled={busy || !app.ready || !status?.configured || redacted} required={!reusableCredentials || !!clientId.trim()} value={clientSecret} onChange={event => onClientSecret?.(event.target.value)} /></Field>
        </div>
        {credentialsOpen && <button type="button" className="button small" disabled={busy} onClick={onCloseCredentials}>Cancel credential entry</button>}
      </>}
    </>}
    <div className="row wrap"><button type="submit" className="button primary" disabled={!canConnectShopify(status, shopDomain, { clientId, clientSecret }, busy)}>{operation === 'connecting' ? 'Opening Shopify authorization…' : revoked || status?.connected ? 'Reconnect Shopify' : 'Connect Shopify'}</button>
      {!wizardOpen && <button type="button" className="button" data-shopify-sync="true" disabled={!canSyncShopify(status, busy)} onClick={onSync}>{operation === 'syncing' ? 'Syncing Shopify…' : 'Sync now'}</button>}
    </div>
  </form>;
  if (walkthroughOnly) {
    // Wait for real app metadata before restoring its strict store-scoped progress.
    // Never mount the settings connection form or snapshot tables behind the popup.
    if (!status) return <Panel title="Shopify setup instructions">
      <p className="muted">{shopDomain}</p>
      {error ? <Notice error>{error} Setup status could not be loaded; your setup banner remains until the server confirms completion.</Notice> : <Loading text="Loading Shopify server evidence…" />}
      <div className="row wrap"><button type="button" className="button" disabled={busy} onClick={onRefresh}>Retry setup status</button><button type="button" className="button" onClick={onWalkthroughClose}>Close instructions</button></div>
    </Panel>;
    const setupError = error || (redacted ? 'This Shopify connection was redacted. Authorization and sync are disabled for this binding.'
      : app && !app.ready ? 'Merchant-created Shopify apps are unavailable. Contact Mulch support before connecting; credentials cannot be submitted.'
      : !status.configured ? 'Shopify authorization is not configured on the server. Connection and sync are unavailable.'
      : revoked ? 'Shopify access has expired, been revoked or the app was uninstalled. Reconnect before requesting another sync.' : '');
    return <ShopifySetupWalkthrough key={storeId || shopDomain} app={app} status={busy || setupError ? null : status} shopDomain={shopDomain} storeId={storeId}
      hiddenEntry onClosed={onWalkthroughClose} onOpenChange={setWizardOpen} autoOpen={false}
      connectionContent={connectionContent} paymentsContent={paymentsContent} reviewContent={reviewContent} embedContent={embedContent} storefrontContent={storefrontContent}
      onRefresh={onRefresh} onSync={onSync} busy={busy} error={setupError} message={busy ? 'Loading Shopify server evidence…' : message} />;
  }
  return <div className="stack">
    <Panel title="Shopify Store Sync" action={<button className="button small" disabled={busy} onClick={onRefresh}>Refresh status</button>}>
      <p><strong>{shopDomain}</strong></p>
      <p className="muted">Authorize ownership and explicitly import read-only products and orders within the granted date range. Authorization does not activate payments or native Shopify checkout.</p>
      <p className="fine-print">Before importing orders, this same Shopify app also needs approved Customer data access. Open {SHOPIFY_PROTECTED_DATA_PATH}. {shopifyProtectedDataSelection(paidOrders)} {SHOPIFY_PROTECTED_DATA_APPROVAL} Keep the existing app and credentials; approval is not confirmed by this screen.</p>
      {status && !status.connected && !revoked && !redacted && <div className="stack">
        <h3>Welcome — let’s set up your store</h3>
        <p>Configure your app, connect Shopify and add the checkout script in the first stage. Continue with imports, payments and store review inside the same walkthrough.</p>
        <div className="row wrap"><a className="button primary" href="#shopify-app-setup" aria-haspopup="dialog" onClick={event => { event.preventDefault(); openShopifyWalkthrough(); }}>Begin setup</a></div>
      </div>}
      {error && <Notice error>{error}</Notice>}{message && <Notice>{message}</Notice>}
      {status ? <>
        <div className="readiness-list">
          <div className="data-row"><span>Connection status</span><Badge tone={status.connected && !revoked ? 'good' : 'warn'}>{status.status} · {status.connected && !revoked ? 'Connected' : 'Not connected'}</Badge></div>
          <div className="data-row"><span>Authorization adapter</span><Badge tone={status.configured ? 'blue' : 'warn'}>{status.configured ? 'Configured' : 'Unconfigured'}</Badge></div>
          {status.shopId && <div className="data-row"><span>Provider shop ID</span><span>{status.shopId}</span></div>}
          <div className="data-row"><span>{status.connected ? 'Granted permissions' : 'Requested permissions'}</span><span>{status.scopes.length ? status.scopes.join(', ') : 'None reported'}</span></div>
          <div className="data-row"><span>Shopify API version</span><span>{status.apiVersion || 'Not reported'}</span></div>
          <div className="data-row"><span>Order data access</span><span>{shopifyOrderAccessDescription(status)}</span></div>
          {validGrantedConnection && !status.scopes.includes('read_all_orders') && <p className="fine-print">Optional historical access is not granted. An existing working connection remains valid for the last 60 days. To extend access, release this same app with read_all_orders and reconnect using its saved credentials.</p>}
        </div>
        {app && !app.ready ? <Notice error>Merchant-created Shopify apps are unavailable: the server has not confirmed required credential infrastructure and database migration readiness. Contact Mulch support before connecting. Credentials cannot be submitted.</Notice>
          : !status.configured && <Notice>Shopify authorization is not configured on the server. Connection and sync are unavailable; no ownership has been verified.</Notice>}
        {revoked && <Notice error>Shopify access has expired, been revoked or the app was uninstalled. Reconnect before requesting another sync.</Notice>}
        {redacted && <Notice error>This Shopify connection was redacted. Authorization and sync are disabled for this binding.</Notice>}
        {incompatibleApp && <Notice error>{paidOrders ? 'The saved app needs the reviewed base paid-order permissions. Update this same dedicated app with the displayed requested scopes, then reconnect using its saved credentials. Missing optional read_all_orders alone does not invalidate a working connection.' : 'This app does not match the required read-only permissions. Update this same dedicated app with the displayed requested scopes and reconnect using its saved credentials. Do not remove permissions from an existing checkout or sandbox app, or recreate a working app merely to request historical access.'}</Notice>}
        {paidOrders && !status.scopes.includes('write_orders') && <Notice>Paid-order recording is awaiting Shopify consent. Release the same dedicated app version with write_orders, then reconnect to approve the additional permission. Customer payments remain separately controlled.</Notice>}
        {status.status === 'authorization_pending' && <Notice>Authorization is pending. Only a fresh server status after the authenticated callback can confirm connection.</Notice>}
      </> : !error && <Loading text="Loading Shopify server evidence…" />}
      {status && !redacted && <ShopifySetupWalkthrough key={storeId || shopDomain} app={app} status={error || busy ? null : status} shopDomain={shopDomain} storeId={storeId}
        connectionContent={connectionContent} paymentsContent={paymentsContent} reviewContent={reviewContent} embedContent={embedContent} storefrontContent={storefrontContent}
        onOpenChange={setWizardOpen} onRefresh={onRefresh} onSync={onSync} busy={busy} error={error} message={message}
        autoOpen={!status.connected && Boolean(app?.ready && !app.saved)} />}
      {!wizardOpen && connectionContent}
    </Panel>
    {status && <Panel title="Read-only sync evidence">
      <div className="metrics compact">
        <Metric label="Product snapshots" value={status.sync.products} note="Current server snapshot count" />
        <Metric label="Order snapshots" value={status.sync.orders} note="Shopify imports, not Mulch paid orders" />
        <Metric label="Sync state" value={restoredAuthorization ? 'Awaiting sync' : status.sync.state} note={restoredAuthorization ? 'Connection restored; import not yet verified' : 'Server-reported outcome'} />
        <Metric label="Last synced at" value={status.sync.lastSyncedAt ?? 'Never synced'} />
      </div>
      {restoredAuthorization && <Notice>Read-only authorization is valid. Select Sync now to verify the bounded product and order import.</Notice>}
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
      <p className="muted">Provider-reported order totals and statuses are also available on Analytics → Orders, separately from Mulch-verified payments. Shopify fulfillment status is not verified fulfillment. No customer names, emails, phones or addresses are imported or shown in these read-only snapshots; full paid-order writeback separately requires approved customer fields.</p>
      {view?.ordersError ? <Notice error>Order snapshots unavailable: {view.ordersError}</Notice>
        : view?.orders ? <>
          {view.orders.truncated && <Notice>Order snapshot coverage is partial within the granted date range. Imports are bounded to at most 1,000 orders, not guaranteed complete history.</Notice>}
          {view.orders.message && <Notice>{view.orders.message}</Notice>}
          {view.orders.items.length > SHOPIFY_DISPLAY_LIMIT && <Notice>Showing the first {SHOPIFY_DISPLAY_LIMIT} saved order snapshots here. Analytics → Orders provides pagination through every imported row.</Notice>}
          {view.orders.items.length ? <ShopifyOrdersTable items={view.orders.items} /> : <Empty title="No Shopify order snapshots">No saved orders were returned for the granted date range. This is not payment evidence or a claim that the store has no orders. No synthetic orders are included.</Empty>}
        </> : <Empty title="Order snapshots not loaded">Connect Shopify to read this store’s saved order snapshots. Existing verified fee-ledger records remain separate.</Empty>}
    </Panel>
  </div>;
}

export function ShopifyIntegration({ store, csrf, api, paymentsContent, reviewContent, embedContent, storefrontContent, walkthroughOnly = false, onWalkthroughClose }: { store: Store; csrf: string; api: Requester; paymentsContent?: ReactNode; reviewContent?: ReactNode; embedContent?: ReactNode; storefrontContent?: ReactNode; walkthroughOnly?: boolean; onWalkthroughClose?: () => void }) {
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
    setScreen(previous => ({ scope: captured, view: previous.scope === captured ? previous.view : null, operation: sync ? 'syncing' : 'loading', error: '', message: '' }));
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

  return <ShopifyPanel shopDomain={store.shopDomain} storeId={store.id} view={view} operation={operation} error={error} message={message}
    credentialsOpen={draft?.scope === scope.current} onOpenCredentials={openCredentials} onCloseCredentials={() => setDraft(null)}
    clientId={fields.clientId} clientSecret={fields.clientSecret} onClientId={value => editCredential('clientId', value)} onClientSecret={value => editCredential('clientSecret', value)}
    paymentsContent={paymentsContent} reviewContent={reviewContent} embedContent={embedContent} storefrontContent={storefrontContent}
    walkthroughOnly={walkthroughOnly} onWalkthroughClose={onWalkthroughClose}
    onConnect={() => void connect()} onRefresh={() => void refresh()} onSync={() => void refresh(true, view?.status ?? null)} />;
}
