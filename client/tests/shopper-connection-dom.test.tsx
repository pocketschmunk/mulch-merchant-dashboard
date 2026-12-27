import * as React from 'react';
import { act } from 'react';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import type { ShopperApi } from '../src/lib/shopper-checkout';
const storeId = '123e4567-e89b-42d3-a456-426614174000';
const requestId = '123e4567-e89b-42d3-a456-426614174001';
const payload = { requestId, items: [{ variantId: 'gid://shopify/ProductVariant/1', quantity: 2 }] };
const fragment = (value: unknown) => '#cart=' + Buffer.from(JSON.stringify(value)).toString('base64url');
const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: `https://shopper-connection.example/checkout/store/${storeId}`, pretendToBeVisual: true });
const win = dom.window;
for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLFormElement', 'Element', 'Event', 'MouseEvent', 'MutationObserver']) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === 'window' ? win : key === 'document' ? win.document : (win as any)[key] });
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: win.navigator });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => assert.fail('Read-only connection check must not use provider, tracking or payment network requests');
const { createRoot } = await import('react-dom/client');
const { ShopperCheckoutPage } = await import('../src/pages/ShopperCheckout');
async function mounted(hash: string, schemaReady = true) {
  win.history.replaceState(null, '', `/checkout/store/${storeId}${hash}`);
  let reads = 0;
  const forbidden = async () => assert.fail('No checkout creation, payment or SDK calls are allowed while disabled');
  const api = { store: async (id: string) => { reads++; assert.equal(id, storeId); return { storeName: 'Fixture store', sourceImplemented: true, schemaReady, paymentsEnabled: false, message: 'Payments are disabled.' }; }, create: forbidden, read: forbidden, pay: forbidden } as unknown as ShopperApi;
  const root = createRoot(win.document.getElementById('root')!);
  await act(async () => { root.render(<ShopperCheckoutPage api={api} />); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  return { reads: () => reads, close: async () => { await act(async () => root.unmount()); } };
}
test('disabled checkout receives a validated cart fragment without creating checkout, collecting PII or mounting payments', async () => {
  const f = await mounted(fragment(payload));
  try {
    assert.match(win.document.body.textContent!, /Storefront cart received/);
    assert.match(win.document.body.textContent!, /2 item\(s\) across 1 cart line/);
    assert.match(win.document.body.textContent!, /not prices, tax, inventory, store review or payment readiness/);
    assert.match(win.document.body.textContent!, /CHECKOUT UNAVAILABLE/);
    assert.equal(win.document.querySelectorAll('form,input,iframe,[aria-label="Secure card details"]').length, 0);
    assert.equal(win.document.querySelectorAll('[aria-label="Tracking consent"]').length, 0);
    assert.equal(f.reads(), 1);
    assert.equal(win.location.hash, fragment(payload));
  } finally { await f.close(); }
});
test('invalid or missing cart never claims handoff receipt', async () => {
  for (const hash of ['', '#cart=invalid', fragment({ ...payload, amount: 100 }), fragment({ ...payload, items: [{ ...payload.items[0], quantity: 0 }] })]) {
    const f = await mounted(hash);
    try { assert.doesNotMatch(win.document.body.textContent!, /Storefront cart received/); assert.equal(win.document.querySelectorAll('form,input,iframe').length, 0); }
    finally { await f.close(); }
  }
});
test('missing checkout schema cannot present a received cart check', async () => {
  const f = await mounted(fragment(payload), false);
  try { assert.doesNotMatch(win.document.body.textContent!, /Storefront cart received/); assert.equal(f.reads(), 1); }
  finally { await f.close(); }
});
after(() => { globalThis.fetch = originalFetch; dom.window.close(); });
