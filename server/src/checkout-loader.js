import { fail } from './security.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHOP_DOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/;

const LOADER_CSS = `html[data-mulch-loader-bound="true"] :is(
  #main-cart-footer, #CartDrawer, cart-drawer, #cart-notification, cart-notification,
  form#cart, form#CartDrawer-Form, form[action="/cart"], form[action^="/"][action$="/cart"]
) :is(
  button[name="checkout"], input[name="checkout"], button#checkout, input#checkout,
  button#CartDrawer-Checkout, input#CartDrawer-Checkout,
  a[href="/checkout"], a[href^="/checkout?"], a[href^="/checkout#"],
  a[href="checkout"], a[href^="checkout?"], a[href^="checkout#"],
  a[href$="/checkout"], a[href*="/checkout?"], a[href*="/checkout#"]
),
html[data-mulch-loader-bound="true"] :is(
  button[name="checkout"][form="cart"], input[name="checkout"][form="cart"],
  button[name="checkout"][form="CartDrawer-Form"], input[name="checkout"][form="CartDrawer-Form"],
  button#checkout, input#checkout, button#CartDrawer-Checkout, input#CartDrawer-Checkout
),
html[data-mulch-loader-bound="true"] :is(
  #main-cart-footer, #CartDrawer, cart-drawer, #cart-notification, cart-notification,
  form#cart, form#CartDrawer-Form, form[action="/cart"], form[action^="/"][action$="/cart"]
) :is(
  .shopify-payment-button, .shopify-payment-button__more-options,
  .additional-checkout-buttons, [data-shopify-buttoncontainer],
  shopify-accelerated-checkout, shopify-accelerated-checkout-cart
) { display: none !important; }
[data-mulch-loader-replacement] { display: block; margin-block: 0.75rem; }
[data-mulch-loader-button] {
  display: inline-block; padding: 0.85rem 1.25rem; border: 1px solid currentColor;
  border-radius: 0.25rem; background: #173e2a; color: #fff; cursor: pointer;
  font: inherit; width: 100%;
}
[data-mulch-loader-button]:disabled { opacity: 0.65; cursor: not-allowed; }
[data-mulch-loader-message] { margin-block: 0.75rem; }
[data-mulch-loader-message][hidden] { display: none !important; }`;

function validateOrigin(appOrigin) {
  if (typeof appOrigin !== 'string' || appOrigin.length > 2048 ||
      /[\s\u0000-\u001f\u007f\\<>"'`{}]/.test(appOrigin)) {
    fail('loader_unavailable', 'Checkout loader origin is not configured.', 503);
  }
  let parsed;
  try { parsed = new URL(appOrigin); } catch {
    fail('loader_unavailable', 'Checkout loader origin is not configured.', 503);
  }
  if (parsed.protocol !== 'https:' || parsed.origin !== appOrigin || parsed.username ||
      parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    fail('loader_unavailable', 'Checkout loader origin is not configured.', 503);
  }
  return parsed.origin;
}

export function parseCheckoutLoaderQuery(url, appOrigin) {
  const origin = validateOrigin(appOrigin);
  const entries = Array.from(url.searchParams.entries());
  if (entries.length !== 2) {
    fail('invalid_input', 'Checkout loader requires exact store and shop query parameters.');
  }
  const seen = new Map();
  for (const [key, value] of entries) {
    if ((key !== 'store' && key !== 'shop') || seen.has(key)) {
      fail('invalid_input', 'Checkout loader requires exact store and shop query parameters.');
    }
    seen.set(key, value);
  }
  const storeId = seen.get('store');
  const shopDomain = seen.get('shop');
  if (typeof storeId !== 'string' || storeId.length !== 36 || !UUID.test(storeId)) {
    fail('invalid_input', 'Checkout loader store parameter must be a canonical lowercase UUID.');
  }
  if (typeof shopDomain !== 'string' || shopDomain.length > 128 || !SHOP_DOMAIN.test(shopDomain)) {
    fail('invalid_input', 'Checkout loader shop parameter must be a canonical shop.myshopify.com domain.');
  }
  return { storeId, shopDomain, appOrigin: origin };
}

export function renderCheckoutLoader({ storeId, shopDomain, appOrigin }) {
  return `/* Hosted Mulch storefront checkout loader. No cart mutation, cross-origin API or payment call. */
(() => {
  'use strict';
  const brand = 'mulch-checkout-loader-v1';
  const singletonKey = '__mulchCheckoutLoader';
  const storeId = ${JSON.stringify(storeId)};
  const shopDomain = ${JSON.stringify(shopDomain)};
  const origin = ${JSON.stringify(appOrigin)};
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const surfaceSelector = '#main-cart-footer, #CartDrawer, cart-drawer, #cart-notification, cart-notification';
  const candidateSelector = 'button[name="checkout"], input[name="checkout"], #checkout, #CartDrawer-Checkout, a[href]';
  const buttonSelector = '[data-mulch-loader-button]';
  const errorText = 'This cart cannot use Mulch checkout right now. Please contact the merchant. No alternate checkout or payment was started.';
  const previewText = 'Theme editor preview only. Mulch checkout is disabled; no checkout or payment will be started.';
  const guardCss = ${JSON.stringify(LOADER_CSS)};
  const hasEntries = value => value != null && (!Array.isArray(value) || value.length > 0);

  function itemsFromCart(cart) {
    if (!cart || cart.currency !== 'USD' || !Array.isArray(cart.items) || cart.items.length < 1 || cart.items.length > 10 ||
      !Number.isSafeInteger(cart.total_discount) || cart.total_discount !== 0 || hasEntries(cart.cart_level_discount_applications) || hasEntries(cart.discount_applications)) throw new Error('Unsupported cart');
    const seen = new Set();
    return cart.items.map(item => {
      if (!item || item.selling_plan_allocation || item.selling_plan || item.requires_components || item.parent_relationship ||
        hasEntries(item.item_components) || hasEntries(item.components) || hasEntries(item.bundle_components) || hasEntries(item.line_level_discount_allocations) ||
        hasEntries(item.discount_allocations) || hasEntries(item.discounts) || hasEntries(item.properties) && Object.keys(item.properties).length > 0 ||
        !Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 20 ||
        !Number.isSafeInteger(item.price) || !Number.isSafeInteger(item.final_price) || item.price !== item.final_price ||
        !Number.isSafeInteger(item.line_price) || !Number.isSafeInteger(item.final_line_price) || item.line_price !== item.final_line_price ||
        !Number.isSafeInteger(item.original_price) || item.original_price !== item.price ||
        !Number.isSafeInteger(item.original_line_price) || item.original_line_price !== item.line_price ||
        !Number.isSafeInteger(item.total_discount) || item.total_discount !== 0) throw new Error('Unsupported item');
      const rawId = item.variant_id;
      const id = typeof rawId === 'number' && Number.isSafeInteger(rawId) ? String(rawId) : typeof rawId === 'string' ? rawId : '';
      if (!/^[1-9][0-9]{0,19}$/.test(id)) throw new Error('Invalid variant');
      const variantId = \`gid://shopify/ProductVariant/\${id}\`;
      if (seen.has(variantId)) throw new Error('Duplicate variant');
      seen.add(variantId);
      return { variantId, quantity: item.quantity };
    });
  }

  const signature = JSON.stringify({ storeId, shopDomain, origin });
  const previous = window[singletonKey];
  if (previous && previous.brand === brand && typeof previous.refresh === 'function') {
    if (previous.signature !== signature && typeof previous.conflict === 'function') previous.conflict();
    else previous.refresh();
    return;
  }

  let status = previous ? 'conflict' : 'waiting';
  const replacements = new WeakMap();
  const managed = new Set();
  let scanning = false;

  function shopMatches() {
    return window.Shopify?.shop == null || window.Shopify.shop === shopDomain;
  }
  function inDesignMode() {
    return window.Shopify?.designMode === true;
  }
  function ensureStyle() {
    if (!document.documentElement) return;
    if (!shopMatches()) return;
    document.documentElement.setAttribute('data-mulch-loader-bound', 'true');
    if (document.querySelector('style[data-mulch-loader-style="true"]')) return;
    const style = document.createElement('style');
    style.setAttribute('data-mulch-loader-style', 'true');
    style.textContent = guardCss;
    (document.head || document.documentElement).appendChild(style);
  }
  function evaluateStatus() {
    if (status === 'conflict') return;
    if (!shopMatches()) { status = 'conflict'; return; }
    if (inDesignMode()) { status = 'preview'; return; }
    if (status === 'waiting') {
      status = window.crypto && typeof window.crypto.randomUUID === 'function' ? 'idle' : 'failed';
    }
  }
  function cartRoot() {
    const root = window.Shopify?.routes?.root;
    return typeof root === 'string' && /^\\/(?:[A-Za-z0-9_-]+\\/)*$/.test(root) ? root : '/';
  }
  function isCartForm(form) {
    if (!(form instanceof HTMLFormElement)) return false;
    try {
      const action = new URL(form.getAttribute('action') || '', window.location.href);
      if (!['cart', 'CartDrawer-Form'].includes(form.id) && form.getAttribute('action') !== action.pathname) return false;
      return action.origin === window.location.origin && [cartRoot() + 'cart', '/cart'].includes(action.pathname);
    } catch { return false; }
  }
  function nativeControl(node) {
    if (!(node instanceof Element)) return null;
    const control = node.closest(candidateSelector);
    if (!control) return null;
    const tag = control.tagName.toLowerCase();
    if (tag === 'a') {
      try {
        const link = new URL(control.getAttribute('href'), window.location.href);
        if (link.origin !== window.location.origin || ![cartRoot() + 'checkout', '/checkout'].includes(link.pathname)) return null;
      } catch { return null; }
    } else if (!['button', 'input'].includes(tag) || control.getAttribute('name') !== 'checkout' && !['checkout', 'CartDrawer-Checkout'].includes(control.id)) return null;
    if (control.closest(surfaceSelector) || isCartForm(control.closest('form')) ||
      ['checkout', 'CartDrawer-Checkout'].includes(control.id) ||
      ['cart', 'CartDrawer-Form'].includes(control.getAttribute('form')) && isCartForm(control.form)) return control;
    return null;
  }
  function setMessage(message, text) {
    if (!message) return;
    if (message.textContent !== text) message.textContent = text;
    message.hidden = !text;
  }
  function synchronize() {
    const failed = ['failed', 'conflict'].includes(status);
    const text = failed ? errorText : status === 'preview' ? previewText : '';
    for (const entry of managed) {
      if (!entry.wrapper.isConnected || !entry.source.isConnected) {
        if (entry.wrapper.isConnected) entry.wrapper.remove();
        managed.delete(entry);
        continue;
      }
      entry.button.disabled = status !== 'idle';
      setMessage(entry.message, text);
    }
  }
  function refresh() {
    if (scanning) return;
    scanning = true;
    try {
      evaluateStatus();
      if (!shopMatches()) { synchronize(); return; }
      ensureStyle();
      document.querySelectorAll(candidateSelector).forEach(source => {
        if (nativeControl(source) !== source) return;
        if (['button', 'input'].includes(source.tagName.toLowerCase())) source.disabled = true;
        const current = replacements.get(source);
        if (current?.wrapper.isConnected) return;
        const wrapper = document.createElement('div');
        wrapper.setAttribute('data-mulch-loader-replacement', '');
        const button = document.createElement('button');
        button.type = 'button';
        button.disabled = true;
        button.setAttribute('data-mulch-loader-button', '');
        button.textContent = 'Checkout with Mulch';
        const message = document.createElement('p');
        message.setAttribute('data-mulch-loader-message', '');
        message.setAttribute('role', 'alert');
        wrapper.append(button, message);
        source.insertAdjacentElement('afterend', wrapper);
        const entry = { source, wrapper, button, message };
        replacements.set(source, entry);
        managed.add(entry);
      });
      synchronize();
    } finally { scanning = false; }
  }
  function failCheckout() {
    if (status !== 'conflict') status = 'failed';
    synchronize();
  }
  function markConflict() {
    status = 'conflict';
    synchronize();
  }
  async function checkout() {
    refresh();
    if (status !== 'idle') return;
    status = 'inflight';
    synchronize();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const requestId = window.crypto.randomUUID();
      if (!uuid.test(requestId)) throw new Error('Secure randomness unavailable');
      const response = await fetch(cartRoot() + 'cart.js', { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: { Accept: 'application/json' }, signal: controller.signal });
      const mediaType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      if (!response.ok || !['application/json', 'text/javascript', 'application/javascript'].includes(mediaType)) throw new Error('Cart unavailable');
      const length = response.headers.get('content-length');
      if (length !== null && (!/^[0-9]+$/.test(length) || Number(length) > 131072)) throw new Error('Cart too large');
      const text = await response.text();
      if (new TextEncoder().encode(text).byteLength > 131072 || controller.signal.aborted) throw new Error('Cart unavailable');
      const items = itemsFromCart(JSON.parse(text));
      const payload = { requestId, items };
      const fragment = btoa(JSON.stringify(payload)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
      if (fragment.length > 4096) throw new Error('Cart too large');
      refresh();
      if (status !== 'inflight' || controller.signal.aborted || inDesignMode() || !shopMatches()) throw new Error('Checkout blocked');
      status = 'handed-off';
      window.location.assign(\`\${origin}/checkout/store/\${storeId}#cart=\${fragment}\`);
    } catch { failCheckout(); }
    finally { clearTimeout(timer); }
  }
  function intercept(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  document.addEventListener('click', event => {
    refresh();
    if (!shopMatches()) return;
    const replacement = event.target instanceof Element ? event.target.closest(buttonSelector) : null;
    if (replacement && !Array.from(managed).some(entry => entry.button === replacement)) return;
    if (!replacement && !nativeControl(event.target)) return;
    intercept(event);
    void checkout();
  }, true);
  document.addEventListener('submit', event => {
    refresh();
    if (!shopMatches() || !isCartForm(event.target)) return;
    const replacement = event.submitter instanceof Element ? event.submitter.closest(buttonSelector) : null;
    const control = nativeControl(event.submitter);
    if (replacement && Array.from(managed).some(entry => entry.button === replacement) || control) {
      intercept(event);
      void checkout();
    } else if (!event.submitter && Array.from(document.querySelectorAll(candidateSelector)).some(source => nativeControl(source) === source && source.form === event.target)) {
      intercept(event);
      failCheckout();
    }
  }, true);
  window[singletonKey] = Object.freeze({ brand, signature, refresh, conflict: markConflict });
  new MutationObserver(refresh).observe(document.documentElement, {
    childList: true, subtree: true, attributes: true,
    attributeFilter: ['href', 'action', 'form', 'name', 'id']
  });
  document.addEventListener('DOMContentLoaded', refresh, { once: true });
  refresh();
})();
`;
}

export function buildCheckoutLoader(url, appOrigin) {
  const params = parseCheckoutLoaderQuery(url, appOrigin);
  const body = Buffer.from(renderCheckoutLoader(params), 'utf8');
  return { body, contentType: 'text/javascript; charset=utf-8' };
}
