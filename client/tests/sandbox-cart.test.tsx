import * as React from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Requester } from '../src/lib/api';
import type { Store } from '../src/types';
import {
  CART_POLL_LIMIT_MS, CART_VIEW_INTERVAL_MS, captureSandboxCartToken, isSandboxCartQuote, isSandboxCartToken,
  isSandboxCartView, requestSandboxCartBuyer, safeSandboxCartCustomerUrl, safeSandboxCheckoutUrl,
  sandboxCartAmount, sandboxCartCanPay, sandboxCartIdFromPath, sandboxCartQuoteInput,
  sandboxCartPaymentNotStarted, sandboxCartPaymentTarget, sandboxCartQuoteUsable, sandboxCartShouldPoll, sandboxCartTokenKey,
} from '../src/lib/sandbox-cart';
import type { SandboxCartCatalog, SandboxCartQuote, SandboxCartQuoteInput, SandboxCartStatus, SandboxCartView } from '../src/lib/sandbox-cart';
import { SandboxCartBuilder, SandboxCartBuilderPanel, SandboxCartCustomer, SandboxCartCustomerPanel, SandboxCartCustomerQuoteEditor } from '../src/pages/SandboxCartCheckout';

// Synthetic fixtures only. Never use a real customer token, account or provider.
const origin = 'https://mulch-merchant-dashboard-sandbox.onrender.com';
const token = 't'.repeat(43);
const variantId = 'gid://shopify/ProductVariant/101';
const store: Store = { id: 'fixture-store', name: 'Fixture store', shopDomain: 'fixture.myshopify.com', country: 'US',
  plan: 'standard', planStatus: 'active', readiness: { shopify: 'unconnected', payments: 'unconnected', storeReview: 'pending', consent: false },
  lifetimeGrossMinor: '0', earnedBasisPoints: 280 };
const catalog: SandboxCartCatalog = { variants: [{ variantId, productId: 'gid://shopify/Product/100', title: 'Fixture native product',
  variantTitle: 'Fixture variant', price: '12.50', currencyCode: 'USD', requiresShipping: true, taxable: true }], truncated: false };
const cart: SandboxCartQuoteInput = { lines: [{ variantId, quantity: 2 }], discountCodes: [], destination: null, shippingRateHandle: null };
const quote: SandboxCartQuote = { id: 'fixture-quote', expiresAt: '2099-01-01T00:00:00Z', ready: true, version: 1, currencyCode: 'USD',
  subtotal: '25.00', shipping: '4.00', tax: '2.00', total: '28.00', totalDiscounts: '3.00',
  lines: [{ variantId, quantity: 2, title: 'Fixture native product', variantTitle: 'Fixture variant', lineTotal: '25.00' }],
  shippingOptions: [{ handle: 'fixture-rate', title: 'Native test rate', price: '4.00' }], shippingLine: { title: 'Native test rate', price: '4.00' } };
const status: SandboxCartStatus = { enabled: true, configured: true, quoteReady: true, requiredScope: 'write_draft_orders', attempts: [] };
const view: SandboxCartView = { id: 'fixture-cart', state: 'draft', quote, cart };
const noop = () => {};
function builder(overrides: Partial<React.ComponentProps<typeof SandboxCartBuilderPanel>> = {}) {
  return renderToStaticMarkup(<SandboxCartBuilderPanel status={status} quote={quote} onQuote={noop} onCreate={noop} onRefresh={noop} {...overrides} />);
}
function customer(overrides: Partial<React.ComponentProps<typeof SandboxCartCustomerPanel>> = {}) {
  return renderToStaticMarkup(<SandboxCartCustomerPanel view={view} hasToken onRefresh={noop} onPay={noop} {...overrides} />);
}
function button(html: string, label: string) {
  const found = html.match(new RegExp(`<button[^>]*>${label}</button>`));
  assert.ok(found, `Missing button ${label}`); return found[0];
}

test('runtime SSR does not call APIs or create/pay on mount', () => {
  const api: Requester = async () => { assert.fail('SSR must not make a request'); };
  const html = renderToStaticMarkup(<SandboxCartBuilder store={store} csrf="fixture-csrf" api={api} />);
  assert.match(html, /Loading server readiness/);
  assert.match(button(html, 'Create customer test link'), /disabled/);
  assert.match(renderToStaticMarkup(<SandboxCartCustomer id="fixture-cart" />), /capability is missing or invalid/);
  assert.match(renderToStaticMarkup(<SandboxCartCustomer />), /path is not valid/);
});

test('customer URL guard accepts only exact own checkout path, origin and fragment', () => {
  const path = `/checkout/sandbox/fixture-cart#token=${token}`;
  assert.equal(safeSandboxCartCustomerUrl(path, origin, 'fixture-cart'), path);
  assert.equal(safeSandboxCartCustomerUrl(`${origin}${path}`, origin, 'fixture-cart'), `${origin}${path}`);
  assert.equal(safeSandboxCartCustomerUrl(`https://fixture.test${path}`, 'https://fixture.test', 'fixture-cart'), `https://fixture.test${path}`);
  for (const value of [undefined, '', '//evil.test' + path, 'https://evil.test' + path, origin + ':443' + path,
    origin + '.' + path, 'https://user@mulch-merchant-dashboard-sandbox.onrender.com' + path,
    origin + '/a/../' + path.slice(1), origin + path.replace('fixture-cart', '%66ixture-cart'),
    origin + path.replace('#', '?token=other#'), origin + path + '&x=1', origin + path + ' ',
    origin + path.replace(token, token.slice(1)), origin + path.replace('fixture-cart', 'other-cart')]) {
    assert.equal(safeSandboxCartCustomerUrl(value, origin, 'fixture-cart'), null, String(value));
  }
});

test('token and route shape are exact, with no query token or path traversal accepted', () => {
  assert.ok(isSandboxCartToken(token));
  for (const value of [null, '', token.slice(1), token + 'x', 'a'.repeat(42) + '=', 'a'.repeat(42) + '/']) assert.equal(isSandboxCartToken(value), false);
  assert.equal(sandboxCartIdFromPath('/checkout/sandbox/fixture-cart'), 'fixture-cart');
  for (const path of ['/checkout/sandbox/../x', '/checkout/sandbox/x?token=bad', '/checkout/sandbox/%78', '/dashboard']) assert.equal(sandboxCartIdFromPath(path), null);
});

test('capture strips fragment before storing token only per own session ID and can recover a same-tab return', () => {
  const events: string[] = [], data = new Map<string, string>();
  const location = { hash: `#token=${token}`, pathname: '/checkout/sandbox/fixture-cart' };
  const env = { location, history: { replaceState: (_data: unknown, _title: string, path?: string | URL | null) => {
    assert.equal(path, location.pathname); events.push('strip'); location.hash = '';
  } }, storage: { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => {
    assert.equal(events[0], 'strip'); events.push('store'); data.set(key, value);
  }, removeItem: (key: string) => { data.delete(key); } } };
  assert.deepEqual(captureSandboxCartToken('fixture-cart', env), { token, persistent: true });
  assert.equal(data.get(sandboxCartTokenKey('fixture-cart')), token);
  assert.equal(captureSandboxCartToken('fixture-cart', env).token, token);
  assert.equal(captureSandboxCartToken('other-cart', env).token, null, 'Another ID must never receive this token');
  location.hash = '#token=bad';
  assert.equal(captureSandboxCartToken('fixture-cart', env).token, null);
  assert.equal(data.has(sandboxCartTokenKey('fixture-cart')), false, 'Malformed supplied fragment cannot reuse old capability');
});

test('unavailable storage is a safe notice; history failure sends no capability', () => {
  const env = { location: { hash: `#token=${token}`, pathname: '/checkout/sandbox/fixture-cart' },
    history: { replaceState: noop } };
  const result = captureSandboxCartToken('fixture-cart', env);
  assert.equal(result.token, token); assert.equal(result.persistent, false); assert.match(result.message!, /Session storage is unavailable/);
  assert.equal(captureSandboxCartToken('fixture-cart', { ...env, history: { replaceState: () => { throw new Error('fixture'); } } }).token, null);
  assert.equal(captureSandboxCartToken('fixture-cart', { ...env, location: { ...env.location, hash: '' } }).token, null);
});

test('quote input sends only native variant IDs, quantities, native rate handle, codes and test destination', () => {
  const lines = [{ variantId, quantity: 20, price: '0.01', subtotal: '0.01' }];
  const address = { address1: ' 123 Sandbox Test Street ', city: ' Beverly Hills ', provinceCode: 'CA', countryCode: 'US', zip: '90210' };
  assert.deepEqual(sandboxCartQuoteInput(lines, catalog, ' CODE1, CODE2 ', address, 'fixture-rate'), {
    lines: [{ variantId, quantity: 20 }], discountCodes: ['CODE1', 'CODE2'],
    destination: { ...address, address1: '123 Sandbox Test Street', city: 'Beverly Hills' }, shippingRateHandle: 'fixture-rate',
  });
  assert.deepEqual(sandboxCartQuoteInput(cart.lines, null, '', { address1: '', city: '', provinceCode: '', countryCode: '', zip: '' }, null), cart);
  const empty = { address1: '', city: '', provinceCode: '', countryCode: '', zip: '' };
  for (const invalid of [[], [{ variantId, quantity: 0 }], [{ variantId, quantity: 21 }], [{ variantId, quantity: 1.5 }],
    [{ variantId: 'gid://shopify/ProductVariant/999', quantity: 1 }], [...cart.lines, ...cart.lines], Array.from({ length: 11 }, () => cart.lines[0])]) {
    assert.throws(() => sandboxCartQuoteInput(invalid, catalog, '', empty, null));
  }
  assert.throws(() => sandboxCartQuoteInput(cart.lines, catalog, '1,2,3,4,5,6', empty, null));
  assert.throws(() => sandboxCartQuoteInput(cart.lines, catalog, '', { ...empty, city: 'Incomplete' }, null));
  assert.throws(() => sandboxCartQuoteInput(cart.lines, catalog, '', { ...address, countryCode: 'CA' }, null));
});

test('quote readiness requires native monetary strings and immutable unexpired v1 USD evidence', () => {
  assert.ok(isSandboxCartQuote(quote)); assert.ok(sandboxCartQuoteUsable(quote));
  assert.equal(sandboxCartAmount(undefined), 'Not reported'); assert.equal(sandboxCartAmount('0.00'), 'USD 0.00');
  for (const override of [{ version: 2 }, { currencyCode: 'CAD' }, { total: null }, { total: 2800 }, { total: 'NaN' }, { expiresAt: 'bad' }]) {
    assert.equal(isSandboxCartQuote({ ...quote, ...override }), false);
  }
  assert.ok(isSandboxCartQuote({ ...quote, ready: false, shipping: null, total: null }));
  assert.equal(sandboxCartQuoteUsable({ ...quote, expiresAt: '2000-01-01T00:00:00Z' }), false);
  assert.equal(sandboxCartQuoteUsable(null), false);
});

test('null draft quote has no prices or payment; editor supports original cart quantities and fake native shipping setup', () => {
  const draft: SandboxCartView = { id: view.id, state: 'draft', quote: null, cart };
  assert.ok(isSandboxCartView(draft, view.id)); assert.equal(sandboxCartCanPay(draft), false);
  assert.equal(isSandboxCartView({ ...draft, state: 'checkout_ready' }, view.id), false);
  const html = customer({ view: draft });
  assert.match(html, /No priced or payable native quote/); assert.match(button(html, 'Get fake payment link'), /disabled/);
  const editor = renderToStaticMarkup(<SandboxCartCustomerQuoteEditor view={draft} onQuote={async () => {}} />);
  assert.match(editor, /gid:\/\/shopify\/ProductVariant\/101/); assert.match(editor, /Test delivery only|test delivery only/);
  assert.match(editor, /Test discount codes/); assert.match(editor, /Native shipping option/);
  assert.match(editor, /Get native quote for this cart/); assert.doesNotMatch(editor, /USD 0|Sample product/);
  for (const state of ['creating', 'checkout_ready', 'payment_received', 'order_creating', 'order_uncertain', 'order_created']) {
    assert.equal(renderToStaticMarkup(<SandboxCartCustomerQuoteEditor view={{ ...view, state }} onQuote={async () => {}} />), '');
  }
});

test('missing draft scope and server readiness disable quote and create, without fake readiness', () => {
  const missing = builder({ status: { ...status, quoteReady: false } });
  assert.match(missing, /write_draft_orders/); assert.match(missing, /Quoting and payment are disabled/);
  assert.match(button(missing, 'Get native quote'), /disabled/); assert.match(button(missing, 'Create customer test link'), /disabled/);
  for (const overrides of [{ enabled: false }, { configured: false }]) assert.match(button(builder({ status: { ...status, ...overrides } }), 'Create customer test link'), /disabled/);
  assert.match(button(builder({ canMutate: false }), 'Get native quote'), /disabled/);
});

test('merchant unknown create uses same request identity and uncertainty blocks replacement', () => {
  const html = builder({ retryCreate: true });
  assert.match(html, /same quote and request ID/); assert.match(button(html, 'Get native quote'), /disabled/);
  assert.doesNotMatch(button(html, 'Retry same checkout request'), /disabled/);
  const uncertain = builder({ status: { ...status, attempts: [{ id: 'fixture-old', state: 'order_uncertain' }] } });
  assert.match(uncertain, /Read-only status review only/);
  assert.match(button(uncertain, 'Create customer test link'), /disabled/);
});

test('customer shows native totals, safe fake Whop link only, and no live fallback', () => {
  const html = customer({ view: { ...view, state: 'checkout_ready', purchaseUrl: 'https://sandbox.whop.com/checkout/fixture' } });
  assert.match(html, /USD 28\.00/); assert.match(html, /Native discounts/); assert.match(html, /Native test rate/);
  assert.match(html, /Open fake Whop payment/);
  assert.match(html, /target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer"/);
  assert.match(html, /There is no live-payment fallback/); assert.doesNotMatch(html, /<input[^>]+(?:card|email)|href="[^\"]*(?:shop\.app|whop\.com\/live)/);
  for (const purchaseUrl of ['https://whop.com/checkout/live', 'https://sandbox.whop.com:443/checkout', 'https://sandbox.whop.com/checkout#paid']) {
    assert.equal(safeSandboxCheckoutUrl(purchaseUrl), null);
    assert.doesNotMatch(customer({ view: { ...view, state: 'checkout_ready', purchaseUrl } }), /<a\b/);
  }
});

test('customer quote edits, absence, expiry and uncertainty never permit another payment', () => {
  for (const overrides of [{ hasToken: false }, { busy: true }, { quoteDirty: true },
    { view: { ...view, quote: { ...quote, expiresAt: '2000-01-01T00:00:00Z' } } },
    { view: { ...view, state: 'order_uncertain', purchaseUrl: 'https://sandbox.whop.com/checkout/fixture' } }]) {
    const html = customer(overrides); assert.match(button(html, 'Get fake payment link'), /disabled/); assert.doesNotMatch(html, /<a\b/);
  }
  assert.match(customer({ view: { ...view, state: 'order_uncertain' } }), /Do not replace this checkout, pay again or create another order/);
  for (const state of ['creating', 'payment_received', 'order_creating', 'order_uncertain', 'order_created', 'unknown']) assert.equal(sandboxCartCanPay({ ...view, state }), false);
});

test('bounded polling applies only to exact waiting states and displays server test evidence honestly', () => {
  assert.equal(CART_VIEW_INTERVAL_MS, 5_000); assert.equal(CART_POLL_LIMIT_MS, 120_000);
  for (const state of ['checkout_ready', 'payment_received', 'order_creating']) assert.equal(sandboxCartShouldPoll(state), true);
  for (const state of ['draft', 'order_uncertain', 'order_created', 'unknown']) assert.equal(sandboxCartShouldPoll(state), false);
  assert.match(customer({ pollStopped: true }), /Automatic status refresh has stopped/);
  const done = { ...view, state: 'order_created', order: { id: 'fixture-order', test: true, total: '28.00', currencyCode: 'USD' } };
  assert.match(customer({ view: done }), /TEST order confirmed by server/);
  assert.doesNotMatch(customer({ view: { ...done, order: { ...done.order, test: false } } }), /TEST order confirmed by server/);
  assert.doesNotMatch(customer({ view: { ...done, state: 'order_uncertain' } }), /TEST order confirmed by server/);
});

test('native adapter discountedTotal and included-tax fields display directly without client pricing math', () => {
  const native = { ...quote, taxesIncluded: true, lines: [{ variantId, quantity: 2, title: 'Native fixture', discountedTotal: '22.00', originalUnitPrice: '12.50' }] };
  const html = customer({ view: { ...view, quote: native } });
  assert.match(html, /USD 22\.00/); assert.match(html, /Tax \(included\)/);
  const retry = customer({ view: { ...view, state: 'creating' }, canRetryPay: true });
  assert.doesNotMatch(button(retry, 'Retry same fake payment request'), /disabled/);
  assert.match(button(customer({ view: { ...view, state: 'order_uncertain' }, canRetryPay: true }), 'Retry same fake payment request'), /disabled/);
});

test('server messages are escaped text, never markup or inferred success', () => {
  const html = customer({ view: { ...view, message: '<script>fixture</script>' } });
  assert.match(html, /&lt;script&gt;fixture&lt;\/script&gt;/); assert.doesNotMatch(html, /<script>/);
  assert.match(html, /No Shopify order has been reported/);
});

test('anonymous capability requests use same-origin JSON only, without merchant credentials, redirects or URL tokens', async () => {
  const original = globalThis.fetch;
  const calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (input, init) => {
    calls.push({ url: String(input), init }); return new Response(JSON.stringify(view), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  try {
    await requestSandboxCartBuyer(view.id, 'view', token);
    await requestSandboxCartBuyer(view.id, 'pay', token, 'fixture-request');
    await requestSandboxCartBuyer(view.id, 'quote', token, undefined, cart);
    assert.equal(calls.length, 3);
    assert.deepEqual(calls.map(call => call.url), ['/api/sandbox-cart/fixture-cart/view', '/api/sandbox-cart/fixture-cart/pay', '/api/sandbox-cart/fixture-cart/quote']);
    for (const { url, init } of calls) {
      assert.doesNotMatch(url, /token|fixture-request/); assert.equal(init?.method, 'POST');
      assert.equal(init?.credentials, 'omit'); assert.equal(init?.redirect, 'error'); assert.equal(init?.referrerPolicy, 'no-referrer');
      assert.equal(init?.cache, 'no-store'); assert.equal((init?.headers as Record<string, string>)['X-CSRF-Token'], undefined);
    }
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { token });
    assert.deepEqual(JSON.parse(String(calls[1].init?.body)), { token, requestId: 'fixture-request' });
    assert.deepEqual(JSON.parse(String(calls[2].init?.body)), { token, cart });
    await assert.rejects(requestSandboxCartBuyer('../other', 'view', token));
    await assert.rejects(requestSandboxCartBuyer(view.id, 'view', 'bad'));
    await assert.rejects(requestSandboxCartBuyer(view.id, 'pay', token));
    assert.equal(calls.length, 3, 'Invalid capabilities/IDs must not trigger fetch');
  } finally { globalThis.fetch = original; }
});

test('capability transport handles denial, invalid response and other checkout IDs without login or secret-bearing errors', async () => {
  const original = globalThis.fetch;
  try {
    globalThis.fetch = (async () => new Response(JSON.stringify({ message: token }), { status: 403 })) as typeof fetch;
    await assert.rejects(requestSandboxCartBuyer(view.id, 'view', token), error => {
      assert.ok(error instanceof Error); assert.match(error.message, /no sign-in is required/); assert.doesNotMatch(error.message, new RegExp(token)); return true;
    });
    globalThis.fetch = (async () => new Response(JSON.stringify({ ...view, id: 'another-cart' }), { status: 200 })) as typeof fetch;
    await assert.rejects(requestSandboxCartBuyer(view.id, 'view', token), /valid status for your checkout/);
    globalThis.fetch = (async () => new Response('<html>login</html>', { status: 200 })) as typeof fetch;
    await assert.rejects(requestSandboxCartBuyer(view.id, 'view', token), /did not return a checkout status/);
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'sandbox_cart_scope_required', message: token }), { status: 409 })) as typeof fetch;
    await assert.rejects(requestSandboxCartBuyer(view.id, 'quote', token, undefined, cart), error => {
      assert.ok(error instanceof Error); assert.match(error.message, /write_draft_orders/);
      assert.match(error.message, /Quoting and payment remain disabled/); assert.doesNotMatch(error.message, new RegExp(token)); return true;
    });
  } finally { globalThis.fetch = original; }
});

test('optional Liquid is exact test-host-only, owner-configured and additive; JavaScript parses without running', () => {
  const source = readFileSync(new URL('../../shopify-sandbox/snippets/mulch-sandbox-cart-handoff.liquid', import.meta.url), 'utf8');
  assert.match(source, /request\.host == 'mulch-integration-test\.myshopify\.com'/);
  assert.match(source, /data-store-id="\{\{ mulch_sandbox_store \| escape \}\}"/);
  assert.match(source, /OWNER_CONFIGURE_MULCH_STORE_ID/); assert.match(source, /disabled/);
  assert.match(source, /fetch\('\/cart\.js'/); assert.match(source, /\/api\/sandbox-cart\/start/);
  assert.match(source, /selling_plan_allocation/); assert.match(source, /gift_card/); assert.match(source, /Object\.keys\(item\.properties\)/);
  assert.match(source, /pendingBody = \{ storeId, requestId: crypto\.randomUUID\(\)/);
  assert.doesNotMatch(source, /preventDefault|\/checkout\?cart|cart\.total_price|item\.price|localStorage|console\./);
  const script = /<script>([\s\S]*?)<\/script>/.exec(source)?.[1]; assert.ok(script); new Script(script);
});

test('Liquid handoff is explicit, reuses unknown start request and resolves relative links only to exact Render', async () => {
  const source = readFileSync(new URL('../../shopify-sandbox/snippets/mulch-sandbox-cart-handoff.liquid', import.meta.url), 'utf8');
  const script = /<script>([\s\S]*?)<\/script>/.exec(source)?.[1]; assert.ok(script);
  let click: (() => Promise<void>) | undefined;
  const button = { disabled: false, addEventListener: (_name: string, fn: () => Promise<void>) => { click = fn; } };
  const message = { textContent: '' };
  const root = { dataset: { storeId: 'fixture-store', mulchSandboxBound: '' },
    querySelector: (selector: string) => selector.includes('message') ? message : button };
  const calls: { url: string; init?: RequestInit }[] = [], assigned: string[] = [];
  let starts = 0;
  new Script(script).runInNewContext({
    window: { location: { host: 'mulch-integration-test.myshopify.com', protocol: 'https:', assign: (url: string) => assigned.push(url) } },
    document: { querySelectorAll: () => [root] }, URL, Map, crypto: { randomUUID: () => 'fixture-request' },
    fetch: async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (url === '/cart.js') return new Response(JSON.stringify({ currency: 'USD', items: [{ variant_id: 101, quantity: 2, price: 1, properties: {} }] }), { status: 200 });
      starts++;
      return starts === 1 ? new Response('{}', { status: 503 })
        : new Response(JSON.stringify({ customerUrl: `/checkout/sandbox/fixture-cart#token=${token}` }), { status: 200 });
    },
  });
  assert.equal(calls.length, 0, 'Mount must not read the cart or submit a session'); assert.ok(click);
  await click(); assert.equal(assigned.length, 0); assert.match(message.textContent, /same cart and request ID/);
  await click();
  assert.equal(calls.filter(call => call.url === '/cart.js').length, 1);
  const submissions = calls.filter(call => call.url !== '/cart.js');
  assert.equal(submissions.length, 2); assert.equal(submissions[0].init?.body, submissions[1].init?.body);
  assert.deepEqual(JSON.parse(String(submissions[0].init?.body)), { storeId: 'fixture-store', requestId: 'fixture-request', lines: [{ variantId, quantity: 2 }] });
  assert.deepEqual(assigned, [`${origin}/checkout/sandbox/fixture-cart#token=${token}`]);
});

test('same-tab payment needs exact storage readback; silent writes, denial and another cart use a protected new tab', () => {
  const location = { hash: `#token=${token}`, pathname: '/checkout/sandbox/fixture-cart' };
  const silent = { getItem: () => null, setItem: noop, removeItem: noop };
  const capture = captureSandboxCartToken('fixture-cart', { location, history: { replaceState: noop }, storage: silent });
  assert.equal(capture.token, token); assert.equal(capture.persistent, false);
  const retained = { token, persistent: true };
  const storage = { getItem: (key: string) => key === sandboxCartTokenKey('fixture-cart') ? token : null };
  assert.equal(sandboxCartPaymentTarget('fixture-cart', retained, storage), '_self');
  for (const result of [sandboxCartPaymentTarget('fixture-cart', capture, storage),
    sandboxCartPaymentTarget('other-cart', retained, storage), sandboxCartPaymentTarget('fixture-cart', null, storage),
    sandboxCartPaymentTarget('fixture-cart', retained), sandboxCartPaymentTarget('fixture-cart', retained, silent),
    sandboxCartPaymentTarget('fixture-cart', retained, { getItem: () => 'x'.repeat(43) }),
    sandboxCartPaymentTarget('fixture-cart', retained, { getItem: () => { throw new Error('denied'); } })]) {
    assert.equal(result, '_blank');
  }
});

test('same-tab return restores only its own stored token and issues only an explicit view request', async () => {
  const calls: { url: string; init?: RequestInit }[] = [], original = globalThis.fetch;
  const storage = { getItem: (key: string) => key === sandboxCartTokenKey(view.id) ? token : null };
  const capture = captureSandboxCartToken(view.id, { location: { hash: '', pathname: `/checkout/sandbox/${view.id}` },
    history: { replaceState: noop }, storage: { ...storage, setItem: noop, removeItem: noop } });
  assert.deepEqual(capture, { token, persistent: true });
  assert.equal(sandboxCartPaymentTarget(view.id, capture, storage), '_self');
  globalThis.fetch = (async (input, init) => { calls.push({ url: String(input), init });
    return new Response(JSON.stringify(view), { status: 200 }); }) as typeof fetch;
  try {
    await requestSandboxCartBuyer(view.id, 'view', capture.token!);
    assert.equal(calls.length, 1); assert.equal(calls[0].url, `/api/sandbox-cart/${view.id}/view`);
    assert.equal(calls[0].init?.credentials, 'omit'); assert.doesNotMatch(calls[0].url, /token|pay|quote|reconcile/);
  } finally { globalThis.fetch = original; }
});

test('payment navigation and missing-return-token copy do not infer success or expose tokens', () => {
  const ready = { ...view, state: 'checkout_ready', purchaseUrl: 'https://sandbox.whop.com/checkout/fixture' };
  const same = customer({ view: ready, paymentTarget: '_self' });
  assert.match(same, /target="_self" rel="noopener noreferrer" referrerPolicy="no-referrer"/);
  assert.match(same, /Whop opens in this tab/); assert.doesNotMatch(same, /#token=|\?token=|TEST purchase confirmed/);
  assert.match(customer({ view: ready }), /Keep this original Mulch tab open/);
  const missing = customer({ view: null, hasToken: false });
  assert.match(missing, /Return to your original checkout tab/); assert.match(missing, /does not mean payment failed/);
  assert.match(missing, /Do not pay again or start another cart/); assert.doesNotMatch(missing, /<a\b|TEST order confirmed/);
  assert.match(button(missing, 'Refresh checkout status'), /disabled/);
});

test('confirmed TEST order hides payment actions, expired-quote and stopped-polling noise', () => {
  const done = { ...view, state: 'order_created', quote: { ...quote, expiresAt: '2000-01-01T00:00:00Z' },
    order: { id: 'fixture-order', test: true, total: '28.00', currencyCode: 'USD' } };
  const html = customer({ view: done, pollStopped: true });
  assert.match(html, /TEST purchase confirmed/); assert.match(html, /TEST order confirmed by server/);
  assert.doesNotMatch(html, /Get fake payment link|Open fake Whop payment|The quote expired|Automatic status refresh has stopped/);
  assert.doesNotMatch(customer({ view: { ...done, order: { ...done.order, test: false } } }), /TEST purchase confirmed/);
  const draft = { ...view, quote: null, cart };
  const editor = renderToStaticMarkup(<SandboxCartCustomerQuoteEditor view={draft} onQuote={async () => {}} />);
  assert.equal((editor.match(/readOnly=""/g) ?? []).length, 5);
  assert.match(editor, /Use fictional US test destination/);
});

test('only explicit validated server not-started proof permits same-draft quote recovery', () => {
  const proven = { ...view, paymentPreparationStarted: false };
  assert.ok(isSandboxCartView(proven, view.id)); assert.equal(sandboxCartPaymentNotStarted(proven), true);
  for (const candidate of [null, view, { ...proven, paymentPreparationStarted: true },
    { ...proven, state: 'creating' }, { ...proven, state: 'order_uncertain' },
    { ...proven, paymentId: 'pay_fixture' }, { ...proven, purchaseUrl: 'https://sandbox.whop.com/checkout/fixture' },
    { ...proven, order: { id: 'fixture-order', test: true, total: '28.00', currencyCode: 'USD' } }]) {
    assert.equal(sandboxCartPaymentNotStarted(candidate), false);
  }
  assert.equal(isSandboxCartView({ ...view, paymentPreparationStarted: 'false' }, view.id), false);
  assert.equal(isSandboxCartView({ ...view, paymentId: null }, view.id), false);
  assert.equal(isSandboxCartView({ ...proven, id: 'another-cart' }, view.id), false);
  assert.match(customer({ view: proven }), /Server confirms payment preparation has not started/);
  assert.doesNotMatch(customer({ view: { ...proven, state: 'creating' } }), /Server confirms payment preparation has not started/);
});

test('known server blocker codes use fixed actionable text and never raw messages or details', async () => {
  const original = globalThis.fetch;
  try {
    for (const [code, status, expected] of [
      ['sandbox_cart_fee_consent_required', 409, /Mulch per-sale policy/],
      ['sandbox_merchant_test_not_ready', 409, /refresh verification/],
      ['sandbox_cart_quote_expired', 409, /quote expired/],
      ['sandbox_cart_fee_pending', 409, /fee slot/],
      ['sandbox_cart_fee_binding_conflict', 409, /Stop retries/],
      ['sandbox_cart_provider_unavailable', 503, /Whop payment preparation is unconfirmed/],
      ['sandbox_cart_quote_revalidation_blocked', 409, /Payment remains blocked/],
      ['sandbox_cart_quote_revalidation_cap', 409, /ten minutes remaining/],
      ['subscription_required', 402, /current paid membership/],
      ['service_unavailable', 503, /unavailable operation/],
    ] as const) {
      globalThis.fetch = (async () => new Response(JSON.stringify({ error: code, message: token, details: { secret: token } }), { status })) as typeof fetch;
      await assert.rejects(requestSandboxCartBuyer(view.id, 'pay', token, 'fixture-request'), error => {
        assert.ok(error instanceof Error); assert.match(error.message, expected);
        assert.ok(error.message.includes(`[HTTP ${status}; ${code}]`)); assert.equal(error.message.includes(token), false); return true;
      });
    }
  } finally { globalThis.fetch = original; }
});

test('unknown codes and authorization failures never expose arbitrary response data or suggest blind retries', async () => {
  const original = globalThis.fetch;
  try {
    for (const error of [token, '__proto__', 'constructor', 123, null]) {
      globalThis.fetch = (async () => new Response(JSON.stringify({ error, message: token, details: token }), { status: 502 })) as typeof fetch;
      await assert.rejects(requestSandboxCartBuyer(view.id, 'pay', token, 'fixture-request'), value => {
        assert.ok(value instanceof Error); assert.match(value.message, /Stop retries/); assert.match(value.message, /HTTP 502/);
        assert.equal(value.message.includes(token), false); return true;
      });
    }
    globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'sandbox_cart_fee_consent_required', message: token }), { status: 403 })) as typeof fetch;
    await assert.rejects(requestSandboxCartBuyer(view.id, 'pay', token, 'fixture-request'), /no sign-in is required/);
  } finally { globalThis.fetch = original; }
});

test('existing-link recovery is explicit and capability-protected even after quote expiry', () => {
  const started = { ...view, state: 'creating', paymentPreparationStarted: true,
    quote: { ...quote, expiresAt: '2000-01-01T00:00:00Z' } };
  const html = customer({ view: started, onRecover: noop });
  assert.doesNotMatch(button(html, 'Recover existing Whop link'), /disabled/);
  assert.doesNotMatch(html, /<a\b|TEST purchase confirmed/);
  assert.match(button(customer({ view: started, onRecover: noop, hasToken: false }), 'Recover existing Whop link'), /disabled/);
  assert.match(button(customer({ view: started, onRecover: noop, busy: true }), 'Recover existing Whop link'), /disabled/);
  assert.doesNotMatch(customer({ view: { ...view, state: 'order_uncertain' }, onRecover: noop }), /Recover existing Whop link/);
});

test('same-cart quote revalidation requires exact typed server capability and keeps expired payment hidden', () => {
  const renewable = { ...view, state: 'checkout_ready', paymentPreparationStarted: true, canRevalidateQuote: true,
    purchaseUrl: 'https://sandbox.whop.com/checkout/fixture', quote: { ...quote, expiresAt: '2000-01-01T00:00:00Z' } };
  assert.ok(isSandboxCartView(renewable, view.id));
  const html = customer({ view: renewable, onRevalidate: noop });
  assert.doesNotMatch(button(html, 'Revalidate same cart quote'), /disabled/);
  assert.doesNotMatch(html, /Open fake Whop payment|TEST purchase confirmed/);
  assert.match(button(customer({ view: renewable, onRevalidate: noop, hasToken: false }), 'Revalidate same cart quote'), /disabled/);
  for (const patch of [{ canRevalidateQuote: 'true' }, { cart: undefined }, { paymentPreparationStarted: false },
    { paymentId: 'pay_fixture' }, { state: 'creating' }, { purchaseUrl: 'https://whop.com/checkout/live' }]) {
    assert.equal(isSandboxCartView({ ...renewable, ...patch }, view.id), false);
  }
});

test('explicit recovery uses reconcile with token only; same-cart revalidation uses the original quote input, never pay', async () => {
  const original = globalThis.fetch, calls: { url: string; init?: RequestInit }[] = [];
  globalThis.fetch = (async (input, init) => {
    calls.push({ url: String(input), init }); return new Response(JSON.stringify(view), { status: 200 });
  }) as typeof fetch;
  try {
    await requestSandboxCartBuyer(view.id, 'reconcile', token);
    await requestSandboxCartBuyer(view.id, 'quote', token, undefined, cart);
    assert.deepEqual(calls.map(call => call.url), [`/api/sandbox-cart/${view.id}/reconcile`, `/api/sandbox-cart/${view.id}/quote`]);
    assert.deepEqual(calls.map(call => JSON.parse(String(call.init?.body))), [{ token }, { token, cart }]);
    assert.equal(calls.some(call => call.url.endsWith('/pay')), false);
    for (const call of calls) assert.equal(call.init?.credentials, 'omit');
  } finally { globalThis.fetch = original; }
});
