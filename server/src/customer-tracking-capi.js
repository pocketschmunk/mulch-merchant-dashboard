import { createHash } from 'node:crypto';
import { major, minor } from '@mulch/merchant-fees/src/policy.js';

/** Official contracts checked 2026-12-20 (no external events sent):
 * https://developers.facebook.com/documentation/ads-commerce/conversions-api/parameters/server-event
 * https://developers.facebook.com/docs/marketing-api/conversions-api/using-the-api/
 * https://developers.google.com/analytics/devguides/collection/protocol/ga4/reference
 * https://developers.google.com/analytics/devguides/collection/protocol/ga4/reference/events
 * HTTP receipt is not proof of report attribution. No constructor I/O.
 */
const metaNames = { session: 'PageView', cart: 'AddToCart', checkout: 'InitiateCheckout', payment_attempt: 'AddPaymentInfo', payment: 'Purchase' };
const googleNames = { session: 'mulch_session', cart: 'mulch_cart', checkout: 'mulch_checkout', payment_attempt: 'mulch_payment_attempt', payment: 'purchase' };
const validSecret = value => typeof value === 'string' && value.length >= 8 && value.length <= 4096 && !/[\s\u0000-\u001f\u007f]/.test(value);
const validId = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
export function trackingProviderConsent(provider, session) {
  if (session?.analytics !== true || session.revoked_at) return false;
  if (session.expires_at !== undefined && !(Date.parse(session.expires_at) > Date.now())) return false;
  return provider === 'meta' ? session.meta_ads === true : provider === 'google' && session.google_analytics === true;
}
function purchase(event) {
  if (event.source !== 'verified-fee-ledger' || event.currency !== 'USD' || !/^pay_[A-Za-z0-9]{1,100}$/.test(event.payment_id || '')
    || minor(event.gross_minor) <= 0n || !Array.isArray(event.items) || event.items.length < 1 || event.items.length > 10) throw new Error('Unverified purchase');
  for (const item of event.items) if (!/^gid:\/\/shopify\/ProductVariant\/[1-9][0-9]{0,19}$/.test(item.variantId || '')
    || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 20) throw new Error('Invalid purchase item');
  if (event.net_goods_verified === true) {
    const total = event.items.reduce((sum, item) => sum + minor(item.unitPriceMinor) * BigInt(item.quantity), 0n);
    if (total !== minor(event.goods_minor) || total + minor(event.shipping_minor) + minor(event.tax_minor) !== minor(event.gross_minor)) throw new Error('Unverified net purchase');
  }
}
export function trackingProviderPayload(provider, event, session) {
  if (!trackingProviderConsent(provider, session)) throw new Error('Tracking consent missing');
  const occurred = new Date(event.occurred_at).getTime();
  const consentAt = Date.parse(session.consent_at);
  let origin; try { origin = new URL(session.origin); } catch { throw new Error('Invalid session'); }
  if (!validId(event.id) || !validId(session.id) || !Number.isFinite(occurred) || !Object.hasOwn(metaNames, event.kind)
    || !Number.isFinite(consentAt) || occurred < consentAt || origin.protocol !== 'https:' || origin.origin !== session.origin
    || origin.username || origin.password || origin.port) throw new Error('Invalid event');
  if (event.kind === 'payment') purchase(event);
  if (provider === 'meta') {
    if (typeof session.user_agent !== 'string' || !/^[\x20-\x7e]+$/.test(session.user_agent) || Buffer.byteLength(session.user_agent) > 512) throw new Error('Consented browser agent missing');
    return { data: [{ event_name: metaNames[event.kind], event_time: Math.floor(occurred / 1000),
      action_source: 'website', event_source_url: `${session.origin}/`, event_id: event.id,
      user_data: { external_id: [createHash('sha256').update(session.id).digest('hex')], client_user_agent: session.user_agent },
      ...(event.kind === 'payment' ? { custom_data: { currency: event.currency, value: major(event.gross_minor), order_id: event.payment_id } } : {}) }] };
  }
  if (provider !== 'google') throw new Error('Unsupported destination');
  const sessionId = Math.floor(consentAt / 1000);
  if (!Number.isSafeInteger(sessionId) || sessionId <= 0) throw new Error('Invalid session');
  return { client_id: session.id, timestamp_micros: occurred * 1000,
    consent: { ad_user_data: session.ad_user_data === true ? 'GRANTED' : 'DENIED',
      ad_personalization: session.ad_user_data === true && session.ad_personalization === true ? 'GRANTED' : 'DENIED' },
    events: [{ name: googleNames[event.kind], params: { session_id: sessionId,
      ...(event.kind === 'payment' ? { transaction_id: event.payment_id, currency: event.currency,
        // GA4 value excludes tax and shipping. Never derive item tax allocations from a gross receipt.
        ...(event.net_goods_verified === true ? { value: major(event.goods_minor), shipping: major(event.shipping_minor), tax: major(event.tax_minor) } : {}),
        items: event.items.map(item => ({ item_id: item.variantId, quantity: item.quantity,
          ...(event.net_goods_verified === true ? { price: major(item.unitPriceMinor) } : {}) })) } : {}) } }] };
}
async function boundedJson(response) {
  if (!response.body) return null;
  const reader = response.body.getReader(); let size = 0; const chunks = [];
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.byteLength; if (size > 32768) { await reader.cancel(); return null; } chunks.push(value);
    }
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
  } finally { reader.releaseLock(); }
}
export function createCustomerTrackingCapi({ env = {}, secrets, fetchImpl = globalThis.fetch } = {}) {
  const settings = Object.freeze({ ...env });
  const enabled = settings.MULCH_TRACKING_CAPI_ENABLED === 'yes';
  const approved = enabled && settings.MULCH_TRACKING_CAPI_APPROVED === 'yes';
  function targetValid(target) {
    return validId(target?.storeId) && (target.provider === 'meta' ? /^[1-9][0-9]{1,30}$/.test(target.destinationId || '')
      : target.provider === 'google' && /^G-[A-Z0-9]{4,30}$/.test(target.destinationId || ''));
  }
  async function credentials(target) {
    if (!approved || !targetValid(target) || typeof fetchImpl !== 'function') return null;
    let value;
    if (secrets?.resolveTrackingDestination) {
      value = await secrets.resolveTrackingDestination({ storeId: target.storeId, provider: target.provider, destinationId: target.destinationId });
    } else {
      const meta = target.provider === 'meta';
      value = { approved: true, storeId: settings[meta ? 'MULCH_TRACKING_META_STORE_ID' : 'MULCH_TRACKING_GOOGLE_STORE_ID'],
        provider: target.provider, destinationId: settings[meta ? 'MULCH_TRACKING_META_PIXEL_ID' : 'MULCH_TRACKING_GOOGLE_MEASUREMENT_ID'],
        secret: settings[meta ? 'MULCH_TRACKING_META_ACCESS_TOKEN' : 'MULCH_TRACKING_GOOGLE_API_SECRET'],
        graphVersion: settings.MULCH_TRACKING_META_GRAPH_VERSION, region: settings.MULCH_TRACKING_GOOGLE_REGION ?? 'global' };
    }
    if (value?.approved !== true || value.storeId !== target.storeId || value.provider !== target.provider
      || value.destinationId !== target.destinationId || !validSecret(value.secret)) return null;
    if (target.provider === 'meta' && !/^v[1-9][0-9]{0,2}\.0$/.test(value.graphVersion || '')) return null;
    if (target.provider === 'google' && !['global','eu'].includes(value.region ?? 'global')) return null;
    return value;
  }
  return Object.freeze({
    configured: approved,
    async diagnose(target) {
      if (!enabled) return { ready: false, issue: 'delivery_disabled' };
      if (!approved) return { ready: false, issue: 'approval_missing' };
      if (!targetValid(target)) return { ready: false, issue: 'destination_invalid' };
      try { return await credentials(target) ? { ready: true, issue: null } : { ready: false, issue: 'credentials_unavailable' }; }
      catch { return { ready: false, issue: 'credentials_unavailable' }; }
    },
    async canSend(target) { try { return !!(await credentials(target)); } catch { return false; } },
    async send(target, event, session) {
      let secret, payload;
      try {
        secret = await credentials(target); if (!secret) return { state: 'rejected', issue: 'destination_unavailable' };
        if (event.store_id !== target.storeId || session.store_id !== target.storeId || event.session_id !== session.id) return { state: 'rejected', issue: 'provider_rejected' };
        const age = Date.now() - new Date(event.occurred_at).getTime();
        const maxAge = target.provider === 'meta' ? 7 * 86400000 : 72 * 3600000;
        if (age < -60000 || age >= maxAge) return { state: 'rejected', issue: 'expired' };
        payload = trackingProviderPayload(target.provider, event, session);
      } catch { return { state: 'rejected', issue: 'provider_rejected' }; }
      const body = JSON.stringify(payload); if (Buffer.byteLength(body) > 65536) return { state: 'rejected', issue: 'provider_rejected' };
      const meta = target.provider === 'meta';
      const endpoint = meta ? `https://graph.facebook.com/${secret.graphVersion}/${target.destinationId}/events`
        : `https://${secret.region === 'eu' ? 'region1.google-analytics.com' : 'www.google-analytics.com'}/mp/collect?measurement_id=${encodeURIComponent(target.destinationId)}&api_secret=${encodeURIComponent(secret.secret)}`;
      try {
        const response = await fetchImpl(endpoint, { method: 'POST', redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(5000),
          headers: { 'Content-Type': 'application/json', ...(meta ? { Authorization: `Bearer ${secret.secret}` } : {}) }, body });
        if (!meta) {
          if (response.body) await response.body.cancel();
          // Google explicitly advises not replaying non-2xx requests. 2xx only confirms transport receipt.
          return response.ok ? { state: 'received', issue: null } : { state: 'rejected', issue: 'provider_rejected' };
        }
        if (response.status === 429 || response.status >= 500) { if (response.body) await response.body.cancel(); return { state: 'retry', issue: 'provider_retry' }; }
        const result = await boundedJson(response);
        if (response.ok && result?.events_received === 1 && !result.error) return { state: 'received', issue: null };
        return response.ok ? { state: 'unknown', issue: 'provider_unknown' } : { state: 'rejected', issue: 'provider_rejected' };
      } catch {
        // A lost response may have been accepted. Never replay an uncertain outcome for either destination.
        return { state: 'unknown', issue: 'provider_unknown' };
      }
    }
  });
}
