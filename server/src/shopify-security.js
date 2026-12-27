import { createHash, createHmac, randomBytes, timingSafeEqual, createCipheriv, createDecipheriv } from 'node:crypto';
import { fail } from './security.js';

export const API_VERSION = '2026-10';
export const SCOPES = Object.freeze(['read_products', 'read_orders']);
export const PAID_ORDER_SCOPES = Object.freeze([...SCOPES, 'write_orders']);
// Requested access is not granted access. Historical reads remain optional for
// existing installations; read_all_orders extends only the core order scopes.
export const REQUESTED_SCOPES = Object.freeze([...SCOPES, 'read_all_orders']);
export const REQUESTED_PAID_ORDER_SCOPES = Object.freeze([...PAID_ORDER_SCOPES, 'read_all_orders']);
const orderWriteConfiguration = env => ({ orderWriteRequested: env.MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED === 'true',
  scopes: env.MULCH_SHOPIFY_PAID_ORDER_WRITES_ENABLED === 'true' ? REQUESTED_PAID_ORDER_SCOPES : REQUESTED_SCOPES });
export const TEST_SHOP = 'mulch-integration-test.myshopify.com';
export const digest = value => createHash('sha256').update(value).digest('hex');
export const opaque = () => randomBytes(32).toString('base64url');
export const validOpaque = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value) && Buffer.from(value, 'base64url').toString('base64url') === value;
export const canonicalShop = value => typeof value === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$/.test(value);
export function exactShop(value, config = {}) {
  if (!canonicalShop(value) || (!(config.merchantApps && config.paidOwned) && value !== TEST_SHOP)) {
    fail('shopify_shop_invalid', 'This Shopify shop is not allowed.', 400);
  }
  return value;
}
export function shopifyConfiguration(env = {}) {
  if (env.SHOPIFY_MERCHANT_APPS_ENABLED === 'yes') return merchantConfiguration(env);
  try {
    const origin = new URL(env.APP_ORIGIN);
    if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash || origin.origin !== env.APP_ORIGIN) return { configured: false };
    if (env.SHOPIFY_SYNC_ENABLED !== 'yes' || env.SHOPIFY_ALLOWED_SHOPS !== TEST_SHOP) return { configured: false };
    const clientId = env.MULCH_SHOPIFY_CLIENT_ID;
    const secret = env.MULCH_SHOPIFY_CLIENT_SECRET;
    // App registration ID/secret are server-only, not an Admin connector token.
    if (typeof clientId !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(clientId) || typeof secret !== 'string' || !/^[A-Za-z0-9_-]{16,256}$/.test(secret)) return { configured: false };
    const encoded = env.MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY;
    if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(encoded)) return { configured: false };
    const key = Buffer.from(encoded, 'base64');
    if (key.length !== 32 || key.toString('base64') !== encoded || key.equals(Buffer.alloc(32)) || encoded === secret) return { configured: false };
    return { configured: true, origin: origin.origin, callback: `${origin.origin}/api/shopify/callback`, webhook: `${origin.origin}/api/shopify/webhooks`, clientId, secret, key, ...orderWriteConfiguration(env) };
  } catch { return { configured: false }; }
}
function merchantConfiguration(env) {
  const disabled = { configured: false, merchantApps: true };
  try {
    const origin = new URL(env.APP_ORIGIN);
    if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash || origin.origin !== env.APP_ORIGIN) return disabled;
    const base = { ...disabled, origin: origin.origin, callback: `${origin.origin}/api/shopify/callback`, webhook: `${origin.origin}/api/shopify/webhooks` };
    const allowed = env.SHOPIFY_ALLOWED_SHOPS ?? TEST_SHOP;
    if (env.SHOPIFY_SYNC_ENABLED !== 'yes' || ![TEST_SHOP, 'paid-owned'].includes(allowed)) return base;
    const encoded = env.MULCH_SHOPIFY_TOKEN_ENCRYPTION_KEY;
    if (typeof encoded !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(encoded)) return base;
    const key = Buffer.from(encoded, 'base64');
    if (key.length !== 32 || key.toString('base64') !== encoded || key.equals(Buffer.alloc(32))) return base;
    return { ...base, configured: true, paidOwned: allowed === 'paid-owned', key, ...orderWriteConfiguration(env) };
  } catch { return disabled; }
}
export function requireConfigured(config) {
  if (!config.configured) fail('shopify_not_configured', 'Shopify Store Sync is not configured. No connection is implied.', 503);
}

// Shopify's official Node ProcessedQuery serialization: decoded unique keys,
// sorted alphabetically, URLSearchParams encoding with spaces as %20. Reject
// duplicates first: do not normalize arrays or let first/last-value parsers differ.
export function validateOAuth(url, config, now = Date.now()) {
  return oauthFields(url, config, now, true);
}
// Merchant callbacks are structurally checked before authentication; a secret is
// resolved only from the initiating session's opaque state, never a public ID.
export function parseOAuth(url, config, now = Date.now()) {
  return oauthFields(url, config, now, false);
}
const CALLBACK_FAILURES = Object.freeze({
  malformed_url: 'The Shopify callback URL is malformed. Return to Mulch and start a new Connect Shopify attempt.',
  unsupported_parameters: 'Shopify returned unsupported callback parameters. Contact Mulch with this error message, not the callback URL.',
  duplicate_parameters: 'The Shopify callback contains duplicate parameters. Return to Mulch and start a new Connect Shopify attempt.',
  malformed_parameters: 'The Shopify callback contains malformed parameters. Return to Mulch and start a new Connect Shopify attempt.',
  missing_state: 'Shopify did not return the Mulch authorization state. Return to Mulch and start a new Connect Shopify attempt in the same browser tab.',
  missing_fields: 'Shopify did not return all required callback fields. Return to Mulch and start a new Connect Shopify attempt.',
  malformed_signature: 'The Shopify callback signature is malformed. Return to Mulch and start a new Connect Shopify attempt.',
  signature_mismatch: 'The Shopify callback signature could not be verified. Confirm that the Client ID and Client Secret come from the same Shopify app, then start a new Connect Shopify attempt. Do not share the secret or callback URL.',
  malformed_timestamp: 'The Shopify callback timestamp is malformed. Return to Mulch and start a new Connect Shopify attempt.',
  stale_timestamp: 'The signed Shopify callback is too old or has a future timestamp. Return to Mulch and complete a new Connect Shopify attempt promptly; do not refresh this callback page.',
  malformed_state: 'The returned Shopify authorization state is malformed. Return to Mulch and start a new Connect Shopify attempt.',
  malformed_code: 'The returned Shopify authorization code is malformed. Contact Mulch with this error message, not the callback URL.',
  malformed_host: 'The Shopify callback host format is unsupported. Contact Mulch with this error message, not the callback URL.',
});
export function shopifyCallbackIssue(error) {
  const issue = error?.details?.callbackIssue;
  return error?.code === 'shopify_callback_invalid' && typeof issue === 'string' && Object.hasOwn(CALLBACK_FAILURES, issue) ? issue : null;
}
function oauthFields(url, config, now, verify) {
  requireConfigured(config);
  const bad = issue => fail('shopify_callback_invalid', CALLBACK_FAILURES[issue], 400, { callbackIssue: issue });
  if (!(url instanceof URL) || url.pathname !== '/api/shopify/callback' || url.hash || url.search.length > 4096 || /%(?![0-9a-fA-F]{2})/.test(url.search)) bad('malformed_url');
  const fields = new Map();
  const allowed = new Set(['shop', 'code', 'state', 'timestamp', 'hmac', 'host']);
  for (const [key, value] of url.searchParams) {
    if (!allowed.has(key)) bad('unsupported_parameters');
    if (fields.has(key)) bad('duplicate_parameters');
    if (/[\u0000-\u001f\u007f\uFFFD]/.test(key + value)) bad('malformed_parameters');
    fields.set(key, value);
  }
  for (const key of ['shop', 'code', 'state', 'timestamp', 'hmac']) if (!fields.has(key)) bad(key === 'state' ? 'missing_state' : 'missing_fields');
  const hmac = fields.get('hmac');
  if (!/^[0-9a-f]{64}$/.test(hmac)) bad('malformed_signature');
  const ordered = new URLSearchParams([...fields].filter(([key]) => key !== 'hmac').sort(([a], [b]) => a.localeCompare(b)));
  if (verify) {
    const calculated = createHmac('sha256', config.secret).update(ordered.toString().replaceAll('+', '%20')).digest();
    if (!timingSafeEqual(calculated, Buffer.from(hmac, 'hex'))) bad('signature_mismatch');
  }
  const timestamp = fields.get('timestamp');
  if (!/^[1-9][0-9]{9}$/.test(timestamp)) bad('malformed_timestamp');
  if (Math.abs(now - Number(timestamp) * 1000) > 300000) bad('stale_timestamp');
  exactShop(fields.get('shop'), config);
  if (!validOpaque(fields.get('state'))) bad('malformed_state');
  if (!/^[A-Za-z0-9_-]{1,512}$/.test(fields.get('code'))) bad('malformed_code');
  if (fields.has('host')) {
    const host = fields.get('host');
    if (!/^[A-Za-z0-9_-]{1,512}={0,2}$/.test(host)) bad('malformed_host');
    const decoded = Buffer.from(host, 'base64url').toString('utf8');
    if (Buffer.from(decoded).toString('base64url') !== host.replace(/=+$/, '') || !/^(?:[a-z0-9-]+\.myshopify\.com\/admin|admin\.shopify\.com\/store\/[a-z0-9-]+)$/.test(decoded)) bad('malformed_host');
    // host is authenticated but never used for redirection or outbound targets.
  }
  return { shop: fields.get('shop'), code: fields.get('code'), state: fields.get('state') };
}
export function encryptToken(key, token, shop, storeId, use) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`mulch-shopify:v1:${shop}:${storeId}:${use}`));
  const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return ['v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), encrypted.toString('base64')].join('.');
}
export function decryptToken(key, encoded, shop, storeId, use) {
  try {
    const parts = encoded.split('.');
    if (parts.length !== 4 || parts[0] !== 'v1') throw new Error();
    const [iv, tag, ciphertext] = parts.slice(1).map(part => {
      const bytes = Buffer.from(part, 'base64');
      if (bytes.toString('base64') !== part) throw new Error();
      return bytes;
    });
    if (iv.length !== 12 || tag.length !== 16 || ciphertext.length > 4096) throw new Error();
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(Buffer.from(`mulch-shopify:v1:${shop}:${storeId}:${use}`));
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
  } catch { fail('shopify_reauthorization_required', 'Shopify authorization must be renewed.', 409); }
}
// Only positive safe integer numbers or canonical decimal strings are accepted.
// Strings preserve provider IDs that cannot be represented safely as numbers.
export function privacyResourceId(value) {
  if (Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === 'string' && /^[1-9][0-9]{0,31}$/.test(value)) return value;
  fail('shopify_webhook_invalid', 'Invalid Shopify privacy resource identifier.', 401);
}
function privacyOrderIds(value) {
  if (!Array.isArray(value) || value.length > 1000) fail('shopify_webhook_invalid', 'Invalid Shopify privacy order list.', 401);
  return [...new Set(value.map(id => `gid://shopify/Order/${privacyResourceId(id)}`))].sort();
}
export async function signedWebhook(req, config) {
  requireConfigured(config);
  const bad = () => fail('shopify_webhook_invalid', 'Invalid Shopify webhook signature or headers.', 401);
  const names = ['x-shopify-hmac-sha256', 'x-shopify-shop-domain', 'x-shopify-topic', 'x-shopify-webhook-id'];
  // Node merges duplicate headers; inspect rawHeaders to reject that ambiguity.
  for (const name of names) {
    if (typeof req.headers[name] !== 'string') bad();
    const count = (req.rawHeaders || []).filter((value, index) => index % 2 === 0 && value.toLowerCase() === name).length;
    if (count > 1) bad();
  }
  const signature = req.headers[names[0]];
  if (!/^[A-Za-z0-9+/]{43}=$/.test(signature)) bad();
  const supplied = Buffer.from(signature, 'base64');
  if (supplied.length !== 32 || supplied.toString('base64') !== signature) bad();
  const shop = exactShop(req.headers[names[1]], config);
  const topic = req.headers[names[2]];
  if (!['app/uninstalled', 'customers/data_request', 'customers/redact', 'shop/redact'].includes(topic)) fail('shopify_webhook_topic_invalid', 'Webhook topic is not supported.', 400);
  const id = req.headers[names[3]];
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) bad();
  if (!/^application\/json(?:\s*;.*)?$/i.test(req.headers['content-type'] || '')) bad();
  const length = req.headers['content-length'];
  if (length !== undefined && (!/^[0-9]+$/.test(length) || Number(length) > 65536)) fail('body_too_large', 'Webhook body exceeds 64 KiB.', 413);
  let size = 0; const chunks = [];
  for await (const chunk of req) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > 65536) fail('body_too_large', 'Webhook body exceeds 64 KiB.', 413);
    chunks.push(bytes);
  }
  const body = Buffer.concat(chunks);
  // Merchant receipts bind the exact authenticated bytes and delivery headers to
  // the active app generation. After terminal secret erasure, only an identical
  // already-verified delivery may be acknowledged, never a new privacy action.
  const proof = config.merchantApps && config.webhookBinding ? createHmac('sha256', config.key)
    .update(JSON.stringify(['mulch-shopify:merchant-webhook-receipt:v1', config.webhookBinding, shop, topic, id, signature])).update(body).digest() : null;
  if (config.redactedReplayHash) {
    if (!proof || !/^[0-9a-f]{64}$/.test(config.redactedReplayHash) || !timingSafeEqual(proof, Buffer.from(config.redactedReplayHash, 'hex'))) bad();
  } else {
    const calculated = createHmac('sha256', config.secret).update(body).digest();
    if (!timingSafeEqual(calculated, supplied)) bad();
  }
  // The HMAC signs the body, not the delivery headers. Corroborate the topic's
  // identity and retain only validated obligation IDs, never the raw payload,
  // customer ID, email, phone, name or other customer-profile fields.
  let payload;
  try { payload = JSON.parse(body.toString('utf8')); } catch { bad(); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) bad();
  if (topic !== 'app/uninstalled' && payload.shop_domain !== shop) bad();
  if (topic === 'app/uninstalled' && ('shop_id' in payload || 'customer' in payload)) bad();
  if (topic === 'shop/redact' && Object.keys(payload).some(key => !['shop_id', 'shop_domain'].includes(key))) bad();
  if (topic.startsWith('customers/') && (!payload.customer || typeof payload.customer !== 'object' || Array.isArray(payload.customer))) bad();
  let privacy = {};
  if (topic === 'customers/data_request') {
    if (!payload.data_request || typeof payload.data_request !== 'object' || Array.isArray(payload.data_request)) bad();
    privacy = { requestId: privacyResourceId(payload.data_request.id), orderIds: privacyOrderIds(payload.orders_requested) };
  }
  if (topic === 'customers/redact') privacy = { orderIds: privacyOrderIds(payload.orders_to_redact) };
  const shopId = topic === 'app/uninstalled' ? payload.id : payload.shop_id;
  return { shop, topic, id, shopId: `gid://shopify/Shop/${privacyResourceId(shopId)}`, ...privacy, ...(proof ? { receiptHash: proof.toString('hex') } : {}) };
}
