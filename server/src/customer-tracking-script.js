import { uuid } from './security.js';

// Function source is also exercised in a VM: no browser automation or native sends in tests.
function customerTrackingBrowserRuntime(config) {
  'use strict';
  if (window.location.origin !== config.publishedOrigin || window.MulchTracking) return;
  let capability = null, sessionId = null, consent = null, generation = 0, pending = null;
  const inFlight = new Set(), tags = new Map(), initialized = new Set(), emitted = new Set();
  let googleOwned = false, metaOwned = false, expiryTimer = null;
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
  const denied = { analytics_storage: 'denied', ad_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' };
  function allowed(provider) {
    return consent?.analytics && consent.browserTags === true && (provider === 'meta' ? consent.metaAds : provider === 'google' ? consent.googleAnalytics
      : provider === 'google_ads' && consent.googleAds === true && consent.adUserData);
  }
  function loadTag(key,src) {
    if (tags.has(key)) return tags.get(key).promise;
    const element = document.createElement('script'); element.async = true; element.src = src; element.referrerPolicy = 'no-referrer';
    let resolve;
    const promise = new Promise(done => { resolve = done; });
    const timer = setTimeout(() => { element.remove(); resolve(false); },5000);
    element.onload = () => { clearTimeout(timer); resolve(true); };
    element.onerror = () => { clearTimeout(timer); element.remove(); resolve(false); };
    tags.set(key,{ element,promise,resolve,timer }); document.head.appendChild(element);
    return promise;
  }
  async function emitCommands(commands,stamp) {
    if (!Array.isArray(commands) || commands.length > 3) return;
    for (const command of commands) {
      if (stamp !== generation || !allowed(command?.provider) || !validId(command.eventId)
        || (command.expiresAt !== undefined && !(Date.parse(command.expiresAt) > Date.now()))) continue;
      const key = `${command.provider}:${command.eventId}`; if (emitted.has(key)) continue;
      const meta = command.provider === 'meta';
      if (!(meta ? /^[1-9][0-9]{1,30}$/.test(command.destinationId || '')
        : command.provider === 'google' ? /^G-[A-Z0-9]{4,30}$/.test(command.destinationId || '')
        : /^AW-[1-9][0-9]{1,19}\/[A-Za-z0-9_-]{1,80}$/.test(command.destinationId || ''))) continue;
      const names = meta ? ['PageView','AddToCart','InitiateCheckout','AddPaymentInfo','Purchase']
        : command.provider === 'google' ? ['mulch_session','mulch_cart','mulch_checkout','mulch_payment_attempt','purchase'] : ['conversion'];
      if (!names.includes(command.name) || !command.params || typeof command.params !== 'object') continue;
      // Never broadcast to arbitrary pre-existing tags or consume a client monetary assertion.
      if (meta) {
        if (window.fbq && !metaOwned) continue;
        if (!metaOwned) {
          const fbq = function() { if (fbq.callMethod) fbq.callMethod.apply(fbq,arguments); else fbq.queue.push(arguments); };
          fbq.queue = []; fbq.loaded = true; fbq.version = '2.0'; fbq.push = fbq;
          window.fbq = window._fbq = fbq; metaOwned = true;
        }
      } else {
        if (window.gtag && !googleOwned) continue;
        if (!googleOwned) {
          window.dataLayer = window.dataLayer || []; window.gtag = function() { window.dataLayer.push(arguments); };
          googleOwned = true; window.gtag('consent','default',denied); window.gtag('js',new Date());
          window.gtag('set','ads_data_redaction',true); window.gtag('set','url_passthrough',false);
        }
      }
      const loaded = await loadTag(meta ? 'meta' : 'google',meta ? 'https://connect.facebook.net/en_US/fbevents.js'
        : `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(command.destinationId.split('/')[0])}`);
      if (!loaded || stamp !== generation || !allowed(command.provider)
        || (command.expiresAt !== undefined && !(Date.parse(command.expiresAt) > Date.now()))) continue;
      emitted.add(key); // Unknown provider/browser outcome is never retried.
      if (meta) {
        window.fbq('consent','grant');
        if (!initialized.has(command.destinationId)) { window.fbq('set','autoConfig',false,command.destinationId); window.fbq('init',command.destinationId); initialized.add(command.destinationId); }
        window.fbq('trackSingle',command.destinationId,command.name,command.params,{ eventID: command.eventId });
      } else {
        window.gtag('consent','update',{ analytics_storage: consent.googleAnalytics ? 'granted' : 'denied',
          ad_storage: consent.googleAds && consent.adUserData ? 'granted' : 'denied',
          ad_user_data: consent.adUserData ? 'granted' : 'denied', ad_personalization: consent.adUserData && consent.adPersonalization ? 'granted' : 'denied' });
        const id = command.destinationId.split('/')[0];
        window[`ga-disable-${id}`] = false;
        if (!initialized.has(id)) { window.gtag('config',id,{ send_page_view:false,allow_google_signals:false,
          allow_ad_personalization_signals:consent.adUserData && consent.adPersonalization,
          ...(command.provider === 'google' ? { client_id:command.clientId } : {}), page_location:`${config.publishedOrigin}/`, page_referrer:'' }); initialized.add(id); }
        window.gtag('event',command.name,command.params);
      }
    }
  }
  async function revoke() {
    generation += 1; consent = null; sessionId = null; if (expiryTimer) clearTimeout(expiryTimer); expiryTimer = null;
    if (googleOwned) { window.gtag('consent','update',denied); for (const id of initialized) if (id.startsWith('G-')) window[`ga-disable-${id}`] = true; }
    if (metaOwned) window.fbq('consent','revoke');
    for (const tag of tags.values()) { clearTimeout(tag.timer); tag.element.remove(); tag.resolve(false); }
    tags.clear(); initialized.clear();
    const old = capability, creating = pending; capability = null;
    // A consent request already accepted by the server must finish before its revocation.
    for (const controller of inFlight) if (!creating) controller.abort();
    if (creating) { try { await creating; } catch { /* No assumed success. */ } }
    if (old) return post('revoke', {}, old, null, true);
    return { revoked: true };
  }
  async function setConsent(value) {
    const flags = ['analytics','googleAnalytics','metaAds','adUserData','adPersonalization'];
    const googleAds = value?.googleAds === true;
    if (!value || value.policyVersion !== config.policyVersion || flags.some(key => typeof value[key] !== 'boolean')
      || Object.keys(value).some(key => key !== 'policyVersion' && key !== 'googleAds' && key !== 'browserTags' && !flags.includes(key))) throw new Error('Explicit current consent choices are required.');
    if (value.browserTags !== undefined && typeof value.browserTags !== 'boolean') throw new Error('Explicit browser-tag choice required.');
    if (value.googleAds !== undefined && typeof value.googleAds !== 'boolean') throw new Error('Explicit Google Ads choice required.');
    if (googleAds && !value.adUserData) throw new Error('Google Ads requires advertising-data consent.');
    if (!value.analytics) return revoke();
    if (value.adPersonalization && !value.adUserData) throw new Error('Personalization requires advertising-data consent.');
    if (consent && JSON.stringify(consent) === JSON.stringify(value) && sessionId) return { sessionId };
    if (capability) await revoke();
    const stamp = ++generation;
    capability = token(); const access = capability;
    pending = post('consent', { ...value, requestId: window.crypto.randomUUID() }, access);
    try {
      const result = await pending;
      if (stamp === generation) { sessionId = result.sessionId; consent = { ...value };
        const remaining = Date.parse(result.expiresAt) - Date.now();
        if (Number.isFinite(remaining)) { if (remaining <= 0) { await revoke(); return { revoked:true }; } expiryTimer = setTimeout(() => { void revoke().catch(() => {}); },Math.min(remaining,86400000)); }
        await emitCommands(result.browserCommands,stamp); }
      return result;
    } finally { pending = null; }
  }
  async function track(kind, id, checkoutToken) {
    if (!consent?.analytics || !capability || !sessionId) return { recorded: false, reason: 'consent_required' };
    if (!validId(id)) throw new Error('An opaque cart or checkout ID is required.');
    if (kind !== 'cart' && (typeof checkoutToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(checkoutToken))) throw new Error('Genuine buyer checkout access is required.');
    const stamp = generation;
    const result = await post('events', { kind, ...(kind === 'cart' ? { cartId: id } : { checkoutId: id }) }, capability, checkoutToken);
    await emitCommands(result.browserCommands,stamp); return result;
  }
  window.MulchTracking = Object.freeze({ policyVersion: config.policyVersion, setConsent, revoke,
    trackCart: id => track('cart', id),
    trackCheckout: (id, access) => track('checkout', id, access),
    trackPaymentAttempt: (id, access) => track('payment_attempt', id, access),
    trackVerifiedPayment: async (id, access) => {
      if (!consent?.analytics || !capability || !sessionId) return { recorded:false,reason:'consent_required' };
      if (!validId(id) || typeof access !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(access)) throw new Error('Genuine buyer checkout access is required.');
      const stamp = generation, result = await post('receipt',{ checkoutId:id },capability,access);
      await emitCommands(result.browserCommands,stamp); return result;
    } });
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
