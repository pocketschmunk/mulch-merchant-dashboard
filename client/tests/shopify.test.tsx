import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Requester } from '../src/lib/api';
import { storePath } from '../src/lib/api';
import { canSyncShopify, loadShopifyView, safeShopifyOAuthUrl, SHOPIFY_DISPLAY_LIMIT, shopifyAmount, startShopifyAuthorization, syncShopifyView } from '../src/lib/shopify';
import type { ShopifyView } from '../src/lib/shopify';
import { ShopifyIntegration, ShopifyOrdersTable, ShopifyPanel, ShopifyProductsTable } from '../src/pages/Shopify';
import { routes } from '../src/lib/routes';
import type { ShopifyOrder, ShopifyProduct, ShopifyStatus, Store } from '../src/types';

// All records and authorization state in this file are synthetic, test-only fixtures.
const origin = 'https://dashboard.example.test';
const store: Store = { id: 'internal-shopify-store', shopDomain: 'internal-sync.myshopify.com', name: 'Internal test store',
  country: 'US', plan: 'standard', planStatus: 'active', readiness: { shopify: 'unconnected', payments: 'unconnected', storeReview: 'pending', consent: false },
  lifetimeGrossMinor: '0', earnedBasisPoints: 280 };
const status: ShopifyStatus = { configured: true, connected: true, status: 'connected', shopDomain: store.shopDomain,
  shopId: 'gid://shopify/Shop/1', apiVersion: '2026-10', scopes: ['read_products', 'read_orders'], orderWindowDays: 60,
  sync: { state: 'completed', lastSyncedAt: '2026-11-28T20:00:00.000Z', products: 1, orders: 1 } };
const product: ShopifyProduct = { id: 'gid://shopify/Product/1', title: 'Test-only product', handle: 'test-product', status: 'ACTIVE', updatedAt: '2026-11-28T19:00:00.000Z' };
const order: ShopifyOrder = { id: 'gid://shopify/Order/1', name: '#INTERNAL-1001', createdAt: '2026-11-28T18:00:00.000Z', updatedAt: '2026-11-28T19:00:00.000Z',
  currencyCode: 'EUR', displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED',
  currentTotalPrice: { amount: '123.45', currencyCode: 'EUR' }, currentSubtotalPrice: { amount: '100.00', currencyCode: 'EUR' }, currentTotalTax: { amount: '23.45', currencyCode: 'EUR' },
  source: 'shopify-read-only', mulchPaymentVerified: false, shopifyFulfillmentVerified: false };
function authorizationUrl(fields: Record<string, string> = {}): string {
  return `https://${store.shopDomain}/admin/oauth/authorize?${new URLSearchParams({
    client_id: 'internal-client', state: 'internal-single-use-state', redirect_uri: `${origin}/api/shopify/callback`, scope: 'read_products,read_orders', ...fields,
  })}`;
}
function view(overrides: Partial<ShopifyStatus> = {}): ShopifyView {
  return { status: { ...status, ...overrides }, products: { items: [product] }, orders: { items: [order] }, productsError: '', ordersError: '' };
}
const markup = (data: ShopifyView | null, props: Partial<React.ComponentProps<typeof ShopifyPanel>> = {}) =>
  renderToStaticMarkup(<ShopifyPanel shopDomain={store.shopDomain} view={data} {...props} />);

function fixtureApi(responses: Record<string, unknown>, calls: { path: string; options: unknown }[] = []): Requester {
  return async <T,>(path: string, options?: unknown): Promise<T> => {
    calls.push({ path, options });
    assert.ok(path.startsWith(`/api/stores/${store.id}/`), 'Only selected-store application API paths may be used');
    assert.ok(Object.hasOwn(responses, path), `Unexpected fixture request: ${path}`);
    const response = responses[path];
    if (response instanceof Error) throw response;
    return response as T;
  };
}

test('strict OAuth validation preserves the exact Shopify URL and takes a reusable explicit callback origin', () => {
  const url = authorizationUrl();
  assert.equal(safeShopifyOAuthUrl(url, store.shopDomain, origin), url);
  const alternateOrigin = 'https://another-dashboard.example.test';
  const alternate = authorizationUrl({ redirect_uri: `${alternateOrigin}/api/shopify/callback` });
  assert.equal(safeShopifyOAuthUrl(alternate, store.shopDomain, alternateOrigin), alternate);
  assert.equal(safeShopifyOAuthUrl(alternate, store.shopDomain, origin), null);
});

test('OAuth refuses unrelated shops, credentials, ports, insecure schemes and native checkout/payment paths', () => {
  const url = authorizationUrl();
  for (const unsafe of [null, undefined, {}, 'javascript:alert(1)', `//${store.shopDomain}/admin/oauth/authorize`,
    url.replace('https:', 'http:'), url.replace(store.shopDomain, 'other.myshopify.com'),
    url.replace(store.shopDomain, `${store.shopDomain}.evil.test`), url.replace(store.shopDomain, `user:pass@${store.shopDomain}`),
    url.replace(store.shopDomain, `${store.shopDomain}:443`), url.replace(store.shopDomain, `${store.shopDomain}:8443`),
    url.replace('/admin/oauth/authorize', '/cart'), url.replace('/admin/oauth/authorize', '/checkout'),
    url.replace('/admin/oauth/authorize', '/payments'), url.replace('/admin/oauth/authorize', '/admin/oauth/authorize/'),
    `${url}#continue`, ` ${url}`, `${url}\n`, url.replace('/admin/', '\\admin/')]) {
    assert.equal(safeShopifyOAuthUrl(unsafe, store.shopDomain, origin), null, String(unsafe));
  }
  for (const domain of ['internal-sync.myshopify.com:443', `${store.shopDomain}/cart`, 'shop.example.test', '']) {
    assert.equal(safeShopifyOAuthUrl(url, domain, origin), null);
  }
});

test('OAuth requires nonempty single client_id/state/redirect_uri and rejects duplicate query ambiguity', () => {
  for (const field of ['client_id', 'state', 'redirect_uri']) {
    const missing = new URL(authorizationUrl()); missing.searchParams.delete(field);
    assert.equal(safeShopifyOAuthUrl(missing.href, store.shopDomain, origin), null);
    assert.equal(safeShopifyOAuthUrl(authorizationUrl({ [field]: '' }), store.shopDomain, origin), null);
    assert.equal(safeShopifyOAuthUrl(authorizationUrl({ [field]: ' ' }), store.shopDomain, origin), null);
    assert.equal(safeShopifyOAuthUrl(`${authorizationUrl()}&${field}=extra`, store.shopDomain, origin), null);
  }
});

test('OAuth callback must be HTTPS, same trusted origin and exactly the callback path; scopes stay read-only', () => {
  for (const redirect_uri of [`http://dashboard.example.test/api/shopify/callback`, 'https://evil.test/api/shopify/callback',
    `${origin}/api/shopify/callback/`, `${origin}/api/shopify/callback?success=true`, `${origin}/api/shopify/callback#success`,
    `${origin}/cart`, `https://user:pass@dashboard.example.test/api/shopify/callback`,
    `${origin}:8443/api/shopify/callback`, `${origin}/api/shopify/call%62ack`]) {
    assert.equal(safeShopifyOAuthUrl(authorizationUrl({ redirect_uri }), store.shopDomain, origin), null);
  }
  for (const scope of ['write_orders', 'read_products,read_all_orders', 'read_orders,write_products', '']) {
    assert.equal(safeShopifyOAuthUrl(authorizationUrl({ scope }), store.shopDomain, origin), null);
  }
  assert.equal(safeShopifyOAuthUrl(authorizationUrl(), store.shopDomain, `${origin}/`), null);
  assert.equal(safeShopifyOAuthUrl(authorizationUrl(), store.shopDomain, ''), null);
});

test('sandbox reconnect accepts only the exact approved app/shop/origin and complete read-plus-write request', () => {
  const sandboxOrigin = 'https://mulch-merchant-dashboard-sandbox.onrender.com';
  const sandboxShop = 'mulch-integration-test.myshopify.com';
  const make = (fields: Record<string, string> = {}) => authorizationUrl({
    client_id: '5698be458c8eb8f8e30fe2b4cb493fdb', redirect_uri: `${sandboxOrigin}/api/shopify/callback`,
    scope: 'read_products,read_orders,write_orders', ...fields,
  }).replace(store.shopDomain, sandboxShop);
  const url = make();
  assert.equal(safeShopifyOAuthUrl(url, sandboxShop, sandboxOrigin, true), url);
  assert.equal(safeShopifyOAuthUrl(make({ scope: 'write_orders,read_orders,read_products' }), sandboxShop, sandboxOrigin, true), make({ scope: 'write_orders,read_orders,read_products' }));
  const cart = make({ scope: 'read_products,read_orders,write_orders,write_draft_orders' });
  assert.equal(safeShopifyOAuthUrl(cart, sandboxShop, sandboxOrigin, true), cart);
  assert.equal(safeShopifyOAuthUrl(cart, sandboxShop, sandboxOrigin, false), null);
  assert.equal(safeShopifyOAuthUrl(make({ scope: 'read_products,read_orders,write_draft_orders' }), sandboxShop, sandboxOrigin, true), null);
  assert.equal(safeShopifyOAuthUrl(url, sandboxShop, sandboxOrigin, false), null);
  assert.equal(safeShopifyOAuthUrl(url, sandboxShop, sandboxOrigin), null, 'Unflagged SSR/default build stays read-only');
  assert.equal(safeShopifyOAuthUrl(make({ client_id: 'foreign-app' }), sandboxShop, sandboxOrigin, true), null);
  for (const scope of ['write_orders', 'read_orders,write_orders', 'read_products,write_orders',
    'read_orders,read_orders,write_orders', 'read_products,read_orders,write_orders,read_all_orders',
    'read_products,read_orders,write_products', 'read_products,read_orders,write_orders,write_orders']) {
    assert.equal(safeShopifyOAuthUrl(make({ scope }), sandboxShop, sandboxOrigin, true), null, scope);
  }
  const production = 'https://mulch-merchant-dashboard.onrender.com';
  assert.equal(safeShopifyOAuthUrl(make({ redirect_uri: `${production}/api/shopify/callback` }), sandboxShop, production, true), null);
  assert.equal(safeShopifyOAuthUrl(url.replace(sandboxShop, store.shopDomain), store.shopDomain, sandboxOrigin, true), null);
  assert.equal(safeShopifyOAuthUrl(`${url}&scope=write_orders`, sandboxShop, sandboxOrigin, true), null);
  assert.equal(safeShopifyOAuthUrl(url.replace('/admin/oauth/authorize?', '/checkout?'), sandboxShop, sandboxOrigin, true), null);
});

test('sandbox authorization adapter passes the precise approved pending URL without fabricating connection or dropping CSRF', async () => {
  const sandboxOrigin = 'https://mulch-merchant-dashboard-sandbox.onrender.com';
  const sandboxStore = { ...store, shopDomain: 'mulch-integration-test.myshopify.com' };
  const url = authorizationUrl({ client_id: '5698be458c8eb8f8e30fe2b4cb493fdb',
    redirect_uri: `${sandboxOrigin}/api/shopify/callback`, scope: 'read_products,read_orders,write_orders',
  }).replace(store.shopDomain, sandboxStore.shopDomain);
  const calls: { path: string; options: unknown }[] = [];
  const path = storePath(store.id, 'connections/shopify');
  assert.equal(await startShopifyAuthorization(fixtureApi({ [path]: { url, state: 'authorization_pending' } }, calls), sandboxStore, 'internal-csrf', sandboxOrigin, true), url);
  assert.deepEqual(calls, [{ path, options: { method: 'POST', csrf: 'internal-csrf', body: { shopDomain: sandboxStore.shopDomain } } }]);
  await assert.rejects(startShopifyAuthorization(fixtureApi({ [path]: { url, state: 'authorization_pending' } }), sandboxStore, 'internal-csrf', sandboxOrigin, false), /No redirect was opened/);
});

test('authorization POST sends only shopDomain with CSRF and pending response is not connection proof', async () => {
  const calls: { path: string; options: unknown }[] = [];
  const url = authorizationUrl();
  const path = storePath(store.id, 'connections/shopify');
  assert.equal(await startShopifyAuthorization(fixtureApi({ [path]: { url, state: 'authorization_pending' } }, calls), store, 'internal-csrf', origin), url);
  assert.deepEqual(calls, [{ path, options: { method: 'POST', csrf: 'internal-csrf', body: { shopDomain: store.shopDomain } } }]);
  for (const response of [{ url, state: 'connected' }, { state: 'authorization_pending' }, { url: `https://${store.shopDomain}/cart`, state: 'authorization_pending' }]) {
    await assert.rejects(startShopifyAuthorization(fixtureApi({ [path]: response }), store, 'internal-csrf', origin), /No redirect was opened/);
  }
});

test('connected screen loads only one bounded read of status and each saved-snapshot API, never auto sync', async () => {
  const calls: { path: string; options: unknown }[] = [];
  const result = await loadShopifyView(fixtureApi({
    [storePath(store.id, 'shopify/status')]: status,
    [storePath(store.id, 'shopify/products')]: { items: [product] },
    [storePath(store.id, 'shopify/orders')]: { items: [order] },
  }, calls), store);
  assert.deepEqual(result, view());
  assert.deepEqual(calls.map(item => item.path), ['shopify/status', 'shopify/products', 'shopify/orders'].map(path => storePath(store.id, path)));
  assert.ok(calls.every(item => item.options === undefined));
});

test('unconfigured, pending and revoked connections do not request private Shopify snapshots', async () => {
  for (const connection of [
    { configured: false, connected: false, status: 'unconfigured' },
    { configured: true, connected: false, status: 'authorization_pending' },
    { configured: true, connected: false, status: 'revoked' },
  ]) {
    const calls: { path: string; options: unknown }[] = [];
    const result = await loadShopifyView(fixtureApi({ [storePath(store.id, 'shopify/status')]: { ...status, ...connection } }, calls), store);
    assert.equal(result.products, null); assert.equal(result.orders, null);
    assert.deepEqual(calls.map(item => item.path), [storePath(store.id, 'shopify/status')]);
  }
});

test('mismatched server shop fails closed before any snapshot reads', async () => {
  const calls: { path: string; options: unknown }[] = [];
  await assert.rejects(loadShopifyView(fixtureApi({ [storePath(store.id, 'shopify/status')]: { ...status, shopDomain: 'foreign.myshopify.com' } }, calls), store), /did not match/);
  assert.equal(calls.length, 1);
});

test('explicit sync posts empty body plus CSRF and reads snapshots using the returned status', async () => {
  const calls: { path: string; options: unknown }[] = [];
  const partial = { ...status, sync: { ...status.sync, state: 'partial', truncated: true, message: 'Finite sync limit reached.' } };
  const result = await syncShopifyView(fixtureApi({
    [storePath(store.id, 'shopify/sync')]: partial,
    [storePath(store.id, 'shopify/products')]: { items: [product] },
    [storePath(store.id, 'shopify/orders')]: { items: [order] },
  }, calls), store, 'internal-csrf', status);
  assert.equal(result.status, partial);
  assert.deepEqual(calls[0], { path: storePath(store.id, 'shopify/sync'), options: { method: 'POST', csrf: 'internal-csrf', body: {} } });
  assert.equal(calls.length, 3);
});

test('sync cannot run without connected evidence or while the server/UI is busy', async () => {
  assert.equal(canSyncShopify(status), true); assert.equal(canSyncShopify(status, true), false);
  const blocked = [null, { ...status, connected: false }, { ...status, configured: false }, { ...status, status: 'revoked' },
    ...['running', 'syncing', 'in_progress', 'pending', 'queued'].map(state => ({ ...status, sync: { ...status.sync, state } }))];
  const api: Requester = async () => { throw new Error('Blocked sync must make no request'); };
  for (const current of blocked) {
    assert.equal(canSyncShopify(current), false);
    await assert.rejects(syncShopifyView(api, store, 'internal-csrf', current), /current connected, idle/);
  }
  assert.match(markup(view(), { operation: 'syncing' }), /disabled=""[^>]*>Syncing Shopify/);
  assert.match(markup(view({ sync: { ...status.sync, state: 'running' } })), /disabled=""[^>]*>Sync now/);
});

test('snapshot endpoint failure is honest and does not fabricate data or hide the other endpoint', async () => {
  const result = await loadShopifyView(fixtureApi({
    [storePath(store.id, 'shopify/status')]: status,
    [storePath(store.id, 'shopify/products')]: new Error('Saved product snapshots are unavailable.'),
    [storePath(store.id, 'shopify/orders')]: { items: [order] },
  }), store);
  assert.equal(result.products, null); assert.match(result.productsError, /unavailable/);
  const html = markup(result); assert.match(html, /Product snapshots unavailable/); assert.match(html, /#INTERNAL-1001/);
});

test('completed sync renders provider identity, scopes, API/window/counts/time and explicitly separate order evidence', () => {
  const html = markup(view());
  for (const text of ['Connected', 'completed', '2026-10', 'read_products, read_orders', 'Last 60 days', '2026-11-28T20:00:00.000Z', 'Product snapshots', 'Order snapshots', 'Test-only product', '#INTERNAL-1001', 'EUR 123.45']) assert.ok(html.includes(text), text);
  assert.match(html, /do not contribute to collected revenue/);
  assert.match(html, /No order writes, payment activation or fulfillment verification/);
  assert.match(html, /Shopify fulfillment status is not verified fulfillment/);
  assert.doesNotMatch(html, /<th>Captured gross|<th>Refunded|<th>Paid at|target="_blank"|Shop Pay|<a[^>]*href=.*(?:cart|checkout)/);
});

test('completed empty sync shows real zeros and empty snapshots, not fake orders/products', () => {
  const empty = { ...view({ sync: { ...status.sync, state: 'completed', products: 0, orders: 0 } }), products: { items: [] }, orders: { items: [] } };
  const html = markup(empty);
  assert.match(html, /No Shopify product snapshots/); assert.match(html, /No Shopify order snapshots/);
  assert.match(html, /No sample products are included/); assert.match(html, /No synthetic orders are included/);
  assert.match(html, /<strong>0<\/strong>/); assert.doesNotMatch(html, /#INTERNAL|Test-only product|<tbody>/);
});

test('partial/truncated and error outcomes never claim complete current evidence', () => {
  const partial = markup(view({ sync: { ...status.sync, state: 'partial', truncated: true, message: 'Provider pagination stopped at the bounded limit.' } }));
  assert.match(partial, /Partial sync/); assert.match(partial, /did not establish a complete snapshot/); assert.match(partial, /bounded limit/);
  const truncated = markup(view({ sync: { ...status.sync, state: 'completed', truncated: true } }));
  assert.match(truncated, /Partial sync/);
  const error = markup(view({ sync: { ...status.sync, state: 'error', message: 'Shopify could not complete this sync.' } }));
  assert.match(error, /Shopify sync failed/); assert.match(error, /not evidence of a successful current refresh/); assert.match(error, /role="alert"/);
});

test('unconfigured/revoked states keep sync disabled and reconnect wording is explicit', () => {
  const unconfigured = { ...view({ configured: false, connected: false, status: 'unconfigured', scopes: [], sync: { state: 'idle', lastSyncedAt: null, products: 0, orders: 0 } }), products: null, orders: null };
  const html = markup(unconfigured);
  assert.match(html, /Shopify authorization is not configured/); assert.match(html, /Never synced/); assert.match(html, /None reported/);
  assert.match(html, /disabled=""[^>]*>Connect Shopify/); assert.match(html, /disabled=""[^>]*>Sync now/);
  const revoked = markup({ ...view({ connected: false, status: 'revoked' }), products: null, orders: null });
  assert.match(revoked, /Reconnect Shopify/); assert.match(revoked, /revoked or the app was uninstalled/); assert.match(revoked, /disabled=""[^>]*>Sync now/);
});

test('unconnected requested scopes are not reported as granted, and redacted bindings cannot reconnect', () => {
  const pending = markup({ ...view({ connected: false, status: 'authorization_pending' }), products: null, orders: null });
  assert.match(pending, /Requested permissions/); assert.doesNotMatch(pending, /Granted permissions/);
  const expired = markup({ ...view({ connected: false, status: 'reauthorization_required' }), products: null, orders: null });
  assert.match(expired, /Reconnect Shopify/); assert.match(expired, /expired/);
  const redacted = markup({ ...view({ connected: false, status: 'redacted' }), products: null, orders: null });
  assert.match(redacted, /disabled=""[^>]*>Connect Shopify/); assert.match(redacted, /was redacted/);
});

test('read-only order display does not expose customer fields even if extra fields arrive', () => {
  const contaminated = { ...order, customer: { displayName: 'PRIVATE_CUSTOMER', email: 'PRIVATE_EMAIL', phone: 'PRIVATE_PHONE' }, shippingAddress: 'PRIVATE_ADDRESS' };
  const html = renderToStaticMarkup(<ShopifyOrdersTable items={[contaminated]} />);
  assert.match(html, /Reported total/); assert.match(html, /Shopify read-only snapshot/);
  assert.match(html, /Shopify financial status/); assert.match(html, /Shopify fulfillment status/);
  assert.doesNotMatch(html, /PRIVATE_|Captured gross|Collected revenue|Verified fee ledger|Shopify fulfillment verified/);
});

test('schema-valid null financial status preserves order money and displays Not reported', () => {
  const html = renderToStaticMarkup(<ShopifyOrdersTable items={[{ ...order, displayFinancialStatus: null }]} />);
  assert.match(html, /Not reported/); assert.match(html, /EUR 123\.45/); assert.match(html, /#INTERNAL-1001/);
});

test('display is capped at 50 rows per snapshot table and reports the UI limit honestly', () => {
  const products = Array.from({ length: SHOPIFY_DISPLAY_LIMIT + 1 }, (_, index) => ({ ...product, id: String(index), title: `INTERNAL-PRODUCT-${index}` }));
  const orders = Array.from({ length: SHOPIFY_DISPLAY_LIMIT + 1 }, (_, index) => ({ ...order, id: String(index), name: `INTERNAL-ORDER-${index}` }));
  assert.doesNotMatch(renderToStaticMarkup(<ShopifyProductsTable items={products} />), /INTERNAL-PRODUCT-50/);
  assert.doesNotMatch(renderToStaticMarkup(<ShopifyOrdersTable items={orders} />), /INTERNAL-ORDER-50/);
  const html = markup({ ...view(), products: { items: products }, orders: { items: orders } });
  assert.match(html, /first 50 saved product snapshots only/); assert.match(html, /first 50 saved order snapshots only/);
});

test('Shopify decimal currency strings are not converted to USD fee-ledger minor units', () => {
  assert.equal(shopifyAmount('123.45', 'EUR'), 'EUR 123.45');
  assert.equal(shopifyAmount('900719925474099312345.67', 'USD'), 'USD 900719925474099312345.67');
  assert.equal(shopifyAmount('-12.34', 'EUR'), 'EUR -12.34');
  assert.equal(shopifyAmount(null, 'USD'), 'Not reported'); assert.equal(shopifyAmount('NaN', 'USD'), 'Not reported');
});

test('SSR never loads provider/API records or infers connected status from OAuth return parameters', () => {
  const api: Requester = async () => { throw new Error('SSR must never request data'); };
  const original = globalThis.window;
  Object.assign(globalThis, { window: { location: { origin, search: '?shop=internal-sync.myshopify.com&connected=true&success=true&state=internal-state' } } });
  try {
    const html = renderToStaticMarkup(<ShopifyIntegration store={store} csrf="internal-csrf" api={api} />);
    assert.match(html, /Loading Shopify server evidence/); assert.match(html, /disabled=""[^>]*>Connect Shopify/);
    assert.doesNotMatch(html, /badge good|#INTERNAL-1001|Test-only product/);
  } finally { Object.assign(globalThis, { window: original }); }
});

test('Shopify route stays shared by active paid Standard/Premium; source redirects same-tab with no return-query grants', async () => {
  assert.equal(routes.find(route => route.path === 'settings/shopify')?.premium, undefined);
  const screen = await readFile(new URL('../src/pages/Shopify.tsx', import.meta.url), 'utf8');
  const helper = await readFile(new URL('../src/lib/shopify.ts', import.meta.url), 'utf8');
  const dashboard = await readFile(new URL('../src/pages/Dashboard.tsx', import.meta.url), 'utf8');
  assert.match(screen, /window\.location\.assign\(url\)/); assert.match(screen, /window\.location\.origin/);
  assert.doesNotMatch(screen, /window\.open|location\.search|URLSearchParams|setInterval|setTimeout|localStorage|\.onrender\.com/);
  assert.doesNotMatch(helper, /\.onrender\.com|VITE_.*(?:SECRET|TOKEN)/);
  assert.match(dashboard, /case 'settings\/shopify': return <ShopifyIntegration/);
  assert.match(dashboard, /case 'analytics\/orders':[\s\S]*endpoint="orders"/);
});

test('late status or explicit sync completion after leaving the screen does not request snapshots', async () => {
  for (const sync of [false, true]) {
    const calls: { path: string; options: unknown }[] = [];
    const path = storePath(store.id, sync ? 'shopify/sync' : 'shopify/status');
    const api = fixtureApi({ [path]: status }, calls);
    const result = sync ? await syncShopifyView(api, store, 'internal-csrf', status, () => false)
      : await loadShopifyView(api, store, undefined, () => false);
    assert.deepEqual(calls.map(item => item.path), [path]);
    assert.equal(result.products, null); assert.equal(result.orders, null);
  }
});
