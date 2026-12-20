import { createHash, createHmac } from 'node:crypto';
import { Vault } from '@mulch/merchant-fees/src/vault.js';
import { object, uuid, fail } from './security.js';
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
  return provider === 'meta' ? session.meta_ads === true : provider === 'google' ? session.google_analytics === true
    : provider === 'google_ads' && session.google_ads === true && session.ad_user_data === true;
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
    events: [{ name: googleNames[event.kind], params: { session_id: sessionId, engagement_time_msec: 1, event_id: event.id,
      ...(event.kind === 'payment' ? { transaction_id: event.payment_id, currency: event.currency,
        // GA4 value excludes tax and shipping. Never derive item tax allocations from a gross receipt.
        ...(event.net_goods_verified === true ? { value: major(event.goods_minor), shipping: major(event.shipping_minor), tax: major(event.tax_minor) } : {}),
        items: event.items.map(item => ({ item_id: item.variantId, quantity: item.quantity,
          ...(event.net_goods_verified === true ? { price: major(item.unitPriceMinor) } : {}) })) } : {}) } }] };
}
export async function boundedTrackingJson(response) {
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
      : target.provider === 'google' ? /^G-[A-Z0-9]{4,30}$/.test(target.destinationId || '')
      : target.provider === 'google_ads' && /^AW-[1-9][0-9]{1,19}\/[A-Za-z0-9_-]{1,80}$/.test(target.destinationId || ''));
  }
  async function credentials(target) {
    if (!approved || !targetValid(target) || typeof fetchImpl !== 'function') return null;
    let value;
    if (secrets?.resolveTrackingDestination) {
      value = await secrets.resolveTrackingDestination({ storeId: target.storeId, provider: target.provider, destinationId: target.destinationId,
        ...(target.id ? { id: target.id } : {}), ...(target.verification === true ? { verification: true } : {}) });
    } else {
      const meta = target.provider === 'meta';
      value = { approved: true, storeId: settings[meta ? 'MULCH_TRACKING_META_STORE_ID' : 'MULCH_TRACKING_GOOGLE_STORE_ID'],
        provider: target.provider, destinationId: settings[meta ? 'MULCH_TRACKING_META_PIXEL_ID' : 'MULCH_TRACKING_GOOGLE_MEASUREMENT_ID'],
        secret: settings[meta ? 'MULCH_TRACKING_META_ACCESS_TOKEN' : 'MULCH_TRACKING_GOOGLE_API_SECRET'],
        graphVersion: settings.MULCH_TRACKING_META_GRAPH_VERSION, region: settings.MULCH_TRACKING_GOOGLE_REGION ?? 'global' };
    }
    if (value?.approved !== true || value.storeId !== target.storeId || value.provider !== target.provider
      || value.destinationId !== target.destinationId) return null;
    if (value.mode !== 'browser' && !validSecret(value.secret)) return null;
    if (value.mode === 'browser' && !['meta','google','google_ads'].includes(target.provider)) return null;
    if (target.provider === 'meta' && value.mode !== 'browser' && !/^v[1-9][0-9]{0,2}\.0$/.test(value.graphVersion || '')) return null;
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
    async canSend(target) { try { const value = await credentials(target); return !!value && value.mode !== 'browser' && target.provider !== 'google_ads'; } catch { return false; } },
    async canUseBrowser(target) { try { const value = await credentials(target); return !!value && ['browser','both'].includes(value.mode); } catch { return false; } },
    async verify(target) {
      let value; try { value = await credentials({ ...target, verification: true }); } catch {}
      if (!value) return { state: 'rejected', meaning: 'credentials-unavailable' };
      if (value.mode === 'browser') return { state: 'local_valid', meaning: 'public-tag-shape-only-no-provider-proof' };
      try {
        const meta = target.provider === 'meta';
        const host = value.region === 'eu' ? 'region1.google-analytics.com' : 'www.google-analytics.com';
        const endpoint = meta ? `https://graph.facebook.com/${value.graphVersion}/${target.destinationId}?fields=id`
          : `https://${host}/debug/mp/collect?measurement_id=${encodeURIComponent(target.destinationId)}&api_secret=${encodeURIComponent(value.secret)}`;
        const response = await fetchImpl(endpoint, { method: meta ? 'GET' : 'POST', redirect: 'error', credentials: 'omit',
          cache: 'no-store', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(5000),
          headers: { ...(meta ? { Authorization: `Bearer ${value.secret}` } : { 'Content-Type': 'application/json' }) },
          ...(!meta ? { body: JSON.stringify({ client_id: 'mulch-configuration-validation', validation_behavior: 'ENFORCE_RECOMMENDATIONS',
            events: [{ name: 'mulch_configuration_validation', params: {} }] }) } : {}) });
        const result = await boundedTrackingJson(response);
        if (!response.ok || result?.error || (meta ? result?.id !== target.destinationId : !Array.isArray(result?.validationMessages) || result.validationMessages.length !== 0))
          return { state: 'rejected', meaning: 'provider-validation-rejected' };
        return { state: meta ? 'verified_read' : 'payload_valid', meaning: meta ? 'pixel-read-access-not-event-acceptance' : 'payload-only-api-secret-not-validated' };
      } catch { return { state: 'unknown', meaning: 'verification-outcome-unknown' }; }
    },
    async send(target, event, session) {
      let secret, payload;
      try {
        secret = await credentials(target); if (!secret || secret.mode === 'browser' || target.provider === 'google_ads') return { state: 'rejected', issue: 'destination_unavailable' };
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
        const result = await boundedTrackingJson(response);
        if (response.ok && result?.events_received === 1 && !result.error) return { state: 'received', issue: null };
        return response.ok ? { state: 'unknown', issue: 'provider_unknown' } : { state: 'rejected', issue: 'provider_rejected' };
      } catch {
        // A lost response may have been accepted. Never replay an uncertain outcome for either destination.
        return { state: 'unknown', issue: 'provider_unknown' };
      }
    }
  });
}

/** Strict write-only merchant configuration. Public IDs are not credentials or native proof. */
export function validateTrackingDestination(input) {
  object(input, ['requestId','provider','destinationId','mode','secret','graphVersion','region'], ['requestId','provider','destinationId','mode']);
  uuid(input.requestId);
  if (!['meta','google','google_ads'].includes(input.provider) || !['server','browser','both'].includes(input.mode)) fail('invalid_input','Choose a supported provider and delivery mode.');
  const { provider, destinationId, mode } = input;
  if (typeof destinationId !== 'string' || destinationId.length > 100 || !(provider === 'meta' ? /^[1-9][0-9]{1,30}$/.test(destinationId || '') : provider === 'google' ? /^G-[A-Z0-9]{4,30}$/.test(destinationId || '')
    : /^AW-[1-9][0-9]{1,19}\/[A-Za-z0-9_-]{1,80}$/.test(destinationId || ''))) fail('invalid_input','Use the native Pixel ID, GA4 G-ID, or Google Ads AW-ID/conversion-label.');
  if ((provider !== 'meta' && mode === 'both') || (provider === 'google_ads' && mode !== 'browser')) fail('invalid_input','GA4 uses one delivery channel; Google Ads supports website conversion tags only.');
  if (mode !== 'browser' && !validSecret(input.secret)) fail('invalid_input','A write-only native destination credential is required.');
  if (mode === 'browser' && input.secret !== undefined) fail('invalid_input','Browser-only tags do not require or accept server credentials.');
  const config = {};
  if (provider === 'meta' && mode !== 'browser') {
    if (!['v25.0','v26.0','v27.0'].includes(input.graphVersion)) fail('invalid_input','An explicit supported Meta Graph API version is required.');
    config.graphVersion = input.graphVersion;
  } else if (input.graphVersion !== undefined) fail('invalid_input','Graph version is only used for Meta server delivery.');
  if (provider === 'google' && mode !== 'browser') {
    if (!['global','eu'].includes(input.region)) fail('invalid_input','Select global or EU GA4 collection.');
    config.region = input.region;
  } else if (input.region !== undefined) fail('invalid_input','Collection region is only used for GA4 server delivery.');
  return { requestId: input.requestId, provider, destinationId, mode, config, ...(input.secret ? { secret: input.secret } : {}) };
}
export function createTrackingDestinationVault(hexKey) {
  if (!/^[a-fA-F0-9]{64}$/.test(hexKey || '') || /^0{64}$/.test(hexKey)) return null;
  const vault = new Vault(hexKey);
  const binding = row => `mulch-tracking-destination:v1:${row.id}:${row.store_id}:${row.owner_id}:${row.provider}:${row.destination_id}:${row.config_hash}`;
  return Object.freeze({ seal: (secret, row) => vault.seal({ secret }, binding(row)), open: row => vault.open(row.credentials_ciphertext, binding(row)).secret,
    fingerprint: value => createHmac('sha256',Buffer.from(hexKey,'hex')).update('tracking-configuration:v1:'+JSON.stringify(value)).digest('hex') });
}
export function trackingBrowserCommand(target, event, session) {
  if (session.browser_tags !== true || !trackingProviderConsent(target.provider, session) || !['browser','both'].includes(target.mode)
    || event.store_id !== session.store_id || event.session_id !== session.id || !validId(event.id)
    || !Number.isFinite(Date.parse(event.occurred_at)) || Date.parse(event.occurred_at) < Date.parse(session.consent_at)) return null;
  if (target.provider === 'google_ads') {
    if (event.kind !== 'payment' || !/^AW-[1-9][0-9]{1,19}\/[A-Za-z0-9_-]{1,80}$/.test(target.destinationId || '')) return null;
    purchase(event);
    return { provider: 'google_ads', destinationId: target.destinationId, eventId: event.id, name: 'conversion',
      params: { send_to: target.destinationId, value: major(event.gross_minor), currency: event.currency, transaction_id: event.payment_id } };
  }
  const payload = trackingProviderPayload(target.provider, event, session);
  if (target.provider === 'meta') return { provider: 'meta', destinationId: target.destinationId, eventId: event.id,
    name: payload.data[0].event_name, params: payload.data[0].custom_data ?? {} };
  return { provider: 'google', destinationId: target.destinationId, eventId: event.id, name: payload.events[0].name,
    clientId: session.id, params: { ...payload.events[0].params, send_to: target.destinationId, page_location: `${session.origin}/`, page_referrer: '' } };
}
