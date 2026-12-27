import * as React from 'react';
import { act } from 'react';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { JSDOM } from 'jsdom';
import type { Access, Bootstrap, ShopifyStatus, Store } from '../src/types';
import type { Requester } from '../src/lib/api';

// Genuine DOM/controllers, synthetic stores and request responses only. No resource
// loader, listener, credentials, provider requests or external network are allowed.
const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>', { url: 'https://home-fixture.example/dashboard?fixture=1', pretendToBeVisual: true });
const win = dom.window;
for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLFormElement', 'HTMLDialogElement', 'Event', 'MouseEvent', 'PopStateEvent', 'MutationObserver', 'sessionStorage', 'localStorage']) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === 'window' ? win : key === 'document' ? win.document : (win as any)[key] });
}
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: win.navigator });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0), fetch: () => { assert.fail('Network is forbidden in Home setup fixtures'); } });
win.scrollTo = () => {};
win.HTMLElement.prototype.scrollIntoView = () => {};
const style = win.document.createElement('style');
style.textContent = await readFile(new URL('../src/styles.css', import.meta.url), 'utf8');
win.document.head.append(style);
const { createRoot } = await import('react-dom/client');
const { DashboardPage } = await import('../src/pages/Dashboard');
const { HomeSetupBanner, homeSetupComplete } = await import('../src/components/HomeSetupBanner');
const { routes } = await import('../src/lib/routes');
const { walkthroughStorageKey } = await import('../src/lib/shopify-walkthrough');
const storeA: Store = { id: 'f6fffe8a-c003-43da-a14b-970bcae57664', name: 'Synthetic A', shopDomain: 'home-a.myshopify.com', country: 'US', plan: 'standard', planStatus: 'active', readiness: { shopify: 'unconnected', payments: 'unconnected', consent: false, storeReview: 'pending' }, lifetimeGrossMinor: '0', earnedBasisPoints: 280 };
const storeB: Store = { ...storeA, id: 'de7df9c4-bcdd-4cf0-bdcf-ef8e04a42324', name: 'Synthetic B', shopDomain: 'home-b.myshopify.com' };
const access: Access = { hasAccess: true, entitlements: [storeA, storeB].map(store => ({ id: `fixture-${store.id}`, plan: store.plan, status: 'active', storeId: store.id })), plans: [], verification: { configured: true, message: 'Fixture-only access' } };
const complete = (store: Store): Store => ({ ...store, readiness: { shopify: 'verified', consent: true, storeReview: 'approved', payments: 'unconnected' } });
function bootstrap(store = storeA): Bootstrap {
  return { store, user: { id: 'fixture-owner', name: 'Synthetic owner', email: 'fixture@example.test' }, resources: {}, analytics: { revenueMinor: '0', orders: 0, averageOrderMinor: '0', sessions: 0, carts: 0, checkouts: 0, paid: 0, storeConversion: null, checkoutConversion: null, series: [] }, fees: { lifetimeGrossMinor: '0', earnedBasisPoints: 280, expectedFeeMinor: '0', collectedFeeMinor: '0', refundedMinor: '0', unresolvedAttemptId: null, reviewRequired: false }, capabilities: {} };
}
function status(store = storeA): ShopifyStatus {
  return { configured: true, connected: false, status: 'unconnected', shopDomain: store.shopDomain, apiVersion: '2026-10', scopes: [], orderWindowDays: 60, merchantApp: { enabled: true, ready: true, saved: false, applicationUrl: 'https://home-fixture.example', callbackUrl: 'https://home-fixture.example/api/shopify/callback', scopes: ['read_products', 'read_orders'] }, sync: { state: 'never', products: 0, orders: 0, lastSyncedAt: null } };
}
function fixtureApi(override?: (path: string) => Promise<unknown> | undefined) {
  const calls: { path: string; method: string }[] = [];
  const api: Requester = async <T,>(path: string, options?: Parameters<Requester>[1]) => {
    const method = options?.method ?? 'GET'; calls.push({ path, method });
    assert.equal(method, 'GET', `No mutations or provider actions are allowed: ${path}`);
    const custom = override?.(path); if (custom !== undefined) return await custom as T;
    const match = /^\/api\/stores\/([^/]+)\/(.+)$/.exec(path); assert.ok(match, `Unexpected fixture request ${path}`);
    const store = [storeA, storeB].find(item => item.id === decodeURIComponent(match[1])); assert.ok(store, 'Fixture store binding only');
    switch (match[2]) {
      case 'shopify/status': return status(store) as T;
      case 'shopify/products': case 'shopify/orders': case 'resources/shipping': case 'orders': return { items: [] } as T;
      case 'shopify/sales': return { ...status(store), storeId: store.id, source: 'shopify-read-only', coverage: { windowDays: 60, maxOrders: 1000, fullHistory: false, partial: false }, items: [], summary: { importedOrders: 0, liveOrders: 0, testOrders: 0, unclassifiedOrders: 0, cancelledOrders: 0, currencies: [] } } as T;
      case 'merchant-onboarding': return { environment: 'production', configured: false, ready: false, accountCreated: false, state: 'unconfigured', verificationApproved: false, checkedAt: null, requiredActions: [], readyForPayments: false, message: 'Synthetic disabled payment placeholder' } as T;
      case 'shopper-checkout': return { sourceImplemented: true, schemaReady: true, canApprove: true, review: null, reviewCurrent: false, paymentsEnabled: false, storefrontUrl: `https://home-fixture.example/checkout/store/${store.id}`, message: 'Synthetic review only' } as T;
      default: assert.fail(`Unexpected fixture endpoint ${path}`);
    }
  };
  return { api, calls };
}
function deferred<T>() { let resolve!: (value: T) => void, reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }
async function settle() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); }); }
async function mounted(node: React.ReactNode) {
  win.history.replaceState(null, '', '/dashboard?fixture=1'); win.sessionStorage.clear(); win.localStorage.clear();
  const root = createRoot(win.document.getElementById('root')!);
  await act(async () => root.render(node)); await settle();
  return { render: async (next: React.ReactNode) => { await act(async () => root.render(next)); await settle(); }, close: async () => { await act(async () => root.unmount()); } };
}
function dashboard(api: Requester, store = storeA, path = '', onChanged = async () => {}, csrf = 'fixture-csrf') {
  const route = routes.find(item => item.path === path); assert.ok(route);
  return <DashboardPage route={route} bootstrap={bootstrap(store)} access={access} stores={[storeA, storeB]} csrf={csrf} api={api} onChanged={onChanged} onCreated={async () => {}} onStore={() => {}} refreshAccess={async () => {}} />;
}
const banner = () => win.document.querySelector<HTMLElement>('.home-setup-banner');
const dialog = () => win.document.querySelector<HTMLDialogElement>('dialog.shopify-walkthrough');
async function click(text: string, within: ParentNode = win.document) {
  const button = Array.from(within.querySelectorAll<HTMLButtonElement>('button')).find(node => node.textContent === text); assert.ok(button, text);
  await act(async () => button.click()); await settle();
}

test('blue setup banner is the first Home item, never Analytics or other tabs, and is lazy', async () => {
  const { api, calls } = fixtureApi(); const root = await mounted(dashboard(api));
  try {
    const node = banner(); assert.ok(node);
    assert.equal(win.document.getElementById('root')!.firstElementChild!.firstElementChild, node);
    assert.ok(node.classList.contains('home-setup-banner-blue'));
    assert.equal(win.getComputedStyle(node).backgroundColor, 'rgb(40, 84, 255)');
    assert.match(node.textContent!, /Setup is separate from launch/);
    assert.match(node.textContent!, /connect Shopify and Whop/);
    assert.match(node.textContent!, /Live customer payments and payment tests are separate launch checks/);
    assert.equal(node.querySelectorAll('button').length, 1); // No dismiss/mark-complete control.
    assert.equal(dialog(), null); assert.equal(win.document.querySelector('#shopify-connection'), null);
    assert.equal(calls.filter(call => /shopify\/status|merchant-onboarding|resources\/shipping|shopper-checkout/.test(call.path)).length, 0);
    for (const path of ['analytics/overview', 'analytics/orders', 'help']) {
      await root.render(dashboard(api, storeA, path)); assert.equal(banner(), null, path);
    }
    await root.render(dashboard(api)); assert.ok(banner());
  } finally { await root.close(); }
});

test('Home opens the actual reused five-page dialog on the same route with real connection, screenshot, payments, shipping and review controls', async () => {
  const { api, calls } = fixtureApi(); let refreshes = 0;
  const root = await mounted(dashboard(api, storeA, '', async () => { refreshes++; }));
  try {
    await click('Open setup instructions'); const popup = dialog(); assert.ok(popup);
    assert.equal(popup.open, true); assert.equal(popup.closest('[hidden], [inert]'), null);
    assert.equal(win.location.pathname, '/dashboard'); assert.equal(win.location.search, '?fixture=1'); assert.equal(win.location.hash, '#shopify-app-setup');
    assert.match(popup.textContent!, /Page 1 of 5/);
    assert.equal(win.document.querySelector('.walkthrough-entry'), null, 'Hidden entry must not hide the modal');
    assert.equal(win.document.querySelectorAll('#shopify-connection').length, 1);
    assert.ok(popup.querySelector('#shopify-connection input[name="mulch-shopify-app-private-key"]'));
    assert.deepEqual(Array.from(popup.querySelectorAll('[data-wizard-section]')).map(node => node.getAttribute('data-wizard-section')), ['app-configuration', 'shopify-connection', 'storefront-connector']);
    assert.equal(popup.querySelector('img')?.getAttribute('src'), '/onboarding/shopify/checkout-script-placement.webp');
    assert.equal(win.document.querySelectorAll('.resource-manager').length, 0);
    assert.equal(win.document.querySelector('button[aria-label="Reload review"]'), null);
    await click('Next', popup); assert.equal(dialog(), popup); assert.match(popup.textContent!, /Page 2 of 5/);
    assert.equal(win.document.querySelectorAll('#shopify-connection').length, 0);
    await click('Next', popup); assert.match(popup.textContent!, /Page 3 of 5/);
    assert.match(popup.textContent!, /Record fee-policy consent|Connect merchant payments/);
    assert.ok(popup.querySelector('select'));
    assert.match(popup.textContent!, /mobile phone rather than the desktop browser/);
    const paymentButton = Array.from(popup.querySelectorAll<HTMLButtonElement>('button')).find(node => node.textContent === 'Connect payments');
    assert.equal(paymentButton?.disabled, true);
    await click('Next', popup); assert.match(popup.textContent!, /Page 4 of 5/);
    assert.equal(popup.querySelectorAll('.resource-manager').length, 1);
    assert.match(popup.textContent!, /Shipping drafts|shipping.*drafts/i);
    assert.match(popup.textContent!, /Owner checkout review|Approve exact review/);
    assert.ok(popup.querySelector('button') && popup.textContent!.includes('Reload review'));
    assert.equal(win.document.querySelectorAll('.storefront-connector').length, 0);
    await click('Next', popup); assert.match(popup.textContent!, /Page 5 of 5/);
    assert.equal(win.location.pathname, '/dashboard'); assert.ok(banner());
    win.localStorage.setItem('mulch-setup-complete', 'true');
    await click('Close walkthrough', popup);
    assert.equal(dialog(), null); assert.ok(banner()); assert.equal(refreshes, 1);
    assert.equal(win.location.hash, ''); assert.equal(win.location.search, '?fixture=1');
    assert.deepEqual(JSON.parse(win.sessionStorage.getItem(walkthroughStorageKey(storeA.id, storeA.shopDomain))!), { version: 1, stepId: 'publish-after-approval', open: false });
    assert.equal(win.document.querySelector('#shopify-connection'), null);
    await click('Open setup instructions'); assert.match(dialog()!.textContent!, /Page 5 of 5/);
    assert.ok(calls.every(call => call.method === 'GET'));
  } finally { await root.close(); }
});

test('only all three authoritative bootstrap fields hide the banner; payments are not a completion requirement', async () => {
  const { api } = fixtureApi(); const root = await mounted(dashboard(api));
  try {
    for (const readiness of [
      { ...complete(storeA).readiness, shopify: 'configured' as const },
      { ...complete(storeA).readiness, consent: false },
      { ...complete(storeA).readiness, storeReview: 'pending' as const },
      { ...complete(storeA).readiness, consent: 'true' as unknown as boolean },
    ]) {
      const incomplete = { ...storeA, readiness }; assert.equal(homeSetupComplete(incomplete), false);
      await root.render(dashboard(api, incomplete)); assert.ok(banner());
    }
    await root.render(dashboard(api, complete(storeA))); assert.equal(banner(), null);
    assert.equal(homeSetupComplete(complete(storeA)), true);
    await root.render(dashboard(api, { ...complete(storeA), readiness: { ...complete(storeA).readiness, payments: 'pending' } })); assert.equal(banner(), null);
    await root.render(dashboard(api)); assert.ok(banner(), 'A subsequent incomplete authoritative bootstrap must show setup again');
  } finally { await root.close(); }
});

test('closing refreshes authoritative bootstrap and hides only after its completed response', async () => {
  const { api } = fixtureApi(); const pending = deferred<void>(); let refreshes = 0;
  const root = await mounted(dashboard(api, storeA, '', async () => { refreshes++; await pending.promise; }));
  try {
    await click('Open setup instructions'); await click('Close', dialog()!);
    assert.equal(refreshes, 1); assert.ok(banner()); assert.match(banner()!.textContent!, /Refreshing server-verified setup status/);
    await act(async () => pending.resolve()); await settle(); assert.ok(banner(), 'Successful refresh alone is not completion');
    await root.render(dashboard(api, complete(storeA))); assert.equal(banner(), null);
  } finally { await root.close(); }
});

test('store switching resets the lazy popup and isolates each store’s saved reading position', async () => {
  const { api } = fixtureApi(); let refreshes = 0;
  const changed = async () => { refreshes++; };
  const root = await mounted(dashboard(api, storeA, '', changed));
  try {
    await click('Open setup instructions'); await click('Next', dialog()!); assert.match(dialog()!.textContent!, /Page 2 of 5/);
    await root.render(dashboard(api, complete(storeB), '', changed)); assert.equal(dialog(), null); assert.equal(banner(), null); assert.equal(refreshes, 0);
    await root.render(dashboard(api, storeB, '', changed)); assert.ok(banner()); assert.equal(dialog(), null);
    await click('Open setup instructions'); assert.match(dialog()!.textContent!, /Page 1 of 5/); assert.match(dialog()!.textContent!, /home-b\.myshopify\.com/); assert.doesNotMatch(dialog()!.textContent!, /home-a\.myshopify\.com/);
    await click('Close', dialog()!); assert.equal(refreshes, 1);
    await root.render(dashboard(api, storeA, '', changed)); await click('Open setup instructions'); assert.match(dialog()!.textContent!, /Page 2 of 5/);
    await root.render(dashboard(api, storeA, '', changed, 'fixture-new-session')); assert.equal(dialog(), null); assert.ok(banner());
  } finally { await root.close(); }
});

test('late Shopify status from an old store cannot open its popup or complete the selected store', async () => {
  const pending = deferred<ShopifyStatus>();
  const { api, calls } = fixtureApi(path => path.includes(storeA.id) && path.endsWith('shopify/status') ? pending.promise : undefined);
  const root = await mounted(dashboard(api));
  try {
    await click('Open setup instructions'); assert.match(win.document.body.textContent!, /Loading Shopify server evidence/); assert.equal(dialog(), null);
    await root.render(dashboard(api, complete(storeB))); assert.equal(banner(), null);
    await act(async () => pending.resolve({ ...status(), connected: true, status: 'connected' })); await settle();
    assert.equal(dialog(), null); assert.equal(banner(), null);
    assert.equal(calls.filter(call => call.path.includes(storeA.id) && /shopify\/(products|orders)$/.test(call.path)).length, 0);
    await root.render(dashboard(api, storeB)); assert.ok(banner()); assert.equal(dialog(), null);
    await click('Open setup instructions'); assert.match(dialog()!.textContent!, /home-b\.myshopify\.com/);
  } finally { await root.close(); }
});

test('loading and identity errors stay understandable, retry uses the real controller, and failed close refresh never hides setup', async () => {
  const pending = deferred<ShopifyStatus>(); let requests = 0, refreshes = 0;
  const { api } = fixtureApi(path => path.endsWith('shopify/status') && requests++ === 0 ? pending.promise : undefined);
  const changed = async () => { refreshes++; if (refreshes === 1) throw new Error('Synthetic bootstrap failure'); };
  const root = await mounted(dashboard(api, storeA, '', changed));
  try {
    await click('Open setup instructions'); assert.match(win.document.body.textContent!, /Loading Shopify server evidence/); assert.ok(banner());
    await act(async () => pending.resolve(status(storeB))); await settle();
    assert.match(win.document.body.textContent!, /did not match the selected store/);
    assert.ok(banner()); assert.equal(dialog(), null);
    await click('Retry setup status'); assert.ok(dialog()); assert.match(dialog()!.textContent!, /Page 1 of 5/);
    await click('Close', dialog()!); assert.ok(banner()); assert.equal(dialog(), null);
    assert.match(win.document.body.textContent!, /Could not refresh setup status.*Synthetic bootstrap failure/);
    await click('Retry setup verification'); assert.equal(refreshes, 2); assert.ok(banner());
    assert.doesNotMatch(win.document.body.textContent!, /Synthetic bootstrap failure/);
  } finally { await root.close(); }
});

test('old close-refresh errors are discarded after a store switch, even if the original store is selected again', async () => {
  const pending = deferred<void>(); const { api } = fixtureApi();
  const root = await mounted(dashboard(api, storeA, '', async () => pending.promise));
  try {
    await click('Open setup instructions'); await click('Close', dialog()!); assert.ok(banner());
    await root.render(dashboard(api, storeB)); await root.render(dashboard(api));
    await act(async () => pending.reject(new Error('OLD STORE REFRESH ERROR'))); await settle();
    assert.ok(banner()); assert.equal(dialog(), null); assert.doesNotMatch(win.document.body.textContent!, /OLD STORE REFRESH ERROR/);
  } finally { await root.close(); }
});

test('Back/hash close leaves Home intact, refreshes evidence, and never completes setup', async () => {
  const { api } = fixtureApi(); let refreshes = 0;
  const root = await mounted(dashboard(api, storeA, '', async () => { refreshes++; }));
  try {
    await click('Open setup instructions'); assert.ok(dialog());
    await act(async () => { win.history.replaceState(null, '', '/dashboard?fixture=1'); win.dispatchEvent(new win.PopStateEvent('popstate')); }); await settle();
    assert.equal(dialog(), null); assert.equal(win.location.pathname, '/dashboard'); assert.ok(banner()); assert.equal(refreshes, 1);
  } finally { await root.close(); }
});

// The actual component is imported too: this guards against a dashboard-only fake banner.
test('the standalone authoritative banner has no controls mounted until requested', async () => {
  const { api, calls } = fixtureApi(); const root = await mounted(<HomeSetupBanner store={storeA} csrf="fixture-csrf" api={api} onChanged={async () => {}} paymentsContent={<div>Fixture payments slot</div>} reviewContent={<div>Fixture review slot</div>} />);
  try { assert.ok(banner()); assert.equal(dialog(), null); assert.equal(calls.length, 0); assert.doesNotMatch(win.document.body.textContent!, /Fixture payments slot|Fixture review slot/); }
  finally { await root.close(); }
});
after(() => dom.window.close());
