import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as React from 'react';
import { act } from 'react';
import { JSDOM } from 'jsdom';
import { createCustomerOffersApi, customerAcceptanceCanSubmit, parseCustomerOfferRoute, parseCustomerOfferToken, validateCustomerAcceptance, CUSTOMER_UPSELLS_CONSENT_VERSION } from '../src/lib/customer-upsells';
import type { CustomerAcceptance, CustomerOffersApi } from '../src/lib/customer-upsells';
import { CustomerUpsellsPage } from '../src/pages/CustomerUpsells';

const origin = 'https://merchant.example.test', token = 'A'.repeat(43);
function prepared() {
  const id = randomUUID();
  return { acceptance: { id, kind: 'post_purchase', state: 'prepared', offerId: randomUUID(), expiresAt: new Date(Date.now() + 600000).toISOString(), consentVersion: CUSTOMER_UPSELLS_CONSENT_VERSION },
    token, requiresExplicitAcceptance: true, trueOneClick: false, externallyVerified: false, requiresBuyerConfirmationToken: true,
    checkoutUrl: `${origin}/customer-offers/acceptances/${id}#token=${token}`,
    billing: { email: 'buyer@example.test', name: 'Buyer', address: { country: 'US', state: 'CA', postal_code: '94105', city: 'Fixture City', line1: 'TEST ADDRESS' } },
    checkout: { status: 'prepared', checkout: { id: randomUUID(), storeName: 'Fixture Store', currency: 'usd', paymentAccountId: 'biz_TestOnly',
      grossMinor: 650, taxMinor: 50, shippingMinor: 100, subtotalMinor: 500, discountMinor: 0, expiresAt: new Date(Date.now() + 600000).toISOString(),
      items: [{ variantId: 'gid://shopify/ProductVariant/12', quantity: 1, title: 'Additional item', unitPriceMinor: 500, lineTotalMinor: 500 }] } } };
}
test('exact public page and fragment parsers never accept payment-return query authority', () => {
  const id = randomUUID();
  assert.deepEqual(parseCustomerOfferRoute(`/customer-offers/acceptances/${id}`), { kind: 'acceptances', id });
  assert.equal(parseCustomerOfferRoute(`/customer-offers/acceptances/${id}?paid=true`), null);
  assert.equal(parseCustomerOfferRoute(`/customer-offers/checkouts/${id}/pay`), null);
  assert.equal(parseCustomerOfferToken(`#token=${token}`), token);
  assert.throws(() => parseCustomerOfferToken(`#token=${token}&paid=true`));
});
test('strict response validation rejects true-one-click claims, foreign child URLs and shopper-entered money', () => {
  const raw = prepared(); const value = validateCustomerAcceptance(raw, origin);
  assert.equal(customerAcceptanceCanSubmit(value), true);
  for (const mutate of [(v: typeof raw) => { v.trueOneClick = true; }, (v: typeof raw) => { v.checkoutUrl = `https://foreign.example.test/customer-offers/acceptances/${v.acceptance.id}#token=${token}`; },
    (v: typeof raw) => { v.checkout.checkout.grossMinor = -1; }, (v: typeof raw) => { v.acceptance.consentVersion = 'fake-consent'; }]) {
    const invalid = structuredClone(raw); mutate(invalid); assert.throws(() => validateCustomerAcceptance(invalid, origin));
  }
  value.acceptance.state = 'unknown'; assert.equal(customerAcceptanceCanSubmit(value), false);
  value.acceptance.state = 'prepared'; value.acceptance.expiresAt = new Date(Date.now() - 1).toISOString(); assert.equal(customerAcceptanceCanSubmit(value), false);
});
test('accept sends explicit consent, immutable quoted total and NEW token, with bearer only in a header', async () => {
  const raw = prepared(), value = validateCustomerAcceptance(raw, origin); let requests = 0;
  const api = createCustomerOffersApi((async (path, init) => {
    requests++; assert.equal(path, `/api/customer-upsells/acceptances/${value.acceptance.id}/accept`);
    assert.equal(init?.credentials, 'omit'); assert.equal(init?.redirect, 'error'); assert.equal(init?.referrerPolicy, 'no-referrer');
    assert.equal((init?.headers as Record<string, string>)['X-Mulch-Upsell-Token'], token);
    assert.deepEqual(JSON.parse(String(init?.body)), { accepted: true, consentVersion: CUSTOMER_UPSELLS_CONSENT_VERSION, expectedGrossMinor: '650', confirmationToken: 'ctok_FreshCard' });
    return new Response(JSON.stringify(raw), { headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch, origin);
  await assert.rejects(api.accept(value)); assert.equal(requests, 0);
  await api.accept(value, 'ctok_FreshCard'); assert.equal(requests, 1);
});
test('failed network calls are not retried and do not expose provider errors', async () => {
  const raw = prepared(), value = validateCustomerAcceptance(raw, origin); let calls = 0;
  const api = createCustomerOffersApi((async () => { calls++; return new Response('secret provider error', { status: 503 }); }) as typeof fetch, origin);
  await assert.rejects(api.accept(value, 'ctok_FreshCard'), /Do not submit another payment/); assert.equal(calls, 1);
});

function savedPrepared() {
  const value: Record<string, unknown> = prepared(); delete value.billing;
  return { ...value, paymentMode: 'saved_card', trueOneClick: true, savedMethodAuthorizationVerified: true,
    requiresGenuineBuyerSignIn: true, requiresBuyerConfirmationToken: false };
}
test('saved-card is accepted only with distinct verified authorization and genuine identity flags, never with billing or ctok claims', () => {
  const raw = savedPrepared(), value = validateCustomerAcceptance(raw, origin);
  assert.equal(value.trueOneClick, true); assert.equal(value.paymentMode, 'saved_card'); assert.equal(value.billing, undefined);
  assert.equal(customerAcceptanceCanSubmit(value), true);
  for (const mutate of [(v: Record<string, unknown>) => { v.savedMethodAuthorizationVerified = false; },
    (v: Record<string, unknown>) => { v.requiresGenuineBuyerSignIn = false; }, (v: Record<string, unknown>) => { v.requiresBuyerConfirmationToken = true; },
    (v: Record<string, unknown>) => { v.billing = prepared().billing; }, (v: Record<string, unknown>) => { v.paymentMode = 'confirmation_token'; }]) {
    const bad = structuredClone(raw); mutate(bad); assert.throws(() => validateCustomerAcceptance(bad, origin));
  }
});
test('saved-card accept fetches genuine customer CSRF and submits no card token or method identifiers', async () => {
  const raw = savedPrepared(), value = validateCustomerAcceptance(raw, origin), csrf = 'S'.repeat(43); const calls: string[] = [];
  const api = createCustomerOffersApi((async (path, init) => {
    calls.push(String(path)); assert.equal(init?.credentials, 'same-origin');
    if (String(path).endsWith('/customer-session')) {
      assert.equal(init?.method, 'GET'); return new Response(JSON.stringify({ authenticated: true, csrfToken: csrf, expiresAt: new Date(Date.now()+600000).toISOString() }), { headers: { 'Content-Type': 'application/json' } });
    }
    assert.equal((init?.headers as Record<string, string>)['X-Mulch-Customer-CSRF'], csrf);
    assert.deepEqual(JSON.parse(String(init?.body)), { accepted: true, consentVersion: CUSTOMER_UPSELLS_CONSENT_VERSION, expectedGrossMinor: '650' });
    return new Response(JSON.stringify(raw), { headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch, origin);
  assert.equal((await api.accept(value)).paymentMode, 'saved_card'); assert.equal(calls.length, 2);
  assert.match(calls[0], /\/customer-session$/); assert.match(calls[1], /\/accept$/);
});
test('failed genuine saved-card session never sends acceptance or falls back to card entry', async () => {
  const value = validateCustomerAcceptance(savedPrepared(), origin); let calls = 0;
  const api = createCustomerOffersApi((async () => { calls++; return new Response('synthetic denied', { status: 403 }); }) as typeof fetch, origin);
  await assert.rejects(api.accept(value)); assert.equal(calls, 1);
});

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
type CardResult = { type: 'card'; confirmationToken: string };
let sdkCreate: (options: { amount: number }) => unknown;
// The real SDK loader caches this constructor; each test supplies a fresh local handle.
const localSdk = () => ({ payments: { create: (options: { amount: number }) => sdkCreate(options) } });
async function mountUpsell() {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: origin, pretendToBeVisual: true });
  const win = dom.window, descriptors = new Map<string, PropertyDescriptor | undefined>();
  for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'Event', 'MouseEvent', 'IS_REACT_ACT_ENVIRONMENT', 'fetch']) {
    descriptors.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    const value = key === 'window' ? win : key === 'document' ? win.document : key === 'navigator' ? win.navigator
      : key === 'IS_REACT_ACT_ENVIRONMENT' ? true : key === 'fetch' ? async () => assert.fail('No native network requests are allowed') : (win as any)[key];
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  (win as any).WhopElements = localSdk;
  const value = validateCustomerAcceptance(prepared(), origin);
  win.history.replaceState(null, '', `/customer-offers/acceptances/${value.acceptance.id}#token=${value.token}`);
  const tokenResult = deferred<CardResult>(), acceptResult = deferred<CustomerAcceptance>();
  let mounts = 0, tokenCalls = 0, acceptCalls = 0, reads = 0, destroyed = false, closed = false;
  const nodes: Record<string, HTMLElement> = {};
  sdkCreate = options => {
    mounts++; assert.equal(options.amount, value.checkout!.checkout.grossMinor);
    return {
      create(kind: string, callbacks: { onReady: () => void; onChange?: (event: { complete: boolean }) => void }) {
        return { mount(node: HTMLElement) { nodes[kind] = node; callbacks.onReady(); callbacks.onChange?.({ complete: true }); } };
      },
      createConfirmationToken(input: unknown) {
        assert.equal(destroyed, false, 'SDK must be alive when token creation starts');
        assert.deepEqual(input, { billingDetails: value.billing }); tokenCalls++; return tokenResult.promise;
      },
      destroy() { destroyed = true; }
    };
  };
  const api: CustomerOffersApi = {
    list: async () => [], prepare: async () => assert.fail('No preparation is allowed'),
    read: async () => { reads++; return structuredClone(value); },
    accept: async (accepted, confirmation) => {
      acceptCalls++; assert.equal(accepted.acceptance.id, value.acceptance.id);
      assert.equal(accepted.checkout!.checkout.grossMinor, value.checkout!.checkout.grossMinor);
      assert.ok(confirmation === (await tokenResult.promise).confirmationToken, 'Submit only the single SDK result');
      return acceptResult.promise;
    }
  };
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(win.document.getElementById('root')!);
  async function settle() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); }
  await act(async () => root.render(React.createElement(CustomerUpsellsPage, { api }))); await settle();
  function button(text: string) {
    const found = [...win.document.querySelectorAll('button')].find(node => node.textContent === text);
    assert.ok(found, 'Expected action button'); return found;
  }
  async function click(node: Element) { await act(async () => { node.dispatchEvent(new win.MouseEvent('click', { bubbles: true })); }); await settle(); }
  async function start() {
    const pay = button('Accept and pay this additional total');
    assert.equal(pay.disabled, true, 'Exact-total consent is required');
    assert.ok(win.document.body.textContent!.includes(`I explicitly agree to this additional $6.50 USD purchase.`));
    await click(win.document.querySelector('input[type="checkbox"]')!);
    assert.equal(pay.disabled, false);
    await act(async () => {
      // Two events before React rerenders exercise the synchronous double-submit guard.
      pay.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
      pay.dispatchEvent(new win.MouseEvent('click', { bubbles: true }));
    });
    await settle();
  }
  async function unmount() { if (!closed) { closed = true; await act(async () => root.unmount()); } }
  async function close() {
    await unmount(); dom.window.close();
    for (const [key, descriptor] of descriptors) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
  }
  return { win, value, tokenResult, acceptResult, nodes, button, click, start, settle, unmount, close,
    counts: () => ({ mounts, tokenCalls, acceptCalls, reads, destroyed }) };
}
const syntheticCardResult: CardResult = { type: 'card', confirmationToken: 'ctok_DeferredFixture' };
test('deferred upsell token and API submission retain the same live SDK with exactly one attempt', async () => {
  const f = await mountUpsell();
  try {
    await f.start();
    assert.deepEqual(f.counts(), { mounts: 1, tokenCalls: 1, acceptCalls: 0, reads: 1, destroyed: false });
    assert.equal(f.nodes.card.isConnected, true); assert.equal(f.nodes.branding.isConnected, true);
    assert.equal(f.button('Check this acceptance').disabled, true);
    await act(async () => f.tokenResult.resolve(syntheticCardResult)); await f.settle();
    assert.deepEqual(f.counts(), { mounts: 1, tokenCalls: 1, acceptCalls: 1, reads: 1, destroyed: false });
    assert.equal(f.nodes.card.isConnected, true);
    const result = structuredClone(f.value); result.acceptance.state = 'succeeded'; result.checkout!.status = 'succeeded';
    await act(async () => f.acceptResult.resolve(result)); await f.settle();
    assert.equal(f.counts().destroyed, true); assert.equal(f.nodes.card.isConnected, false);
    await f.click(f.button('Check this acceptance')); await f.settle();
    assert.equal(f.counts().mounts, 1); assert.equal(f.counts().tokenCalls, 1); assert.equal(f.counts().acceptCalls, 1);
    assert.equal(f.win.document.querySelector('input[type="checkbox"]'), null);
  } finally { await f.close(); }
});
test('failed deferred token creation stays fail-closed and its safe error survives a prepared refresh', async () => {
  const f = await mountUpsell();
  try {
    await f.start(); assert.equal(f.counts().destroyed, false); assert.equal(f.nodes.card.isConnected, true);
    await act(async () => f.tokenResult.reject(new Error('Synthetic provider details must remain private'))); await f.settle();
    assert.deepEqual(f.counts(), { mounts: 1, tokenCalls: 1, acceptCalls: 0, reads: 1, destroyed: true });
    assert.match(f.win.document.body.textContent!, /Secure card confirmation could not be created\. No payment was submitted/);
    assert.doesNotMatch(f.win.document.body.textContent!, /Synthetic provider details/);
    await f.click(f.button('Check this acceptance')); await f.click(f.button('Check this acceptance'));
    assert.match(f.win.document.body.textContent!, /No payment was submitted/);
    assert.equal(f.nodes.card.isConnected, false); assert.equal(f.win.document.querySelector('input[type="checkbox"]'), null);
    assert.deepEqual(f.counts(), { mounts: 1, tokenCalls: 1, acceptCalls: 0, reads: 3, destroyed: true });
  } finally { await f.close(); }
});
test('failed deferred API acceptance reads the same acceptance without another token or remount', async () => {
  const f = await mountUpsell();
  try {
    await f.start(); await act(async () => f.tokenResult.resolve(syntheticCardResult)); await f.settle();
    assert.equal(f.counts().destroyed, false); assert.equal(f.nodes.card.isConnected, true);
    await act(async () => f.acceptResult.reject(new Error('Synthetic transport failure'))); await f.settle();
    assert.deepEqual(f.counts(), { mounts: 1, tokenCalls: 1, acceptCalls: 1, reads: 2, destroyed: true });
    assert.match(f.win.document.body.textContent!, /Offer verification is unavailable/);
    await f.click(f.button('Check this acceptance'));
    assert.match(f.win.document.body.textContent!, /Offer verification is unavailable/);
    assert.equal(f.counts().mounts, 1); assert.equal(f.counts().tokenCalls, 1); assert.equal(f.counts().acceptCalls, 1);
  } finally { await f.close(); }
});
test('route cleanup destroys a pending upsell SDK and ignores its late token without acceptance', async () => {
  const f = await mountUpsell();
  try {
    await f.start(); assert.equal(f.counts().destroyed, false);
    await act(async () => {
      f.win.history.pushState(null, '', `/customer-offers/checkouts/${randomUUID()}#token=${token}`);
      f.win.dispatchEvent(new f.win.PopStateEvent('popstate'));
    }); await f.settle();
    assert.equal(f.counts().destroyed, true); assert.equal(f.nodes.card.isConnected, false);
    await act(async () => f.tokenResult.resolve(syntheticCardResult)); await f.settle();
    assert.equal(f.counts().acceptCalls, 0); assert.equal(f.counts().mounts, 1); assert.equal(f.counts().tokenCalls, 1);
    assert.doesNotMatch(f.win.document.body.textContent!, /Acceptance status|Secure card confirmation could not/);
  } finally { await f.close(); }
});
test('unmount cleanup destroys a pending upsell SDK and ignores its late rejection safely', async () => {
  const f = await mountUpsell();
  try {
    await f.start(); assert.equal(f.counts().destroyed, false);
    await f.unmount(); assert.equal(f.counts().destroyed, true);
    await act(async () => f.tokenResult.reject(new Error('Synthetic late SDK failure'))); await f.settle();
    assert.equal(f.counts().acceptCalls, 0); assert.equal(f.counts().mounts, 1); assert.equal(f.counts().tokenCalls, 1);
    assert.equal(f.win.document.getElementById('root')!.textContent, '');
  } finally { await f.close(); }
});
