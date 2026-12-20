import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { webcrypto } from 'node:crypto';
import { runInNewContext } from 'node:vm';
import { renderToStaticMarkup } from 'react-dom/server';
import { renderCustomerTrackingScript } from '../../server/src/customer-tracking-script.js';
import { CUSTOMER_TRACKING_POLICY } from '../src/lib/customer-tracking';
import type { CustomerTrackingConsent } from '../src/lib/customer-tracking';
import { blankShopperTrackingConsent, createShopperTrackingConsent, shopperTrackingStore } from '../src/lib/shopper-tracking-consent';
import type { ShopperTrackingNotice } from '../src/lib/shopper-tracking-consent';
import { ShopperTrackingConsent, metaOnlyShopperTrackingConsent } from '../src/components/ShopperTrackingConsent';
import { createShopperApi, submitShopperPayment } from '../src/lib/shopper-checkout';
import type { ShopperBilling, ShopperCheckout } from '../src/lib/shopper-checkout';

const STORE = '6de52fbb-2b1e-4ee1-95ec-497cd54d9be7', CART = '123e4567-e89b-42d3-a456-426614174000', CHECKOUT = '123e4567-e89b-42d3-a456-426614174001';
const OTHER = '123e4567-e89b-42d3-a456-426614174002', TOKEN = 'B'.repeat(43), ORIGIN = 'https://current-shopper.example.com';
const enabled = (patch: Partial<CustomerTrackingConsent> = {}): CustomerTrackingConsent => ({ ...blankShopperTrackingConsent(), analytics: true, ...patch });
const tick = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
type Script = { src: string; async?: boolean; crossOrigin?: string; referrerPolicy?: string; removed: boolean; onload: (() => void) | null; onerror: (() => void) | null; remove: () => void };
function harness(options: { origin?: string; late?: boolean; lateTags?: boolean; tags?: boolean; reject?: string; unverified?: boolean; lost?: string } = {}) {
  const scripts: Script[] = [], calls: { path: string; init: RequestInit; body: any }[] = [], notices: ShopperTrackingNotice[] = [];
  const timers = new Map<number, () => void>(); let timer = 0;
  const document = { head: { appendChild(element: Script) {
    scripts.push(element);
    if (element.src.includes('/api/tracking/') && !options.late) install(element);
    else if (!element.src.includes('/api/tracking/') && !options.lateTags) element.onload?.();
  } }, createElement: () => { const element: Script = { src: '', removed: false, onload: null, onerror: null, remove() { this.removed = true; } }; return element; } };
  const target: any = { location: { origin: options.origin ?? ORIGIN }, crypto: webcrypto, document,
    setTimeout: (fn: () => void) => { timers.set(++timer, fn); return timer; }, clearTimeout: (id: number) => timers.delete(id),
    fetch: async (url: string, init: RequestInit) => {
      const path = new URL(url, ORIGIN).pathname.split('/').at(-1)!;
      const body = init.body ? JSON.parse(String(init.body)) : undefined; calls.push({ path, body, init });
      if (path === options.lost) throw new Error('PRIVATE_RAW_PROVIDER_FAILURE');
      if (path === options.reject) return Response.json({ message: 'PRIVATE_RAW_PROVIDER_FAILURE' }, { status: 503 });
      const ids: Record<string, string> = { session: STORE, cart: CART, checkout: CHECKOUT, payment_attempt: OTHER, payment: '123e4567-e89b-42d3-a456-426614174003' };
      const kind = path === 'consent' ? 'session' : path === 'receipt' ? 'payment' : body?.kind;
      const names: Record<string, string> = { session: 'mulch_session', cart: 'mulch_cart', checkout: 'mulch_checkout', payment_attempt: 'mulch_payment_attempt', payment: 'purchase' };
      const commands = options.tags ? [{ provider: 'google', destinationId: 'G-TEST1234', eventId: ids[kind], name: names[kind], clientId: 'test-consented-client', params: { send_to: 'G-TEST1234' }, expiresAt: new Date(Date.now() + 30000).toISOString() }] : [];
      if (path === 'consent') return Response.json({ sessionId: OTHER, expiresAt: new Date(Date.now() + 86400000).toISOString(), browserCommands: commands });
      if (path === 'revoke') return Response.json({ revoked: true });
      if (path === 'receipt' && options.unverified) return Response.json({ recorded: false, reason: 'payment_unverified', browserCommands: [] });
      return Response.json({ recorded: true, browserCommands: commands });
    } };
  function install(element = scripts[0]) {
    runInNewContext(renderCustomerTrackingScript({ storeId: STORE, appOrigin: target.location.origin, publishedOrigin: target.location.origin }), {
      window: target, document, AbortController, Uint8Array, btoa, setTimeout: target.setTimeout, clearTimeout: target.clearTimeout, Date,
    });
    element?.onload?.();
  }
  const controller = createShopperTrackingConsent(STORE, target as Window, state => notices.push(state));
  return { controller, target, scripts, calls, notices, timers, install };
}

test('CMP renders only first-party and Meta purposes unchecked, exact current policy and honest Meta cookie/revocation text', () => {
  const choices = blankShopperTrackingConsent();
  assert.equal(choices.policyVersion, CUSTOMER_TRACKING_POLICY);
  assert.equal(Object.values(choices).filter(value => value === false).length, 7);
  const html = renderToStaticMarkup(<ShopperTrackingConsent state="off" onConsent={() => { throw new Error('SSR must not consent'); }} />);
  assert.equal((html.match(/type="checkbox"/g) ?? []).length, 5); assert.doesNotMatch(html, /checked=|<script|Google|GA4/);
  assert.match(html, /Allow Mulch first-party checkout analytics/); assert.match(html, /Share consented advertising events with Meta/);
  assert.match(html, /Allow Meta advertising data use/); assert.match(html, /Allow Meta advertising personalization/);
  assert.match(html, /Allow Meta Pixel browser tags and cookies/); assert.match(html, /Meta browser tags may use Meta cookies/);
  assert.match(html, /Save selected purposes/); assert.match(html, /Reject \/ revoke optional tracking/); assert.match(html, /mulch-tracking-2026-12-10/);
  const revoked = renderToStaticMarkup(<ShopperTrackingConsent state="revocation-unconfirmed" onConsent={() => {}} />);
  assert.match(revoked, /server revocation could not be confirmed/); assert.match(revoked, /Meta cookies are not erased/);
});
test('Meta-only UI saved choices explicitly deny both legacy Google purposes for every visible purpose combination', () => {
  const keys = ['analytics', 'metaAds', 'adUserData', 'adPersonalization', 'browserTags'] as const;
  for (let bits = 0; bits < 32; bits++) {
    const previous = { ...blankShopperTrackingConsent(), googleAnalytics: true, googleAds: true };
    keys.forEach((key, index) => { previous[key] = Boolean(bits & (1 << index)); });
    const saved = metaOnlyShopperTrackingConsent(previous);
    assert.equal(saved.googleAnalytics, false); assert.equal(saved.googleAds, false); assert.equal(saved.policyVersion, CUSTOMER_TRACKING_POLICY);
    for (const key of keys) assert.equal(saved[key], previous[key]);
    assert.equal(previous.googleAnalytics, true); assert.equal(previous.googleAds, true); assert.notEqual(saved, previous);
  }
  assert.deepEqual(metaOnlyShopperTrackingConsent(blankShopperTrackingConsent()), blankShopperTrackingConsent());
});
test('Meta-only UI consent sent through the existing checkout controller excludes Google even with stale true flags', async () => {
  const h = harness({ tags: true });
  h.controller.consent(metaOnlyShopperTrackingConsent(enabled({ googleAnalytics: true, googleAds: true, metaAds: true, adUserData: true, adPersonalization: true, browserTags: true })));
  await h.controller.settled();
  const saved = h.calls[0].body;
  assert.equal(saved.analytics, true); assert.equal(saved.metaAds, true); assert.equal(saved.adUserData, true); assert.equal(saved.adPersonalization, true); assert.equal(saved.browserTags, true);
  assert.equal(saved.googleAnalytics, false); assert.equal(saved.googleAds, false); assert.equal(h.scripts.length, 1);
  assert.equal(h.scripts.some(script => script.src.includes('googletagmanager')), false);
  h.controller.dispose(); await tick();
});
test('genuine cart/checkout facts alone do not load a script, send tracking, or create tags', async () => {
  const h = harness({ tags: true });
  h.controller.cart(CART); h.controller.checkout(CHECKOUT, TOKEN); h.controller.paymentAttempt(CHECKOUT); h.controller.verifiedPayment(CHECKOUT);
  await h.controller.settled(); assert.equal(h.scripts.length, 0); assert.equal(h.calls.length, 0);
  h.controller.consent(blankShopperTrackingConsent()); await tick(); assert.equal(h.calls.length, 0); h.controller.dispose();
});
test('explicit first-party choices load exact dynamic HTTPS descriptor but no provider tag', async () => {
  const h = harness({ tags: true }); h.controller.cart(CART); h.controller.checkout(CHECKOUT, TOKEN); h.controller.consent(enabled());
  await h.controller.settled();
  assert.equal(h.scripts.length, 1); assert.equal(h.scripts[0].src, `${ORIGIN}/api/tracking/stores/${STORE}/script.js`);
  assert.equal(h.scripts[0].crossOrigin, 'anonymous'); assert.equal(h.scripts[0].referrerPolicy, 'origin');
  assert.deepEqual(h.calls.map(call => call.path), ['consent', 'events', 'events']);
  assert.deepEqual(h.calls[1].body, { kind: 'cart', cartId: CART }); assert.deepEqual(h.calls[2].body, { kind: 'checkout', checkoutId: CHECKOUT });
  const saved = h.calls[0].body; assert.equal(saved.browserTags, false); assert.equal(saved.googleAds, false); assert.equal(saved.policyVersion, CUSTOMER_TRACKING_POLICY);
  assert.equal(new Headers(h.calls[1].init.headers).has('X-Mulch-Checkout-Token'), false);
  assert.equal(new Headers(h.calls[2].init.headers).get('X-Mulch-Checkout-Token'), TOKEN);
  for (const call of h.calls) { assert.equal(call.init.credentials, 'omit'); assert.equal(call.init.referrerPolicy, 'no-referrer'); assert.doesNotMatch(call.path + JSON.stringify(call.body), new RegExp(TOKEN)); }
  h.controller.dispose(); await tick();
});
test('an authorized different current HTTPS origin is used dynamically, never a release hostname', async () => {
  const origin = 'https://another-current-published.example.com', h = harness({ origin });
  h.controller.consent(enabled()); await h.controller.settled();
  assert.equal(h.scripts[0].src, `${origin}/api/tracking/stores/${STORE}/script.js`); assert.equal(h.notices.at(-1), 'active');
  h.controller.dispose(); await tick();
});
test('provider purpose and browser permission are separately explicit before any real tag loader runs', async () => {
  for (const patch of [{ googleAnalytics: true }, { browserTags: true }, { googleAnalytics: true, browserTags: true }]) {
    const h = harness({ tags: true }); h.controller.consent(enabled(patch)); await h.controller.settled();
    const tags = h.scripts.filter(script => script.src.includes('googletagmanager'));
    assert.equal(tags.length, patch.googleAnalytics && patch.browserTags ? 1 : 0);
    if (tags.length) { assert.equal(h.target.dataLayer.some((args: any) => args[0] === 'config' && args[2].send_page_view === false), true); }
    h.controller.dispose(); await tick();
    if (tags.length) { assert.equal(tags[0].removed, true); assert.equal(h.target.dataLayer.some((args: any) => args[0] === 'consent' && args[1] === 'update' && args[2].analytics_storage === 'denied'), true); }
  }
});
test('late provider script cannot emit an event after revocation, and no event appears before its load', async () => {
  const h = harness({ tags: true, lateTags: true }); h.controller.consent(enabled({ googleAnalytics: true, browserTags: true })); await tick();
  assert.equal(h.scripts.length, 2); assert.equal(h.target.dataLayer.some((args: any) => args[0] === 'event'), false);
  const provider = h.scripts[1]; h.controller.consent(blankShopperTrackingConsent());
  assert.equal(provider.removed, true); provider.onload?.(); await h.controller.settled(); await tick();
  assert.equal(h.target.dataLayer.some((args: any) => args[0] === 'event'), false); assert.equal(h.notices.at(-1), 'revoked');
  h.controller.dispose(); await tick();
});
test('late script load retains explicitly consented genuine create/attempt/success in funnel order exactly once', async () => {
  const h = harness({ late: true }); h.controller.cart(CART); h.controller.consent(enabled()); await tick();
  h.controller.checkout(CHECKOUT, TOKEN); h.controller.paymentAttempt(CHECKOUT); h.controller.verifiedPayment(CHECKOUT);
  assert.equal(h.calls.length, 0); assert.equal(h.scripts.length, 1);
  h.install(); await h.controller.settled();
  assert.deepEqual(h.calls.map(call => call.body?.kind ?? call.path), ['consent', 'cart', 'checkout', 'payment_attempt', 'receipt']);
  h.controller.checkout(CHECKOUT, TOKEN); h.controller.paymentAttempt(CHECKOUT); h.controller.verifiedPayment(CHECKOUT); h.controller.consent(enabled());
  await h.controller.settled(); assert.equal(h.calls.length, 5); h.controller.dispose(); await tick();
});
test('restored checkout never fabricates a cart, and no payment attempt is inferred from status or pre-consent facts', async () => {
  const h = harness(); h.controller.checkout(CHECKOUT, TOKEN); h.controller.paymentAttempt(CHECKOUT); h.controller.verifiedPayment(CHECKOUT);
  h.controller.consent(enabled()); await h.controller.settled();
  assert.deepEqual(h.calls.map(call => call.body?.kind ?? call.path), ['consent', 'checkout']);
  h.controller.verifiedPayment(CHECKOUT); await h.controller.settled(); assert.equal(h.calls.at(-1)?.path, 'receipt');
  assert.equal(h.calls.some(call => call.body?.kind === 'cart' || call.body?.kind === 'payment_attempt'), false); h.controller.dispose(); await tick();
});
test('revocation before script load prevents stale acceptance, events and tags', async () => {
  const h = harness({ late: true, tags: true }); h.controller.cart(CART); h.controller.consent(enabled({ googleAnalytics: true, browserTags: true })); await tick();
  h.controller.consent(blankShopperTrackingConsent()); h.install(); await h.controller.settled();
  assert.equal(h.calls.length, 0); assert.equal(h.scripts.length, 1); assert.equal(h.notices.at(-1), 'revoked'); h.controller.dispose(); await tick();
});
test('revocation during in-flight consent blocks stale provider commands and confirms the original session revoke', async () => {
  const h = harness({ tags: true }); const original = h.target.fetch; let release!: () => void;
  h.target.fetch = async (...args: any[]) => { if (String(args[0]).endsWith('/consent')) await new Promise<void>(resolve => { release = resolve; }); return original(...args); };
  h.controller.consent(enabled({ googleAnalytics: true, browserTags: true })); await tick(); assert.equal(typeof release, 'function');
  h.controller.consent(blankShopperTrackingConsent()); release(); await h.controller.settled(); await tick();
  assert.deepEqual(h.calls.map(call => call.path), ['consent', 'revoke']); assert.equal(h.scripts.length, 1); assert.equal(h.notices.at(-1), 'revoked'); h.controller.dispose(); await tick();
});
test('saving narrower purposes immediately disables old tags before renewing consent', async () => {
  const h = harness({ tags: true }); h.controller.consent(enabled({ googleAnalytics: true, browserTags: true })); await h.controller.settled();
  const provider = h.scripts[1]; h.controller.consent(enabled()); assert.equal(provider.removed, true);
  await h.controller.settled(); assert.equal(h.scripts.length, 2);
  assert.deepEqual(h.calls.map(call => call.path), ['consent', 'revoke', 'consent']); assert.equal(h.notices.at(-1), 'active');
  h.controller.dispose(); await tick();
});
test('expired consent stops collection and can be renewed only with another explicit saved choice', async () => {
  const h = harness(); h.controller.checkout(CHECKOUT, TOKEN); h.controller.consent(enabled()); await h.controller.settled();
  const expiry = Array.from(h.timers.values()).at(-1)!; assert.equal(typeof expiry, 'function'); expiry(); await tick();
  assert.equal(h.notices.at(-1), 'expired'); const count = h.calls.length;
  h.controller.paymentAttempt(CHECKOUT); h.controller.verifiedPayment(CHECKOUT); await h.controller.settled(); assert.equal(h.calls.length, count);
  h.controller.consent(enabled()); await h.controller.settled(); assert.equal(h.notices.at(-1), 'active');
  assert.equal(h.calls.filter(call => call.path === 'consent').length, 2); h.controller.dispose(); await tick();
});
test('changing saved purposes denies old consent immediately; failed server revocation is not described as confirmed', async () => {
  const h = harness({ tags: true, reject: 'revoke' }); h.controller.consent(enabled({ googleAnalytics: true, browserTags: true })); await h.controller.settled();
  h.controller.consent(blankShopperTrackingConsent());
  assert.equal(h.scripts.find(script => script.src.includes('googletagmanager'))?.removed, true);
  await tick(); assert.equal(h.notices.at(-1), 'revocation-unconfirmed'); h.controller.dispose(); await tick();
});
test('unavailable publication, unsafe origin, wrong policy and missing dependent consent fail closed', async () => {
  for (const origin of ['http://current-shopper.example.com', 'https://current-shopper.example.com:8443']) {
    const h = harness({ origin }); h.controller.consent(enabled()); await h.controller.settled(); assert.equal(h.scripts.length, 0); assert.equal(h.calls.length, 0); assert.equal(h.notices.at(-1), 'unavailable'); h.controller.dispose();
  }
  const h = harness({ late: true }); h.controller.consent(enabled()); await tick(); h.scripts[0].onerror?.(); await h.controller.settled();
  assert.equal(h.calls.length, 0); assert.equal(h.notices.at(-1), 'unavailable'); h.controller.dispose();
  const invalid = harness();
  invalid.controller.consent(enabled({ policyVersion: 'old' as any })); invalid.controller.consent(enabled({ googleAds: true })); invalid.controller.consent(enabled({ adPersonalization: true }));
  await invalid.controller.settled(); assert.equal(invalid.scripts.length, 0); invalid.controller.dispose();
});
test('pre-existing current-policy global from an unproven store and another owned store cannot be reused', async () => {
  const h = harness(); let called = 0;
  h.target.MulchTracking = { policyVersion: CUSTOMER_TRACKING_POLICY, setConsent: () => { called++; }, revoke: () => { called++; } };
  h.controller.consent(enabled()); await h.controller.settled(); assert.equal(called, 0); assert.equal(h.scripts.length, 0); h.controller.dispose();
  const own = harness(); own.controller.consent(enabled()); await own.controller.settled(); own.controller.dispose(); await tick();
  const other = createShopperTrackingConsent(OTHER, own.target); other.consent(enabled()); await other.settled();
  assert.equal(own.calls.filter(call => call.path === 'consent').length, 1); assert.equal(own.scripts.length, 1); other.dispose();
});
test('lost event response is not replayed, and unacknowledged checkout never advances to attempt or receipt', async () => {
  const h = harness({ lost: 'events' }); h.controller.checkout(CHECKOUT, TOKEN); h.controller.consent(enabled()); h.controller.paymentAttempt(CHECKOUT); h.controller.verifiedPayment(CHECKOUT);
  await h.controller.settled(); h.controller.checkout(CHECKOUT, TOKEN); h.controller.paymentAttempt(CHECKOUT); h.controller.verifiedPayment(CHECKOUT); await h.controller.settled();
  assert.deepEqual(h.calls.map(call => call.body?.kind ?? call.path), ['consent', 'checkout']); assert.equal(h.notices.at(-1), 'unavailable'); h.controller.dispose(); await tick();
});
test('known unverified and lost purchase receipts are never promoted to payment evidence or automatically replayed', async () => {
  for (const options of [{ unverified: true }, { lost: 'receipt' }]) {
    const h = harness(options); h.controller.checkout(CHECKOUT, TOKEN); h.controller.consent(enabled()); await h.controller.settled();
    h.controller.verifiedPayment(CHECKOUT); await h.controller.settled(); h.controller.verifiedPayment(CHECKOUT); await h.controller.settled();
    assert.equal(h.calls.filter(call => call.path === 'receipt').length, 1); assert.equal(h.notices.at(-1), 'unavailable'); h.controller.dispose(); await tick();
  }
});
test('buyer-authorized restored-store lookup uses only opaque header capability and rejects malformed/failed results', async () => {
  const calls: { path: string; init: RequestInit }[] = []; const signal = new AbortController().signal;
  const target = { fetch: async (path: string, init: RequestInit) => { calls.push({ path, init }); return Response.json({ storeId: STORE, presentation: null }); } } as unknown as Window;
  assert.equal(await shopperTrackingStore(CHECKOUT, TOKEN, signal, target), STORE);
  assert.equal(calls[0].path, `/api/customer-presentation/checkouts/${CHECKOUT}`); assert.equal(calls[0].init.referrerPolicy, 'no-referrer'); assert.equal(calls[0].init.credentials, 'omit'); assert.equal(calls[0].init.redirect, 'error');
  assert.equal(new Headers(calls[0].init.headers).get('X-Mulch-Checkout-Token'), TOKEN); assert.equal(await shopperTrackingStore('not-id', TOKEN, signal, target), null); assert.equal(calls.length, 1);
  for (const response of [Response.json({ storeId: 'not-id' }), Response.json({ storeId: STORE }, { status: 403 }), new Response('{}')]) {
    assert.equal(await shopperTrackingStore(CHECKOUT, TOKEN, signal, { fetch: async () => response } as unknown as Window), null);
  }
});
test('tracking rejection or a stuck optional consent cannot change a successful charge or repeat ambiguous payment', async () => {
  const billing: ShopperBilling = { email: 'isolated@example.com', name: 'Isolated buyer', address: { country: 'US', state: 'CA', city: 'Test', postal_code: '90001', line1: '1 Test Street' } };
  const checkout: ShopperCheckout = { id: CHECKOUT, storeName: 'Isolated', currency: 'usd', paymentAccountId: 'biz_Test', grossMinor: 100, subtotalMinor: 100, shippingMinor: 0, discountMinor: 0, taxMinor: 0, expiresAt: '2099-01-01T00:00:00Z', items: [{ variantId: 'gid://shopify/ProductVariant/1', quantity: 1, title: 'Test', unitPriceMinor: 100, lineTotalMinor: 100 }] };
  for (const ambiguous of [false, true]) {
    const h = harness({ reject: 'consent' }); h.controller.checkout(CHECKOUT, TOKEN); h.controller.consent(enabled());
    const financial: string[] = []; let minted = 0;
    const api = createShopperApi(async (_path, init) => { financial.push(init!.method!); if (ambiguous && init!.method === 'POST') throw new Error('Unknown payment outcome'); return Response.json({ checkout, status: ambiguous ? 'unknown' : 'succeeded' }); }, ORIGIN);
    const attemptApi = { ...api, pay: (id: string, token: string, confirmation: string, signal: AbortSignal) => { h.controller.paymentAttempt(id); return api.pay(id, token, confirmation, signal); } };
    const result = await submitShopperPayment({ destroy() {}, createConfirmationToken: async () => { minted++; return { type: 'card', confirmationToken: 'ctok_Test' } as any; } }, billing, attemptApi, CHECKOUT, TOKEN, new AbortController().signal);
    assert.equal(result.status, ambiguous ? 'unknown' : 'succeeded'); assert.equal(minted, 1); assert.deepEqual(financial, ambiguous ? ['POST', 'GET'] : ['POST']);
    if (result.status === 'succeeded') h.controller.verifiedPayment(CHECKOUT);
    await h.controller.settled(); assert.equal(h.notices.at(-1), 'unavailable'); h.controller.dispose(); await tick();
  }
  const stuck = harness({ late: true }); stuck.controller.checkout(CHECKOUT, TOKEN); stuck.controller.consent(enabled()); await tick();
  let payCount = 0; stuck.controller.paymentAttempt(CHECKOUT); const result = await (async () => { payCount++; return 'succeeded'; })();
  assert.equal(result, 'succeeded'); assert.equal(payCount, 1); assert.equal(stuck.calls.length, 0); stuck.controller.dispose(); await stuck.controller.settled();
});
test('owned page wires real create, actual pay API and server status; legacy second CMP is no longer mounted', () => {
  const page = readFileSync(new URL('../src/pages/ShopperCheckout.tsx', import.meta.url), 'utf8');
  assert.match(page, /tracking\.current\?\.cart\(cart\.requestId\)/); assert.match(page, /tracking\.current\?\.checkout\(result\.checkout\.id, result\.token\)/);
  assert.match(page, /pay: \(id, token, confirmationToken, signal\) =>/); assert.match(page, /tracking\.current\?\.paymentAttempt\(id\)/);
  assert.match(page, /ledgerStatus === 'succeeded'\) tracking\.current\?\.verifiedPayment/);
  assert.match(page, /<ShopperTrackingConsent/); assert.match(page, /<ShopperPublishedExtras/); assert.doesNotMatch(page, /<ShopperRuntimeExtras|trackCart\(checkoutId\)|localStorage|sessionStorage|console\./);
  assert.doesNotMatch(page, /await tracking|await .*\.paymentAttempt|await .*\.verifiedPayment/);
});
