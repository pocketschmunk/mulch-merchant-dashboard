import { createHash } from 'node:crypto';
import { major } from '@mulch/merchant-fees/src/policy.js';

/** Verified official contracts (2026-12-10):
 * https://developers.facebook.com/documentation/ads-commerce/conversions-api/parameters/server-event
 * https://developers.facebook.com/documentation/ads-commerce/conversions-api/parameters/customer-information-parameters
 * https://developers.google.com/analytics/devguides/collection/protocol/ga4/reference
 * https://developers.google.com/analytics/devguides/collection/protocol/ga4/reference/events
 * HTTP receipt is not proof of report attribution. No default constructor I/O.
 */
const metaNames = { session: 'PageView', cart: 'AddToCart', checkout: 'InitiateCheckout', payment_attempt: 'AddPaymentInfo', payment: 'Purchase' };
const googleNames = { session: 'mulch_session', cart: 'mulch_cart', checkout: 'mulch_checkout', payment_attempt: 'mulch_payment_attempt', payment: 'purchase' };
const validSecret = value => typeof value === 'string' && value.length >= 8 && value.length <= 4096 && !/[\s\u0000-\u001f\u007f]/.test(value);
export function trackingProviderConsent(provider, session) {
  if (session?.analytics !== true || session.revoked_at) return false;
  return provider === 'meta' ? session.meta_ads === true : provider === 'google' && session.google_analytics === true;
}
export function trackingProviderPayload(provider, event, session) {
  if (!trackingProviderConsent(provider, session)) throw new Error('Tracking consent missing');
  const occurred = new Date(event.occurred_at).getTime();
  if (!Number.isFinite(occurred) || !metaNames[event.kind]) throw new Error('Invalid event');
  if (provider === 'meta') {
    if (!session.user_agent) throw new Error('Consented browser agent missing');
    return { data: [{ event_name: metaNames[event.kind], event_time: Math.floor(occurred / 1000),
      action_source: 'website', event_source_url: `${session.origin}/`, event_id: event.id,
      user_data: { external_id: [createHash('sha256').update(session.id).digest('hex')], client_user_agent: session.user_agent },
      ...(event.kind === 'payment' ? { custom_data: { currency: 'USD', value: major(String(event.gross_minor)), order_id: event.payment_id } } : {}) }] };
  }
  if (provider !== 'google') throw new Error('Unsupported destination');
  const sessionId = Math.floor(new Date(session.consent_at).getTime() / 1000);
  if (!Number.isSafeInteger(sessionId) || sessionId <= 0) throw new Error('Invalid session');
  return { client_id: session.id, timestamp_micros: occurred * 1000,
    consent: { ad_user_data: session.ad_user_data ? 'GRANTED' : 'DENIED', ad_personalization: session.ad_personalization ? 'GRANTED' : 'DENIED' },
    events: [{ name: googleNames[event.kind], params: { session_id: sessionId,
      ...(event.kind === 'payment' ? { transaction_id: event.payment_id, currency: 'USD',
        // No guessed tax allocation or item price: GA purchase count only until an authoritative net-goods invoice exists.
        items: event.items.map(item => ({ item_id: item.variantId, quantity: item.quantity })) } : {}) } }] };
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
  const approved = settings.MULCH_TRACKING_CAPI_ENABLED === 'yes' && settings.MULCH_TRACKING_CAPI_APPROVED === 'yes';
  async function credentials(target) {
    if (!approved || !['meta','google'].includes(target?.provider) || typeof fetchImpl !== 'function') return null;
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
    if (target.provider === 'meta' && (!/^[1-9][0-9]{1,30}$/.test(target.destinationId) || !/^v[1-9][0-9]{0,2}\.0$/.test(value.graphVersion || ''))) return null;
    if (target.provider === 'google' && (!/^G-[A-Z0-9]{4,30}$/.test(target.destinationId) || !['global','eu'].includes(value.region ?? 'global'))) return null;
    return value;
  }
  return Object.freeze({
    configured: approved,
    async canSend(target) { try { return !!(await credentials(target)); } catch { return false; } },
    async send(target, event, session) {
      let secret, payload;
      try { secret = await credentials(target); if (!secret) return { state: 'rejected', issue: 'destination_unavailable' }; payload = trackingProviderPayload(target.provider, event, session); }
      catch { return { state: 'rejected', issue: 'destination_unavailable' }; }
      const age = Date.now() - new Date(event.occurred_at).getTime();
      const maxAge = target.provider === 'meta' ? 7 * 86400000 : 72 * 3600000;
      if (age < -60000 || age >= maxAge) return { state: 'rejected', issue: 'expired' };
      const body = JSON.stringify(payload); if (Buffer.byteLength(body) > 65536) return { state: 'rejected', issue: 'provider_rejected' };
      const meta = target.provider === 'meta';
      const endpoint = meta ? `https://graph.facebook.com/${secret.graphVersion}/${target.destinationId}/events`
        : `https://${secret.region === 'eu' ? 'region1.google-analytics.com' : 'www.google-analytics.com'}/mp/collect?measurement_id=${encodeURIComponent(target.destinationId)}&api_secret=${encodeURIComponent(secret.secret)}`;
      try {
        const response = await fetchImpl(endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
          headers: { 'Content-Type': 'application/json', ...(meta ? { Authorization: `Bearer ${secret.secret}` } : {}) }, body });
        if (!meta) {
          if (response.body) await response.body.cancel();
          // Google explicitly advises not replaying non-2xx requests. 2xx only confirms transport receipt.
          return response.ok ? { state: 'received', issue: null } : { state: 'rejected', issue: 'provider_rejected' };
        }
        if (response.status === 429 || response.status >= 500) { if (response.body) await response.body.cancel(); return { state: 'retry', issue: 'provider_retry' }; }
        const result = await boundedJson(response);
        return response.ok && result?.events_received === 1 ? { state: 'received', issue: null } : { state: 'rejected', issue: 'provider_rejected' };
      } catch {
        // Meta has provider event_id deduplication; Google lacks general event deduplication.
        return meta ? { state: 'retry', issue: 'provider_unknown' } : { state: 'unknown', issue: 'provider_unknown' };
      }
    }
  });
}
