import { uuid } from './security.js';

// Function source is also exercised in a VM: no browser automation or native sends in tests.
function customerTrackingBrowserRuntime(config) {
  'use strict';
  if (window.location.origin !== config.publishedOrigin || window.MulchTracking) return;
  let capability = null, sessionId = null, consent = null, generation = 0, pending = null;
  const inFlight = new Set();
  const base = `${config.appOrigin}/api/tracking/stores/${config.storeId}`;
  const validId = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
  const token = () => {
    const bytes = new Uint8Array(32); window.crypto.getRandomValues(bytes);
    return btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  };
  async function post(path, body, access, checkoutToken, keepalive = false) {
    const controller = new AbortController(); inFlight.add(controller);
    try {
      const response = await window.fetch(`${base}/${path}`, { method: 'POST', mode: 'cors', credentials: 'omit', cache: 'no-store',
        referrerPolicy: 'no-referrer', signal: controller.signal, keepalive,
        headers: { 'Content-Type': 'application/json', 'X-Mulch-Tracking-Token': access,
          ...(checkoutToken ? { 'X-Mulch-Checkout-Token': checkoutToken } : {}) }, body: JSON.stringify(body) });
      if (!response.ok) throw new Error('Tracking request was not accepted.');
      return await response.json();
    } finally { inFlight.delete(controller); }
  }
  async function revoke() {
    generation += 1; consent = null; sessionId = null;
    const old = capability, creating = pending; capability = null;
    // A consent request already accepted by the server must finish before its revocation.
    for (const controller of inFlight) if (!creating) controller.abort();
    if (creating) { try { await creating; } catch { /* No assumed success. */ } }
    if (old) return post('revoke', {}, old, null, true);
    return { revoked: true };
  }
  async function setConsent(value) {
    const flags = ['analytics','googleAnalytics','metaAds','adUserData','adPersonalization'];
    if (!value || value.policyVersion !== config.policyVersion || flags.some(key => typeof value[key] !== 'boolean')
      || Object.keys(value).some(key => key !== 'policyVersion' && !flags.includes(key))) throw new Error('Explicit current consent choices are required.');
    if (!value.analytics) return revoke();
    if (value.adPersonalization && !value.adUserData) throw new Error('Personalization requires advertising-data consent.');
    if (consent && JSON.stringify(consent) === JSON.stringify(value) && sessionId) return { sessionId };
    if (capability) await revoke();
    const stamp = ++generation;
    capability = token(); const access = capability;
    pending = post('consent', { ...value, requestId: window.crypto.randomUUID() }, access);
    try {
      const result = await pending;
      if (stamp === generation) { sessionId = result.sessionId; consent = { ...value }; }
      return result;
    } finally { pending = null; }
  }
  async function track(kind, id, checkoutToken) {
    if (!consent?.analytics || !capability || !sessionId) return { recorded: false, reason: 'consent_required' };
    if (!validId(id)) throw new Error('An opaque cart or checkout ID is required.');
    if (kind !== 'cart' && (typeof checkoutToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(checkoutToken))) throw new Error('Genuine buyer checkout access is required.');
    return post('events', { kind, ...(kind === 'cart' ? { cartId: id } : { checkoutId: id }) }, capability, checkoutToken);
  }
  window.MulchTracking = Object.freeze({ policyVersion: config.policyVersion, setConsent, revoke,
    trackCart: id => track('cart', id),
    trackCheckout: (id, access) => track('checkout', id, access),
    trackPaymentAttempt: (id, access) => track('payment_attempt', id, access) });
}
export function renderCustomerTrackingScript({ storeId, appOrigin, publishedOrigin, policyVersion = 'mulch-tracking-2026-12-10' }) {
  uuid(storeId);
  for (const value of [appOrigin, publishedOrigin]) {
    const parsed = new URL(value);
    if (parsed.protocol !== 'https:' || parsed.origin !== value || parsed.username || parsed.password || parsed.port) throw new TypeError('Exact HTTPS origins required');
  }
  const config = JSON.stringify({ storeId, appOrigin, publishedOrigin, policyVersion }).replaceAll('<', '\\u003c');
  return `/* Mulch first-party tracking: no collection until explicit consent. */\n(${customerTrackingBrowserRuntime.toString()})(${config});\n`;
}
