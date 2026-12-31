import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { renderToStaticMarkup } from 'react-dom/server';
import { contentSecurityPolicy, SDK_URL } from '@whop/elements';
import type { WhopConstructor } from '@whop/elements';
import { createShopperApi, continueShopperPayment, mountShopperCard, parseShopperCart, parseShopperRoute, parseShopperToken, shopperStatusCopy, shopperStoreEnabled, submitShopperPayment, validateShopperCheckoutUrl } from '../src/lib/shopper-checkout';
import type { ShopperBilling, ShopperCheckout, ShopperRead, WhopLoader } from '../src/lib/shopper-checkout';
import { ShopperBlocked, ShopperCheckoutPage, ShopperSummary } from '../src/pages/ShopperCheckout';

const storeId = '7d9bb50f-3ca4-4d40-8138-c2471d0b1989';
const checkoutId = 'a6aa526d-0f6d-4c82-9b0b-c725a5ef2f08';
const requestId = 'c3b85d88-cd37-4b24-8f93-b65ffb2ea0c6';
const token = 'test_scoped_checkout_token_123456';
const origin = 'https://shopper-app.example.test';
const cart = { requestId, items: [{ variantId: 'gid://shopify/ProductVariant/123', quantity: 2 }] };
const billing: ShopperBilling = { email: 'buyer@example.test', name: 'Test Buyer', address: { country: 'US', state: 'CA', postal_code: '94110', city: 'San Francisco', line1: '123 Test Street' } };
const checkout: ShopperCheckout = { id: checkoutId, storeName: 'Test-only store', currency: 'usd', paymentAccountId: 'biz_TestChild', grossMinor: 2500, subtotalMinor: 2000, discountMinor: 0, shippingMinor: 300, taxMinor: 200,
  items: [{ ...cart.items[0], title: 'Test product', unitPriceMinor: 1000, lineTotalMinor: 2000 }], expiresAt: '2099-12-06T20:00:00.000Z' };
const encodeCart = (value: unknown) => '#cart=' + Buffer.from(JSON.stringify(value)).toString('base64url');
const json = (value: unknown, responseStatus = 200) => new Response(JSON.stringify(value), { status: responseStatus, headers: { 'Content-Type': 'application/json' } });
const ledger = (status: ShopperRead['status'] = 'prepared'): ShopperRead => ({ checkout, status });

test('only the two exact UUID shopper routes bypass merchant initialization', () => {
  assert.deepEqual(parseShopperRoute(`/checkout/store/${storeId}`), { kind: 'store', id: storeId });
  assert.deepEqual(parseShopperRoute(`/checkout/shopper/${checkoutId}`), { kind: 'shopper', id: checkoutId });
  for (const path of ['/dashboard', '/checkout', '/checkout/store/not-a-uuid', `/checkout/store/${storeId}/`, `/checkout/store/${storeId}/extra`, `/checkout/shopper/${checkoutId}?status=succeeded`, '/checkout/store/00000000-0000-0000-0000-000000000000']) assert.equal(parseShopperRoute(path), null, path);
  const main = readFileSync(new URL('../src/main.tsx', import.meta.url), 'utf8');
  assert.match(main, /if \(parseShopperRoute\(path\)\)/); assert.match(main, /import\('\.\/pages\/ShopperCheckout'\)/);
  assert.match(main, /else \{\s*void import\('\.\/App'\)/); assert.match(main, /appRoot\.render\(<App \/>\)/);
  assert.doesNotMatch(main, /import \{ App \}|\/api\/session|localStorage|public-config/);
});
test('source fragment accepts only request UUID, unique variant GIDs and bounded quantities; no price or PII trust', () => {
  assert.deepEqual(parseShopperCart(encodeCart(cart)), cart);
  for (const bad of [{ ...cart, grossMinor: 1 }, { ...cart, email: billing.email }, { ...cart, requestId: 'x' }, { ...cart, items: [] }, { ...cart, items: [...cart.items, ...cart.items] },
    { ...cart, items: [{ ...cart.items[0], quantity: 21 }] }, { ...cart, items: [{ ...cart.items[0], quantity: 0 }] }, { ...cart, items: [{ ...cart.items[0], quantity: 1.5 }] },
    { ...cart, items: [{ ...cart.items[0], amount: 1 }] }, { ...cart, items: [{ variantId: 'biz_Private', quantity: 1 }] }, { ...cart, items: [{ variantId: 'https://evil.example/checkout', quantity: 1 }] },
    { ...cart, items: Array.from({ length: 11 }, (_, i) => ({ variantId: `gid://shopify/ProductVariant/${i + 1}`, quantity: 1 })) }]) assert.throws(() => parseShopperCart(encodeCart(bad)));
  for (const fragment of ['', '#cart=!', '#cart=e30&url=https://evil.example', '#cart=' + 'a'.repeat(4097)]) assert.throws(() => parseShopperCart(fragment));
});
test('checkout tokens stay fragment-only and return URL cannot change origin, scope or credential', () => {
  assert.equal(parseShopperToken(`#token=${token}`), token);
  assert.equal(validateShopperCheckoutUrl(`${origin}/checkout/shopper/${checkoutId}#token=${token}`, checkoutId, token, origin), `${origin}/checkout/shopper/${checkoutId}#token=${token}`);
  for (const url of [`https://evil.example/checkout/shopper/${checkoutId}#token=${token}`, `${origin}/checkout/shopper/${storeId}#token=${token}`, `${origin}/checkout/shopper/${checkoutId}?token=${token}`, `${origin}/checkout/shopper/${checkoutId}#token=wrong_wrong_wrong`, `${origin}/checkout/shopper/${checkoutId}?client_secret=private#token=${token}`]) assert.throws(() => validateShopperCheckoutUrl(url, checkoutId, token, origin));
  assert.throws(() => parseShopperToken(`?token=${token}`));
});
test('shopper API sends JSON only, omits merchant credentials/CSRF, and only uses scoped token headers', async () => {
  const calls: { path: string; init: RequestInit }[] = [];
  const fetcher = async (path: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ path: String(path), init: init! });
    if (String(path).endsWith('/checkouts')) return json({ checkout, token, checkoutUrl: `${origin}/checkout/shopper/${checkoutId}#token=${token}` });
    if (String(path).includes('/api/shopper/checkouts/')) return json(ledger());
    return json({ storeName: checkout.storeName, sourceImplemented: true, paymentsEnabled: true, schemaReady: true });
  };
  const api = createShopperApi(fetcher, origin), signal = new AbortController().signal;
  assert.equal(shopperStoreEnabled(await api.store(storeId, signal)), true);
  const created = await api.create(storeId, cart, billing, billing.address, undefined, signal);
  assert.equal(created.checkout.grossMinor, 2500);
  await api.read(checkoutId, token, signal); await api.pay(checkoutId, token, 'ctok_TestCardToken', signal);
  for (const call of calls) {
    assert.match(call.path, /^\/api\/shopper\//); assert.equal(call.init.credentials, 'omit'); assert.equal(call.init.redirect, 'error'); assert.equal(call.init.cache, 'no-store'); assert.equal(call.init.signal, signal);
    assert.doesNotMatch(JSON.stringify(call.init.headers), /csrf|authorization|cookie/i); assert.doesNotMatch(call.path, /token|client_secret/);
  }
  assert.equal(new Headers(calls[0].init.headers).has('X-Mulch-Checkout-Token'), false);
  assert.deepEqual(JSON.parse(String(calls[1].init.body)), { ...cart, billing, shippingAddress: billing.address });
  assert.equal(new Headers(calls[1].init.headers).get('Content-Type'), 'application/json');
  assert.equal(new Headers(calls[2].init.headers).get('X-Mulch-Checkout-Token'), token);
  assert.deepEqual(JSON.parse(String(calls[3].init.body)), { confirmationToken: 'ctok_TestCardToken' });
});
test('malformed amount, foreign checkout ID, currency and response URL fail closed before SDK', async () => {
  for (const bad of [{ ...checkout, grossMinor: 25.5 }, { ...checkout, grossMinor: '2500' }, { ...checkout, grossMinor: 0 }, { ...checkout, currency: 'eur' }, { ...checkout, id: storeId }, { ...checkout, paymentAccountId: 'sk_private' }]) {
    const api = createShopperApi(async () => json({ checkout: bad, status: 'prepared' }), origin);
    await assert.rejects(api.read(checkoutId, token, new AbortController().signal));
  }
  const api = createShopperApi(async () => json({ checkout, token, checkoutUrl: `https://evil.example/checkout/shopper/${checkoutId}#token=${token}` }), origin);
  await assert.rejects(api.create(storeId, cart, billing, billing.address, undefined, new AbortController().signal));
});
test('blocked/empty shopper rendering has no form, charge control, SDK iframe or merchant auth initialization', () => {
  assert.equal(shopperStoreEnabled(null), false);
  for (const flag of ['sourceImplemented', 'paymentsEnabled', 'schemaReady']) {
    const store = { storeName: 'Configure this merchant', sourceImplemented: true, paymentsEnabled: true, schemaReady: true, [flag]: false, message: 'Merchant configuration required.' };
    assert.equal(shopperStoreEnabled(store), false);
    const html = renderToStaticMarkup(<ShopperBlocked store={store} />);
    assert.match(html, /Merchant configuration required/); assert.match(html, /No payment fields have been loaded/); assert.doesNotMatch(html, /<form|<iframe|<button|card details/i);
  }
  const html = renderToStaticMarkup(<ShopperCheckoutPage />);
  assert.match(html, /Checking merchant checkout availability/); assert.doesNotMatch(html, /<form|<iframe|nav-rail|subscription|Sign in/i);
  const summary = renderToStaticMarkup(<ShopperSummary checkout={checkout} />);
  assert.match(summary, /\$25\.00/); assert.match(summary, /not added to your total/); assert.doesNotMatch(summary, /Buyer fee|Fee surcharge/);
});
function fakeSdk() {
  let destroyed = 0, minted = 0;
  let groupConfig: unknown, globalConfig: unknown, details: unknown, action: unknown;
  const options = new Map<string, Record<string, (...args: any[]) => void>>();
  const mounts: string[] = [];
  const constructor = ((config: unknown) => {
    globalConfig = config;
    return { payments: { create: (config: unknown) => {
      groupConfig = config;
      return { create: (name: string, callbacks: Record<string, (...args: any[]) => void>) => {
        options.set(name, callbacks);
        return { mount: () => { mounts.push(name); }, destroy: () => { throw new Error('Group destroy owns element cleanup'); } };
      }, destroy: () => { destroyed++; }, createConfirmationToken: async (input: unknown) => { minted++; details = input; return { confirmationToken: 'ctok_TestCardToken', type: 'card' }; } };
    }, handleNextAction: async (input: unknown) => { action = input; return { status: 'succeeded', redirected: false, lastPaymentError: null }; } } };
  }) as unknown as WhopConstructor;
  const loader: WhopLoader = async () => constructor;
  return { loader, constructor, options, mounts, get destroyed() { return destroyed; }, get minted() { return minted; }, get groupConfig() { return groupConfig; }, get globalConfig() { return globalConfig; }, get details() { return details; }, get action() { return action; } };
}
test('declared vanilla SDK uses exact gross/card-only configuration, mandatory branding, complete callbacks and group destroy', async () => {
  const sdk = fakeSdk(), controller = new AbortController();
  const completed: boolean[] = []; let ready = 0, errors = 0;
  const mounted = await mountShopperCard(checkout, `${origin}/checkout/shopper/${checkoutId}#token=${token}`, { card: {} as HTMLElement, branding: {} as HTMLElement },
    { onComplete: value => completed.push(value), onReady: () => ready++, onError: () => errors++ }, controller.signal, sdk.loader);
  assert.deepEqual(sdk.globalConfig, { environment: 'production' });
  assert.deepEqual(sdk.groupConfig, { accountId: 'biz_TestChild', mode: 'payment', currency: 'usd', amount: 2500, returnUrl: `${origin}/checkout/shopper/${checkoutId}#token=${token}`, paymentMethodConfiguration: { enabled: ['card'], disabled: ['shop_pay'], include_platform_defaults: false } });
  assert.deepEqual(sdk.mounts, ['branding', 'card']);
  sdk.options.get('card')!.onReady(); assert.equal(ready, 0); sdk.options.get('branding')!.onReady(); assert.equal(ready, 1);
  sdk.options.get('card')!.onChange({ complete: false }); sdk.options.get('card')!.onChange({ complete: true }); assert.deepEqual(completed, [false, true]);
  sdk.options.get('card')!.onError(); assert.equal(errors, 1);
  await mounted.createConfirmationToken({ billingDetails: billing }); assert.deepEqual(sdk.details, { billingDetails: billing });
  controller.abort(); assert.equal(sdk.destroyed, 1); sdk.options.get('card')!.onChange({ complete: true }); assert.deepEqual(completed, [false, true]);
  mounted.destroy(); assert.ok(sdk.destroyed >= 1);
});
test('opt-in expressWalletsEnabled mounts Whop payment element with apple_pay and google_pay while keeping shop_pay disabled', async () => {
  const sdk = fakeSdk(), controller = new AbortController();
  const walletCheckout = { ...checkout, expressWalletsEnabled: true };
  const mounted = await mountShopperCard(walletCheckout, `${origin}/checkout/shopper/${checkoutId}#token=${token}`, { card: {} as HTMLElement, branding: {} as HTMLElement },
    { onComplete() {}, onReady() {}, onError() {} }, controller.signal, sdk.loader);
  assert.deepEqual(sdk.groupConfig, { accountId: 'biz_TestChild', mode: 'payment', currency: 'usd', amount: 2500, returnUrl: `${origin}/checkout/shopper/${checkoutId}#token=${token}`, paymentMethodConfiguration: { enabled: ['card', 'apple_pay', 'google_pay'], disabled: ['shop_pay'], include_platform_defaults: false } });
  assert.deepEqual(sdk.mounts, ['branding', 'payment']);
  const api = createShopperApi(async () => json(ledger('succeeded')), origin);
  const appleCard = { createConfirmationToken: async () => ({ type: 'apple_pay', confirmationToken: 'ctok_ApplePay1' }), destroy() {} };
  const paid = await submitShopperPayment(appleCard, billing, api, checkoutId, token, controller.signal, true);
  assert.equal(paid.status, 'succeeded');
  const shopPayCard = { createConfirmationToken: async () => ({ type: 'shop_pay', confirmationToken: 'ctok_ShopPay1' }), destroy() {} };
  await assert.rejects(() => submitShopperPayment(shopPayCard, billing, api, checkoutId, token, controller.signal, true), (err: unknown) => err instanceof Error && err.name === 'ShopperError' && (err as { submitted?: boolean }).submitted === false);
  await assert.rejects(() => submitShopperPayment(appleCard, billing, api, checkoutId, token, controller.signal, false), (err: unknown) => err instanceof Error && err.name === 'ShopperError' && (err as { submitted?: boolean }).submitted === false);
  mounted.destroy();
});
test('stale/aborted SDK loads never construct a payment group or mount card fields', async () => {
  const sdk = fakeSdk(), controller = new AbortController(); let release!: (value: WhopConstructor) => void;
  const loader: WhopLoader = () => new Promise(resolve => { release = resolve; });
  const promise = mountShopperCard(checkout, origin, { card: {} as HTMLElement, branding: {} as HTMLElement }, { onComplete() {}, onReady() {}, onError() {} }, controller.signal, loader);
  controller.abort(); release(sdk.constructor); await assert.rejects(promise, { name: 'AbortError' }); assert.equal(sdk.groupConfig, undefined); assert.deepEqual(sdk.mounts, []);
});
test('unknown confirmation response performs exactly one token mint, one pay POST and a scoped ledger GET, never an automatic retry', async () => {
  const sdk = fakeSdk(), signal = new AbortController().signal;
  const mounted = await mountShopperCard(checkout, origin, { card: {} as HTMLElement, branding: {} as HTMLElement }, { onComplete() {}, onReady() {}, onError() {} }, signal, sdk.loader);
  const calls: string[] = [];
  const api = createShopperApi(async (path, init) => { calls.push(String(init!.method)); if (init!.method === 'POST') throw new Error('Ambiguous provider response'); return json(ledger('unknown')); }, origin);
  const result = await submitShopperPayment(mounted, billing, api, checkoutId, token, signal);
  assert.equal(result.status, 'unknown'); assert.equal(sdk.minted, 1); assert.deepEqual(calls, ['POST', 'GET']);
});
test('invalid card details rejected by SDK surface a clear pre-submission error without calling pay or read', async () => {
  const signal = new AbortController().signal;
  const calls: string[] = [];
  const api = createShopperApi(async (_path, init) => { calls.push(String(init!.method)); return json(ledger('prepared')); }, origin);
  const badCard = { createConfirmationToken: async () => { throw new Error('Your card security code is invalid.'); }, destroy() {} };
  await assert.rejects(
    () => submitShopperPayment(badCard, billing, api, checkoutId, token, signal),
    (err: unknown) => err instanceof Error && err.name === 'ShopperError' && (err as { submitted?: boolean }).submitted === false && /security code is invalid/i.test(err.message),
  );
  assert.deepEqual(calls, []);
});
test('server 409 rejection with prepared ledger surfaces paymentRejected and safe inline error message', async () => {
  const sdk = fakeSdk(), signal = new AbortController().signal;
  const mounted = await mountShopperCard(checkout, origin, { card: {} as HTMLElement, branding: {} as HTMLElement }, { onComplete() {}, onReady() {}, onError() {} }, signal, sdk.loader);
  const calls: string[] = [];
  const api = createShopperApi(async (_path, init) => {
    calls.push(String(init!.method));
    if (init!.method === 'POST') return json({ error: 'store_busy', message: 'Another payment is unresolved.' }, 409);
    return json(ledger('prepared'));
  }, origin);
  const result = await submitShopperPayment(mounted, billing, api, checkoutId, token, signal);
  assert.equal(result.status, 'prepared');
  assert.equal(result.paymentRejected, true);
  assert.match(result.message || '', /being reconciled|contact the merchant/i);
  assert.deepEqual(calls, ['POST', 'GET']);
});
test('global handleNextAction uses backend clientSecret and its succeeded callback is not ledger success', async () => {
  const sdk = fakeSdk();
  const result = await continueShopperPayment('test_in_memory_backend_client_secret', new AbortController().signal, sdk.loader);
  assert.equal(result, undefined); assert.deepEqual(sdk.action, { clientSecret: 'test_in_memory_backend_client_secret' }); assert.equal(sdk.groupConfig, undefined);
  assert.equal(shopperStatusCopy('succeeded'), 'Payment and Mulch fee verified. Shopify order synchronization is separate/pending.');
  assert.match(shopperStatusCopy('unknown'), /Do not pay again/);
  const page = readFileSync(new URL('../src/pages/ShopperCheckout.tsx', import.meta.url), 'utf8');
  assert.match(page, /prepared' && !session.billing/); assert.match(page, /payStarted.current = true/);
  assert.doesNotMatch(page, /localStorage|sessionStorage|console\.|URLSearchParams|\/api\/session|\/api\/access|csrf/i);
});
test('official installed card-only CSP contains no invented provider origins or wallet resources', () => {
  assert.equal(SDK_URL, 'https://cdn.whop.com/elements/amber/elements.js');
  assert.deepEqual(contentSecurityPolicy({ environment: 'production', wallets: false, bankConnections: false }).directives,
    { 'frame-src': ['https://cdn.whop.com'], 'script-src': ['https://cdn.whop.com', 'https://t.whop.tw'], 'connect-src': ['https://api.whop.com', 'https://t.whop.tw'], 'img-src': [] });
});
test('manual storefront connector is explicitly scoped, reads cart only and never mutates native checkout or falls through on error', () => {
  const script = readFileSync(new URL('../../storefront/assets/mulch-shopper-checkout.js', import.meta.url), 'utf8');
  const liquid = readFileSync(new URL('../../storefront/snippets/mulch-shopper-checkout.liquid', import.meta.url), 'utf8');
  assert.match(script, /fetch\('\/cart\.js'/); assert.match(script, /crypto.randomUUID/); assert.match(script, /event.preventDefault\(\); event.stopImmediatePropagation/);
  assert.match(script, /cart.currency !== 'USD'/); assert.match(script, /selling_plan_allocation/); assert.match(script, /bundle_components/); assert.match(script, /line_level_discount_allocations/);
  assert.match(script, /const payload = \{ requestId: window.crypto.randomUUID\(\), items \}/); assert.match(script, /catch \{ fail\(wrapper\); \}/);
  assert.doesNotMatch(script, /cart\/update|cart\/change|localStorage|sessionStorage|console\.|\/api\/shopper|apiKey|clientSecret/);
  assert.match(liquid, /MANUAL INSTALLATION ONLY/); assert.match(liquid, /\[data-mulch-shopper-checkout\] shopify-accelerated-checkout/);
});
test('connector execution forwards only verified source IDs/quantities and blocks unsupported carts without native navigation', async () => {
  const script = readFileSync(new URL('../../storefront/assets/mulch-shopper-checkout.js', import.meta.url), 'utf8');
  const baseCart = { currency: 'USD', total_discount: 0, cart_level_discount_applications: [], items: [{ variant_id: 123, quantity: 2, price: 1000, final_price: 1000, original_price: 1000,
    line_price: 2000, final_line_price: 2000, original_line_price: 2000, total_discount: 0, properties: {}, line_level_discount_allocations: [], discounts: [] }] };
  async function exercise(value: unknown, appOrigin = origin) {
    const handlers = new Map<string, (event: any) => void>(), navigations: string[] = [], calls: any[] = [];
    const message = { hidden: false, textContent: '' };
    let wrapper: any;
    class FakeElement {
      disabled = true; type = 'button';
      closest(selector: string) { return selector === '[data-mulch-shopper-checkout]' ? wrapper : this; }
    }
    class FakeForm extends FakeElement {}
    const button = new FakeElement();
    wrapper = { dataset: { mulchAppOrigin: appOrigin, mulchStoreId: storeId, mulchCartFormId: 'cart' }, querySelector: () => message, querySelectorAll: () => [button] };
    runInNewContext(script, { URL, AbortController, Element: FakeElement, HTMLFormElement: FakeForm,
      MutationObserver: class { observe() {} }, setTimeout, clearTimeout, btoa,
      window: { crypto: { randomUUID: () => requestId }, location: { assign: (url: string) => navigations.push(url) } },
      document: { querySelectorAll: () => [wrapper], documentElement: {}, addEventListener: (name: string, handler: (event: any) => void) => handlers.set(name, handler) },
      fetch: async (path: string, init: RequestInit) => { calls.push({ path, init }); return json(value); } });
    let prevented = 0, stopped = 0;
    if (!button.disabled) handlers.get('click')!({ target: button, preventDefault: () => prevented++, stopImmediatePropagation: () => stopped++ });
    await new Promise(resolve => setTimeout(resolve, 10));
    return { navigations, calls, message, prevented, stopped, button };
  }
  const success = await exercise(baseCart);
  assert.equal(success.prevented, 1); assert.equal(success.stopped, 1); assert.equal(success.calls.length, 1);
  assert.equal(success.calls[0].path, '/cart.js'); assert.equal(success.calls[0].init.method, 'GET'); assert.equal(success.calls[0].init.credentials, 'same-origin');
  const destination = new URL(success.navigations[0]); assert.equal(destination.origin, origin); assert.equal(destination.pathname, `/checkout/store/${storeId}`);
  assert.deepEqual(parseShopperCart(destination.hash), cart); assert.equal(destination.search, '');
  const unsupported = [{ ...baseCart, currency: 'EUR' }, { ...baseCart, total_discount: 1 }, { ...baseCart, items: [{ ...baseCart.items[0], selling_plan_allocation: {} }] },
    { ...baseCart, items: [{ ...baseCart.items[0], item_components: [{}] }] }, { ...baseCart, items: [{ ...baseCart.items[0], line_level_discount_allocations: [{}] }] },
    { ...baseCart, items: [{ ...baseCart.items[0], final_price: 900 }] }, { ...baseCart, items: [...baseCart.items, ...baseCart.items] }];
  for (const value of unsupported) {
    const result = await exercise(value); assert.equal(result.prevented, 1); assert.equal(result.navigations.length, 0); assert.equal(result.message.hidden, false);
    assert.match(result.message.textContent, /Please contact the merchant/); assert.equal(result.button.disabled, true);
  }
  const unconfigured = await exercise(baseCart, 'https://example.test/arbitrary/path');
  assert.equal(unconfigured.calls.length, 0); assert.equal(unconfigured.navigations.length, 0); assert.equal(unconfigured.button.disabled, true);
  const liquid = readFileSync(new URL('../../storefront/snippets/mulch-shopper-checkout.liquid', import.meta.url), 'utf8');
  assert.match(liquid, /type="button" name="checkout" data-mulch-checkout-button disabled/);
});
