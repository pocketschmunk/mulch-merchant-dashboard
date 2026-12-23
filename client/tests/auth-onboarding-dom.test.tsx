import * as React from 'react';
import { act } from 'react';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import type { Access, Session, ShopifyStatus, Store } from '../src/types';
import type { Requester } from '../src/lib/api';

// No listener, native login, email, provider or production data is used. The real
// React controllers run against deterministic in-memory fetch responses.
const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://mulch-fixture.example/login', pretendToBeVisual: true });
const win = dom.window;
for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLFormElement', 'HTMLDialogElement', 'Event', 'MouseEvent', 'PopStateEvent', 'MutationObserver', 'sessionStorage', 'localStorage']) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === 'window' ? win : key === 'document' ? win.document : (win as any)[key] });
}
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: win.navigator });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0) });
win.scrollTo = () => {};
win.HTMLElement.prototype.scrollIntoView = () => {};
const { createRoot } = await import('react-dom/client');
const { App } = await import('../src/App');
const { ShopifyIntegration } = await import('../src/pages/Shopify');
const { canConnectShopify, shopifyAuthorizationCredentials } = await import('../src/lib/shopify');
const { rememberStoreHint, readStoreHint, clearStoreHint, safeCheckoutPlan, checkoutPlanQuery } = await import('../src/lib/onboarding-navigation');
const owner: Session = { authenticated: true, user: { id: 'fixture-owner', email: 'fixture@example.test', name: 'Fixture' }, csrfToken: 'fixture-csrf', authMode: 'email' };
const access: Access = { hasAccess: true, entitlements: [{ id: 'fixture-membership', status: 'active', plan: 'standard', storeId: null }], plans: [], verification: { configured: true, message: 'Synthetic current access' } };
const store: Store = { id: 'f6fffe8a-c003-43da-a14b-970bcae57664', name: 'Fixture', shopDomain: 'fixture.myshopify.com', country: 'US', plan: 'standard', planStatus: 'active', readiness: { shopify: 'unconnected', payments: 'unconnected', storeReview: 'pending', consent: false }, lifetimeGrossMinor: '0', earnedBasisPoints: 280 };
const status: ShopifyStatus = { configured: true, connected: false, status: 'unconnected', shopDomain: store.shopDomain, apiVersion: '2026-10', scopes: [], orderWindowDays: 60, merchantApp: { enabled: true, ready: true, saved: false, applicationUrl: 'https://mulch-fixture.example', callbackUrl: 'https://mulch-fixture.example/api/shopify/callback', scopes: ['read_products', 'read_orders'] }, sync: { state: 'never', products: 0, orders: 0, lastSyncedAt: null } };
const json = (value: unknown, code = 200) => new Response(JSON.stringify(value), { status: code, headers: { 'content-type': 'application/json' } });
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; }
async function settle() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)); }); }
async function mounted(element: React.ReactNode, path = '/login?plan=premium', fetcher?: (path: string, options?: RequestInit) => Promise<Response>) {
  win.history.replaceState(null, '', path); win.sessionStorage.clear(); win.localStorage.clear();
  const root = createRoot(win.document.getElementById('root')!);
  if (fetcher) Object.assign(globalThis, { fetch: fetcher });
  await act(async () => root.render(element)); await settle();
  return async () => { await act(async () => root.unmount()); };
}
function fixtureFetch(extra: (path: string, options?: RequestInit) => Promise<Response>) {
  return async (path: string, options?: RequestInit) => {
    if (path === '/api/public-config') return json({ authConfigured: true, checkoutOrigin: 'https://pay.mulchcheckout.com' });
    if (path === '/api/session') return json({ authenticated: false });
    if (path === '/api/stores') return json({ stores: [] });
    return extra(path, options);
  };
}
async function input(selector: string, value: string) {
  const node = win.document.querySelector<HTMLInputElement>(selector); assert.ok(node, selector);
  await act(async () => { Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, 'value')!.set!.call(node, value); node.dispatchEvent(new win.Event('input', { bubbles: true })); });
}
async function submitLogin() {
  await input('input[type="email"]', 'fixture@example.test'); await input('input[type="password"]', 'fixture-password');
  const form = win.document.querySelector('form'); assert.ok(form);
  await act(async () => { form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true })); }); await settle();
}
async function route(path: string) { await act(async () => { win.history.pushState(null, '', path); win.dispatchEvent(new win.PopStateEvent('popstate')); }); await settle(); }
async function click(text: string, within: ParentNode = win.document) {
  const button = Array.from(within.querySelectorAll<HTMLButtonElement>('button')).find(item => item.textContent === text); assert.ok(button, text);
  await act(async () => button.click()); await settle();
}

test('already-paid login does not start another checkout while access is resolving', async () => {
  const pending = deferred<Response>(); let reads = 0;
  const close = await mounted(<App />, '/login?plan=premium', fixtureFetch(async path => {
    if (path === '/api/auth/login') return json(owner);
    if (path === '/api/access') { reads++; return pending.promise; }
    assert.fail(`Unexpected fixture request: ${path}`);
  }));
  try {
    await submitLogin(); assert.equal(reads, 1); assert.equal(win.location.pathname, '/login');
    assert.ok(win.document.querySelector('button[type="submit"], form button')?.hasAttribute('disabled'));
    await act(async () => pending.resolve(json(access))); await settle();
    assert.equal(win.location.pathname, '/dashboard/settings/shopify'); assert.match(win.document.body.textContent!, /Begin Shopify setup/);
  } finally { await close(); }
});

for (const code of [401, 402]) test(`stale ${code} cannot invalidate a newer login or release its pending submit`, async () => {
  const first = deferred<Response>(), second = deferred<Response>(); let reads = 0;
  const close = await mounted(<App />, '/login?plan=premium', fixtureFetch(async path => {
    if (path === '/api/auth/login') return json(owner);
    if (path === '/api/access') return ++reads === 1 ? first.promise : second.promise;
    assert.fail(`Unexpected fixture request: ${path}`);
  }));
  try {
    await submitLogin(); await route('/forgot-password?plan=premium'); await route('/login?plan=premium'); await submitLogin(); assert.equal(reads, 2);
    await act(async () => first.resolve(json({ error: 'fixture_stale_failure', message: 'Old request failed' }, code))); await settle();
    assert.equal(win.location.pathname, '/login'); assert.equal(win.location.search, '?plan=premium');
    assert.equal(win.document.querySelector<HTMLButtonElement>('form button')?.disabled, true);
    assert.doesNotMatch(win.document.body.textContent!, /Old request failed/);
    await act(async () => second.resolve(json(access))); await settle(); assert.equal(win.location.pathname, '/dashboard/settings/shopify');
  } finally { await close(); }
});

test('confirmed password reset invalidates in-flight login state and returns to sign-in with the selected plan', async () => {
  const pending = deferred<Response>(); let resets = 0;
  const close = await mounted(<App />, '/login?plan=premium', fixtureFetch(async path => {
    if (path === '/api/auth/login') return json(owner);
    if (path === '/api/access') return pending.promise;
    if (path === '/api/auth/reset-password') { resets++; return json({ message: 'Fixture reset complete' }); }
    assert.fail(`Unexpected fixture request: ${path}`);
  }));
  try {
    await submitLogin(); await route('/reset-password?token=fixture-single-use-token');
    await input('input[type="password"]', 'new-fixture-password');
    await act(async () => win.document.querySelector('form')!.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }))); await settle();
    assert.equal(resets, 1); assert.equal(win.location.search, '?plan=premium'); assert.match(win.document.body.textContent!, /Fixture reset complete/);
    await act(async () => pending.resolve(json(access))); await settle(); assert.equal(win.location.pathname, '/reset-password');
    await click('Return to sign in'); assert.equal(win.location.pathname, '/login'); assert.equal(win.location.search, '?plan=premium');
    assert.doesNotMatch(win.document.body.textContent!, /Begin Shopify setup|ACTIVE PAID MEMBERSHIP/);
  } finally { await close(); }
});

test('selected plan survives forgot/verify links, and storage contains only the allowlisted plan', async () => {
  const close = await mounted(<App />, '/login?plan=standard', fixtureFetch(async path => {
    if (path === '/api/auth/verify-email') return json({ message: 'Fixture verified' });
    assert.fail(`Unexpected fixture request: ${path}`);
  }));
  try {
    assert.equal(win.sessionStorage.getItem('mulch-checkout-plan-v1'), 'standard');
    await click('Forgot password?'); assert.equal(win.location.search, '?plan=standard');
    await route('/verify-email?token=fixture-single-use-token');
    await act(async () => win.document.querySelector('form')!.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }))); await settle();
    assert.equal(win.location.search, '?plan=standard'); assert.equal(win.sessionStorage.getItem('mulch-checkout-plan-v1'), 'standard');
    await click('Return to sign in'); assert.equal(win.location.search, '?plan=standard');
    for (const value of ['enterprise', 'https://foreign.example', '{"hasAccess":true}', 'premium\n', undefined]) assert.equal(safeCheckoutPlan(value), null);
    assert.equal(checkoutPlanQuery(safeCheckoutPlan('premium')), '?plan=premium');
    assert.doesNotMatch(JSON.stringify(Object.entries(win.sessionStorage)), /fixture-single-use-token|fixture@example/);
  } finally { await close(); }
});

test('store hints require the same opaque user and a fresh exact paid store binding', () => {
  win.sessionStorage.clear(); const bound = { ...access, entitlements: [{ ...access.entitlements[0], storeId: store.id }] };
  rememberStoreHint(owner.user!.id, store.id); assert.equal(readStoreHint(owner.user!.id, [store], bound), store.id);
  assert.equal(readStoreHint('foreign-owner', [store], bound), ''); assert.equal(readStoreHint(owner.user!.id, [store], access), '');
  assert.equal(readStoreHint(owner.user!.id, [{ ...store, plan: 'premium' }], bound), '');
  const key = 'mulch-onboarding-store-hint-v1';
  for (const raw of ['x'.repeat(513), '{', '[]', JSON.stringify({ v: 1, userId: owner.user!.id, storeId: store.id, connected: true }), JSON.stringify({ v: 2, userId: owner.user!.id, storeId: store.id }), JSON.stringify({ v: 1, userId: owner.user!.id, storeId: 'https://foreign.example' })]) {
    win.sessionStorage.setItem(key, raw); assert.equal(readStoreHint(owner.user!.id, [store], bound), '');
  }
  clearStoreHint(); rememberStoreHint('fixture@example.test', store.id); rememberStoreHint('x'.repeat(129), store.id); assert.equal(win.sessionStorage.getItem(key), null);
});

test('pending blank retry sends no credential pair but remains unverified and first connection still requires both', () => {
  const blank = { clientId: '', clientSecret: '' };
  assert.equal(canConnectShopify(status, store.shopDomain, blank), false);
  const pending = { ...status, status: 'authorization_pending' };
  assert.equal(canConnectShopify(pending, store.shopDomain, blank), true); assert.equal(shopifyAuthorizationCredentials(pending, store.shopDomain, blank), undefined);
  assert.equal(pending.connected, false); assert.equal(pending.merchantApp.saved, false);
  assert.equal(canConnectShopify(pending, 'foreign.myshopify.com', blank), false);
  assert.equal(canConnectShopify({ ...pending, merchantApp: { ...pending.merchantApp, ready: false } }, store.shopDomain, blank), false);
  assert.equal(canConnectShopify(pending, store.shopDomain, { clientId: 'fixture-public-id', clientSecret: '' }), false);
});

test('wizard keeps exactly one connection form and remains mounted with visible refresh errors', async () => {
  let calls = 0; const pending = deferred<ShopifyStatus>();
  const api: Requester = async <T,>(path: string) => { assert.match(path, /shopify\/status$/); return (calls++ === 0 ? status : await pending.promise) as T; };
  const close = await mounted(<ShopifyIntegration store={store} csrf="fixture-csrf" api={api} />, '/dashboard/settings/shopify');
  try {
    assert.ok(win.document.querySelector('dialog')); assert.match(win.document.querySelector('dialog')!.textContent!, /Page 1 of 5/);
    assert.equal(win.document.querySelectorAll('#shopify-connection').length, 1); const dialog = win.document.querySelector('dialog');
    assert.ok(dialog?.querySelector('input[name="mulch-shopify-app-private-key"]'));
    await click('Refresh status', dialog!); assert.equal(win.document.querySelector('dialog'), dialog); assert.equal(win.document.querySelectorAll('#shopify-connection').length, 1);
    await act(async () => pending.resolve({ ...status, shopDomain: 'foreign.myshopify.com' })); await settle();
    assert.equal(win.document.querySelector('dialog'), dialog); assert.match(dialog!.textContent!, /did not match the selected store/);
    await click('Close', dialog!); assert.equal(win.document.querySelector('dialog'), null); assert.equal(win.document.querySelectorAll('#shopify-connection').length, 1);
  } finally { await close(); }
});
after(() => { dom.window.close(); });


test('combined app stage keeps embed setup adjacent to OAuth and all remaining actions inside the same dialog', async () => {
  const { ShopifyPanel } = await import('../src/pages/Shopify');
  const { StorefrontConnectorInstall } = await import('../src/pages/StorefrontConnector');
  const linked: ShopifyStatus = { ...status, connected: true, status: 'connected', scopes: [...status.merchantApp.scopes],
    merchantApp: { ...status.merchantApp, saved: true, clientId: 'fixture-public-client-id' } };
  const actions = { refresh: 0, sync: 0, payments: 0, review: 0 };
  const close = await mounted(<ShopifyPanel shopDomain={store.shopDomain} storeId={store.id}
    view={{ status: linked, products: null, orders: null, productsError: '', ordersError: '' }}
    onRefresh={() => { actions.refresh++; }} onSync={() => { actions.sync++; }}
    embedContent={<StorefrontConnectorInstall storeId={store.id} mode="embed" />}
    storefrontContent={<div id="fixture-manual-alternative">Manual connector instructions</div>}
    paymentsContent={<button onClick={() => { actions.payments++; }}>Fixture payment consent</button>}
    reviewContent={<button onClick={() => { actions.review++; }}>Fixture store review</button>} />,
    '/dashboard/settings/shopify#shopify-app-setup');
  try {
    const dialog = win.document.querySelector('dialog'); assert.ok(dialog);
    // A verified connection alone must not skip unverified embed installation.
    assert.match(dialog.textContent!, /Page 1 of 5/);
    assert.deepEqual(Array.from(dialog.querySelectorAll('[data-wizard-section]')).map(node => node.getAttribute('data-wizard-section')),
      ['app-configuration', 'shopify-connection', 'storefront-connector']);
    assert.equal(win.document.querySelectorAll('#shopify-connection').length, 1);
    assert.ok(dialog.querySelector('[data-wizard-section="shopify-connection"] #shopify-connection'));
    const embed = dialog.querySelector('[data-wizard-section="storefront-connector"]'); assert.ok(embed);
    assert.match(embed.textContent!, /Download this store’s app embed/);
    assert.equal(embed.querySelector('fieldset')?.disabled, false);
    assert.equal(embed.querySelector('details')?.open, false);
    assert.ok(embed.querySelector('#fixture-manual-alternative'));
    assert.match(embed.querySelector('a')?.href ?? '', /\/admin\/online_store\/themes$/);
    assert.doesNotMatch(embed.querySelector('a')?.href ?? '', /themes\/current\/editor/);
    await click('Refresh status', dialog); assert.equal(actions.refresh, 1);
    assert.equal(win.document.querySelector('dialog'), dialog);
    await click('Next', dialog); assert.match(dialog.textContent!, /Page 2 of 5/);
    assert.equal(win.document.querySelectorAll('#shopify-connection').length, 0);
    await click('Sync now', dialog); assert.equal(actions.sync, 1);
    await click('Next', dialog); assert.match(dialog.textContent!, /Page 3 of 5/);
    await click('Fixture payment consent', dialog); assert.equal(actions.payments, 1);
    await click('Next', dialog); assert.match(dialog.textContent!, /Page 4 of 5/);
    await click('Fixture store review', dialog); assert.equal(actions.review, 1);
    await click('Next', dialog); assert.match(dialog.textContent!, /Page 5 of 5/);
    assert.equal(win.document.querySelector('dialog'), dialog);
    assert.equal(win.location.pathname, '/dashboard/settings/shopify');
    assert.doesNotMatch(dialog.textContent!, /Open Payments settings|Setup complete|Payments active/);
    assert.equal(dialog.querySelector('a[href="/dashboard/settings/payments"]'), null);
    await click('Close walkthrough', dialog); assert.equal(win.document.querySelector('dialog'), null);
    const progress = JSON.parse(win.sessionStorage.getItem(`mulch:shopify-walkthrough:v1:${store.id}:${store.shopDomain}`)!);
    assert.deepEqual(progress, { version: 1, stepId: 'publish-after-approval', open: false });
    const resume = win.document.querySelector<HTMLElement>('.walkthrough-entry > a'); assert.ok(resume);
    await act(async () => resume.click()); await settle();
    assert.match(win.document.querySelector('dialog')!.textContent!, /Page 5 of 5/);
    assert.equal(win.location.pathname, '/dashboard/settings/shopify');
  } finally { await close(); }
});

test('unconnected app stage exposes a single credential form but blocks premature embed download', async () => {
  const { ShopifyPanel } = await import('../src/pages/Shopify');
  const { StorefrontConnectorInstall } = await import('../src/pages/StorefrontConnector');
  const close = await mounted(<ShopifyPanel shopDomain={store.shopDomain} storeId={store.id}
    view={{ status, products: null, orders: null, productsError: '', ordersError: '' }}
    embedContent={<StorefrontConnectorInstall storeId={store.id} mode="embed" />} />,
    '/dashboard/settings/shopify');
  try {
    const dialog = win.document.querySelector('dialog'); assert.ok(dialog);
    assert.match(dialog.textContent!, /Page 1 of 5/);
    assert.equal(win.document.querySelectorAll('#shopify-connection').length, 1);
    assert.ok(dialog.querySelector('#shopify-connection input[type="password"]'));
    assert.equal(dialog.querySelector<HTMLFieldSetElement>('[data-wizard-section="storefront-connector"] fieldset')?.disabled, true);
    assert.doesNotMatch(dialog.textContent!, /Setup complete|Payments active|Server confirms.*embed/);
    assert.equal(win.document.querySelector('a[href="/dashboard/settings/payments"]'), null);
  } finally { await close(); }
});
