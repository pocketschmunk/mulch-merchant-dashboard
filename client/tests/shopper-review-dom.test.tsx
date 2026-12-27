import * as React from 'react';
import { act } from 'react';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import type { Requester } from '../src/lib/api';
import { storePath } from '../src/lib/api';
const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'https://review-fixture.example/dashboard', pretendToBeVisual: true });
const win = dom.window;
for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLFormElement', 'Event', 'MouseEvent', 'MutationObserver']) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === 'window' ? win : key === 'document' ? win.document : (win as any)[key] });
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: win.navigator });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => assert.fail('No native network request is allowed in review UI tests');
const { createRoot } = await import('react-dom/client');
const { ShopperReview } = await import('../src/pages/ShopperReview');
const review = { id: 'review-a', storeId: 'store-a', accountId: 'biz_Fixture', productId: 'prod_Fixture', taxCodeId: 'ptc_Fixture', taxMode: 'exclusive', allowedVariants: ['gid://shopify/ProductVariant/1'], shippingResourceId: 'shipping-a', shippingVersion: 3, expiresAt: '2027-01-01T00:00:00Z' };
const base = { sourceImplemented: true, schemaReady: true, canApprove: false, review: null as typeof review | null, reviewCurrent: false, paymentsEnabled: false, storefrontUrl: 'https://review-fixture.example/checkout/store/store-a', message: 'Review does not activate payments.' };
async function settle() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); }
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { resolve, promise }; }
async function mount(status = base, pending?: ReturnType<typeof deferred<unknown>>) {
  let value = structuredClone(status);
  const calls: { path: string; options?: Parameters<Requester>[1] }[] = [];
  const api: Requester = async <T,>(path: string, options?: Parameters<Requester>[1]) => {
    calls.push({ path, options: options && structuredClone(options) });
    if (options) {
      assert.equal(options.method, 'POST'); assert.equal(options.csrf, 'fixture-csrf');
      assert.equal((options.body as { storeId: string }).storeId, 'store-a');
      if (pending) return await pending.promise as T;
      value = { ...value, review: path.endsWith('/revoke') ? null : structuredClone(review), reviewCurrent: !path.endsWith('/revoke') };
      return {} as T;
    }
    assert.ok(path === storePath('store-a', 'shopper-checkout') || path === storePath('store-b', 'shopper-checkout'), path);
    return { ...value, ...(path.includes('/store-b/') ? { review: null, reviewCurrent: false, canApprove: false } : {}) } as T;
  };
  const root = createRoot(win.document.getElementById('root')!);
  async function render(storeId = 'store-a') { await act(async () => root.render(<ShopperReview storeId={storeId} shopDomain="fixture.myshopify.com" csrf="fixture-csrf" api={api} showConnector={false} />)); await settle(); }
  await render();
  return { calls, render, close: async () => { await act(async () => root.unmount()); } };
}
function button(text: string) { const value = [...win.document.querySelectorAll('button')].find(item => item.textContent === text); assert.ok(value, text); return value; }
async function click(node: Element) { await act(async () => node.dispatchEvent(new win.MouseEvent('click', { bubbles: true }))); await settle(); }
test('connection shows distinct saved-review and disabled-payment blockers with no payment or publication call', async () => {
  const f = await mount();
  try {
    const text = win.document.body.textContent!;
    assert.match(text, /Store reviewNot approved/); assert.match(text, /Customer paymentsDisabled/);
    assert.match(text, /successful payment test is not required/); assert.match(text, /theme editor intentionally disables checkout/);
    assert.match(text, /not a connection or activation link/);
    const link = win.document.querySelector<HTMLAnchorElement>('a[target="_blank"]')!;
    assert.equal(link.pathname, '/checkout/store/store-a');
    assert.ok(win.document.querySelector('a[href^="mailto:main@mulchcheckout.com"]'));
    assert.equal(f.calls.length, 1); assert.equal(f.calls[0].options, undefined);
  } finally { await f.close(); }
});
test('successful approval rereads selected-store status before showing approval; payments stay disabled', async () => {
  const f = await mount({ ...base, canApprove: true });
  try {
    await click(win.document.querySelector('input[type="checkbox"]')!);
    await click(button('Approve exact review'));
    assert.deepEqual(f.calls.map(call => call.path), [storePath('store-a', 'shopper-checkout'), '/api/admin/shopper-reviews', storePath('store-a', 'shopper-checkout')]);
    assert.match(win.document.body.textContent!, /Approved through 2027-01-01/);
    assert.match(win.document.body.textContent!, /Customer paymentsDisabled/);
    assert.equal((win.document.querySelector('input[type="checkbox"]') as HTMLInputElement).checked, false);
  } finally { await f.close(); }
});
test('revocation rereads status and removes stale approved badge without another payment', async () => {
  const f = await mount({ ...base, canApprove: true, review, reviewCurrent: true });
  try {
    await click(win.document.querySelector('input[type="checkbox"]')!); await click(button('Revoke review'));
    assert.match(win.document.body.textContent!, /Store reviewNot approved/);
    assert.doesNotMatch(win.document.body.textContent!, /Approved through/);
    assert.equal(f.calls.filter(call => call.options).length, 1);
  } finally { await f.close(); }
});
test('saved review with changed shipping is not presented as current approval', async () => {
  const f = await mount({ ...base, review, reviewCurrent: false });
  try { assert.match(win.document.body.textContent!, /Needs review again/); assert.doesNotMatch(win.document.body.textContent!, /Approved through/); }
  finally { await f.close(); }
});
test('a late approval from another store cannot update the selected store or trigger a stale reread', async () => {
  const pending = deferred<unknown>(); const f = await mount({ ...base, canApprove: true }, pending);
  try {
    await click(win.document.querySelector('input[type="checkbox"]')!); await click(button('Approve exact review'));
    await f.render('store-b'); await act(async () => pending.resolve({ review })); await settle();
    assert.doesNotMatch(win.document.body.textContent!, /Approved through|Exact native store review saved/);
    assert.equal(f.calls.filter(call => call.path === storePath('store-a', 'shopper-checkout')).length, 1);
  } finally { await f.close(); }
});
after(() => { globalThis.fetch = originalFetch; dom.window.close(); });
