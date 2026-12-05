import { createHmac, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { fail } from './security.js';
import { exactShop } from './shopify-security.js';

export const PRIVACY_SOURCE = 'shopify-read-only';
export const PRIVACY_MAX_EXPORT_BYTES = 1024 * 1024;
const unavailable = () => fail('shopify_privacy_unavailable', 'Shopify privacy action could not be durably completed. Retry the delivery.', 503);
const allowedShop = (shop, config) => { try { exactShop(shop, config); return true; } catch { return false; } };
const gid = (value, kind) => typeof value === 'string' && new RegExp(`^gid://shopify/${kind}/[1-9][0-9]{0,31}$`).test(value);
const text = (value, limit) => typeof value === 'string' && value.length <= limit && !/[\u0000-\u001f\u007f]/.test(value);
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
const date = value => text(value, 40) && /^\d{4}-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value));
function money(value, currency) {
  if (!value || !text(value.amount, 40) || !/^-?[0-9]+(?:\.[0-9]+)?$/.test(value.amount) || value.currencyCode !== currency) unavailable();
  return { amount: value.amount, currencyCode: currency };
}
// Re-project stored JSON as well as provider JSON: an export never copies a raw
// record, customer profile, arbitrary database property or provider response.
export function privacyOrder(record) {
  if (!record || !gid(record.id, 'Order') || !text(record.name, 255) || !date(record.createdAt) || !date(record.updatedAt)
    || !/^[A-Z]{3}$/.test(record.currencyCode) || !(record.displayFinancialStatus === null || text(record.displayFinancialStatus, 40))
    || !text(record.displayFulfillmentStatus, 40) || record.source !== PRIVACY_SOURCE
    || record.mulchPaymentVerified !== false || record.shopifyFulfillmentVerified !== false) unavailable();
  const sales = {};
  if (Object.hasOwn(record, 'test')) {
    if (record.test !== null && typeof record.test !== 'boolean') unavailable();
    sales.test = record.test;
  }
  if (Object.hasOwn(record, 'cancelledAt')) {
    if (record.cancelledAt !== null && !date(record.cancelledAt)) unavailable();
    sales.cancelledAt = record.cancelledAt;
  }
  for (const key of ['totalReceived', 'totalRefunded', 'currentShippingPrice', 'currentTotalDiscounts']) {
    if (Object.hasOwn(record, key)) sales[key] = record[key] === null ? null : money(record[key], record.currencyCode);
  }
  return { id: record.id, name: record.name, createdAt: record.createdAt, updatedAt: record.updatedAt, currencyCode: record.currencyCode,
    displayFinancialStatus: record.displayFinancialStatus, displayFulfillmentStatus: record.displayFulfillmentStatus,
    currentTotalPrice: money(record.currentTotalPrice, record.currencyCode), currentSubtotalPrice: money(record.currentSubtotalPrice, record.currencyCode),
    currentTotalTax: money(record.currentTotalTax, record.currencyCode), ...sales,
    source: PRIVACY_SOURCE, mulchPaymentVerified: false, shopifyFulfillmentVerified: false };
}
// Crypto helpers remain TEST-only by default. Only a trusted caller carrying
// explicit merchant-app/paid-owned configuration can expand their domain gate.
function exportBinding(binding, config) {
  if (!allowedShop(binding.shop_domain, config) || !gid(binding.shop_id, 'Shop') || !(binding.store_id === null || uuid(binding.store_id))
    || typeof binding.request_id !== 'string' || !/^[1-9][0-9]{0,31}$/.test(binding.request_id)) unavailable();
  return { source: PRIVACY_SOURCE, shopDomain: binding.shop_domain, shopId: binding.shop_id, storeId: binding.store_id, requestId: binding.request_id };
}
function validateExport(value, binding, config) {
  const expected = exportBinding(binding, config);
  if (!value || Object.entries(expected).some(([key, item]) => value[key] !== item) || !Array.isArray(value.orders) || value.orders.length > 1000
    || !(value.snapshotId === null || uuid(value.snapshotId)) || !['never', 'running', 'completed', 'partial', 'error'].includes(value.snapshotState)
    || typeof value.truncated !== 'boolean') unavailable();
  const orders = value.orders.map(privacyOrder);
  if (new Set(orders.map(order => order.id)).size !== orders.length) unavailable();
  return { ...expected, snapshotId: value.snapshotId, snapshotState: value.snapshotState, truncated: value.truncated, orders };
}
function aad(binding, config) {
  const bound = exportBinding(binding, config);
  return Buffer.from(JSON.stringify(['mulch-shopify:privacy-export:v1', bound.source, bound.shopDomain, bound.shopId, bound.storeId, bound.requestId]));
}
export function encryptPrivacyExport(key, value, binding, config) {
  const plaintext = Buffer.from(JSON.stringify(validateExport(value, binding, config)));
  if (plaintext.length > PRIVACY_MAX_EXPORT_BYTES) unavailable();
  const iv = randomBytes(12); const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad(binding, config));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return ['privacy-v1', iv.toString('base64'), cipher.getAuthTag().toString('base64'), ciphertext.toString('base64')].join('.');
}
export function decryptPrivacyExport(key, encoded, binding, config) {
  try {
    // Privacy exports intentionally have their own 1 MiB limit and AAD. Never
    // weaken/reuse the token decryptor's independent 4,096-byte credential cap.
    if (typeof encoded !== 'string' || encoded.length > 4 * Math.ceil(PRIVACY_MAX_EXPORT_BYTES / 3) + 100) throw new Error();
    const parts = encoded.split('.');
    if (parts.length !== 4 || parts[0] !== 'privacy-v1') throw new Error();
    const [iv, tag, ciphertext] = parts.slice(1).map(part => {
      const bytes = Buffer.from(part, 'base64');
      if (bytes.toString('base64') !== part) throw new Error();
      return bytes;
    });
    if (iv.length !== 12 || tag.length !== 16 || ciphertext.length === 0 || ciphertext.length > PRIVACY_MAX_EXPORT_BYTES) throw new Error();
    const decipher = createDecipheriv('aes-256-gcm', key, iv); decipher.setAAD(aad(binding, config)); decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    if (plaintext.length > PRIVACY_MAX_EXPORT_BYTES) throw new Error();
    return validateExport(JSON.parse(plaintext.toString('utf8')), binding, config);
  } catch { unavailable(); }
}
export function suppressionHash(key, shop, storeId, orderId, config) {
  if (!allowedShop(shop, config) || !uuid(storeId) || !gid(orderId, 'Order')) unavailable();
  return createHmac('sha256', key).update(JSON.stringify(['mulch-shopify:privacy-suppression:v1', shop, storeId, orderId])).digest('hex');
}
export async function filterSuppressedOrders(client, config, current, records) {
  if (!records.length) return records;
  const hashes = records.map(record => suppressionHash(config.key, current.shop_domain, current.store_id, record.id, config));
  const result = await client.query('SELECT order_hash FROM mulch_shopify_order_suppressions WHERE store_id=$1 AND order_hash=ANY($2::text[])', [current.store_id, hashes]);
  const suppressed = new Set(result.rows.map(row => row.order_hash));
  return records.filter((_record, index) => !suppressed.has(hashes[index]));
}
export async function queuePrivacyRequest(client, config, event, bound) {
  const current = bound?.shop_id === event.shopId ? bound : null;
  const requestHash = createHmac('sha256', config.key).update(JSON.stringify(['mulch-shopify:privacy-request:v1', event.shop, event.shopId, event.requestId, event.orderIds])).digest('hex');
  const existing = (await client.query('SELECT * FROM mulch_shopify_privacy_requests WHERE shop_domain=$1 AND shop_id=$2 AND request_id=$3 FOR UPDATE', [event.shop, event.shopId, event.requestId])).rows[0];
  if (existing) {
    if ((existing.store_id && current && existing.store_id !== current.store_id)
      || existing.request_hash !== requestHash) {
      fail('shopify_webhook_invalid', 'Conflicting Shopify privacy request identifier.', 400);
    }
    return existing.status === 'pending_operator_action';
  }
  const binding = { shop_domain: event.shop, shop_id: event.shopId, store_id: current?.store_id || null, request_id: event.requestId };
  let orders = [];
  if (current?.snapshot_id && current.status !== 'redacted' && event.orderIds.length) {
    const result = await client.query(`SELECT data FROM mulch_shopify_orders WHERE store_id=$1 AND snapshot_id=$2 AND id=ANY($3::text[]) ORDER BY id`, [current.store_id, current.snapshot_id, event.orderIds]);
    orders = result.rows.map(row => privacyOrder(row.data));
  }
  const value = { ...exportBinding(binding, config), snapshotId: current?.snapshot_id || null, snapshotState: current?.sync_state || 'never', truncated: current?.truncated === true, orders };
  const purged = current?.status === 'redacted';
  await client.query(`INSERT INTO mulch_shopify_privacy_requests(id,webhook_id,shop_domain,shop_id,store_id,request_id,requested_order_ids,export_ciphertext,export_order_count,purged_at,request_hash)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,CASE WHEN $10 THEN clock_timestamp() ELSE NULL END,$11)`,
  [randomUUID(), event.id, event.shop, event.shopId, binding.store_id, event.requestId, purged ? [] : event.orderIds,
    purged ? null : encryptPrivacyExport(config.key, value, binding, config), orders.length, purged, requestHash]);
  return true;
}
export async function redactCustomerOrders(client, config, event, bound, deadline) {
  // Without a verified permanent Shop identity, no store can be safely selected.
  // Refuse rather than record an erasure receipt and silently discard obligations.
  if (!bound?.shop_id || bound.shop_id !== event.shopId) unavailable();
  const hashes = event.orderIds.map(id => suppressionHash(config.key, event.shop, bound.store_id, id, config));
  if (hashes.length && bound.status !== 'redacted') await client.query(`INSERT INTO mulch_shopify_order_suppressions(store_id,order_hash)
    SELECT $1,unnest($2::text[]) ON CONFLICT DO NOTHING`, [bound.store_id, hashes]);
  await client.query('DELETE FROM mulch_shopify_orders WHERE store_id=$1 AND id=ANY($2::text[])', [bound.store_id, event.orderIds]);
  await client.query(`UPDATE mulch_shopify_connections SET order_count=(SELECT count(*) FROM mulch_shopify_orders WHERE store_id=$1 AND snapshot_id=mulch_shopify_connections.snapshot_id),updated_at=now() WHERE store_id=$1`, [bound.store_id]);
  // Scrub every retained export (including unbound requests for this exact shop),
  // not only the published snapshot. All replacements and erasures commit together.
  if (!event.orderIds.length) return;
  const erased = new Set(event.orderIds); let cursor = '00000000-0000-0000-0000-000000000000';
  while (true) {
    if (Date.now() >= deadline) unavailable();
    const result = await client.query(`SELECT * FROM mulch_shopify_privacy_requests WHERE shop_domain=$1 AND shop_id=$2 AND id>$3 AND export_ciphertext IS NOT NULL ORDER BY id LIMIT 25 FOR UPDATE`, [event.shop, event.shopId, cursor]);
    if (!result.rows.length) break;
    for (const request of result.rows) {
      if (Date.now() >= deadline) unavailable();
      cursor = request.id;
      if (!request.requested_order_ids.some(id => erased.has(id))) continue;
      const value = decryptPrivacyExport(config.key, request.export_ciphertext, request, config);
      value.orders = value.orders.filter(order => !erased.has(order.id));
      await client.query(`UPDATE mulch_shopify_privacy_requests SET requested_order_ids=$2,export_ciphertext=$3,export_order_count=$4 WHERE id=$1`,
      [request.id, request.requested_order_ids.filter(id => !erased.has(id)), encryptPrivacyExport(config.key, value, request, config), value.orders.length]);
    }
  }
}
export async function purgeShopPrivacy(client, event) {
  // Keep a minimal pending obligation/tombstone, not a falsely fulfilled request.
  await client.query(`UPDATE mulch_shopify_privacy_requests SET requested_order_ids='{}',export_ciphertext=NULL,export_order_count=0,purged_at=clock_timestamp() WHERE shop_domain=$1 AND shop_id=$2`, [event.shop, event.shopId]);
  await client.query(`DELETE FROM mulch_shopify_order_suppressions WHERE store_id IN (SELECT store_id FROM mulch_shopify_connections WHERE shop_domain=$1 AND shop_id=$2)`, [event.shop, event.shopId]);
}
