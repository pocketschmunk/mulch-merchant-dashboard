/* Manual opt-in source connector. No native-provider configuration, payment API or cart mutation. */
(() => {
  'use strict';
  if (window.__mulchShopperConnectorInstalled) return;
  window.__mulchShopperConnectorInstalled = true;
  const selector = '[data-mulch-shopper-checkout]';
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const active = new WeakSet();
  const errorText = 'This cart cannot use Mulch checkout right now. Please contact the merchant. No alternate checkout or payment was started.';
  const fail = wrapper => {
    const message = wrapper.querySelector('[data-mulch-checkout-message]');
    if (message) { message.hidden = false; message.textContent = errorText; }
    wrapper.querySelectorAll('button[name="checkout"], input[name="checkout"], [data-mulch-checkout-button]').forEach(button => { button.disabled = true; });
    active.delete(wrapper);
  };
  const hasEntries = value => value != null && (!Array.isArray(value) || value.length > 0);
  function configuration(wrapper) {
    const origin = wrapper.dataset.mulchAppOrigin, storeId = wrapper.dataset.mulchStoreId;
    const parsed = new URL(origin);
    if (parsed.protocol !== 'https:' || parsed.origin !== origin || parsed.username || parsed.password || parsed.search || parsed.hash || !uuid.test(storeId || '')) throw new Error('Unconfigured connector');
    return { origin, storeId: storeId.toLowerCase() };
  }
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
  async function checkout(wrapper) {
    if (active.has(wrapper)) return;
    active.add(wrapper);
    wrapper.querySelectorAll('button[name="checkout"], input[name="checkout"], [data-mulch-checkout-button]').forEach(button => { button.disabled = true; });
    const message = wrapper.querySelector('[data-mulch-checkout-message]');
    if (message) { message.hidden = true; message.textContent = ''; }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const config = configuration(wrapper);
      if (!window.crypto || typeof window.crypto.randomUUID !== 'function') throw new Error('Secure randomness unavailable');
      // Read the storefront cart only. No cross-origin API, private key, prices, PII or provider IDs enter the fragment.
      const response = await fetch('/cart.js', { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', headers: { Accept: 'application/json' }, signal: controller.signal });
      // Shopify can label /cart.js JSON as JavaScript. Parse JSON only; never execute it.
      const mediaType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
      if (!response.ok || !['application/json', 'text/javascript', 'application/javascript'].includes(mediaType)) throw new Error('Cart unavailable');
      const items = itemsFromCart(await response.json());
      const payload = { requestId: window.crypto.randomUUID(), items };
      const fragment = btoa(JSON.stringify(payload)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
      if (fragment.length > 4096) throw new Error('Cart too large');
      window.location.assign(`${config.origin}/checkout/store/${config.storeId}#cart=${fragment}`);
    } catch { fail(wrapper); }
    finally { clearTimeout(timer); }
  }
  const checkoutControl = node => node instanceof Element ? node.closest('button[name="checkout"], input[name="checkout"], [data-mulch-checkout-button], a[href*="/checkout"]') : null;
  // Capture before the theme's native checkout handlers. Other cart actions remain untouched.
  document.addEventListener('click', event => {
    const control = checkoutControl(event.target), wrapper = control?.closest(selector);
    if (!wrapper) return;
    event.preventDefault(); event.stopImmediatePropagation(); void checkout(wrapper);
  }, true);
  document.addEventListener('submit', event => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    const control = checkoutControl(event.submitter);
    let wrapper = control?.closest(selector);
    if (!wrapper && (control || !event.submitter && form.querySelector('[name="checkout"]'))) {
      // Only explicitly configured cart form IDs are intercepted. Ordinary update submissions never fall through this branch.
      wrapper = Array.from(document.querySelectorAll(selector)).find(candidate => candidate.dataset.mulchCartFormId && candidate.dataset.mulchCartFormId === form.id);
    }
    if (!wrapper) return;
    event.preventDefault(); event.stopImmediatePropagation(); void checkout(wrapper);
  }, true);
  const initialized = new WeakSet();
  function initialize(wrapper) {
    if (initialized.has(wrapper)) return;
    initialized.add(wrapper);
    try {
      configuration(wrapper);
      if (!window.crypto || typeof window.crypto.randomUUID !== 'function') throw new Error('Secure randomness unavailable');
      wrapper.querySelectorAll('[data-mulch-checkout-button]').forEach(button => { button.type = 'button'; button.disabled = false; });
      const message = wrapper.querySelector('[data-mulch-checkout-message]');
      if (message) { message.hidden = true; message.textContent = ''; }
    } catch { fail(wrapper); }
  }
  document.querySelectorAll(selector).forEach(initialize);
  // Theme cart drawers may replace their section after the deferred script ran.
  new MutationObserver(records => {
    records.forEach(record => record.addedNodes.forEach(node => {
      if (!(node instanceof Element)) return;
      if (node.matches(selector)) initialize(node);
      node.querySelectorAll(selector).forEach(initialize);
    }));
  }).observe(document.documentElement, { childList: true, subtree: true });
})();
