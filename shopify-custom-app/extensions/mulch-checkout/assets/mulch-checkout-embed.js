/* Source-only theme app embed. No cart mutation, cross-origin API or payment call. */
(() => {
  'use strict';
  const markerSelector = '[data-mulch-checkout-embed][data-mulch-shop-bound="true"]';
  const brand = 'mulch-checkout-embed-v1';
  const singletonKey = '__mulchCheckoutEmbed';
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const origin = 'https://mulch-merchant-dashboard.onrender.com';
  const surfaceSelector = '#main-cart-footer, #CartDrawer, cart-drawer, #cart-notification, cart-notification';
  const candidateSelector = 'button[name="checkout"], input[name="checkout"], #checkout, #CartDrawer-Checkout, a[href]';
  const buttonSelector = '[data-mulch-embed-button]';
  const errorText = 'This cart cannot use Mulch checkout right now. Please contact the merchant. No alternate checkout or payment was started.';
  const previewText = 'Theme editor preview only. Mulch checkout is disabled; no checkout or payment will be started.';
  const hasEntries = value => value != null && (!Array.isArray(value) || value.length > 0);

  // Kept identical to storefront/assets/mulch-shopper-checkout.js; parity is tested.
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
      // Shopify Ajax numeric IDs must be safe integers; do not round an opaque variant ID.
      const rawId = item.variant_id;
      const id = typeof rawId === 'number' && Number.isSafeInteger(rawId) ? String(rawId) : typeof rawId === 'string' ? rawId : '';
      if (!/^[1-9][0-9]{0,19}$/.test(id)) throw new Error('Invalid variant');
      const variantId = `gid://shopify/ProductVariant/${id}`;
      if (seen.has(variantId)) throw new Error('Duplicate variant');
      seen.add(variantId);
      return { variantId, quantity: item.quantity };
    });
  }

  const previous = window[singletonKey];
  if (previous && previous.brand === brand && typeof previous.refresh === 'function') {
    previous.refresh(); // It verifies every current marker; never reuse foreign configuration.
    return;
  }
  let status = previous ? 'conflict' : 'waiting';
  let config = null;
  let signature = null;
  const replacements = new WeakMap();
  const managed = new Set();
  let scanning = false;

  function cartRoot() {
    const root = window.Shopify?.routes?.root;
    return typeof root === 'string' && /^\/(?:[A-Za-z0-9_-]+\/)*$/.test(root) ? root : '/';
  }
  function configuration(marker) {
    const data = marker.dataset;
    const clientId = data.mulchClientId;
    const storeId = data.mulchStoreId;
    const shopDomain = data.mulchShopDomain;
    if (!/^[A-Za-z0-9_-]{16,128}$/.test(clientId || '') || !uuid.test(storeId || '') ||
      data.mulchAppOrigin !== origin || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(shopDomain || '') ||
      data.mulchCurrentShop !== shopDomain || window.Shopify?.shop != null && window.Shopify.shop !== shopDomain ||
      !['true', 'false'].includes(data.mulchDesignMode)) throw new Error('Invalid shop binding');
    return { clientId, storeId, origin, shopDomain, preview: data.mulchDesignMode === 'true' || window.Shopify?.designMode === true };
  }
  function readConfiguration() {
    const markers = Array.from(document.querySelectorAll(markerSelector));
    if (!markers.length) {
      if (config) status = 'conflict';
      return markers;
    }
    try {
      const configurations = markers.map(configuration);
      const next = JSON.stringify(configurations[0]);
      if (configurations.some(value => JSON.stringify(value) !== next) || signature !== null && signature !== next) throw new Error('Conflicting preset');
      if (signature === null) {
        signature = next;
        config = configurations[0];
        if (status === 'waiting') {
          status = config.preview ? 'preview' : window.crypto && typeof window.crypto.randomUUID === 'function' ? 'idle' : 'failed';
        }
      }
    } catch { status = 'conflict'; }
    return markers;
  }
  function isCartForm(form) {
    if (!(form instanceof HTMLFormElement)) return false;
    try {
      const action = new URL(form.getAttribute('action') || '', window.location.href);
      // Generic forms must use the exact relative action covered by the CSS guard.
      // Known Shopify cart form IDs are also covered independently by that guard.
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
  function synchronize(markers) {
    const failed = ['failed', 'conflict'].includes(status);
    const text = failed ? errorText : status === 'preview' ? previewText : '';
    markers.forEach(marker => setMessage(marker.querySelector('[data-mulch-embed-message]'), text));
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
      const markers = readConfiguration();
      if (!markers.length && !config) return;
      document.querySelectorAll(candidateSelector).forEach(source => {
        if (nativeControl(source) !== source) return;
        // Hiding is already performed by shop-bound CSS before this script starts.
        if (['button', 'input'].includes(source.tagName.toLowerCase())) source.disabled = true;
        const current = replacements.get(source);
        if (current?.wrapper.isConnected) return;
        const wrapper = document.createElement('div');
        wrapper.setAttribute('data-mulch-embed-replacement', '');
        const button = document.createElement('button');
        button.type = 'button';
        button.disabled = true;
        button.setAttribute('data-mulch-embed-button', '');
        button.textContent = 'Checkout with Mulch';
        const message = document.createElement('p');
        message.setAttribute('data-mulch-embed-message', '');
        message.setAttribute('role', 'alert');
        wrapper.append(button, message);
        source.insertAdjacentElement('afterend', wrapper);
        const entry = { source, wrapper, button, message };
        replacements.set(source, entry);
        managed.add(entry);
      });
      synchronize(markers);
    } finally { scanning = false; }
  }
  function fail() {
    if (status !== 'conflict') status = 'failed';
    synchronize(Array.from(document.querySelectorAll(markerSelector)));
  }
  async function checkout() {
    refresh();
    if (status !== 'idle') return;
    status = 'inflight';
    synchronize(Array.from(document.querySelectorAll(markerSelector)));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const requestId = window.crypto.randomUUID();
      if (!uuid.test(requestId)) throw new Error('Secure randomness unavailable');
      // Only the storefront's localized, same-origin cart is read. No cart writes.
      const response = await fetch(cartRoot() + 'cart.js', { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: { Accept: 'application/json' }, signal: controller.signal });
      const mediaType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      if (!response.ok || !['application/json', 'text/javascript', 'application/javascript'].includes(mediaType)) throw new Error('Cart unavailable');
      const length = response.headers.get('content-length');
      if (length !== null && (!/^[0-9]+$/.test(length) || Number(length) > 131072)) throw new Error('Cart too large');
      const text = await response.text();
      if (new TextEncoder().encode(text).byteLength > 131072 || controller.signal.aborted) throw new Error('Cart unavailable');
      // Shopify's JavaScript MIME is accepted only as JSON, never executed.
      const items = itemsFromCart(JSON.parse(text));
      const payload = { requestId, items };
      const fragment = btoa(JSON.stringify(payload)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
      if (fragment.length > 4096) throw new Error('Cart too large');
      refresh();
      if (status !== 'inflight' || controller.signal.aborted || config.preview || window.Shopify?.designMode === true) throw new Error('Checkout blocked');
      status = 'handed-off';
      window.location.assign(`${config.origin}/checkout/store/${config.storeId}#cart=${fragment}`);
    } catch { fail(); }
    finally { clearTimeout(timer); }
  }
  function intercept(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  document.addEventListener('click', event => {
    refresh();
    if (!config && !document.querySelectorAll(markerSelector).length) return;
    const replacement = event.target instanceof Element ? event.target.closest(buttonSelector) : null;
    if (replacement && !Array.from(managed).some(entry => entry.button === replacement)) return;
    if (!replacement && !nativeControl(event.target)) return;
    intercept(event); // Ignore defaultPrevented: never permit a theme's alternate checkout.
    void checkout();
  }, true);
  document.addEventListener('submit', event => {
    refresh();
    if (!config && !document.querySelectorAll(markerSelector).length || !isCartForm(event.target)) return;
    const replacement = event.submitter instanceof Element ? event.submitter.closest(buttonSelector) : null;
    const control = nativeControl(event.submitter);
    if (replacement && Array.from(managed).some(entry => entry.button === replacement) || control) {
      intercept(event);
      void checkout();
    } else if (!event.submitter && Array.from(document.querySelectorAll(candidateSelector)).some(source => nativeControl(source) === source && source.form === event.target)) {
      // An ambiguous implicit checkout-bearing cart submission is blocked, not forced.
      // Explicit add/update/remove submissions and non-cart forms are untouched.
      intercept(event);
      fail();
    }
  }, true);
  window[singletonKey] = Object.freeze({ brand, refresh });
  new MutationObserver(refresh).observe(document.documentElement, {
    childList: true, subtree: true, attributes: true,
    attributeFilter: ['data-mulch-client-id', 'data-mulch-store-id', 'data-mulch-app-origin', 'data-mulch-shop-domain', 'data-mulch-current-shop', 'data-mulch-design-mode', 'data-mulch-shop-bound', 'href', 'action', 'form', 'name', 'id']
  });
  // Shopify's schema JavaScript may be async in the head, before the body marker.
  document.addEventListener('DOMContentLoaded', refresh, { once: true });
  refresh();
})();
