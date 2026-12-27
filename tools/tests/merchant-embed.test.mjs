import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { APP_ORIGIN, CALLBACK_URL, API_VERSION, prepareMerchantEmbed, verifyAppConfig, parseArguments } from '../prepare-merchant-embed.mjs';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const extension = path.join(repository, 'shopify-custom-app/extensions/mulch-checkout');
const source = await fs.readFile(path.join(extension, 'assets/mulch-checkout-embed.js'), 'utf8');
const original = await fs.readFile(path.join(repository, 'storefront/assets/mulch-shopper-checkout.js'), 'utf8');
const liquid = await fs.readFile(path.join(extension, 'blocks/mulch-checkout.liquid'), 'utf8');
const css = await fs.readFile(path.join(extension, 'assets/mulch-checkout-embed.css'), 'utf8');
const STORE = '123e4567-e89b-12d3-a456-426614174000';
const CLIENT = 'public_client_id_1234567890';
const SHOP = 'merchant-example.myshopify.com';
const REQUEST = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const tick = () => new Promise(resolve => setImmediate(resolve));
const dataKey = name => name.slice(5).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());

class FakeElement {
  constructor(tag = 'div', document = null) {
    this.tagName = tag.toUpperCase(); this.ownerDocument = document;
    this.attributes = new Map(); this.dataset = {}; this.children = []; this.parentElement = null;
    this.disabled = false; this.hidden = false; this.type = ''; this.textContent = '';
  }
  get id() { return this.getAttribute('id') || ''; }
  set id(value) { this.setAttribute('id', value); }
  setAttribute(name, value) { this.attributes.set(name, String(value)); if (name.startsWith('data-')) this.dataset[dataKey(name)] = String(value); }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  get isConnected() { return this === this.ownerDocument?.documentElement || Boolean(this.parentElement?.isConnected); }
  get form() {
    const id = this.getAttribute('form');
    if (id) return this.ownerDocument.querySelectorAll('form').find(form => form.id === id) || null;
    return this.closest('form');
  }
  append(...nodes) { for (const node of nodes) { node.remove(); node.parentElement = this; node.ownerDocument = this.ownerDocument; this.children.push(node); } }
  remove() { if (!this.parentElement) return; const nodes = this.parentElement.children; nodes.splice(nodes.indexOf(this), 1); this.parentElement = null; }
  insertAdjacentElement(position, node) {
    assert.equal(position, 'afterend'); assert.ok(this.parentElement);
    node.remove(); const parent = this.parentElement; node.parentElement = parent; node.ownerDocument = this.ownerDocument;
    parent.children.splice(parent.children.indexOf(this) + 1, 0, node); return node;
  }
  matches(selector) {
    return selector.split(',').some(part => {
      let input = part.trim();
      const tag = input.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
      if (tag) { if (this.tagName.toLowerCase() !== tag[0].toLowerCase()) return false; input = input.slice(tag[0].length); }
      while (input) {
        const id = input.match(/^#([\w-]+)/);
        if (id) { if (this.id !== id[1]) return false; input = input.slice(id[0].length); continue; }
        const attribute = input.match(/^\[([\w-]+)(?:="([^"]*)")?\]/);
        if (attribute) {
          const value = this.getAttribute(attribute[1]);
          if (value === null || attribute[2] !== undefined && value !== attribute[2]) return false;
          input = input.slice(attribute[0].length); continue;
        }
        throw new Error(`Fake selector not implemented: ${part}`);
      }
      return true;
    });
  }
  closest(selector) { for (let node = this; node; node = node.parentElement) if (node.matches(selector)) return node; return null; }
  querySelectorAll(selector) {
    const found = [];
    for (const child of this.children) { if (child.matches(selector)) found.push(child); found.push(...child.querySelectorAll(selector)); }
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}
class FakeForm extends FakeElement { constructor(document) { super('form', document); } }

function baseCart(itemOverrides = {}, cartOverrides = {}) {
  return { currency: 'USD', total_discount: 0, cart_level_discount_applications: [], discount_applications: [], items: [{
    variant_id: 123456, quantity: 2, price: 1999, final_price: 1999, line_price: 3998, final_line_price: 3998,
    original_price: 1999, original_line_price: 3998, total_discount: 0, ...itemOverrides,
  }], ...cartOverrides };
}
function harness(options = {}) {
  const listeners = new Map(), observers = [], assigned = [], fetchCalls = [], timers = [];
  const document = {
    createElement(tag) { return tag === 'form' ? new FakeForm(document) : new FakeElement(tag, document); },
    addEventListener(type, listener, capture) { const entries = listeners.get(type) || []; entries.push({ listener, capture }); listeners.set(type, entries); },
    querySelectorAll(selector) { return this.documentElement.querySelectorAll(selector); },
  };
  document.documentElement = document.createElement('html');
  const body = document.createElement('body'); document.documentElement.append(body);
  const element = (tag, attributes = {}) => { const node = document.createElement(tag); for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value); return node; };
  const makeMarker = overrides => {
    const node = element('div', { 'data-mulch-checkout-embed': '', 'data-mulch-shop-bound': 'true',
      'data-mulch-client-id': CLIENT, 'data-mulch-store-id': STORE, 'data-mulch-app-origin': APP_ORIGIN,
      'data-mulch-shop-domain': SHOP, 'data-mulch-current-shop': SHOP, 'data-mulch-design-mode': 'false', ...overrides });
    node.append(element('p', { 'data-mulch-embed-message': '' })); return node;
  };
  const marker = makeMarker(options.marker || {}); if (!options.noMarker) body.append(marker);
  const makeSurface = (name = 'footer', link = false) => {
    const ids = { footer: 'main-cart-footer', drawer: 'CartDrawer', notification: 'cart-notification' };
    const surface = element(name === 'drawer' ? 'cart-drawer' : name === 'notification' ? 'cart-notification' : 'div', { id: ids[name] });
    const form = element('form', { id: name === 'drawer' ? 'CartDrawer-Form' : 'cart', action: options.formAction || '/cart' });
    const native = element(link ? 'a' : 'button', link ? { href: options.linkHref || '/checkout' } : { name: 'checkout' });
    const update = element('button', { name: 'update' });
    form.append(native, update); surface.append(form); body.append(surface);
    return { surface, form, native, update };
  };
  const first = makeSurface(options.surface || 'footer', options.link);
  const window = { Shopify: { shop: SHOP, routes: { root: '/' }, ...options.shopify },
    crypto: options.noCrypto ? undefined : { randomUUID: () => options.requestId || REQUEST },
    location: { href: `https://${SHOP}/cart`, origin: `https://${SHOP}`, assign: url => assigned.push(url) } };
  if (options.foreignSingleton) window.__mulchCheckoutEmbed = options.foreignSingleton;
  const context = vm.createContext({ window, document, Element: FakeElement, HTMLFormElement: FakeForm,
    MutationObserver: class { constructor(callback) { this.callback = callback; observers.push(this); } observe(root, settings) { this.root = root; this.settings = settings; } },
    URL, AbortController, TextEncoder,
    btoa: value => Buffer.from(value, 'binary').toString('base64'),
    setTimeout(callback, milliseconds) { const timer = { callback, milliseconds, cleared: false }; timers.push(timer); return timer; },
    clearTimeout(timer) { timer.cleared = true; },
    fetch: async (...args) => {
      fetchCalls.push(args);
      if (options.waitFetch) await options.waitFetch;
      if (options.fetchError) throw options.fetchError;
      return { ok: options.ok ?? true, headers: { get(name) {
        if (name.toLowerCase() === 'content-type') return Object.hasOwn(options, 'contentType') ? options.contentType : 'application/json; charset=utf-8';
        if (name.toLowerCase() === 'content-length') return options.contentLength ?? null;
        return null;
      } }, text: async () => {
        if (options.bodyError) throw options.bodyError;
        return Object.hasOwn(options, 'responseText') ? options.responseText : JSON.stringify(options.cart ?? baseCart());
      } };
    },
  });
  const execute = () => vm.runInContext(source, context, { filename: 'mulch-checkout-embed.js' });
  execute();
  const dispatch = (type, target, submitter, defaultPrevented = false) => {
    const event = { target, submitter, defaultPrevented, prevented: false, stopped: false,
      preventDefault() { this.prevented = true; this.defaultPrevented = true; }, stopImmediatePropagation() { this.stopped = true; } };
    for (const { listener } of listeners.get(type) || []) { listener(event); if (event.stopped) break; }
    return { prevented: event.prevented, stopped: event.stopped };
  };
  return { document, body, marker, window, listeners, observers, assigned, fetchCalls, timers, first, element, makeMarker, makeSurface, execute, dispatch,
    refresh() { for (const observer of observers) observer.callback([{ addedNodes: [body] }]); },
    buttons() { return document.querySelectorAll('[data-mulch-embed-button]'); },
    messages() { return document.querySelectorAll('[data-mulch-embed-message]'); },
    click(target = document.querySelectorAll('[data-mulch-embed-button]')[0], defaultPrevented = false) { return dispatch('click', target, null, defaultPrevented); },
  };
}
function decode(url) { return JSON.parse(Buffer.from(new URL(url).hash.slice('#cart='.length), 'base64url').toString('utf8')); }
function validator(code) {
  const start = code.indexOf('function itemsFromCart(cart) {');
  const end = code.indexOf('\n  }', start) + 4;
  return code.slice(start, end);
}
function assertBlocked(h, fetches = 0) {
  assert.equal(h.fetchCalls.length, fetches); assert.equal(h.assigned.length, 0);
  assert.ok(h.buttons().every(button => button.disabled));
  assert.ok(h.messages().some(message => !message.hidden && /No alternate checkout or payment was started/.test(message.textContent)));
}

test('cart validator is byte-identical to the freshly read existing storefront validator', () => {
  assert.equal(validator(source), validator(original));
  assert.match(source, /const hasEntries = value => value != null && \(!Array\.isArray\(value\) \|\| value\.length > 0\);/);
});
test('successful real-script handoff uses only exact UUID and variant/quantity fragment fields', async () => {
  const h = harness({ cart: baseCart({ properties: {}, email: 'private@example.test', provider_id: 'PRIVATE_PROVIDER' }, { token: 'PRIVATE_CART', note: 'PRIVATE_NOTE' }) });
  assert.equal(h.buttons().length, 1); assert.equal(h.buttons()[0].type, 'button'); assert.equal(h.first.native.disabled, true);
  assert.deepEqual(h.click(), { prevented: true, stopped: true }); await tick();
  const expected = { requestId: REQUEST, items: [{ variantId: 'gid://shopify/ProductVariant/123456', quantity: 2 }] };
  const fragment = Buffer.from(JSON.stringify(expected)).toString('base64url');
  assert.deepEqual(h.assigned, [`${APP_ORIGIN}/checkout/store/${STORE}#cart=${fragment}`]);
  assert.deepEqual(decode(h.assigned[0]), expected);
  assert.doesNotMatch(h.assigned[0], /PRIVATE|1999|email|price|provider/);
  const [url, options] = h.fetchCalls[0]; assert.equal(url, '/cart.js');
  assert.equal(options.method, 'GET'); assert.equal(options.credentials, 'same-origin'); assert.equal(options.cache, 'no-store');
  assert.equal(options.redirect, 'error'); assert.equal(options.headers.Accept, 'application/json'); assert.equal(options.signal.aborted, false);
  assert.equal(h.timers[0].milliseconds, 15000); assert.equal(h.timers[0].cleared, true); assert.equal(h.buttons()[0].disabled, true);
});
test('quantities and safe string IDs retain exact existing serialization, with no price/PII fields', async () => {
  const cart = baseCart({ variant_id: '12345678901234567890', quantity: 20, properties: [] });
  cart.items.push({ ...cart.items[0], variant_id: 2, quantity: 1 });
  const h = harness({ cart }); h.click(); await tick();
  assert.deepEqual(decode(h.assigned[0]), { requestId: REQUEST, items: [{ variantId: 'gid://shopify/ProductVariant/12345678901234567890', quantity: 20 }, { variantId: 'gid://shopify/ProductVariant/2', quantity: 1 }] });
});
test('known native buttons, nested click targets and same-origin links are intercepted, including defaultPrevented events', async () => {
  for (const surface of ['footer', 'drawer', 'notification']) {
    for (const link of [false, true]) {
      const h = harness({ surface, link }); const nested = h.element('span'); h.first.native.append(nested);
      assert.deepEqual(h.click(nested, true), { prevented: true, stopped: true }); await tick();
      assert.equal(h.assigned.length, 1, `${surface}/${link}`);
    }
  }
});
test('localized Shopify cart root is read-only; invalid roots fall back to slash', async () => {
  for (const root of ['/fr/', '/en-us/', '/fr/ca/', '/', '//evil.test/', 'https://evil.test/', '/../', '/%2e%2e/', '/fr?x=1/', '/fr', null, 42]) {
    const h = harness({ shopify: { routes: { root } } }); h.click(); await tick();
    assert.equal(h.fetchCalls[0][0], /^\/(?:[A-Za-z0-9_-]+\/)*$/.test(typeof root === 'string' ? root : '') ? root + 'cart.js' : '/cart.js');
    assert.equal(h.assigned.length, 1);
  }
  const h = harness({ link: true, linkHref: '/fr/checkout?ignored=provider', formAction: '/fr/cart', shopify: { routes: { root: '/fr/' } } });
  h.click(h.first.native); await tick(); assert.equal(h.assigned.length, 1); assert.equal(h.fetchCalls[0][0], '/fr/cart.js');
});
test('unsupported carts fail closed with one same-origin read and no native/payment/API fallback', async t => {
  const cases = [
    ['non USD', baseCart({}, { currency: 'CAD' })], ['missing currency', baseCart({}, { currency: undefined })],
    ['empty cart', baseCart({}, { items: [] })], ['non-array', baseCart({}, { items: {} })], ['11 items', baseCart({}, { items: Array.from({ length: 11 }, (_, index) => ({ ...baseCart().items[0], variant_id: index + 1 })) })],
    ['cart discount', baseCart({}, { total_discount: 1 })], ['missing discount', baseCart({}, { total_discount: undefined })],
    ['cart allocation', baseCart({}, { cart_level_discount_applications: [{}] })], ['cart applications', baseCart({}, { discount_applications: [{}] })],
    ...['selling_plan_allocation', 'selling_plan', 'parent_relationship'].map(key => [key, baseCart({ [key]: {} })]),
    ['requires components', baseCart({ requires_components: true })],
    ...['item_components', 'components', 'bundle_components', 'line_level_discount_allocations', 'discount_allocations', 'discounts'].flatMap(key => [[key, baseCart({ [key]: [{}] })], [`${key} non-array`, baseCart({ [key]: {} })]]),
    ['properties', baseCart({ properties: { engraving: 'PRIVATE' } })], ['quantity zero', baseCart({ quantity: 0 })], ['quantity 21', baseCart({ quantity: 21 })], ['quantity fractional', baseCart({ quantity: 1.5 })], ['quantity string', baseCart({ quantity: '2' })],
    ...['price', 'final_price', 'line_price', 'final_line_price', 'original_price', 'original_line_price', 'total_discount'].flatMap(key => [[`missing ${key}`, baseCart({ [key]: undefined })], [`fractional ${key}`, baseCart({ [key]: 1.5 })], [`mismatched ${key}`, baseCart({ [key]: 1 })]]),
    ...[9007199254740992, 0, -1, 1.5, '01', '0', '123456789012345678901', 'gid://shopify/ProductVariant/1', {}, null].map(id => [`variant ${JSON.stringify(id)}`, baseCart({ variant_id: id })]),
    ['duplicate variant', baseCart({}, { items: [baseCart().items[0], { ...baseCart().items[0] }] })], ['null item', baseCart({}, { items: [null] })],
  ];
  for (const [name, cart] of cases) await t.test(name, async () => {
    const h = harness({ cart }); assert.deepEqual(h.click(), { prevented: true, stopped: true }); await tick(); assertBlocked(h, 1);
    h.click(h.first.native); await tick(); assertBlocked(h, 1);
  });
});
test('configuration errors and foreign shop bindings never fetch or redirect and never reuse another app', async () => {
  const cases = [
    { marker: { 'data-mulch-current-shop': 'foreign.myshopify.com' } }, { shopify: { shop: 'foreign.myshopify.com' } },
    { marker: { 'data-mulch-shop-domain': 'FOREIGN.myshopify.com' } }, { marker: { 'data-mulch-client-id': 'short' } },
    { marker: { 'data-mulch-store-id': STORE.toUpperCase() } }, { marker: { 'data-mulch-app-origin': APP_ORIGIN + '/' } },
    { marker: { 'data-mulch-design-mode': 'unknown' } }, { noCrypto: true },
    { foreignSingleton: { brand: 'other-app', refresh() { throw new Error('MUST_NOT_REUSE'); } } },
  ];
  for (const input of cases) { const h = harness(input); h.click(h.first.native); await tick(); assertBlocked(h); }
});
test('theme design mode is disabled and nontransactional in Liquid and runtime detection', async () => {
  for (const input of [{ marker: { 'data-mulch-design-mode': 'true' } }, { shopify: { designMode: true } }]) {
    const h = harness(input); assert.equal(h.buttons()[0].disabled, true); h.click(h.first.native); await tick();
    assert.equal(h.fetchCalls.length, 0); assert.equal(h.assigned.length, 0);
    assert.ok(h.messages().every(message => /preview only/.test(message.textContent)));
  }
});
test('empty/unbound generic embed does not hide or intercept foreign storefront controls', async () => {
  const h = harness({ noMarker: true }); assert.equal(h.buttons().length, 0);
  assert.deepEqual(h.click(h.first.native), { prevented: false, stopped: false }); await tick(); assert.equal(h.fetchCalls.length, 0);
  h.body.append(h.marker); h.refresh(); assert.equal(h.buttons().length, 1); h.click(); await tick(); assert.equal(h.assigned.length, 1);
});
test('page-wide lock suppresses duplicate clicks across cart surfaces', async () => {
  let finish; const waitFetch = new Promise(resolve => { finish = resolve; }); const h = harness({ waitFetch });
  h.makeSurface('drawer'); h.refresh(); assert.equal(h.buttons().length, 2);
  h.click(h.buttons()[0]); h.click(h.buttons()[0]); h.click(h.buttons()[1]); h.click(h.first.native);
  assert.equal(h.fetchCalls.length, 1); assert.ok(h.buttons().every(button => button.disabled));
  finish(); await tick(); assert.equal(h.assigned.length, 1);
  h.click(h.first.native); await tick(); assert.equal(h.fetchCalls.length, 1);
});
test('section replacement and repeated nested observer scans create one replacement per connected source', async () => {
  const h = harness(); const old = h.first.surface; old.remove(); const next = h.makeSurface('drawer');
  for (let count = 0; count < 10; count++) h.refresh();
  assert.equal(h.buttons().length, 1); assert.equal(h.document.querySelectorAll('[data-mulch-embed-replacement]').length, 1);
  h.click(next.native); await tick(); assert.equal(h.assigned.length, 1);
  const newest = h.makeSurface('notification', true); h.refresh(); assert.ok(h.buttons().every(button => button.disabled));
  h.click(newest.native); await tick(); assert.equal(h.fetchCalls.length, 1);
});
test('repeat script loading retains one handler/observer and matching markers; mismatched preset permanently blocks', async () => {
  const h = harness(); h.execute(); h.execute(); assert.equal(h.observers.length, 1); assert.equal(h.listeners.get('click').length, 1);
  h.body.append(h.makeMarker()); h.refresh(); assert.equal(h.buttons().length, 1);
  const foreign = h.makeMarker({ 'data-mulch-store-id': 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }); h.body.append(foreign); h.refresh();
  h.execute(); h.click(h.first.native); await tick(); assertBlocked(h);
  foreign.remove(); h.refresh(); h.click(h.first.native); await tick(); assertBlocked(h);
});
test('preset changes/removal during pending cart read fail closed rather than using captured foreign config', async () => {
  for (const remove of [false, true]) {
    let finish; const waitFetch = new Promise(resolve => { finish = resolve; }); const h = harness({ waitFetch }); h.click();
    if (remove) h.marker.remove(); else h.marker.setAttribute('data-mulch-client-id', 'different_public_id_123456');
    h.refresh(); finish(); await tick(); assert.equal(h.fetchCalls.length, 1); assert.equal(h.assigned.length, 0); assert.ok(h.buttons().every(button => button.disabled));
  }
});
test('15-second abort blocks delayed response even if transport ignores the abort signal', async () => {
  let finish; const waitFetch = new Promise(resolve => { finish = resolve; }); const h = harness({ waitFetch }); h.click();
  h.timers[0].callback(); assert.equal(h.fetchCalls[0][1].signal.aborted, true); finish(); await tick(); assertBlocked(h, 1);
});
test('content types are parsed only as JSON; errors, oversize and malformed responses show only generic text', async () => {
  for (const contentType of ['application/json', 'text/javascript; charset=utf-8', 'application/javascript', 'Text/JavaScript; charset=UTF-8']) {
    const h = harness({ contentType }); h.click(); await tick(); assert.equal(h.assigned.length, 1);
  }
  const cases = ['text/html', 'application/jsonp', 'text/plain', null].map(contentType => ({ contentType }));
  cases.push({ ok: false }, { responseText: '{PRIVATE_MALFORMED' }, { responseText: 'window.PRIVATE_EXECUTED=true' }, { responseText: ' '.repeat(131073) },
    { contentLength: '131073' }, { contentLength: '-1' }, { contentLength: 'NaN' }, { fetchError: new Error('PRIVATE_FETCH_ERROR') }, { bodyError: new Error('PRIVATE_BODY_ERROR') });
  for (const input of cases) {
    const h = harness(input); h.click(); await tick(); assertBlocked(h, 1);
    assert.ok(h.messages().every(message => !/PRIVATE/.test(message.textContent))); assert.equal(h.window.PRIVATE_EXECUTED, undefined);
  }
  const h = harness({ requestId: 'not-a-uuid' }); h.click(); await tick(); assertBlocked(h, 0);
});
test('explicit cart updates, add-to-cart, remove and unrelated/foreign links/forms remain untouched', async () => {
  const h = harness();
  assert.deepEqual(h.click(h.first.update), { prevented: false, stopped: false });
  assert.deepEqual(h.dispatch('submit', h.first.form, h.first.update), { prevented: false, stopped: false });
  const product = h.element('form', { action: '/cart/add' }); const add = h.element('button', { name: 'add' }); product.append(add); h.body.append(product);
  assert.deepEqual(h.click(add), { prevented: false, stopped: false }); assert.deepEqual(h.dispatch('submit', product, add), { prevented: false, stopped: false });
  const remove = h.element('a', { href: '/cart/change?id=123&quantity=0' }); h.first.form.append(remove); assert.deepEqual(h.click(remove), { prevented: false, stopped: false });
  const viewCart = h.element('a', { href: '/cart' }); h.first.form.append(viewCart); assert.deepEqual(h.click(viewCart), { prevented: false, stopped: false });
  const foreign = h.element('a', { href: 'https://foreign.test/checkout' }); h.first.form.append(foreign); assert.deepEqual(h.click(foreign), { prevented: false, stopped: false });
  const outside = h.element('a', { href: '/checkout' }); h.body.append(outside); assert.deepEqual(h.click(outside), { prevented: false, stopped: false });
  const input = h.element('input', { name: 'quantity' }); h.first.form.append(input); assert.deepEqual(h.click(input), { prevented: false, stopped: false });
  await tick(); assert.equal(h.fetchCalls.length, 0); assert.equal(h.assigned.length, 0);
});
test('known checkout form submits are captured; ambiguous implicit submits block without forcing checkout', async () => {
  const h = harness(); assert.deepEqual(h.dispatch('submit', h.first.form, h.first.native), { prevented: true, stopped: true }); await tick(); assert.equal(h.assigned.length, 1);
  const implicit = harness(); assert.deepEqual(implicit.dispatch('submit', implicit.first.form, null), { prevented: true, stopped: true }); await tick(); assertBlocked(implicit);
  const outside = harness(); const form = outside.element('form', { action: '/search' }); const native = outside.element('button', { name: 'checkout' }); form.append(native); outside.body.append(form);
  assert.deepEqual(outside.dispatch('submit', form, native), { prevented: false, stopped: false }); assert.equal(outside.fetchCalls.length, 0);
});
test('standard external form-associated checkout button is replaced and intercepted without touching update', async () => {
  const h = harness(); h.first.native.remove();
  const checkout = h.element('button', { name: 'checkout', form: 'cart' }); h.body.append(checkout); h.refresh();
  assert.equal(h.buttons().length, 1); assert.deepEqual(h.click(checkout), { prevented: true, stopped: true }); await tick(); assert.equal(h.assigned.length, 1);
});
test('template uses exact Liquid shop binding, CDN schema assets and no unsafe inline JS; CSS is gated and narrow', () => {
  assert.match(liquid, /assign mulch_preset_ready = false/); assert.match(liquid, /mulch_preset_ready and shop\.permanent_domain == mulch_shop_domain/);
  assert.match(liquid, /<noscript>/); assert.match(liquid, /request\.design_mode/); assert.doesNotMatch(liquid, /<script|onclick=|onerror=|eval\(/);
  const schema = JSON.parse(liquid.match(/{% schema %}([\s\S]*?){% endschema %}/)[1]);
  assert.equal(schema.target, 'body'); assert.equal(schema.javascript, 'mulch-checkout-embed.js'); assert.equal(schema.stylesheet, 'mulch-checkout-embed.css'); assert.deepEqual(schema.settings, []);
  const hideRule = css.slice(css.indexOf('body:has'), css.indexOf('{ display: none !important; }'));
  const selectors = hideRule.split(/,\n(?=body:has)/); assert.equal(selectors.length, 3);
  assert.ok(selectors.every(selector => selector.startsWith('body:has([data-mulch-checkout-embed][data-mulch-shop-bound="true"])')));
  for (const token of ['#main-cart-footer', '#CartDrawer', 'cart-drawer', '#cart-notification', 'cart-notification', 'button[name="checkout"]', 'input[name="checkout"]', 'shopify-accelerated-checkout-cart']) assert.ok(hideRule.includes(token), token);
  assert.doesNotMatch(hideRule, /cart\/add|name="add"|name="update"|\.cart\s*\{|body\s*\{/);
});

function linkedConfig(overrides = {}) {
  return `# Existing merchant app; keep all subscriptions and release settings.\nclient_id = "${overrides.clientId ?? CLIENT}"\nname = "Existing merchant app"\napplication_url = "${overrides.origin ?? APP_ORIGIN}"\nembedded = ${overrides.embedded ?? 'false'}\n\n[build]\nautomatically_update_urls_on_dev = false\n\n[access_scopes]\nscopes = "${overrides.scopes ?? 'read_products,read_orders,write_orders'}"\noptional_scopes = []\nuse_legacy_install_flow = false\n\n[auth]\nredirect_urls = [\n  "${overrides.callback ?? CALLBACK_URL}", # exact callback\n]\n\n[webhooks]\napi_version = "${overrides.apiVersion ?? API_VERSION}"\n\n[[webhooks.subscriptions]]\ntopics = ["app/uninstalled"]\nuri = "/api/shopify/webhooks"\n\n[[webhooks.subscriptions]]\ncompliance_topics = ["customers/data_request", "customers/redact", "shop/redact"]\nuri = "/api/shopify/webhooks"\n`;
}
async function fixture(t, config = linkedConfig()) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'mulch-embed-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const appConfig = path.join(directory, 'shopify.app.toml'); await fs.writeFile(appConfig, config); await fs.mkdir(path.join(directory, 'extensions'));
  const existing = path.join(directory, 'extensions/previous-extension'); await fs.mkdir(existing); await fs.writeFile(path.join(existing, 'keep.txt'), 'KEEP_EXISTING_SOURCE\n');
  return { directory, appConfig, existing, options: { appConfig, clientId: CLIENT, storeId: STORE, appOrigin: APP_ORIGIN, shop: SHOP, output: path.join(directory, 'extensions/mulch-checkout') } };
}
async function listFiles(directory) {
  const result = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) for (const file of await listFiles(path.join(directory, entry.name))) result.push(`${entry.name}/${file}`);
    else result.push(entry.name);
  }
  return result.sort();
}
async function absent(file) { await assert.rejects(fs.lstat(file), { code: 'ENOENT' }); }

test('helper prepares exactly four public extension files and preserves linked config and other extensions byte for byte', async t => {
  const f = await fixture(t); const before = await fs.readFile(f.appConfig);
  const result = await prepareMerchantEmbed(f.options);
  assert.equal(result.output, f.options.output); assert.deepEqual(await fs.readFile(f.appConfig), before);
  assert.equal(await fs.readFile(path.join(f.existing, 'keep.txt'), 'utf8'), 'KEEP_EXISTING_SOURCE\n');
  assert.deepEqual(await listFiles(f.options.output), ['assets/mulch-checkout-embed.css', 'assets/mulch-checkout-embed.js', 'blocks/mulch-checkout.liquid', 'shopify.extension.toml']);
  const generated = await fs.readFile(path.join(f.options.output, 'blocks/mulch-checkout.liquid'), 'utf8');
  assert.match(generated, /assign mulch_preset_ready = true/); for (const value of [CLIENT, STORE, SHOP, APP_ORIGIN]) assert.ok(generated.includes(value));
  assert.doesNotMatch(generated, /__MULCH_|shpat_|client_secret|access_token|provider_id|api_key/i);
  assert.equal(await fs.readFile(path.join(f.options.output, 'assets/mulch-checkout-embed.js'), 'utf8'), source);
  await absent(path.join(f.options.output, 'shopify.app.toml'));
  assert.deepEqual(await fs.readdir(f.directory), ['extensions', 'shopify.app.toml']);
});
test('historical order scope is accepted only as an extension and never rewrites the existing merchant app', async t => {
  for (const scopes of [
    'read_products,read_orders,write_orders',
    'read_products,read_orders,write_orders,read_all_orders',
    'read_all_orders, write_orders,read_products,read_orders',
  ]) {
    const config = linkedConfig({ scopes });
    const f = await fixture(t, config);
    verifyAppConfig(config, CLIENT);
    await prepareMerchantEmbed(f.options);
    assert.equal(await fs.readFile(f.appConfig, 'utf8'), config);
    assert.equal(await fs.readFile(path.join(f.existing, 'keep.txt'), 'utf8'), 'KEEP_EXISTING_SOURCE\n');
    assert.deepEqual(await listFiles(f.options.output), ['assets/mulch-checkout-embed.css', 'assets/mulch-checkout-embed.js', 'blocks/mulch-checkout.liquid', 'shopify.extension.toml']);
  }
});
test('historical scope cannot substitute for core scopes or allow duplicates and unrelated permissions', () => {
  for (const scopes of [
    'read_all_orders',
    'read_products,read_all_orders',
    'read_products,read_orders,read_all_orders',
    'read_orders,write_orders,read_all_orders',
    'read_products,read_orders,write_orders,read_all_orders,read_all_orders',
    'read_products,read_orders,write_orders,read_all_orders,write_themes',
    'read_products,read_orders,write_orders,read_all_orders,write_customers',
    'read_products,read_orders,write_orders,read_all_orders,',
  ]) assert.throws(() => verifyAppConfig(linkedConfig({ scopes }), CLIENT), /current API scopes/);
});
test('helper rejects existing output files/directories/symlinks and never modifies them', async t => {
  for (const kind of ['directory', 'file', 'symlink']) await t.test(kind, async t => {
    const f = await fixture(t);
    if (kind === 'directory') { await fs.mkdir(f.options.output); await fs.writeFile(path.join(f.options.output, 'keep'), 'KEEP'); }
    else if (kind === 'file') await fs.writeFile(f.options.output, 'KEEP');
    else await fs.symlink(f.existing, f.options.output);
    await assert.rejects(prepareMerchantEmbed(f.options), /already exists/);
    if (kind === 'directory') assert.equal(await fs.readFile(path.join(f.options.output, 'keep'), 'utf8'), 'KEEP');
    if (kind === 'file') assert.equal(await fs.readFile(f.options.output, 'utf8'), 'KEEP');
    if (kind === 'symlink') assert.equal(await fs.readlink(f.options.output), f.existing);
    assert.equal(await fs.readFile(f.appConfig, 'utf8'), linkedConfig());
  });
});
test('helper strictly rejects malformed client IDs, secrets, canonical UUID/domain/origin violations before creating output', async t => {
  const cases = [
    ...['', 'short', 'x'.repeat(129), 'unsafe"client_id_123', 'public client id 123', 'public\nclient_id_123', 'public☃client_id_123', 'shpat_SUPER_PRIVATE_TOKEN_123', 'shpss_PRIVATE_SECRET_123', 'sk_live_PRIVATE_TOKEN_123'].map(clientId => ({ clientId })),
    ...[STORE.toUpperCase(), '{' + STORE + '}', STORE.replaceAll('-', ''), '00000000-0000-0000-0000-000000000000', STORE + ' ', STORE.replace('-12d3-', '-02d3-')].map(storeId => ({ storeId })),
    ...[APP_ORIGIN + '/', APP_ORIGIN + '/checkout', APP_ORIGIN + '?x=1', APP_ORIGIN + '#x', APP_ORIGIN.replace('https:', 'http:'), 'https://user:password@mulch-merchant-dashboard.onrender.com', APP_ORIGIN + ':443', 'https://evil.test'].map(appOrigin => ({ appOrigin })),
    ...['https://' + SHOP, SHOP + '/', SHOP.toUpperCase(), 'a,b.myshopify.com', 'merchant.example.com', '-bad.myshopify.com', 'bad-.myshopify.com', 'bad_name.myshopify.com', 'a'.repeat(64) + '.myshopify.com'].map(shop => ({ shop })),
    { clientSecret: 'PRIVATE_SECRET' }, { adminToken: 'PRIVATE_TOKEN' }, { auth: 'PRIVATE_AUTH' },
  ];
  for (const override of cases) {
    const f = await fixture(t); await assert.rejects(prepareMerchantEmbed({ ...f.options, ...override })); await absent(f.options.output);
    assert.equal(await fs.readFile(f.appConfig, 'utf8'), linkedConfig());
  }
});
test('helper accepts only exact 16–128 public ASCII client IDs and canonical UUIDs', async t => {
  for (const clientId of ['a'.repeat(16), 'Z_9-'.repeat(32)]) {
    const f = await fixture(t, linkedConfig({ clientId })); await prepareMerchantEmbed({ ...f.options, clientId });
    assert.ok((await fs.readFile(path.join(f.options.output, 'blocks/mulch-checkout.liquid'), 'utf8')).includes(clientId));
  }
});
test('helper confines output to the linked app extension path and refuses traversal, missing parents and symlink paths', async t => {
  const f = await fixture(t);
  for (const override of [
    { output: path.join(f.directory, 'elsewhere') }, { output: f.directory }, { output: f.options.output + '/' }, { output: f.directory + '/extensions/../extensions/mulch-checkout' },
    { output: 'extensions/mulch-checkout' }, { appConfig: 'shopify.app.toml' }, { appConfig: f.directory + '/./shopify.app.toml' }, { appConfig: path.join(f.directory, 'app.toml') },
  ]) { await assert.rejects(prepareMerchantEmbed({ ...f.options, ...override })); await absent(f.options.output); }
  const configLink = path.join(f.directory, 'shopify.app.linked.toml'); await fs.symlink(f.appConfig, configLink);
  await assert.rejects(prepareMerchantEmbed({ ...f.options, appConfig: configLink }), /Symlink/);
  const missing = await fixture(t); await fs.rm(path.dirname(missing.options.output), { recursive: true });
  await assert.rejects(prepareMerchantEmbed(missing.options)); await absent(missing.options.output);
  const linked = await fixture(t); const moved = path.join(linked.directory, 'real-extensions'); await fs.rename(path.dirname(linked.options.output), moved); await fs.symlink(moved, path.dirname(linked.options.output));
  await assert.rejects(prepareMerchantEmbed(linked.options), /Symlink/); await absent(path.join(moved, 'mulch-checkout'));
});
test('linked config must match exact client, origin, nonembedded mode, callback, current scopes and API version', async t => {
  const cases = [
    linkedConfig({ clientId: 'other_public_client_123' }), linkedConfig({ origin: APP_ORIGIN + '/' }), linkedConfig({ embedded: 'true' }), linkedConfig({ callback: CALLBACK_URL + '/' }),
    linkedConfig({ scopes: 'read_products,read_orders' }), linkedConfig({ scopes: 'read_products,read_orders,write_orders,write_themes' }), linkedConfig({ apiVersion: '2025-10' }),
    linkedConfig().replace('optional_scopes = []', 'optional_scopes = ["write_themes"]'), linkedConfig().replace('use_legacy_install_flow = false', 'use_legacy_install_flow = true'),
    linkedConfig().replace(`"${CALLBACK_URL}",`, `"${CALLBACK_URL}", "https://evil.test/callback",`),
    linkedConfig().replace(`client_id = "${CLIENT}"`, `# client_id = "${CLIENT}"`),
    linkedConfig().replace('embedded = false', 'embedded = false\nembedded = true'),
    linkedConfig().replace('[auth]', '[auth]\nredirect_urls = ["https://evil.test"]'),
    linkedConfig().replace('client_id =', '"client_id" ='), linkedConfig().replace('[auth]', '["auth"]'),
    linkedConfig() + '\nclient_secret = "PRIVATE_SECRET"\n',
    linkedConfig().replace('name = "Existing merchant app"', 'name = """\nclient_id = "SPOOFED_PRIVATE"\n"""'),
    linkedConfig().replace('name = "Existing merchant app"', 'name = "unterminated'),
    linkedConfig() + '\n[auth]\n', linkedConfig().replace('optional_scopes = []', 'optional_scopes = ["write_themes"'),
  ];
  for (const config of cases) { const f = await fixture(t, config); await assert.rejects(prepareMerchantEmbed(f.options)); await absent(f.options.output); assert.equal(await fs.readFile(f.appConfig, 'utf8'), config); }
});
test('config reader handles comments, hashes in strings, plain nested tables, single quotes and multiline callback arrays without rewriting', () => {
  const config = linkedConfig().replace('name = "Existing merchant app"', 'name = "Keep # comment-like text [auth] client_id=ignored"')
    .replace(`client_id = "${CLIENT}"`, `client_id = '${CLIENT}' # valid literal string`)
    .replace('read_products,read_orders,write_orders', 'write_orders, read_orders,read_products');
  verifyAppConfig(config, CLIENT);
  assert.throws(() => verifyAppConfig(config.replace('embedded = false', 'embedded = "false"'), CLIENT));
  assert.throws(() => verifyAppConfig(config.replace(`"${CALLBACK_URL}",`, `"${CALLBACK_URL}" "${CALLBACK_URL}",`), CLIENT));
  assert.throws(() => verifyAppConfig(config.replace('optional_scopes = []', 'optional_scopes = [,,,]'), CLIENT));
});
test('CLI only accepts six public arguments, never logs secrets, and cannot login/deploy or make network calls', async t => {
  const f = await fixture(t); const args = ['--app-config', f.appConfig, '--client-id', CLIENT, '--store-id', STORE, '--app-origin', APP_ORIGIN, '--shop', SHOP, '--output', f.options.output];
  assert.deepEqual(parseArguments(args), f.options);
  for (const bad of [args.slice(0, -1), [...args, '--client-secret', 'PRIVATE_SECRET'], [...args, '--deploy', 'yes'], [...args, '--client-id', CLIENT], args.map(value => value === CLIENT ? '--help' : value)]) assert.throws(() => parseArguments(bad));
  const helper = path.join(repository, 'tools/prepare-merchant-embed.mjs');
  const rejected = spawnSync(process.execPath, [helper, ...args, '--client-secret', 'PRIVATE_SECRET'], { encoding: 'utf8', env: { PATH: '', PRIVATE_ENV_SECRET: 'PRIVATE_ENV_SECRET_VALUE' } });
  assert.equal(rejected.status, 1); assert.doesNotMatch(rejected.stdout + rejected.stderr, /PRIVATE_SECRET|PRIVATE_ENV_SECRET_VALUE/); await absent(f.options.output);
  const result = spawnSync(process.execPath, [helper, ...args], { encoding: 'utf8', env: { PATH: '', PRIVATE_ENV_SECRET: 'PRIVATE_ENV_SECRET_VALUE' } });
  assert.equal(result.status, 0, result.stderr); assert.match(result.stdout, /No deployment or installation performed/);
  const helperSource = await fs.readFile(helper, 'utf8'); assert.doesNotMatch(helperSource, /process\.env|fetch\(|https?\.request|child_process|execFile|spawn\(/);
  const named = await fixture(t); const namedConfig = path.join(named.directory, 'shopify.app.merchant.toml'); await fs.rename(named.appConfig, namedConfig);
  await prepareMerchantEmbed({ ...named.options, appConfig: namedConfig }); assert.equal(await fs.readFile(namedConfig, 'utf8'), linkedConfig());
});

test('a foreign singleton without a rendered exact-shop marker cannot intercept an unbound storefront', async () => {
  const h = harness({ noMarker: true, foreignSingleton: { brand: 'foreign-app' } });
  assert.equal(h.buttons().length, 0); assert.deepEqual(h.click(h.first.native), { prevented: false, stopped: false });
  assert.deepEqual(h.dispatch('submit', h.first.form, h.first.native), { prevented: false, stopped: false });
  await tick(); assert.equal(h.fetchCalls.length, 0); assert.equal(h.assigned.length, 0);
});
test('generic relative cart forms are guarded but generic absolute/query/noncart forms outside known surfaces are not claimed', async () => {
  const h = harness(); h.first.surface.remove();
  const cart = h.element('form', { action: '/cart', id: 'theme-cart-form' }); const native = h.element('input', { name: 'checkout' }); cart.append(native); h.body.append(cart);
  h.refresh(); assert.equal(h.buttons().length, 1); assert.equal(native.disabled, true);
  assert.deepEqual(h.click(native), { prevented: true, stopped: true }); await tick(); assert.equal(h.assigned.length, 1);
  const unsupported = harness(); unsupported.first.surface.remove();
  for (const action of [`https://${SHOP}/cart`, '/cart?custom=1', '/cart/add', 'https://foreign.test/cart']) {
    const form = unsupported.element('form', { action, id: 'unreviewed-form' }); const checkout = unsupported.element('button', { name: 'checkout' }); form.append(checkout); unsupported.body.append(form); unsupported.refresh();
    assert.deepEqual(unsupported.click(checkout), { prevented: false, stopped: false });
    assert.deepEqual(unsupported.dispatch('submit', form, checkout), { prevented: false, stopped: false });
  }
  assert.equal(unsupported.buttons().length, 0); assert.equal(unsupported.fetchCalls.length, 0);
});
test('same-origin checkout query/fragment links are guarded and arbitrary query data never reaches the handoff', async () => {
  for (const linkHref of ['/checkout?token=PRIVATE&provider=PRIVATE', '/checkout#PRIVATE', '/fr/checkout#PRIVATE', `https://${SHOP}/checkout#PRIVATE`, 'checkout', './checkout']) {
    const h = harness({ link: true, linkHref, shopify: { routes: { root: '/fr/' } } });
    assert.deepEqual(h.click(h.first.native), { prevented: true, stopped: true }); await tick(); assert.equal(h.assigned.length, 1);
    assert.doesNotMatch(h.assigned[0], /PRIVATE|provider|token/);
  }
  assert.ok(css.includes('a[href^="/checkout#"]')); assert.ok(css.includes('a[href*="/checkout#"]'));
  assert.ok(css.includes('a[href$="/checkout"]')); assert.ok(css.includes('a[href="checkout"]'));
});
test('runtime entering design mode during an in-flight read never redirects', async () => {
  let finish; const waitFetch = new Promise(resolve => { finish = resolve; }); const h = harness({ waitFetch }); h.click();
  h.window.Shopify.designMode = true; finish(); await tick(); assertBlocked(h, 1);
});
test('concurrent preparations cannot overwrite each other or touch the linked configuration', async t => {
  const f = await fixture(t); const before = await fs.readFile(f.appConfig);
  const results = await Promise.allSettled([prepareMerchantEmbed(f.options), prepareMerchantEmbed(f.options)]);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter(result => result.status === 'rejected').length, 1);
  assert.deepEqual(await fs.readFile(f.appConfig), before);
  assert.deepEqual(await listFiles(f.options.output), ['assets/mulch-checkout-embed.css', 'assets/mulch-checkout-embed.js', 'blocks/mulch-checkout.liquid', 'shopify.extension.toml']);
});
