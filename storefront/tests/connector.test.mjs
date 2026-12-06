import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';

const sourcePath = new URL('../assets/mulch-shopper-checkout.js', import.meta.url);
const source = await fs.readFile(sourcePath, 'utf8');
const STORE_ID = '123e4567-e89b-12d3-a456-426614174000';
const ORIGIN = 'https://checkout.example.test';

class FakeElement {
  constructor(kind = 'element') {
    this.kind = kind;
    this.dataset = {};
    this.disabled = false;
    this.hidden = true;
    this.textContent = '';
    this.type = undefined;
    this.parent = null;
  }

  closest(selector) {
    if (selector.includes('button[name="checkout"]') || selector.includes('input[name="checkout"]') || selector.includes('[data-mulch-checkout-button]') || selector.includes('a[href*="/checkout"]')) {
      return this.kind === 'button' ? this : null;
    }
    if (selector === '[data-mulch-shopper-checkout]') {
      return this.parent;
    }
    return null;
  }

  querySelectorAll(selector) {
    if (selector === '[data-mulch-checkout-button]') return this.button ? [this.button] : [];
    if (selector.includes('button[name="checkout"]') || selector.includes('input[name="checkout"]')) return this.button ? [this.button] : [];
    return [];
  }

  querySelector(selector) {
    return selector === '[data-mulch-checkout-message]' ? this.message : null;
  }

  matches(selector) {
    return selector === '[data-mulch-shopper-checkout]' && this.kind === 'wrapper';
  }
}

class FakeFormElement extends FakeElement {}

function makeHarness({ cart, fetchError = null, contentType = 'application/json; charset=utf-8', jsonError = null } = {}) {
  const wrapper = new FakeElement('wrapper');
  wrapper.dataset.mulchAppOrigin = ORIGIN;
  wrapper.dataset.mulchStoreId = STORE_ID;
  const button = new FakeElement('button');
  button.parent = wrapper;
  wrapper.button = button;
  wrapper.message = new FakeElement('message');
  const listeners = new Map();
  const document = {
    documentElement: {},
    addEventListener(type, listener) { listeners.set(type, listener); },
    querySelectorAll(selector) { return selector === '[data-mulch-shopper-checkout]' ? [wrapper] : []; },
  };
  const assigned = [];
  const fetchCalls = [];
  const window = {
    crypto: { randomUUID: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
    location: { assign(url) { assigned.push(url); } },
  };
  const context = {
    window,
    document,
    Element: FakeElement,
    HTMLFormElement: FakeFormElement,
    MutationObserver: class { observe() {} },
    AbortController,
    URL,
    btoa(value) { return Buffer.from(value, 'binary').toString('base64'); },
    setTimeout,
    clearTimeout,
    fetch: async (...args) => {
      fetchCalls.push(args);
      if (fetchError) throw fetchError;
      return {
        ok: true,
        headers: { get: name => name.toLowerCase() === 'content-type' ? contentType : null },
        json: async () => { if (jsonError) throw jsonError; return cart; },
      };
    },
  };
  vm.runInNewContext(source, vm.createContext(context), { filename: sourcePath.pathname });

  return {
    wrapper,
    button,
    message: wrapper.message,
    assigned,
    fetchCalls,
    click() {
      let prevented = false;
      let stopped = false;
      listeners.get('click')({ target: button, preventDefault() { prevented = true; }, stopImmediatePropagation() { stopped = true; } });
      return { prevented, stopped };
    },
  };
}

function baseCart(overrides = {}) {
  return {
    currency: 'USD',
    total_discount: 0,
    cart_level_discount_applications: [],
    discount_applications: [],
    items: [{
      variant_id: 123456,
      quantity: 2,
      price: 1999,
      final_price: 1999,
      line_price: 3998,
      final_line_price: 3998,
      original_price: 1999,
      original_line_price: 3998,
      total_discount: 0,
      ...overrides.item,
    }],
    ...overrides,
  };
}

function decodeFragment(url) {
  const encoded = new URL(url).hash.slice('#cart='.length);
  return JSON.parse(Buffer.from(encoded.replaceAll('-', '+').replaceAll('_', '/') + '='.repeat((4 - encoded.length % 4) % 4), 'base64').toString('utf8'));
}

test('hands off a valid undiscounted USD one-time physical cart with minimal fragment payload', async () => {
  const h = makeHarness({ cart: baseCart() });
  const event = h.click();
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(event, { prevented: true, stopped: true });
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.assigned.length, 1);
  const payload = decodeFragment(h.assigned[0]);
  assert.deepEqual(Object.keys(payload).sort(), ['items', 'requestId']);
  assert.match(payload.requestId, /^[0-9a-f-]{36}$/i);
  assert.deepEqual(payload.items, [{ variantId: 'gid://shopify/ProductVariant/123456', quantity: 2 }]);
  assert.equal(Object.keys(payload.items[0]).sort().join(','), 'quantity,variantId');
  assert.equal(h.button.disabled, true);
});

test('accepts Shopify cart.js JSON under exact JSON or JavaScript MIME types without changing the read-only request', async () => {
  for (const contentType of ['application/json', 'text/javascript; charset=utf-8', 'application/javascript', 'Text/JavaScript; charset=UTF-8']) {
    const h = makeHarness({ cart: baseCart(), contentType }); h.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.assigned.length, 1, contentType);
    assert.deepEqual(decodeFragment(h.assigned[0]).items, [{ variantId: 'gid://shopify/ProductVariant/123456', quantity: 2 }]);
    const [url, options] = h.fetchCalls[0];
    assert.equal(url, '/cart.js'); assert.equal(options.method, 'GET');
    assert.equal(options.credentials, 'same-origin'); assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Accept, 'application/json');
  }
});

test('rejects HTML, JSONP, missing or unknown MIME and malformed JSON without exposing raw errors or falling back', async () => {
  const cases = ['text/html', 'application/jsonp', 'text/plain', null, 'application/octet-stream'].map(contentType => ({ contentType }));
  cases.push({ contentType: 'text/javascript', jsonError: new Error('PRIVATE_CART_TOKEN must never be executed or exposed') });
  for (const input of cases) {
    const h = makeHarness({ cart: baseCart(), ...input }); h.click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.assigned.length, 0); assert.equal(h.button.disabled, true);
    assert.equal(h.message.hidden, false); assert.doesNotMatch(h.message.textContent, /PRIVATE_CART_TOKEN/);
    assert.match(h.message.textContent, /No alternate checkout or payment was started/);
  }
});

test('rejects discounted, subscription, bundle, and unsafe-ID carts', async t => {
  const cases = [
    ['discounted', baseCart({ total_discount: 1 })],
    ['subscription', baseCart({ item: { selling_plan_allocation: { selling_plan: { id: 1 } } } })],
    ['bundle', baseCart({ item: { requires_components: true } })],
    ['unsafe ID', baseCart({ item: { variant_id: 9007199254740992 } })],
  ];
  for (const [name, cart] of cases) {
    await t.test(name, async () => {
      const h = makeHarness({ cart });
      const event = h.click();
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(event, { prevented: true, stopped: true });
      assert.equal(h.assigned.length, 0);
      assert.equal(h.button.disabled, true);
      assert.equal(h.message.hidden, false);
      assert.equal(h.message.textContent, 'This cart cannot use Mulch checkout right now. Please contact the merchant. No alternate checkout or payment was started.');
    });
  }
});

test('keeps a generic error, disables checkout, and does not fall back natively when cart fetch fails', async () => {
  const h = makeHarness({ fetchError: new Error('synthetic network failure') });
  const event = h.click();
  await new Promise(resolve => setImmediate(resolve));

  assert.deepEqual(event, { prevented: true, stopped: true });
  assert.equal(h.fetchCalls.length, 1);
  assert.equal(h.assigned.length, 0);
  assert.equal(h.button.disabled, true);
  assert.equal(h.message.hidden, false);
  assert.equal(h.message.textContent, 'This cart cannot use Mulch checkout right now. Please contact the merchant. No alternate checkout or payment was started.');
});
